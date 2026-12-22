// anticheat.go  wslat 服务端的校验和反滥用。只用标准库，规则写成配置表，跟具体业务无关。
//
// 想法很简单：
//   - 客户端发来的东西一律先怀疑，过不了检查直接扔，业务代码看不到
//   - 不动 wslat.go 和线格式。Wrap 套在 OnMessage 外面，Middleware 套在 Hub 外面
//   - 按消息 kind 查规则（长度、车道、槽位、速率、浮点范围、单位长度、最大变化速率），
//     业务自己的判断挂 KindRule.Check
//   - 宁可放过也别误杀。速率用令牌桶，位移按预算算而不是一帧帧比，
//     所以去抖缓冲一口气放出来、网络卡一下都没事。违规是攒分的，分会慢慢掉，抖一次不会被踢
//   - 时钟可以换假的，inspect 不需要真连接，好测
//
// 能挡的：刷包、超速发包、畸形/越界/NaN、瞬移和超速（看你给的上限）、跨站劫持 (Origin)、
// 假的或过期的令牌、一个 IP 开一堆连接、被踢了马上又连回来（临时封）。
// 挡不了的：自瞄、透视、读内存这类外挂。那得靠服务器权威模拟加业务规则，
// 这里只管"输入像不像话"，业务还是要以服务器状态为准 (・ω・)
//
// 怎么用：
//
//	g := wslat.NewGuard(wslat.GuardConfig{
//		Rules:          wslat.NanoLinkRules(),
//		AllowedOrigins: []string{"play.example.com"},
//		TokenKey:       secret, // 可不填。填了就在登录接口里 g.IssueToken
//	})
//	hub := wslat.NewHub(wslat.ServerOptions{OnMessage: g.Wrap(func(s *wslat.Session, f wslat.Frame) { ... })})
//	http.Handle("/ws", g.Middleware(hub))
package wslat

import (
	"crypto/hmac"
	"crypto/sha256"
	"encoding/binary"
	"encoding/hex"
	"errors"
	"fmt"
	"math"
	"net"
	"net/http"
	"net/url"
	"strconv"
	"strings"
	"sync"
	"sync/atomic"
	"time"
)

// ==== 配置 ====

// RateLimit 令牌桶。PerSec=0 不限速，Burst=0 就取 max(PerSec,1)
type RateLimit struct {
	PerSec float64
	Burst  float64
}

// FieldRule 指 body 里的一串 float32（小端）
type FieldRule struct {
	Offset   int     // 从 body 第几个字节开始
	Count    int     // 几个 float32
	HasRange bool    // 要不要查范围，每个分量都得落在 [Min,Max]
	Min, Max float32 //
	UnitNorm float32 // 大于 0 时要求向量长度在 1±UnitNorm 内，四元数、方向向量用
	MaxRate  float32 // 大于 0 时限制向量每秒最多变多少 (L2)，拿来卡位移和速度
}

// KindRule 某一类消息怎么查
type KindRule struct {
	Name    string
	Lanes   uint8 // 允许走哪些车道，第 i 位对应 Lane i，0 是都行
	MinBody int
	MaxBody int // 0 不限（线格式的 MaxPayload 还是管着的）
	Slots   uint16
	Rate    RateLimit // 每个会话这类消息的频率
	Fields  []FieldRule
	// Check 给业务自己用，通用检查过了才调，返回非 nil 算违规。
	// 调的时候拿着会话状态锁，里面别再调 Guard.Reset，会卡死
	Check func(s *Session, slot uint16, body []byte) error
	// Weight 这类消息违规记几分，0 用默认
	Weight float64
}

// Envelope 拆开后的应用层信封
type Envelope struct {
	Kind uint8
	Slot uint16
	Body []byte
}

