package wslat

import (
	"strings"
	"testing"
)

func TestSanitizeChat(t *testing.T) {
	good := map[string]string{"hello": "hello", "  你好，展厅  ": "你好，展厅", "a b": "a b", "🙂 ok": "🙂 ok"}
	for in, want := range good {
		if got, ok := SanitizeChat([]byte(in)); !ok || got != want {
			t.Errorf("%q → %q,%v want %q", in, got, ok, want)
		}
	}
	bad := map[string][]byte{
		"空": {}, "全空白": []byte("   \t "), "非法UTF8": {0xff, 0xfe, 'a'}, "控制字符": []byte("a\x00b"), "换行": []byte("a\nb"), "ESC": []byte("\x1b[31mred"),
		"C1控制": []byte("a\u0085b"), "RLO覆盖": []byte("abc\u202edef"), "LRI隔离": []byte("x\u2066y"), "RLM": []byte("x\u200fy"), "超长": []byte(strings.Repeat("a", 201)),
	}
	for name, in := range bad {
		if _, ok := SanitizeChat(in); ok {
			t.Errorf("%s 应被拒绝: %q", name, in)
		}
	}
	if _, ok := SanitizeChat([]byte(strings.Repeat("a", 200))); !ok {
		t.Error("恰好 200 字节应允许")
	}
}

func TestRoomChatStampsSenderAndBroadcastsToAll(t *testing.T) {
	r := NewRoom(RoomConfig{})
	a, b, outsider := fakeSession(), fakeSession(), fakeSession()
	ea := r.Join(a)
	r.Join(b)
	if !r.Chat(a, "alice", []byte("  hi  ")) {
		t.Fatal("合法聊天应发出")
	}
	for name, s := range map[string]*Session{"发送者": a, "其他人": b} {
		p := s.lanes.reliable[LaneControl]
		if len(p) != 1 {
			t.Fatalf("%s 应收到 1 条: %d", name, len(p))
		}
		m := p[0]
		id := uint16(m[3]) | uint16(m[4])<<8
		nl := int(m[5])
		if m[0] != KindChat || id != ea.ID || string(m[6:6+nl]) != "alice" || string(m[6+nl:]) != "hi" {
			t.Fatalf("%s 收到的内容/盖章不对: %v", name, m)
		}
	}
	if r.Chat(outsider, "mallory", []byte("hi")) {
		t.Fatal("不在房间里的会话不能发言")
	}
	if len(outsider.lanes.reliable[LaneControl]) != 0 {
		t.Fatal("房间外的会话不应收到")
	}
	if r.Chat(a, "alice", []byte("bad\x00")) {
		t.Fatal("含控制字符应拒绝")
	}
	// 名字不合规就干脆不带名字，不能原样转发
	r.Chat(a, strings.Repeat("n", 100), []byte("x"))
	last := b.lanes.reliable[LaneControl][1]
	if last[5] != 0 {
		t.Fatal("过长/非法的名字应被丢弃")
	}
}

func TestChatRuleInGuard(t *testing.T) {
	c := newClock()
	g, st := testGuard(c, GuardConfig{})
	msg := func(n int) Frame {
		return frame(LaneControl, append([]byte{KindChat, 0, 0}, []byte(strings.Repeat("a", n))...))
	}
	if v := g.inspect(st, nil, msg(10), c.now()); v != nil {
		t.Fatalf("合法聊天应放行: %+v", v)
	}
	if got := code(g.inspect(st, nil, msg(0), c.now())); got != VLength {
		t.Fatalf("空聊天应判长度违规: %q", got)
	}
	if got := code(g.inspect(st, nil, msg(MaxChatBytes+1), c.now())); got != VLength {
		t.Fatalf("超长聊天应判长度违规: %q", got)
	}
	pass := 0
	for i := 0; i < 20; i++ { // 瞬间狂发，burst=5
		if g.inspect(st, nil, msg(5), c.now()) == nil {
			pass++
		}
	}
	if pass != 4 { // 上面成功发过一条，已经用掉一个令牌了
		t.Fatalf("聊天限速 burst=5 应再放行 4 条，实际 %d", pass)
	}
}
