package wslat

import (
	"context"
	"encoding/binary"
	"math"
	"net/http"
	"net/http/httptest"
	"strings"
	"sync"
	"testing"
	"time"

	"github.com/gorilla/websocket"
)

type clock struct{ t time.Time }

func (c *clock) now() time.Time      { return c.t }
func (c *clock) adv(d time.Duration) { c.t = c.t.Add(d) }
func newClock() *clock               { return &clock{t: time.Unix(1_700_000_000, 0)} }
func testGuard(c *clock, cfg GuardConfig) (*Guard, *sessState) {
	if cfg.Rules == nil {
		cfg.Rules = NanoLinkRules()
	}
	cfg.Now = c.now
	g := NewGuard(cfg)
	return g, &sessState{ip: "1.2.3.4", frames: newBucket(g.cfg.Frames), bytes: newBucket(g.cfg.Bytes),
		perKind: map[uint8]*bucket{}, motions: map[motionKey]*motion{}}
}

func stateMsg(pos [3]float32, quat [4]float32, scale [3]float32) []byte {
	b := make([]byte, 3+40)
	b[0] = KindState
	f := append(append(pos[:], quat[:]...), scale[:]...)
	for i, v := range f {
		binary.LittleEndian.PutUint32(b[3+4*i:], math.Float32bits(v))
	}
	return b
}

var okQuat = [4]float32{0, 0, 0, 1}
var okScale = [3]float32{1, 1, 1}

func frame(lane uint8, p []byte) Frame { return Frame{Type: TData, Lane: lane, Payload: p} }
func code(v *Violation) string {
	if v == nil {
		return ""
	}
	return v.Code
}

func TestStaticValidation(t *testing.T) {
	c := newClock()
	g, st := testGuard(c, GuardConfig{})
	good := stateMsg([3]float32{1, 2, 3}, okQuat, okScale)
	if v := g.inspect(st, nil, frame(LaneState, good), c.now()); v != nil {
		t.Fatalf("合法消息被拒: %+v", v)
	}
	nan := stateMsg([3]float32{float32(math.NaN()), 0, 0}, okQuat, okScale)
	inf := stateMsg([3]float32{float32(math.Inf(1)), 0, 0}, okQuat, okScale)
	far := stateMsg([3]float32{2e4, 0, 0}, okQuat, okScale)
	badQ := stateMsg([3]float32{0, 0, 0}, [4]float32{0, 0, 0, 1.5}, okScale)
	zeroS := stateMsg([3]float32{0, 0, 0}, okQuat, [3]float32{0, 1, 1})
	slot := append([]byte(nil), good...)
	slot[1], slot[2] = 0xff, 0x7f
	cases := []struct {
		name string
		f    Frame
		want string
	}{
		{"NaN", frame(LaneState, nan), VBadFloat},
		{"Inf", frame(LaneState, inf), VBadFloat},
		{"越界", frame(LaneState, far), VRange},
		{"四元数非单位", frame(LaneState, badQ), VRange}, // 1.5 会先撞上范围检查，单位长度放到下一条单独测
		{"缩放为 0", frame(LaneState, zeroS), VRange},
		{"错误车道", frame(LaneControl, good), VLane},
		{"过短", frame(LaneState, good[:20]), VLength},
		{"过长", frame(LaneState, append(append([]byte(nil), good...), 0)), VLength},
		{"槽位越界", frame(LaneState, slot), VSlot},
		{"未知 kind", frame(LaneControl, []byte{99, 0, 0}), VUnknown},
		{"信封过短", frame(LaneControl, []byte{1}), VMalformed},
	}
	for _, tc := range cases {
		if got := code(g.inspect(st, nil, tc.f, c.now())); got != tc.want {
			t.Errorf("%s: want %s got %q", tc.name, tc.want, got)
		}
	}
	// 分量没越界但长度不是 1
	skew := stateMsg([3]float32{0, 0, 0}, [4]float32{0.5, 0.5, 0.5, 0.9}, okScale)
	if got := code(g.inspect(st, nil, frame(LaneState, skew), c.now())); got != VNorm {
		t.Errorf("非单位四元数: want %s got %q", VNorm, got)
	}
}

