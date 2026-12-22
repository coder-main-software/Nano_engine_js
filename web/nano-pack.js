#!/usr/bin/env node
/*! nano-pack：资源打包兼体检（Node 18+，没有依赖）
 *
 *   node nano-pack.js <输入目录> <输出目录> [--max-mb 20] [--max-tex 4096] [--strict]
 *
 * 干这些事：
 *   1. 检查 glTF/GLB：魔数和长度、JSON、bufferView/accessor 有没有越界、引用的文件在不在，
 *      顺便数一下网格、材质、贴图、动画、三角形，算包围盒、贴图尺寸和大概显存
 *   2. 按内容哈希改名 name.<sha256 前 10 位>.ext，内容变了 URL 才变，缓存放心设一年
 *   3. .gltf 外挂的 buffer / 图片先打包，把 uri 换成哈希名，再给改完的 .gltf 算哈希
 *   4. 预压缩 .br / .gz（真变小了才留），给 Go 静态服务直接发
 *   5. 写 manifest.json（逻辑名对应哈希 URL、大小、SRI、统计、依赖）
 *
 * 有错误退出码 1，--strict 时警告也算错。
 * 包围盒只是各网格 POSITION 局部坐标的并集，没算节点变换，看个大概大小够了，别当精确的用
 */
"use strict";
const fs = require("fs"), path = require("path"), crypto = require("crypto"), zlib = require("zlib");

const MODEL = new Set([".glb", ".gltf"]);
const IMAGE = new Set([".png", ".jpg", ".jpeg", ".webp", ".ktx2"]);
const COMPRESSIBLE = new Set([".gltf", ".json", ".glb", ".bin", ".js", ".html", ".css", ".svg", ".txt", ".obj", ".wasm"]);
const sha256 = b => crypto.createHash("sha256").update(b).digest();

function imageSize(buf) {
  if (buf.length > 24 && buf.readUInt32BE(0) === 0x89504e47) return { w: buf.readUInt32BE(16), h: buf.readUInt32BE(20) }; // PNG IHDR
  if (buf[0] === 0xff && buf[1] === 0xd8) { // JPEG：找 SOF 段
    let i = 2;
    while (i + 9 < buf.length) {
      if (buf[i] !== 0xff) { i++; continue; }
      const m = buf[i + 1];
      if (m >= 0xc0 && m <= 0xcf && m !== 0xc4 && m !== 0xc8 && m !== 0xcc) return { h: buf.readUInt16BE(i + 5), w: buf.readUInt16BE(i + 7) };
      i += 2 + buf.readUInt16BE(i + 2);
    }
  }
  if (buf.length > 30 && buf.toString("ascii", 0, 4) === "RIFF" && buf.toString("ascii", 8, 12) === "WEBP") {
    const t = buf.toString("ascii", 12, 16);
    if (t === "VP8X") return { w: 1 + buf.readUIntLE(24, 3), h: 1 + buf.readUIntLE(27, 3) };
    if (t === "VP8 ") return { w: buf.readUInt16LE(26) & 0x3fff, h: buf.readUInt16LE(28) & 0x3fff };
  }
  return null;
}

/** 解析 GLB → { json, bin }；格式错误抛异常。 */
function parseGLB(buf) {
  if (buf.length < 20 || buf.readUInt32LE(0) !== 0x46546c67) throw new Error("不是 GLB（魔数不符）");
  if (buf.readUInt32LE(4) !== 2) throw new Error("仅支持 glTF 2.0（GLB version=" + buf.readUInt32LE(4) + "）");
  if (buf.readUInt32LE(8) !== buf.length) throw new Error(`GLB 声明长度 ${buf.readUInt32LE(8)} 与文件大小 ${buf.length} 不符（文件被截断或损坏）`);
  let off = 12, json = null, bin = null;
  while (off + 8 <= buf.length) {
    const len = buf.readUInt32LE(off), type = buf.readUInt32LE(off + 4), start = off + 8;
    if (start + len > buf.length) throw new Error("GLB 数据块越界");
    if (type === 0x4e4f534a && !json) json = JSON.parse(buf.toString("utf8", start, start + len));
    else if (type === 0x004e4942 && !bin) bin = buf.subarray(start, start + len);
    off = start + len; // 规范要求块长度 4 字节对齐
  }
  if (!json) throw new Error("GLB 缺少 JSON 块");
  return { json, bin };
}

