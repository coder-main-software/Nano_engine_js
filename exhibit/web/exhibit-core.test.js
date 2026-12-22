const assert = require("assert"), fs = require("fs"), path = require("path");
const Core = require("./exhibit-core.js"), { World } = require("../../web/nano-collide.js");
const { deriveSolids, exhibitAnchor, validate } = require("../tools/gen-solids.js"), { MODELS } = require("../tools/make-models.js");
const hallRaw = JSON.parse(fs.readFileSync(path.join(__dirname, "../hall.json"), "utf8"));

// 1. 展厅数据本身要合法，solids 没过期，乱填的输入能逐条报出来
const hall = Core.parseHall(hallRaw);
assert.strictEqual(hall.exhibits.length, 3); assert.deepStrictEqual(hall.exhibits[0].anchor, [-6, 1, -4], "展品站在展台顶面");
assert.deepStrictEqual(validate(hallRaw), []); assert.deepStrictEqual(hallRaw.solids, deriveSolids(hallRaw), "hall.json 的 solids 与描述一致（否则先运行 gen-solids）");
assert.deepStrictEqual(exhibitAnchor(hallRaw, hallRaw.exhibits[1]), hall.exhibits[1].anchor);
const clone = () => JSON.parse(JSON.stringify(hallRaw));
const bad = (mut, re) => { const h = clone(); mut(h); assert.throws(() => Core.parseHall(h), re); };
bad(h => delete h.solids, /solids/); bad(h => h.exhibits.push(Object.assign({}, h.exhibits[0])), /重复/); bad(h => h.solids[0].min[0] = h.solids[0].max[0], /solids\[0\]/);
bad(h => h.solids[1].max[2] = NaN, /solids\[1\]/); bad(h => h.exhibits[0].id = "Bad Id!", /id 非法/); bad(h => h.exhibits[1].pos = [1], /pos/); bad(h => h.bounds = -1, /bounds/);
bad(h => { h.exhibits[0].title = ""; h.exhibits[2].model = ""; }, /title[\s\S]*model/);
assert.throws(() => Core.parseHall(null), /不是对象/);

// 2. 演示模型法线得朝外，不然光照是反的。凸体直接看 法线·(面心-体心) > 0
for (const [name, [m]] of Object.entries(MODELS)) {
  const c = [0, 1, 2].map(k => { let s = 0, n = 0; for (let i = k; i < m.pos.length; i += 3) { s += m.pos[i]; n++; } return s / n; });
  for (let t = 0; t < m.idx.length; t += 3) {
    const v = [0, 1, 2].map(j => m.idx[t + j]), cen = [0, 1, 2].map(k => (m.pos[v[0] * 3 + k] + m.pos[v[1] * 3 + k] + m.pos[v[2] * 3 + k]) / 3), n = [m.nor[v[0] * 3], m.nor[v[0] * 3 + 1], m.nor[v[0] * 3 + 2]];
    const dot = n[0] * (cen[0] - c[0]) + n[1] * (cen[1] - c[1]) + n[2] * (cen[2] - c[2]);
    assert(dot > 0, `${name} 第 ${t / 3} 个面法线朝内 (dot=${dot.toFixed(3)})`);
  }
}

// 3. 能不能玩：出生点合法，每件展品都走得到，别被墙柱封死了 (╥﹏╥)
const world = Core.worldOf(hall, { World });
const sp = { x: hall.spawn[0], y: hall.spawn[1], z: hall.spawn[2] }; world.resolve(sp, hall.radius);
assert(Math.abs(sp.x - hall.spawn[0]) < 1e-6 && Math.abs(sp.z - hall.spawn[2]) < 1e-6, "出生点不在障碍里");
const STEP = 0.25, B = hall.bounds, free = (x, z) => { const p = { x, y: hall.spawn[1], z }; world.resolve(p, hall.radius); return Math.abs(p.x - x) < 1e-4 && Math.abs(p.z - z) < 1e-4; };
const key = (i, j) => i + "," + j, seen = new Set([key(Math.round(sp.x / STEP), Math.round(sp.z / STEP))]), q = [[Math.round(sp.x / STEP), Math.round(sp.z / STEP)]];
while (q.length) { const [i, j] = q.shift(); for (const [di, dj] of [[1, 0], [-1, 0], [0, 1], [0, -1]]) { const a = i + di, b = j + dj, x = a * STEP, z = b * STEP;
  if (Math.abs(x) > B || Math.abs(z) > B || seen.has(key(a, b)) || !free(x, z)) continue; seen.add(key(a, b)); q.push([a, b]); } }
