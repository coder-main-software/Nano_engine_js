// world.go  世界几何的格式和加载检查。服务器和浏览器读同一份 JSON，省得两边各写各的对不上
//
//	{ "bounds": 30, "spawn": [0,0,12], "cell": 4, "radius": 0.5,
//	  "solids": [ {"min":[x,y,z],"max":[x,y,z]}, ... ] }
//
// 启动时就查：数字要有限、min<max、出生点在界内且没埋在障碍里。
// 启动报错总比玩家卡墙里才发现强 (´∩｡• ᵕ •｡∩`)
package wslat

import (
	"encoding/json"
	"errors"
	"fmt"
	"math"
	"os"
)

type SolidSpec struct {
	Min [3]float32 `json:"min"`
	Max [3]float32 `json:"max"`
}

type WorldSpec struct {
	Bounds float32     `json:"bounds"`
	Spawn  [3]float32  `json:"spawn"`
	Cell   float32     `json:"cell"`
	Radius float32     `json:"radius"`
	Planar bool        `json:"planar"`
	Solids []SolidSpec `json:"solids"`
}

const maxSolids = 20000

func fin(v float32) bool { return !math.IsNaN(float64(v)) && !math.IsInf(float64(v), 0) }

// ParseWorldSpec 解析加校验。JSON 里多出来的字段（展厅描述之类）不管，只取几何
func ParseWorldSpec(b []byte) (*WorldSpec, error) {
	var w WorldSpec
	if err := json.Unmarshal(b, &w); err != nil {
		return nil, fmt.Errorf("世界文件不是合法 JSON: %w", err)
	}
	if w.Bounds <= 0 || !fin(w.Bounds) {
		return nil, errors.New("bounds 必须是正数")
	}
	if w.Cell == 0 {
		w.Cell = 4
	}
	if w.Radius == 0 {
		w.Radius = 0.5
	}
	if w.Cell <= 0 || !fin(w.Cell) || w.Radius <= 0 || !fin(w.Radius) {
		return nil, errors.New("cell / radius 必须是正数")
	}
	if len(w.Solids) > maxSolids {
		return nil, fmt.Errorf("障碍数量 %d 超过上限 %d", len(w.Solids), maxSolids)
	}
	for i, s := range w.Solids {
		for a := 0; a < 3; a++ {
			if !fin(s.Min[a]) || !fin(s.Max[a]) {
				return nil, fmt.Errorf("solids[%d] 含非有限数", i)
			}
			if s.Min[a] >= s.Max[a] {
				return nil, fmt.Errorf("solids[%d] 轴 %d 的 min(%g) 必须小于 max(%g)", i, a, s.Min[a], s.Max[a])
			}
		}
	}
	for a := 0; a < 3; a++ {
		if !fin(w.Spawn[a]) || w.Spawn[a] < -w.Bounds || w.Spawn[a] > w.Bounds {
			return nil, fmt.Errorf("spawn 必须在 ±bounds(%g) 内", w.Bounds)
		}
	}
	if got := w.Build().Resolve(w.Spawn, w.Radius); got != w.Spawn {
		return nil, fmt.Errorf("spawn %v 与障碍重叠（会被推到 %v）", w.Spawn, got)
	}
	return &w, nil
}

func LoadWorldSpec(path string) (*WorldSpec, error) {
	b, err := os.ReadFile(path)
	if err != nil {
		return nil, err
	}
	return ParseWorldSpec(b)
}

func (w *WorldSpec) Build() *StaticWorld {
	boxes := make([]AABB, len(w.Solids))
	for i, s := range w.Solids {
		boxes[i] = AABB{Min: s.Min, Max: s.Max}
	}
	return NewStaticWorld(boxes, w.Cell)
}

// RoomConfig 用这个世界填房间配置，速度频率那些调用方自己补
func (w *WorldSpec) RoomConfig(base RoomConfig) RoomConfig {
	base.World, base.Radius, base.Bounds, base.Planar = w.Build(), w.Radius, w.Bounds, w.Planar
	sp := w.Spawn
	base.Spawn = func(uint16) (float32, float32, float32) { return sp[0], sp[1], sp[2] }
	return base
}
