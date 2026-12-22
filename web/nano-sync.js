/*! nano-sync：实体同步的客户端，和 Go 的 room.go 配套
 *
 * 自己这边做预测。按和服务器一样的 tickRate 采输入，本地先走一步，同时发出去；
 * 收到快照就以服务器状态为底，把还没确认的输入重放一遍。看起来的误差用指数衰减抹平，
 * 差得超过 teleportDist（被服务器拒了或拉回了）就直接吸过去。
 * 别人那边做快照插值。渲染时间 = 估计的服务器时间 − interpDelay，在两个快照中间插。
 * 没新快照就停在原地，不外推，免得滑出去又弹回来 (・ω・)
 *
 * 线格式看 room.go 的注释。step() 和 Go 的 stepEntity 必须一条条对得上。
 * 只依赖 nano-net 的 Client（send / Lane），Node 里可以直接测。
 */
(function (root, factory) {
  const api = factory();
  if (typeof module === "object" && module.exports) module.exports = api;
  root.NanoSync = api;
  if (root.NANO) root.NANO.Sync = api;
})(typeof globalThis !== "undefined" ? globalThis : this, function () {
  "use strict";
  const KIND_HELLO = 3, KIND_INPUT = 4, KIND_SNAP = 5, KIND_ERROR = 6, KIND_LEAVE = 7;
  const LANE_CONTROL = 0, LANE_INPUT = 1;
  const f32 = Math.fround;
  const clamp = (v, lo, hi) => (v < lo ? lo : v > hi ? hi : v);
  const defaultNow = () => (typeof performance !== "undefined" ? performance.now() : Date.now());

  // 照着 Go 的 stepEntity：方向长度最多 1，积分，夹边界，动了就转向
  function step(s, ax, ay, az, speed, dt, bounds, world, radius) {
    const l = f32(Math.sqrt(f32(f32(ax * ax) + f32(ay * ay) + f32(az * az))));
    if (l > 1) { ax = f32(ax / l); ay = f32(ay / l); az = f32(az / l); }
    s.x = clamp(f32(s.x + f32(f32(ax * speed) * dt)), -bounds, bounds);
    s.y = clamp(f32(s.y + f32(f32(ay * speed) * dt)), -bounds, bounds);
    s.z = clamp(f32(s.z + f32(f32(az * speed) * dt)), -bounds, bounds);
    if (f32(ax * ax) + f32(az * az) > 1e-8) s.yaw = f32(Math.atan2(ax, az));
    if (world) { // 和 Go 的 room.collide 一样，推出墙外再夹回边界
      world.resolve(s, radius);
      s.x = clamp(s.x, -bounds, bounds); s.y = clamp(s.y, -bounds, bounds); s.z = clamp(s.z, -bounds, bounds);
    }
  }
  const lerpAngle = (a, b, t) => { let d = b - a; while (d > Math.PI) d -= 2 * Math.PI; while (d < -Math.PI) d += 2 * Math.PI; return a + d * t; };

  class Sync {
    /**
     * @param net   nano-net 的 Client（要有 send(lane, slot, bytes) 和 Lane）
     * @param o     { tickRate=30, speed=6, bounds=100, interpDelayMs=100, teleportDist=2, correctionRate=12,
     *                maxPending=120, planar=false, world(nano-collide World), radius=0.5, now, onSpawn(id), onDespawn(id), factory(id,isSelf)→node, removeNode(node) }
     */
    constructor(net, o = {}) {
      this.net = net; this.tickRate = o.tickRate || 30; this.dt = f32(1 / this.tickRate);
      this.speed = f32(o.speed || 6); this.bounds = f32(o.bounds || 100);
      this.interpDelay = (o.interpDelayMs == null ? 100 : o.interpDelayMs) / 1000;
      this.teleportDist = o.teleportDist || 2; this.correctionRate = o.correctionRate || 12;
      this.maxPending = o.maxPending || 120; this.now = o.now || defaultNow;
      this.planar = !!o.planar; // 和服务器的 RoomConfig.Planar 对齐，y 输入忽略
      this.world = o.world || null; this.radius = f32(o.radius || 0.5); // 碰撞几何要和服务器 RoomConfig.World 是同一份
      this.onSpawn = o.onSpawn || null; this.onDespawn = o.onDespawn || null;
      this.factory = o.factory || null; this.removeNode = o.removeNode || null;

      this.axes = [0, 0, 0]; this.buttons = 0; this.seq = 0; this.acc = 0;
      this.pending = []; this.local = null; this.corr = { x: 0, y: 0, z: 0 };
      this.selfId = 0; this.lastTick = -1; this.offset = null; this.remote = new Map(); this.nodes = new Map();
      this.room = o.room || ""; this.resumeToken = o.resume || ""; this.resumed = false; this.entityId = 0;
      this.onHello = o.onHello || null; this.onError = o.onError || null; this.lastError = null;
      this.stats = { snapshots: 0, reconciles: 0, snaps: 0, lastError: 0, maxError: 0, inputsSent: 0, dropped: 0 };
      // 每次连上（含重连）自动握手。老版本的 net 没有 on()，那就连着就直接握
      if (net.on) net.on("open", re => this._onConnected(re)); else if (net.open) this.hello();
    }

    _onConnected(reconnected) {
      if (reconnected) { // 重新连上了：服务器那边序号从头来，时间线也可能换过（房间恢复/迁移），旧缓冲不要了
        this.seq = 0; this.pending = []; this.acc = 0; this.lastTick = -1; this.offset = null;
        for (const e of this.remote.values()) e.buf = [];
      }
      this.hello();
    }

    /** 进房或恢复。body 是 JSON {room, resume}，服务器回的 resume 令牌存下来，下次重连带上 */
    hello() {
      const req = {}; if (this.room) req.room = this.room; if (this.resumeToken) req.resume = this.resumeToken;
      this._send(LANE_CONTROL, KIND_HELLO, Object.keys(req).length ? new TextEncoder().encode(JSON.stringify(req)) : new Uint8Array(0));
    }
    _send(lane, kind, body) {
      const b = new Uint8Array(3 + body.length); b[0] = kind; b.set(body, 3); this.net.send(lane, 0, b);
    }

    /** 主动走人，让服务器马上删掉我（和意外断线保留不一样），发出去了再关连接 */
    async leave() {
      this._send(LANE_CONTROL, KIND_LEAVE, new Uint8Array(0));
      await this.net.flush(); await new Promise(r => setTimeout(r, 30)); // 留点时间让 TCP 把最后一个包送走
      this.net.close();
    }

    setAxes(x, y, z, buttons) {
      const s = v => (Number.isFinite(v) ? clamp(v, -1, 1) : 0);
      this.axes = [s(x), this.planar ? 0 : s(y), s(z)]; if (buttons != null) this.buttons = buttons >>> 0;
    }

    /** 每帧调，dtSec 是实际帧间隔（秒），里面按固定步长模拟和发输入 */
    update(dtSec) {
      const t = this.now() / 1000;
      this.acc += Math.min(Math.max(dtSec, 0), 0.25);
      while (this.acc >= this.dt) { this.acc -= this.dt; this.fixedStep(); }
      const k = Math.exp(-this.correctionRate * Math.max(dtSec, 0));
      this.corr.x *= k; this.corr.y *= k; this.corr.z *= k;
      return t;
    }

    fixedStep() {
      if (!this.local) return; // 自己的初始状态还没到
      const [ax, ay, az] = this.axes, seq = ++this.seq;
      const b = new Uint8Array(20), dv = new DataView(b.buffer);
      dv.setUint32(0, seq, true); dv.setFloat32(4, ax, true); dv.setFloat32(8, ay, true); dv.setFloat32(12, az, true); dv.setUint32(16, this.buttons, true);
      this._send(LANE_INPUT, KIND_INPUT, b); this.stats.inputsSent++;
      step(this.local, ax, ay, az, this.speed, this.dt, this.bounds, this.world, this.radius);
      this.pending.push({ seq, ax, ay, az });
      if (this.pending.length > this.maxPending) { this.pending.shift(); this.stats.dropped++; }
    }

    /** 处理服务器的应用层消息（带 3 字节信封），返回是不是快照 */
    handle(p) {
      if (p.length >= 3 && p[0] === KIND_HELLO && p.length >= 7) { // 握手回复：[3][0][0] 实体id u32 | JSON
        this.entityId = new DataView(p.buffer, p.byteOffset + 3, 4).getUint32(0, true);
        try {
          const m = JSON.parse(new TextDecoder().decode(p.subarray(7)));
          this.room = m.room || this.room; this.resumeToken = m.resume || this.resumeToken; this.resumed = !!m.resumed;
          this.lastError = null; this.onHello && this.onHello(m, this.entityId);
        } catch (e) {}
        return true;
      }
      if (p.length >= 3 && p[0] === KIND_ERROR) {
        try { this.lastError = JSON.parse(new TextDecoder().decode(p.subarray(3))).error; } catch (e) { this.lastError = "error"; }
        this.onError && this.onError(this.lastError); return true;
      }
      if (p.length < 3 + 12 || p[0] !== KIND_SNAP) return false;
      const dv = new DataView(p.buffer, p.byteOffset + 3, p.length - 3);
      const tick = dv.getUint32(0, true), ack = dv.getUint32(4, true), self = dv.getUint16(8, true), n = dv.getUint16(10, true);
      if (p.length - 3 < 12 + n * 18) return true;
      if (tick <= this.lastTick) return true; // 乱序或重复的旧快照
      this.lastTick = tick; this.selfId = self; this.stats.snapshots++;
      const serverT = tick * this.dt, arrival = this.now() / 1000, d = serverT - arrival;
      if (this.offset === null || d > this.offset) this.offset = d; else this.offset += (d - this.offset) * 0.01;

      const seen = new Set();
      for (let i = 0; i < n; i++) {
        const o = 12 + i * 18, id = dv.getUint16(o, true);
        const s = { x: dv.getFloat32(o + 2, true), y: dv.getFloat32(o + 6, true), z: dv.getFloat32(o + 10, true), yaw: dv.getFloat32(o + 14, true) };
        seen.add(id);
        if (id === self) { this._reconcile(s, ack); continue; }
        let e = this.remote.get(id);
        if (!e) { e = { id, buf: [], missed: 0 }; this.remote.set(id, e); this.onSpawn && this.onSpawn(id); }
        e.missed = 0; e.buf.push({ t: serverT, ...s });
        const cut = serverT - 1.5; while (e.buf.length > 2 && e.buf[1].t < cut) e.buf.shift();
      }
      for (const [id, e] of this.remote) if (!seen.has(id) && ++e.missed >= 3) { this.remote.delete(id); this.onDespawn && this.onDespawn(id); }
      return true;
    }

    _reconcile(auth, ack) {
      this.stats.reconciles++;
      this.pending = this.pending.filter(c => c.seq > ack);
      const s = { x: auth.x, y: auth.y, z: auth.z, yaw: auth.yaw };
      for (const c of this.pending) step(s, c.ax, c.ay, c.az, this.speed, this.dt, this.bounds, this.world, this.radius);
      if (!this.local) { this.local = s; return; }
      // 画面别跳：新修正量 = 原来画的位置 − 新预测的位置
      const cx = this.local.x + this.corr.x - s.x, cy = this.local.y + this.corr.y - s.y, cz = this.local.z + this.corr.z - s.z;
      const err = Math.hypot(cx, cy, cz); this.stats.lastError = err; if (err > this.stats.maxError) this.stats.maxError = err;
      if (err > this.teleportDist) { this.corr.x = this.corr.y = this.corr.z = 0; this.stats.snaps++; }
      else { this.corr.x = cx; this.corr.y = cy; this.corr.z = cz; }
      this.local = s;
    }

    /** 自己的渲染状态（预测 + 平滑修正） */
    self() {
      if (!this.local) return null;
      return { id: this.selfId, x: this.local.x + this.corr.x, y: this.local.y + this.corr.y, z: this.local.z + this.corr.z, yaw: this.local.yaw };
    }

    /** 别人的渲染状态，在前后两个快照间插值，缓冲不够就停在最近的位置 */
    sample(id) {
      const e = this.remote.get(id); if (!e || !e.buf.length || this.offset === null) return null;
      const rt = this.now() / 1000 + this.offset - this.interpDelay, b = e.buf;
      if (rt <= b[0].t) return { id, ...pick(b[0]) };
      const last = b[b.length - 1];
      if (rt >= last.t) return { id, ...pick(last) };
      let i = 0; while (i < b.length - 2 && b[i + 1].t < rt) i++;
      const a = b[i], c = b[i + 1], u = (rt - a.t) / (c.t - a.t);
      return { id, x: a.x + (c.x - a.x) * u, y: a.y + (c.y - a.y) * u, z: a.z + (c.z - a.z) * u, yaw: lerpAngle(a.yaw, c.yaw, u) };
    }
    remotes() { const out = []; for (const id of this.remote.keys()) { const s = this.sample(id); if (s) out.push(s); } return out; }

    /** 把状态写到场景节点上（要有 factory）。节点用法和 load.js 一样 */
    apply() {
      if (!this.factory) return;
      const put = (st, isSelf) => {
        let n = this.nodes.get(st.id);
        if (!n) { n = this.factory(st.id, isSelf); if (!n) return; this.nodes.set(st.id, n); }
        n.position.data[0] = st.x; n.position.data[1] = st.y; n.position.data[2] = st.z;
        if (n.rotation && n.rotation.setFromEuler) n.rotation.setFromEuler(0, st.yaw, 0, "XYZ");
      };
      const me = this.self(); if (me) put(me, true);
      const live = new Set([me && me.id]);
      for (const id of this.remote.keys()) { live.add(id); const r = this.sample(id); if (r) put(r, false); } // 刚重连缓冲是空的，节点先留着等新快照
      for (const [id, n] of this.nodes) if (!live.has(id)) { this.nodes.delete(id); this.removeNode && this.removeNode(n); }
    }
  }
  const pick = s => ({ x: s.x, y: s.y, z: s.z, yaw: s.yaw });

  /** WASD / 方向键转成 [ax, ay, az]。W/↑ 是 -z（往前），D/→ 是 +x */
  function keyboardAxes(target) {
    const t = target || (typeof window !== "undefined" ? window : null), down = new Set();
    if (t && t.addEventListener) {
      // 在输入框或代码编辑器里敲字不算移动
      const typing = e => { const el = e.target; return !!el && (el.isContentEditable || /^(INPUT|TEXTAREA|SELECT)$/.test(el.tagName)); };
      t.addEventListener("keydown", e => { if (!typing(e)) down.add(e.code); }); t.addEventListener("keyup", e => down.delete(e.code));
      t.addEventListener("blur", () => down.clear());
    }
    return () => [
      (down.has("KeyD") || down.has("ArrowRight") ? 1 : 0) - (down.has("KeyA") || down.has("ArrowLeft") ? 1 : 0), 0,
      (down.has("KeyS") || down.has("ArrowDown") ? 1 : 0) - (down.has("KeyW") || down.has("ArrowUp") ? 1 : 0)];
  }

  /** 挂到 App 上，每帧采输入、update、写节点。返回 Sync（也在 app.sync） */
  function attach(app, net, o = {}) {
    if (app.sync) return app.sync;
    const sync = new Sync(net, o), axes = o.input || keyboardAxes();
    app.updaters.push(dt => {
      if (axes) { const a = axes(); sync.setAxes(a[0], a[1], a[2]); }
      sync.update(Math.min(dt || 0.016, 0.25)); sync.apply();
    });
    app.sync = sync; return sync;
  }

  return { KIND_INPUT, KIND_SNAP, step, Sync, keyboardAxes, attach };
});
