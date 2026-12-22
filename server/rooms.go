// rooms.go  管一堆房间：注册表、握手和重连、空房回收、检查点（故障转移靠它）
//
// 握手 (KindHello = 3)：
//
//	上行  body 可以空着，或者 JSON {"room":"lobby","resume":"<令牌>"}
//	下行  [3][0][0] | entityID u32 LE | JSON {"room","resume","resumed"}
//	失败  KindError(6) JSON {"error":"..."}
//
// 身份 pid 按这个顺序定：
//  1. 带账号令牌连的 (Guard.UID 非空)，pid = "u:<uid>"，同账号重连自动接上
//  2. 匿名的拿服务器签的 resume 令牌 (room.pid.exp.sig, HMAC) 证明刚才掉线的就是我
//  3. 都没有就发个新的随机身份
//
// 检查点：配了 Store 之后，房间每隔 CheckpointEvery 把实体写进 "room/<id>"，新建房间时有存档就读回来。
// 读回来的玩家先算"掉线中"，凭 pid 重连就回原位。节点挂了、房间换到别的节点上也能接着玩（见 cluster.go）。
// 注意只存了 id、位置、朝向和 pid，Entity.UserData 和房间外的业务数据要自己存。
package wslat

import (
	"context"
	"crypto/hmac"
	"crypto/rand"
	"crypto/sha256"
	"encoding/binary"
	"encoding/hex"
	"encoding/json"
	"errors"
	"regexp"
	"strconv"
	"strings"
	"sync"
	"time"
)

const (
	KindError = 6
	KindLeave = 7 // 主动走的，马上删，不保留
)

var (
	reRoomID = regexp.MustCompile(`^[a-zA-Z0-9_-]{1,32}$`)

	ErrBadRoomID    = errors.New("房间名需为 1-32 位字母数字下划线连字符")
	ErrTooManyRooms = errors.New("房间数量已达上限")
	ErrBadHello     = errors.New("握手内容无效")
)

type ManagerConfig struct {
	NewRoom func(id string) RoomConfig // 新房间用什么配置，nil 用默认
	Store   Store                      // 给了 Store 才有检查点
	Key     []byte                     // 签 resume 令牌用。不填就每次启动随机生成，令牌重启即失效

	DefaultRoom     string        // hello 没说房间就进这个，默认 "lobby"
	MaxRooms        int           // 默认 1000
	IdleTTL         time.Duration // 空房间留多久，默认 30s
	CheckpointEvery time.Duration // 默认 5s（需要 Store）
	ResumeTokenTTL  time.Duration // resume 令牌有效期，默认 10min
	Manual          bool          // 打开就不起后台协程，自己调 Step/Janitor（测试用）
	Now             func() time.Time
}

type managedRoom struct {
	r          *Room
	id         string
	cancel     context.CancelFunc
	emptySince time.Time
	lastCP     time.Time
}

type Manager struct {
	cfg   ManagerConfig
	mu    sync.Mutex
	rooms map[string]*managedRoom
	sess  map[*Session]*managedRoom
	ctx   context.Context
}

func NewManager(cfg ManagerConfig) *Manager {
	if cfg.DefaultRoom == "" {
		cfg.DefaultRoom = "lobby"
	}
	if cfg.MaxRooms <= 0 {
		cfg.MaxRooms = 1000
	}
	if cfg.IdleTTL <= 0 {
		cfg.IdleTTL = 30 * time.Second
	}
	if cfg.CheckpointEvery <= 0 {
		cfg.CheckpointEvery = 5 * time.Second
	}
	if cfg.ResumeTokenTTL <= 0 {
		cfg.ResumeTokenTTL = 10 * time.Minute
	}
	if cfg.Now == nil {
		cfg.Now = time.Now
	}
	if len(cfg.Key) == 0 {
		cfg.Key = make([]byte, 32)
		rand.Read(cfg.Key)
	}
	return &Manager{cfg: cfg, rooms: map[string]*managedRoom{}, sess: map[*Session]*managedRoom{}, ctx: context.Background()}
}

// Run 后台定时回收和存档，ctx 结束时把房间也停掉
func (m *Manager) Run(ctx context.Context) {
	m.mu.Lock()
	m.ctx = ctx
	m.mu.Unlock()
	t := time.NewTicker(time.Second)
	defer t.Stop()
	for {
		select {
		case <-ctx.Done():
			return
		case <-t.C:
			m.Janitor()
		}
	}
}

