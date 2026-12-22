// 展厅的端到端测试：真的构建产物、真的 Go 服务、几个访客，再加几个想作弊的 (¬_¬) 最后用 jsdom + 假引擎过一遍胶水层
// 用法：node exhibit.e2e.test.js <nano-server>
const assert = require("assert"), fs = require("fs"), os = require("os"), path = require("path"), { spawn } = require("child_process");
const { JSDOM } = require(path.join(__dirname, "../../web/node_modules/jsdom")); // jsdom 装在 web/ 里（run-tests.sh 会装）
const W = p => path.join(__dirname, "../../web", p);
const Net = require(W("nano-net.js")), S = require(W("nano-sync.js")), Collide = require(W("nano-collide.js")), Assets = require(W("nano-assets.js")), Pace = require(W("nano-pace.js"));
const { parseGLB } = require(W("nano-pack.js")), Core = require("./exhibit-core.js"), Exhibit = require("./exhibit.js"), { run: buildHall } = require("../build.js");
const sleep = ms => new Promise(r => setTimeout(r, ms));
const until = async (cond, ms = 5000, what = "条件") => { const t = performance.now(); while (performance.now() - t < ms) { if (cond()) return; await sleep(15); } throw new Error("等待超时: " + what); };

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "hall-")), dist = path.join(tmp, "dist");
const b = buildHall({ out: dist }); assert(b.ok, "构建应成功: " + JSON.stringify(b.report.errors));
const hallJson = JSON.parse(fs.readFileSync(path.join(dist, "hall.json"), "utf8")), hall = Core.parseHall(hallJson);

function startServer() {
  const port = 20000 + Math.floor(Math.random() * 800);
  const p = spawn(process.argv[2], ["-addr", "127.0.0.1:" + port, "-static", dist, "-world", path.join(dist, "hall.json"), "-token-key", "hall-secret", "-data", path.join(tmp, "db.log")], { stdio: ["ignore", "ignore", "pipe"] });
  return new Promise((res, rej) => { let buf = ""; p.stderr.on("data", d => { buf += d; if (buf.includes("listening")) res({ p, port, http: `http://127.0.0.1:${port}`, ws: `ws://127.0.0.1:${port}/ws` }); });
    p.on("exit", c => rej(new Error("server exited " + c + "\n" + buf))); setTimeout(() => rej(new Error("server timeout\n" + buf)), 6000); });
}
const post = (srv, p, body) => fetch(srv.http + p, { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(body) });
// 账号接口按 IP 限速（每秒 1 次，攒到 5 次），撞上 429 就像正常客户端那样等等再试
const withRetry = async f => { for (let i = 0; i < 12; i++) { const r = await f(); if (r.status !== 429) return r; await sleep(1100); } throw new Error("一直被限速"); };
const login = async (srv, name) => { await withRetry(() => post(srv, "/api/register", { name, password: name + "-password" })); const r = await withRetry(() => post(srv, "/api/login", { name, password: name + "-password" })); return (await r.json()).token; };

// 没有 DOM 的访客，只有 Net、Sync 和聊天
function visitor(srv, token, { cheat = {} } = {}) {
  const v = { chats: [], token };
  v.net = Net.connect(() => `${srv.ws}?room=hall&token=${token}`, { reconnect: true, pingEvery: 50, onMessage: (l, p) => { if (v.sync.handle(p)) return; const m = Core.chat.decode(p); if (m) v.chats.push(m); } });
  v.sync = new S.Sync(v.net, { room: "hall", planar: cheat.planar !== undefined ? cheat.planar : hall.planar, world: cheat.noWorld ? null : Core.worldOf(hall, Collide), radius: hall.radius, bounds: hall.bounds });
  let last = performance.now(); v.timer = setInterval(() => { const n = performance.now(); v.sync.update((n - last) / 1000); last = n; }, 16);
  v.say = t => { const m = Core.chat.encode(t); if (m) v.net.send(Net.Lane.Control, 0, m); };
  v.stop = () => { clearInterval(v.timer); return v.sync.leave(); };
  return v;
}