func TestMotionBudget(t *testing.T) {
	c := newClock()
	g, st := testGuard(c, GuardConfig{}) // 200/s × 2s 窗口，预算最多 400
	send := func(x float32) *Violation {
		return g.inspect(st, nil, frame(LaneState, stateMsg([3]float32{x, 0, 0}, okQuat, okScale)), c.now())
	}
	if v := send(0); v != nil {
		t.Fatal(v)
	}
	// 60Hz、100 单位/秒老老实实跑 10 秒，一次都不该误伤
	x := float32(0)
	for i := 0; i < 600; i++ {
		c.adv(time.Second / 60)
		x += 100.0 / 60
		if v := send(x); v != nil {
			t.Fatalf("匀速移动在第 %d 帧被误判: %+v", i, v)
		}
	}
	// 去抖缓冲一口气吐 10 条，每条挪 3，应该放行
	for i := 0; i < 10; i++ {
		x += 3
		if v := send(x); v != nil {
			t.Fatalf("成批到达被误判: %+v", v)
		}
	}
	// 一下跳 5000，不行
	last := x
	if got := code(send(x + 5000)); got != VSpeed {
		t.Fatalf("瞬移应判 %s，实际 %q", VSpeed, got)
	}
	// 被拒的那条不能污染历史，从上个合法位置接着走要能过
	c.adv(50 * time.Millisecond)
	if v := send(last + 2); v != nil {
		t.Fatalf("被拒消息污染了历史: %+v", v)
	}
	// 卡了 1.5 秒后挪 150 (约 100/s × 1.5s)，没毛病
	c.adv(1500 * time.Millisecond)
	if v := send(last + 2 + 150); v != nil {
		t.Fatalf("网络停顿后的合法位移被误判: %+v", v)
	}
	// 一直 400/s（上限两倍）。预算起步 400，每秒净亏 200，大概 2 秒内一定被抓
	caught := -1
	for i := 0; i < 600 && caught < 0; i++ {
		c.adv(time.Second / 60)
		x = last + 152 + float32(i+1)*400/60
		if send(x) != nil {
			caught = i
		}
	}
	if caught < 0 || caught > 240 {
		t.Fatalf("持续 2 倍超速应在 ~2s 内被抓，caught=%d", caught)
	}
	// 服务器传送后 Reset 一下，新位置就合法了
	g.states[nil] = st
	g.Reset(nil, KindState, 0)
	if v := send(9000); v != nil {
		t.Fatalf("Reset 后首个样本应放行: %+v", v)
	}
}

func TestKindRateAndGlobalRate(t *testing.T) {
	c := newClock()
	g, st := testGuard(c, GuardConfig{})
	ev := frame(LaneControl, []byte{KindEvent, 0, 0, 'h', 'i'})
	pass, drop := 0, 0
	for i := 0; i < 100; i++ { // 同一瞬间 100 条，事件桶的 burst 是 40
		if g.inspect(st, nil, ev, c.now()) == nil {
			pass++
		} else {
			drop++
		}
	}
	if pass != 40 || drop != 60 {
		t.Fatalf("事件限速 pass=%d drop=%d (want 40/60)", pass, drop)
	}
	c.adv(time.Second) // 回 20 个
	pass = 0
	for i := 0; i < 100; i++ {
		if g.inspect(st, nil, ev, c.now()) == nil {
			pass++
		}
	}
	if pass != 20 {
		t.Fatalf("1s 后应恢复 20 个令牌，实际 %d", pass)
	}
	// 全局字节限速
	g2, st2 := testGuard(c, GuardConfig{Bytes: RateLimit{PerSec: 1000, Burst: 2000}, Rules: map[uint8]KindRule{1: {Name: "x"}}})
	big := frame(0, append([]byte{1, 0, 0}, make([]byte, 900)...))
	n := 0
	for i := 0; i < 10; i++ {
		if g2.inspect(st2, nil, big, c.now()) == nil {
			n++
		}
	}
	if n != 2 {
		t.Fatalf("字节桶 2000 / 每条 916 → 应放行 2 条，实际 %d", n)
	}
}

