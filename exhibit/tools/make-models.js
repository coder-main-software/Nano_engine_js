#!/usr/bin/env node
/*! 捏几个演示用的 GLB：立方体、金字塔、八面体。平直着色，带法线、包围盒和 PBR 材质。
 *
 *   node tools/make-models.js <输出目录>
 *
 * 手头没有美术资源的时候，靠它也能把打包、校验、发布、展厅加载整条路跑通 (・ω・)
 * 正式项目换成自己的 .glb 就行。原点在底面中心，高 1.2 左右，直接坐在展台上。
 */
"use strict";
const fs = require("fs"), path = require("path");

function flatMesh(tris) { // tris 长这样：[[a,b,c], ...]，顶点是 [x,y,z]。要平直着色，所以每个面单独给法线
  const pos = [], nor = [], idx = [];
  for (const [a, b, c] of tris) {
    const u = [b[0] - a[0], b[1] - a[1], b[2] - a[2]], v = [c[0] - a[0], c[1] - a[1], c[2] - a[2]];
    let n = [u[1] * v[2] - u[2] * v[1], u[2] * v[0] - u[0] * v[2], u[0] * v[1] - u[1] * v[0]]; const l = Math.hypot(...n) || 1; n = n.map(x => x / l);
    const base = pos.length / 3; for (const p of [a, b, c]) { pos.push(...p); nor.push(...n); } idx.push(base, base + 1, base + 2);
  }
  return { pos, nor, idx };
}
const quad = (a, b, c, d) => [[a, b, c], [a, c, d]]; // 逆时针
function cube(h = 1.0) {
  const s = h / 2, y0 = 0, y1 = h, v = (x, y, z) => [x * s, y0 + (y + 1) * s, z * s];
  const P = [v(-1, -1, -1), v(1, -1, -1), v(1, 1, -1), v(-1, 1, -1), v(-1, -1, 1), v(1, -1, 1), v(1, 1, 1), v(-1, 1, 1)];
  return flatMesh([...quad(P[4], P[5], P[6], P[7]), ...quad(P[1], P[0], P[3], P[2]), ...quad(P[0], P[4], P[7], P[3]), ...quad(P[5], P[1], P[2], P[6]), ...quad(P[3], P[7], P[6], P[2]), ...quad(P[0], P[1], P[5], P[4])]);
}
function pyramid(h = 1.2, r = 0.7) {
  const A = [-r, 0, -r], B = [r, 0, -r], C = [r, 0, r], D = [-r, 0, r], T = [0, h, 0];
  return flatMesh([[A, D, T], [D, C, T], [C, B, T], [B, A, T], ...quad(A, B, C, D)]); // 底面按 A B C D 绕过去本来就朝下 (-y)，别再翻了
}
function gem(h = 1.2, r = 0.55) {
  const m = h / 2, T = [0, h, 0], Bt = [0, 0, 0], E = [[r, m, 0], [0, m, r], [-r, m, 0], [0, m, -r]], f = [];
  for (let i = 0; i < 4; i++) { f.push([E[(i + 1) % 4], E[i], T]); f.push([E[i], E[(i + 1) % 4], Bt]); } // 叉积算过：上半是 (E[i+1],E[i],T)，下半是 (E[i],E[i+1],Bt)，这样法线才朝外
  return flatMesh(f);
}

function toGLB({ pos, nor, idx }, color, name) {
  const P = Buffer.alloc(pos.length * 4), N = Buffer.alloc(nor.length * 4), I = Buffer.alloc(idx.length * 2);
  pos.forEach((v, i) => P.writeFloatLE(v, i * 4)); nor.forEach((v, i) => N.writeFloatLE(v, i * 4)); idx.forEach((v, i) => I.writeUInt16LE(v, i * 2));
  const padded = b => Buffer.concat([b, Buffer.alloc((4 - b.length % 4) % 4)]), bin = Buffer.concat([padded(P), padded(N), padded(I)]);
  const mn = [0, 1, 2].map(k => Math.min(...pos.filter((_, i) => i % 3 === k))), mx = [0, 1, 2].map(k => Math.max(...pos.filter((_, i) => i % 3 === k)));
  const json = { asset: { version: "2.0", generator: "nano make-models" }, scene: 0, scenes: [{ nodes: [0] }], nodes: [{ mesh: 0, name }],
    meshes: [{ name, primitives: [{ attributes: { POSITION: 0, NORMAL: 1 }, indices: 2, material: 0 }] }],
    materials: [{ name: name + "-mat", pbrMetallicRoughness: { baseColorFactor: color, metallicFactor: 0.15, roughnessFactor: 0.42 } }],
    accessors: [{ bufferView: 0, componentType: 5126, count: pos.length / 3, type: "VEC3", min: mn, max: mx }, { bufferView: 1, componentType: 5126, count: nor.length / 3, type: "VEC3" }, { bufferView: 2, componentType: 5123, count: idx.length, type: "SCALAR" }],
    bufferViews: [{ buffer: 0, byteOffset: 0, byteLength: P.length, target: 34962 }, { buffer: 0, byteOffset: padded(P).length, byteLength: N.length, target: 34962 }, { buffer: 0, byteOffset: padded(P).length + padded(N).length, byteLength: I.length, target: 34963 }],
    buffers: [{ byteLength: bin.length }] };
  let j = Buffer.from(JSON.stringify(json)); j = Buffer.concat([j, Buffer.alloc((4 - j.length % 4) % 4, 0x20)]);
  const out = Buffer.alloc(12 + 8 + j.length + 8 + bin.length);
  out.writeUInt32LE(0x46546c67, 0); out.writeUInt32LE(2, 4); out.writeUInt32LE(out.length, 8);
  out.writeUInt32LE(j.length, 12); out.writeUInt32LE(0x4e4f534a, 16); j.copy(out, 20);
  const o = 20 + j.length; out.writeUInt32LE(bin.length, o); out.writeUInt32LE(0x004e4942, o + 4); bin.copy(out, o + 8); return out;
}

const MODELS = { cube: [cube(), [0.91, 0.64, 0.37, 1]], pyramid: [pyramid(), [0.36, 0.64, 0.91, 1]], gem: [gem(), [0.55, 0.9, 0.7, 1]] };
module.exports = { MODELS, toGLB, build: dir => { fs.mkdirSync(dir, { recursive: true }); for (const [n, [m, c]] of Object.entries(MODELS)) fs.writeFileSync(path.join(dir, n + ".glb"), toGLB(m, c, n)); return Object.keys(MODELS); } };
if (require.main === module) { const d = process.argv[2]; if (!d) { console.error("用法: make-models <输出目录>"); process.exit(2); } console.log("已生成:", module.exports.build(d).join(", "), "→", d); }
