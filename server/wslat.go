// Package wslat 是一套 WebSocket 传输层，为跨境这种高延迟、抖动大的线路做的，两端写法一样。
//
// 大概做了这些：
//   - 16 字节二进制头，解码不分配内存，只搬字节不反射
//   - 全局递增序号 + 按序 FEC，丢一帧能补回来，载荷前面带 2 字节长度
//   - 接收端自适应去抖，目标延迟跟着实测抖动走，最低不少于半个 RTT
//   - 分优先级车道；状态类只留最新值，旧的直接扔，不排队
//   - TPing/TPong 量真实 RTT，再用它调令牌桶配额：变差就退，稳了再慢慢加
//   - 两端 SetNoDelay、大缓冲、保活；不是 TCP 就自动跳过
//
// 读写各一个协程，用的人只需要管 Send 和 OnMessage (≧▽≦)
package wslat

import (
	"context"
	"encoding/binary"
	"encoding/json"
	"errors"
	"math"
	"net"
	"net/http"
	"os"
	"sort"
	"sync"
	"sync/atomic"
	"time"

	"github.com/gorilla/websocket"
)

// ==== 线格式 ====

const (
	Version    = 1
	HeaderSize = 16
	// 别超 MTU：1500 减 IP 20、TCP 20、WS 帧头 6
	MaxPayload = 1400 - HeaderSize
	// FEC 累加器还得多放 2 字节长度前缀
	maxAcc = MaxPayload + 2
)

type Type uint8

const (
	TData Type = iota
	TParity
	TPing
	TPong
	TAck
	TNack
)

const (
	FlagFEC     uint8 = 1 << 0
	FlagLatest  uint8 = 1 << 1
	FlagControl uint8 = 1 << 2
)

const (
	LaneControl uint8 = 0
	LaneInput   uint8 = 1
	LaneState   uint8 = 2
	LaneBulk    uint8 = 3
	LaneCount         = 4
)

var (
	ErrShort   = errors.New("wslat: short buffer")
	ErrVersion = errors.New("wslat: bad version")
)

type Frame struct {
	Type    Type
	Flags   uint8
	Lane    uint8
	Prio    uint8
	Seq     uint32
	Group   uint32
	Index   uint16
	Payload []byte
}

func Encode(dst []byte, f Frame) int {
	dst[0] = byte(Version)<<4 | byte(f.Type)
	dst[1] = f.Flags
	dst[2] = f.Lane
	dst[3] = f.Prio
	binary.LittleEndian.PutUint32(dst[4:], f.Seq)
	binary.LittleEndian.PutUint32(dst[8:], f.Group)
	binary.LittleEndian.PutUint16(dst[12:], f.Index)
	binary.LittleEndian.PutUint16(dst[14:], uint16(len(f.Payload)))
	return HeaderSize + copy(dst[HeaderSize:], f.Payload)
}

func Decode(buf []byte, f *Frame) error {
	if len(buf) < HeaderSize {
		return ErrShort
	}
	if buf[0]>>4 != Version {
		return ErrVersion
	}
	f.Type = Type(buf[0] & 0x0F)
	f.Flags = buf[1]
	f.Lane = buf[2]
	f.Prio = buf[3]
	f.Seq = binary.LittleEndian.Uint32(buf[4:])
	f.Group = binary.LittleEndian.Uint32(buf[8:])
	f.Index = binary.LittleEndian.Uint16(buf[12:])
	n := int(binary.LittleEndian.Uint16(buf[14:]))
	if len(buf) < HeaderSize+n {
		return ErrShort
	}
	f.Payload = buf[HeaderSize : HeaderSize+n]
	return nil
}

func seqBefore(a, b uint32) bool { return int32(a-b) < 0 }

// ==== 网络估计 ====

// RTT 按 RFC6298 平滑，抖动用 |ΔOWD|/16 慢慢收
type rttEstimator struct {
	mu      sync.Mutex
	srtt    time.Duration
	rttvar  time.Duration
	jitter  time.Duration
	minRTT  time.Duration
	lastOWD time.Duration
	haveOWD bool
	samples uint64
}

