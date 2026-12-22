// 发布后用 Go 静态服务跑一下：页面里的 SRI 要和实际发出来的字节对得上，缓存头也要对。用法：node publish.test.js <nano-server>
const assert = require("assert"), fs = require("fs"), os = require("os"), path = require("path"), crypto = require("crypto"), zlib = require("zlib"), { spawn, spawnSync } = require("child_process");
const { build } = require("./nano-publish.js"), { tri, gltfJSON, glb } = require("./testlib.js");
const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "pub-")), w = (rel, d) => { const p = path.join(tmp, rel); fs.mkdirSync(path.dirname(p), { recursive: true }); fs.writeFileSync(p, d); };
const js1 = "console.log('engine');\n".repeat(400), js2 = "window.game=1;\n".repeat(300);
w("site/index.html", `<!doctype html><title>t</title>
<link rel="stylesheet" href="style.css">
<script src="lib/engine.js"></script>
<script defer src="game.js?v=3" integrity="sha384-STALE" crossorigin="use-credentials"></script>
<script src="https://cdn.example.com/x.js"></script>
<script src="missing.js"></script>`);
w("site/lib/engine.js", js1); w("site/game.js", js2); w("site/style.css", "body{margin:0}\n".repeat(100));
w("site/assets/models/tri.glb", glb(gltfJSON({ buffers: [{ byteLength: 44 }] }), tri()));
const out = path.join(tmp, "dist"), r = build({ html: path.join(tmp, "site/index.html"), out, assets: path.join(tmp, "site/assets") });
assert(r.errors.some(e => e.includes("missing.js")), "缺失的脚本是错误: " + r.errors);
assert(r.warnings.some(x => x.includes("cdn.example.com")), "外部脚本无 SRI 要警告");
const page = fs.readFileSync(path.join(out, "index.html"), "utf8");
for (const f of r.files) {
  assert(page.includes(f.url) && page.includes(f.integrity), "页面引用了哈希 URL 与 SRI: " + f.url);
  const bytes = fs.readFileSync(path.join(out, f.url));
  assert.strictEqual("sha384-" + crypto.createHash("sha384").update(bytes).digest("base64"), f.integrity, "SRI 与文件字节一致");
}
assert(!page.includes("STALE") && !page.includes("use-credentials"), "旧的 integrity/crossorigin 被替换而不是叠加");
assert(page.includes("https://cdn.example.com/x.js") && page.includes('src="missing.js"'), "外部/缺失引用保持原样");
assert(fs.existsSync(path.join(out, "assets/manifest.json")) && fs.existsSync(path.join(out, "publish.json")));
const r2 = build({ html: path.join(tmp, "site/index.html"), out: path.join(tmp, "dist2"), assets: path.join(tmp, "site/assets") });
assert.deepStrictEqual(r2.files.map(f => f.url), r.files.map(f => f.url), "构建是确定性的");
const cli = spawnSync(process.execPath, [path.join(__dirname, "nano-publish.js"), "--html", path.join(tmp, "site/index.html"), "--out", path.join(tmp, "d3")], { encoding: "utf8" });
assert.strictEqual(cli.status, 1, "有错误退出码 1");

(async () => { // 拿服务器真发出来的字节按页面里的 SRI 再算一遍，跟浏览器干的事一样
  fs.rmSync(path.join(tmp, "site/index.html")); w("site/index.html", `<script src="lib/engine.js"></script><script src="game.js"></script>`);
  const ok = build({ html: path.join(tmp, "site/index.html"), out: path.join(tmp, "ok"), assets: path.join(tmp, "site/assets") }); assert.deepStrictEqual(ok.errors, []);
  const port = 19900 + Math.floor(Math.random() * 90), p = spawn(process.argv[2], ["-addr", "127.0.0.1:" + port, "-static", path.join(tmp, "ok")], { stdio: ["ignore", "ignore", "pipe"] });
  await new Promise((res, rej) => { let b = ""; p.stderr.on("data", d => { b += d; if (b.includes("listening")) res(); }); setTimeout(() => rej(new Error("timeout")), 5000); });
  try {
    const html = await (await fetch(`http://127.0.0.1:${port}/`)).text(), m = [...html.matchAll(/src="([^"]+)" integrity="([^"]+)"/g)];
    assert.strictEqual(m.length, 2);
    for (const [, url, sri] of m) {
      const res = await fetch(`http://127.0.0.1:${port}/${url}`, { headers: { "Accept-Encoding": "br" } });
      assert.strictEqual(res.headers.get("content-encoding"), "br"); assert.match(res.headers.get("cache-control"), /immutable/);
      const got = Buffer.from(await res.arrayBuffer()); // Node 这里已经帮忙解了 br
      assert.strictEqual("sha384-" + crypto.createHash("sha384").update(got).digest("base64"), sri, "服务器发的字节与页面 SRI 一致: " + url);
    }
    assert.strictEqual((await fetch(`http://127.0.0.1:${port}/`)).headers.get("cache-control"), "no-cache", "index.html 不缓存才能拿到新哈希");
    console.log(`发布构建 OK: ${ok.files.length} 个脚本带 SRI（确定性构建），服务器发出的字节与 SRI 一致，缺失/外部引用被正确报告`);
  } finally { p.kill(); }
  process.exit(0);
})().catch(e => { console.error("FAIL:", e.stack || e.message); process.exit(1); });
