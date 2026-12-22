// 资源加载器对接真的 Go 静态服务（预压缩 + 哈希缓存头）。用法：node assets.test.js <nano-server>
const assert = require("assert"), fs = require("fs"), os = require("os"), path = require("path"), crypto = require("crypto"), { spawn } = require("child_process");
const { pack } = require("./nano-pack.js"), { Assets, IntegrityError } = require("./nano-assets.js"), Pace = require("./nano-pace.js");
const { tri, gltfJSON, glb } = require("./testlib.js");
const sleep = ms => new Promise(r => setTimeout(r, ms));
const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "as-")), src = path.join(tmp, "src"), dist = path.join(tmp, "dist");
const put = (rel, d) => { const p = path.join(src, rel); fs.mkdirSync(path.dirname(p), { recursive: true }); fs.writeFileSync(p, d); };

const triGlb = glb(gltfJSON({ buffers: [{ byteLength: 44 }] }), tri());
const bigBin = Buffer.concat([tri(), crypto.randomBytes(300000)]), bigGlb = glb(gltfJSON({ buffers: [{ byteLength: bigBin.length }] }), bigBin);
put("models/tri.glb", triGlb); put("models/big.glb", bigGlb); put("notes.txt", "hello model ".repeat(2000));
for (let i = 0; i < 6; i++) put(`models/m${i}.glb`, glb(gltfJSON({ buffers: [{ byteLength: 44 }], extras: { i } }), tri()));
const { manifest } = pack(src, dist);

