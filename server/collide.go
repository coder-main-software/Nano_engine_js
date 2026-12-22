// collide.go  碰撞查询：一堆静态 AABB + 空间哈希，能把球推出来，也能打射线
//
// 它只回答几何问题（这个球会不会卡进墙？推到哪？射线先打到谁？），
// 跳跃、重力、受击、技能怎么用这些结果，是写游戏的人的事。
//
// 重要！客户端预测要和服务器用同一套算法，不然会一直被拉回。
// 这个文件和 web/nano-collide.js 是一步步对着写的，有共享测试向量 (testdata/collide_vectors.json) 盯着。
//
// 局限：只是推出法，没做扫掠。每 tick 走的距离要明显小于最薄那堵墙 + 球半径，不然会穿过去。
// 默认 6 单位/秒 × 1/30 秒 = 0.2，比一般墙薄得多，问题不大。
package wslat

import (
	"math"
	"sort"
)

type AABB struct{ Min, Max [3]float32 }

type StaticWorld struct {
	boxes []AABB
	cell  float32
	grid  map[[3]int32][]int32
}

func NewStaticWorld(boxes []AABB, cell float32) *StaticWorld {
	if cell <= 0 {
		cell = 4
	}
	w := &StaticWorld{boxes: append([]AABB(nil), boxes...), cell: cell, grid: map[[3]int32][]int32{}}
	for i, b := range w.boxes {
		lo, hi := w.cellOf(b.Min), w.cellOf(b.Max)
		for x := lo[0]; x <= hi[0]; x++ {
			for y := lo[1]; y <= hi[1]; y++ {
				for z := lo[2]; z <= hi[2]; z++ {
					k := [3]int32{x, y, z}
					w.grid[k] = append(w.grid[k], int32(i))
				}
			}
		}
	}
	return w
}

func (w *StaticWorld) cellOf(p [3]float32) [3]int32 {
	return [3]int32{int32(math.Floor(float64(p[0] / w.cell))), int32(math.Floor(float64(p[1] / w.cell))), int32(math.Floor(float64(p[2] / w.cell)))}
}

func (w *StaticWorld) Len() int { return len(w.boxes) }

// Query 拿球包围盒那几格里的候选盒子，去重升序（两端遍历顺序要一样）
func (w *StaticWorld) Query(p [3]float32, r float32) []int32 {
	lo := w.cellOf([3]float32{p[0] - r, p[1] - r, p[2] - r})
	hi := w.cellOf([3]float32{p[0] + r, p[1] + r, p[2] + r})
	seen := map[int32]struct{}{}
	var out []int32
	for x := lo[0]; x <= hi[0]; x++ {
		for y := lo[1]; y <= hi[1]; y++ {
			for z := lo[2]; z <= hi[2]; z++ {
				for _, i := range w.grid[[3]int32{x, y, z}] {
					if _, dup := seen[i]; !dup {
						seen[i] = struct{}{}
						out = append(out, i)
					}
				}
			}
		}
	}
	sort.Slice(out, func(a, b int) bool { return out[a] < out[b] })
	return out
}

func clampF(v, lo, hi float32) float32 {
	if v < lo {
		return lo
	}
	if v > hi {
		return hi
	}
	return v
}

// Resolve 把球 (p, r) 从重叠的盒子里推出来，最多 4 轮，墙角和贴着的盒子要多推几次
func (w *StaticWorld) Resolve(p [3]float32, r float32) [3]float32 {
	if w == nil || len(w.boxes) == 0 {
		return p
	}
	for it := 0; it < 4; it++ {
		moved := false
		for _, i := range w.Query(p, r) {
			b := w.boxes[i]
			cx, cy, cz := clampF(p[0], b.Min[0], b.Max[0]), clampF(p[1], b.Min[1], b.Max[1]), clampF(p[2], b.Min[2], b.Max[2])
			dx, dy, dz := p[0]-cx, p[1]-cy, p[2]-cz
			d2 := dx*dx + dy*dy + dz*dz
			if d2 >= r*r {
				continue
			}
			if d2 > 1e-12 {
				d := float32(math.Sqrt(float64(d2)))
				k := (r - d) / d
				p[0] += dx * k
				p[1] += dy * k
				p[2] += dz * k
			} else {
				// 球心已经陷进盒子里了，挑最浅的方向推出去
				best, axis, sign := float32(math.MaxFloat32), 0, float32(1)
				for a := 0; a < 3; a++ {
					if v := p[a] - b.Min[a] + r; v < best {
						best, axis, sign = v, a, -1
					}
					if v := b.Max[a] - p[a] + r; v < best {
						best, axis, sign = v, a, 1
					}
				}
				p[axis] += sign * best
			}
			moved = true
		}
		if !moved {
			break
		}
	}
	return p
}

// Raycast 射线打场景（dir 要归一化），返回最近距离和盒子下标。slab 法，最远 maxDist
func (w *StaticWorld) Raycast(o, dir [3]float32, maxDist float32) (t float32, idx int, hit bool) {
	t, idx = maxDist, -1
	for i, b := range w.boxes { // 场景一般不大就直接遍历了，真嫌慢再换 DDA
		t0, t1 := float32(0), t
		ok := true
		for a := 0; a < 3 && ok; a++ {
			if math.Abs(float64(dir[a])) < 1e-9 {
				if o[a] < b.Min[a] || o[a] > b.Max[a] {
					ok = false
				}
				continue
			}
			inv := 1 / dir[a]
			n, f := (b.Min[a]-o[a])*inv, (b.Max[a]-o[a])*inv
			if n > f {
				n, f = f, n
			}
			if n > t0 {
				t0 = n
			}
			if f < t1 {
				t1 = f
			}
			if t0 > t1 {
				ok = false
			}
		}
		if ok && t0 <= t {
			t, idx, hit = t0, i, true
		}
	}
	return
}
