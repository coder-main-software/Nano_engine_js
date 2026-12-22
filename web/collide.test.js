// 和 Go 用同一份测试向量，几何一样输入一样，结果也得一样
const assert = require("assert"), fs = require("fs"), path = require("path");
const { World } = require("./nano-collide.js"), S = require("./nano-sync.js");
const file = path.resolve(__dirname, process.argv[2] || "../server/testdata/collide_vectors.json");
const v = JSON.parse(fs.readFileSync(file, "utf8")), f = Math.fround;
const w = new World(v.boxes, v.cell);
let worst = 0, moved = 0;
v.resolve.forEach((c, i) => {
  const p = { x: f(c.in[0]), y: f(c.in[1]), z: f(c.in[2]) }; w.resolve(p, v.radius);
  const e = Math.max(Math.abs(p.x - c.out[0]), Math.abs(p.y - c.out[1]), Math.abs(p.z - c.out[2])); worst = Math.max(worst, e);
  assert(e < 1e-3, `Resolve 向量 ${i} 不一致: JS=(${p.x},${p.y},${p.z}) Go=${c.out} 误差 ${e}`);
  if (c.in.some((x, k) => x !== c.out[k])) moved++;
});
let hits = 0, rworst = 0;
v.rays.forEach((c, i) => {
  const r = w.raycast(c.o.map(f), c.d.map(f), c.max);
  assert.strictEqual(r.hit, c.hit, `Raycast 向量 ${i} 命中与否不一致`);
  if (c.hit) { assert.strictEqual(r.idx, c.idx, `Raycast 向量 ${i} 命中的盒不同`); const e = Math.abs(r.t - c.t); rworst = Math.max(rworst, e); assert(e < 1e-3, `Raycast ${i} t 误差 ${e}`); hits++; }
});
assert(moved > 50 && hits > 30, "向量覆盖不足");
// 跟 Go 的 TestRoomWallSlide 是同一个场景：贴墙停在 4.5，沿着墙接着走
const wall = new World([[[5, -5, -50], [6, 5, 50]]], 4), s = { x: 0, y: 0, z: 0, yaw: 0 };
for (let i = 0; i < 90; i++) S.step(s, 1, 0, 1, 6, f(1 / 30), 100, wall, 0.5);
assert(s.x <= 4.5 + 1e-3 && s.x > 4.4 && s.z > 8, `墙面滑动: x=${s.x} z=${s.z}`);
console.log(`碰撞一致性: OK  (${v.resolve.length} 条推出[${moved} 条实际移动] 最大误差 ${worst.toExponential(1)}；${v.rays.length} 条射线[${hits} 命中] 最大误差 ${rworst.toExponential(1)})`);