func TestScoreDecayAndCheckHook(t *testing.T) {
	c := newClock()
	var hookErr error
	rules := NanoLinkRules()
	ev := rules[KindEvent]
	ev.Check = func(*Session, uint16, []byte) error { return hookErr }
	rules[KindEvent] = ev
	g, st := testGuard(c, GuardConfig{Rules: rules})
	nan := frame(LaneState, stateMsg([3]float32{float32(math.NaN())}, okQuat, okScale))
	for i := 0; i < 3; i++ { // 3 × 25 = 75
		v := g.inspect(st, nil, nan, c.now())
		g.charge(st, v, c.now())
	}
	if st.score != 75 {
		t.Fatalf("score=%v want 75", st.score)
	}
	c.adv(10 * time.Second) // 每秒掉 5 分，剩 25
	v := g.inspect(st, nil, nan, c.now())
	g.charge(st, v, c.now())
	if math.Abs(st.score-50) > 1e-9 {
		t.Fatalf("衰减后再加 25 应为 50，实际 %v", st.score)
	}
	hookErr = errString("技能冷却中")
	if got := code(g.inspect(st, nil, frame(LaneControl, []byte{KindEvent, 0, 0}), c.now())); got != VCheck {
		t.Fatalf("业务钩子拒绝应记 %s，实际 %q", VCheck, got)
	}
	hookErr = nil
	if v := g.inspect(st, nil, frame(LaneControl, []byte{KindEvent, 0, 0}), c.now()); v != nil {
		t.Fatalf("钩子放行后应通过: %+v", v)
	}
}

type errString string

func (e errString) Error() string { return string(e) }

func TestToken(t *testing.T) {
	c := newClock()
	g, _ := testGuard(c, GuardConfig{TokenKey: []byte("k")})
	tok := g.IssueToken("alice.x", time.Minute)
	if uid, err := g.VerifyToken(tok); err != nil || uid != "alice_x" {
		t.Fatalf("合法令牌: %q %v", uid, err)
	}
	p := strings.Split(tok, ".")
	forged := []string{
		"bob." + p[1] + "." + p[2],                        // 换用户
		p[0] + ".9999999999." + p[2],                      // 延长有效期
		p[0] + "." + p[1] + "." + strings.Repeat("0", 64), // 伪造签名
		"garbage", "", "a.b.c",
	}
	for _, f := range forged {
		if _, err := g.VerifyToken(f); err == nil {
			t.Errorf("伪造令牌被接受: %q", f)
		}
	}
	c.adv(2 * time.Minute)
	if _, err := g.VerifyToken(tok); err == nil {
		t.Error("过期令牌被接受")
	}
	other := NewGuard(GuardConfig{TokenKey: []byte("other"), Now: c.now})
	if _, err := other.VerifyToken(g.IssueToken("a", time.Hour)); err == nil {
		t.Error("不同密钥签发的令牌被接受")
	}
}

