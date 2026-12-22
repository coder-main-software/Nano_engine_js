/*! 展厅的纯逻辑部分，不碰 DOM 和 WebGL，所以 Node 里能直接测。
 *
 *   parseHall       读 hall.json 并检查（这份文件先过了完整性校验）
 *   worldOf         用 solids 搭一个和服务器一样的碰撞世界
 *   nearestExhibit  看玩家现在站在哪件展品跟前
 *   cameraRig       第三人称跟随相机，指数平滑，和帧率无关
 *   Favorites       收藏，存账号里；撞版本 (409) 就按服务器的最新数据重做一遍
 *   chat            聊天的编解码，发送者 id 和名字都是服务器填的
 */
(function (root, factory) {
  const api = factory();
  if (typeof module === "object" && module.exports) module.exports = api;
  root.ExhibitCore = api;
})(typeof globalThis !== "undefined" ? globalThis : this, function () {
  "use strict";
  const RE_ID = /^[a-z0-9_-]{1,32}$/, isNum = Number.isFinite;
  const vec = (a, n) => Array.isArray(a) && a.length === n && a.every(isNum);

  function parseHall(h) {
    const errs = [];
    if (!h || typeof h !== "object") throw new Error("展厅描述不是对象");
    if (typeof h.name !== "string" || !h.name) errs.push("缺少 name");
    if (!(h.bounds > 0 && isNum(h.bounds))) errs.push("bounds 必须是正数");
    if (!vec(h.spawn, 3)) errs.push("spawn 必须是 [x,y,z]");
    if (!Array.isArray(h.solids)) errs.push("缺少 solids（先运行 gen-solids）");
    else h.solids.forEach((s, i) => { if (!s || !vec(s.min, 3) || !vec(s.max, 3) || s.min.some((v, k) => v >= s.max[k])) errs.push(`solids[${i}] 非法`); });
    if (!Array.isArray(h.exhibits)) errs.push("缺少 exhibits");
    else { const ids = new Set(); h.exhibits.forEach((e, i) => {
      if (!e || !RE_ID.test(e.id || "")) return errs.push(`exhibits[${i}].id 非法`);
      if (ids.has(e.id)) errs.push(`展品 id 重复: ${e.id}`); ids.add(e.id);
      if (typeof e.title !== "string" || !e.title) errs.push(`展品 ${e.id} 缺少 title`);
      if (typeof e.model !== "string" || !e.model) errs.push(`展品 ${e.id} 缺少 model`);
      if (!vec(e.pos, 2)) errs.push(`展品 ${e.id} 的 pos 必须是 [x,z]`);
      if (e.radius != null && !(e.radius > 0 && isNum(e.radius))) errs.push(`展品 ${e.id} 的 radius 非法`);
    }); }
    if (errs.length) throw new Error("展厅描述无效:\n  " + errs.join("\n  "));
    const sy = (h.pedestal && h.pedestal.size && h.pedestal.size[1]) || 1;
    return Object.assign({}, h, { exhibits: h.exhibits.map(e => Object.assign({ radius: 3, desc: "" }, e, { anchor: [e.pos[0], sy, e.pos[1]] })) });
  }

  function worldOf(hall, Collide) { return new Collide.World(hall.solids.map(s => [s.min, s.max]), hall.cell || 4); }

  /** 水平距离够近的展品里挑最近的，一个都没有就 null */
  function nearestExhibit(hall, p) {
    let best = null;
    for (const e of hall.exhibits) {
      const d = Math.hypot(p[0] - e.anchor[0], p[2] - e.anchor[2]);
      if (d <= e.radius && (!best || d < best.dist)) best = { exhibit: e, dist: d };
    }
    return best;
  }

  function cameraRig({ distance = 9, height = 7, rate = 6 } = {}) {
    let pos = null;
    return {
      desired: s => [s.x, s.y + height, s.z + distance],
      /** 返回 {pos,target}，dt 单位是秒。头一次直接跳到位，免得镜头从原点飞过来 */
      step(s, dt) {
        const d = this.desired(s);
        if (!pos) pos = d.slice(); else { const k = 1 - Math.exp(-rate * Math.max(0, dt)); for (let i = 0; i < 3; i++) pos[i] += (d[i] - pos[i]) * k; }
        return { pos: pos.slice(), target: [s.x, s.y + 1, s.z] };
      }
    };
  }

  // ==== 收藏 ====
  class Favorites {
    /** o: { base="", token="", fetch, key="favorites", max=200 }。没 token 就只记在内存里 (persistent=false) */
    constructor(o = {}) {
      this.base = o.base || ""; this.token = o.token || ""; this.key = o.key || "favorites"; this.max = o.max || 200;
      this._fetch = o.fetch || (typeof fetch !== "undefined" ? fetch.bind(globalThis) : null); this.set = new Set(); this.version = 0;
    }
    get persistent() { return !!this.token; }
    has(id) { return this.set.has(id); }
    list() { return Array.from(this.set).sort(); }
    _hdr(extra) { return Object.assign({ Authorization: "Bearer " + this.token }, extra); }
    _url() { return `${this.base}/api/save/${this.key}`; }
    _parse(text) { // 存储里拿出来的东西别直接信：得是 id 数组，怪东西扔掉，数量也卡一下
      try { const a = JSON.parse(text); if (Array.isArray(a)) return new Set(a.filter(x => typeof x === "string" && RE_ID.test(x)).slice(0, this.max)); } catch (e) {}
      return new Set();
    }
    async _read() {
      const r = await this._fetch(this._url(), { headers: this._hdr() });
      if (r.status === 404) return { set: new Set(), version: 0 };
      if (!r.ok) throw new Error("读取收藏失败: HTTP " + r.status);
      return { set: this._parse(await r.text()), version: parseInt(r.headers.get("ETag"), 10) || 0 };
    }
    async load() {
      if (!this.persistent) return this.list();
      const s = await this._read(); this.set = s.set; this.version = s.version; return this.list();
    }
    /** 点一下收藏/取消，返回现在的状态。别处刚好也改了就拿最新的重算再写，最多试 4 次 */
    async toggle(id) {
      if (!RE_ID.test(id)) throw new Error("非法展品 id");
      if (!this.persistent) { this.set.has(id) ? this.set.delete(id) : this.set.add(id); return this.set.has(id); }
      for (let attempt = 0; attempt < 4; attempt++) {
        const cur = attempt === 0 ? { set: new Set(this.set), version: this.version } : await this._read();
        const next = new Set(cur.set), now = !next.has(id); now ? next.add(id) : next.delete(id);
        if (next.size > this.max) throw new Error("收藏数量已达上限");
        const r = await this._fetch(this._url(), { method: "PUT", headers: this._hdr({ "X-Expected-Version": String(cur.version) }), body: JSON.stringify(Array.from(next).sort()) });
        if (r.status === 204) { this.set = next; this.version = parseInt(r.headers.get("ETag"), 10) || cur.version + 1; return now; }
        if (r.status !== 409) throw new Error("保存收藏失败: HTTP " + r.status);
        const s = await this._read(); this.set = s.set; this.version = s.version; // 撞车了，先同步最新的再来
      }
      throw new Error("收藏冲突次数过多，请稍后重试");
    }
  }

  // ==== 聊天 ====
  const MAX_CHAT = 200, KIND_CHAT = 8;
  const chat = {
    MAX: MAX_CHAT,
    /** 发之前本地先挡一下，只是为了反馈快点，服务器那边还会再查。返回 Uint8Array 或 null */
    encode(text) {
      const t = String(text).trim(); if (!t) return null;
      const body = new TextEncoder().encode(t); if (body.length > MAX_CHAT) return null;
      const out = new Uint8Array(3 + body.length); out[0] = KIND_CHAT; out.set(body, 3); return out;
    },
    /** 服务器广播过来长这样：[8][0][0] id u16 LE | nameLen u8 | name | text */
    decode(p) {
      if (!p || p.length < 6 || p[0] !== KIND_CHAT) return null;
      const id = p[3] | (p[4] << 8), nl = p[5]; if (6 + nl > p.length) return null;
      const dec = new TextDecoder("utf-8", { fatal: true });
      try { return { id, name: dec.decode(p.subarray(6, 6 + nl)), text: dec.decode(p.subarray(6 + nl)) }; } catch (e) { return null; }
    }
  };

  return { parseHall, worldOf, nearestExhibit, cameraRig, Favorites, chat, KIND_CHAT };
});