// Janitor 清掉空了很久的房间，顺便存检查点。Run 每秒调一次，测试里手动调
func (m *Manager) Janitor() {
	now := m.cfg.Now()
	m.mu.Lock()
	defer m.mu.Unlock()
	for id, mr := range m.rooms {
		if mr.r.Total() == 0 {
			if mr.emptySince.IsZero() {
				mr.emptySince = now
			}
			if now.Sub(mr.emptySince) >= m.cfg.IdleTTL {
				if mr.cancel != nil {
					mr.cancel()
				}
				delete(m.rooms, id)
				if m.cfg.Store != nil {
					m.cfg.Store.Delete("room/" + id)
				}
			}
			continue
		}
		mr.emptySince = time.Time{}
		if m.cfg.Store != nil && now.Sub(mr.lastCP) >= m.cfg.CheckpointEvery {
			mr.lastCP = now
			m.cfg.Store.Put("room/"+id, mr.r.Checkpoint(), time.Hour)
		}
	}
}

// CheckpointAll 所有房间立刻存一遍，退出前调，下个进程好接手
func (m *Manager) CheckpointAll() {
	if m.cfg.Store == nil {
		return
	}
	m.mu.Lock()
	defer m.mu.Unlock()
	for id, mr := range m.rooms {
		m.cfg.Store.Put("room/"+id, mr.r.Checkpoint(), time.Hour)
	}
}

// ==== 令牌 ====

func (m *Manager) sign(parts ...string) string {
	h := hmac.New(sha256.New, m.cfg.Key)
	h.Write([]byte(strings.Join(parts, ".")))
	return hex.EncodeToString(h.Sum(nil))
}

func (m *Manager) issueResume(room, pid string) string {
	exp := strconv.FormatInt(m.cfg.Now().Add(m.cfg.ResumeTokenTTL).Unix(), 10)
	return room + "." + pid + "." + exp + "." + m.sign(room, pid, exp)
}

func (m *Manager) verifyResume(tok, room string) (pid string, ok bool) {
	p := strings.Split(tok, ".")
	if len(p) != 4 || p[0] != room {
		return "", false
	}
	exp, err := strconv.ParseInt(p[2], 10, 64)
	if err != nil || m.cfg.Now().Unix() > exp {
		return "", false
	}
	want, _ := hex.DecodeString(m.sign(p[0], p[1], p[2]))
	got, err := hex.DecodeString(p[3])
	if err != nil || !hmac.Equal(want, got) {
		return "", false
	}
	return p[1], true
}

// ==== 房间 ====

func (m *Manager) getOrCreate(id string) (*managedRoom, error) {
	if mr := m.rooms[id]; mr != nil {
		mr.emptySince = time.Time{}
		return mr, nil
	}
	if len(m.rooms) >= m.cfg.MaxRooms {
		return nil, ErrTooManyRooms
	}
	var rc RoomConfig
	if m.cfg.NewRoom != nil {
		rc = m.cfg.NewRoom(id)
	}
	if rc.Now == nil {
		rc.Now = m.cfg.Now
	}
	r := NewRoom(rc)
	if m.cfg.Store != nil {
		if cp, ok, _ := m.cfg.Store.Get("room/" + id); ok {
			r.Restore(cp)
		}
	}
	mr := &managedRoom{r: r, id: id, lastCP: m.cfg.Now()}
	if !m.cfg.Manual {
		ctx, cancel := context.WithCancel(m.ctx)
		mr.cancel = cancel
		go r.Run(ctx)
	}
	m.rooms[id] = mr
	return mr, nil
}

// Room 按 id 找房间，给测试和业务查
func (m *Manager) Room(id string) *Room {
	m.mu.Lock()
	defer m.mu.Unlock()
	if mr := m.rooms[id]; mr != nil {
		return mr.r
	}
	return nil
}

func (m *Manager) Stats() (rooms, players int) {
	m.mu.Lock()
	defer m.mu.Unlock()
	for _, mr := range m.rooms {
		players += mr.r.Count()
	}
	return len(m.rooms), players
}

// Hello 处理握手。uid 来自 Guard.UID(s)，匿名是 ""。返回要回给它的 payload（带 3 字节信封）
func (m *Manager) Hello(s *Session, uid string, body []byte) ([]byte, error) {
	return m.HelloIn(s, uid, body, "")
}

