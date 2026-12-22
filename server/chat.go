// chat.go  房间聊天。发送者 id 和名字由服务器填（想冒充也冒充不了），文本洗一遍再在房间里广播
//
//	客户端发  KindChat(8) body = UTF-8 文本（最多 200 字节）
//	服务器发  KindChat(8) body = entityID u16 LE | nameLen u8 | name | text     （房间里所有人，包括自己）
//
// 过滤规则：得是合法 UTF-8，首尾空白去掉，不能空，不许有控制字符 (C0/C1)，
// 也不许有双向覆盖/隔离字符（U+202A-202E、U+2066-2069、U+200E/F、U+061C）。
// 这些东西能让文字"倒着显示"骗人 (¬_¬)
// 客户端那边显示还是要用 textContent，别用 innerHTML。
package wslat

import (
	"strings"
	"unicode"
	"unicode/utf8"
)

const (
	KindChat     = 8
	MaxChatBytes = 200
	maxNameBytes = 24
)

func isBidiControl(r rune) bool {
	return (r >= 0x202A && r <= 0x202E) || (r >= 0x2066 && r <= 0x2069) || r == 0x200E || r == 0x200F || r == 0x061C
}

// SanitizeChat 返回洗干净的文本，不合格时 ok=false
func SanitizeChat(b []byte) (string, bool) {
	if len(b) == 0 || len(b) > MaxChatBytes || !utf8.Valid(b) {
		return "", false
	}
	s := strings.TrimSpace(string(b))
	if s == "" {
		return "", false
	}
	for _, r := range s {
		if unicode.IsControl(r) || isBidiControl(r) {
			return "", false
		}
	}
	return s, true
}

// EntityIDOf 会话对应的玩家实体 id，不在房间就是 0
func (r *Room) EntityIDOf(s *Session) uint16 {
	r.mu.Lock()
	defer r.mu.Unlock()
	if p := r.players[s]; p != nil {
		return p.e.ID
	}
	return 0
}

// Broadcast 发给房间里所有在线玩家，发送者也收得到
func (r *Room) Broadcast(lane uint8, slot uint16, p []byte) { r.BroadcastExcept(nil, lane, slot, p) }

// Chat 处理一条聊天：过滤、盖章、广播。name 是账号名，匿名传 ""。返回有没有发出去
func (r *Room) Chat(s *Session, name string, body []byte) bool {
	text, ok := SanitizeChat(body)
	if !ok {
		return false
	}
	id := r.EntityIDOf(s)
	if id == 0 {
		return false
	}
	if len(name) > maxNameBytes || !utf8.ValidString(name) {
		name = ""
	}
	out := make([]byte, 0, 3+3+len(name)+len(text))
	out = append(out, KindChat, 0, 0, byte(id), byte(id>>8), byte(len(name)))
	out = append(out, name...)
	out = append(out, text...)
	r.Broadcast(LaneControl, 0, out)
	return true
}
