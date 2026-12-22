#!/usr/bin/env node
/*! gen-solids：按 hall.json 的描述算出碰撞盒 solids，再写回 hall.json。服务器和浏览器读的是同一份。
 *
 *   node tools/gen-solids.js hall.json [--check]
 *
 * 加 --check 就只看 solids 过没过期，不写文件（CI 用）。
 * 展台不用手写，每件展品的 pos 上会自动放一个 pedestal.size 大小的盒子，底面贴地、居中。
 */
"use strict";
const fs = require("fs");

function deriveSolids(hall) {
  const out = [], box = (mn, mx) => out.push({ min: mn.slice(), max: mx.slice() });
  for (const w of hall.walls || []) box(w.min, w.max);
  for (const c of hall.columns || []) box(c.min, c.max);
  const [sx, sy, sz] = (hall.pedestal && hall.pedestal.size) || [2, 1, 2];
  for (const e of hall.exhibits || []) { const [x, z] = e.pos; box([x - sx / 2, 0, z - sz / 2], [x + sx / 2, sy, z + sz / 2]); }
  return out;
}
/** 展品摆在展台顶面，这里算它的世界坐标 */
function exhibitAnchor(hall, e) { const sy = (hall.pedestal && hall.pedestal.size[1]) || 1; return [e.pos[0], sy, e.pos[1]]; }

function validate(hall) {
  const errs = [], ids = new Set();
  for (const e of hall.exhibits || []) {
    if (!/^[a-z0-9_-]{1,32}$/.test(e.id || "")) errs.push(`展品 id 非法: ${e.id}`);
    if (ids.has(e.id)) errs.push(`展品 id 重复: ${e.id}`); ids.add(e.id);
    if (!e.model) errs.push(`展品 ${e.id} 缺少 model`);
    if (!Array.isArray(e.pos) || e.pos.length !== 2 || !e.pos.every(Number.isFinite)) errs.push(`展品 ${e.id} 的 pos 必须是 [x,z]`);
    if (!e.title) errs.push(`展品 ${e.id} 缺少 title`);
  }
  return errs;
}

module.exports = { deriveSolids, exhibitAnchor, validate };

if (require.main === module) {
  const file = process.argv[2], check = process.argv.includes("--check");
  if (!file) { console.error("用法: gen-solids hall.json [--check]"); process.exit(2); }
  const hall = JSON.parse(fs.readFileSync(file, "utf8")), errs = validate(hall);
  if (errs.length) { errs.forEach(e => console.error("错误:", e)); process.exit(1); }
  const solids = deriveSolids(hall);
  if (check) { const same = JSON.stringify(hall.solids) === JSON.stringify(solids); console.log(same ? "solids 是最新的" : "solids 已过期，请运行 gen-solids"); process.exit(same ? 0 : 1); }
  hall.solids = solids; fs.writeFileSync(file, JSON.stringify(hall, null, 2) + "\n");
  console.log(`已写入 ${solids.length} 个碰撞体 → ${file}`);
}