(async () => {
  const srv = await startServer(), procs = [srv.p];
  try {
    const aliceTok = await login(srv, "alice"), bobTok = await login(srv, "bob");
    const A = visitor(srv, aliceTok), B = visitor(srv, bobTok);
    await until(() => A.sync.self() && B.sync.self() && A.sync.remote.size === 1 && B.sync.remote.size === 1, 5000, "两人入厅并互相可见");
    const sp = A.sync.self(); assert(Math.abs(sp.x - hall.spawn[0]) < 1e-3 && Math.abs(sp.z - hall.spawn[2]) < 1e-3 && Math.abs(sp.y - hall.spawn[1]) < 1e-3, "出生在 hall.json 的 spawn");
    console.log("1) 入厅 OK: 出生点来自同一份 hall.json，两位访客互相可见");

    // 聊天：名字和 id 由服务器盖章，内容要过滤和限速
    A.say("你好，展厅！"); await until(() => B.chats.length === 1 && A.chats.length === 1, 3000, "聊天送达（含发送者自己）");
    assert.deepStrictEqual(B.chats[0], { id: A.sync.entityId, name: "alice", text: "你好，展厅！" }, "名字/实体 id 由服务器写入");
    const raw = new Uint8Array(3 + 4); raw[0] = 8; raw.set(new TextEncoder().encode("a\u0000b!"), 3); A.net.send(Net.Lane.Control, 0, raw); // 绕开客户端检查，硬塞控制字符
    const rlo = new Uint8Array([8, 0, 0, ...new TextEncoder().encode("abc\u202edef")]); A.net.send(Net.Lane.Control, 0, rlo);
    const html = Core.chat.encode('<img src=x onerror="alert(1)">'); A.net.send(Net.Lane.Control, 0, html);
    await until(() => B.chats.length === 2, 3000, "HTML 文本照常送达"); await sleep(200);
    assert.strictEqual(B.chats.length, 2, "控制字符/双向覆盖字符的消息被服务器丢弃: " + JSON.stringify(B.chats.map(m => m.text)));
    assert.strictEqual(B.chats[1].text, '<img src=x onerror="alert(1)">', "服务器不改写文本；防 XSS 靠客户端 textContent");
    for (let i = 0; i < 20; i++) B.say("flood " + i); await sleep(600);
    const got = A.chats.filter(m => m.text.startsWith("flood")).length; assert(got >= 1 && got <= 8, `聊天洪泛被限速: 20 条只送达 ${got} 条`);
    console.log(`2) 聊天 OK: 服务器盖章不可冒充，控制字符/双向覆盖被拒，洪泛被限速(${got}/20)`);

    // 作弊 1：想飞。客户端不开 planar，发 ay=1
    const FLY = visitor(srv, await login(srv, "carol"), { cheat: { planar: false } });
    await until(() => FLY.sync.self(), 3000, "carol 入厅");
    FLY.sync.setAxes(0, 1, 0); await sleep(1000); FLY.sync.setAxes(0, 0, 0); await sleep(500);
    const seenFly = A.sync.sample(FLY.sync.entityId);
    assert(Math.abs(seenFly.y - hall.spawn[1]) < 1e-3, `别人看到的 carol 仍在地面 y=${seenFly.y}（客户端想飞到 ${(FLY.sync.stats.inputsSent * 0.2).toFixed(0)} 高）`);
    assert(Math.abs(FLY.sync.self().y - hall.spawn[1]) < 0.05, "carol 本地也被纠正回地面: y=" + FLY.sync.self().y.toFixed(2));
    // 作弊 2：穿墙。客户端干脆不装碰撞，朝东墙 (x=12) 猛冲
    const GHOST = visitor(srv, await login(srv, "dave"), { cheat: { noWorld: true } });
    await until(() => GHOST.sync.self(), 3000, "dave 入厅");
    GHOST.sync.setAxes(1, 0, 0); await sleep(3500); GHOST.sync.setAxes(0, 0, 0); await sleep(600); // 6 u/s 跑 3.5 秒有 21 左右，离东墙才 12
    const seenGhost = A.sync.sample(GHOST.sync.entityId);
    assert(seenGhost.x <= 11.5 + 0.02, `服务器把穿墙者挡在墙内: 别人看到 x=${seenGhost.x.toFixed(2)}（墙面 12，半径 0.5）`);
    assert(Math.abs(GHOST.sync.self().x - seenGhost.x) < 0.2, "穿墙者最终被拉回服务器位置: " + GHOST.sync.self().x.toFixed(2));
    console.log(`3) 作弊 OK: 飞行被服务器忽略 (y=${seenFly.y.toFixed(2)})；无碰撞几何的客户端穿不过墙 (x=${seenGhost.x.toFixed(2)})`);
    await FLY.stop(); await GHOST.stop();

    // 老实玩家去看立方体：会被展台挡住，同时进到讲解范围
    const cube = hall.exhibits.find(e => e.id === "cube");
    B.sync.setAxes(-1, 0, 0); await sleep(1100); B.sync.setAxes(0, 0, -1); await sleep(4200); B.sync.setAxes(0, 0, 0); await sleep(600); // 先向西，再向北
    const bs = B.sync.self(), near = Core.nearestExhibit(hall, [bs.x, bs.y, bs.z]);
    assert(near && near.exhibit.id === "cube", `走到了立方体的讲解范围: (${bs.x.toFixed(2)}, ${bs.z.toFixed(2)}) → ${near && near.exhibit.id}`);
    assert(Math.hypot(bs.x - cube.anchor[0], bs.z - cube.anchor[2]) >= 1.49, "展台把玩家挡在外面");
    assert(B.sync.stats.maxError < 0.05, "有碰撞几何的诚实客户端预测与服务器一致（无橡皮筋）: " + B.sync.stats.maxError.toFixed(4));
    console.log(`4) 诚实玩家 OK: 走到「立方体」讲解范围，展台挡住，预测峰值误差 ${B.sync.stats.maxError.toFixed(4)}`);

    // 收藏存在账号里，换个会话还在，别的用户看不到
    const favB = new Core.Favorites({ base: srv.http, token: bobTok }); await favB.load(); assert.strictEqual(await favB.toggle("cube"), true); await favB.toggle("gem");
    const favB2 = new Core.Favorites({ base: srv.http, token: bobTok }); assert.deepStrictEqual(await favB2.load(), ["cube", "gem"], "另一个会话读回收藏");
    assert.deepStrictEqual(await new Core.Favorites({ base: srv.http, token: aliceTok }).load(), [], "alice 看不到 bob 的收藏");
    await Promise.all([favB.toggle("pyramid"), favB2.toggle("cube")]); // 两个会话一起改，两边的都不能丢
    assert.deepStrictEqual(await new Core.Favorites({ base: srv.http, token: bobTok }).load(), ["gem", "pyramid"], "并发修改不丢失");
    console.log("5) 收藏 OK: 账号存档、用户隔离、并发修改不丢失");
    await A.stop(); await B.stop();

    // 胶水层：jsdom + 假引擎，喂真的构建产物
    const dom = new JSDOM(`<canvas id=c></canvas><div id=status></div><div id=visitors></div><div id=info hidden><h2 id=title></h2><p id=desc></p><button id=fav hidden></button></div><div id=chatlog></div><input id=chatinput>`);
    const doc = dom.window.document, $ = id => doc.getElementById(id);
    class Node { constructor(n) { this.name = n; this.position = { data: new Float32Array(3), set(x, y, z) { this.data.set([x, y, z]); } }; this.rotation = { data: new Float32Array([0, 0, 0, 1]), setFromEuler() {} }; this.children = []; this.parent = null; }
      add(c) { this.children.push(c); c.parent = this; } remove(c) { const i = this.children.indexOf(c); if (i >= 0) this.children.splice(i, 1); c.parent = null; } }
    const loaded = [];
    const N = { App: class { constructor(canvas, o) { this.scene = new Node("scene"); this.camera = { log: [], setPosition(...a) { this.pos = a; }, lookAtXYZ(...a) { this.look = a; } }; this.renderer = { shadows: false };
        this.updaters = []; this.gl = {}; this.maxDPR = 2; this.fps = 60; this.running = false; }
      onUpdate(f) { this.updaters.push(f); } render() {} start() { this.running = true; this._t = setInterval(() => { for (const f of this.updaters) f(0.016, 0); this.render(); }, 16); } stop() { this.running = false; clearInterval(this._t); } },
      Mesh: class extends Node { constructor(g, m) { super("mesh"); this.geometry = g; this.material = m; } },
      createCube: (x, y, z) => ({ kind: "cube", x, y, z }), createPlane: (w, d) => ({ kind: "plane", w, d }), PBRMaterial: class { constructor(o) { Object.assign(this, o); } },
      DirectionalLight: class extends Node { constructor() { super("sun"); this.shadow = {}; } setRotationEuler() {} }, AmbientLight: class extends Node { constructor() { super("amb"); } },
      loadGLTF: async (gl, url) => { const bytes = Buffer.from(await (await fetch(url)).arrayBuffer()); const { json } = parseGLB(bytes); loaded.push({ bytes, json }); const n = new Node(json.nodes[0].name); return n; } };
    const mkUI = () => ({ status: $("status"), visitors: $("visitors"), info: $("info"), title: $("title"), desc: $("desc"), fav: $("fav"), chatLog: $("chatlog"), chatInput: $("chatinput") });
    let axes = [0, 0, 0];
    const start = tok => Exhibit.startExhibit({ canvas: $("c"), ui: mkUI(), document: doc, manifestUrl: srv.http + "/assets/manifest.json", wsBase: srv.ws, room: "hall2", token: tok, apiBase: srv.http, cache: false, input: () => axes },
      { N, Net, Sync: S, Assets, Collide, Pace, Core });
    const ex = await start(bobTok);
    await ex.loading; assert.deepStrictEqual(ex.state().failed, [], "无加载失败"); assert.strictEqual(loaded.length, 3, "3 件展品都经校验后交给了引擎");
    for (const l of loaded) { const f = Object.values(JSON.parse(fs.readFileSync(path.join(dist, "assets/manifest.json"), "utf8")).files).find(r => fs.readFileSync(path.join(dist, "assets", r.url)).equals(l.bytes)); assert(f, "引擎拿到的字节与发布产物逐字节一致"); }
    const node = n => ex.app.scene.children.filter(c => c.name === n).length;
    assert.strictEqual(ex.app.scene.children.filter(c => c.geometry && c.geometry.kind === "cube").length >= hall.solids.length, true, "墙/柱/展台来自 hall.solids");
    assert.deepStrictEqual(Array.from(ex.state().exhibits).sort(), ["cube", "gem", "pyramid"]);
    await until(() => ex.sync.self(), 4000, "进厅"); await until(() => ex.app.camera.pos, 2000, "相机被设置");
    const cam0 = ex.app.camera.pos; assert(cam0 && Math.abs(cam0[0] - hall.spawn[0]) < 0.5 && cam0[1] > hall.spawn[1] + 5, "相机跟随自己（在身后上方）: " + cam0);
    // 走到立方体旁边，面板弹出来，标题和说明走 textContent
    axes = [-1, 0, 0]; await sleep(1100); axes = [0, 0, -1]; await sleep(4200); axes = [0, 0, 0]; await until(() => ex.state().nearest === "cube", 3000, "进入立方体讲解范围");
    assert.strictEqual($("info").hidden, false); assert.strictEqual($("title").textContent, "立方体"); assert.match($("desc").textContent, /六个面/);
    assert.match($("fav").textContent, /☆/, "bob 的收藏此时是 gem,pyramid，立方体应显示未收藏");
    $("fav").click(); await until(() => /★ 已收藏/.test($("fav").textContent), 3000, "点击收藏");
    assert.deepStrictEqual(await new Core.Favorites({ base: srv.http, token: bobTok }).load(), ["cube", "gem", "pyramid"], "点击收藏已持久化到服务器");
    $("fav").click(); await until(() => /☆/.test($("fav").textContent), 3000, "再点取消收藏");
    assert.deepStrictEqual(await new Core.Favorites({ base: srv.http, token: bobTok }).load(), ["gem", "pyramid"], "取消收藏同样持久化");
    // 收到的聊天也是 textContent，塞 HTML 进来不会被解析
    const other = visitor(srv, aliceTok); other.sync.room = "hall2"; other.sync.hello(); await until(() => ex.sync.remote.size >= 1, 4000, "另一位访客进入 hall2");
    other.say('<img src=x onerror="alert(1)">'); await until(() => $("chatlog").children.length >= 1, 3000, "收到聊天");
    assert.strictEqual($("chatlog").querySelector("img"), null, "聊天内容不能被当作 HTML"); assert.match($("chatlog").textContent, /alice: <img src=x/);
    $("chatinput").value = "我也来了"; $("chatinput").dispatchEvent(new dom.window.KeyboardEvent("keydown", { key: "Enter" })); await until(() => other.chats.some(m => m.text === "我也来了"), 3000, "输入框发出的聊天");
    assert.strictEqual($("chatinput").value, "", "发送后清空输入框"); assert.strictEqual($("visitors").textContent, "2");
    await other.stop(); await ex.dispose(); assert.strictEqual(ex.app.running, false);
    console.log("6) 胶水层 OK: 引擎拿到的是校验过的字节、相机跟随、讲解面板、收藏持久化、聊天不当作 HTML、访客数、销毁");

    // 有人改了 hall.json 或模型文件：加载器要拒绝，还得说清楚为什么
    const man = JSON.parse(fs.readFileSync(path.join(dist, "assets/manifest.json"), "utf8")).files;
    const tamper = rel => { const f = path.join(dist, "assets", rel); for (const e of [".br", ".gz"]) fs.rmSync(f + e, { force: true }); const o = fs.readFileSync(f), x = Buffer.from(o); x[x.length - 2] ^= 0x55; fs.writeFileSync(f, x); return () => fs.writeFileSync(f, o); };
    let restore = tamper(path.relative(path.join(dist, "assets"), path.join(dist, "assets", man["models/pyramid.glb"].url)));
    loaded.length = 0; const exModel = await start(bobTok); await exModel.loading;
    assert.deepStrictEqual(exModel.state().failed.map(f => f.id), ["pyramid"], "只有被篡改的展品加载失败，其余正常"); assert.match($("status").textContent, /完整性校验失败/);
    assert.strictEqual(loaded.length, 2, "被篡改的模型没有交给引擎"); await exModel.dispose(); restore();
    restore = tamper(man["hall.json"].url);
    await assert.rejects(start(bobTok), /IntegrityError|完整性|SHA-256/); assert.match($("status").textContent, /完整性校验失败.*hall\.json/); restore();
    console.log("7) 篡改检测 OK: 改动的模型只影响自己并给出提示；改动的 hall.json 让整个展厅拒绝启动");
    console.log("EXHIBIT E2E OK");
  } finally { procs.forEach(p => p.kill()); }
  process.exit(0);
})().catch(e => { console.error("FAIL:", e.stack || e.message); process.exit(1); });