func (r *rttEstimator) Sample(now time.Duration) {
	r.mu.Lock()
	defer r.mu.Unlock()
	if r.samples == 0 {
		r.srtt, r.minRTT = now, now
	} else {
		d := now - r.srtt
		if d < 0 {
			d = -d
		}
		r.rttvar = (3*r.rttvar + d) / 4
		r.srtt = (7*r.srtt + now) / 8
		if now < r.minRTT {
			r.minRTT = now
		}
	}
	r.samples++
}

func (r *rttEstimator) SampleOWD(owd time.Duration) {
	r.mu.Lock()
	defer r.mu.Unlock()
	if r.haveOWD {
		d := owd - r.lastOWD
		if d < 0 {
			d = -d
		}
		r.jitter = (15*r.jitter + d) / 16
	}
	r.lastOWD, r.haveOWD = owd, true
}

func (r *rttEstimator) Get() (srtt, jitter, minRTT time.Duration) {
	r.mu.Lock()
	defer r.mu.Unlock()
	return r.srtt, r.jitter, r.minRTT
}

// ==== FEC ====

// 每 K 个数据帧配 1 个异或校验帧，能救回丢掉的那一帧。
// 载荷头 2 字节是原长度，跟着一起异或回来，补零的部分就不会混进去
type fecEncoder struct {
	mu     sync.Mutex
	k      int
	idx    int
	group  uint32
	maxLen int
	acc    []byte
}

func newFECEncoder(k int) *fecEncoder {
	if k < 2 {
		k = 2
	}
	return &fecEncoder{k: k, acc: make([]byte, maxAcc)}
}

func (e *fecEncoder) Add(p []byte) (group uint32, index uint16, parity []byte) {
	e.mu.Lock()
	defer e.mu.Unlock()
	g, i := e.group, e.idx
	n := len(p)
	e.acc[0] ^= byte(n)
	e.acc[1] ^= byte(n >> 8)
	for j := 0; j < n; j++ {
		e.acc[2+j] ^= p[j]
	}
	if n+2 > e.maxLen {
		e.maxLen = n + 2
	}
	e.idx++
	if e.idx == e.k {
		out := append([]byte(nil), e.acc[:e.maxLen]...)
		e.idx, e.maxLen = 0, 0
		e.group++
		for j := range e.acc {
			e.acc[j] = 0
		}
		return g, uint16(i), out
	}
	return g, uint16(i), nil
}

type fecDecoder struct {
	mu      sync.Mutex
	k       int
	groups  map[uint32]map[uint16][]byte
	parity  map[uint32][]byte
	maxLive uint32
}

func newFECDecoder(k int) *fecDecoder {
	if k < 2 {
		k = 2
	}
	return &fecDecoder{k: k, groups: map[uint32]map[uint16][]byte{},
		parity: map[uint32][]byte{}, maxLive: 64}
}

// Put 收一帧。够条件恢复时，返回补出来的载荷和它在组里的下标，
// 真实序号要调用方自己换算，不能直接用校验帧的 Seq
func (d *fecDecoder) Put(group uint32, index uint16, payload []byte, isParity bool) (rec []byte, missingIndex int) {
	d.mu.Lock()
	defer d.mu.Unlock()
	missingIndex = -1
	if isParity {
		d.parity[group] = append([]byte(nil), payload...)
	} else {
		g := d.groups[group]
		if g == nil {
			g = map[uint16][]byte{}
			d.groups[group] = g
		}
		g[index] = append([]byte(nil), payload...)
	}
	if uint32(len(d.groups)) > d.maxLive {
		for gid := range d.groups {
			if gid+d.maxLive < group {
				delete(d.groups, gid)
				delete(d.parity, gid)
			}
		}
	}
	par := d.parity[group]
	g := d.groups[group]
	if par == nil || len(g) != d.k-1 {
		return nil, -1
	}
	for i := 0; i < d.k; i++ {
		if _, ok := g[uint16(i)]; !ok {
			if missingIndex >= 0 {
				return nil, -1
			}
			missingIndex = i
		}
	}
	if missingIndex < 0 {
		return nil, -1
	}
	out := append([]byte(nil), par...)
	for _, p := range g {
		n := len(p)
		out[0] ^= byte(n)
		out[1] ^= byte(n >> 8)
		for j := 0; j < n && j+2 < len(out); j++ {
			out[j+2] ^= p[j]
		}
	}
	ln := int(out[0]) | int(out[1])<<8
	if ln+2 > len(out) {
		return nil, -1
	}
	delete(d.parity, group)
	return out[2 : 2+ln], missingIndex
}

