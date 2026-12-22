#!/usr/bin/env node
/*! nano-publish：发布脚本（Node 18+，没有依赖）
 *
 *   node nano-publish.js --html index.html --out dist [--assets ./assets] [--max-mb 20] [--max-tex 4096] [--strict]
 *
 *   - 页面里本地的脚本和样式表改成哈希文件名，加 SRI (sha384) 和 crossorigin，预压缩 br/gz
 *   - --assets 目录交给 nano-pack，打到 <out>/assets/
 *   - http/https 的外链脚本不动，只提醒一句没有 SRI
 *   - 会写 publish.json（文件清单、体积、警告），改好的页面是 <out>/index.html
 *   - 产物丢给 wslat.StaticHandler 或者随便哪个 CDN 都行
 */
"use strict";
const fs = require("fs"), path = require("path"), crypto = require("crypto"), zlib = require("zlib");
const { pack } = require("./nano-pack.js");

function build({ html, out, assets, maxMB, maxTex }) {
  const report = { generated: new Date().toISOString(), files: [], warnings: [], errors: [], assets: null };
  fs.mkdirSync(out, { recursive: true });
  const srcDir = path.dirname(path.resolve(html));
  let page = fs.readFileSync(html, "utf8");
  const seen = new Map();

  const emit = (rel, ext) => {
    if (seen.has(rel)) return seen.get(rel);
    const abs = path.resolve(srcDir, rel);
    if (!abs.startsWith(srcDir + path.sep) || !fs.existsSync(abs)) { report.errors.push(`引用的文件不存在或在页面目录之外: ${rel}`); return null; }
    const data = fs.readFileSync(abs), h = crypto.createHash("sha256").update(data).digest("hex").slice(0, 10);
    const dir = path.dirname(rel), base = path.basename(rel, ext), name = path.join(dir === "." ? "" : dir, `${base}.${h}${ext}`).split(path.sep).join("/");
    const dest = path.join(out, name); fs.mkdirSync(path.dirname(dest), { recursive: true }); fs.writeFileSync(dest, data);
    const rec = { src: rel, url: name, size: data.length, integrity: "sha384-" + crypto.createHash("sha384").update(data).digest("base64") };
    const br = zlib.brotliCompressSync(data, { params: { [zlib.constants.BROTLI_PARAM_QUALITY]: 9 } }), gz = zlib.gzipSync(data, { level: 9 });
    if (br.length < data.length * 0.95) { fs.writeFileSync(dest + ".br", br); rec.br = br.length; }
    if (gz.length < data.length * 0.95) fs.writeFileSync(dest + ".gz", gz);
    report.files.push(rec); seen.set(rel, rec); return rec;
  };

  page = page.replace(/<script\b([^>]*?)\bsrc=(["'])([^"']+)\2([^>]*)>/gi, (m, pre, q, src, post) => {
    if (/^(https?:)?\/\//i.test(src)) { if (!/\bintegrity=/i.test(m)) report.warnings.push(`外部脚本没有 SRI: ${src}`); return m; }
    const r = emit(src.split("?")[0], path.extname(src.split("?")[0])); if (!r) return m;
    return `<script${pre}src=${q}${r.url}${q} integrity="${r.integrity}" crossorigin="anonymous"${post.replace(/\s*\b(integrity|crossorigin)=(["'])[^"']*\2/gi, "")}>`;
  });
  page = page.replace(/<link\b([^>]*?)\bhref=(["'])([^"']+)\2([^>]*)>/gi, (m, pre, q, href, post) => {
    if (!/rel=["']?stylesheet/i.test(m) || /^(https?:)?\/\//i.test(href)) return m;
    const r = emit(href.split("?")[0], path.extname(href.split("?")[0])); if (!r) return m;
    return `<link${pre}href=${q}${r.url}${q} integrity="${r.integrity}" crossorigin="anonymous"${post}>`;
  });
  fs.writeFileSync(path.join(out, "index.html"), page);

  if (assets) {
    const { manifest, issues } = pack(assets, path.join(out, "assets"), { maxMB, maxTex });
    report.assets = manifest.totals; report.warnings.push(...issues.warnings.map(w => "资源: " + w)); report.errors.push(...issues.errors.map(e => "资源: " + e));
  }
  report.totals = { scriptBytes: report.files.reduce((s, f) => s + f.size, 0), scriptBrBytes: report.files.reduce((s, f) => s + (f.br || f.size), 0) };
  fs.writeFileSync(path.join(out, "publish.json"), JSON.stringify(report, null, 2));
  return report;
}

module.exports = { build };

if (require.main === module) {
  const a = process.argv.slice(2), get = (n, d) => { const i = a.indexOf(n); return i >= 0 ? a[i + 1] : d; };
  const html = get("--html"), out = get("--out"), assets = get("--assets"), strict = a.includes("--strict");
  if (!html || !out) { console.error("用法: nano-publish --html index.html --out dist [--assets dir] [--max-mb 20] [--max-tex 4096] [--strict]"); process.exit(2); }
  const r = build({ html, out, assets, maxMB: +get("--max-mb", 20), maxTex: +get("--max-tex", 4096) });
  console.log(`发布构建完成 → ${out}：${r.files.length} 个脚本/样式（${(r.totals.scriptBytes / 1024).toFixed(0)}KB，br 后约 ${(r.totals.scriptBrBytes / 1024).toFixed(0)}KB）` + (r.assets ? `，${r.assets.files} 个资源` : ""));
  r.warnings.forEach(w => console.warn("警告:", w)); r.errors.forEach(e => console.error("错误:", e));
  process.exit(r.errors.length || (strict && r.warnings.length) ? 1 : 0);
}
