// room.go  服务器说了算的房间：固定步长模拟、输入队列、按兴趣范围裁快照
//
// anticheat.go 管"进来的字节合不合法"，这里管"就算合法，也只能干规则允许的事"。
// 客户端只上报输入（方向 + 按键），位置全是服务器积分出来的，想瞬移加速都没门 (｡•̀ᴗ-)✧
//   - 输入带递增序号，重复的、回放的都扔掉
//   - 一个 tick 最多吃 1 条输入（最多攒 3 条额度，应付网络抖一下后扎堆到达），
//     客户端发快 4 倍也跑不快，多的只能排队然后被丢
//
// 线格式（信封 [kind u8][slot u16 LE][body…]，kind 见 anticheat.go）：
//
//	KindInput    上行, LaneInput, body 20B: seq u32 | ax f32 | ay f32 | az f32 | buttons u32
//	KindSnapshot 下行, LaneState(slot 0，只留最新), body:
//	             tick u32 | ack u32 | self u16 | count u16 | count × { id u16 | x f32 | y f32 | z f32 | yaw f32 }
//
// ack 是服务器处理到的最后一个输入序号，客户端拿它丢掉确认过的，剩下的重放一遍。
// stepEntity 要和 web/nano-sync.js 里的 step 保持一致，改一边记得改另一边！
package wslat

import (
	"context"
	"crypto/rand"
	"encoding/binary"
	"encoding/hex"
	"errors"
	"math"
	"sort"
	"sync"
	"time"
)

const (
	KindInput    = 4
	KindSnapshot = 5

	inputBodyLen  = 20
	snapEntryLen  = 18
	snapHeaderLen = 12
)

type RoomConfig struct {
	TickRate       int     // 默认 30
	Speed          float32 // 单位/秒，默认 6
	Bounds         float32 // 世界半边长，每个轴限在 ±Bounds，默认 100
	InterestRadius float32 // 大于 0 时客户端只收这个半径里的实体，0 是全收
	MaxEntities    int     // 每个快照最多几个实体（算上自己），默认 60。单帧 MTU 摆在那，最多 70
	MaxQueue       int     // 输入队列长度，默认 10，大概能扛 0.33s 抖动。囤再多也只是晚点消化，不会变快
	// Spawn 决定出生点，不填就原点
	Spawn      func(id uint16) (x, y, z float32)
	Planar     bool          // 打开后忽略 y 输入，只能在地上走。服务器这边强制的，发 ay 也飞不起来。浏览器 Sync 要设一样
	World      *StaticWorld  // 填了玩家就会和静态盒子碰撞（球，半径 Radius），浏览器要用同一份几何
	Radius     float32       // 碰撞球半径，默认 0.5
	MaxPlayers int           // 房间人数上限（含断线保留中的），0 = 不限
	ResumeTTL  time.Duration // 掉线后实体保留多久，默认 30s，小于 0 就是掉线立刻删
	Now        func() time.Time
	// OnJoin / OnLeave 玩家进出时回调（拿着房间锁）。resumed=true 是重连回来的
	OnJoin  func(r *Room, e *Entity, resumed bool)
	OnLeave func(r *Room, e *Entity)
	// OnTick 放业务逻辑（NPC、碰撞、伤害什么的），调用时拿着房间锁，
	// 要加减实体用 r.AddEntity / r.RemoveEntity
	OnTick func(r *Room, dt float32)
}

type Entity struct {
	ID       uint16
	X, Y, Z  float32
	Yaw      float32
	Owner    *Session // nil 表示服务器自己控制的 (NPC)
	UserData any
}

type inputCmd struct {
	seq        uint32
	ax, ay, az float32
}

type player struct {
	pid        string
	s          *Session // nil 表示掉线了，还占着位
	detachedAt time.Time
	e          *Entity
	q          []inputCmd
	lastSeq    uint32 // 收进队列的最大序号，去重防回放
	acked      uint32 // 模拟已经吃掉的最大序号
	credit     float32
}

type Room struct {
	cfg     RoomConfig
	mu      sync.Mutex
	ents    map[uint16]*Entity
	players map[*Session]*player // 仅已连接的
	byPID   map[string]*player   // 掉线保留的也在里面
	nextID  uint16
	tick    uint32
	dt      float32
}