// ==== 去抖缓冲 ====

type JitterConfig struct {
	Min      time.Duration
	Max      time.Duration
	Base     time.Duration
	FrameDur time.Duration
}

func DefaultJitterConfig() JitterConfig {
	return JitterConfig{
		Min: 12 * time.Millisecond, Max: 320 * time.Millisecond,
		Base: 20 * time.Millisecond, FrameDur: 16 * time.Millisecond,
	}
}

type jslot struct {
	f    Frame
	used bool
}

type jitterBuffer struct {
	mu       sync.Mutex
	ring     []jslot
	mask     uint32
	next     uint32
	started  bool
	idle     time.Time
	cfg      JitterConfig
	target   time.Duration
	floor    time.Duration
	jitter   time.Duration
	lastIn   time.Time
	gaps     uint64
	late     uint64
	overruns uint64
}

func newJitterBuffer(cfg JitterConfig) *jitterBuffer {
	if cfg.FrameDur <= 0 {
		cfg.FrameDur = 16 * time.Millisecond
	}
	return &jitterBuffer{ring: make([]jslot, 1024), mask: 1023, cfg: cfg, target: cfg.Base}
}

// SetFloor 抬高目标下限，一般给半个 RTT，再快也快不过网络本身
func (b *jitterBuffer) SetFloor(d time.Duration) {
	b.mu.Lock()
	defer b.mu.Unlock()
	b.floor = d
	if b.target < d {
		b.target = d
	}
}

func (b *jitterBuffer) Insert(f Frame) {
	b.mu.Lock()
	defer b.mu.Unlock()
	now := time.Now()
	if !b.lastIn.IsZero() {
		d := now.Sub(b.lastIn) - b.cfg.FrameDur
		if d < 0 {
			d = -d
		}
		b.jitter = (15*b.jitter + d) / 16
		b.target = clampDur(b.cfg.Base+2*b.jitter, b.cfg.Min, b.cfg.Max)
		if b.target < b.floor {
			b.target = b.floor
		}
	}
	b.lastIn = now
	if !b.started {
		b.started = true
		// 从 FEC 组的开头算起。万一流的第一帧就丢了，校验帧还能补回来，不会被当迟到
		b.next = f.Seq - uint32(f.Index)
	}
	if seqBefore(f.Seq, b.next) {
		b.late++
		return
	}
	s := &b.ring[f.Seq&b.mask]
	if s.used && s.f.Seq != f.Seq {
		b.overruns++
	}
	s.f, s.used = f, true
}

func clampDur(d, lo, hi time.Duration) time.Duration {
	if d < lo {
		return lo
	}
	if d > hi {
		return hi
	}
	return d
}

func (b *jitterBuffer) Target() time.Duration {
	b.mu.Lock()
	defer b.mu.Unlock()
	return b.target
}

func (b *jitterBuffer) Pop() (Frame, bool) {
	b.mu.Lock()
	defer b.mu.Unlock()
	return b.popLocked()
}

// 要先拿着锁，里面不能再调 Pop
func (b *jitterBuffer) popLocked() (Frame, bool) {
	if !b.started {
		return Frame{}, false
	}
	now := time.Now()
	if s := &b.ring[b.next&b.mask]; s.used && s.f.Seq == b.next {
		f := s.f
		s.used = false
		b.next++
		b.idle = now
		return f, true
	}
	if b.idle.IsZero() {
		b.idle = now
	}
	if now.Sub(b.idle) < b.target {
		return Frame{}, false
	}
	for i := uint32(1); i < b.mask; i++ {
		cand := b.next + i
		if s := &b.ring[cand&b.mask]; s.used && s.f.Seq == cand {
			b.next = cand
			b.gaps += uint64(i)
			b.idle = now
			return b.popLocked()
		}
	}
	return Frame{}, false
}

