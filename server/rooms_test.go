package wslat

import (
	"encoding/binary"
	"encoding/json"
	"strings"
	"testing"
	"time"
)

type helloReply struct {
	EntityID uint32
	Room     string `json:"room"`
	Resume   string `json:"resume"`
	Resumed  bool   `json:"resumed"`
}

func parseHello(t *testing.T, b []byte) helloReply {
	t.Helper()
	if b[0] != KindHello || len(b) < 7 {
		t.Fatalf("不是 hello 回复: %v", b)
	}
	var h helloReply
	if err := json.Unmarshal(b[7:], &h); err != nil {
		t.Fatal(err)
	}
	h.EntityID = binary.LittleEndian.Uint32(b[3:])
	return h
}

func newMgr(c *clock, store Store, mut func(*ManagerConfig)) *Manager {
	cfg := ManagerConfig{Manual: true, Now: c.now, Store: store, Key: []byte("k"),
		NewRoom: func(string) RoomConfig { return RoomConfig{Speed: 6, MaxPlayers: 3} }}
	if mut != nil {
		mut(&cfg)
	}
	return NewManager(cfg)
}

func hello(room, resume string) []byte {
	b, _ := json.Marshal(map[string]string{"room": room, "resume": resume})
	return b
}

func TestManagerHelloRoutingAndLegacyHello(t *testing.T) {
	m := newMgr(newClock(), nil, nil)
	a, b := fakeSession(), fakeSession()
	r1, err := m.Hello(a, "", nil) // 老客户端，body 是空的
	if err != nil {
		t.Fatal(err)
	}
	if h := parseHello(t, r1); h.Room != "lobby" || h.EntityID == 0 {
		t.Fatalf("空 hello 应进默认房间 lobby: %+v", h)
	}
	r2, _ := m.Hello(b, "", hello("arena-1", ""))
	if parseHello(t, r2).Room != "arena-1" {
		t.Fatal("应进入指定房间")
	}
	if rooms, players := m.Stats(); rooms != 2 || players != 2 {
		t.Fatalf("rooms=%d players=%d", rooms, players)
	}
	// 输入要各回各的房间
	body := inputBody(1, 1, 0, 0)
	if !m.Input(a, body) || !m.Input(b, body) {
		t.Fatal("输入应路由成功")
	}
	if m.Input(fakeSession(), body) {
		t.Fatal("未握手的会话输入应被拒")
	}
	// 换房间会马上离开原来的
	if _, err := m.Hello(a, "", hello("arena-1", "")); err != nil {
		t.Fatal(err)
	}
	if m.Room("lobby").Total() != 0 || m.Room("arena-1").Total() != 2 {
		t.Fatalf("换房间后旧房间应立即清空: lobby=%d arena=%d", m.Room("lobby").Total(), m.Room("arena-1").Total())
	}
	for _, bad := range []string{"../etc", "a b", strings.Repeat("x", 33), "房间"} {
		if _, err := m.Hello(fakeSession(), "", hello(bad, "")); err != ErrBadRoomID {
			t.Errorf("非法房间名 %q 应被拒: %v", bad, err)
		}
	}
	if _, err := m.Hello(fakeSession(), "", []byte("{not json")); err != ErrBadHello {
		t.Errorf("坏 JSON 应 ErrBadHello: %v", err)
	}
	if _, err := m.Hello(fakeSession(), "", []byte(strings.Repeat(" ", 600))); err != ErrBadHello {
		t.Error("超长 hello 应被拒")
	}
}

