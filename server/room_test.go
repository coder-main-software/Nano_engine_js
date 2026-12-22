package wslat

import (
	"encoding/binary"
	"math"
	"testing"
	"time"
)

// 造个没有真连接的会话。closed 通道是为了让 Join 里那个回收协程能退出
func fakeSession() *Session {
	l := newTestLink(4)
	return &Session{link: l}
}

func inputBody(seq uint32, ax, ay, az float32) []byte {
	b := make([]byte, 20)
	binary.LittleEndian.PutUint32(b[0:], seq)
	binary.LittleEndian.PutUint32(b[4:], math.Float32bits(ax))
	binary.LittleEndian.PutUint32(b[8:], math.Float32bits(ay))
	binary.LittleEndian.PutUint32(b[12:], math.Float32bits(az))
	return b
}

func TestRoomMovementAndSpeedHackCap(t *testing.T) {
	r := NewRoom(RoomConfig{TickRate: 30, Speed: 6, Bounds: 100})
	honest, cheat := fakeSession(), fakeSession()
	he, ce := r.Join(honest), r.Join(cheat)
	// 老实人每 tick 发 1 条，30 tick 就是 1 秒，走 6
	// 作弊的每 tick 灌 4 条，也跑 1 秒
	var hs, cs uint32
	for i := 0; i < 30; i++ {
		hs++
		r.Input(honest, inputBody(hs, 1, 0, 0))
		for k := 0; k < 4; k++ {
			cs++
			r.Input(cheat, inputBody(cs, 1, 0, 0))
		}
		r.Step()
	}
	if math.Abs(float64(he.X)-6) > 0.01 {
		t.Fatalf("诚实客户端 1 秒应走 6 单位，实际 %.3f", he.X)
	}
	// 作弊的长期还是 1 条/tick，队列塞不下的直接丢 (¬_¬)
	// 最多走 6 + 起步攒的额度（多两步 × 0.2），大约 6.4
	if ce.X > 6.5 {
		t.Fatalf("作弊者 4 倍速发包不应跑得更快，实际 %.3f（应 ≤ 6.5）", ce.X)
	}
	// 要保证的是速度不超标，不是总路程。停发以后队列里囤的还会继续走，
	// 但任何时刻都不超过 速度 × 时间（MaxQueue 个 tick 内走完）
	for i := 0; i < 20; i++ {
		r.Step()
		elapsed := float64(30+i+1) / 30
		// 上界 = 速度 × 时间 + 攒的额度（3 步减掉已占的 1 步，剩 2 步）× 每步位移
		bound := 6*elapsed + 2*6.0/30 + 0.01
		if float64(ce.X) > bound {
			t.Fatalf("t=%.2fs 作弊者位置 %.3f 超过上界 %.3f", elapsed, ce.X, bound)
		}
	}
	t.Logf("honest=%.3f cheat(1s)=%.3f cheat(排空后)=%.3f", he.X, 6.2, ce.X)
}

func TestRoomInputValidation(t *testing.T) {
	r := NewRoom(RoomConfig{})
	s := fakeSession()
	r.Join(s)
	if !r.Input(s, inputBody(1, 1, 0, 0)) {
		t.Fatal("合法输入应入队")
	}
	if r.Input(s, inputBody(1, 1, 0, 0)) {
		t.Fatal("重复序号应拒绝（防回放）")
	}
	if r.Input(s, inputBody(0, 1, 0, 0)) {
		t.Fatal("倒退序号应拒绝")
	}
	if r.Input(s, inputBody(1000, 1, 0, 0)) {
		t.Fatal("序号跳变过大应拒绝")
	}
	if r.Input(s, inputBody(2, float32(math.NaN()), 0, 0)) {
		t.Fatal("NaN 应拒绝")
	}
	if r.Input(s, inputBody(2, 1, 0, 0)[:19]) {
		t.Fatal("长度不对应拒绝")
	}
	if r.Input(fakeSession(), inputBody(1, 1, 0, 0)) {
		t.Fatal("未加入房间的会话应拒绝")
	}
	// 斜着走不能更快，(1,0,1) 要归一化
	r2 := NewRoom(RoomConfig{Speed: 6})
	s2 := fakeSession()
	e := r2.Join(s2)
	for i := uint32(1); i <= 30; i++ {
		r2.Input(s2, inputBody(i, 1, 0, 1))
		r2.Step()
	}
	d := math.Hypot(float64(e.X), float64(e.Z))
	if math.Abs(d-6) > 0.02 {
		t.Fatalf("对角线 1 秒应走 6 单位，实际 %.3f", d)
	}
	// 出界要夹住
	r3 := NewRoom(RoomConfig{Speed: 600, Bounds: 10})
	s3 := fakeSession()
	e3 := r3.Join(s3)
	r3.Input(s3, inputBody(1, 1, 0, 0))
	r3.Step()
	if e3.X != 10 {
		t.Fatalf("应夹在边界 10，实际 %v", e3.X)
	}
}