func (b *jitterBuffer) Stats() (gaps, late, overruns uint64) {
	b.mu.Lock()
	defer b.mu.Unlock()
	return b.gaps, b.late, b.overruns
}

// ==== 发送配额 ====

type pacer struct {
	mu     sync.Mutex
	rate   float64
	burst  float64
	tokens float64
	last   time.Time
	floor  float64
	ceil   float64
}

func newPacer(bytesPerSec float64) *pacer {
	if bytesPerSec < 4096 {
		bytesPerSec = 4096
	}
	return &pacer{
		rate: bytesPerSec, burst: bytesPerSec / 20, tokens: bytesPerSec / 20,
		last: time.Now(), floor: bytesPerSec / 8, ceil: bytesPerSec * 4,
	}
}

func (p *pacer) Govern(srtt, jitter, minRTT time.Duration) {
	p.mu.Lock()
	defer p.mu.Unlock()
	degraded := (minRTT > 0 && srtt > 2*minRTT) || jitter > 20*time.Millisecond
	if degraded {
		p.rate = math.Max(p.floor, p.rate*0.85)
	} else {
		p.rate = math.Min(p.ceil, p.rate+p.ceil*0.02)
	}
	p.burst = math.Max(p.rate/20, 512)
}

func (p *pacer) Take(n int) time.Duration {
	p.mu.Lock()
	defer p.mu.Unlock()
	now := time.Now()
	p.tokens = math.Min(p.burst, p.tokens+now.Sub(p.last).Seconds()*p.rate)
	p.last = now
	p.tokens -= float64(n)
	if p.tokens >= 0 {
		return 0
	}
	return time.Duration(-p.tokens / p.rate * float64(time.Second))
}

func (p *pacer) Rate() float64 {
	p.mu.Lock()
	defer p.mu.Unlock()
	return p.rate
}

// ==== 车道 ====

type out struct {
	lane uint8
	prio uint8
	slot uint16
	data []byte
}

type lanes struct {
	mu       sync.Mutex
	reliable [LaneCount][][]byte
	latest   [LaneCount]map[uint16][]byte
	maxDepth int
	maxSlots int
	dropped  uint64
}

func newLanes(maxDepth int) *lanes {
	l := &lanes{maxDepth: maxDepth, maxSlots: maxDepth}
	for i := range l.latest {
		l.latest[i] = map[uint16][]byte{}
	}
	return l
}

func prioOf(lane uint8) uint8 {
	switch lane {
	case LaneControl:
		return 3
	case LaneInput:
		return 2
	case LaneState:
		return 1
	}
	return 0
}

func (l *lanes) Push(lane uint8, slot uint16, p []byte) {
	l.mu.Lock()
	defer l.mu.Unlock()
	if lane == LaneState || lane == LaneBulk {
		if len(l.latest[lane]) >= l.maxSlots {
			l.latest[lane] = map[uint16][]byte{} // 槽位多到失控就整个清掉重来
		}
		l.latest[lane][slot] = p
		return
	}
	if len(l.reliable[lane]) >= l.maxDepth {
		l.reliable[lane] = l.reliable[lane][1:]
		l.dropped++
	}
	l.reliable[lane] = append(l.reliable[lane], p)
}

// Drain 先拿可靠队列再拿最新值，总量不超过 maxBytes
func (l *lanes) Drain(maxBytes int) []out {
	l.mu.Lock()
	defer l.mu.Unlock()
	var outs []out
	n := 0
	for lane := uint8(0); lane < LaneCount; lane++ {
		for len(l.reliable[lane]) > 0 && n < maxBytes {
			p := l.reliable[lane][0]
			l.reliable[lane] = l.reliable[lane][1:]
			outs = append(outs, out{lane, prioOf(lane), 0, p})
			n += len(p)
		}
	}
	for lane := uint8(0); lane < LaneCount; lane++ {
		if n >= maxBytes {
			break
		}
		keys := make([]int, 0, len(l.latest[lane]))
		for s := range l.latest[lane] {
			keys = append(keys, int(s))
		}
		sort.Ints(keys) // 按槽号排序，回放好复现
		for _, k := range keys {
			if n >= maxBytes {
				break
			}
			p := l.latest[lane][uint16(k)]
			delete(l.latest[lane], uint16(k))
			outs = append(outs, out{lane, prioOf(lane), uint16(k), p})
			n += len(p)
		}
	}
	return outs
}

