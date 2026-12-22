/*! nano-pace：把 C++ FramePace 的调度那部分搬到 JS，挂到 NanoEngine 的渲染循环上
 * 搬过来的有 FrameGovernor（按 p95 算一个 0.35 到 1 的质量值）、Streamer（距离+可见性打分、字节预算、防饿死）、
 * DeferredQueue（过 N 帧再回收）、Frustum（Gribb-Hartmann，列主序和 C++ 一样）
 * 常量跟 C++ 版一一对应。JobPool / BatchBuilder / PSO 浏览器里引擎自己就干了（autoBatch、并行编译、Worker），不重写
 */
(function (root, factory) {
  const api = factory();
  if (typeof module === "object" && module.exports) module.exports = api;
  root.NanoPace = api;
  if (root.NANO) root.NANO.Pace = api;
})(typeof globalThis !== "undefined" ? globalThis : this, function () {
  "use strict";
  const now = () => (typeof performance !== "undefined" ? performance.now() : Date.now());
  const clamp = (v, lo, hi) => (v < lo ? lo : v > hi ? hi : v);
  const PHASES = ["sim", "cull", "stream", "render", "submit"];
  const FRAC = { sim: 0.25, cull: 0.05, stream: 0.15, render: 0.45, submit: 0.10 };

  class FrameGovernor {
    constructor(targetFps = 60, history = 240) {
      this.targetMs = 1000 / Math.max(1, targetFps); this.rec = new Float32Array(history);
      this.cursor = 0; this.filled = 0; this.quality = 1; this.hitches = 0;
    }
    // frameMs 是相邻两帧的间隔（含 GPU 和 vsync 等待），比只算 CPU 更接近玩家实际感受
    frame(frameMs) {
      const med = this.medianMs();
      if (this.filled > 8 && frameMs > Math.max(med * 2, this.targetMs * 1.6)) this.hitches++;
      this.rec[this.cursor] = frameMs; this.cursor = (this.cursor + 1) % this.rec.length;
      if (this.filled < this.rec.length) this.filled++;
      if (this.filled >= 16) {
        const want = clamp(this.targetMs / Math.max(this.p95Ms(), 0.001), 0.35, 1);
        this.quality += (want - this.quality) * (want < this.quality ? 0.15 : 0.04);
      }
    }
    budgetMs(phase) { return this.targetMs * FRAC[phase] * this.quality; }
    _pct(q) {
      if (!this.filled) return this.targetMs;
      const v = Array.from(this.rec.subarray(0, this.filled)).sort((a, b) => a - b);
      return v[Math.min(v.length - 1, Math.floor(v.length * q))];
    }
    medianMs() { return this._pct(0.5); }
    p95Ms() { return this._pct(0.95); }
  }

  class DeferredQueue {
    constructor(frames = 3) { this.delay = frames; this.frame = 0; this.q = []; }
    push(fn) { this.q.push({ at: this.frame + this.delay, fn }); }
    tick() {
      this.frame++;
      const keep = [];
      for (const e of this.q) { if (e.at <= this.frame) { try { e.fn(); } catch (err) { console.error(err); } } else keep.push(e); }
      this.q = keep;
    }
    get pending() { return this.q.length; }
  }

  // 列主序 m[col*4+row]，和 C++ 的 Mat4、引擎的 Matrix.data 一样
  function frustumFromVP(m) {
    const at = (r, c) => m[c * 4 + r], P = [];
    const row = i => [at(i, 0), at(i, 1), at(i, 2), at(i, 3)];
    const r0 = row(0), r1 = row(1), r2 = row(2), r3 = row(3);
    const mk = (a, s, b) => { const p = [a[0] + s * b[0], a[1] + s * b[1], a[2] + s * b[2], a[3] + s * b[3]], l = Math.hypot(p[0], p[1], p[2]); return l > 1e-8 ? p.map(x => x / l) : p; };
    for (const r of [r0, r1, r2]) { P.push(mk(r3, 1, r)); P.push(mk(r3, -1, r)); }
    return P;
  }
  function sphereVisible(planes, c, r) {
    for (const p of planes) if (p[0] * c[0] + p[1] * c[1] + p[2] * c[2] + p[3] < -r) return false;
    return true;
  }

  class Streamer {
    /** load: (item)=>Promise。浏览器里解码上传本来就是异步的，相当于 C++ 版丢给 worker 的 decode */
    constructor(gov, o = {}) {
      this.gov = gov; this.bytesPerMs = o.bytesPerMs || 512 * 1024; this.starve = o.starveFrames || 90;
      this.items = new Map(); this.inflight = 0; this.maxInflight = o.maxInflight || 4;
    }
    request(id, center, radius, bytes, load) {
      const ex = this.items.get(id); if (ex) return ex.promise;
      const it = { id, center, radius, bytes: bytes || 1, load, stage: 0, waited: 0, score: 0 };
      it.promise = new Promise((res, rej) => { it.res = res; it.rej = rej; });
      this.items.set(id, it); return it.promise;
    }
    cancel(id) { const it = this.items.get(id); if (it && it.stage === 0) { it.stage = 4; it.rej(new Error("cancelled")); this.items.delete(id); } }
    get queued() { let n = 0; for (const i of this.items.values()) if (i.stage === 0) n++; return n; }
    get starved() { let n = 0; for (const i of this.items.values()) if (i.stage === 0 && i.waited >= this.starve) n++; return n; }
    update(planes, cam) {
      const pending = [];
      for (const it of this.items.values()) {
        if (it.stage !== 0) continue;
        const dx = it.center[0] - cam[0], dy = it.center[1] - cam[1], dz = it.center[2] - cam[2];
        const dist = Math.max(Math.hypot(dx, dy, dz), 1), vis = planes ? sphereVisible(planes, it.center, it.radius) : true;
        it.score = it.radius / dist * (vis ? 4 : 1);
        if (it.waited >= this.starve) it.score += 1e6; else ++it.waited;
        pending.push(it);
      }
      pending.sort((a, b) => b.score - a.score);
      const budget = this.bytesPerMs * this.gov.budgetMs("stream"); let used = 0;
      for (const it of pending) {
        if (used >= budget || this.inflight >= this.maxInflight) break;
        it.stage = 1; it.waited = 0; used += it.bytes; this.inflight++;
        Promise.resolve().then(() => it.load(it)).then(v => { it.stage = 3; it.res(v); }, e => { it.stage = 4; it.rej(e); })
          .finally(() => { this.inflight--; this.items.delete(it.id); });
      }
    }
  }

  /** 把调速、流送、延迟回收挂到 App 上，返回的就是 app.pace */
  function attach(app, o = {}) {
    if (app.pace) return app.pace;
    const gov = new FrameGovernor(o.targetFps || 60), deferred = new DeferredQueue(o.deferFrames || 3), streamer = new Streamer(gov, o.stream);
    const pace = { gov, deferred, streamer, net: null, enabled: true, onQuality: o.onQuality || null };
    const baseDPR = app.maxDPR || 2, hadAdaptive = app.adaptive && app.adaptive.enabled;
    if (app.adaptive) app.adaptive.enabled = false; // 两套调速一起跑会打架，引擎原来那套先关掉
    let last = 0, lastAppliedQ = -1;

    const applyQuality = q => {
      app.maxDPR = Math.max(0.5, baseDPR * q);
      const r = app.renderer;
      if (r) { if (r.post && typeof r.post.scale === "number") r.post.scale = clamp(q, 0.5, 1); if (o.shadowCutoff !== 0) r.shadows = q > (o.shadowCutoff || 0.55); }
      if (pace.net) pace.net.setSendScale(q);
      pace.onQuality && pace.onQuality(q);
    };
    const origRender = app.render.bind(app);
    app.render = function () {
      const t0 = now(); origRender(); const t1 = now();
      if (last) {
        gov.frame(t0 - last);
        if (Math.abs(gov.quality - lastAppliedQ) > 0.02) { lastAppliedQ = gov.quality; applyQuality(gov.quality); }
      }
      last = t0; pace.renderMs = t1 - t0;
      deferred.tick();
    };
    // 流送得在渲染前、相机矩阵刚更新完时跑
    app.updaters.unshift(() => {
      const c = app.camera; let planes = null, pos = [0, 0, 0];
      try {
        c.updateMatrices && c.updateMatrices();
        const w = c.worldMatrix.data; pos = [w[12], w[13], w[14]];
        planes = frustumFromVP(c.viewProjectionMatrix.data);
      } catch (e) {}
      streamer.update(planes, pos);
    });
    pace.stats = () => ({ fps: app.fps, p95Ms: gov.p95Ms(), medianMs: gov.medianMs(), quality: gov.quality, hitches: gov.hitches,
      streamQueued: streamer.queued, streamStarved: streamer.starved, streamInflight: streamer.inflight, deferred: deferred.pending });
    pace.detach = () => { app.render = origRender; if (app.adaptive && hadAdaptive) app.adaptive.enabled = true; app.maxDPR = baseDPR; delete app.pace; };
    app.pace = pace; return pace;
  }

  return { FrameGovernor, DeferredQueue, Streamer, frustumFromVP, sphereVisible, attach };
});
