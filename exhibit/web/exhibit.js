/*! 多人在线 3D 展厅。这层很薄，就是把引擎、资源校验、联机同步和展厅逻辑串起来 (｡•̀ᴗ-)✧
 *
 *   const ex = await startExhibit({
 *     canvas, ui: { status, visitors, info, title, desc, fav, chatLog, chatInput },
 *     manifestUrl: "assets/manifest.json",        // nano-pack 打出来的，hall.json 和模型都过 SHA-256
 *     wsBase: "wss://host/ws", room: "lobby",     // 服务器要用同一份 hall.json 启动：-world assets/hall.json
 *     apiBase: "", token: "",                     // 有 token 收藏进账号，没有就只管这一次
 *   });
 *   ex.dispose();
 *
 * N/Net/Sync/Assets/Collide/Pace/Core 都能从第二个参数塞进来，没有 WebGL 的环境也能测。
 *
 * 注意：直接碰引擎渲染的那些调用（N.App / N.Mesh / N.createCube / N.createPlane / N.PBRMaterial / N.loadGLTF / camera.*）
 * 是照着 Studio 示例抄的，还没在真浏览器里跑过！其它逻辑都在 exhibit-core.js 里，有测试。
 */
(function (root, factory) {
  const api = factory();
  if (typeof module === "object" && module.exports) module.exports = api;
  root.Exhibit = api;
})(typeof globalThis !== "undefined" ? globalThis : this, function () {
  "use strict";
  const MAX_CHAT_LINES = 100;

  function describe(e, Assets) {
    if (Assets && e instanceof Assets.IntegrityError) return `资源完整性校验失败（文件可能被篡改或损坏）: ${e.file}`;
    return e && e.message ? e.message : String(e);
  }

  async function startExhibit(o, deps = {}) {
    const g = typeof globalThis !== "undefined" ? globalThis : window;
    const N = deps.N || g.NANO, Net = deps.Net || g.NanoNet, Sync = deps.Sync || g.NanoSync, AssetsMod = deps.Assets || g.NanoAssets,
      Collide = deps.Collide || g.NanoCollide, Pace = deps.Pace || g.NanoPace, Core = deps.Core || g.ExhibitCore;
    for (const [n, v] of Object.entries({ N, Net, Sync, Assets: AssetsMod, Collide, Pace, Core })) if (!v) throw new Error("缺少依赖: " + n);
    const ui = o.ui || {}, doc = o.document || g.document;
    const setStatus = (t, err) => { if (ui.status) { ui.status.textContent = t; ui.status.dataset.error = err ? "1" : ""; } };
    const cleanups = [];

    // 1. 资源：先拿 manifest，再拿校验过的 hall.json
    setStatus("正在加载展厅…");
    let assets, hall;
    try {
      assets = await AssetsMod.Assets.load(o.manifestUrl, { cache: o.cache });
      hall = Core.parseHall(JSON.parse(new TextDecoder().decode(await assets.bytes("hall.json"))));
      for (const e of hall.exhibits) if (!assets.has(e.model)) throw new Error(`manifest 里没有展品 ${e.id} 的模型 ${e.model}`);
    } catch (e) { setStatus(describe(e, AssetsMod), true); throw e; }

    // 2. 搭场景
    const app = new N.App(o.canvas, { far: 200, renderer: { clearColor: [0.055, 0.07, 0.06, 1] }, onError: err => setStatus(err.message, true) });
    const scene = app.scene, B = hall.bounds;
    const floor = new N.Mesh(N.createPlane(B * 2, B * 2, 1, 1), new N.PBRMaterial({ albedo: 0x6f7a6c, roughness: 0.92 }));
    floor.position.set(0, -0.01, 0); floor.receiveShadow = true; scene.add(floor);
    const solidMat = new N.PBRMaterial({ albedo: 0xb9bfb4, roughness: 0.8 });
    for (const s of hall.solids) { // 墙、柱、展台都用碰撞那份数据画，看到哪堵墙就撞哪堵墙
      const sx = s.max[0] - s.min[0], sy = s.max[1] - s.min[1], sz = s.max[2] - s.min[2];
      const m = new N.Mesh(N.createCube(sx, sy, sz), solidMat);
      m.position.set(s.min[0] + sx / 2, s.min[1] + sy / 2, s.min[2] + sz / 2); m.castShadow = true; m.receiveShadow = true; scene.add(m);
    }
    const sun = new N.DirectionalLight(0xffe6c6, 2.4); sun.castShadow = true; sun.shadow.mapSize = 1024; sun.shadow.extent = 18; sun.shadow.distance = 50;
    sun.setRotationEuler(-0.9, 0.65, 0, "YXZ"); scene.add(sun); scene.add(new N.AmbientLight(0xb6d2c2, 0.72));
    app.renderer.shadows = true;

    // 3. 帧调速，展品模型校验后按远近慢慢加载
    const pace = Pace.attach(app, { targetFps: 60 });
    const exhibitNodes = new Map(), failed = [];
    const loading = hall.exhibits.map(e =>
      assets.request(e.model, { streamer: pace.streamer, center: e.anchor, radius: e.radius })
        .then(async () => { // 这时字节已经校验过、缓存在内存里了，blobUrl 给引擎的就是这一份
          const model = await N.loadGLTF(app.gl, await assets.blobUrl(e.model), {});
          model.position.set(e.anchor[0], e.anchor[1], e.anchor[2]); scene.add(model); exhibitNodes.set(e.id, model);
        })
        .catch(err => { failed.push({ id: e.id, error: describe(err, AssetsMod) }); setStatus(`展品「${e.title}」加载失败: ${describe(err, AssetsMod)}`, true); }));

    // 4. 联机和聊天
    const room = o.room || "lobby", base = o.wsBase;
    const url = () => base + (base.includes("?") ? "&" : "?") + "room=" + encodeURIComponent(room) + (o.token ? "&token=" + encodeURIComponent(o.token) : "");
    const world = Core.worldOf(hall, Collide);
    let sync = null;
    const chatLines = [];
    const addChat = m => {
      if (!ui.chatLog || !doc) return;
      const line = doc.createElement("div");
      line.textContent = (m.name || "访客" + m.id) + ": " + m.text; // 用 textContent，别人发 HTML 也只是一串字
      ui.chatLog.appendChild(line); chatLines.push(line);
      while (chatLines.length > MAX_CHAT_LINES) chatLines.shift().remove();
      ui.chatLog.scrollTop = ui.chatLog.scrollHeight;
    };
    const net = Net.connect(url, { reconnect: true, pingEvery: 200, onMessage: (lane, p) => { if (sync && sync.handle(p)) return; const m = Core.chat.decode(p); if (m) addChat(m); },
      onClose: () => setStatus("连接已断开，正在重连…", true) });
    net.on("open", re => setStatus(re ? "已重新连接" : "已连接"));
    const avatars = new N.PBRMaterial({ albedo: 0xe7a45e, roughness: 0.5 }), mine = new N.PBRMaterial({ albedo: 0x4aa3ff, roughness: 0.5 });
    sync = Sync.attach(app, net, {
      room, planar: !!hall.planar, world, radius: hall.radius, bounds: hall.bounds, input: o.input,
      factory: (id, isSelf) => { const m = new N.Mesh(N.createCube(0.8, 0.8, 0.8), isSelf ? mine : avatars); m.castShadow = true; scene.add(m); return m; },
      removeNode: n => n.parent && n.parent.remove(n),
      onError: msg => setStatus("服务器: " + msg, true)
    });

    // 5. 收藏
    const state = { pos: [0, 0, 0] };
    let curId = null;
    const fav = new Core.Favorites({ base: o.apiBase || "", token: o.token || "", fetch: o.fetch });
    fav.load().then(() => render(true)).catch(e => setStatus("读取收藏失败: " + e.message, true));
    function render(force) {
      const near = Core.nearestExhibit(hall, state.pos), id = near ? near.exhibit.id : null;
      if (id === curId && !force) return; curId = id;
      const ex = near && near.exhibit;
      if (ui.info) ui.info.hidden = !ex;
      if (ex) { if (ui.title) ui.title.textContent = ex.title; if (ui.desc) ui.desc.textContent = ex.desc;
        if (ui.fav) { ui.fav.textContent = fav.has(ex.id) ? "★ 已收藏" : "☆ 收藏"; ui.fav.hidden = false; ui.fav.title = fav.persistent ? "" : "未登录：收藏只在本次会话有效"; } }
    }
    const toggleFav = async () => {
      if (!curId) return;
      try { await fav.toggle(curId); render(true); } catch (e) { setStatus("收藏失败: " + e.message, true); }
    };
    if (ui.fav) { ui.fav.addEventListener("click", toggleFav); cleanups.push(() => ui.fav.removeEventListener("click", toggleFav)); }
    const onKey = e => { if (e.code === "KeyF" && !/^(INPUT|TEXTAREA)$/.test((e.target || {}).tagName || "")) toggleFav(); };
    if (g.addEventListener) { g.addEventListener("keydown", onKey); cleanups.push(() => g.removeEventListener("keydown", onKey)); }

    // 6. 聊天框
    if (ui.chatInput) {
      const onEnter = e => {
        if (e.key !== "Enter") return;
        const bytes = Core.chat.encode(ui.chatInput.value);
        if (bytes && net.open) { net.send(Net.Lane.Control, 0, bytes); ui.chatInput.value = ""; }
      };
      ui.chatInput.addEventListener("keydown", onEnter); cleanups.push(() => ui.chatInput.removeEventListener("keydown", onEnter));
    }

    // 7. 每帧：镜头跟人、讲解面板、在线人数、展品转圈圈
    const rig = Core.cameraRig(); let t = 0;
    app.updaters.push(dt => {
      t += dt; const s = sync.self(); if (!s) return;
      state.pos = [s.x, s.y, s.z];
      const c = rig.step(s, dt); app.camera.setPosition(c.pos[0], c.pos[1], c.pos[2]); app.camera.lookAtXYZ(c.target[0], c.target[1], c.target[2]);
      render(false);
      if (ui.visitors) ui.visitors.textContent = String(1 + sync.remote.size);
      for (const n of exhibitNodes.values()) if (n.rotation && n.rotation.setFromEuler) n.rotation.setFromEuler(0, t * 0.6, 0, "XYZ");
    });
    app.start();
    Promise.all(loading).then(() => { if (!failed.length) setStatus(`展厅就绪：${exhibitNodes.size} 件展品`); });

    return {
      app, sync, net, hall, assets, favorites: fav, pace, loading: Promise.all(loading),
      state: () => ({ nearest: curId, exhibits: Array.from(exhibitNodes.keys()), failed: failed.slice(), chatLines: chatLines.length }),
      async dispose() {
        cleanups.forEach(f => f()); await sync.leave().catch(() => {}); pace.detach(); app.stop(); assets.dispose();
      }
    };
  }
  return { startExhibit };
});