func (l *lanes) Backlog() int {
	l.mu.Lock()
	defer l.mu.Unlock()
	n := 0
	for i := range l.reliable {
		n += len(l.reliable[i])
	}
	return n
}

// ==== 采样 ====

type Sample struct {
	TS       int64   `json:"ts_us"`
	RTTUS    int64   `json:"rtt_us"`
	JitterUS int64   `json:"jitter_us"`
	TargetUS int64   `json:"target_us"`
	Rate     float64 `json:"rate"`
	Backlog  int     `json:"backlog"`
	Gaps     uint64  `json:"gaps"`
	Late     uint64  `json:"late"`
	Overruns uint64  `json:"overruns"`
}

type Metrics struct {
	mu      sync.Mutex
	ring    []Sample
	cursor  int
	filled  int
	enabled atomic.Bool
	srtt    *rttEstimator
	jb      *jitterBuffer
	pacer   *pacer
	lanes   *lanes
}

func newMetrics(r *rttEstimator, jb *jitterBuffer, p *pacer, l *lanes) *Metrics {
	return &Metrics{ring: make([]Sample, 2048), srtt: r, jb: jb, pacer: p, lanes: l}
}

func (m *Metrics) Enable() { m.enabled.Store(true) }

func (m *Metrics) Sample() {
	if !m.enabled.Load() {
		return
	}
	srtt, jitter, _ := m.srtt.Get()
	gaps, late, over := m.jb.Stats()
	s := Sample{
		TS: time.Now().UnixMicro(), RTTUS: srtt.Microseconds(),
		JitterUS: jitter.Microseconds(), TargetUS: m.jb.Target().Microseconds(),
		Rate: m.pacer.Rate(), Backlog: m.lanes.Backlog(),
		Gaps: gaps, Late: late, Overruns: over,
	}
	m.mu.Lock()
	m.ring[m.cursor] = s
	m.cursor = (m.cursor + 1) % len(m.ring)
	if m.filled < len(m.ring) {
		m.filled++
	}
	m.mu.Unlock()
}

func (m *Metrics) Snapshot() []Sample {
	m.mu.Lock()
	defer m.mu.Unlock()
	out := make([]Sample, 0, m.filled)
	for i := 0; i < m.filled; i++ {
		out = append(out, m.ring[(m.cursor-m.filled+i+len(m.ring))%len(m.ring)])
	}
	return out
}

// Quantile 取 RTT 分位数，看 p50/p95 用
func (m *Metrics) Quantile(q float64) time.Duration {
	s := m.Snapshot()
	if len(s) == 0 {
		return 0
	}
	v := make([]int64, len(s))
	for i := range s {
		v[i] = s[i].RTTUS
	}
	sort.Slice(v, func(a, b int) bool { return v[a] < v[b] })
	i := int(float64(len(v)-1) * q)
	return time.Duration(v[i]) * time.Microsecond
}

func (m *Metrics) DumpJSON(path string) error {
	b, err := json.Marshal(m.Snapshot())
	if err != nil {
		return err
	}
	return os.WriteFile(path, b, 0o644)
}

// ==== 链路公共部分 ====

// 不是 TCP（比如 WASM 桥接的 Conn）断言会失败，跳过就行
func tuneConn(c *websocket.Conn, rcv, snd int) {
	tc, ok := c.UnderlyingConn().(*net.TCPConn)
	if !ok {
		return
	}
	tc.SetNoDelay(true) // 关掉 Nagle，它是抖动大户
	if rcv > 0 {
		tc.SetReadBuffer(rcv)
	}
	if snd > 0 {
		tc.SetWriteBuffer(snd)
	}
	tc.SetKeepAlive(true)
	tc.SetKeepAlivePeriod(15 * time.Second)
}

type pend struct {
	id   uint16
	ping bool
}