// HelloIn 跟 Hello 一样，只是 forcedRoom 非空时（集群模式，连接时 ?room= 绑的）只能进那个房间。
// 重复握手是安全的：同会话同房间、又没带明确身份，就沿用现在的，不会多出一个实体
func (m *Manager) HelloIn(s *Session, uid string, body []byte, forcedRoom string) ([]byte, error) {
	var req struct{ Room, Resume string }
	if len(body) > 0 {
		if len(body) > 512 || json.Unmarshal(body, &req) != nil {
			return nil, ErrBadHello
		}
	}
	room := req.Room
	if forcedRoom != "" {
		if room != "" && room != forcedRoom {
			return nil, ErrBadHello
		}
		room = forcedRoom
	}
	if room == "" {
		room = m.cfg.DefaultRoom
	}
	if !reRoomID.MatchString(room) {
		return nil, ErrBadRoomID
	}
	pid := ""
	switch {
	case uid != "":
		pid = "u:" + uid
	case req.Resume != "":
		if p, ok := m.verifyResume(req.Resume, room); ok {
			pid = p
		}
	}

	m.mu.Lock()
	if pid == "" {
		if cur := m.sess[s]; cur != nil && cur.id == room {
			pid = cur.r.PIDOf(s) // 又握了一次手，身份不变
		}
	}
	if pid == "" {
		pid = randomPID()
	}
	if prev := m.sess[s]; prev != nil && prev.id != room { // 换房间了，旧房间那边直接删掉
		prev.r.Drop(s)
		delete(m.sess, s)
	}
	mr, err := m.getOrCreate(room)
	if err != nil {
		m.mu.Unlock()
		return nil, err
	}
	first := m.sess[s] == nil
	m.sess[s] = mr
	m.mu.Unlock()

	e, resumed, err := mr.r.JoinAs(s, pid)
	if err != nil {
		m.mu.Lock()
		if first {
			delete(m.sess, s)
		}
		m.mu.Unlock()
		return nil, err
	}
	if first {
		go func() { <-s.closed; m.mu.Lock(); delete(m.sess, s); m.mu.Unlock() }()
	}
	meta, _ := json.Marshal(map[string]any{"room": room, "resume": m.issueResume(room, pid), "resumed": resumed})
	out := make([]byte, 7+len(meta))
	out[0] = KindHello
	binary.LittleEndian.PutUint32(out[3:], uint32(e.ID))
	copy(out[7:], meta)
	return out, nil
}

// Input 把 KindInput 的 body 转给会话所在的房间
func (m *Manager) Input(s *Session, body []byte) bool {
	m.mu.Lock()
	mr := m.sess[s]
	m.mu.Unlock()
	return mr != nil && mr.r.Input(s, body)
}

// Leave 主动离开，马上删（意外断线才会保留等重连）
func (m *Manager) Leave(s *Session) {
	m.mu.Lock()
	mr := m.sess[s]
	delete(m.sess, s)
	m.mu.Unlock()
	if mr != nil {
		mr.r.Drop(s)
	}
}

// RoomOf 会话在哪个房间，没进就 nil
func (m *Manager) RoomOf(s *Session) *Room {
	m.mu.Lock()
	defer m.mu.Unlock()
	if mr := m.sess[s]; mr != nil {
		return mr.r
	}
	return nil
}

// ErrorFrame 拼一条发给客户端的错误消息
func ErrorFrame(err error) []byte {
	b, _ := json.Marshal(map[string]string{"error": err.Error()})
	return append([]byte{KindError, 0, 0}, b...)
}

// ==== Room 的 Drop 和检查点 ====

// PIDOf 会话在本房间的玩家身份，没有就是 ""
func (r *Room) PIDOf(s *Session) string {
	r.mu.Lock()
	defer r.mu.Unlock()
	if p := r.players[s]; p != nil {
		return p.pid
	}
	return ""
}

// Drop 直接删掉这个会话的玩家，不走掉线保留
func (r *Room) Drop(s *Session) {
	r.mu.Lock()
	defer r.mu.Unlock()
	if p := r.players[s]; p != nil {
		delete(r.players, s)
		r.removePlayer(p)
	}
}

type cpEntity struct {
	ID  uint16  `json:"id"`
	X   float32 `json:"x"`
	Y   float32 `json:"y"`
	Z   float32 `json:"z"`
	Yaw float32 `json:"yaw"`
	PID string  `json:"pid,omitempty"`
}

type cpRoom struct {
	Tick uint32     `json:"tick"`
	Ents []cpEntity `json:"ents"`
}

// Checkpoint 把实体状态序列化（玩家带 pid）
func (r *Room) Checkpoint() []byte {
	r.mu.Lock()
	defer r.mu.Unlock()
	pidOf := map[uint16]string{}
	for pid, p := range r.byPID {
		pidOf[p.e.ID] = pid
	}
	cp := cpRoom{Tick: r.tick}
	for _, e := range r.ents {
		cp.Ents = append(cp.Ents, cpEntity{e.ID, e.X, e.Y, e.Z, e.Yaw, pidOf[e.ID]})
	}
	b, _ := json.Marshal(cp)
	return b
}

// Restore 从检查点恢复，玩家先算掉线，等他们凭 pid 回来
func (r *Room) Restore(b []byte) bool {
	var cp cpRoom
	if json.Unmarshal(b, &cp) != nil {
		return false
	}
	r.mu.Lock()
	defer r.mu.Unlock()
	r.tick = cp.Tick
	now := r.cfg.Now()
	for _, c := range cp.Ents {
		e := &Entity{ID: c.ID, X: c.X, Y: c.Y, Z: c.Z, Yaw: c.Yaw}
		r.ents[c.ID] = e
		if c.ID >= r.nextID {
			r.nextID = c.ID + 1
			if r.nextID == 0 {
				r.nextID = 1
			}
		}
		if c.PID != "" {
			r.byPID[c.PID] = &player{pid: c.PID, e: e, detachedAt: now}
		}
	}
	return true
}