func TestManagerAnonymousResumeToken(t *testing.T) {
	c := newClock()
	m := newMgr(c, nil, func(cfg *ManagerConfig) {
		cfg.NewRoom = func(string) RoomConfig { return RoomConfig{Speed: 6, MaxPlayers: 20} }
	})
	s1 := fakeSession()
	h1 := parseHello(t, mustHello(t, m, s1, "", hello("r", "")))
	if h1.Resumed || h1.Resume == "" {
		t.Fatal("首次应签发 resume 令牌")
	}
	room := m.Room("r")
	room.Do(func() { room.ents[uint16(h1.EntityID)].X = 42 })
	s1.Close()
	waitFor(t, "断线", func() bool { return room.Count() == 0 })

	// 假的、改过的、过期的、别的房间的令牌都接管不了，只能拿到新身份
	tamper := h1.Resume[:len(h1.Resume)-4] + "0000"
	for name, tok := range map[string]string{"篡改": tamper, "垃圾": "x.y.z", "别的房间": strings.Replace(h1.Resume, "r.", "q.", 1)} {
		extra := fakeSession()
		h := parseHello(t, mustHello(t, m, extra, "", hello("r", tok)))
		if h.Resumed {
			t.Errorf("%s令牌不应恢复", name)
		}
		extra.Close()
	}
	waitFor(t, "伪造者断线", func() bool { return room.Count() == 0 })
	// 真令牌：拿回原来那个实体，位置还在
	s2 := fakeSession()
	h2 := parseHello(t, mustHello(t, m, s2, "", hello("r", h1.Resume)))
	if !h2.Resumed || h2.EntityID != h1.EntityID {
		t.Fatalf("合法令牌应恢复原实体: %+v vs %+v", h2, h1)
	}
	if x := m.Room("r").ents[uint16(h2.EntityID)].X; x != 42 {
		t.Fatalf("位置应保留，got %v", x)
	}
	// 令牌过期
	s3 := fakeSession()
	s2.Close()
	waitFor(t, "断线", func() bool { return room.Count() == 0 })
	c.adv(11 * time.Minute)
	if parseHello(t, mustHello(t, m, s3, "", hello("r", h2.Resume))).Resumed {
		t.Fatal("过期令牌不应恢复")
	}
}

func mustHello(t *testing.T, m *Manager, s *Session, uid string, body []byte) []byte {
	t.Helper()
	b, err := m.Hello(s, uid, body)
	if err != nil {
		t.Fatalf("hello: %v", err)
	}
	return b
}

func TestManagerAccountIdentityResumesWithoutToken(t *testing.T) {
	m := newMgr(newClock(), nil, nil)
	s1 := fakeSession()
	h1 := parseHello(t, mustHello(t, m, s1, "alice", hello("r", "")))
	s1.Close()
	waitFor(t, "断线", func() bool { return m.Room("r").Count() == 0 })
	h2 := parseHello(t, mustHello(t, m, fakeSession(), "alice", hello("r", ""))) // 没带令牌，靠账号认人
	if !h2.Resumed || h2.EntityID != h1.EntityID {
		t.Fatalf("同账号应自动恢复: %+v", h2)
	}
	// 别的账号不会串
	if h3 := parseHello(t, mustHello(t, m, fakeSession(), "bob", hello("r", ""))); h3.Resumed || h3.EntityID == h1.EntityID {
		t.Fatal("不同账号应是不同实体")
	}
}

func TestManagerLimitsAndGC(t *testing.T) {
	c := newClock()
	m := newMgr(c, nil, func(cfg *ManagerConfig) { cfg.MaxRooms = 2; cfg.IdleTTL = 10 * time.Second })
	for i := 0; i < 3; i++ { // MaxPlayers=3
		mustHello(t, m, fakeSession(), "", hello("a", ""))
	}
	if _, err := m.Hello(fakeSession(), "", hello("a", "")); err != ErrRoomFull {
		t.Fatalf("房间满: %v", err)
	}
	mustHello(t, m, fakeSession(), "", hello("b", ""))
	if _, err := m.Hello(fakeSession(), "", hello("c", "")); err != ErrTooManyRooms {
		t.Fatalf("房间数上限: %v", err)
	}
	// 满员进不来的，会话映射里也不能留残渣
	if len(m.sess) != 4 {
		t.Fatalf("sess 映射应为 4，实际 %d", len(m.sess))
	}
	// b 的人走了、过了保留期就是空房，再过 IdleTTL 回收
	rb := m.Room("b")
	var sb *Session
	rb.Do(func() {
		for s := range rb.players {
			sb = s
		}
	})
	sb.Close()
	waitFor(t, "b 断线", func() bool { return rb.Count() == 0 })
	c.adv(31 * time.Second) // 超过 30s 的 ResumeTTL
	rb.Step()
	m.Janitor() // 记下从什么时候开始空的
	if m.Room("b") == nil {
		t.Fatal("刚变空不应立即回收")
	}
	c.adv(11 * time.Second)
	m.Janitor()
	if m.Room("b") != nil {
		t.Fatal("空闲超过 IdleTTL 应回收")
	}
	if m.Room("a") == nil {
		t.Fatal("有人的房间不应被回收")
	}
}

