package wslat

import (
	"fmt"
	"net/http"
	"net/http/httptest"
	"strings"
	"testing"
)

func nodes(ids ...string) []Node {
	var out []Node
	for _, id := range ids {
		out = append(out, Node{ID: id, URL: "wss://" + id + ".example.com/ws"})
	}
	return out
}

func TestHRWBalanceAndMinimalMovement(t *testing.T) {
	c := NewCluster("n1", nodes("n1", "n2", "n3"))
	const N = 6000
	owner := map[string]string{}
	count := map[string]int{}
	for i := 0; i < N; i++ {
		room := fmt.Sprintf("room-%d", i)
		n, _ := c.Owner(room)
		owner[room] = n.ID
		count[n.ID]++
	}
	for id, n := range count {
		if n < N/3*85/100 || n > N/3*115/100 {
			t.Errorf("节点 %s 分到 %d 个房间，偏离均值(%d)超过 15%%", id, n, N/3)
		}
	}
	// 同样输入永远同样结果，节点顺序打乱也一样
	c2 := NewCluster("n2", nodes("n3", "n1", "n2"))
	for i := 0; i < 200; i++ {
		room := fmt.Sprintf("room-%d", i)
		if n, _ := c2.Owner(room); n.ID != owner[room] {
			t.Fatalf("不同节点/顺序算出不同属主: %s", room)
		}
	}
	// n2 挂了，只有它的房间搬家
	c.SetDown("n2", true)
	moved := 0
	for room, was := range owner {
		now, _ := c.Owner(room)
		if was == "n2" {
			if now.ID == "n2" {
				t.Fatal("下线节点不应拥有房间")
			}
			moved++
		} else if now.ID != was {
			t.Fatalf("幸存节点的房间 %s 被迁移了: %s → %s", room, was, now.ID)
		}
	}
	if moved != count["n2"] {
		t.Fatalf("迁移数应等于 n2 的房间数: %d vs %d", moved, count["n2"])
	}
	// n2 回来，房间也回去
	c.SetDown("n2", false)
	for room, was := range owner {
		if now, _ := c.Owner(room); now.ID != was {
			t.Fatal("恢复后归属应复原")
		}
	}
	// 加个 n4，大约抢走 1/4，其他不动
	c.SetNodes(nodes("n1", "n2", "n3", "n4"))
	stolen := 0
	for room, was := range owner {
		now, _ := c.Owner(room)
		if now.ID != was {
			if now.ID != "n4" {
				t.Fatalf("新增节点时房间只能迁往新节点: %s → %s", was, now.ID)
			}
			stolen++
		}
	}
	if stolen < N/4*80/100 || stolen > N/4*120/100 {
		t.Errorf("新节点应接手约 1/4(%d)，实际 %d", N/4, stolen)
	}
	empty := NewCluster("x", nil)
	if _, ok := empty.Owner("r"); ok {
		t.Fatal("无节点时应无属主")
	}
}

func roomOwnedBy(c *Cluster, id string) string {
	for i := 0; ; i++ {
		r := fmt.Sprintf("r%d", i)
		if n, _ := c.Owner(r); n.ID == id {
			return r
		}
	}
}

func TestClusterEnforceAndRoute(t *testing.T) {
	c := NewCluster("n1", nodes("n1", "n2"))
	mine, theirs := roomOwnedBy(c, "n1"), roomOwnedBy(c, "n2")
	var bound string
	h := c.Enforce(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		c.mu.RLock()
		bound = c.addrRoom[r.RemoteAddr]
		c.mu.RUnlock()
		w.WriteHeader(200)
	}))
	get := func(q string) *httptest.ResponseRecorder {
		r := httptest.NewRequest("GET", "/ws"+q, nil)
		r.RemoteAddr = "1.1.1.1:1"
		w := httptest.NewRecorder()
		h.ServeHTTP(w, r)
		return w
	}
	if w := get("?room=" + mine); w.Code != 200 || bound != mine {
		t.Fatalf("属主节点应放行并绑定房间: %d bound=%q", w.Code, bound)
	}
	c.mu.RLock()
	left := len(c.addrRoom)
	c.mu.RUnlock()
	if left != 0 {
		t.Fatal("连接结束后绑定应清理")
	}
	w := get("?room=" + theirs)
	if w.Code != 421 || !strings.Contains(w.Body.String(), `"node":"n2"`) || !strings.Contains(w.Body.String(), "n2.example.com") {
		t.Fatalf("非属主应 421 并告知属主: %d %s", w.Code, w.Body.String())
	}
	if w := get(""); w.Code != 400 {
		t.Fatalf("缺 room 应 400: %d", w.Code)
	}
	if w := get("?room=../x"); w.Code != 400 {
		t.Fatal("非法 room 应 400")
	}
	// 路由接口和 Enforce 说法要一致
	rr := httptest.NewRecorder()
	c.RouteHandler().ServeHTTP(rr, httptest.NewRequest("GET", "/api/route?room="+theirs, nil))
	if rr.Code != 200 || !strings.Contains(rr.Body.String(), `"node":"n2"`) || !strings.Contains(rr.Body.String(), "?room="+theirs) {
		t.Fatalf("route: %d %s", rr.Code, rr.Body.String())
	}
	// n2 挂掉后房间归 n1，刚才 421 的请求现在能过了
	c.SetDown("n2", true)
	if w := get("?room=" + theirs); w.Code != 200 {
		t.Fatalf("属主下线后应由本节点接手: %d", w.Code)
	}
}
