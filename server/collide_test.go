package wslat

import (
	"encoding/json"
	"math"
	"os"
	"testing"
)

func near(a, b, eps float32) bool { return float32(math.Abs(float64(a-b))) <= eps }

func TestResolveBasics(t *testing.T) {
	w := NewStaticWorld([]AABB{{Min: [3]float32{0, 0, 0}, Max: [3]float32{2, 2, 2}}}, 4)
	if p := w.Resolve([3]float32{1, 3, 1}, 0.5); p != [3]float32{1, 3, 1} {
		t.Fatalf("无重叠不应移动: %v", p)
	}
	if p := w.Resolve([3]float32{1, 2.2, 1}, 0.5); !near(p[1], 2.5, 1e-5) || p[0] != 1 || p[2] != 1 {
		t.Fatalf("从顶面推出: %v", p)
	}
	if p := w.Resolve([3]float32{1, 1.9, 1}, 0.5); !near(p[1], 2.5, 1e-5) {
		t.Fatalf("球心在盒内应沿最浅方向推出: %v", p)
	}
	// 墙角：沿对角线推出去，离角点正好 r
	p := w.Resolve([3]float32{2.1, 2.1, 2.1}, 0.5)
	d := math.Sqrt(float64((p[0]-2)*(p[0]-2) + (p[1]-2)*(p[1]-2) + (p[2]-2)*(p[2]-2)))
	if math.Abs(d-0.5) > 1e-4 {
		t.Fatalf("角落推出后距角点应为 r: %v (d=%v)", p, d)
	}
	// 推两次结果不变
	for _, q := range [][3]float32{{1, 2.2, 1}, {2.1, 2.1, 2.1}, {1, 1.9, 1}} {
		a := w.Resolve(q, 0.5)
		if b := w.Resolve(a, 0.5); b != a {
			t.Fatalf("Resolve 应幂等: %v → %v", a, b)
		}
	}
	var nilW *StaticWorld
	if nilW.Resolve([3]float32{1, 1, 1}, 1) != [3]float32{1, 1, 1} {
		t.Fatal("nil 世界应原样返回")
	}
}

func TestResolveNoOverlapProperty(t *testing.T) {
	// 障碍排成网格、留够缝，随便哪个点推完都不该还卡着
	var boxes []AABB
	for x := 0; x < 5; x++ {
		for z := 0; z < 5; z++ {
			ox, oz := float32(x)*6, float32(z)*6
			boxes = append(boxes, AABB{Min: [3]float32{ox, 0, oz}, Max: [3]float32{ox + 3, 4, oz + 3}})
		}
	}
	w := NewStaticWorld(boxes, 5)
	seed := uint32(1)
	rnd := func() float32 { seed = seed*1664525 + 1013904223; return float32(seed>>8) / float32(1<<24) }
	for i := 0; i < 5000; i++ {
		p := w.Resolve([3]float32{rnd()*34 - 2, rnd() * 5, rnd()*34 - 2}, 0.5)
		for _, b := range boxes {
			cx, cy, cz := clampF(p[0], b.Min[0], b.Max[0]), clampF(p[1], b.Min[1], b.Max[1]), clampF(p[2], b.Min[2], b.Max[2])
			dx, dy, dz := p[0]-cx, p[1]-cy, p[2]-cz
			if dx*dx+dy*dy+dz*dz < 0.5*0.5-1e-4 {
				t.Fatalf("第 %d 个随机点推出后仍与盒重叠: %v", i, p)
			}
		}
	}
}

func TestRaycast(t *testing.T) {
	w := NewStaticWorld([]AABB{{Min: [3]float32{5, -1, -1}, Max: [3]float32{6, 1, 1}}, {Min: [3]float32{10, -1, -1}, Max: [3]float32{11, 1, 1}}}, 4)
	tt, idx, hit := w.Raycast([3]float32{0, 0, 0}, [3]float32{1, 0, 0}, 100)
	if !hit || idx != 0 || !near(tt, 5, 1e-5) {
		t.Fatalf("应先打到第一个盒于 t=5: %v %d %v", tt, idx, hit)
	}
	if _, _, hit := w.Raycast([3]float32{0, 0, 0}, [3]float32{1, 0, 0}, 4); hit {
		t.Fatal("超出 maxDist 不应命中")
	}
	if _, _, hit := w.Raycast([3]float32{0, 5, 0}, [3]float32{1, 0, 0}, 100); hit {
		t.Fatal("错过应不命中")
	}
	if _, _, hit := w.Raycast([3]float32{0, 0, 0}, [3]float32{-1, 0, 0}, 100); hit {
		t.Fatal("背向不应命中")
	}
	if tt, idx, hit := w.Raycast([3]float32{5.5, 0, 0}, [3]float32{1, 0, 0}, 100); !hit || idx != 0 || tt != 0 {
		t.Fatalf("起点在盒内：t=0 命中该盒: %v %d %v", tt, idx, hit)
	}
}