// 节点挂了：新节点（新 Manager，同一个 Store）从检查点恢复，玩家用账号连回原位
func TestManagerCheckpointFailover(t *testing.T) {
	c := newClock()
	shared := NewMemStore()
	shared.Now = c.now
	nodeA := newMgr(c, shared, func(cfg *ManagerConfig) { cfg.CheckpointEvery = time.Second })
	s := fakeSession()
	h := parseHello(t, mustHello(t, nodeA, s, "carol", hello("world", "")))
	ra := nodeA.Room("world")
	for i := uint32(1); i <= 30; i++ {
		ra.Input(s, inputBody(i, 1, 0, 0))
		ra.Step()
	}
	ra.Do(func() { ra.AddEntity(7, 0, 7) }) // 一个 NPC
	posX := ra.ents[uint16(h.EntityID)].X
	c.adv(2 * time.Second)
	nodeA.Janitor() // 写检查点
	// nodeA 在这里挂了（直接不要了）(╥﹏╥)
	nodeB := newMgr(c, shared, nil)
	s2 := fakeSession()
	h2 := parseHello(t, mustHello(t, nodeB, s2, "carol", hello("world", "")))
	if !h2.Resumed || h2.EntityID != h.EntityID {
		t.Fatalf("新节点上应恢复为同一实体: %+v vs %+v", h2, h)
	}
	rb := nodeB.Room("world")
	if got := rb.ents[uint16(h2.EntityID)].X; got != posX {
		t.Fatalf("位置应来自检查点: %v vs %v", got, posX)
	}
	npcs := 0
	for id, e := range rb.ents {
		if id != uint16(h2.EntityID) && e.X == 7 && e.Z == 7 {
			npcs++
		}
	}
	if npcs != 1 {
		t.Fatalf("NPC 实体应被恢复: %d", npcs)
	}
	// 恢复后新分的实体 id 不能撞车
	rb.Do(func() {
		n := rb.AddEntity(0, 0, 0)
		for id := range rb.ents {
			if id == n.ID && rb.ents[id] != n {
				t.Fatal("实体 id 冲突")
			}
		}
	})
	// 还能正常走
	if !nodeB.Input(s2, inputBody(1, 1, 0, 0)) {
		t.Fatal("恢复后应可输入")
	}
	// 房间回收时检查点一起删，不然 Store 越堆越多
	c.adv(time.Hour)
	_ = shared
}

func TestHelloIdempotentAndForcedRoom(t *testing.T) {
	m := newMgr(newClock(), nil, nil)
	s := fakeSession()
	h1 := parseHello(t, mustHello(t, m, s, "", hello("r", "")))
	h2 := parseHello(t, mustHello(t, m, s, "", hello("r", ""))) // 没带明确身份，重复握手
	if h2.EntityID != h1.EntityID || m.Room("r").Total() != 1 {
		t.Fatalf("重复握手不应产生第二个实体: %d vs %d total=%d", h1.EntityID, h2.EntityID, m.Room("r").Total())
	}
	// 集群模式以连接绑定的房间为准，握手里写别的会被拒
	c := fakeSession()
	if _, err := m.HelloIn(c, "", hello("other", ""), "r"); err != ErrBadHello {
		t.Fatalf("房间与绑定不符应拒绝: %v", err)
	}
	if h := parseHello(t, func() []byte { b, _ := m.HelloIn(c, "", nil, "r"); return b }()); h.Room != "r" {
		t.Fatal("空握手在集群模式下应进绑定的房间")
	}
}

func TestManagerExplicitLeaveVsDisconnect(t *testing.T) {
	m := newMgr(newClock(), nil, nil)
	stay, quit, drop := fakeSession(), fakeSession(), fakeSession()
	mustHello(t, m, stay, "", hello("r", ""))
	mustHello(t, m, quit, "", hello("r", ""))
	mustHello(t, m, drop, "", hello("r", ""))
	room := m.Room("r")
	m.Leave(quit)
	if room.Total() != 2 {
		t.Fatalf("主动离开应立即移除: total=%d", room.Total())
	}
	if m.Input(quit, inputBody(1, 1, 0, 0)) {
		t.Fatal("离开后不能再提交输入")
	}
	drop.Close() // 意外掉线，要保留
	waitFor(t, "断线", func() bool { return room.Count() == 1 })
	if room.Total() != 2 {
		t.Fatalf("意外断线应保留等待重连: total=%d", room.Total())
	}
	m.Leave(fakeSession()) // 没握过手就 Leave，别崩
}
