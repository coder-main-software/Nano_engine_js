/*! nano-assets：运行时资源加载器，吃 nano-pack 打出来的东西
 *
 *   const assets = await NanoAssets.load("/assets/manifest.json");
 *   const glb = await assets.bytes("models/duck.glb");          // ArrayBuffer，SHA-256 验过了
 *   const url = await assets.blobUrl("models/duck.glb");        // 给 N.loadGLTF(url)，加载的就是验过的那份
 *   await assets.preload(["models/a.glb", "tex/b.png"], p => progress(p.loaded / p.total));
 *   assets.request("models/far.glb", { streamer: app.pace.streamer, center: [x, y, z], radius: 3 }); // 按距离排队
 *
 * 校验是因为 CDN、代理、缓存都可能把文件改了或弄坏，宁可报错也别让引擎去解一堆坏数据。
 * .glb 是一整个文件，能从头到尾验到；.gltf 外挂的 buffer 和图片是引擎自己 fetch 的，
 * 不走这里（用 manifest 里的 deps 先预取验一遍，或者干脆用 .glb）
 */
(function (root, factory) {
  const api = factory();
  if (typeof module === "object" && module.exports) module.exports = api;
  root.NanoAssets = api;
  if (root.NANO) root.NANO.Assets = api;
})(typeof globalThis !== "undefined" ? globalThis : this, function () {
  "use strict";
  class IntegrityError extends Error { constructor(msg, file) { super(msg); this.name = "IntegrityError"; this.file = file; } }
  const MIME = { glb: "model/gltf-binary", gltf: "model/gltf+json", png: "image/png", jpg: "image/jpeg", jpeg: "image/jpeg", webp: "image/webp", ktx2: "image/ktx2", bin: "application/octet-stream", json: "application/json" };
  const hex = buf => Array.from(new Uint8Array(buf), b => b.toString(16).padStart(2, "0")).join("");
  const sleep = ms => new Promise(r => setTimeout(r, ms));

  class Assets {
    /** o: { fetch, verify=true, concurrency=4, retries=3, cache=true, cacheName }。manifestUrl 浏览器里可以用相对路径，Node 要绝对的 */
    static async load(manifestUrl, o = {}) {
      const f = o.fetch || (typeof fetch !== "undefined" ? fetch.bind(globalThis) : null);
      if (!f) throw new Error("NanoAssets: 没有 fetch");
      const res = await f(manifestUrl, { cache: "no-cache" }); // manifest 一定要拿新的，所有哈希 URL 都看它
      if (!res.ok) throw new Error(`manifest 加载失败: ${res.status}`);
      const manifest = await res.json();
      if (manifest.version !== 1) throw new Error("不支持的 manifest 版本 " + manifest.version);
      let base = o.base;
      if (base == null) { const i = manifestUrl.lastIndexOf("/"); base = i >= 0 ? manifestUrl.slice(0, i + 1) : ""; }
      return new Assets(manifest, base, Object.assign({}, o, { fetch: f }));
    }
    constructor(manifest, base, o) {
      this.manifest = manifest; this.base = base; this.o = o; this._fetch = o.fetch;
      this.verify = o.verify !== false; this.retries = o.retries == null ? 3 : o.retries;
      this._mem = new Map(); this._inflight = new Map(); this._blobs = new Map(); this._active = 0; this._waiters = [];
      this.concurrency = o.concurrency || 4; this.stats = { network: 0, cache: 0, verified: 0, retried: 0, failed: 0 };
    }
    has(name) { return !!this.manifest.files[name]; }
    list() { return Object.keys(this.manifest.files); }
    info(name) { const r = this._rec(name); return r.info || null; }
    size(name) { return this._rec(name).size; }
    url(name) { return this.base + this._rec(name).url; }
    _rec(name) { const r = this.manifest.files[name]; if (!r) throw new Error("manifest 里没有: " + name); return r; }

    async _slot() { if (this._active < this.concurrency) { this._active++; return; } await new Promise(r => this._waiters.push(r)); }
    _release() { const w = this._waiters.shift(); if (w) w(); else this._active--; }

    async _digestOK(buf, rec) {
      if (!this.verify) return true;
      const d = await globalThis.crypto.subtle.digest("SHA-256", buf);
      this.stats.verified++;
      return hex(d) === rec.sha256;
    }

    async _download(name, rec, onChunk, bypass) {
      const url = this.url(name);
      const res = await this._fetch(url, bypass ? { cache: "reload" } : {});
      if (!res.ok) { const e = new Error(`${name}: HTTP ${res.status}`); e.status = res.status; throw e; }
      if (res.body && res.body.getReader && onChunk) {
        const rd = res.body.getReader(), parts = []; let n = 0;
        for (;;) { const { done, value } = await rd.read(); if (done) break; parts.push(value); n += value.length; onChunk(n); }
        const out = new Uint8Array(n); let o = 0; for (const p of parts) { out.set(p, o); o += p.length; }
        return out.buffer;
      }
      const buf = await res.arrayBuffer(); onChunk && onChunk(buf.byteLength); return buf;
    }

    /** 取字节：内存、Cache API（可选）、网络，每层都校验。同名请求会合并 */
    bytes(name, { onProgress } = {}) {
      if (this._mem.has(name)) return Promise.resolve(this._mem.get(name));
      if (this._inflight.has(name)) return this._inflight.get(name);
      const p = (async () => {
        const rec = this._rec(name);
        const cacheOn = this.o.cache !== false && typeof caches !== "undefined";
        let cache = null;
        if (cacheOn) try { cache = await caches.open(this.o.cacheName || "nano-assets-v1"); } catch (e) {}
        if (cache) { // 缓存里拿的也要验，哪一层都不白给信任
          const hit = await cache.match(this.url(name));
          if (hit) { const b = await hit.arrayBuffer(); if (b.byteLength === rec.size && await this._digestOK(b, rec)) { this.stats.cache++; return b; } await cache.delete(this.url(name)); }
        }
        await this._slot();
        try {
          let lastErr, corrupt = 0;
          for (let attempt = 0; attempt <= this.retries; attempt++) {
            try {
              const buf = await this._download(name, rec, n => onProgress && onProgress({ name, loaded: n, total: rec.size }), corrupt > 0);
              if (buf.byteLength !== rec.size || !(await this._digestOK(buf, rec))) {
                // 字节对不上：绕过中间缓存再拿一次，还不对就是真被改了或源站坏了，不试了
                if (++corrupt > 1) throw new IntegrityError(`${name}: 内容与 manifest 的 SHA-256 不符（大小 ${buf.byteLength}/${rec.size}）`, name);
                this.stats.retried++; continue;
              }
              this.stats.network++;
              if (cache) try { await cache.put(this.url(name), new Response(buf.slice(0))); } catch (e) {}
              return buf;
            } catch (e) {
              if (e instanceof IntegrityError) throw e;
              lastErr = e; if (e.status && e.status >= 400 && e.status < 500) break; // 4xx 重试也没用
              this.stats.retried++; await sleep(Math.min(2000, 100 * 2 ** attempt));
            }
          }
          throw lastErr;
        } finally { this._release(); }
      })().then(b => { this._mem.set(name, b); return b; }, e => { this.stats.failed++; throw e; }).finally(() => this._inflight.delete(name));
      this._inflight.set(name, p);
      return p;
    }

    async blobUrl(name) {
      if (this._blobs.has(name)) return this._blobs.get(name);
      const ext = name.split(".").pop().toLowerCase(), b = await this.bytes(name);
      const u = URL.createObjectURL(new Blob([b], { type: MIME[ext] || "application/octet-stream" }));
      this._blobs.set(name, u); return u;
    }

    /** 并发预取校验，onProgress({loaded,total,file}) 按总字节算。有一个失败整个就 reject */
    async preload(names, onProgress) {
      const total = names.reduce((s, n) => s + this._rec(n).size, 0), got = new Map(); let sum = 0;
      await Promise.all(names.map(n => this.bytes(n, { onProgress: p => { sum += p.loaded - (got.get(n) || 0); got.set(n, p.loaded); onProgress && onProgress({ loaded: sum, total, file: n }); } })
        .then(() => { const r = this._rec(n).size; sum += r - (got.get(n) || 0); got.set(n, r); onProgress && onProgress({ loaded: sum, total, file: n }); })));
      return total;
    }

    /** 丢给 nano-pace 的流送器，按距离、可见性、字节预算排队，轮到了才下 */
    request(name, { streamer, center = [0, 0, 0], radius = 1 } = {}) {
      return streamer.request(name, center, radius, this._rec(name).size, () => this.bytes(name));
    }

    /** .gltf 依赖了哪些文件，预取校验外部 buffer 和图片时用 */
    deps(name) { return (this._rec(name).deps || []).slice(); }

    dispose() { for (const u of this._blobs.values()) URL.revokeObjectURL(u); this._blobs.clear(); this._mem.clear(); }
  }
  return { Assets, IntegrityError, load: Assets.load };
});