// GuardConfig 除了 Rules 都有默认值，不填也安全
type GuardConfig struct {
	Rules map[uint8]KindRule
	// Decode 把帧拆成信封，默认按 NanoLink 的 3 字节头 [kind][slot u16 LE][body]
	Decode       func(Frame) (Envelope, bool)
	AllowUnknown bool // 表里没有的 kind 放不放，默认不放

	Frames RateLimit // 每个会话总帧率，默认 400/s，突发 800
	Bytes  RateLimit // 每个会话总流量，默认 256KiB/s，突发 512KiB

	MotionWindow time.Duration // 位移预算 = MaxRate × MotionWindow，默认 2s，卡顿超过这么久就容忍不了了
	MaxTracked   int           // 每个会话最多记多少组 (kind,slot,field) 历史，默认 4096

	KickScore   float64 // 违规分到这个数就踢，默认 100
	DecayPerSec float64 // 每秒掉几分，默认 5

	BanAfterKicks int           // BanWindow 里被踢这么多次就封 IP，默认 3
	BanWindow     time.Duration // 默认 10 分钟
	BanFor        time.Duration // 默认 15 分钟

	// 下面是连接层 (Middleware) 的
	AllowedOrigins []string  // 允许的 Origin 主机，可带端口。空着不查，"*" 随便
	RejectNoOrigin bool      // 打开后连 Origin 头都没有的（非浏览器）也不让进
	TokenKey       []byte    // 填了就必须带 ?token=，用 IssueToken 签
	MaxConnsPerIP  int       // 默认 8；<0 不限
	ConnRate       RateLimit // 每 IP 建连速率，默认 5/s 突发 10；PerSec<0 不限
	BanStore       Store     // 填了就把封禁表放共享存储，多节点一起封；nil 只记在自己内存里
	TrustProxy     bool      // 只有前面是你自己的反代时才开，开了才信 X-Forwarded-For

	OnViolation func(Violation) // 打日志/告警用。是在检查线程里直接调的，别在里面阻塞！
	Now         func() time.Time
}

// ==== 违规与统计 ====

// 违规代码，字符串固定不变，可以直接拿去当监控标签
const (
	VGlobalRate = "rate_global"
	VKindRate   = "rate_kind"
	VMalformed  = "malformed"
	VUnknown    = "unknown_kind"
	VLane       = "bad_lane"
	VLength     = "bad_length"
	VSlot       = "bad_slot"
	VBadFloat   = "bad_float"
	VRange      = "out_of_range"
	VNorm       = "bad_norm"
	VSpeed      = "speed"
	VCheck      = "rule_check"
	VTracking   = "slot_flood"
)

type Violation struct {
	Code    string
	Detail  string
	Weight  float64
	Score   float64 // 加上这次之后的总分
	IP      string
	Kind    uint8
	Slot    uint16
	Session *Session
	Kicked  bool
}

type GuardStats struct {
	Passed, Dropped, Kicked, Banned, Rejected uint64
	ByCode                                    map[string]uint64
}

var defaultWeights = map[string]float64{
	VGlobalRate: 2, VKindRate: 2, VMalformed: 10, VUnknown: 10, VLane: 5, VLength: 10, VSlot: 10,
	VBadFloat: 25, VRange: 15, VNorm: 15, VSpeed: 20, VCheck: 10, VTracking: 30,
}

// ==== 内部：令牌桶和会话状态 ====

type bucket struct {
	tokens, rate, burst float64
	last                time.Time
	init                bool
}

func newBucket(r RateLimit) *bucket {
	if r.PerSec <= 0 {
		return nil
	}
	b := r.Burst
	if b <= 0 {
		b = math.Max(r.PerSec, 1)
	}
	return &bucket{rate: r.PerSec, burst: b}
}

func (b *bucket) take(n float64, now time.Time) bool {
	if b == nil {
		return true
	}
	if !b.init {
		b.tokens, b.last, b.init = b.burst, now, true
	}
	if el := now.Sub(b.last).Seconds(); el > 0 {
		b.tokens = math.Min(b.burst, b.tokens+el*b.rate)
		b.last = now
	}
	if b.tokens < n {
		return false
	}
	b.tokens -= n
	return true
}

type motionKey struct {
	kind  uint8
	slot  uint16
	field uint8
}

type motion struct {
	prev   []float32
	budget float64
	t      time.Time
}

type sessState struct {
	mu        sync.Mutex
	ip        string
	uid       string
	score     float64
	scoreAt   time.Time
	frames    *bucket
	bytes     *bucket
	perKind   map[uint8]*bucket
	motions   map[motionKey]*motion
	kicked    bool
	violation uint64
}

// ==== Guard ====