func TestRoomWallSlide(t *testing.T) {
	wall := NewStaticWorld([]AABB{{Min: [3]float32{5, -5, -50}, Max: [3]float32{6, 5, 50}}}, 4)
	r := NewRoom(RoomConfig{Speed: 6, World: wall, Radius: 0.5})
	s := fakeSession()
	e := r.Join(s)
	for i := uint32(1); i <= 90; i++ { // 斜着顶墙走 3 秒
		r.Input(s, inputBody(i, 1, 0, 1))
		r.Step()
	}
	if e.X > 4.5+1e-3 {
		t.Fatalf("不应穿墙：x=%v（墙面 5，半径 0.5 → ≤4.5）", e.X)
	}
	if e.X < 4.4 {
		t.Fatalf("应贴墙停住而不是被弹开：x=%v", e.X)
	}
	if e.Z < 8 { // 12.7 = 3 × 6 × cos45°，从 3.5 出发会撞上墙，然后贴着滑
		t.Fatalf("应沿墙滑动继续前进：z=%v", e.Z)
	}
}

// ==== 和 JS 共用的测试向量 ====

type vecFile struct {
	Cell    float32         `json:"cell"`
	Radius  float32         `json:"radius"`
	Boxes   [][2][3]float32 `json:"boxes"`
	Resolve []struct {
		In  [3]float32 `json:"in"`
		Out [3]float32 `json:"out"`
	} `json:"resolve"`
	Rays []struct {
		O   [3]float32 `json:"o"`
		D   [3]float32 `json:"d"`
		Max float32    `json:"max"`
		Hit bool       `json:"hit"`
		T   float32    `json:"t"`
		Idx int        `json:"idx"`
	} `json:"rays"`
}

func buildVectors() vecFile {
	seed := uint32(12345)
	rnd := func() float32 { seed = seed*1664525 + 1013904223; return float32(seed>>8) / float32(1<<24) }
	v := vecFile{Cell: 4, Radius: 0.5}
	var boxes []AABB
	for i := 0; i < 36; i++ {
		mn := [3]float32{rnd()*24 - 12, rnd()*4 - 1, rnd()*24 - 12}
		sz := [3]float32{rnd()*4 + 0.3, rnd()*4 + 0.3, rnd()*4 + 0.3}
		b := AABB{Min: mn, Max: [3]float32{mn[0] + sz[0], mn[1] + sz[1], mn[2] + sz[2]}}
		boxes = append(boxes, b)
		v.Boxes = append(v.Boxes, [2][3]float32{b.Min, b.Max})
	}
	w := NewStaticWorld(boxes, v.Cell)
	for i := 0; i < 600; i++ {
		in := [3]float32{rnd()*28 - 14, rnd()*8 - 2, rnd()*28 - 14}
		v.Resolve = append(v.Resolve, struct {
			In  [3]float32 `json:"in"`
			Out [3]float32 `json:"out"`
		}{in, w.Resolve(in, v.Radius)})
	}
	for i := 0; i < 200; i++ {
		o := [3]float32{rnd()*28 - 14, rnd()*6 - 1, rnd()*28 - 14}
		d := [3]float32{rnd()*2 - 1, rnd()*2 - 1, rnd()*2 - 1}
		l := float32(math.Sqrt(float64(d[0]*d[0] + d[1]*d[1] + d[2]*d[2])))
		d = [3]float32{d[0] / l, d[1] / l, d[2] / l}
		tt, idx, hit := w.Raycast(o, d, 30)
		v.Rays = append(v.Rays, struct {
			O   [3]float32 `json:"o"`
			D   [3]float32 `json:"d"`
			Max float32    `json:"max"`
			Hit bool       `json:"hit"`
			T   float32    `json:"t"`
			Idx int        `json:"idx"`
		}{o, d, 30, hit, tt, idx})
	}
	return v
}

// 这个向量文件两端都认。Go 这边改了实现导致结果变了，测试就会挂
// （确实要改就带 NANO_UPDATE_VECTORS=1 重新生成）。JS 的 collide.test.js 读的也是它
func TestCollideVectors(t *testing.T) {
	const path = "testdata/collide_vectors.json"
	got := buildVectors()
	if os.Getenv("NANO_UPDATE_VECTORS") == "1" {
		b, _ := json.Marshal(got)
		if err := os.WriteFile(path, b, 0o644); err != nil {
			t.Fatal(err)
		}
		t.Skip("向量已重新生成")
	}
	raw, err := os.ReadFile(path)
	if err != nil {
		t.Fatalf("缺少向量文件，用 NANO_UPDATE_VECTORS=1 生成: %v", err)
	}
	var want vecFile
	if err := json.Unmarshal(raw, &want); err != nil {
		t.Fatal(err)
	}
	for i := range got.Resolve {
		for a := 0; a < 3; a++ {
			if !near(got.Resolve[i].Out[a], want.Resolve[i].Out[a], 1e-5) {
				t.Fatalf("Resolve 向量 %d 变了: %v vs %v", i, got.Resolve[i], want.Resolve[i])
			}
		}
	}
	for i := range got.Rays {
		g, w := got.Rays[i], want.Rays[i]
		if g.Hit != w.Hit || g.Idx != w.Idx || (g.Hit && !near(g.T, w.T, 1e-4)) {
			t.Fatalf("Raycast 向量 %d 变了: %+v vs %+v", i, g, w)
		}
	}
}
