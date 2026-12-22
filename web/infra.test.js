// 基础设施端到端：账号存档、带令牌连接、断线重连找回实体、撞墙时预测一致、kill -9 恢复、双节点路由
// 服务进程这个测试自己起。用法：node infra.test.js <nano-server 路径>
const assert = require("assert"), { spawn } = require("child_process"), fs = require("fs"), os = require("os"), path = require("path");
const Net = require("./nano-net.js"), S = require("./nano-sync.js"), { World } = require("./nano-collide.js");
const BIN = process.argv[2], sleep = ms => new Promise(r => setTimeout(r, ms));
const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "nano-"));
let nextPort = 19000 + Math.floor(Math.random() * 500);
const procs = [];

function start(args, fixedPort) {
  const port = fixedPort || nextPort++, p = spawn(BIN, ["-addr", "127.0.0.1:" + port, ...args], { stdio: ["ignore", "ignore", "pipe"] });
  procs.push(p);
  return new Promise((res, rej) => {
    let buf = ""; p.stderr.on("data", d => { buf += d; if (buf.includes("listening")) res({ p, port, http: `http://127.0.0.1:${port}`, ws: `ws://127.0.0.1:${port}/ws` }); });
    p.on("exit", c => rej(new Error("server exited " + c + "\n" + buf))); setTimeout(() => rej(new Error("server start timeout")), 5000);
  });
}
const post = (base, p, body, token) => fetch(base + p, { method: "POST", headers: { "Content-Type": "application/json", ...(token ? { Authorization: "Bearer " + token } : {}) }, body: JSON.stringify(body) });

// 一个玩家 = Net（自动重连）+ Sync（自动握手），按 60Hz 跑帧
function player(wsBase, { token, room = "lobby", world } = {}) {
  const p = { sync: null, net: null, token };
  const url = () => `${wsBase}?room=${room}${p.token ? "&token=" + p.token : ""}`;
  p.net = Net.connect(url, { reconnect: true, retryMin: 100, retryMax: 400, pingEvery: 50, onMessage: (l, pl) => p.sync.handle(pl) });
  p.sync = new S.Sync(p.net, { room, world });
  let last = performance.now(); p.timer = setInterval(() => { const n = performance.now(); p.sync.update((n - last) / 1000); last = n; }, 16);
  p.stop = () => { clearInterval(p.timer); p.net.close(); };
  p.until = async (cond, ms = 4000, what = "条件") => { const t = performance.now(); while (performance.now() - t < ms) { if (cond()) return; await sleep(20); } throw new Error("等待超时: " + what); };
  return p;
}