type Guard struct {
	cfg GuardConfig

	mu       sync.Mutex
	states   map[*Session]*sessState
	conns    map[string]int       // ip 现在开着几个连接
	connRate map[string]*bucket   // ip 的建连令牌桶
	addrUID  map[string]string    // conn.RemoteAddr 对应令牌里的 uid
	addrIP   map[string]string    // conn.RemoteAddr 对应真实 ip（TrustProxy 处理过的）
	banned   map[string]time.Time // ip 什么时候解封
	kicks    map[string][]time.Time

	passed, dropped, kicked, bans, rejected atomic.Uint64
	byCode                                  sync.Map // key 是 string，值是 *atomic.Uint64
}

func NewGuard(cfg GuardConfig) *Guard {
	if cfg.Now == nil {
		cfg.Now = time.Now
	}
	if cfg.Decode == nil {
		cfg.Decode = DecodeNanoLink
	}
	if cfg.Frames.PerSec == 0 {
		cfg.Frames = RateLimit{PerSec: 400, Burst: 800}
	}
	if cfg.Bytes.PerSec == 0 {
		cfg.Bytes = RateLimit{PerSec: 256 << 10, Burst: 512 << 10}
	}
	if cfg.MotionWindow <= 0 {
		cfg.MotionWindow = 2 * time.Second
	}
	if cfg.MaxTracked <= 0 {
		cfg.MaxTracked = 4096
	}
	if cfg.KickScore <= 0 {
		cfg.KickScore = 100
	}
	if cfg.DecayPerSec <= 0 {
		cfg.DecayPerSec = 5
	}
	if cfg.BanAfterKicks <= 0 {
		cfg.BanAfterKicks = 3
	}
	if cfg.BanWindow <= 0 {
		cfg.BanWindow = 10 * time.Minute
	}
	if cfg.BanFor <= 0 {
		cfg.BanFor = 15 * time.Minute
	}
	if cfg.MaxConnsPerIP == 0 {
		cfg.MaxConnsPerIP = 8
	}
	if cfg.ConnRate.PerSec == 0 {
		cfg.ConnRate = RateLimit{PerSec: 5, Burst: 10}
	}
	return &Guard{
		cfg: cfg, states: map[*Session]*sessState{}, conns: map[string]int{},
		connRate: map[string]*bucket{}, addrIP: map[string]string{}, addrUID: map[string]string{},
		banned: map[string]time.Time{}, kicks: map[string][]time.Time{},
	}
}

// ==== 消息层 ====

// Wrap 返回的函数直接塞给 ServerOptions.OnMessage，查过没问题的帧才会到 next
func (g *Guard) Wrap(next func(*Session, Frame)) func(*Session, Frame) {
	return func(s *Session, f Frame) {
		st := g.stateOf(s)
		st.mu.Lock()
		if st.kicked { // 已经决定踢了，后面在路上的帧直接扔，别再记分刷日志
			st.mu.Unlock()
			g.dropped.Add(1)
			return
		}
		now := g.cfg.Now()
		v := g.inspect(st, s, f, now)
		kick := false
		if v != nil {
			g.charge(st, v, now)
			kick = v.Score >= g.cfg.KickScore
			if kick {
				st.kicked = true
				v.Kicked = true
			}
		}
		ip := st.ip
		st.mu.Unlock()

		if v == nil {
			g.passed.Add(1)
			if next != nil {
				next(s, f)
			}
			return
		}
		g.dropped.Add(1)
		g.count(v.Code)
		if g.cfg.OnViolation != nil {
			g.cfg.OnViolation(*v)
		}
		if kick {
			g.kicked.Add(1)
			g.recordKick(ip, now)
			s.Close()
		}
	}
}

// Reset 清掉位移历史。服务器自己把实体传送/复活之后要调一下，不然下一条正常更新会被当成瞬移。
// kind/slot 传 -1 表示整个会话都清
func (g *Guard) Reset(s *Session, kind int, slot int) {
	g.mu.Lock()
	st := g.states[s]
	g.mu.Unlock()
	if st == nil {
		return
	}
	st.mu.Lock()
	defer st.mu.Unlock()
	if kind < 0 {
		st.motions = map[motionKey]*motion{}
		return
	}
	for k := range st.motions {
		if int(k.kind) == kind && (slot < 0 || int(k.slot) == slot) {
			delete(st.motions, k)
		}
	}
}

