const assert = require("assert"), fs = require("fs"), os = require("os"), path = require("path"), zlib = require("zlib"), crypto = require("crypto");
const { spawnSync } = require("child_process");
const { pack, parseGLB } = require("./nano-pack.js");

const { png, tri, gltfJSON, glb } = require("./testlib.js");
const mk = () => fs.mkdtempSync(path.join(os.tmpdir(), "pk-"));
const write = (d, rel, data) => { const p = path.join(d, rel); fs.mkdirSync(path.dirname(p), { recursive: true }); fs.writeFileSync(p, data); };

// ========== 1) 正常打包 ==========
const inp = mk(), out1 = mk(), out2 = mk(), out3 = mk();
const bin = tri();
write(inp, "models/tri.glb", glb(gltfJSON({ buffers: [{ byteLength: 44 }] }), bin));
write(inp, "models/ext.gltf", JSON.stringify(gltfJSON({ buffers: [{ uri: "ext.bin", byteLength: 44 }], images: [{ uri: "../tex/a.png" }], textures: [{ source: 0 }] }), null, 2) + " ".repeat(2000));
write(inp, "models/ext.bin", bin);
write(inp, "tex/a.png", png(8, 4));
write(inp, "notes.txt", "hello ".repeat(500));
const r1 = pack(inp, out1), m1 = r1.manifest;
assert.deepStrictEqual(r1.issues.errors, [], "正常资源不应有错误: " + r1.issues.errors);
for (const [logical, rec] of Object.entries(m1.files)) {
  assert(/\.[0-9a-f]{10}\.[a-z]+$/.test(rec.url), "哈希文件名: " + rec.url);
  const data = fs.readFileSync(path.join(out1, rec.url));
  assert.strictEqual(crypto.createHash("sha256").update(data).digest("hex"), rec.sha256, logical + " sha256");
  assert.strictEqual(rec.integrity, "sha256-" + crypto.createHash("sha256").update(data).digest("base64"), logical + " SRI");
  assert.strictEqual(rec.size, data.length);
  assert(rec.url.includes(rec.sha256.slice(0, 10)), "文件名里的哈希对应内容");
}
const g = m1.files["models/tri.glb"].info;
assert.strictEqual(g.triangles, 1); assert.deepStrictEqual(g.bbox, { min: [0, 0, 0], max: [1, 1, 0] }); assert.strictEqual(g.meshes, 1);
assert.deepStrictEqual(m1.files["tex/a.png"].info, { w: 8, h: 4 }, "PNG 尺寸解析");
const ext = m1.files["models/ext.gltf"];
assert.deepStrictEqual(ext.deps.sort(), ["models/ext.bin", "tex/a.png"], "gltf 依赖被记录");
assert.strictEqual(ext.info.triangles, 1); assert.deepStrictEqual(ext.info.images, [{ index: 0, w: 8, h: 4 }]);
const rewritten = JSON.parse(fs.readFileSync(path.join(out1, ext.url), "utf8"));
assert.strictEqual(path.posix.join(path.posix.dirname(ext.url), decodeURI(rewritten.buffers[0].uri)), m1.files["models/ext.bin"].url, "buffer uri 改写为哈希名");
assert.strictEqual(path.posix.join(path.posix.dirname(ext.url), decodeURI(rewritten.images[0].uri)), m1.files["tex/a.png"].url, "image uri 改写为哈希名（含 ../ 相对路径）");
assert(fs.existsSync(path.join(out1, m1.files["models/ext.bin"].url)) && fs.existsSync(path.join(out1, m1.files["tex/a.png"].url)));
// 预压缩：.br 解开要和原文件一个字节不差，压不小的就不生成
const txt = m1.files["notes.txt"]; assert(txt.compressed && txt.compressed.br < txt.size / 5, "文本被压缩");
assert(fs.readFileSync(path.join(out1, txt.url)).equals(zlib.brotliDecompressSync(fs.readFileSync(path.join(out1, txt.url + ".br")))), "br 无损");
assert(fs.readFileSync(path.join(out1, txt.url)).equals(zlib.gunzipSync(fs.readFileSync(path.join(out1, txt.url + ".gz")))), "gz 无损");
assert(!m1.files["tex/a.png"].compressed, "png 不重复压缩");