const COMP = { 5120: 1, 5121: 1, 5122: 2, 5123: 2, 5125: 4, 5126: 4 }, NUM = { SCALAR: 1, VEC2: 2, VEC3: 3, VEC4: 4, MAT2: 4, MAT3: 9, MAT4: 16 };

/** 检查并统计一份 glTF JSON。resolveBuf(i) / resolveImg(i) 返回 Buffer 或 null */
function inspectGLTF(g, { bufLens, images }, issues) {
  const info = { meshes: (g.meshes || []).length, materials: (g.materials || []).length, textures: (g.textures || []).length,
    animations: (g.animations || []).length, nodes: (g.nodes || []).length, triangles: 0, bbox: null, textureMemory: 0, images: [] };
  if (!g.asset || !String(g.asset.version).startsWith("2")) issues.errors.push("缺少 asset.version 2.x");
  (g.bufferViews || []).forEach((bv, i) => {
    const len = bufLens[bv.buffer];
    if (len == null) return issues.errors.push(`bufferView[${i}] 引用了不存在的 buffer ${bv.buffer}`);
    if ((bv.byteOffset || 0) + bv.byteLength > len) issues.errors.push(`bufferView[${i}] 越界: ${bv.byteOffset || 0}+${bv.byteLength} > ${len}`);
  });
  (g.accessors || []).forEach((a, i) => {
    if (!COMP[a.componentType] || !NUM[a.type]) return issues.errors.push(`accessor[${i}] 类型非法`);
    if (a.bufferView == null) return; // 稀疏或者全零的 accessor
    const bv = (g.bufferViews || [])[a.bufferView];
    if (!bv) return issues.errors.push(`accessor[${i}] 引用了不存在的 bufferView ${a.bufferView}`);
    const need = (a.byteOffset || 0) + (bv.byteStride || COMP[a.componentType] * NUM[a.type]) * (a.count - 1) + COMP[a.componentType] * NUM[a.type];
    if (a.count > 0 && need > bv.byteLength) issues.errors.push(`accessor[${i}] 超出其 bufferView（需要 ${need}，只有 ${bv.byteLength}）`);
  });
  for (const m of g.meshes || []) for (const p of m.primitives || []) {
    const acc = (g.accessors || [])[p.attributes && p.attributes.POSITION], mode = p.mode == null ? 4 : p.mode;
    if (!acc) { issues.warnings.push("存在没有 POSITION 的 primitive"); continue; }
    const n = p.indices != null ? (g.accessors[p.indices] || {}).count || 0 : acc.count;
    info.triangles += mode === 4 ? Math.floor(n / 3) : mode === 5 || mode === 6 ? Math.max(0, n - 2) : 0;
    if (acc.min && acc.max) {
      if (!info.bbox) info.bbox = { min: acc.min.slice(0, 3), max: acc.max.slice(0, 3) };
      else for (let k = 0; k < 3; k++) { info.bbox.min[k] = Math.min(info.bbox.min[k], acc.min[k]); info.bbox.max[k] = Math.max(info.bbox.max[k], acc.max[k]); }
    }
  }
  images.forEach((buf, i) => {
    if (!buf) return;
    const sz = imageSize(buf); if (!sz) return;
    info.images.push({ index: i, w: sz.w, h: sz.h });
    info.textureMemory += Math.round(sz.w * sz.h * 4 * 1.33);
  });
  return info;
}