// inspect 纯检查，调之前要拿锁。返回 nil 就是放行，位移历史也顺便提交了
func (g *Guard) inspect(st *sessState, s *Session, f Frame, now time.Time) *Violation {
	vio := func(code, format string, a ...any) *Violation {
		return &Violation{Code: code, Detail: fmt.Sprintf(format, a...), IP: st.ip, Session: s}
	}
	if !st.frames.take(1, now) {
		return vio(VGlobalRate, "frames/s 超限")
	}
	if !st.bytes.take(float64(len(f.Payload)+HeaderSize), now) {
		return vio(VGlobalRate, "bytes/s 超限")
	}
	env, ok := g.cfg.Decode(f)
	if !ok {
		return vio(VMalformed, "信封无法解码")
	}
	mk := func(code, format string, a ...any) *Violation {
		v := vio(code, format, a...)
		v.Kind, v.Slot = env.Kind, env.Slot
		return v
	}
	rule, known := g.cfg.Rules[env.Kind]
	if !known {
		if g.cfg.AllowUnknown {
			return nil
		}
		return mk(VUnknown, "kind=%d", env.Kind)
	}
	withWeight := func(v *Violation) *Violation {
		if v != nil && rule.Weight > 0 {
			v.Weight = rule.Weight
		}
		return v
	}
	if rule.Lanes != 0 && (f.Lane >= LaneCount || rule.Lanes&(1<<f.Lane) == 0) {
		return withWeight(mk(VLane, "%s 不应出现在 lane %d", rule.Name, f.Lane))
	}
	if len(env.Body) < rule.MinBody || (rule.MaxBody > 0 && len(env.Body) > rule.MaxBody) {
		return withWeight(mk(VLength, "%s body=%d 不在 [%d,%d]", rule.Name, len(env.Body), rule.MinBody, rule.MaxBody))
	}
	if rule.Slots > 0 && env.Slot >= rule.Slots {
		return withWeight(mk(VSlot, "%s slot=%d ≥ %d", rule.Name, env.Slot, rule.Slots))
	}
	if rule.Rate.PerSec > 0 {
		b := st.perKind[env.Kind]
		if b == nil {
			b = newBucket(rule.Rate)
			st.perKind[env.Kind] = b
		}
		if !b.take(1, now) {
			return withWeight(mk(VKindRate, "%s 速率超限", rule.Name))
		}
	}

	// 先全部查完再一起提交历史，被拒的消息不扣预算也不留痕迹
	type commit struct {
		key motionKey
		cur []float32
		bud float64
	}
	var commits []commit
	for i, fr := range rule.Fields {
		end := fr.Offset + 4*fr.Count
		if fr.Offset < 0 || fr.Count <= 0 || end > len(env.Body) {
			return withWeight(mk(VLength, "%s 字段%d 越出 body", rule.Name, i))
		}
		cur := make([]float32, fr.Count)
		var norm2 float64
		for j := range cur {
			x := math.Float32frombits(binary.LittleEndian.Uint32(env.Body[fr.Offset+4*j:]))
			if math.IsNaN(float64(x)) || math.IsInf(float64(x), 0) {
				return withWeight(mk(VBadFloat, "%s 字段%d[%d] 非有限数", rule.Name, i, j))
			}
			if fr.HasRange && (x < fr.Min || x > fr.Max) {
				return withWeight(mk(VRange, "%s 字段%d[%d]=%g 不在 [%g,%g]", rule.Name, i, j, x, fr.Min, fr.Max))
			}
			cur[j] = x
			norm2 += float64(x) * float64(x)
		}
		if fr.UnitNorm > 0 {
			if n := math.Sqrt(norm2); math.Abs(n-1) > float64(fr.UnitNorm) {
				return withWeight(mk(VNorm, "%s 字段%d |v|=%.4f 偏离 1 超过 %g", rule.Name, i, n, fr.UnitNorm))
			}
		}
		if fr.MaxRate > 0 {
			key := motionKey{env.Kind, env.Slot, uint8(i)}
			capBudget := float64(fr.MaxRate) * g.cfg.MotionWindow.Seconds()
			m := st.motions[key]
			if m == nil {
				if len(st.motions)+len(commits) >= g.cfg.MaxTracked {
					return withWeight(mk(VTracking, "追踪槽位超过 %d", g.cfg.MaxTracked))
				}
				commits = append(commits, commit{key, cur, capBudget}) // 第一次见，先记着
				continue
			}
			bud := math.Min(capBudget, m.budget+float64(fr.MaxRate)*now.Sub(m.t).Seconds())
			var d2 float64
			for j := range cur {
				dx := float64(cur[j] - m.prev[j])
				d2 += dx * dx
			}
			if d := math.Sqrt(d2); d > bud {
				return withWeight(mk(VSpeed, "%s 字段%d 位移 %.3f 超过预算 %.3f（上限 %g/s）", rule.Name, i, d, bud, fr.MaxRate))
			} else {
				bud -= d
			}
			commits = append(commits, commit{key, cur, bud})
		}
	}
	if rule.Check != nil {
		if err := rule.Check(s, env.Slot, env.Body); err != nil {
			return withWeight(mk(VCheck, "%s: %v", rule.Name, err))
		}
	}
	for _, c := range commits {
		m := st.motions[c.key]
		if m == nil {
			m = &motion{}
			st.motions[c.key] = m
		}
		m.prev, m.budget, m.t = c.cur, c.bud, now
	}
	return nil
}

