/*! nano-net：wslat 的 JS 版客户端，浏览器和 Node 22+ 都能用
 * 线格式和 Go 那边一模一样：16 字节小端头 + 载荷
 * 帧头 [0]=版本<<4|类型 [1]=flags [2]=lane [3]=prio [4:8]=seq [8:12]=fec组 [12:14]=组内下标 [14:16]=载荷长度
 * 有车道（控制/输入/状态/批量）、XOR-FEC（每 K 帧配 1 个校验）、自适应去抖、令牌桶、TPing/TPong 测 RTT
 */
(function (root, factory) {
  const api = factory();
  if (typeof module === "object" && module.exports) module.exports = api;
  root.NanoNet = api;
  if (root.NANO) root.NANO.Net = api;
})(typeof globalThis !== "undefined" ? globalThis : this, function () {
  "use strict";
  const VERSION = 1, HEADER = 16, MAX_PAYLOAD = 1400 - HEADER, MAX_ACC = MAX_PAYLOAD + 2;
  const T = { Data: 0, Parity: 1, Ping: 2, Pong: 3, Ack: 4, Nack: 5 };
  const Lane = { Control: 0, Input: 1, State: 2, Bulk: 3, Count: 4 };
  const prioOf = l => (l === 0 ? 3 : l === 1 ? 2 : l === 2 ? 1 : 0);
  const now = () => (typeof performance !== "undefined" ? performance.now() : Date.now());
  const seqBefore = (a, b) => ((a - b) | 0) < 0;
  const clamp = (v, lo, hi) => (v < lo ? lo : v > hi ? hi : v);

  function encode(f) {
    const p = f.payload || new Uint8Array(0), out = new Uint8Array(HEADER + p.length), dv = new DataView(out.buffer);
    out[0] = (VERSION << 4) | f.type; out[1] = f.flags | 0; out[2] = f.lane | 0; out[3] = f.prio | 0;
    dv.setUint32(4, f.seq >>> 0, true); dv.setUint32(8, f.group >>> 0, true);
    dv.setUint16(12, f.index | 0, true); dv.setUint16(14, p.length, true);
    out.set(p, HEADER);
    return out;
  }
  function decode(buf) {
    if (buf.length < HEADER) return null;
    if (buf[0] >> 4 !== VERSION) return null;
    const dv = new DataView(buf.buffer, buf.byteOffset, buf.byteLength), n = dv.getUint16(14, true);
    if (buf.length < HEADER + n) return null;
    return { type: buf[0] & 15, flags: buf[1], lane: buf[2], prio: buf[3], seq: dv.getUint32(4, true),
      group: dv.getUint32(8, true), index: dv.getUint16(12, true), payload: buf.subarray(HEADER, HEADER + n) };
  }

  class FecEncoder {
    constructor(k) { this.k = Math.max(2, k | 0); this.idx = 0; this.group = 0; this.maxLen = 0; this.acc = new Uint8Array(MAX_ACC); }
    add(p) {
      const g = this.group, i = this.idx, n = p.length, a = this.acc;
      a[0] ^= n & 255; a[1] ^= (n >> 8) & 255;
      for (let j = 0; j < n; j++) a[2 + j] ^= p[j];
      if (n + 2 > this.maxLen) this.maxLen = n + 2;
      this.idx++;
      if (this.idx === this.k) {
        const parity = a.slice(0, this.maxLen);
        this.idx = 0; this.maxLen = 0; this.group++; a.fill(0);
        return { group: g, index: i, parity };
      }
      return { group: g, index: i, parity: null };
    }
  }
  class FecDecoder {
    constructor(k) { this.k = Math.max(2, k | 0); this.groups = new Map(); this.parity = new Map(); this.maxLive = 64; }
    put(group, index, payload, isParity) {
      if (isParity) this.parity.set(group, payload.slice());
      else { let g = this.groups.get(group); if (!g) this.groups.set(group, g = new Map()); g.set(index, payload.slice()); }
      if (this.groups.size > this.maxLive)
        for (const gid of this.groups.keys()) if (gid + this.maxLive < group) { this.groups.delete(gid); this.parity.delete(gid); }
      const par = this.parity.get(group), g = this.groups.get(group);
      if (!par || !g || g.size !== this.k - 1) return null;
      let missing = -1;
      for (let i = 0; i < this.k; i++) if (!g.has(i)) { if (missing >= 0) return null; missing = i; }
      if (missing < 0) return null;
      const out = par.slice();
      for (const p of g.values()) {
        out[0] ^= p.length & 255; out[1] ^= (p.length >> 8) & 255;
        for (let j = 0; j < p.length && j + 2 < out.length; j++) out[j + 2] ^= p[j];
      }
      const ln = out[0] | (out[1] << 8);
      if (ln + 2 > out.length) return null;
      this.parity.delete(group);
      return { payload: out.slice(2, 2 + ln), missing };
    }
  }

  class RttEstimator {
    constructor() { this.srtt = 0; this.rttvar = 0; this.jitter = 0; this.minRTT = 0; this.lastOWD = 0; this.haveOWD = false; this.samples = 0; }
    sample(ms) {
      if (this.samples === 0) { this.srtt = this.minRTT = ms; }
      else { this.rttvar = (3 * this.rttvar + Math.abs(ms - this.srtt)) / 4; this.srtt = (7 * this.srtt + ms) / 8; if (ms < this.minRTT) this.minRTT = ms; }
      this.samples++;
    }
    sampleOWD(ms) { if (this.haveOWD) this.jitter = (15 * this.jitter + Math.abs(ms - this.lastOWD)) / 16; this.lastOWD = ms; this.haveOWD = true; }
  }

  class JitterBuffer {
    constructor(cfg) {
      this.cfg = Object.assign({ min: 12, max: 320, base: 20, frameDur: 16 }, cfg);
      this.ring = new Array(1024).fill(null); this.mask = 1023; this.next = 0; this.started = false;
      this.idle = 0; this.target = this.cfg.base; this.floor = 0; this.jitter = 0; this.lastIn = 0;
      this.gaps = 0; this.late = 0; this.overruns = 0;
    }
    setFloor(ms) { this.floor = ms; if (this.target < ms) this.target = ms; }
    insert(f) {
      const t = now();
      if (this.lastIn) {
        this.jitter = (15 * this.jitter + Math.abs(t - this.lastIn - this.cfg.frameDur)) / 16;
        this.target = Math.max(this.floor, clamp(this.cfg.base + 2 * this.jitter, this.cfg.min, this.cfg.max));
      }
      this.lastIn = t;
      if (!this.started) { this.started = true; this.next = (f.seq - f.index) >>> 0; }
      if (seqBefore(f.seq, this.next)) { this.late++; return; }
      const s = this.ring[f.seq & this.mask];
      if (s && s.seq !== f.seq) this.overruns++;
      this.ring[f.seq & this.mask] = f;
    }
    pop() {
      if (!this.started) return null;
      const t = now();
      for (;;) {
        const s = this.ring[this.next & this.mask];
        if (s && s.seq === this.next) { this.ring[this.next & this.mask] = null; this.next = (this.next + 1) >>> 0; this.idle = t; return s; }
        if (!this.idle) this.idle = t;
        if (t - this.idle < this.target) return null;
        let found = false;
        for (let i = 1; i < this.mask; i++) {
          const cand = (this.next + i) >>> 0, c = this.ring[cand & this.mask];
          if (c && c.seq === cand) { this.next = cand; this.gaps += i; this.idle = t; found = true; break; }
        }
        if (!found) return null;
      }
    }
  }

  class Pacer {
    constructor(bps) {
      bps = Math.max(4096, bps); this.rate = bps; this.burst = bps / 20; this.tokens = this.burst;
      this.last = now(); this.floor = bps / 8; this.ceil = bps * 4;
    }
    govern(srtt, jitter, minRTT) {
      const degraded = (minRTT > 0 && srtt > 2 * minRTT) || jitter > 20;
      this.rate = degraded ? Math.max(this.floor, this.rate * 0.85) : Math.min(this.ceil, this.rate + this.ceil * 0.02);
      this.burst = Math.max(this.rate / 20, 512);
    }
    refill() { const t = now(); this.tokens = Math.min(this.burst, this.tokens + (t - this.last) / 1000 * this.rate); this.last = t; }
    // 浏览器没法 sleep，令牌欠着就这个 tick 不发，后面慢慢还，不阻塞
    avail() { return this.tokens; }
    spend(n) { this.tokens -= n; }
  }

  class Lanes {
    constructor(maxDepth = 4096) {
      this.maxDepth = maxDepth; this.reliable = Array.from({ length: Lane.Count }, () => []);
      this.latest = Array.from({ length: Lane.Count }, () => new Map()); this.dropped = 0;
    }
    push(lane, slot, p) {
      if (lane === Lane.State || lane === Lane.Bulk) {
        const m = this.latest[lane];
        if (m.size >= this.maxDepth) m.clear();
        m.set(slot, p); return;
      }
      const q = this.reliable[lane];
      if (q.length >= this.maxDepth) { q.shift(); this.dropped++; }
      q.push(p);
    }
    drain(maxBytes) {
      const outs = []; let n = 0;
      for (let l = 0; l < Lane.Count; l++) { const q = this.reliable[l]; while (q.length && n < maxBytes) { const p = q.shift(); outs.push({ lane: l, prio: prioOf(l), data: p }); n += p.length; } }
      for (let l = 0; l < Lane.Count && n < maxBytes; l++) {
        const m = this.latest[l]; if (!m.size) continue;
        for (const k of [...m.keys()].sort((a, b) => a - b)) { if (n >= maxBytes) break; const p = m.get(k); m.delete(k); outs.push({ lane: l, prio: prioOf(l), data: p }); n += p.length; }
      }
      return outs;
    }
    backlog() { let n = 0; for (const q of this.reliable) n += q.length; return n; }
  }

  class Client {
    /**
     * @param {string} url ws:// 或 wss://
     * @param {object} o { fecGroup=8, baseRate=1<<20, jitter, pingEvery=200, WebSocket, onMessage(lane,payload,frame), onOpen, onClose }
     */
    constructor(url, o = {}) {
      this.url = url; this.o = o; this.closed = false; this.k = Math.max(2, o.fecGroup || 8);
      this.lanes = new Lanes(4096); this.pacer = new Pacer(o.baseRate || (1 << 20));
      this.fec = new FecEncoder(this.k); this.fdec = new FecDecoder(this.k);
      this.jb = new JitterBuffer(o.jitter); this.rtt = new RttEstimator();
      this.seq = 0; this.pingId = 0; this.pingAt = new Float64Array(256); this.pongs = [];
      this.sendScale = 1; this.open = false; this.closed = false;
      this.onMessage = o.onMessage || null; this.onOpen = o.onOpen || null; this.onClose = o.onClose || null;
      this.WS = o.WebSocket || (typeof WebSocket !== "undefined" ? WebSocket : null);
      if (!this.WS) throw new Error("NanoNet: 当前环境没有 WebSocket");
      this.reconnect = !!o.reconnect; this.retryMin = o.retryMin || 250; this.retryMax = o.retryMax || 8000;
      this.attempts = 0; this.reconnects = 0; this._hooks = { open: [], close: [] }; this._everOpen = false;
      this._connect();
    }
    /** 订阅 'open'(reconnected) 和 'close'() */
    on(ev, fn) { this._hooks[ev].push(fn); if (ev === "open" && this.open) fn(false); return () => { const a = this._hooks[ev], i = a.indexOf(fn); if (i >= 0) a.splice(i, 1); }; }
    _emit(ev, ...a) { for (const f of this._hooks[ev].slice()) try { f(...a); } catch (e) { console.error(e); } }
    // url 可以给个函数（能返回 Promise），每次连接都重新调，好换过期的令牌或者换到新节点
    async _connect() {
      let url; try { url = typeof this.url === "function" ? await this.url() : this.url; } catch (e) { return this._retry(); }
      if (this.closed) return;
      const ws = this.ws = new this.WS(url); ws.binaryType = "arraybuffer";
      ws.onopen = () => {
        if (ws !== this.ws) return;
        const re = this._everOpen; this._everOpen = true; this.attempts = 0;
        if (re) this._resetConn(); // 新连接就从新的 seq / FEC / 去抖开始，旧队列是上一条连接的，扔了
        this.open = true; this._start(); if (re) this.reconnects++;
        this.onOpen && this.onOpen(re); this._emit("open", re);
      };
      ws.onclose = () => {
        if (ws !== this.ws) return;
        const was = this.open; this.open = false; this._stop();
        if (was) { this.onClose && this.onClose(); this._emit("close"); }
        if (this.reconnect && !this.closed) this._retry();
      };
      ws.onerror = () => {};
      ws.onmessage = ev => { if (ws === this.ws) this._ingest(new Uint8Array(ev.data)); };
    }
    _retry() {
      const base = Math.min(this.retryMax, this.retryMin * 2 ** Math.min(this.attempts++, 10));
      this._rt = setTimeout(() => this._connect(), base * (0.5 + Math.random() * 0.5)); // 加点随机，别让服务器重启后大家一起涌上来
    }
    _resetConn() {
      this.seq = 0; this.fec = new FecEncoder(this.k); this.fdec = new FecDecoder(this.k); this.jb = new JitterBuffer(this.o.jitter);
      this.pongs = []; this.pingAt.fill(0); this.lanes = new Lanes(4096);
    }
    send(lane, slot, payload) {
      if (payload.length > MAX_PAYLOAD) payload = payload.subarray(0, MAX_PAYLOAD);
      this.lanes.push(lane, slot, payload);
    }
    // 跟帧率调速联动（0.35 到 1），掉帧时少发点，别抢主线程和带宽
    setSendScale(s) { this.sendScale = clamp(s, 0.25, 1); }
    get stats() {
      return { srtt: this.rtt.srtt, jitter: this.rtt.jitter, minRTT: this.rtt.minRTT, target: this.jb.target,
        rate: this.pacer.rate * this.sendScale, backlog: this.lanes.backlog(), gaps: this.jb.gaps, late: this.jb.late, overruns: this.jb.overruns };
    }
    /** 等排队的数据发完（队列空 + 浏览器缓冲清掉），超时也返回 */
    flush(timeoutMs = 500) {
      const t0 = now();
      return new Promise(res => { const tick = () => (this.lanes.backlog() === 0 && !this.pongs.length && (this.ws.bufferedAmount || 0) === 0) || now() - t0 > timeoutMs ? res() : setTimeout(tick, 5); tick(); });
    }
    close() { this.closed = true; clearTimeout(this._rt); this._stop(); try { this.ws.close(); } catch (e) {} }

    _start() {
      this._tick = setInterval(() => this._pump(), 4);
      this._poll = setInterval(() => this._deliver(), 2); // 就算没新帧进来，也得能跳过空洞
      this._probe = setInterval(() => {
        const r = this.rtt;
        this.pacer.govern(r.srtt, r.jitter, r.minRTT); this.jb.setFloor(r.srtt / 2); this._sendPing();
      }, this.o.pingEvery || 200);
    }
    _stop() { clearInterval(this._tick); clearInterval(this._poll); clearInterval(this._probe); }
    _wire(bytes) { if (this.ws.readyState === 1) this.ws.send(bytes); }
    _sendPing() { const id = this.pingId++ & 0xffff; this.pingAt[id & 255] = now(); this.pongs.push({ id, ping: true }); }
    _pump() {
      if (!this.open) return;
      for (const e of this.pongs.splice(0)) {
        const p = new Uint8Array(2); new DataView(p.buffer).setUint16(0, e.id, true);
        this._wire(encode({ type: e.ping ? T.Ping : T.Pong, lane: Lane.Control, prio: 3, payload: p }));
      }
      this.pacer.refill();
      // 浏览器缓冲都堆起来了说明链路堵着，这个 tick 先别塞了
      if (this.ws.bufferedAmount > 256 * 1024) return;
      if (this.pacer.avail() < 0) return;
      const budget = Math.max(256, Math.min(this.pacer.rate * this.sendScale * 0.004, this.pacer.avail() + 256));
      for (const o of this.lanes.drain(budget)) {
        this.pacer.spend(HEADER + o.data.length);
        const seq = this.seq++ >>> 0, r = this.fec.add(o.data);
        this._wire(encode({ type: T.Data, lane: o.lane, prio: o.prio, seq, group: r.group, index: r.index, payload: o.data }));
        if (r.parity) this._wire(encode({ type: T.Parity, lane: o.lane, seq, group: r.group, index: r.index, payload: r.parity }));
      }
    }
    _ingest(b) {
      const f = decode(b); if (!f) return;
      switch (f.type) {
        case T.Ping: this.pongs.push({ id: f.payload.length >= 2 ? new DataView(f.payload.buffer, f.payload.byteOffset, 2).getUint16(0, true) : 0, ping: false }); return;
        case T.Pong: {
          if (f.payload.length < 2) return;
          const id = new DataView(f.payload.buffer, f.payload.byteOffset, 2).getUint16(0, true), ts = this.pingAt[id & 255];
          if (!ts) return;
          this.pingAt[id & 255] = 0; const rtt = now() - ts;
          if (rtt > 0) { this.rtt.sample(rtt); this.rtt.sampleOWD(rtt / 2); }
          return;
        }
        case T.Parity: {
          const r = this.fdec.put(f.group, f.index, f.payload, true); if (!r) return;
          this.jb.insert({ type: T.Data, lane: f.lane, prio: prioOf(f.lane), seq: (f.seq - (this.k - 1 - r.missing)) >>> 0, index: r.missing, payload: r.payload });
          break;
        }
        case T.Data: {
          const own = { type: f.type, lane: f.lane, prio: f.prio, seq: f.seq, index: f.index, payload: f.payload.slice() };
          this.jb.insert(own);
          const r = this.fdec.put(f.group, f.index, f.payload, false);
          if (r) this.jb.insert({ type: T.Data, lane: f.lane, prio: prioOf(f.lane), seq: (f.seq - f.index + r.missing) >>> 0, index: r.missing, payload: r.payload });
          break;
        }
        default: return;
      }
      this._deliver();
    }
    _deliver() {
      if (!this.onMessage) return;
      for (let f; (f = this.jb.pop()); ) this.onMessage(f.lane, f.payload, f);
    }
  }

  return { VERSION, HEADER, MAX_PAYLOAD, Type: T, Lane, encode, decode, FecEncoder, FecDecoder, JitterBuffer, Pacer, Lanes, RttEstimator, Client,
    connect: (url, o) => new Client(url, o) };
});
