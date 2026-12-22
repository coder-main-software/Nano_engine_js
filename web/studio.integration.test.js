// 真的 load.js、nano-net、nano-pace 加 Go 服务，只把要 WebGL 的 NANO.App 换成假的
const { JSDOM } = require("jsdom"), assert = require("assert"), fs = require("fs");
const url = process.argv[2], sleep = ms => new Promise(r => setTimeout(r, ms));
const dom = new JSDOM("<!doctype html><body></body>", { pretendToBeVisual: true });
const w = dom.window; globalThis.window = w; globalThis.document = w.document;
for (const k of ["File", "Blob", "Option", "HTMLElement"]) globalThis[k] = w[k];
if (!globalThis.URL.createObjectURL) globalThis.URL.createObjectURL = () => "blob:x";

class Vec { constructor(n) { this.data = new Float32Array(n); } set(...a) { a.forEach((v, i) => this.data[i] = v); } }
class Node { constructor(n) { this.id = Node.n++; this.name = n; this.position = new Vec(3); this.rotation = new Vec(4); this.rotation.data[3] = 1; this.scale = new Vec(3); this.scale.data.fill(1); this.children = []; this.parent = null; }
  add(c) { this.children.push(c); c.parent = this; } remove(c) { this.children.splice(this.children.indexOf(c), 1); }
  traverse(f) { f(this); this.children.slice().forEach(c => c.traverse && c.traverse(f)); } }
Node.n = 1;
class FakeApp {
  constructor(canvas) { this.canvas = canvas; this.scene = new Node("scene"); this.camera = Object.assign(new Node("cam"), { setPosition() {}, lookAtXYZ() {},
      worldMatrix: { data: new Float32Array(16) }, viewProjectionMatrix: { data: new Float32Array(16) } });
    this.renderer = { shadows: true, post: { scale: 1 } }; this.updaters = []; this.maxDPR = 2; this.fps = 60; this.adaptive = { enabled: true }; this.running = false; }
  onUpdate(f) { this.updaters.push(f); return this; } render() { this._rendered = (this._rendered || 0) + 1; }
  start() { this.running = true; } stop() { this.running = false; }
  frame() { for (const f of this.updaters) f(0.016, 0); this.render(); }
}
const N = { App: FakeApp, loadGLTF: async () => new Node("model"), DirectionalLight: class extends Node { constructor() { super("sun"); this.shadow = {}; } setRotationEuler() {} }, AmbientLight: class extends Node {} };
globalThis.NANO = N;
const Net = require("./nano-net.js"), Pace = require("./nano-pace.js"), SyncMod = require("./nano-sync.js");
const install = require("./load.js"); const Studio = install(N);