function pack(inDir, outDir, opt = {}) {
  const maxMB = opt.maxMB || 20, maxTex = opt.maxTex || 4096;
  const issues = { errors: [], warnings: [] }, manifest = { version: 1, generated: new Date().toISOString(), files: {}, totals: { files: 0, bytes: 0, brBytes: 0 } };
  fs.mkdirSync(outDir, { recursive: true });
  const done = new Map(); // 记一下打过包的文件（绝对路径对应哈希信息），共享依赖不重复处理

  const emit = (logical, data, ext) => {
    const hex = sha256(data).toString("hex"), dir = path.dirname(logical), base = path.basename(logical, ext);
    const hashed = path.posix.join(dir === "." ? "" : dir.split(path.sep).join("/"), `${base}.${hex.slice(0, 10)}${ext}`);
    const dest = path.join(outDir, hashed); fs.mkdirSync(path.dirname(dest), { recursive: true }); fs.writeFileSync(dest, data);
    const rec = { url: hashed, size: data.length, sha256: hex, integrity: "sha256-" + Buffer.from(sha256(data)).toString("base64") };
    if (COMPRESSIBLE.has(ext.toLowerCase()) && data.length > 256) {
      const br = zlib.brotliCompressSync(data, { params: { [zlib.constants.BROTLI_PARAM_QUALITY]: 9 } }), gz = zlib.gzipSync(data, { level: 9 });
      const bytes = {};
      if (br.length < data.length * 0.95) { fs.writeFileSync(dest + ".br", br); bytes.br = br.length; manifest.totals.brBytes += br.length; }
      if (gz.length < data.length * 0.95) { fs.writeFileSync(dest + ".gz", gz); bytes.gz = gz.length; }
      if (Object.keys(bytes).length) rec.compressed = bytes;
    }
    if (!rec.compressed) manifest.totals.brBytes += data.length;
    manifest.totals.files++; manifest.totals.bytes += data.length;
    return rec;
  };

  const walk = d => fs.readdirSync(d, { withFileTypes: true }).flatMap(e => e.isDirectory() ? walk(path.join(d, e.name)) : [path.join(d, e.name)]);
  const files = walk(inDir).sort();

  const processFile = abs => {
    if (done.has(abs)) return done.get(abs);
    const rel = path.relative(inDir, abs), ext = path.extname(abs), logical = rel.split(path.sep).join("/");
    let data = fs.readFileSync(abs), rec, info = null, deps = [];
    try {
      if (ext.toLowerCase() === ".glb") {
        const { json, bin } = parseGLB(data), local = { errors: [], warnings: [] };
        const bufLens = (json.buffers || []).map((b, i) => (i === 0 && bin ? bin.length : b.uri && b.uri.startsWith("data:") ? Buffer.from(b.uri.split(",")[1] || "", "base64").length : null));
        const images = (json.images || []).map(im => {
          if (im.bufferView != null) { const bv = (json.bufferViews || [])[im.bufferView]; return bv && bin ? bin.subarray(bv.byteOffset || 0, (bv.byteOffset || 0) + bv.byteLength) : null; }
          if (im.uri && im.uri.startsWith("data:")) return Buffer.from(im.uri.split(",")[1] || "", "base64");
          if (im.uri) local.warnings.push(`GLB 引用了外部图片 ${im.uri}（GLB 应自包含）`);
          return null;
        });
        info = inspectGLTF(json, { bufLens, images }, local);
        local.errors.forEach(e => issues.errors.push(`${logical}: ${e}`)); local.warnings.forEach(w => issues.warnings.push(`${logical}: ${w}`));
      } else if (ext.toLowerCase() === ".gltf") {
        const json = JSON.parse(data.toString("utf8")), local = { errors: [], warnings: [] }, dir = path.dirname(abs);
        const ext2 = u => { // 外部依赖先打包，uri 换成哈希名
          if (!u || u.startsWith("data:")) return null;
          const dep = path.resolve(dir, decodeURIComponent(u));
          if (!dep.startsWith(path.resolve(inDir) + path.sep) || !fs.existsSync(dep)) { local.errors.push(`引用的文件不存在或在输入目录之外: ${u}`); return null; }
          const r = processFile(dep); deps.push(path.relative(inDir, dep).split(path.sep).join("/"));
          return { rec: r, rel: path.posix.relative(path.posix.dirname(logical), r.url) };
        };
        const bufLens = (json.buffers || []).map(b => { const d = ext2(b.uri); if (d) { b.uri = encodeURI(d.rel); return d.rec.size; } return b.uri && b.uri.startsWith("data:") ? Buffer.from(b.uri.split(",")[1] || "", "base64").length : null; });
        const images = (json.images || []).map(im => {
          const d = ext2(im.uri); if (d) { im.uri = encodeURI(d.rel); return fs.readFileSync(path.join(outDir, d.rec.url)); }
          return im.uri && im.uri.startsWith("data:") ? Buffer.from(im.uri.split(",")[1] || "", "base64") : null;
        });
        info = inspectGLTF(json, { bufLens, images }, local);
        local.errors.forEach(e => issues.errors.push(`${logical}: ${e}`)); local.warnings.forEach(w => issues.warnings.push(`${logical}: ${w}`));
        data = Buffer.from(JSON.stringify(json)); // 改完 uri 的 JSON，顺手把空白去了
      } else if (IMAGE.has(ext.toLowerCase())) {
        const sz = imageSize(data); if (sz) info = { w: sz.w, h: sz.h };
        else if (ext.toLowerCase() !== ".ktx2") issues.warnings.push(`${logical}: 无法解析图片尺寸`);
      }
    } catch (e) { issues.errors.push(`${logical}: ${e.message}`); info = null; }
    if (info && info.images) info.images.forEach(im => { if (Math.max(im.w, im.h) > maxTex) issues.warnings.push(`${logical}: 贴图 #${im.index} 尺寸 ${im.w}×${im.h} 超过 ${maxTex}`); });
    if (info && info.w && Math.max(info.w, info.h) > maxTex) issues.warnings.push(`${logical}: 图片尺寸 ${info.w}×${info.h} 超过 ${maxTex}`);
    if (data.length > maxMB * 1048576) issues.warnings.push(`${logical}: 文件 ${(data.length / 1048576).toFixed(1)}MB 超过 ${maxMB}MB`);
    rec = emit(logical, data, ext);
    if (info) rec.info = info;
    if (deps.length) rec.deps = [...new Set(deps)];
    done.set(abs, rec); manifest.files[logical] = rec;
    return rec;
  };
  for (const f of files) processFile(f);
  manifest.issues = issues;
  fs.writeFileSync(path.join(outDir, "manifest.json"), JSON.stringify(manifest, null, 2));
  return { manifest, issues };
}

module.exports = { pack, parseGLB, imageSize, inspectGLTF };

if (require.main === module) {
  const a = process.argv.slice(2), flag = (n, d) => { const i = a.indexOf(n); return i >= 0 ? a.splice(i, 2)[1] : d; };
  const maxMB = +flag("--max-mb", 20), maxTex = +flag("--max-tex", 4096), strict = a.includes("--strict") && a.splice(a.indexOf("--strict"), 1);
  if (a.length < 2) { console.error("用法: nano-pack <输入目录> <输出目录> [--max-mb 20] [--max-tex 4096] [--strict]"); process.exit(2); }
  const { manifest, issues } = pack(a[0], a[1], { maxMB, maxTex }), t = manifest.totals;
  console.log(`打包 ${t.files} 个文件，${(t.bytes / 1048576).toFixed(2)}MB（预压缩后约 ${(t.brBytes / 1048576).toFixed(2)}MB）→ ${a[1]}/manifest.json`);
  issues.warnings.forEach(w => console.warn("警告:", w)); issues.errors.forEach(e => console.error("错误:", e));
  process.exit(issues.errors.length || (strict && issues.warnings.length) ? 1 : 0);
}
