// 真 Go 服务 + 反作弊：脏数据扔掉但不断线，刷包的踢掉，老实人不受影响
const assert = require("assert"), Net = require("./nano-net.js");
const url = process.argv[2], sleep = ms => new Promise(r => setTimeout(r, ms));
const xf = (x, extra = {}) => { const f = new Float32Array([x, 0, 0, 0, 0, 0, 1, 1, 1, 1]); Object.entries(extra).forEach(([i, v]) => f[i] = v);
  const b = new Uint8Array(3 + 40); b[0] = 1; b.set(new Uint8Array(f.buffer), 3); return b; };
const xOf = p => new Float32Array(p.slice(3, 7).buffer)[0];
const ROOM = "abuse-" + Math.random().toString(36).slice(2, 8);
const join = net => net.on("open", () => { const j = new TextEncoder().encode(JSON.stringify({ room: ROOM })); const b = new Uint8Array(3 + j.length); b[0] = 3; b.set(j, 3); net.send(Net.Lane.Control, 0, b); });
(async () => {
  const seen = [], victim = Net.connect(url, { pingEvery: 50, onMessage: (l, p) => { if (p[0] === 1) seen.push(xOf(p)); } });
  const cheat = Net.connect(url, { pingEvery: 50 }); join(victim); join(cheat); let cheatClosed = false; cheat.ws.addEventListener("close", () => cheatClosed = true);
  const flood = Net.connect(url, { pingEvery: 50 }); let floodClosed = false; flood.ws.addEventListener("close", () => floodClosed = true);
  await sleep(300);
  // 依次发 合法、NaN、瞬移、越界、非单位四元数、合法。只有两条合法的能到，连接还在
  cheat.send(Net.Lane.State, 1, xf(1)); await sleep(30);
  cheat.send(Net.Lane.State, 1, xf(NaN)); await sleep(30);
  cheat.send(Net.Lane.State, 1, xf(5000)); await sleep(30);
  cheat.send(Net.Lane.State, 1, xf(2e4)); await sleep(30);
  cheat.send(Net.Lane.State, 1, xf(1.1, { 6: 3 })); await sleep(30); // quat.w=3
  cheat.send(Net.Lane.State, 1, xf(1.5)); await sleep(300);
  assert.deepStrictEqual(seen.map(x => +x.toFixed(2)), [1, 1.5], "非法数据被丢弃，合法数据到达: " + seen);
  assert(!cheatClosed, "偶发违规（总分<100）不应被踢");
  // 狂刷畸形帧，踢
  for (let i = 0; i < 60; i++) flood.send(Net.Lane.Control, 0, new Uint8Array([1]));
  for (let i = 0; i < 40 && !floodClosed; i++) await sleep(50);
  assert(floodClosed, "洪泛者应被服务端断开");
  assert(victim.open, "无关客户端不受影响");
  console.log("反作弊端到端: OK  (到达=" + seen + ", 洪泛者已踢出)");
  victim.close(); cheat.close(); process.exit(0);
})().catch(e => { console.error("FAIL:", e.stack || e.message); process.exit(1); });
