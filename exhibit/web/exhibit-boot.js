// 页面入口。登录 / 注册 / 游客，然后进展厅。令牌只放 sessionStorage，关掉标签页就没了
(function () {
  const $ = id => document.getElementById(id), q = new URLSearchParams(location.search);
  const room = (q.get("room") || "lobby").replace(/[^a-zA-Z0-9_-]/g, "").slice(0, 32) || "lobby";
  const wsBase = (location.protocol === "https:" ? "wss://" : "ws://") + location.host + "/ws";
  let started = null;
  const store = { get: k => { try { return sessionStorage.getItem(k); } catch (e) { return null; } }, set: (k, v) => { try { sessionStorage.setItem(k, v); } catch (e) {} } };

  async function enter(token) {
    $("login").hidden = true; for (const id of ["status", "hud", "chat"]) $(id).hidden = false;
    try {
      started = await Exhibit.startExhibit({ canvas: $("c"), manifestUrl: "assets/manifest.json", wsBase, room, token, apiBase: "",
        ui: { status: $("status"), visitors: $("visitors"), info: $("info"), title: $("title"), desc: $("desc"), fav: $("fav"), chatLog: $("chatlog"), chatInput: $("chatinput") } });
      $("c").focus();
    } catch (e) { console.error(e); }
  }
  async function auth(path) {
    const name = $("u").value.trim(), password = $("p").value;
    const r = await fetch(path, { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ name, password }) });
    if (r.status === 404) throw new Error("此服务器没有开启账号体系，请选择“游客进入”");
    const j = await r.json().catch(() => ({})); if (!r.ok) throw new Error(j.error || "请求失败 (" + r.status + ")");
    return j;
  }
  const say = t => { $("msg").textContent = t; };
  $("login").addEventListener("submit", async e => { e.preventDefault(); say(""); try { const j = await auth("/api/login"); store.set("nano-token", j.token); enter(j.token); } catch (err) { say(err.message); } });
  $("doReg").addEventListener("click", async () => { say(""); try { await auth("/api/register"); const j = await auth("/api/login"); store.set("nano-token", j.token); enter(j.token); } catch (err) { say(err.message); } });
  $("guest").addEventListener("click", () => enter(""));
  // 存着的令牌可能过期了，先验一下。不清掉的话后台会一直 401 重连 (；´Д`)
  const saved = store.get("nano-token");
  if (saved) fetch("/api/saves", { headers: { Authorization: "Bearer " + saved } }).then(r => { if (r.ok) enter(saved); else { store.set("nano-token", ""); } }).catch(() => {});
  window.addEventListener("pagehide", () => { if (started) started.sync.leave(); });
})();