(async () => {
  const data = path.join(tmp, "db.log");
  const common = ["-token-key", "test-secret", "-data", data, "-demo-walls", "-checkpoint", "300ms"];
  let srv = await start(common);

  // ========== 1) 账号和存档 ==========
  assert.strictEqual((await post(srv.http, "/api/register", { name: "Alice", password: "correct horse" })).status, 201);
  assert.strictEqual((await post(srv.http, "/api/register", { name: "alice", password: "whatever-else" })).status, 409, "重名");
  assert.strictEqual((await post(srv.http, "/api/login", { name: "alice", password: "wrong password" })).status, 401);
  const { token, uid } = await (await post(srv.http, "/api/login", { name: "alice", password: "correct horse" })).json();
  assert.strictEqual(uid, "alice");
  const put = await fetch(srv.http + "/api/save/slot1", { method: "PUT", headers: { Authorization: "Bearer " + token, "X-Expected-Version": "0" }, body: "level=7" });
  assert.strictEqual(put.status, 204);
  assert.strictEqual((await fetch(srv.http + "/api/save/slot1", { method: "PUT", headers: { Authorization: "Bearer " + token, "X-Expected-Version": "0" }, body: "x" })).status, 409, "版本冲突");
  console.log("1) 账号/登录/存档/版本冲突 OK");

  // ========== 2) 没令牌的 WebSocket 进不来，有令牌的能握手 ==========
  const noTok = await fetch(srv.http + "/ws?room=lobby"); assert.strictEqual(noTok.status, 401, "无令牌应 401");

  // ========== 3) 断线自动重连，还是原来那个实体，位置接得上 ==========
  const A = player(srv.ws, { token });
  await A.until(() => A.sync.self() && A.sync.entityId, 4000, "A 入房");
  const id0 = A.sync.entityId; A.sync.setAxes(0, 0, -1); await sleep(700); A.sync.setAxes(0, 0, 0); await sleep(300);
  const before = A.sync.self(); assert(before.z < -3, "A 向 -z 走了: " + before.z.toFixed(2));
  const B = player(srv.ws, { token: await (async () => { await post(srv.http, "/api/register", { name: "bob", password: "bob-password" }); return (await (await post(srv.http, "/api/login", { name: "bob", password: "bob-password" })).json()).token; })() });
  await B.until(() => B.sync.remotes().length === 1, 3000, "B 看到 A");
  A.net.ws.close(); // 假装断网（客户端这边掐）
  await A.until(() => A.net.reconnects >= 1 && A.sync.resumed && A.sync.self(), 5000, "A 重连并恢复");
  assert.strictEqual(A.sync.entityId, id0, "恢复的是同一个实体");
  const after = A.sync.self(); assert(Math.hypot(after.x - before.x, after.z - before.z) < 0.3, `位置连续（未重置回原点）: ${before.z.toFixed(2)} → ${after.z.toFixed(2)}`);
  assert(B.sync.remote.has(id0), "断线期间/之后 B 一直能看到 A（实体被保留）");
  A.sync.setAxes(0, 0, -1); await sleep(500); A.sync.setAxes(0, 0, 0); await sleep(300); // 重连后序号从头来，还得能动
  assert(A.sync.self().z < after.z - 1.5, "重连后可继续移动: " + after.z.toFixed(2) + " → " + A.sync.self().z.toFixed(2));
  console.log(`3) 断线重连 OK: 同一实体 #${id0}，重连 ${A.net.reconnects} 次，位置连续，输入继续有效`);
  B.stop();

  // ========== 4) 撞墙时预测和服务器一致，不会橡皮筋 ==========
  const wall = new World([[[5, -5, -50], [6, 5, 50]]], 4);
  const C = player(srv.ws, { token: (await (await post(srv.http, "/api/login", { name: "alice", password: "correct horse" })).json()).token, room: "walls", world: wall });
  await C.until(() => C.sync.self(), 3000, "C 入房");
  C.sync.setAxes(1, 0, 1); await sleep(3000); C.sync.setAxes(0, 0, 0); await sleep(500);
  const cs = C.sync.self(); assert(cs.x <= 4.5 + 1e-2 && cs.x > 4.4, "贴墙停住 x=" + cs.x.toFixed(3));
  assert(cs.z > 8, "沿墙滑动 z=" + cs.z.toFixed(2));
  assert(C.sync.stats.maxError < 0.05, "预测与服务器一致，峰值误差 " + C.sync.stats.maxError.toFixed(4) + " < 0.05（不用世界几何会>1）");
  console.log(`4) 碰撞预测一致 OK: 贴墙 x=${cs.x.toFixed(3)}，沿墙 z=${cs.z.toFixed(1)}，预测峰值误差 ${C.sync.stats.maxError.toFixed(4)}`);

  // ========== 5) kill -9 再启动，账号、存档、房间位置都还在 ==========
  A.sync.setAxes(0, 0, 0); await sleep(1600); // 等检查点追上最后的位置，janitor 一秒跑一次
  const posA = A.sync.self(); A.stop(); C.stop();
  await sleep(100);
  srv.p.kill("SIGKILL"); await new Promise(r => srv.p.once("exit", r));
  srv = await start(common);
  const tok2 = (await (await post(srv.http, "/api/login", { name: "alice", password: "correct horse" })).json()).token;
  assert(tok2, "重启后账号仍在（FileStore）");
  assert.strictEqual(await (await fetch(srv.http + "/api/save/slot1", { headers: { Authorization: "Bearer " + tok2 } })).text(), "level=7", "存档仍在");
  const A2 = player(srv.ws, { token: tok2 });
  await A2.until(() => A2.sync.self() && A2.sync.entityId, 4000, "A2 入房");
  assert(A2.sync.resumed, "房间被检查点恢复，A 以原身份回来");
  const pos2 = A2.sync.self(); assert(Math.hypot(pos2.x - posA.x, pos2.z - posA.z) < 0.5, `位置来自检查点: (${posA.x.toFixed(2)},${posA.z.toFixed(2)}) → (${pos2.x.toFixed(2)},${pos2.z.toFixed(2)})`);
  console.log(`5) kill -9 后恢复 OK: 账号/存档保留，房间从检查点恢复，A 回到 (${pos2.x.toFixed(2)}, ${pos2.z.toFixed(2)})`);
  A2.stop();

  // ========== 6) 匿名玩家靠 resume 令牌（没开账号的服务） ==========
  const open = await start(["-demo-walls"]);
  const anon = player(open.ws, { room: "anon" });
  await anon.until(() => anon.sync.self() && anon.sync.resumeToken, 4000, "匿名入房");
  const aid = anon.sync.entityId; anon.sync.setAxes(1, 0, 0); await sleep(400); anon.sync.setAxes(0, 0, 0); await sleep(300);
  const ap = anon.sync.self(); anon.net.ws.close();
  await anon.until(() => anon.net.reconnects >= 1 && anon.sync.resumed, 5000, "匿名重连恢复");
  assert.strictEqual(anon.sync.entityId, aid, "匿名凭 resume 令牌恢复同一实体");
  assert(Math.abs(anon.sync.self().x - ap.x) < 0.3, "匿名位置连续");
  anon.stop();
  console.log(`6) 匿名 resume 令牌 OK: 同一实体 #${aid}`);

  // ========== 7) 双节点路由 ==========
  const p1 = nextPort++, p2 = nextPort++, list = `n1=ws://127.0.0.1:${p1}/ws,n2=ws://127.0.0.1:${p2}/ws`;
  const n1 = await start(["-node", "n1", "-nodes", list], p1), n2 = await start(["-node", "n2", "-nodes", list], p2);
  let room2 = null;
  for (let i = 0; i < 50 && !room2; i++) { const r = await (await fetch(n1.http + "/api/route?room=r" + i)).json(); if (r.node === "n2") room2 = { name: "r" + i, ws: r.ws }; }
  assert(room2, "应能找到归 n2 的房间");
  assert.strictEqual((await (await fetch(n2.http + "/api/route?room=" + room2.name)).json()).node, "n2", "两个节点对属主的判断一致");
  const wrong = await fetch(n1.http + "/ws?room=" + room2.name); const wj = await wrong.json();
  assert(wrong.status === 421 && wj.node === "n2" && wj.ws === room2.ws, "连到非属主节点 → 421 并指明属主: " + JSON.stringify(wj));
  const routed = Net.connect(async () => (await (await fetch(n1.http + "/api/route?room=" + room2.name)).json()).ws, { reconnect: true, pingEvery: 50, onMessage: (l, pl) => rs.handle(pl) });
  const rs = new S.Sync(routed, { room: room2.name });
  const t0 = performance.now(); while (!(rs.self() && rs.entityId) && performance.now() - t0 < 4000) await sleep(20);
  assert(rs.self() && rs.entityId, "先问路由再直连属主节点，成功入房");
  routed.close();
  // 握手的房间和连接绑的对不上，应该被拒
  const mism = Net.connect(room2.ws, { pingEvery: 50, onMessage: (l, pl) => ms.handle(pl) });
  const ms = new S.Sync(mism, { room: "not-the-bound-room" });
  const t1 = performance.now(); while (!ms.lastError && performance.now() - t1 < 3000) await sleep(20);
  assert(ms.lastError && !ms.self(), "握手房间与绑定房间不符应被拒: " + ms.lastError);
  mism.close();
  console.log(`7) 双节点路由 OK: ${room2.name} → n2；错连得 421；握手与绑定房间不符被拒`);

  procs.forEach(p => p.kill());
  console.log("ALL INFRA OK"); process.exit(0);
})().catch(e => { console.error("FAIL:", e.stack || e.message); procs.forEach(p => p.kill("SIGKILL")); process.exit(1); });