func TestMiddleware(t *testing.T) {
	c := newClock()
	hold := make(chan struct{})
	g, _ := testGuard(c, GuardConfig{AllowedOrigins: []string{"play.example.com"}, TokenKey: []byte("k"),
		MaxConnsPerIP: 2, ConnRate: RateLimit{PerSec: -1}, BanAfterKicks: 2})
	h := g.Middleware(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) { <-hold; w.WriteHeader(200) }))
	tok := g.IssueToken("u", time.Hour)
	do := func(origin, token, remote string) int {
		r := httptest.NewRequest("GET", "/ws?token="+token, nil)
		r.RemoteAddr = remote
		if origin != "" {
			r.Header.Set("Origin", origin)
		}
		w := httptest.NewRecorder()
		h.ServeHTTP(w, r)
		return w.Code
	}
	if code := do("https://evil.example.org", tok, "9.9.9.9:1"); code != 403 {
		t.Errorf("陌生 Origin 应 403，实际 %d", code)
	}
	if code := do("https://play.example.com", "", "9.9.9.9:1"); code != 401 {
		t.Errorf("缺令牌应 401，实际 %d", code)
	}
	if code := do("https://play.example.com", "x.1.2", "9.9.9.9:1"); code != 401 {
		t.Errorf("坏令牌应 401，实际 %d", code)
	}
	// 并发上限：放两个进去堵着，第三个吃 429
	var wg sync.WaitGroup
	for i := 0; i < 2; i++ {
		wg.Add(1)
		go func(i int) { defer wg.Done(); do("https://play.example.com", tok, "8.8.8.8:"+string(rune('1'+i))) }(i)
	}
	deadline := time.Now().Add(time.Second)
	for time.Now().Before(deadline) {
		g.mu.Lock()
		n := g.conns["8.8.8.8"]
		g.mu.Unlock()
		if n == 2 {
			break
		}
		time.Sleep(time.Millisecond)
	}
	if code := do("https://play.example.com", tok, "8.8.8.8:9"); code != 429 {
		t.Errorf("超并发应 429，实际 %d", code)
	}
	close(hold)
	wg.Wait()
	g.mu.Lock()
	left := len(g.conns) + len(g.addrIP)
	g.mu.Unlock()
	if left != 0 {
		t.Errorf("连接结束后计数应清零，残留 %d", left)
	}
	// 踢两次就封，到点自己解
	g.recordKick("6.6.6.6", c.now())
	g.recordKick("6.6.6.6", c.now())
	if code := do("https://play.example.com", tok, "6.6.6.6:1"); code != 403 {
		t.Errorf("被封 IP 应 403，实际 %d", code)
	}
	c.adv(16 * time.Minute)
	if g.isBanned("6.6.6.6", c.now()) {
		t.Error("封禁应到期")
	}
	// 只有开了 TrustProxy 才信 XFF
	r := httptest.NewRequest("GET", "/", nil)
	r.RemoteAddr = "10.0.0.1:5"
	r.Header.Set("X-Forwarded-For", "7.7.7.7, 10.0.0.1")
	if g.clientIP(r) != "10.0.0.1" {
		t.Error("未开 TrustProxy 不应信 XFF")
	}
	g.cfg.TrustProxy = true
	if g.clientIP(r) != "7.7.7.7" {
		t.Error("TrustProxy 应取首个 XFF")
	}
}

// 真连接跑一遍：捣乱的被踢，老实的不受影响，统计和回收也对
func TestEndToEndAbuseKick(t *testing.T) {
	var mu sync.Mutex
	delivered := 0
	g := NewGuard(GuardConfig{Rules: NanoLinkRules(), BanAfterKicks: 100})
	hub := NewHub(ServerOptions{OnMessage: g.Wrap(func(s *Session, f Frame) { mu.Lock(); delivered++; mu.Unlock() })})
	ts := httptest.NewServer(g.Middleware(hub))
	defer ts.Close()
	url := "ws" + strings.TrimPrefix(ts.URL, "http")
	ctx, cancel := context.WithCancel(context.Background())
	defer cancel()
	dial := func() *Client {
		cl, err := Dial(ctx, ClientOptions{URL: url, Dialer: websocket.DefaultDialer})
		if err != nil {
			t.Fatal(err)
		}
		go cl.Run(ctx)
		return cl
	}
	good, bad := dial(), dial()
	for i := 0; i < 5; i++ {
		good.Send(LaneState, uint16(i), stateMsg([3]float32{float32(i), 0, 0}, okQuat, okScale))
	}
	for i := 0; i < 40; i++ { // 40 条畸形帧 × 10 分 → 远超 100 分
		bad.Send(LaneControl, 0, []byte{1})
	}
	select {
	case <-bad.closed:
	case <-time.After(3 * time.Second):
		t.Fatal("滥用者应被踢出")
	}
	time.Sleep(100 * time.Millisecond)
	select {
	case <-good.closed:
		t.Fatal("守规矩的客户端不应被连带断开")
	default:
	}
	mu.Lock()
	d := delivered
	mu.Unlock()
	if d != 5 {
		t.Fatalf("业务只应收到 5 条合法消息，实际 %d", d)
	}
	st := g.Stats()
	if st.Kicked != 1 || st.Passed != 5 || st.ByCode[VMalformed] == 0 {
		t.Fatalf("统计异常: %+v", st)
	}
	deadline := time.Now().Add(time.Second)
	for time.Now().Before(deadline) {
		g.mu.Lock()
		n := len(g.states)
		g.mu.Unlock()
		if n == 1 {
			return
		}
		time.Sleep(10 * time.Millisecond)
	}
	t.Fatal("被踢会话的状态应被回收")
}