func (g *Guard) charge(st *sessState, v *Violation, now time.Time) {
	if !st.scoreAt.IsZero() {
		st.score = math.Max(0, st.score-g.cfg.DecayPerSec*now.Sub(st.scoreAt).Seconds())
	}
	st.scoreAt = now
	if v.Weight == 0 {
		v.Weight = defaultWeights[v.Code]
		if v.Weight == 0 {
			v.Weight = 10
		}
	}
	st.score += v.Weight
	st.violation++
	v.Score = st.score
}

func (g *Guard) stateOf(s *Session) *sessState {
	g.mu.Lock()
	defer g.mu.Unlock()
	if st := g.states[s]; st != nil {
		return st
	}
	ip, uid := "", ""
	if s.conn != nil {
		addr := s.conn.RemoteAddr().String()
		if v, ok := g.addrIP[addr]; ok {
			ip = v
		} else {
			ip = hostOnly(addr)
		}
		uid = g.addrUID[addr]
	}
	st := &sessState{
		ip: ip, uid: uid, frames: newBucket(g.cfg.Frames), bytes: newBucket(g.cfg.Bytes),
		perKind: map[uint8]*bucket{}, motions: map[motionKey]*motion{},
	}
	g.states[s] = st
	go func() { // 会话没了状态也跟着扔，跑久了才不会漏内存
		<-s.closed
		g.mu.Lock()
		delete(g.states, s)
		g.mu.Unlock()
	}()
	return st
}

func (g *Guard) count(code string) {
	c, _ := g.byCode.LoadOrStore(code, new(atomic.Uint64))
	c.(*atomic.Uint64).Add(1)
}

func (g *Guard) Stats() GuardStats {
	out := GuardStats{Passed: g.passed.Load(), Dropped: g.dropped.Load(), Kicked: g.kicked.Load(),
		Banned: g.bans.Load(), Rejected: g.rejected.Load(), ByCode: map[string]uint64{}}
	g.byCode.Range(func(k, v any) bool { out.ByCode[k.(string)] = v.(*atomic.Uint64).Load(); return true })
	return out
}

// ==== 封禁 ====

func (g *Guard) recordKick(ip string, now time.Time) {
	if ip == "" {
		return
	}
	g.mu.Lock()
	defer g.mu.Unlock()
	k := g.kicks[ip][:0:0]
	for _, t := range g.kicks[ip] {
		if now.Sub(t) <= g.cfg.BanWindow {
			k = append(k, t)
		}
	}
	k = append(k, now)
	g.kicks[ip] = k
	if len(k) >= g.cfg.BanAfterKicks {
		g.setBan(ip, g.cfg.BanFor, now)
		delete(g.kicks, ip)
		g.bans.Add(1)
	}
}

func (g *Guard) setBan(ip string, d time.Duration, now time.Time) {
	if g.cfg.BanStore != nil {
		g.cfg.BanStore.Put("ban/"+ip, []byte("1"), d)
		return
	}
	g.banned[ip] = now.Add(d)
}