func TestRoomLeaveOnClose(t *testing.T) {
	r := NewRoom(RoomConfig{ResumeTTL: -1}) // 关掉重连保留，断开就删
	s := fakeSession()
	r.Join(s)
	if r.Count() != 1 {
		t.Fatal("应有 1 名玩家")
	}
	s.Close()
	for i := 0; i < 200 && r.Count() != 0; i++ {
		sleepMs(5)
	}
	if r.Count() != 0 || len(r.ents) != 0 {
		t.Fatal("会话关闭后玩家与实体应被清理")
	}
}

func decodeSnap(t *testing.T, p []byte) (tick, ack uint32, self uint16, es []Entity) {
	t.Helper()
	if p[0] != KindSnapshot {
		t.Fatalf("kind=%d", p[0])
	}
	b := p[3:]
	tick, ack = binary.LittleEndian.Uint32(b[0:]), binary.LittleEndian.Uint32(b[4:])
	self = binary.LittleEndian.Uint16(b[8:])
	n := int(binary.LittleEndian.Uint16(b[10:]))
	if len(b) != snapHeaderLen+n*snapEntryLen {
		t.Fatalf("快照长度 %d 与 count=%d 不符", len(b), n)
	}
	for i := 0; i < n; i++ {
		o := snapHeaderLen + i*snapEntryLen
		f := func(k int) float32 { return math.Float32frombits(binary.LittleEndian.Uint32(b[o+k:])) }
		es = append(es, Entity{ID: binary.LittleEndian.Uint16(b[o:]), X: f(2), Y: f(6), Z: f(10), Yaw: f(14)})
	}
	return
}

func TestRoomSnapshotInterestAndCap(t *testing.T) {
	r := NewRoom(RoomConfig{InterestRadius: 10, MaxEntities: 5})
	me := fakeSession()
	self := r.Join(me)
	r.Do(func() {
		for i := 0; i < 20; i++ { // 20 个 NPC，10 个在半径里（距离 1 到 10），10 个在外面
			r.AddEntity(float32(i+1), 0, 0)
		}
	})
	r.Step()
	lane := me.lanes.latest[LaneState]
	p := lane[0]
	if p == nil {
		t.Fatal("应有快照")
	}
	_, _, selfID, es := decodeSnap(t, p)
	if selfID != self.ID || es[0].ID != self.ID {
		t.Fatalf("自己应排第一: self=%d first=%d", selfID, es[0].ID)
	}
	if len(es) != 5 {
		t.Fatalf("MaxEntities=5 应截断，实际 %d", len(es))
	}
	for i := 1; i < len(es); i++ {
		if es[i].X > 10 || (i > 1 && es[i].X < es[i-1].X) {
			t.Fatalf("应按距离升序且在半径内: %+v", es)
		}
	}
	if es[1].X != 1 || es[4].X != 4 {
		t.Fatalf("应取最近的 4 个: %+v", es)
	}
}

func sleepMs(n int) { time.Sleep(time.Duration(n) * time.Millisecond) }

func waitFor(t *testing.T, what string, cond func() bool) {
	t.Helper()
	for i := 0; i < 400; i++ {
		if cond() {
			return
		}
		sleepMs(5)
	}
	t.Fatalf("等待超时: %s", what)
}

func TestRoomResumeKeepsStateAndResetsSeq(t *testing.T) {
	r := NewRoom(RoomConfig{Speed: 6})
	s1 := fakeSession()
	e, resumed, err := r.JoinAs(s1, "u:alice")
	if err != nil || resumed {
		t.Fatal("首次加入不应是 resumed")
	}
	for i := uint32(1); i <= 15; i++ {
		r.Input(s1, inputBody(i, 1, 0, 0))
		r.Step()
	}
	x := e.X
	s1.Close()
	waitFor(t, "断线", func() bool { return r.Count() == 0 })
	if !r.Has("u:alice") || r.Total() != 1 {
		t.Fatal("断线后实体应保留等待重连")
	}
	r.Step() // 掉线期间实体还在，也别崩
	s2 := fakeSession()
	e2, resumed, err := r.JoinAs(s2, "u:alice")
	if err != nil || !resumed || e2 != e {
		t.Fatalf("应接管原实体: resumed=%v same=%v err=%v", resumed, e2 == e, err)
	}
	if e2.X != x {
		t.Fatalf("状态应原样保留: %v vs %v", e2.X, x)
	}
	// 新连接序号从 1 开始，得收（旧的 lastSeq 已经清了）
	if !r.Input(s2, inputBody(1, 1, 0, 0)) {
		t.Fatal("重连后 seq=1 应被接受")
	}
	r.Step()
	if e2.X <= x {
		t.Fatal("重连后应能继续移动")
	}
	// 旧连接的 Leave 来晚了，别把新连接也搞掉线了
	r.Leave(s1)
	if r.Count() != 1 {
		t.Fatal("旧会话的 Leave 不应影响已接管的新会话")
	}
}