for (const e of hall.exhibits) {
  let reach = false; for (let a = -B / STEP; a <= B / STEP && !reach; a++) for (let b = -B / STEP; b <= B / STEP && !reach; b++) { const d = Math.hypot(a * STEP - e.anchor[0], b * STEP - e.anchor[2]); if (d <= e.radius && seen.has(key(a, b))) reach = true; }
  assert(reach, `展品 ${e.id} 的讲解范围走不到`);
}
// 展台是实心的，从侧面撞过去应该停在 z=-2.5（展台 z∈[-5,-3]，球半径 0.5）。planar 下 y 输入会被丢掉
const S = require("../../web/nano-sync.js"), me = { x: -6, y: 0.5, z: -1.5, yaw: 0 };
for (let i = 0; i < 90; i++) S.step(me, 0, 0, -1, 6, Math.fround(1 / 30), hall.bounds, world, hall.radius);
assert(Math.abs(me.z + 2.5) < 1e-3 && me.x === -6, `被展台挡住: z=${me.z}`);
assert.strictEqual(hall.planar, true, "展厅应声明 planar：只能在地面上走");

// 4. nearestExhibit
assert.strictEqual(Core.nearestExhibit(hall, [0, 0.5, 9]), null, "出生点附近没有展品");
assert.strictEqual(Core.nearestExhibit(hall, [-6, 0.5, -1.5]).exhibit.id, "cube");
const mid = Core.nearestExhibit(hall, [-3, 0.5, -5]); assert(mid && mid.exhibit.id === "cube" || mid.exhibit.id === "pyramid"); // 两个范围叠在一起时取近的那个
assert.strictEqual(Core.nearestExhibit(hall, [-3.1, 0.5, -5]).exhibit.id, "cube"); assert.strictEqual(Core.nearestExhibit(hall, [-2.9, 0.5, -5]).exhibit.id, "pyramid");
assert(Core.nearestExhibit(hall, [6, 0.5, -1.5]).dist < 3.2);

// 5. 相机：第一下直接就位、不受帧率影响、最后能收敛
const r1 = Core.cameraRig(), self = { x: 10, y: 0.5, z: -5 }, first = r1.step(self, 0.016);
assert.deepStrictEqual(first.pos, [10, 7.5, 4], "第一次直接就位而不是从原点飞来"); assert.deepStrictEqual(first.target, [10, 1.5, -5]);
const run = (n, dt) => { const r = Core.cameraRig(); r.step({ x: 0, y: 0.5, z: 0 }, dt); let o; for (let i = 0; i < n; i++) o = r.step({ x: 5, y: 0.5, z: 0 }, dt); return o.pos; };
const a = run(60, 1 / 60), b = run(30, 1 / 30); assert(Math.hypot(a[0] - b[0], a[2] - b[2]) < 1e-6, "同样的总时长，不同帧率得到相同结果");
assert(Math.abs(run(600, 1 / 60)[0] - 5) < 1e-6, "最终收敛到目标");

// 6. 聊天编解码
const enc = Core.chat.encode("  你好 🙂 "); assert.deepStrictEqual(Array.from(enc.subarray(0, 3)), [8, 0, 0]); assert.strictEqual(new TextDecoder().decode(enc.subarray(3)), "你好 🙂");
assert.strictEqual(Core.chat.encode("   "), null); assert.strictEqual(Core.chat.encode("a".repeat(201)), null); assert(Core.chat.encode("a".repeat(200)));
const wire = (id, name, text) => { const n = Buffer.from(name), t = Buffer.from(text); return new Uint8Array([8, 0, 0, id & 255, id >> 8, n.length, ...n, ...t]); };
assert.deepStrictEqual(Core.chat.decode(wire(300, "alice", "hi 你好")), { id: 300, name: "alice", text: "hi 你好" });
assert.deepStrictEqual(Core.chat.decode(wire(1, "", "x")), { id: 1, name: "", text: "x" });
assert.strictEqual(Core.chat.decode(new Uint8Array([8, 0, 0, 1, 0, 9, 65])), null, "名字长度越界"); assert.strictEqual(Core.chat.decode(new Uint8Array([8, 0, 0, 1])), null);
assert.strictEqual(Core.chat.decode(new Uint8Array([7, 0, 0, 1, 0, 0, 65])), null, "不是聊天消息"); assert.strictEqual(Core.chat.decode(new Uint8Array([8, 0, 0, 1, 0, 0, 0xff, 0xfe])), null, "非法 UTF-8");