type link struct {
	conn    *websocket.Conn
	lanes   *lanes
	pacer   *pacer
	fec     *fecEncoder
	fdec    *fecDecoder
	fecK    int
	jb      *jitterBuffer
	rtt     *rttEstimator
	met     *Metrics
	seq     uint32
	pingID  uint16
	pingAt  [256]atomic.Int64
	wake    chan struct{}
	pongMu  sync.Mutex
	pongIDs []pend
	pingInt time.Duration
	closed  chan struct{}
	once    sync.Once
}

func newLink(c *websocket.Conn, fecK int, rate float64, jcfg JitterConfig) *link {
	if fecK < 2 {
		fecK = 2
	}
	l := &link{
		conn: c, lanes: newLanes(4096), pacer: newPacer(rate),
		fec: newFECEncoder(fecK), fdec: newFECDecoder(fecK), fecK: fecK,
		jb: newJitterBuffer(jcfg), rtt: &rttEstimator{},
		wake: make(chan struct{}, 1), pingInt: 200 * time.Millisecond,
		closed: make(chan struct{}),
	}
	l.met = newMetrics(l.rtt, l.jb, l.pacer, l.lanes)
	return l
}

func (l *link) signal() {
	select {
	case l.wake <- struct{}{}:
	default:
	}
}

func (l *link) Send(lane uint8, slot uint16, p []byte) {
	if len(p) > MaxPayload {
		p = p[:MaxPayload]
	}
	l.lanes.Push(lane, slot, p)
	l.signal()
}

func (l *link) Close() {
	l.once.Do(func() {
		close(l.closed)
		if l.conn != nil { // 测试或嵌入时可能没有真连接
			l.conn.Close()
		}
	})
}

// ping 里带发送时刻，回来一减就是 RTT，不用管两边时钟准不准
func (l *link) sendPing() {
	id := l.pingID
	l.pingID++
	l.pingAt[id&255].Store(time.Now().UnixMicro())
	l.enqueuePong(id, true)
}

func (l *link) enqueuePong(id uint16, isPing bool) {
	l.pongMu.Lock()
	l.pongIDs = append(l.pongIDs, pend{id, isPing})
	l.pongMu.Unlock()
	l.signal()
}

func (l *link) flushPongs(buf []byte) {
	l.pongMu.Lock()
	ids := l.pongIDs
	l.pongIDs = nil
	l.pongMu.Unlock()
	for _, e := range ids {
		var p [2]byte
		binary.LittleEndian.PutUint16(p[:], e.id)
		typ := TPong
		if e.ping {
			typ = TPing
		}
		n := Encode(buf, Frame{Type: typ, Lane: LaneControl, Prio: 3, Payload: p[:]})
		l.conn.SetWriteDeadline(time.Now().Add(time.Second))
		if l.conn.WriteMessage(websocket.BinaryMessage, buf[:n]) != nil {
			l.Close()
			return
		}
	}
}

func (l *link) writeLoop() {
	tick := time.NewTicker(4 * time.Millisecond)
	defer tick.Stop()
	probe := time.NewTicker(l.pingInt)
	defer probe.Stop()
	buf := make([]byte, HeaderSize+MaxPayload)

	flush := func() bool {
		l.flushPongs(buf)
		budget := int(l.pacer.Rate() * 0.004)
		if budget < 256 {
			budget = 256
		}
		for _, o := range l.lanes.Drain(budget) {
			seq := l.seq
			l.seq++
			g, i, par := l.fec.Add(o.data)
			n := Encode(buf, Frame{
				Type: TData, Lane: o.lane, Prio: o.prio,
				Seq: seq, Group: g, Index: i, Payload: o.data,
			})
			if w := l.pacer.Take(n); w > 0 {
				time.Sleep(w)
			}
			l.conn.SetWriteDeadline(time.Now().Add(2 * time.Second))
			if l.conn.WriteMessage(websocket.BinaryMessage, buf[:n]) != nil {
				l.Close()
				return false
			}
			if par != nil {
				m := Encode(buf, Frame{
					Type: TParity, Lane: o.lane, Seq: seq,
					Group: g, Index: i, Payload: par,
				})
				l.conn.WriteMessage(websocket.BinaryMessage, buf[:m])
			}
		}
		return true
	}

	for {
		select {
		case <-l.closed:
			return
		case <-probe.C:
			srtt, jitter, minRTT := l.rtt.Get()
			l.pacer.Govern(srtt, jitter, minRTT)
			l.jb.SetFloor(srtt / 2)
			l.met.Sample()
			l.sendPing()
		case <-l.wake:
			if !flush() {
				return
			}
		case <-tick.C:
			if !flush() {
				return
			}
		}
	}
}