// Ban / Unban 手动封人解封（比如人工审完）。配了 BanStore 的话共用它的节点都生效
func (g *Guard) Ban(ip string, d time.Duration) {
	g.mu.Lock()
	g.setBan(ip, d, g.cfg.Now())
	g.mu.Unlock()
}

func (g *Guard) Unban(ip string) {
	g.mu.Lock()
	delete(g.banned, ip)
	g.mu.Unlock()
	if g.cfg.BanStore != nil {
		g.cfg.BanStore.Delete("ban/" + ip)
	}
}

func (g *Guard) isBanned(ip string, now time.Time) bool {
	if g.cfg.BanStore != nil {
		_, ok, _ := g.cfg.BanStore.Get("ban/" + ip)
		return ok
	}
	g.mu.Lock()
	defer g.mu.Unlock()
	until, ok := g.banned[ip]
	if !ok {
		return false
	}
	if now.After(until) {
		delete(g.banned, ip)
		return false
	}
	return true
}

// UID 是连接时令牌里的用户 id，匿名的返回 ""
func (g *Guard) UID(s *Session) string {
	st := g.stateOf(s)
	st.mu.Lock()
	defer st.mu.Unlock()
	return st.uid
}

// ==== 连接层：Origin、令牌、建连频率、单 IP 并发、封禁 ====

var errToken = errors.New("bad token")

// IssueToken 签一个 uid.exp.sig，uid 里的 '.' 会被换掉。一般在你的登录接口里调
func (g *Guard) IssueToken(uid string, ttl time.Duration) string {
	uid = strings.ReplaceAll(uid, ".", "_")
	exp := strconv.FormatInt(g.cfg.Now().Add(ttl).Unix(), 10)
	return uid + "." + exp + "." + g.sign(uid, exp)
}

func (g *Guard) sign(uid, exp string) string {
	m := hmac.New(sha256.New, g.cfg.TokenKey)
	m.Write([]byte(uid + "." + exp))
	return hex.EncodeToString(m.Sum(nil))
}

// VerifyToken 验令牌，返回 uid
func (g *Guard) VerifyToken(tok string) (string, error) {
	p := strings.Split(tok, ".")
	if len(p) != 3 {
		return "", errToken
	}
	exp, err := strconv.ParseInt(p[1], 10, 64)
	if err != nil || g.cfg.Now().Unix() > exp {
		return "", errToken
	}
	want, _ := hex.DecodeString(g.sign(p[0], p[1]))
	got, err := hex.DecodeString(p[2])
	if err != nil || !hmac.Equal(want, got) { // 要用常量时间比较
		return "", errToken
	}
	return p[0], nil
}

func (g *Guard) originOK(r *http.Request) bool {
	if len(g.cfg.AllowedOrigins) == 0 {
		return true
	}
	o := r.Header.Get("Origin")
	if o == "" {
		return !g.cfg.RejectNoOrigin
	}
	u, err := url.Parse(o)
	if err != nil {
		return false
	}
	for _, a := range g.cfg.AllowedOrigins {
		if a == "*" || strings.EqualFold(a, u.Host) || strings.EqualFold(a, u.Hostname()) {
			return true
		}
	}
	return false
}

func (g *Guard) clientIP(r *http.Request) string {
	if g.cfg.TrustProxy {
		if xff := r.Header.Get("X-Forwarded-For"); xff != "" {
			return strings.TrimSpace(strings.Split(xff, ",")[0])
		}
	}
	return hostOnly(r.RemoteAddr)
}

func hostOnly(addr string) string {
	if h, _, err := net.SplitHostPort(addr); err == nil {
		return h
	}
	return addr
}