func NewRoom(cfg RoomConfig) *Room {
	if cfg.TickRate <= 0 {
		cfg.TickRate = 30
	}
	if cfg.Speed <= 0 {
		cfg.Speed = 6
	}
	if cfg.Bounds <= 0 {
		cfg.Bounds = 100
	}
	if cfg.MaxEntities <= 0 || cfg.MaxEntities > 70 {
		cfg.MaxEntities = 60
	}
	if cfg.MaxQueue <= 0 {
		cfg.MaxQueue = 10
	}
	if cfg.ResumeTTL == 0 {
		cfg.ResumeTTL = 30 * time.Second
	}
	if cfg.Now == nil {
		cfg.Now = time.Now
	}
	if cfg.Radius <= 0 {
		cfg.Radius = 0.5
	}
	return &Room{cfg: cfg, ents: map[uint16]*Entity{}, players: map[*Session]*player{}, byPID: map[string]*player{},
		nextID: 1, dt: 1 / float32(cfg.TickRate)}
}

// ==== 实体管理 ====

func (r *Room) allocID() uint16 {
	for i := 0; i < 65535; i++ {
		id := r.nextID
		r.nextID++
		if r.nextID == 0 {
			r.nextID = 1
		}
		if _, used := r.ents[id]; !used && id != 0 {
			return id
		}
	}
	return 0
}

// AddEntity 加一个服务器控制的实体，只能在 OnTick 里或通过 Do 调
func (r *Room) AddEntity(x, y, z float32) *Entity {
	id := r.allocID()
	if id == 0 {
		return nil
	}
	e := &Entity{ID: id, X: x, Y: y, Z: z}
	r.ents[id] = e
	return e
}

func (r *Room) RemoveEntity(id uint16) { delete(r.ents, id) }

// Do 帮你拿锁再执行 fn，房间外面想读写实体走这个
func (r *Room) Do(fn func()) { r.mu.Lock(); defer r.mu.Unlock(); fn() }

var ErrRoomFull = errors.New("房间已满")

func randomPID() string {
	b := make([]byte, 8)
	rand.Read(b)
	return "a:" + hex.EncodeToString(b)
}

// Join 随机身份匿名进场，掉线找不回来。留给简单场景和测试用
func (r *Room) Join(s *Session) *Entity {
	e, _, _ := r.JoinAs(s, randomPID())
	return e
}

// JoinAs 用固定身份 pid 进场。这个 pid 要是已经有实体（掉线保留中，或还挂在旧连接上），就直接接手：
// 位置朝向原样留着，输入序号和队列清零（新连接从 seq=1 重来），旧连接踢掉，后来的算数
func (r *Room) JoinAs(s *Session, pid string) (e *Entity, resumed bool, err error) {
	r.mu.Lock()
	defer r.mu.Unlock()
	if cur := r.players[s]; cur != nil {
		if cur.pid == pid { // 同一个会话同一个身份又进一次，啥也不做
			return cur.e, true, nil
		}
		delete(r.players, s) // 会话换身份了，旧的先放掉，不然会留个幽灵在场上
		r.removePlayer(cur)
	}
	if old := r.byPID[pid]; old != nil {
		if old.s != nil && old.s != s {
			delete(r.players, old.s)
			go old.s.Close() // 异步关。旧连接的 Leave 会等我们放锁，进来发现自己不在表里就直接返回
		}
		old.s, old.detachedAt = s, time.Time{}
		old.q, old.lastSeq, old.acked, old.credit = nil, 0, 0, 1
		r.players[s] = old
		r.watch(s)
		if r.cfg.OnJoin != nil {
			r.cfg.OnJoin(r, old.e, true)
		}
		return old.e, true, nil
	}
	if r.cfg.MaxPlayers > 0 && len(r.byPID) >= r.cfg.MaxPlayers {
		return nil, false, ErrRoomFull
	}
	ent := r.AddEntity(0, 0, 0)
	if ent == nil {
		return nil, false, ErrRoomFull
	}
	if r.cfg.Spawn != nil {
		ent.X, ent.Y, ent.Z = r.cfg.Spawn(ent.ID)
	}
	ent.Owner = s
	p := &player{pid: pid, s: s, e: ent, credit: 1}
	r.players[s], r.byPID[pid] = p, p
	r.watch(s)
	if r.cfg.OnJoin != nil {
		r.cfg.OnJoin(r, ent, false)
	}
	return ent, false, nil
}