// ingest 处理收到的一条消息：拆帧、FEC 恢复、去抖、回调
func (l *link) ingest(b []byte, onMessage func(Frame)) {
	var f Frame
	if err := Decode(b, &f); err != nil {
		return
	}
	switch f.Type {
	case TPing:
		if len(f.Payload) >= 2 {
			l.enqueuePong(binary.LittleEndian.Uint16(f.Payload), false)
		} else {
			l.enqueuePong(0, false)
		}
		return
	case TPong:
		if len(f.Payload) < 2 {
			return
		}
		id := binary.LittleEndian.Uint16(f.Payload)
		ts := l.pingAt[id&255].Load()
		if ts == 0 {
			return
		}
		l.pingAt[id&255].Store(0)
		if rtt := time.Duration(time.Now().UnixMicro()-ts) * time.Microsecond; rtt > 0 {
			l.rtt.Sample(rtt)
			l.rtt.SampleOWD(rtt / 2)
		}
		return
	case TParity:
		rec, missing := l.fdec.Put(f.Group, f.Index, f.Payload, true)
		if rec == nil {
			return
		}
		// 校验帧带的是组里最后一帧的序号，丢的那帧要按下标倒推
		l.jb.Insert(Frame{Type: TData, Lane: f.Lane, Prio: prioOf(f.Lane),
			Seq: f.Seq - uint32(l.fecK-1-missing), Index: uint16(missing), Payload: rec})
	case TData:
		l.jb.Insert(f)
		// 数据帧也得喂给 FEC 组，不然校验帧永远凑不齐
		if rec, missing := l.fdec.Put(f.Group, f.Index, f.Payload, false); rec != nil {
			l.jb.Insert(Frame{Type: TData, Lane: f.Lane, Prio: prioOf(f.Lane),
				Seq: f.Seq - uint32(f.Index) + uint32(missing), Index: uint16(missing), Payload: rec})
		}
	default:
		return
	}
	if onMessage != nil {
		for {
			got, ok := l.jb.Pop()
			if !ok {
				break
			}
			onMessage(got)
		}
	}
}

// readLoop 一返回就说明链路断了
func (l *link) readLoop(onMessage func(Frame)) {
	defer l.Close()
	for {
		_, b, err := l.conn.ReadMessage()
		if err != nil {
			return
		}
		l.ingest(b, onMessage)
	}
}

// ==== 服务端 ====

type ServerOptions struct {
	FECGroup  int
	BaseRate  float64
	Jitter    JitterConfig
	ReadBuf   int
	WriteBuf  int
	PingEvery time.Duration
	OnMessage func(*Session, Frame)
}

type Hub struct {
	mu       sync.RWMutex
	sessions map[*Session]struct{}
	opt      ServerOptions
}

func NewHub(opt ServerOptions) *Hub {
	if opt.FECGroup == 0 {
		opt.FECGroup = 8
	}
	if opt.BaseRate == 0 {
		opt.BaseRate = 1 << 20
	}
	if opt.Jitter.Min == 0 {
		opt.Jitter = DefaultJitterConfig()
	}
	if opt.ReadBuf == 0 {
		opt.ReadBuf = 1 << 20
	}
	if opt.WriteBuf == 0 {
		opt.WriteBuf = 1 << 20
	}
	if opt.PingEvery == 0 {
		opt.PingEvery = 200 * time.Millisecond
	}
	return &Hub{sessions: map[*Session]struct{}{}, opt: opt}
}

var upgrader = websocket.Upgrader{
	ReadBufferSize: 4096, WriteBufferSize: 4096,
	CheckOrigin: func(*http.Request) bool { return true },
}

type Session struct {
	hub *Hub
	*link
}