func TestRoomResumeExpiry(t *testing.T) {
	c := newClock()
	left := 0
	r := NewRoom(RoomConfig{ResumeTTL: 10 * time.Second, Now: c.now, OnLeave: func(*Room, *Entity) { left++ }})
	s := fakeSession()
	r.JoinAs(s, "p1")
	s.Close()
	waitFor(t, "断线", func() bool { return r.Count() == 0 })
	c.adv(9 * time.Second)
	r.Step()
	if !r.Has("p1") {
		t.Fatal("TTL 内应保留")
	}
	c.adv(2 * time.Second)
	r.Step()
	if r.Has("p1") || left != 1 || len(r.ents) != 0 {
		t.Fatalf("TTL 到期应清理并触发 OnLeave: has=%v left=%d ents=%d", r.Has("p1"), left, len(r.ents))
	}
}

func TestRoomDuplicateLoginKicksOld(t *testing.T) {
	r := NewRoom(RoomConfig{})
	s1, s2 := fakeSession(), fakeSession()
	r.JoinAs(s1, "u:bob")
	if _, resumed, _ := r.JoinAs(s2, "u:bob"); !resumed {
		t.Fatal("同身份再次加入应接管")
	}
	waitFor(t, "旧连接被关闭", func() bool {
		select {
		case <-s1.closed:
			return true
		default:
			return false
		}
	})
	if r.Count() != 1 || r.Total() != 1 {
		t.Fatalf("应只剩新连接: count=%d total=%d", r.Count(), r.Total())
	}
	if r.Input(s1, inputBody(1, 1, 0, 0)) {
		t.Fatal("被踢的旧连接不能再提交输入")
	}
	if !r.Input(s2, inputBody(1, 1, 0, 0)) {
		t.Fatal("新连接可以输入")
	}
}

func TestRoomCapacity(t *testing.T) {
	r := NewRoom(RoomConfig{MaxPlayers: 2})
	a, b, c := fakeSession(), fakeSession(), fakeSession()
	r.JoinAs(a, "a")
	r.JoinAs(b, "b")
	if _, _, err := r.JoinAs(c, "c"); err != ErrRoomFull {
		t.Fatalf("第 3 人应被拒: %v", err)
	}
	a.Close()
	waitFor(t, "a 断线", func() bool { return r.Count() == 1 })
	// 掉线的人还占着名额（不然回来就没位置了），新人进不来，a 自己可以回来
	if _, _, err := r.JoinAs(c, "c"); err != ErrRoomFull {
		t.Fatal("保留名额应继续占用")
	}
	a2 := fakeSession()
	if _, resumed, err := r.JoinAs(a2, "a"); err != nil || !resumed {
		t.Fatalf("满员时断线者应能回来: %v %v", resumed, err)
	}
}

func TestRoomPlanarIgnoresVerticalInput(t *testing.T) {
	for _, planar := range []bool{false, true} {
		r := NewRoom(RoomConfig{Speed: 6, Planar: planar})
		s := fakeSession()
		e := r.Join(s)
		for i := uint32(1); i <= 30; i++ {
			r.Input(s, inputBody(i, 0, 1, 0)) // 想飞：只发 ay=1
			r.Step()
		}
		if planar && e.Y != 0 {
			t.Fatalf("Planar 房间必须忽略 ay：y=%v", e.Y)
		}
		if !planar && e.Y < 5 {
			t.Fatalf("非 Planar 房间 y 轴应可移动（这是默认的 3 轴行为）：y=%v", e.Y)
		}
	}
	r := NewRoom(RoomConfig{Speed: 6, Planar: true})
	s := fakeSession()
	e := r.Join(s)
	for i := uint32(1); i <= 30; i++ {
		r.Input(s, inputBody(i, 1, 1, 0))
		r.Step()
	}
	if e.X < 5.9 || e.X > 6.1 || e.Y != 0 {
		t.Fatalf("Planar：只按水平轴走 1 秒 ≈ 6，y 不变：x=%v y=%v", e.X, e.Y)
	}
}