func (r *Room) watch(s *Session) { go func() { <-s.closed; r.Leave(s) }() }

// Leave 断线时调（Join 已经挂好了）。开了重连保留就只是标记掉线，过期了 Step 会清
func (r *Room) Leave(s *Session) {
	r.mu.Lock()
	defer r.mu.Unlock()
	p := r.players[s]
	if p == nil {
		return
	}
	delete(r.players, s)
	if r.cfg.ResumeTTL < 0 {
		r.removePlayer(p)
		return
	}
	p.s, p.detachedAt, p.q = nil, r.cfg.Now(), nil
	p.e.Owner = nil
}

func (r *Room) removePlayer(p *player) {
	if r.cfg.OnLeave != nil {
		r.cfg.OnLeave(r, p.e)
	}
	delete(r.ents, p.e.ID)
	delete(r.byPID, p.pid)
}

// Count 只算在线的，Total 连掉线保留的一起算
func (r *Room) Count() int { r.mu.Lock(); defer r.mu.Unlock(); return len(r.players) }
func (r *Room) Total() int { r.mu.Lock(); defer r.mu.Unlock(); return len(r.byPID) }

// Has pid 在不在房间里（掉线保留的也算）
func (r *Room) Has(pid string) bool { r.mu.Lock(); defer r.mu.Unlock(); return r.byPID[pid] != nil }

// ==== 输入 ====

func finite(v float32) bool { return !math.IsNaN(float64(v)) && !math.IsInf(float64(v), 0) }

// Input 收一条 KindInput 的 body（20 字节），返回有没有进队列
func (r *Room) Input(s *Session, body []byte) bool {
	if len(body) != inputBodyLen {
		return false
	}
	c := inputCmd{
		seq: binary.LittleEndian.Uint32(body[0:]),
		ax:  math.Float32frombits(binary.LittleEndian.Uint32(body[4:])),
		ay:  math.Float32frombits(binary.LittleEndian.Uint32(body[8:])),
		az:  math.Float32frombits(binary.LittleEndian.Uint32(body[12:])),
	}
	if !finite(c.ax) || !finite(c.ay) || !finite(c.az) {
		return false
	}
	r.mu.Lock()
	defer r.mu.Unlock()
	p := r.players[s]
	if p == nil {
		return false
	}
	// 序号必须往上走，还不能一下跳太远，免得有人拿个超大号占坑
	if int32(c.seq-p.lastSeq) <= 0 || c.seq-p.lastSeq > 256 {
		return false
	}
	if len(p.q) >= r.cfg.MaxQueue {
		return false
	}
	p.lastSeq = c.seq
	p.q = append(p.q, c)
	return true
}

// stepEntity 两端共用的移动规则：方向长度最多 1，按速度积分，各轴夹在边界内，动了就转向
// web/nano-sync.js 的 step 必须一条条对得上，不然预测会和服务器打架
func stepEntity(e *Entity, ax, ay, az, speed, dt, bounds float32) {
	l := float32(math.Sqrt(float64(ax*ax + ay*ay + az*az)))
	if l > 1 {
		ax, ay, az = ax/l, ay/l, az/l
	}
	e.X = clampf(e.X+ax*speed*dt, -bounds, bounds)
	e.Y = clampf(e.Y+ay*speed*dt, -bounds, bounds)
	e.Z = clampf(e.Z+az*speed*dt, -bounds, bounds)
	if ax*ax+az*az > 1e-8 {
		e.Yaw = float32(math.Atan2(float64(ax), float64(az)))
	}
}

func clampf(v, lo, hi float32) float32 {
	if v < lo {
		return lo
	}
	if v > hi {
		return hi
	}
	return v
}

// ==== 模拟和广播 ====