func (h *Hub) ServeHTTP(w http.ResponseWriter, r *http.Request) {
	c, err := upgrader.Upgrade(w, r, nil)
	if err != nil {
		return
	}
	tuneConn(c, h.opt.ReadBuf, h.opt.WriteBuf)
	s := &Session{hub: h, link: newLink(c, h.opt.FECGroup, h.opt.BaseRate, h.opt.Jitter)}
	s.pingInt = h.opt.PingEvery
	h.mu.Lock()
	h.sessions[s] = struct{}{}
	h.mu.Unlock()
	go s.writeLoop()
	s.readLoop(func(f Frame) {
		if h.opt.OnMessage != nil {
			h.opt.OnMessage(s, f)
		}
	})
	h.mu.Lock()
	delete(h.sessions, s)
	h.mu.Unlock()
}

func (h *Hub) Broadcast(lane uint8, slot uint16, p []byte) {
	h.mu.RLock()
	for s := range h.sessions {
		s.Send(lane, slot, p)
	}
	h.mu.RUnlock()
}

// BroadcastExcept 发给除 ex 以外的会话（状态同步没必要回显给自己）
func (h *Hub) BroadcastExcept(ex *Session, lane uint8, slot uint16, p []byte) {
	h.mu.RLock()
	for s := range h.sessions {
		if s != ex {
			s.Send(lane, slot, p)
		}
	}
	h.mu.RUnlock()
}

func (h *Hub) Count() int {
	h.mu.RLock()
	defer h.mu.RUnlock()
	return len(h.sessions)
}

func (h *Hub) Close() {
	h.mu.Lock()
	for s := range h.sessions {
		s.Close()
	}
	h.sessions = map[*Session]struct{}{}
	h.mu.Unlock()
}

func ListenAndServe(addr string, h *Hub) error { return http.ListenAndServe(addr, h) }

func Serve(ctx context.Context, addr string, h *Hub) error {
	srv := &http.Server{
		Addr: addr, Handler: h,
	}
	go func() {
		<-ctx.Done()
		h.Close()
		srv.Shutdown(context.Background())
	}()
	return srv.ListenAndServe()
}

// ==== 客户端 ====

type ClientOptions struct {
	URL       string
	Dialer    *websocket.Dialer
	FECGroup  int
	BaseRate  float64
	Jitter    JitterConfig
	ReadBuf   int
	WriteBuf  int
	PingEvery time.Duration
	OnMessage func(Frame)
	OnMetrics func(*Metrics)
}

type Client struct {
	*link
	onMessage func(Frame)
}

func Dial(ctx context.Context, opt ClientOptions) (*Client, error) {
	if opt.Dialer == nil {
		opt.Dialer = websocket.DefaultDialer
	}
	if opt.FECGroup == 0 {
		opt.FECGroup = 8
	}
	if opt.BaseRate == 0 {
		opt.BaseRate = 1 << 20
	}
	if opt.Jitter.Min == 0 {
		opt.Jitter = DefaultJitterConfig()
	}
	if opt.ReadBuf == 0 {
		opt.ReadBuf = 1 << 20
	}
	if opt.WriteBuf == 0 {
		opt.WriteBuf = 1 << 20
	}
	if opt.PingEvery == 0 {
		opt.PingEvery = 200 * time.Millisecond
	}
	c, _, err := opt.Dialer.DialContext(ctx, opt.URL, nil)
	if err != nil {
		return nil, err
	}
	tuneConn(c, opt.ReadBuf, opt.WriteBuf)
	cl := &Client{link: newLink(c, opt.FECGroup, opt.BaseRate, opt.Jitter),
		onMessage: opt.OnMessage}
	cl.pingInt = opt.PingEvery
	if opt.OnMetrics != nil {
		opt.OnMetrics(cl.met)
	}
	return cl, nil
}

// Run 起读写协程，直到断开或 ctx 结束
func (c *Client) Run(ctx context.Context) {
	var wg sync.WaitGroup
	wg.Add(1)
	go func() { defer wg.Done(); c.writeLoop() }()
	go func() {
		select {
		case <-ctx.Done():
			c.Close()
		case <-c.closed:
		}
	}()
	c.readLoop(c.onMessage)
	wg.Wait()
}
