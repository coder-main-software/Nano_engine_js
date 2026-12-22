#!/usr/bin/env node
/*! 展厅的发布脚本：没模型就先生成几个，更新 solids，打包检查，最后发布（哈希文件名 + SRI + 预压缩）
 *
 *   node exhibit/build.js --out dist [--models dir] [--engine path/to/nanoengine_min.js] [--strict]
 *
 * --models 指向放自己 .glb 的目录，文件名要和 hall.json 里 exhibits[].model 对得上，
 * 比如 models/cube.glb 就放在 <dir>/cube.glb。不传就用 tools/make-models.js 捏的演示模型。
 *
 * 出来的东西：<out>/index.html、<out>/assets/（manifest.json 和带哈希的文件）、<out>/hall.json（服务器 -world 用）
 * 部署：go run ./server/cmd/server -static <out> -world <out>/hall.json [-token-key ...] [-data ...]
 */
"use strict";
const fs = require("fs"), path = require("path");
const { deriveSolids, validate } = require("./tools/gen-solids.js"), models = require("./tools/make-models.js"), { build } = require("../web/nano-publish.js");

function run({ out, modelsDir, engine, strict }) {
  const here = __dirname, web = path.join(here, "../web"), tmp = fs.mkdtempSync(path.join(require("os").tmpdir(), "exhibit-"));
  const hall = JSON.parse(fs.readFileSync(path.join(here, "hall.json"), "utf8")), errs = validate(hall);
  if (errs.length) throw new Error("hall.json 无效:\n  " + errs.join("\n  "));
  hall.solids = deriveSolids(hall);

  const stage = path.join(tmp, "stage"), assets = path.join(stage, "assets"); fs.mkdirSync(path.join(assets, "models"), { recursive: true });
  if (modelsDir) {
    for (const e of hall.exhibits) {
      const f = path.join(modelsDir, path.basename(e.model));
      if (!fs.existsSync(f)) throw new Error(`缺少展品 ${e.id} 的模型文件: ${f}`);
      fs.copyFileSync(f, path.join(assets, e.model));
    }
  } else models.build(path.join(assets, "models"));
  fs.writeFileSync(path.join(assets, "hall.json"), JSON.stringify(hall, null, 2));
  for (const f of ["nano-net.js", "nano-pace.js", "nano-collide.js", "nano-sync.js", "nano-assets.js"]) fs.copyFileSync(path.join(web, f), path.join(stage, f));
  for (const f of ["exhibit-core.js", "exhibit.js", "exhibit-boot.js"]) fs.copyFileSync(path.join(here, "web", f), path.join(stage, f));
  const eng = engine || path.join(web, "nanoengine_min.js");
  if (!fs.existsSync(eng)) throw new Error("找不到引擎文件 " + eng + "（用 --engine 指定）");
  fs.copyFileSync(eng, path.join(stage, "nanoengine_min.js"));
  fs.copyFileSync(path.join(here, "web/exhibit.html"), path.join(stage, "exhibit.html"));

  fs.mkdirSync(out, { recursive: true });
  const report = build({ html: path.join(stage, "exhibit.html"), out, assets });
  fs.writeFileSync(path.join(out, "hall.json"), JSON.stringify(hall, null, 2));
  fs.rmSync(tmp, { recursive: true, force: true });
  return { report, hall, ok: !report.errors.length && !(strict && report.warnings.length) };
}
module.exports = { run };

if (require.main === module) {
  const a = process.argv.slice(2), get = n => { const i = a.indexOf(n); return i >= 0 ? a[i + 1] : undefined; };
  if (!get("--out")) { console.error("用法: node exhibit/build.js --out dist [--models dir] [--engine path] [--strict]"); process.exit(2); }
  try {
    const { report, hall, ok } = run({ out: get("--out"), modelsDir: get("--models"), engine: get("--engine"), strict: a.includes("--strict") });
    console.log(`展厅「${hall.name}」构建完成 → ${get("--out")}：${hall.exhibits.length} 件展品，${hall.solids.length} 个碰撞体，${report.files.length} 个脚本，${report.assets.files} 个资源`);
    report.warnings.forEach(w => console.warn("警告:", w)); report.errors.forEach(e => console.error("错误:", e));
    process.exit(ok ? 0 : 1);
  } catch (e) { console.error("构建失败:", e.message); process.exit(1); }
}