// Middleware 套在 Hub（或别的 WebSocket 升级 handler）外面，不合格的请求根本走不到升级
func (g *Guard) Middleware(next http.Handler) http.Handler {
	return http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		now := g.cfg.Now()
		ip := g.clientIP(r)
		reject := func(code int, why string) {
			g.rejected.Add(1)
			g.count("conn_" + why)
			http.Error(w, why, code)
		}
		if g.isBanned(ip, now) {
			reject(http.StatusForbidden, "banned")
			return
		}
		if !g.originOK(r) {
			reject(http.StatusForbidden, "origin")
			return
		}
		uid := ""
		if len(g.cfg.TokenKey) > 0 {
			u, err := g.VerifyToken(r.URL.Query().Get("token"))
			if err != nil {
				reject(http.StatusUnauthorized, "token")
				return
			}
			uid = u
		}
		g.mu.Lock()
		if g.cfg.ConnRate.PerSec > 0 {
			b := g.connRate[ip]
			if b == nil {
				b = newBucket(g.cfg.ConnRate)
				g.connRate[ip] = b
			}
			if !b.take(1, now) {
				g.mu.Unlock()
				reject(http.StatusTooManyRequests, "conn_rate")
				return
			}
		}
		if g.cfg.MaxConnsPerIP > 0 && g.conns[ip] >= g.cfg.MaxConnsPerIP {
			g.mu.Unlock()
			reject(http.StatusTooManyRequests, "conn_limit")
			return
		}
		g.conns[ip]++
		g.addrIP[r.RemoteAddr] = ip
		g.addrUID[r.RemoteAddr] = uid
		g.mu.Unlock()
		defer func() { // Hub.ServeHTTP 会一直堵到会话结束，能走到这说明断开了
			g.mu.Lock()
			if g.conns[ip]--; g.conns[ip] <= 0 {
				delete(g.conns, ip)
			}
			delete(g.addrIP, r.RemoteAddr)
			delete(g.addrUID, r.RemoteAddr)
			g.mu.Unlock()
		}()
		next.ServeHTTP(w, r)
	})
}

// ==== NanoLink 默认信封和规则。演示服务和 Studio 同步在用，写自己的规则可以照着抄 ====

const (
	KindState = 1 // 槽位状态（最新值覆盖）
	KindEvent = 2 // 可靠事件
	KindHello = 3 // 握手
)

// DecodeNanoLink 拆 [kind u8][slot u16 LE][body…]
func DecodeNanoLink(f Frame) (Envelope, bool) {
	if len(f.Payload) < 3 {
		return Envelope{}, false
	}
	return Envelope{Kind: f.Payload[0], Slot: binary.LittleEndian.Uint16(f.Payload[1:3]), Body: f.Payload[3:]}, true
}

// NanoLinkRules 给 Studio 的变换同步用：10 个 float32，位置 3 + 四元数 4 + 缩放 3。
// 上限给得比较保守，按自己世界的大小和速度改
func NanoLinkRules() map[uint8]KindRule {
	return map[uint8]KindRule{
		KindState: {
			Name: "state", Lanes: 1 << LaneState, MinBody: 40, MaxBody: 40, Slots: 4096,
			Rate: RateLimit{PerSec: 240, Burst: 480},
			Fields: []FieldRule{
				{Offset: 0, Count: 3, HasRange: true, Min: -1e4, Max: 1e4, MaxRate: 200}, // 位置 ±1e4，每秒最多 200 单位
				{Offset: 12, Count: 4, HasRange: true, Min: -1.001, Max: 1.001, UnitNorm: 0.02},
				{Offset: 28, Count: 3, HasRange: true, Min: 0.001, Max: 1000},
			},
		},
		// 客户端只报方向和按键，位置服务器自己算（room.go）。轴值限 [-1,1]，NaN/Inf 直接拒
		KindInput: {
			Name: "input", Lanes: 1 << LaneInput, MinBody: 20, MaxBody: 20, Slots: 1,
			Rate:   RateLimit{PerSec: 120, Burst: 240},
			Fields: []FieldRule{{Offset: 4, Count: 3, HasRange: true, Min: -1, Max: 1}},
		},
		KindLeave: {Name: "leave", Lanes: 1 << LaneControl, MaxBody: 0, Slots: 1, Rate: RateLimit{PerSec: 2, Burst: 3}},
		KindChat:  {Name: "chat", Lanes: 1 << LaneControl, MinBody: 1, MaxBody: MaxChatBytes, Slots: 1, Rate: RateLimit{PerSec: 2, Burst: 5}},
		KindEvent: {Name: "event", Lanes: 1 << LaneControl, MaxBody: 1024, Slots: 1, Rate: RateLimit{PerSec: 20, Burst: 40}},
		KindHello: {Name: "hello", Lanes: 1 << LaneControl, MaxBody: 512, Slots: 1, Rate: RateLimit{PerSec: 2, Burst: 5}},
	}
}