(async () => {
  const port = 19700 + Math.floor(Math.random() * 200), p = spawn(process.argv[2], ["-addr", "127.0.0.1:" + port, "-static", dist], { stdio: ["ignore", "ignore", "pipe"] });
  await new Promise((res, rej) => { let b = ""; p.stderr.on("data", d => { b += d; if (b.includes("listening")) res(); }); setTimeout(() => rej(new Error("server timeout")), 5000); });
  const base = `http://127.0.0.1:${port}/`;
  try {
    // 1) 读 manifest、取字节校验，第二次直接走内存
    const a = await Assets.load(base + "manifest.json", { cache: false });
    assert(a.has("models/tri.glb") && a.list().length === 9);
    assert(Buffer.from(await a.bytes("models/tri.glb")).equals(triGlb), "取回的字节与原文件一致");
    assert.strictEqual(a.stats.network, 1); await a.bytes("models/tri.glb"); assert.strictEqual(a.stats.network, 1, "第二次命中内存");
    assert.deepStrictEqual(a.info("models/tri.glb").bbox, { min: [0, 0, 0], max: [1, 1, 0] });

    // 2) 服务器该有的表现：哈希 URL 缓存一年，文本发预压缩版，manifest 不缓存
    const h = (u, ae) => fetch(base + u, { headers: ae ? { "Accept-Encoding": ae } : {} });
    const r1 = await h(manifest.files["notes.txt"].url, "br"); assert.strictEqual(r1.headers.get("content-encoding"), "br");
    assert.match(r1.headers.get("cache-control"), /immutable/); assert.strictEqual((await r1.text()), "hello model ".repeat(2000), "br 解压后与原文一致");
    assert.strictEqual((await h("manifest.json")).headers.get("cache-control"), "no-cache");
    assert.strictEqual((await h("models/tri.glb")).status, 404, "未哈希的原名不存在，只有哈希名");

    // 3) 同名请求合并 + 并发上限
    let inflight = 0, maxIn = 0, calls = 0;
    const slowFetch = async (u, o) => { calls++; inflight++; maxIn = Math.max(maxIn, inflight); await sleep(30); try { return await fetch(u, o); } finally { inflight--; } };
    const b = await Assets.load(base + "manifest.json", { cache: false, fetch: slowFetch, concurrency: 2 }); calls = 0;
    await Promise.all(Array.from({ length: 5 }, () => b.bytes("models/big.glb"))); assert.strictEqual(calls, 1, "同名并发请求合并为 1 次下载: " + calls);
    maxIn = 0; await b.preload(Array.from({ length: 6 }, (_, i) => `models/m${i}.glb`)); assert(maxIn <= 2, "并发上限 2，实际 " + maxIn);

    // 4) 预加载进度只增不减，最后等于总大小
    const c = await Assets.load(base + "manifest.json", { cache: false }); const seen = [];
    const total = await c.preload(["models/big.glb", "models/tri.glb"], p => seen.push(p.loaded));
    assert.strictEqual(total, manifest.files["models/big.glb"].size + manifest.files["models/tri.glb"].size);
    for (let i = 1; i < seen.length; i++) assert(seen[i] >= seen[i - 1], "进度单调"); assert.strictEqual(seen[seen.length - 1], total);

    // 5) 网络抽风：前两次失败后重试成功；4xx 不重试
    let fails = 2; const flaky = async (u, o) => { if (!u.endsWith("manifest.json") && fails-- > 0) throw new Error("ECONNRESET"); return fetch(u, o); };
    const d = await Assets.load(base + "manifest.json", { cache: false, fetch: flaky }); await d.bytes("models/tri.glb");
    assert.strictEqual(d.stats.retried, 2, "重试 2 次后成功: " + d.stats.retried);
    const e404 = await Assets.load(base + "manifest.json", { cache: false }); e404.manifest.files["ghost.glb"] = { url: "nope.0123456789.glb", size: 1, sha256: "00" };
    await assert.rejects(e404.bytes("ghost.glb"), /404/); assert.strictEqual(e404.stats.retried, 0, "404 不重试");

    // 6) 磁盘上的文件被人改了（模拟 CDN 被污染），要抛 IntegrityError，坏字节不能漏给调用方
    const hashed = path.join(dist, manifest.files["models/tri.glb"].url), orig = fs.readFileSync(hashed);
    // 得连 .br/.gz 一起处理掉，服务器按 Accept-Encoding 发的是它们，只改原文件客户端根本看不见（真被污染也是整套一起坏）
    for (const ext of [".br", ".gz"]) fs.rmSync(hashed + ext, { force: true });
    const bad = Buffer.from(orig); bad[bad.length - 1] ^= 0xff; fs.writeFileSync(hashed, bad);
    const t1 = await Assets.load(base + "manifest.json", { cache: false });
    await assert.rejects(t1.bytes("models/tri.glb"), err => err instanceof IntegrityError && err.file === "models/tri.glb");
    assert.strictEqual(t1.stats.retried, 1, "先重试一次（绕过中间缓存）再判定篡改"); assert(!t1._mem.has("models/tri.glb"), "坏字节不进缓存");
    fs.writeFileSync(hashed, orig.subarray(0, orig.length - 5)); // 截断：大小不符
    await assert.rejects((await Assets.load(base + "manifest.json", { cache: false })).bytes("models/tri.glb"), IntegrityError);
    const off = await Assets.load(base + "manifest.json", { cache: false, verify: false }); fs.writeFileSync(hashed, bad);
    assert((await off.bytes("models/tri.glb")).byteLength === bad.length, "verify:false 是显式的逃生口");
    fs.writeFileSync(hashed, orig);

    // 7) blob URL 和流送器
    const u = await c.blobUrl("models/tri.glb"); assert(u.startsWith("blob:"));
    assert(Buffer.from(await (await fetch(u)).arrayBuffer()).equals(triGlb), "blobUrl 内容就是校验过的字节"); c.dispose();
    const gov = new Pace.FrameGovernor(60), st = new Pace.Streamer(gov, { bytesPerMs: 1e9 }), order = [];
    const s = await Assets.load(base + "manifest.json", { cache: false }); const bytes0 = s.bytes.bind(s); s.bytes = n => { order.push(n); return bytes0(n); };
    const ps = [s.request("models/m0.glb", { streamer: st, center: [50, 0, 0], radius: 1 }), s.request("models/m1.glb", { streamer: st, center: [2, 0, 0], radius: 1 })];
    st.update(null, [0, 0, 0]); await Promise.all(ps); assert.deepStrictEqual(order, ["models/m1.glb", "models/m0.glb"], "近的先下载: " + order);
    console.log(`资源加载 OK: 校验/去重/并发上限/重试/篡改与截断检测/预压缩与缓存头/流送集成 (network=${a.stats.network}, 校验次数=${a.stats.verified})`);
  } finally { p.kill(); }
  process.exit(0);
})().catch(e => { console.error("FAIL:", e.stack || e.message); process.exit(1); });