(async () => {
  const mount = () => { const d = document.createElement("div"); document.body.appendChild(d); return d; };
  const mkCode = "const o = new (class extends Object{})(); globalThis.__probe = { hasNet: typeof net.emit === 'function', hasPace: !!pace && typeof pace.stats === 'function', n: typeof N };";
  const A = new Studio({ container: mount(), net: { url, pingEvery: 50 }, code: mkCode, autoRun: true });
  const B = new Studio({ container: mount(), net: { url, pingEvery: 50 }, autoRun: false });
  await sleep(400);
  assert.deepStrictEqual(globalThis.__probe, { hasNet: true, hasPace: true, n: "object" }, "用户代码拿到 net/pace");
  assert(A.peerId && B.peerId && A.peerId !== B.peerId, "hello 分配 id: " + A.peerId + "/" + B.peerId);
  assert.strictEqual(A.app.adaptive.enabled, false, "pace 接管后引擎自带 AdaptiveQuality 让位");

  // 两边各放一个同序号的物体，A 在检查器里挪位置，B 跟着变
  for (const S of [A, B]) { const n = new Node("box"); S.scene.add(n); S._refreshObjects(n); S.objectSelect.value = "0"; S._syncInspector(); }
  A._applyInspector("position", 0, 3.5); A._applyInspector("position", 2, -1.25); A._applyInspector("scale", 1, 2);
  await sleep(500);
  const nb = B._objects[0], pd = Array.from(nb.position.data), sd = Array.from(nb.scale.data);
  assert(Math.abs(pd[0] - 3.5) < 1e-6 && Math.abs(pd[2] + 1.25) < 1e-6 && Math.abs(sd[1] - 2) < 1e-6, "B 收到 A 的变换: " + pd + " " + sd);
  // 事件通道（可靠有序）
  const got = []; const off = B._netApi().on(b => got.push(new TextDecoder().decode(b)));
  const api = A._netApi(); for (let i = 0; i < 5; i++) api.emit("hi" + i);
  await sleep(400); assert.deepStrictEqual(got, ["hi0", "hi1", "hi2", "hi3", "hi4"], "事件有序送达"); off();

  // 调速：假装帧间隔一直是 33ms，质量要掉下来，引擎和发送配额跟着降
  let t = 1000; const realNow = performance.now.bind(performance); performance.now = () => t;
  for (let i = 0; i < 120; i++) { t += 33.3; A.app.frame(); }
  performance.now = realNow;
  const q = A.pace.gov.quality;
  assert(q < 0.7, "质量应随持续掉帧下降: " + q.toFixed(3));
  assert(A.app.maxDPR < 2 * 0.75, "maxDPR 随质量降低: " + A.app.maxDPR.toFixed(2));
  assert(Math.abs(A.net.sendScale - Math.max(0.25, Math.min(1, q))) < 0.1, "网络发送配额联动: " + A.net.sendScale.toFixed(2));
  assert(A.renderer === undefined && A.app.renderer.post.scale < 1, "post.scale 下调");
  A._renderHUD(); const hud = A.root.querySelector("[data-hud]").textContent; assert(/RTT/.test(hud) && /Q /.test(hud), "HUD: " + hud);

  A.dispose(); B.dispose();
  assert.strictEqual(A.app.maxDPR, 2, "detach 后恢复 maxDPR");
  // 布局：场景 1 改位置后导出，套到场景 2 的同名物体上。坏数据拒掉，对不上的要报出来
  const L1 = new Studio({ container: mount(), autoRun: false }), L2 = new Studio({ container: mount(), autoRun: false });
  for (const S of [L1, L2]) { for (const nm of ["box", "box", "lamp", ""]) { const n = new Node(nm); S.scene.add(n); } S._refreshObjects(); }
  L1._objects[1].position.set(7, 8, 9); L1._objects[2].scale.set(2, 2, 2); L1._objects[3].position.set(-1, -2, -3);
  const lay = JSON.parse(JSON.stringify(L1.exportLayout()));
  assert.deepStrictEqual(lay.objects.map(o => o.key), ["box#0", "box#1", "lamp#0", "@3"], "同名对象按出现顺序区分");
  const res = L2.importLayout(lay);
  assert.strictEqual(res.applied, 4); assert.deepStrictEqual(Array.from(L2._objects[1].position.data), [7, 8, 9]); assert.deepStrictEqual(Array.from(L2._objects[2].scale.data), [2, 2, 2]);
  assert.deepStrictEqual(Array.from(L2._objects[0].position.data), [0, 0, 0], "没改过的不受影响");
  lay.objects[0].position = [NaN, 0, 0]; lay.objects[1].scale = [1, 1]; lay.objects.push({ key: "ghost#0", position: [0, 0, 0], rotation: [0, 0, 0, 1], scale: [1, 1, 1] });
  const L3 = new Studio({ container: mount(), autoRun: false }); for (const nm of ["box", "box", "lamp", ""]) L3.scene.add(new Node(nm)); L3._refreshObjects();
  const bad = L3.importLayout(lay);
  assert.deepStrictEqual(bad.invalid, ["box#0", "box#1"], "NaN / 长度错误被拒绝"); assert.deepStrictEqual(bad.missing, ["ghost#0"]);
  assert(L3._objects[0].position.data.every(Number.isFinite), "坏数据没有进入场景");
  assert.throws(() => L3.importLayout({ version: 2, objects: [] }), /version=1/);
  L1.dispose(); L2.dispose(); L3.dispose();

  // 实体同步：开 sync 选项，发 hello 进房，收到自己，factory 建节点，按输入预测移动
  const made = [];
  const D = new Studio({ container: mount(), net: { url, pingEvery: 50 }, sync: { input: () => [1, 0, 0], factory: (id, isSelf) => { const n = new Node("p" + id); D.scene.add(n); made.push({ id, isSelf, n }); return n; } }, autoRun: false });
  await sleep(500);
  for (let i = 0; i < 40; i++) { D.app.frame(); await sleep(16); }
  // 前面销毁掉的 Studio 实体还在房间里（掉线保留），会被当别人看到，所以只断言自己建了一次
  const mine = made.filter(m => m.isSelf);
  assert(mine.length === 1, "自己的节点只创建一次: " + mine.length);
  assert(mine[0].n.position.data[0] > 0.5, "按输入预测移动 x=" + mine[0].n.position.data[0].toFixed(2));
  assert(D.sync === D.app.sync && typeof D.sync.sample === "function", "Studio 暴露 sync");
  D.dispose();
  console.log("Studio 集成测试: OK   HUD=[" + hud + "]  质量=" + q.toFixed(3));
  process.exit(0);
})().catch(e => { console.error("FAIL:", e.stack || e.message); process.exit(1); });
