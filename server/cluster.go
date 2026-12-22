// cluster.go  横着扩容用的。按房间分片，rendezvous (HRW) 哈希算归属，路由本身无状态
//
// 一个房间只活在一个节点上（实体模拟只能有一个写者，服务器权威靠的就是这个）。
// 大家拿着同一份节点列表，谁都能算出房间归谁，不用中心节点：
//
//	GET /api/route?room=arena-1   {"room","node","ws":"wss://n2.example.com/ws?room=arena-1"}
//	WebSocket 要带 ?room=<房间>，连错节点回 421 并告诉你该找谁，客户端重新路由就好
//
// HRW 的好处（测试里有验证）：一个节点挂了只搬它自己的房间，别家纹丝不动；
// 加一个节点大概只抢走 1/N。配合 Manager 的检查点（共享 Store），搬过去的房间能接着跑。
//
// 节点列表得你自己给（配置、服务发现、SetNodes 都行），健康检查和摘节点 (SetDown) 也归编排系统管。
// 还有个坑：两个节点对"谁挂了"看法不一致的那一小会儿，同一个房间可能两边都认领。
// 想根治得上分布式租约，要 Store 支持 CAS，现在的接口没有，所以这里没做 (´∩｡• ᵕ •｡∩`)
package wslat

import (
	"crypto/sha256"
	"encoding/binary"
	"encoding/json"
	"net/http"
	"net/url"
	"sync"
)

type Node struct {
	ID  string `json:"id"`
	URL string `json:"url"` // 节点对外的 WebSocket 地址，不带 ?room=
}

type Cluster struct {
	mu       sync.RWMutex
	self     string
	nodes    []Node
	down     map[string]bool
	addrRoom map[string]string // conn.RemoteAddr 连进来时绑的房间
}

func NewCluster(self string, nodes []Node) *Cluster {
	return &Cluster{self: self, nodes: append([]Node(nil), nodes...), down: map[string]bool{}, addrRoom: map[string]string{}}
}

func (c *Cluster) SetNodes(nodes []Node) {
	c.mu.Lock()
	c.nodes = append([]Node(nil), nodes...)
	c.mu.Unlock()
}

// SetDown 标记节点下线或恢复，下线的节点一个房间都不分
func (c *Cluster) SetDown(id string, down bool) {
	c.mu.Lock()
	if down {
		c.down[id] = true
	} else {
		delete(c.down, id)
	}
	c.mu.Unlock()
}

func hrw(nodeID, room string) uint64 {
	h := sha256.Sum256([]byte(nodeID + "\x00" + room))
	return binary.BigEndian.Uint64(h[:8])
}

// Owner 房间归哪个节点，一个能用的都没有时 ok=false
func (c *Cluster) Owner(room string) (n Node, ok bool) {
	c.mu.RLock()
	defer c.mu.RUnlock()
	var best uint64
	for _, nd := range c.nodes {
		if c.down[nd.ID] {
			continue
		}
		if w := hrw(nd.ID, room); !ok || w > best || (w == best && nd.ID < n.ID) {
			n, best, ok = nd, w, true
		}
	}
	return
}

func (c *Cluster) Self() string { return c.self }

func (c *Cluster) wsURL(n Node, room string) string {
	return n.URL + "?room=" + url.QueryEscape(room)
}

// RouteHandler 就是 GET /api/route?room=…
func (c *Cluster) RouteHandler() http.Handler {
	return http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		room := r.URL.Query().Get("room")
		if !reRoomID.MatchString(room) {
			http.Error(w, `{"error":"bad room"}`, http.StatusBadRequest)
			return
		}
		n, ok := c.Owner(room)
		if !ok {
			http.Error(w, `{"error":"no node available"}`, http.StatusServiceUnavailable)
			return
		}
		w.Header().Set("Content-Type", "application/json")
		json.NewEncoder(w).Encode(map[string]string{"room": room, "node": n.ID, "ws": c.wsURL(n, room)})
	})
}

// Enforce 套在 WebSocket 入口上：必须带 ?room=，而且本节点得是房主，过了就把房间绑到这条连接
func (c *Cluster) Enforce(next http.Handler) http.Handler {
	return http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		room := r.URL.Query().Get("room")
		if !reRoomID.MatchString(room) {
			http.Error(w, "bad room", http.StatusBadRequest)
			return
		}
		n, ok := c.Owner(room)
		if !ok {
			http.Error(w, "no node available", http.StatusServiceUnavailable)
			return
		}
		if n.ID != c.self {
			w.Header().Set("Content-Type", "application/json")
			w.WriteHeader(http.StatusMisdirectedRequest)
			json.NewEncoder(w).Encode(map[string]string{"error": "misdirected", "node": n.ID, "ws": c.wsURL(n, room)})
			return
		}
		c.mu.Lock()
		c.addrRoom[r.RemoteAddr] = room
		c.mu.Unlock()
		defer func() { c.mu.Lock(); delete(c.addrRoom, r.RemoteAddr); c.mu.Unlock() }()
		next.ServeHTTP(w, r)
	})
}

// BoundRoom 连接时 ?room= 绑的那个房间，握手里报的必须一样
func (c *Cluster) BoundRoom(s *Session) string {
	if s.conn == nil {
		return ""
	}
	c.mu.RLock()
	defer c.mu.RUnlock()
	return c.addrRoom[s.conn.RemoteAddr().String()]
}
