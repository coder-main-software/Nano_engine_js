// Go 服务端和 JS 客户端互通，顺带测 FEC 丢包恢复。用法：node interop.test.js ws://127.0.0.1:18080/ws
const assert = require("assert");
const Net = require("./nano-net.js");
const url = process.argv[2];
const sleep = ms => new Promise(r => setTimeout(r, ms));
const env = (kind, slot, body) => { const b = new Uint8Array(3 + body.length); b[0] = kind; b[1] = slot & 255; b[2] = slot >> 8; b.set(body, 3); return b; };
// 真实大小的 40 字节变换：位置 (x,0,0)、单位四元数、缩放 1。x 用来记是第几次写的
const xform = x => { const f = new Float32Array([x, 0, 0, 0, 0, 0, 1, 1, 1, 1]); return new Uint8Array(f.buffer); };
const xOf = u => new Float32Array(u.slice(0, 4).buffer)[0];
const txt = s => new TextEncoder().encode(s), str = u => new TextDecoder().decode(u);

(async () => {
  // 1) 纯 JS：随便丢哪一帧都能补回来
  for (let drop = 0; drop < 4; drop++) {
    const enc = new Net.FecEncoder(4), dec = new Net.FecDecoder(4), got = [];
    const jb = new Net.JitterBuffer({ min: 1, max: 10, base: 1, frameDur: 1 });
    const wire = [];
    for (let i = 0; i < 4; i++) {
      const p = txt("x".repeat(i * 7 + 1) + i), r = enc.add(p);
      wire.push({ type: 0, seq: i, group: r.group, index: r.index, payload: p, lane: 1 });
      if (r.parity) wire.push({ type: 1, seq: i, group: r.group, index: r.index, payload: r.parity, lane: 1 });
    }
    wire.forEach((f, i) => {
      if (i === drop) return;
      if (f.type === 0) { jb.insert({ seq: f.seq, index: f.index, payload: f.payload }); const r = dec.put(f.group, f.index, f.payload, false); if (r) jb.insert({ seq: f.seq - f.index + r.missing, index: r.missing, payload: r.payload }); }
      else { const r = dec.put(f.group, f.index, f.payload, true); if (r) jb.insert({ seq: f.seq - 3 + r.missing, index: r.missing, payload: r.payload }); }
      for (let o; (o = jb.pop()); ) got.push(str(o.payload));
    });
    assert.deepStrictEqual(got, [0, 1, 2, 3].map(i => "x".repeat(i * 7 + 1) + i), "FEC drop=" + drop);
  }
  console.log("JS FEC 丢任一帧可恢复: OK");

  // 2) 和 Go 服务端对跑
  const mk = () => { const c = { ev: [], st: [] }; c.net = Net.connect(url, { pingEvery: 50, onMessage: (lane, p) => { const k = p[0]; if (k === 3) c.id = p[3] | p[4] << 8; else if (k === 2) c.ev.push(str(p.subarray(3))); else if (k === 1) c.st.push({ slot: p[1] | p[2] << 8, v: xOf(p.subarray(3)) }); } }); return c; };
  const a = mk(), b = mk();
  await sleep(300);
  a.net.send(Net.Lane.Control, 0, env(3, 0, new Uint8Array(0)));
  b.net.send(Net.Lane.Control, 0, env(3, 0, new Uint8Array(0)));
  for (let i = 0; i < 30; i++) a.net.send(Net.Lane.Control, 0, env(2, 0, txt("e" + i)));
  // 同一槽位写 100 次，只有最后那个该到；另一个槽位互不影响
  for (let i = 0; i < 100; i++) a.net.send(Net.Lane.State, 7, env(1, 7, xform(i)));
  a.net.send(Net.Lane.State, 9, env(1, 9, xform(42)));
  await sleep(1200);
  assert(a.id && b.id && a.id !== b.id, "hello 分配了不同 id");
  assert.deepStrictEqual(b.ev, Array.from({ length: 30 }, (_, i) => "e" + i), "可靠车道有序无丢失");
  const s7 = b.st.filter(x => x.slot === 7), s9 = b.st.filter(x => x.slot === 9);
  assert(s7.length >= 1 && s7.length < 100 && s7[s7.length - 1].v === 99, "状态车道最新值覆盖，末值=99，收到 " + s7.length + " 条");
  assert(s9.length === 1 && s9[0].v === 42, "不同槽位互不覆盖");
  assert(a.ev.length === 0 && a.st.length === 0, "发送者不回显");
  const st = a.net.stats;
  assert(st.srtt > 0 && st.srtt < 500, "RTT 已测得: " + st.srtt.toFixed(2) + "ms");
  console.log(`Go↔JS 互通: OK  (RTT=${st.srtt.toFixed(2)}ms jitter=${st.jitter.toFixed(2)}ms target=${st.target.toFixed(1)}ms 状态帧 100→${s7.length})`);
  a.net.close(); b.net.close();
})().catch(e => { console.error("FAIL:", e.message); process.exit(1); });