// ========== 2) 缓存失效：同样输入同样结果，依赖变了要级联 ==========
const r2 = pack(inp, out2).manifest;
for (const k of Object.keys(m1.files)) assert.strictEqual(r2.files[k].url, m1.files[k].url, "相同输入 → 相同 URL（确定性）: " + k);
const bin2 = Buffer.from(bin); bin2[0] ^= 1; write(inp, "models/ext.bin", bin2);
const r3 = pack(inp, out3).manifest;
assert.notStrictEqual(r3.files["models/ext.bin"].url, m1.files["models/ext.bin"].url, "内容变了 URL 必变");
assert.notStrictEqual(r3.files["models/ext.gltf"].url, m1.files["models/ext.gltf"].url, "依赖变了，引用它的 gltf 的 URL 也必须变（级联）");
assert.strictEqual(r3.files["models/tri.glb"].url, m1.files["models/tri.glb"].url, "无关文件的 URL 不变（缓存不失效）");
assert.strictEqual(r3.files["tex/a.png"].url, m1.files["tex/a.png"].url);

// ========== 3) 坏资源得抓出来 ==========
const bad = mk(), badOut = mk();
const good = glb(gltfJSON({ buffers: [{ byteLength: 44 }] }), bin);
write(bad, "truncated.glb", good.subarray(0, good.length - 10));
write(bad, "notglb.glb", Buffer.from("this is not a glb at all......"));
write(bad, "overflow.glb", glb(gltfJSON({ buffers: [{ byteLength: 44 }], bufferViews: [{ buffer: 0, byteOffset: 0, byteLength: 9999 }] }), bin));
write(bad, "badacc.glb", glb(gltfJSON({ buffers: [{ byteLength: 44 }], accessors: [{ bufferView: 0, componentType: 5126, count: 100, type: "VEC3" }] }), bin));
write(bad, "missing.gltf", JSON.stringify(gltfJSON({ buffers: [{ uri: "nope.bin", byteLength: 44 }] })));
write(bad, "escape.gltf", JSON.stringify(gltfJSON({ buffers: [{ uri: "../../etc/passwd", byteLength: 44 }] })));
const { issues } = pack(bad, badOut), errs = issues.errors.join("\n");
for (const [needle, what] of [["truncated.glb", "被截断"], ["notglb.glb", "魔数"], ["overflow.glb", "越界"], ["badacc.glb", "accessor"], ["missing.gltf", "不存在"], ["escape.gltf", "输入目录之外"]])
  assert(issues.errors.some(e => e.includes(needle)), `应报告 ${needle} (${what}):\n${errs}`);
assert(!issues.errors.some(e => e.startsWith("tri")), "不误报");

// ========== 4) CLI 退出码和 --strict ==========
const run = (...a) => spawnSync(process.execPath, [path.join(__dirname, "nano-pack.js"), ...a], { encoding: "utf8" });
assert.strictEqual(run(inp, mk()).status, 0, "正常资源退出码 0");
assert.strictEqual(run(bad, mk()).status, 1, "有错误退出码 1");
const warnOnly = run(inp, mk(), "--max-tex", "4");
assert.strictEqual(warnOnly.status, 0); assert(/超过 4/.test(warnOnly.stderr), "超限贴图给出警告");
assert.strictEqual(run(inp, mk(), "--max-tex", "4", "--strict").status, 1, "--strict 下警告也算失败");
assert.strictEqual(run().status, 2, "缺参数退出码 2");
console.log("打包/校验 OK: 哈希命名确定且级联正确，预压缩无损，6 类坏资源全部被抓，CLI 退出码符合约定");
