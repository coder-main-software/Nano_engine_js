package wslat

import (
	"math"
	"strings"
	"testing"
)

const okWorld = `{"name":"x","bounds":30,"planar":true,"spawn":[0,0,12],"solids":[{"min":[-1,0,-1],"max":[1,1,1]}],"exhibits":[{"id":"a"}]}`

func TestParseWorldSpec(t *testing.T) {
	w, err := ParseWorldSpec([]byte(okWorld))
	if err != nil {
		t.Fatal(err)
	}
	if w.Cell != 4 || w.Radius != 0.5 || len(w.Solids) != 1 {
		t.Fatalf("默认值/解析: %+v", w)
	}
	cases := map[string]string{
		"非 JSON":     `{`,
		"bounds 为 0": `{"bounds":0,"spawn":[0,0,0],"solids":[]}`,
		"min>=max":   `{"bounds":10,"spawn":[0,0,5],"solids":[{"min":[1,0,0],"max":[1,1,1]}]}`,
		"min>max":    `{"bounds":10,"spawn":[0,0,5],"solids":[{"min":[2,0,0],"max":[1,1,1]}]}`,
		"spawn 越界":   `{"bounds":10,"spawn":[0,0,11],"solids":[]}`,
		"spawn 在墙里":  `{"bounds":10,"spawn":[0,0.5,0],"solids":[{"min":[-1,0,-1],"max":[1,1,1]}]}`,
		"spawn 贴墙重叠": `{"bounds":10,"spawn":[1.2,0.5,0],"solids":[{"min":[-1,0,-1],"max":[1,1,1]}]}`,
		"radius 为负":  `{"bounds":10,"spawn":[0,0,5],"radius":-1,"solids":[]}`,
	}
	for name, js := range cases {
		if _, err := ParseWorldSpec([]byte(js)); err == nil {
			t.Errorf("%s 应被拒绝", name)
		}
	}
	// JSON 写不出 NaN，但 1e999 会变成 ±Inf（Go 解析成 float32 要么报错要么给 Inf），两种都得拒
	if _, err := ParseWorldSpec([]byte(`{"bounds":10,"spawn":[0,0,5],"solids":[{"min":[0,0,0],"max":[1e999,1,1]}]}`)); err == nil {
		t.Error("溢出的数值应被拒绝")
	}
	var many strings.Builder
	many.WriteString(`{"bounds":10,"spawn":[0,0,5],"solids":[`)
	for i := 0; i <= maxSolids; i++ {
		if i > 0 {
			many.WriteString(",")
		}
		many.WriteString(`{"min":[8,0,8],"max":[9,1,9]}`)
	}
	many.WriteString("]}")
	if _, err := ParseWorldSpec([]byte(many.String())); err == nil {
		t.Error("障碍数量超限应被拒绝")
	}
}

func TestWorldSpecRoomConfig(t *testing.T) {
	w, _ := ParseWorldSpec([]byte(okWorld))
	if !w.Planar {
		t.Fatal("planar 应被解析")
	}
	r := NewRoom(w.RoomConfig(RoomConfig{Speed: 6}))
	if !r.cfg.Planar {
		t.Fatal("planar 应传到房间配置")
	}
	s := fakeSession()
	e := r.Join(s)
	if e.X != 0 || e.Z != 12 {
		t.Fatalf("应出生在 spawn: %v,%v", e.X, e.Z)
	}
	for i := uint32(1); i <= 120; i++ { // 一直往 -z 走，会撞上中间那块 (z∈[-1,1])
		r.Input(s, inputBody(i, 0, 0, -1))
		r.Step()
	}
	if e.Z < 1.5-1e-3 || math.IsNaN(float64(e.Z)) {
		t.Fatalf("应被障碍挡在 z≈1.5（1 + 半径 0.5），实际 %v", e.Z)
	}
}
