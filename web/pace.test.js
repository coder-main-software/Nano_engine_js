const assert = require("assert"), P = require("./nano-pace.js");
// 1) 质量值：稳 60fps 时是 1，一直 33ms 会压到 0.5 左右，恢复后慢慢升回来
const g = new P.FrameGovernor(60);
for (let i = 0; i < 60; i++) g.frame(16.6);
assert(g.quality > 0.99, "稳定帧率质量应为 1，实际 " + g.quality);
for (let i = 0; i < 200; i++) g.frame(33.3);
assert(g.quality < 0.6 && g.quality >= 0.35, "30fps 下质量应降到 ~0.5，实际 " + g.quality.toFixed(3));
const low = g.quality; for (let i = 0; i < 400; i++) g.frame(16.6);
assert(g.quality > low + 0.1, "恢复后质量应回升");
// 2) 数卡顿
const g2 = new P.FrameGovernor(60); for (let i = 0; i < 30; i++) g2.frame(16.6); g2.frame(80); assert(g2.hitches === 1);
// 3) DeferredQueue：过 3 帧才执行
const dq = new P.DeferredQueue(3); let ran = 0; dq.push(() => ran++); dq.tick(); dq.tick(); assert(ran === 0); dq.tick(); assert(ran === 1);
// 4) Streamer：近的大的先来，字节预算管每帧派多少，饿久了能插队
(async () => {
  const gv = new P.FrameGovernor(60), order = [];
  const s = new P.Streamer(gv, { bytesPerMs: 100, starveFrames: 5, maxInflight: 99 }); // 预算大概 100×2.5 = 250B/帧，第一个就吃满了
  const ld = it => { order.push(it.id); return Promise.resolve(it.id); };
  s.request("far", [100, 0, 0], 1, 500, ld); s.request("near", [3, 0, 0], 2, 500, ld); s.request("mid", [20, 0, 0], 1, 500, ld);
  s.update(null, [0, 0, 0]); await new Promise(r => setTimeout(r, 5));
  assert.deepStrictEqual(order, ["near"], "第 1 帧只派发评分最高的 near: " + order);
  s.update(null, [0, 0, 0]); await new Promise(r => setTimeout(r, 5));
  assert.deepStrictEqual(order, ["near", "mid"], "第 2 帧 mid: " + order);
  for (let i = 0; i < 3; i++) { s.update(null, [0, 0, 0]); await new Promise(r => setTimeout(r, 2)); }
  assert.deepStrictEqual(order, ["near", "mid", "far"], "最终全部加载: " + order);
  assert.strictEqual(s.inflight, 0);
  // 远处的老请求等太久，要能插到新来的近处请求前面
  const o2 = [], s2 = new P.Streamer(gv, { bytesPerMs: 100, starveFrames: 3 }), ld2 = it => { o2.push(it.id); return Promise.resolve(); };
  s2.request("old-far", [500, 0, 0], 1, 500, ld2);
  s2.inflight = 99; for (let i = 0; i < 3; i++) s2.update(null, [0, 0, 0]); s2.inflight = 0; // 先把名额占满 3 帧，让它攒等待
  s2.request("new-near", [2, 0, 0], 5, 500, ld2);
  s2.update(null, [0, 0, 0]); await new Promise(r => setTimeout(r, 5));
  assert.strictEqual(o2[0], "old-far", "饿死者插队: " + o2);
  // 视锥：透视投影下前面看得见，背后看不见
  const f = 1, n = 0.1, fa = 100, vp = new Float32Array(16);
  vp[0] = f; vp[5] = f; vp[10] = (fa + n) / (n - fa); vp[11] = -1; vp[14] = 2 * fa * n / (n - fa);
  const planes = P.frustumFromVP(vp);
  assert(P.sphereVisible(planes, [0, 0, -10], 1), "前方可见"); assert(!P.sphereVisible(planes, [0, 0, 10], 1), "后方不可见");
  console.log("pace 逻辑测试: OK  (质量下压=" + low.toFixed(3) + ")");
})().catch(e => { console.error("FAIL", e.message); process.exit(1); });
