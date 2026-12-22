// 真 Go 服务 (Room + Guard) 对 nano-net + nano-sync。用法：node sync.test.js ws://127.0.0.1:PORT/ws
const assert = require("assert"), Net = require("./nano-net.js"), S = require("./nano-sync.js");
const url = process.argv[2], sleep = ms => new Promise(r => setTimeout(r, ms));

const ROOM = "sync-" + Math.random().toString(36).slice(2, 8); // 单开一个房间，免得别的测试留下的实体捣乱
function player(name) {
  const p = { name, net: null, sync: null, closed: false };
  p.net = Net.connect(url, { pingEvery: 50, onMessage: (lane, pl) => p.sync && p.sync.handle(pl) });
  p.net.ws.addEventListener("close", () => p.closed = true);
  p.sync = new S.Sync(p.net, { interpDelayMs: 100, room: ROOM });
  // 模拟真的帧循环，60Hz 上下
  let last = performance.now();
  p.timer = setInterval(() => { const n = performance.now(); p.sync.update((n - last) / 1000); last = n; }, 16);
  p.stop = () => { clearInterval(p.timer); p.net.close(); };
  return p;
}
const hello = p => p.sync.hello();

(async () => {
  const A = player("honest"), B = player("observer"), C = player("cheater");
  await sleep(700); // 连上后 Sync 自己会握手
  assert(A.sync.self() && B.sync.self() && C.sync.self(), "三人都收到了自己的初始状态");
  assert(A.sync.selfId && A.sync.selfId !== B.sync.selfId, "各自有不同的实体 id");
  assert(B.sync.remotes().length === 2, "B 看得到另外两人: " + B.sync.remotes().length);

  // 1) 老实走 1 秒，B 看 A 的轨迹要顺、单调、不瞬移
  const x0 = A.sync.self().x; const track = []; let maxJump = 0, prev = null;
  A.sync.setAxes(1, 0, 0);
  const sampler = setInterval(() => { const s = B.sync.sample(A.sync.selfId); if (!s) return; track.push(s.x); if (prev !== null) maxJump = Math.max(maxJump, Math.abs(s.x - prev)); prev = s.x; }, 16);
  await sleep(1000); A.sync.setAxes(0, 0, 0); await sleep(600); clearInterval(sampler);
  const server = A.sync.self(), seenByB = B.sync.sample(A.sync.selfId);
  assert(server.x - x0 > 4.5 && server.x - x0 < 7, "A 约走 6 单位: " + (server.x - x0).toFixed(2));
  assert(Math.abs(server.x - seenByB.x) < 0.05, `静止后 A 的预测位置 == B 看到的服务器位置: ${server.x.toFixed(3)} vs ${seenByB.x.toFixed(3)}`);
  assert(maxJump < 0.35, "B 看到的 A 轨迹平滑，最大单帧跳变 " + maxJump.toFixed(3) + " < 0.35（6u/s×16ms≈0.1）");
  for (let i = 1; i < track.length; i++) assert(track[i] >= track[i - 1] - 1e-6, "轨迹单调不回退");
  assert(A.sync.stats.snaps === 0, "诚实客户端的预测不应被吸附/回滚");
  console.log(`1) 预测+插值 OK: A 走了 ${(server.x - x0).toFixed(2)}，B 视角最大跳变 ${maxJump.toFixed(3)}，预测误差峰值未触发吸附`);

  // 2) 作弊：C 每个步长发 4 条输入（4 倍速），本地也按 4 倍预测
  // 服务器上任意 1 秒内的位移不超过 speed × 时间 + 攒的额度（2 步 = 0.4）。队列里囤的只会晚点走完，快不了
  const cx0 = C.sync.self().x; C.sync.setAxes(1, 0, 0);
  const realStep = C.sync.fixedStep.bind(C.sync); C.sync.fixedStep = () => { for (let i = 0; i < 4; i++) realStep(); };
  const obs = []; const t0 = performance.now();
  const watch = setInterval(() => { const s = B.sync.sample(C.sync.selfId); if (s) obs.push([(performance.now() - t0) / 1000, s.x]); }, 25);
  const sent0 = C.sync.stats.inputsSent;
  await sleep(1000); const wanted = (C.sync.stats.inputsSent - sent0) * 0.2; // 作弊那一秒发了多少输入 × 每步 0.2
  C.sync.fixedStep = realStep; C.sync.setAxes(0, 0, 0); await sleep(1000); clearInterval(watch);
  let maxSpeed = 0;
  for (let i = 0; i < obs.length; i++) for (let j = i + 1; j < obs.length; j++) {
    const dt = obs[j][0] - obs[i][0]; if (dt < 1.0) continue; if (dt > 1.1) break;
    maxSpeed = Math.max(maxSpeed, (obs[j][1] - obs[i][1]) / dt);
  }
  const cs = C.sync.self(), srvView = B.sync.sample(C.sync.selfId);
  assert(maxSpeed <= 6.8, "服务器侧任意 1s 窗口速度 ≤ 6.8（6 + 积蓄 0.4 + 采样误差），实际最大 " + maxSpeed.toFixed(2) + " u/s（作弊者想要 24 u/s）");
  assert(srvView.x - cx0 < wanted / 2, `实际位移 ${(srvView.x - cx0).toFixed(2)} 远小于它想要的 ${wanted.toFixed(1)}`);
  assert(Math.abs(cs.x - srvView.x) < 0.1, "作弊者最终被拉回服务器位置: 本地 " + cs.x.toFixed(2) + " vs 服务器 " + srvView.x.toFixed(2));
  assert(C.sync.stats.maxError > 1, "作弊者被服务器大幅纠正过（峰值误差 " + C.sync.stats.maxError.toFixed(2) + "）");
  assert(!C.closed, "只是多发了输入而未违反速率上限，不会被踢");
  console.log(`2) 防加速 OK: 作弊者想走 ${wanted.toFixed(1)}，服务器端最大速度 ${maxSpeed.toFixed(2)} u/s，实际位移 ${(srvView.x - cx0).toFixed(2)}，被拉回（峰值误差 ${C.sync.stats.maxError.toFixed(1)}，吸附 ${C.sync.stats.snaps} 次）`);

  // 3) NaN 输入被反作弊扔掉，连接不断，之后还能正常动
  const bad = new Uint8Array(3 + 20); bad[0] = 4; new DataView(bad.buffer).setUint32(3, 9999, true); new DataView(bad.buffer).setFloat32(3 + 4, NaN, true);
  B.net.send(Net.Lane.Input, 0, bad); await sleep(150);
  assert(!B.closed, "偶发非法输入不应踢人");
  const bx = B.sync.self().x; B.sync.setAxes(-1, 0, 0); await sleep(500); B.sync.setAxes(0, 0, 0); await sleep(300);
  assert(B.sync.self().x < bx - 1, "非法输入后仍可正常移动: " + bx.toFixed(2) + " → " + B.sync.self().x.toFixed(2));
  console.log("3) 非法输入被丢弃且不影响后续: OK");

  // 4) 主动离开马上消失；意外断线的实体留着等重连（infra.test.js 里测）
  const aid = A.sync.selfId; clearInterval(A.timer); await A.sync.leave(); await sleep(800);
  assert(!B.sync.remote.has(aid), "A 主动离开后 B 应在 1 秒内收到 despawn");
  const cid = C.sync.selfId; clearInterval(C.timer); C.net.close(); await sleep(800);
  assert(B.sync.remote.has(cid), "C 意外断线：实体保留在房间里等待重连，B 仍能看到");
  console.log("4) 离开 vs 断线 OK: 主动离开立即消失，意外断线保留实体");
  B.stop(); C.stop(); process.exit(0);
})().catch(e => { console.error("FAIL:", e.stack || e.message); process.exit(1); });
