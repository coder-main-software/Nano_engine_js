/*! nano-collide：静态 AABB 的球体推出和射线检测，跟 Go 的 collide.go 一步步对应
 * 两端碰撞必须一样，不然客户端预测会一直被服务器拽回去（橡皮筋）
 * 有共享测试向量盯着（server/testdata/collide_vectors.json 和 collide.test.js）
 * 只是推出法，没做连续碰撞，每步走的距离要明显小于最薄的墙
 */
(function (root, factory) {
  const api = factory();
  if (typeof module === "object" && module.exports) module.exports = api;
  root.NanoCollide = api;
  if (root.NANO) root.NANO.Collide = api;
})(typeof globalThis !== "undefined" ? globalThis : this, function () {
  "use strict";
  const f = Math.fround;
  const clamp = (v, lo, hi) => (v < lo ? lo : v > hi ? hi : v);

  class World {
    /** boxes: [[[minx,miny,minz],[maxx,maxy,maxz]], ...]  或  [{min:[..],max:[..]}, ...] */
    constructor(boxes, cell = 4) {
      this.cell = f(cell > 0 ? cell : 4); this.grid = new Map();
      this.boxes = boxes.map(b => { const mn = (b.min || b[0]).map(f), mx = (b.max || b[1]).map(f); return { min: mn, max: mx }; });
      this.boxes.forEach((b, i) => {
        const lo = this._cell(b.min), hi = this._cell(b.max);
        for (let x = lo[0]; x <= hi[0]; x++) for (let y = lo[1]; y <= hi[1]; y++) for (let z = lo[2]; z <= hi[2]; z++) {
          const k = x + "," + y + "," + z; let a = this.grid.get(k); if (!a) this.grid.set(k, a = []); a.push(i);
        }
      });
    }
    _cell(p) { return [Math.floor(f(p[0] / this.cell)), Math.floor(f(p[1] / this.cell)), Math.floor(f(p[2] / this.cell))]; }
    query(x, y, z, r) {
      const lo = this._cell([f(x - r), f(y - r), f(z - r)]), hi = this._cell([f(x + r), f(y + r), f(z + r)]), seen = new Set();
      for (let a = lo[0]; a <= hi[0]; a++) for (let b = lo[1]; b <= hi[1]; b++) for (let c = lo[2]; c <= hi[2]; c++) {
        const arr = this.grid.get(a + "," + b + "," + c); if (arr) for (const i of arr) seen.add(i);
      }
      return Array.from(seen).sort((p, q) => p - q);
    }
    /** 直接改传进来的 p={x,y,z}，把半径 r 的球从盒子里推出来，最多 4 轮，返回 p */
    resolve(p, r) {
      r = f(r);
      for (let it = 0; it < 4; it++) {
        let moved = false;
        for (const i of this.query(p.x, p.y, p.z, r)) {
          const b = this.boxes[i];
          const cx = clamp(p.x, b.min[0], b.max[0]), cy = clamp(p.y, b.min[1], b.max[1]), cz = clamp(p.z, b.min[2], b.max[2]);
          const dx = f(p.x - cx), dy = f(p.y - cy), dz = f(p.z - cz), d2 = f(f(f(dx * dx) + f(dy * dy)) + f(dz * dz));
          if (d2 >= f(r * r)) continue;
          if (d2 > 1e-12) {
            const d = f(Math.sqrt(d2)), k = f(f(r - d) / d);
            p.x = f(p.x + f(dx * k)); p.y = f(p.y + f(dy * k)); p.z = f(p.z + f(dz * k));
          } else {
            let best = Infinity, axis = 0, sign = 1; const q = [p.x, p.y, p.z];
            for (let a = 0; a < 3; a++) {
              let v = f(f(q[a] - b.min[a]) + r); if (v < best) { best = v; axis = a; sign = -1; }
              v = f(f(b.max[a] - q[a]) + r); if (v < best) { best = v; axis = a; sign = 1; }
            }
            const key = ["x", "y", "z"][axis]; p[key] = f(p[key] + sign * best);
          }
          moved = true;
        }
        if (!moved) break;
      }
      return p;
    }
    /** 射线检测，d 要是单位向量，返回 {hit,t,idx} */
    raycast(o, d, maxDist) {
      let t = f(maxDist), idx = -1, hit = false;
      for (let i = 0; i < this.boxes.length; i++) {
        const b = this.boxes[i]; let t0 = 0, t1 = t, ok = true;
        for (let a = 0; a < 3 && ok; a++) {
          if (Math.abs(d[a]) < 1e-9) { if (o[a] < b.min[a] || o[a] > b.max[a]) ok = false; continue; }
          const inv = f(1 / d[a]); let n = f(f(b.min[a] - o[a]) * inv), fa = f(f(b.max[a] - o[a]) * inv);
          if (n > fa) { const s = n; n = fa; fa = s; }
          if (n > t0) t0 = n; if (fa < t1) t1 = fa; if (t0 > t1) ok = false;
        }
        if (ok && t0 <= t) { t = t0; idx = i; hit = true; }
      }
      return { hit, t, idx };
    }
  }
  return { World };
});