// Step 走一个 tick 并广播快照。Run 会定时调，测试里手动调
func (r *Room) Step() {
	r.mu.Lock()
	defer r.mu.Unlock()
	r.tick++
	if r.cfg.ResumeTTL > 0 {
		now := r.cfg.Now()
		for _, p := range r.byPID {
			if p.s == nil && now.Sub(p.detachedAt) >= r.cfg.ResumeTTL {
				r.removePlayer(p)
			}
		}
	}
	for _, p := range r.players {
		// 每个 tick 给 1 点步进额度，最多攒 3 点。抖动后扎堆来的输入能追上，
		// 长期看还是每秒 TickRate 条，多发没用
		p.credit = min32(p.credit+1, 3)
		for p.credit >= 1 && len(p.q) > 0 {
			c := p.q[0]
			p.q = p.q[1:]
			ay := c.ay
			if r.cfg.Planar {
				ay = 0
			}
			stepEntity(p.e, c.ax, ay, c.az, r.cfg.Speed, r.dt, r.cfg.Bounds)
			r.collide(p.e)
			p.acked = c.seq
			p.credit--
		}
	}
	if r.cfg.OnTick != nil {
		r.cfg.OnTick(r, r.dt)
	}
	r.broadcast()
}

// stepEntity 走完后推出墙外，再夹回边界。nano-sync.js 的 step 也是这么干的
func (r *Room) collide(e *Entity) {
	if r.cfg.World == nil {
		return
	}
	p := r.cfg.World.Resolve([3]float32{e.X, e.Y, e.Z}, r.cfg.Radius)
	b := r.cfg.Bounds
	e.X, e.Y, e.Z = clampf(p[0], -b, b), clampf(p[1], -b, b), clampf(p[2], -b, b)
}

func min32(a, b float32) float32 {
	if a < b {
		return a
	}
	return b
}

func (r *Room) broadcast() {
	type cand struct {
		e *Entity
		d float32
	}
	all := make([]*Entity, 0, len(r.ents))
	for _, e := range r.ents {
		all = append(all, e)
	}
	for s, p := range r.players {
		cs := make([]cand, 0, len(all))
		r2 := r.cfg.InterestRadius * r.cfg.InterestRadius
		for _, e := range all {
			if e == p.e {
				continue
			}
			dx, dy, dz := e.X-p.e.X, e.Y-p.e.Y, e.Z-p.e.Z
			d := dx*dx + dy*dy + dz*dz
			if r.cfg.InterestRadius > 0 && d > r2 {
				continue
			}
			cs = append(cs, cand{e, d})
		}
		sort.Slice(cs, func(i, j int) bool {
			if cs[i].d != cs[j].d {
				return cs[i].d < cs[j].d
			}
			return cs[i].e.ID < cs[j].e.ID // 一样远就按 id 排，输出才稳定
		})
		if len(cs) > r.cfg.MaxEntities-1 {
			cs = cs[:r.cfg.MaxEntities-1]
		}
		n := 1 + len(cs)
		buf := make([]byte, 3+snapHeaderLen+n*snapEntryLen)
		buf[0] = KindSnapshot
		b := buf[3:]
		binary.LittleEndian.PutUint32(b[0:], r.tick)
		binary.LittleEndian.PutUint32(b[4:], p.acked)
		binary.LittleEndian.PutUint16(b[8:], p.e.ID)
		binary.LittleEndian.PutUint16(b[10:], uint16(n))
		o := snapHeaderLen
		put := func(e *Entity) {
			binary.LittleEndian.PutUint16(b[o:], e.ID)
			binary.LittleEndian.PutUint32(b[o+2:], math.Float32bits(e.X))
			binary.LittleEndian.PutUint32(b[o+6:], math.Float32bits(e.Y))
			binary.LittleEndian.PutUint32(b[o+10:], math.Float32bits(e.Z))
			binary.LittleEndian.PutUint32(b[o+14:], math.Float32bits(e.Yaw))
			o += snapEntryLen
		}
		put(p.e)
		for _, c := range cs {
			put(c.e)
		}
		s.Send(LaneState, 0, buf) // 状态车道同槽位只留最新的，网慢的客户端不会积一堆旧快照
	}
}

// Run 按固定频率推房间，ctx 结束就停
func (r *Room) Run(ctx context.Context) {
	t := time.NewTicker(time.Second / time.Duration(r.cfg.TickRate))
	defer t.Stop()
	for {
		select {
		case <-ctx.Done():
			return
		case <-t.C:
			r.Step()
		}
	}
}

// BroadcastExcept 发给房间里除 except 外的在线玩家，不会串到别的房间
func (r *Room) BroadcastExcept(except *Session, lane uint8, slot uint16, p []byte) {
	r.mu.Lock()
	defer r.mu.Unlock()
	for s := range r.players {
		if s != except {
			s.Send(lane, slot, p)
		}
	}
}