// 7. 收藏。拿内存假服务器测并发冲突、脏数据和离线模式
function fakeServer() {
  const s = { body: null, ver: 0, puts: 0, beforePut: null, status: null };
  s.fetch = async (url, o = {}) => {
    const h = o.headers || {}; if (!h.Authorization) return new Response("", { status: 401 });
    if ((o.method || "GET") === "GET") return s.body === null ? new Response("", { status: 404 }) : new Response(s.body, { status: 200, headers: { ETag: String(s.ver) } });
    if (s.status) return new Response("", { status: s.status });
    if (s.beforePut) { const f = s.beforePut; s.beforePut = null; f(); } // 模拟读完还没写的时候被别人插了一脚
    if (Number(h["X-Expected-Version"]) !== s.ver) return new Response("", { status: 409, headers: { ETag: String(s.ver) } });
    s.body = o.body; s.ver++; s.puts++; return new Response(null, { status: 204, headers: { ETag: String(s.ver) } });
  };
  return s;
}
(async () => {
  const srv = fakeServer(), fav = new Core.Favorites({ token: "t", fetch: srv.fetch });
  assert.deepStrictEqual(await fav.load(), [], "404 → 空");
  assert.strictEqual(await fav.toggle("cube"), true); assert.strictEqual(await fav.toggle("gem"), true); assert.strictEqual(srv.body, '["cube","gem"]');
  assert.strictEqual(await fav.toggle("cube"), false); assert.deepStrictEqual(fav.list(), ["gem"]);
  const fav2 = new Core.Favorites({ token: "t", fetch: srv.fetch }); assert.deepStrictEqual(await fav2.load(), ["gem"], "另一个会话能读回");
  // fav 动手写之前 fav2 抢先加了 pyramid，fav 得基于新数据重做，两边的改动都要在
  srv.beforePut = async () => {}; const sync = () => { srv.body = '["gem","pyramid"]'; srv.ver++; };
  srv.beforePut = sync; assert.strictEqual(await fav.toggle("cube"), true);
  assert.deepStrictEqual(JSON.parse(srv.body), ["cube", "gem", "pyramid"], "冲突后重放：别人的改动没有丢");
  // 脏数据要滤掉，太长要截断
  srv.body = JSON.stringify(["ok", "Bad Id", 5, null, { x: 1 }, "also-ok", "x".repeat(40)]); srv.ver++;
  assert.deepStrictEqual(await fav.load(), ["also-ok", "ok"]); srv.body = "not json"; srv.ver++; assert.deepStrictEqual(await fav.load(), []); srv.body = '{"a":1}'; srv.ver++; assert.deepStrictEqual(await fav.load(), []);
  const capped = new Core.Favorites({ token: "t", fetch: srv.fetch, max: 2 }); srv.body = '["a","b"]'; srv.ver++; await capped.load();
  await assert.rejects(capped.toggle("c"), /上限/);
  // 一直冲突的话重试几次就该报错，不能死循环；服务器出错也要抛
  let n = 0; const stubborn = { fetch: async (u, o = {}) => (o.method === "PUT" ? (n++, new Response("", { status: 409 })) : new Response("[]", { status: 200, headers: { ETag: "1" } })) };
  await assert.rejects(new Core.Favorites({ token: "t", fetch: stubborn.fetch }).toggle("cube"), /冲突/); assert(n <= 4, "重试次数有限: " + n);
  srv.status = 500; await assert.rejects(new Core.Favorites({ token: "t", fetch: srv.fetch }).toggle("cube"), /500/); srv.status = null;
  await assert.rejects(fav.toggle("Bad Id"), /非法/);
  // 没 token 的离线模式，一个请求都不许发
  let calls = 0; const off = new Core.Favorites({ fetch: async () => { calls++; return new Response("", { status: 500 }); } });
  assert.strictEqual(off.persistent, false); await off.load(); assert.strictEqual(await off.toggle("cube"), true); assert.deepStrictEqual(off.list(), ["cube"]); assert.strictEqual(calls, 0);
  console.log("展厅核心逻辑 OK: 数据校验/模型法线/关卡可玩性(3 件展品全部可达)/相机帧率无关/聊天编解码/收藏冲突重放");
})().catch(e => { console.error("FAIL:", e.stack || e.message); process.exit(1); });
