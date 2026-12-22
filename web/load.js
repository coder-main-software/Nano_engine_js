(function(root, factory) {
    const install = factory();
    const CDN = "https://nano-engine-v1.pages.dev/nanoengine.min.js";
    const expose = engine => {
        const Studio = install(engine);
        root.NanoStudio = Studio;
        root.NanoStudioReady = Promise.resolve(Studio);
        return Studio
    };
    root.createNanoStudio = options => Promise.resolve(root.NanoStudioReady || root.NanoStudio).then(Studio => {
        if (!Studio) throw new Error("NanoStudio 尚未初始化");
        return new Studio(options)
    });
    const engine = root.NANO || root.NANO_ENGINE;
    if (typeof module === "object" && module.exports) module.exports = install;
    if (engine) expose(engine);
    else if (typeof document !== "undefined") {
        root.NanoStudioReady = new Promise((resolve, reject) => {
            const script = document.createElement("script");
            script.src = root.NANO_STUDIO_ENGINE_URL || CDN;
            script.async = true;
            script.onload = () => {
                const loaded = root.NANO || root.NANO_ENGINE;
                if (loaded) resolve(expose(loaded));
                else reject(new Error("NanoEngine CDN 已加载，但没有导出 NANO"));
            };
            script.onerror = () => reject(new Error("无法加载 NanoEngine CDN: " + script.src));
            document.head.appendChild(script);
        });
        root.NanoStudioReady.catch(error => console.error(error));
    }
})(typeof globalThis !== "undefined" ? globalThis : this, function() {
    return function installNanoStudio(N) {
        if (!N || !N.App || !N.loadGLTF) throw new Error("NanoStudio 需要先加载 NanoEngine");
        if (N.Studio) return N.Studio;

        const css = `
            .nano-studio{--bg:#111513;--panel:#191f1c;--line:#303a34;--text:#e5ebe6;--muted:#91a096;--green:#a4e36b;--orange:#ffb36b;position:fixed;inset:0;z-index:2147483000;display:grid;grid-template-columns:minmax(320px,38%) 1fr;background:var(--bg);color:var(--text);font:13px/1.45 "Aptos","Segoe UI",sans-serif;overflow:hidden}
            .nano-studio[data-embedded="true"]{position:relative;width:100%;height:100%;min-height:320px;inset:auto}
            .nano-studio *{box-sizing:border-box}
            .nano-studio__workbench{display:flex;flex-direction:column;min-width:0;background:var(--panel);border-right:1px solid var(--line)}
            .nano-studio__top{height:48px;display:flex;align-items:center;justify-content:space-between;padding:0 14px;border-bottom:1px solid var(--line)}
            .nano-studio__brand{font-size:13px;font-weight:700;letter-spacing:.04em}.nano-studio__brand b{color:var(--green)}
            .nano-studio__status{max-width:60%;overflow:hidden;text-overflow:ellipsis;white-space:nowrap;color:var(--muted);font-size:11px}
            .nano-studio__toolbar{height:42px;display:flex;align-items:center;gap:8px;padding:0 12px;border-bottom:1px solid var(--line)}
            .nano-studio button{font:inherit;color:inherit;cursor:pointer}
            .nano-studio__button{height:28px;padding:0 11px;border:1px solid #46534a;background:#202923;border-radius:4px}
            .nano-studio__button:hover{border-color:var(--green);color:var(--green)}
            .nano-studio__button--run{border-color:#9acb6b;background:var(--green);color:#15200f;font-weight:700}
            .nano-studio__button--run:hover{background:#b4ed83;color:#15200f}
            .nano-studio__hud{margin:0 10px 0 auto;color:var(--green);font:11px ui-monospace,monospace;white-space:nowrap}
            .nano-studio__asset{margin-left:auto;max-width:50%;overflow:hidden;text-overflow:ellipsis;white-space:nowrap;color:var(--muted);font-size:11px}
            .nano-studio__inspector{padding:9px 11px 10px;border-bottom:1px solid var(--line);background:#171d19}
            .nano-studio__object{width:100%;height:28px;padding:0 8px;border:1px solid #39443d;border-radius:3px;background:#111713;color:var(--text);font:inherit}
            .nano-studio__transform{display:grid;grid-template-columns:52px repeat(3,minmax(0,1fr));align-items:center;gap:5px;margin-top:7px}
            .nano-studio__transform-label{color:var(--muted);font-size:10px;text-transform:uppercase}
            .nano-studio__transform input{width:100%;min-width:0;height:25px;padding:0 5px;border:1px solid #303a34;border-radius:3px;background:#101512;color:#e5ebe6;font:11px ui-monospace,monospace}
            .nano-studio__editor-wrap{position:relative;display:flex;flex:1;min-height:0;background:#111613}
            .nano-studio__gutter{width:42px;flex:none;padding:14px 8px 14px 0;overflow:hidden;text-align:right;color:#5e6b62;background:#151b17;font:12px/1.65 ui-monospace,SFMono-Regular,Consolas,monospace;user-select:none}
            .nano-studio__editor{flex:1;min-width:0;resize:none;border:0;outline:0;padding:14px 16px;background:transparent;color:#dce7dc;tab-size:2;white-space:pre;overflow:auto;font:12px/1.65 ui-monospace,SFMono-Regular,Consolas,monospace;}
            .nano-studio__editor::selection{background:#496447;color:white}
            .nano-studio__error{display:none;max-height:120px;overflow:auto;padding:9px 13px;border-top:1px solid #663e33;background:#251914;color:#ffb4a1;font:12px/1.5 ui-monospace,monospace;white-space:pre-wrap}
            .nano-studio__error[data-visible="true"]{display:block}
            .nano-studio__preview{position:relative;min-width:0;min-height:0;background:#101512}
            .nano-studio__canvas{display:block;width:100%;height:100%;outline:0;touch-action:none}
            .nano-studio__view-label{position:absolute;top:12px;left:14px;display:flex;align-items:center;gap:8px;pointer-events:none;color:#b5c2b7;font-size:11px;text-shadow:0 1px 5px #000}
            .nano-studio__live{width:6px;height:6px;border-radius:50%;background:var(--green);box-shadow:0 0 9px #a4e36b}
            .nano-studio__hint{position:absolute;right:13px;bottom:12px;padding:5px 8px;border:1px solid #ffffff24;border-radius:3px;background:#1119;color:#b8c2ba;font-size:10px;pointer-events:none}
            .nano-studio__file{display:none}
            @media(max-width:760px){.nano-studio{grid-template-columns:1fr;grid-template-rows:minmax(230px,42%) 1fr}.nano-studio__workbench{grid-row:2;border-top:1px solid var(--line);border-right:0}.nano-studio__preview{grid-row:1}.nano-studio__top{height:40px}.nano-studio__toolbar{height:38px}.nano-studio__editor{font-size:11px}.nano-studio__inspector{padding:6px 9px}}
        `;

        const starter = `const floor = new N.Mesh(
  N.createPlane(24, 24, 1, 1),
  new N.PBRMaterial({ albedo: 0x526653, roughness: 0.92 })
);
floor.position.set(0, -0.04, 0);
floor.receiveShadow = true;
scene.add(floor);

const block = new N.Mesh(
  N.createCube(1.2, 1.2, 1.2),
  new N.PBRMaterial({ albedo: 0xe7a45e, roughness: 0.38, metallic: 0.08 })
);
block.position.set(0, 0.6, 0);
block.castShadow = true;
scene.add(block);

onUpdate((dt) => {
  block.rotation.y += dt * 0.55;
});`;

        class Studio {
            constructor(options = {}) {
                this.options = options;
                this.host = typeof options.container === "string" ? document.querySelector(options.container) : options.container || document.body;
                if (!this.host) throw new Error("NanoStudio 找不到挂载容器");
                this.assets = new Map();
                this._assetURLs = new Map();
                this._objects = [];
                this._listeners = [];
                this._codeUpdates = new Set();
                this._busy = false;
                this._buildUI();
                this._createApp();
                this._bindUI();
                this._attachRuntime();
                this.app.start();
                this.editor.value = options.code || starter;
                this._updateGutter();
                if (options.autoRun !== false) this.run()
            }
            _buildUI() {
                if (!document.getElementById("nano-studio-style")) {
                    const style = document.createElement("style");
                    style.id = "nano-studio-style";
                    style.textContent = css;
                    document.head.appendChild(style)
                }
                const root = document.createElement("section");
                root.className = "nano-studio";
                root.dataset.embedded = this.host !== document.body ? "true" : "false";
                root.innerHTML = `<section class="nano-studio__workbench">
                    <header class="nano-studio__top"><div class="nano-studio__brand">NANO <b>STUDIO</b></div><div class="nano-studio__hud" data-hud></div><div class="nano-studio__status" data-status>正在初始化</div></header>
                    <div class="nano-studio__toolbar"><button class="nano-studio__button nano-studio__button--run" data-run type="button">运行代码</button><button class="nano-studio__button" data-import type="button">导入模型</button><button class="nano-studio__button" data-insert type="button" title="插入模型加载代码">插入引用</button><button class="nano-studio__button" data-layout-export type="button" title="把场景里所有对象的位置/旋转/缩放保存为 layout.json">导出布局</button><button class="nano-studio__button" data-layout-import type="button" title="读取 layout.json，按对象名套用变换">导入布局</button><input class="nano-studio__file" data-layout-file type="file" accept=".json,application/json"><span class="nano-studio__asset" data-assets>未导入模型</span><input class="nano-studio__file" data-file type="file" accept=".gltf,.glb,.bin,.png,.jpg,.jpeg,.webp,model/gltf+json,model/gltf-binary" multiple></div>
                    <div class="nano-studio__inspector"><select class="nano-studio__object" data-object aria-label="场景对象"><option value="">选择场景对象</option></select><div class="nano-studio__transform"><span class="nano-studio__transform-label">位置</span><input data-transform="position" data-axis="0" type="number" step="0.1" aria-label="位置 X"><input data-transform="position" data-axis="1" type="number" step="0.1" aria-label="位置 Y"><input data-transform="position" data-axis="2" type="number" step="0.1" aria-label="位置 Z"></div><div class="nano-studio__transform"><span class="nano-studio__transform-label">旋转°</span><input data-transform="rotation" data-axis="0" type="number" step="1" aria-label="旋转 X"><input data-transform="rotation" data-axis="1" type="number" step="1" aria-label="旋转 Y"><input data-transform="rotation" data-axis="2" type="number" step="1" aria-label="旋转 Z"></div><div class="nano-studio__transform"><span class="nano-studio__transform-label">缩放</span><input data-transform="scale" data-axis="0" type="number" step="0.1" aria-label="缩放 X"><input data-transform="scale" data-axis="1" type="number" step="0.1" aria-label="缩放 Y"><input data-transform="scale" data-axis="2" type="number" step="0.1" aria-label="缩放 Z"></div></div>
                    <div class="nano-studio__editor-wrap"><div class="nano-studio__gutter" data-gutter>1</div><textarea class="nano-studio__editor" data-editor spellcheck="false" autocapitalize="off" autocomplete="off" aria-label="场景 JavaScript 代码"></textarea></div>
                    <pre class="nano-studio__error" data-error></pre>
                </section><section class="nano-studio__preview"><canvas class="nano-studio__canvas" data-canvas tabindex="0"></canvas><div class="nano-studio__view-label"><span class="nano-studio__live"></span>实时场景预览</div><div class="nano-studio__hint">拖动旋转 · 滚轮缩放 · Ctrl/⌘ + Enter 运行</div></section>`;
                this.host.appendChild(root);
                this.root = root;
                this.editor = root.querySelector("[data-editor]");
                this.gutter = root.querySelector("[data-gutter]");
                this.status = root.querySelector("[data-status]");
                this.error = root.querySelector("[data-error]");
                this.canvas = root.querySelector("[data-canvas]");
                this.fileInput = root.querySelector("[data-file]");
                this.assetsLabel = root.querySelector("[data-assets]");
                this.objectSelect = root.querySelector("[data-object]");
            }
            _createApp() {
                this.app = new N.App(this.canvas, {
                    far: 500,
                    renderer: { clearColor: [0.055, 0.07, 0.06, 1] },
                    onError: error => this._setStatus(error.message, true)
                });
                this.scene = this.app.scene;
                this.camera = this.app.camera;
                this.camera.setPosition(7, 5, 8);
                this.camera.lookAtXYZ(0, 1, 0);
                this.orbit = { target: [0, 1, 0], yaw: Math.PI / 4, pitch: 0.39, distance: 11 };
                const sun = new N.DirectionalLight(0xffe6c6, 2.4);
                sun.castShadow = true;
                sun.shadow.mapSize = 1024;
                sun.shadow.extent = 14;
                sun.shadow.distance = 40;
                sun.setRotationEuler(-0.9, 0.65, 0, "YXZ");
                const fill = new N.AmbientLight(0xb6d2c2, 0.72);
                this.scene.add(sun);
                this.scene.add(fill);
                this._baseNodes = new Set(this.scene.children);
                this.app.renderer.shadows = true;
                this._updateCamera();
                this._bindOrbit();
            }
            // ==== 接上 nano-pace（调速、流送）和 nano-net（传输） ====
            _attachRuntime() {
                const g = typeof globalThis !== "undefined" ? globalThis : window,
                    Pace = N.Pace || g.NanoPace,
                    Net = N.Net || g.NanoNet,
                    o = this.options;
                this.pace = null;
                this.net = null;
                this.sync = null;
                this.peerId = 0;
                if (Pace && o.pace !== false) this.pace = Pace.attach(this.app, typeof o.pace === "object" ? o.pace : {});
                if (o.net && Net) {
                    const opts = typeof o.net === "string" ? { url: o.net } : o.net;
                    this.net = Net.connect(opts.url, Object.assign({}, opts, {
                        onOpen: () => {
                            if (!this.sync) this.net.send(Net.Lane.Control, 0, this._envelope(3, 0, new Uint8Array(0))); // 有 sync 的话让它去握手，它会带上房间和重连令牌
                            this._setStatus("已连接 " + opts.url);
                        },
                        onClose: () => this._setStatus("网络已断开", true),
                        onMessage: (lane, payload) => this._onNet(payload)
                    }));
                    if (this.pace) this.pace.net = this.net;
                    const Sync = N.Sync || g.NanoSync;
                    if (o.sync && Sync) this.sync = Sync.attach(this.app, this.net, typeof o.sync === "object" ? o.sync : {});
                    else if (o.sync) console.warn("NanoStudio: 指定了 sync 但未加载 nano-sync.js");
                } else if (o.net && !Net) console.warn("NanoStudio: 指定了 net 但未加载 nano-net.js");
                this._hud = setInterval(() => this._renderHUD(), 500);
            }
            _envelope(kind, slot, body) {
                const b = new Uint8Array(3 + body.length);
                b[0] = kind;
                b[1] = slot & 255;
                b[2] = slot >> 8;
                b.set(body, 3);
                return b
            }
            _renderHUD() {
                const hud = this.root.querySelector("[data-hud]"),
                    parts = [this.app.fps + " fps"];
                if (this.pace) {
                    const s = this.pace.stats();
                    parts.push("p95 " + s.p95Ms.toFixed(1) + "ms", "Q " + s.quality.toFixed(2));
                    if (s.streamQueued) parts.push("流送 " + s.streamQueued)
                }
                if (this.net) {
                    const n = this.net.stats;
                    parts.push(this.net.open ? "RTT " + n.srtt.toFixed(0) + "ms" : "离线");
                    if (this.peerId) parts.push("#" + this.peerId)
                }
                hud.textContent = parts.join(" · ")
            }
            // 同步变换：槽位是场景物体序号，10 个 float32（位置 3、四元数 4、缩放 3）。只留最新值，旧帧不排队
            _sendTransform(node) {
                if (!this.net || !this.net.open) return;
                const slot = this._objects.indexOf(node);
                if (slot < 0) return;
                const f = new Float32Array(10);
                f.set(node.position.data.subarray ? node.position.data.subarray(0, 3) : node.position.data.slice(0, 3), 0);
                f.set(node.rotation.data.subarray ? node.rotation.data.subarray(0, 4) : node.rotation.data.slice(0, 4), 3);
                f.set(node.scale.data.subarray ? node.scale.data.subarray(0, 3) : node.scale.data.slice(0, 3), 7);
                this.net.send(N.Net ? N.Net.Lane.State : 2, slot, this._envelope(1, slot, new Uint8Array(f.buffer)))
            }
            _onNet(p) {
                if (p.length < 3) return;
                const kind = p[0],
                    slot = p[1] | p[2] << 8;
                if (kind === 3 && p.length >= 7) {
                    this.peerId = (p[3] | p[4] << 8 | p[5] << 16 | p[6] << 24) >>> 0;
                    if (this.sync) this.sync.handle(p)
                } else if (kind === 6) {
                    if (this.sync) this.sync.handle(p);
                    this._setStatus("服务器: " + (this.sync && this.sync.lastError || "错误"), true)
                } else if (kind === 1 && p.length >= 43) {
                    const node = this._objects[slot];
                    if (!node) return;
                    const f = new Float32Array(p.slice(3, 43).buffer);
                    for (let i = 0; i < 3; i++) node.position.data[i] = f[i];
                    for (let i = 0; i < 4; i++) node.rotation.data[i] = f[3 + i];
                    for (let i = 0; i < 3; i++) node.scale.data[i] = f[7 + i];
                    if (node === this._selectedObject()) this._syncInspector()
                } else if (kind === 5) {
                    if (this.sync) this.sync.handle(p)
                } else if (kind === 2 && this._netHandlers) for (const h of this._netHandlers) h(p.subarray(3))
            }
            // 给用户代码用的 net.send / net.on，事件走可靠有序车道
            _netApi() {
                const self = this;
                return {
                    get connected() { return !!(self.net && self.net.open) },
                    get stats() { return self.net ? self.net.stats : null },
                    emit(data) { // data: string | Uint8Array
                        if (!self.net) return;
                        const body = typeof data === "string" ? new TextEncoder().encode(data) : data;
                        self.net.send(0, 0, self._envelope(2, 0, body))
                    },
                    on(fn) {
                        (self._netHandlers || (self._netHandlers = [])).push(fn);
                        return () => self._netHandlers.splice(self._netHandlers.indexOf(fn), 1)
                    }
                }
            }
            _listen(target, type, fn, options) {
                target.addEventListener(type, fn, options);
                this._listeners.push([target, type, fn, options]);
            }
            _bindOrbit() {
                let drag = null;
                this._listen(this.canvas, "pointerdown", event => {
                    if (event.button !== 0) return;
                    drag = [event.clientX, event.clientY];
                    this.canvas.setPointerCapture(event.pointerId);
                });
                this._listen(this.canvas, "pointerup", () => drag = null);
                this._listen(this.canvas, "pointercancel", () => drag = null);
                this._listen(this.canvas, "pointermove", event => {
                    if (!drag) return;
                    this.orbit.yaw -= (event.clientX - drag[0]) * 0.007;
                    this.orbit.pitch = Math.max(-0.15, Math.min(1.42, this.orbit.pitch + (event.clientY - drag[1]) * 0.005));
                    drag = [event.clientX, event.clientY];
                    this._updateCamera();
                });
                this._listen(this.canvas, "wheel", event => {
                    this.orbit.distance = Math.max(1.2, Math.min(120, this.orbit.distance * (1 + event.deltaY * 0.001)));
                    this._updateCamera();
                    event.preventDefault();
                }, { passive: false });
            }
            _updateCamera() {
                const o = this.orbit,
                    cp = Math.cos(o.pitch);
                this.camera.setPosition(o.target[0] + Math.sin(o.yaw) * cp * o.distance, o.target[1] + Math.sin(o.pitch) * o.distance, o.target[2] + Math.cos(o.yaw) * cp * o.distance);
                this.camera.lookAtXYZ(o.target[0], o.target[1], o.target[2]);
            }
            _bindUI() {
                this._listen(this.root.querySelector("[data-run]"), "click", () => this.run());
                this._listen(this.root.querySelector("[data-import]"), "click", () => this.fileInput.click());
                this._listen(this.root.querySelector("[data-insert]"), "click", () => this._insertModelReference());
                this._listen(this.fileInput, "change", event => this._importFiles(event.target.files));
                const lf = this.root.querySelector("[data-layout-file]");
                this._listen(this.root.querySelector("[data-layout-export]"), "click", () => this.downloadLayout());
                this._listen(this.root.querySelector("[data-layout-import]"), "click", () => lf.click());
                this._listen(lf, "change", async event => {
                    const file = event.target.files[0];
                    lf.value = "";
                    if (!file) return;
                    try {
                        const r = this.importLayout(JSON.parse(await file.text()));
                        this._setStatus("布局已套用 " + r.applied + " 个对象" + (r.missing.length ? "，" + r.missing.length + " 个在场景里找不到" : "") + (r.invalid.length ? "，" + r.invalid.length + " 个数据无效" : ""), r.missing.length + r.invalid.length > 0)
                    } catch (e) { this._setStatus("布局文件无效: " + e.message, true) }
                });
                this._listen(this.objectSelect, "change", () => this._syncInspector());
                for (const input of this.root.querySelectorAll("[data-transform]"))
                    this._listen(input, "change", () => this._applyInspector(input.dataset.transform, Number(input.dataset.axis), Number(input.value)));
                this._listen(this.editor, "input", () => this._updateGutter());
                this._listen(this.editor, "scroll", () => this.gutter.scrollTop = this.editor.scrollTop);
                this._listen(this.editor, "keydown", event => {
                    if ((event.ctrlKey || event.metaKey) && event.key === "Enter") {
                        event.preventDefault();
                        this.run();
                    } else if (event.key === "Tab") {
                        event.preventDefault();
                        const start = this.editor.selectionStart,
                            end = this.editor.selectionEnd,
                            value = this.editor.value;
                        this.editor.value = value.slice(0, start) + "  " + value.slice(end);
                        this.editor.selectionStart = this.editor.selectionEnd = start + 2;
                        this._updateGutter();
                    }
                });
            }
            _updateGutter() {
                const lines = this.editor.value.split("\n").length;
                this.gutter.textContent = Array.from({ length: lines }, (_, i) => i + 1).join("\n");
            }
            _setStatus(message, failed = false) {
                this.status.textContent = message;
                this.status.style.color = failed ? "#ff9b80" : "";
            }
            async _importFiles(files) {
                const list = Array.from(files || []),
                    models = [];
                for (const file of list) {
                    const oldURL = this._assetURLs.get(file.name);
                    if (oldURL) URL.revokeObjectURL(oldURL);
                    this._assetURLs.delete(file.name);
                    this.assets.set(file.name, file);
                    if (/\.(gltf|glb)$/i.test(file.name)) models.push(file)
                }
                this._renderAssetNames();
                let loaded = 0;
                for (const file of models) {
                    try {
                        await this.loadModel(file.name);
                        loaded++
                    } catch (error) {
                        this._setStatus(error.message, true);
                        this._showError(error)
                    }
                }
                if (loaded) this._setStatus(loaded + " 个模型已载入场景");
                else if (list.length && !models.length) this._setStatus("资源已登记；请同时选择 .gltf 或 .glb 模型文件");
                this.fileInput.value = "";
            }
            _renderAssetNames() {
                const names = Array.from(this.assets.keys());
                this.assetsLabel.textContent = names.length ? names.join(" · ") : "未导入模型";
                this.assetsLabel.title = names.join("\n");
            }
            _resourceAsset(uri) {
                if (!uri || /^(data:|https?:|blob:|\/)/i.test(uri)) return null;
                let path = uri.split(/[?#]/)[0];
                try {
                    path = decodeURIComponent(path)
                } catch (e) {}
                const name = path.split(/[\\/]/).pop();
                for (const [assetName, file] of this.assets)
                    if (assetName.toLowerCase() === name.toLowerCase()) return file;
                return null
            }
            _assetURL(file) {
                let url = this._assetURLs.get(file.name);
                if (!url) {
                    url = URL.createObjectURL(file);
                    this._assetURLs.set(file.name, url)
                }
                return url
            }
            async _prepareGLTF(file) {
                const json = JSON.parse(await file.text());
                for (const group of [json.buffers || [], json.images || []])
                    for (const item of group) {
                        const resource = this._resourceAsset(item.uri);
                        if (resource) item.uri = this._assetURL(resource)
                    }
                return new Blob([JSON.stringify(json)], { type: "model/gltf+json" })
            }
            _insertModelReference() {
                const name = Array.from(this.assets.keys()).find(asset => /\.(gltf|glb)$/i.test(asset));
                if (!name) {
                    this._setStatus("请先导入 glTF 或 GLB 模型", true);
                    return;
                }
                const line = `const model = await loadModel(${JSON.stringify(name)});\nmodel.position.set(0, 0, 0);\n`;
                const start = this.editor.selectionStart,
                    end = this.editor.selectionEnd,
                    value = this.editor.value;
                this.editor.value = value.slice(0, start) + line + value.slice(end);
                this.editor.selectionStart = this.editor.selectionEnd = start + line.length;
                this.editor.focus();
                this._updateGutter();
            }
            _clearUserScene() {
                for (const fn of this._codeUpdates) {
                    const i = this.app.updaters.indexOf(fn);
                    if (i >= 0) this.app.updaters.splice(i, 1);
                }
                this._codeUpdates.clear();
                for (const node of this.scene.children.slice())
                    if (!this._baseNodes.has(node)) this.scene.remove(node);
                this._refreshObjects()
            }
            async loadModel(source, options = {}) {
                let input = this.assets.has(source) ? this.assets.get(source) : source;
                if (!input) throw new Error("找不到模型文件: " + source);
                const modelName = typeof source === "string" ? source : input.name || "ImportedModel";
                if (typeof File !== "undefined" && input instanceof File && /\.gltf$/i.test(input.name)) input = await this._prepareGLTF(input);
                const model = await N.loadGLTF(this.app.gl, input, options);
                if (!model.name) model.name = modelName;
                this.scene.add(model);
                this._refreshObjects(model);
                return model;
            }
            // 走 FramePace 的流送器排队，按离相机远近、看不看得见、字节预算来调度，别一股脑全下
            streamModel(source, o = {}) {
                if (!this.pace) return this.loadModel(source, o);
                const c = o.center || [0, 0, 0],
                    id = o.id || (typeof source === "string" ? source : source.name);
                return this.pace.streamer.request(id, c, o.radius || 1, o.bytes || 1, () => this.loadModel(source, o))
            }
            // ==== 布局导出/导入 ====
            _layoutKeys() {
                const seen = new Map();
                return this._objects.map((n, i) => {
                    if (!n.name) return "@" + i; // 没有名字：只能按序号
                    const k = seen.get(n.name) || 0;
                    seen.set(n.name, k + 1);
                    return n.name + "#" + k
                })
            }
            exportLayout() {
                const keys = this._layoutKeys(),
                    arr = a => Array.from(a.subarray ? a.subarray(0, a.length) : a);
                return {
                    version: 1,
                    objects: this._objects.map((n, i) => ({
                        key: keys[i],
                        position: arr(n.position.data).slice(0, 3),
                        rotation: arr(n.rotation.data).slice(0, 4),
                        scale: arr(n.scale.data).slice(0, 3)
                    }))
                }
            }
            importLayout(layout) {
                if (!layout || layout.version !== 1 || !Array.isArray(layout.objects)) throw new Error("不是 version=1 的布局文件");
                const keys = this._layoutKeys(),
                    index = new Map(keys.map((k, i) => [k, i])),
                    ok = (a, n) => Array.isArray(a) && a.length === n && a.every(Number.isFinite),
                    result = {
                        applied: 0,
                        missing: [],
                        invalid: []
                    };
                for (const o of layout.objects) {
                    const i = index.get(o && o.key);
                    if (i === undefined) {
                        result.missing.push(o && o.key);
                        continue
                    }
                    if (!ok(o.position, 3) || !ok(o.rotation, 4) || !ok(o.scale, 3)) { // NaN、Inf、长度不对的数据不能塞进场景
                        result.invalid.push(o.key);
                        continue
                    }
                    const n = this._objects[i];
                    o.position.forEach((v, k) => n.position.data[k] = v);
                    o.rotation.forEach((v, k) => n.rotation.data[k] = v);
                    o.scale.forEach((v, k) => n.scale.data[k] = v);
                    this._sendTransform(n);
                    result.applied++
                }
                this._syncInspector();
                return result
            }
            downloadLayout(name = "layout.json") {
                const url = URL.createObjectURL(new Blob([JSON.stringify(this.exportLayout(), null, 2)], {
                        type: "application/json"
                    })),
                    a = document.createElement("a");
                a.href = url;
                a.download = name;
                a.click();
                setTimeout(() => URL.revokeObjectURL(url), 1000)
            }
            _refreshObjects(preferred) {
                const current = (this.objectSelect.value !== "" ? this._objects[Number(this.objectSelect.value)] : null) || preferred,
                    objects = [];
                this.scene.traverse(node => {
                    if (node !== this.scene && !this._baseNodes.has(node)) objects.push(node)
                });
                this._objects = objects;
                this.objectSelect.replaceChildren(new Option("选择场景对象", ""));
                for (let i = 0; i < objects.length; i++) {
                    const node = objects[i],
                        label = node.name || (node.isMesh ? "Mesh" : "Node");
                    this.objectSelect.add(new Option(label + " · " + (node.id === undefined ? i : node.id), String(i)))
                }
                const selected = objects.indexOf(current);
                this.objectSelect.value = selected >= 0 ? String(selected) : "";
                this._syncInspector()
            }
            _selectedObject() {
                return this._objects[Number(this.objectSelect.value)] || null
            }
            _syncInspector() {
                const node = this._selectedObject(),
                    fields = this.root.querySelectorAll("[data-transform]");
                for (const field of fields) {
                    if (!node) {
                        field.value = "";
                        field.disabled = true;
                        continue
                    }
                    field.disabled = false;
                    const axis = Number(field.dataset.axis),
                        kind = field.dataset.transform;
                    let value;
                    if (kind === "position") value = node.position.data[axis];
                    else if (kind === "scale") value = node.scale.data[axis];
                    else {
                        const q = node.rotation.data,
                            x = q[0], y = q[1], z = q[2], w = q[3],
                            euler = [
                                Math.atan2(2 * (w * x + y * z), 1 - 2 * (x * x + y * y)),
                                Math.asin(Math.max(-1, Math.min(1, 2 * (w * y - z * x)))),
                                Math.atan2(2 * (w * z + x * y), 1 - 2 * (y * y + z * z))
                            ];
                        value = euler[axis] * 180 / Math.PI
                    }
                    field.value = Number(value.toFixed(3))
                }
            }
            _applyInspector(kind, axis, value) {
                const node = this._selectedObject();
                if (!node || !Number.isFinite(value)) return;
                if (kind === "position") node.position.data[axis] = value;
                else if (kind === "scale") node.scale.data[axis] = value;
                else {
                    const fields = this.root.querySelectorAll('[data-transform="rotation"]'),
                        euler = Array.from(fields, field => Number(field.value) * Math.PI / 180);
                    euler[axis] = value * Math.PI / 180;
                    node.rotation.setFromEuler(euler[0], euler[1], euler[2], "XYZ")
                }
                this._sendTransform(node)
            }
            onUpdate(callback) {
                if (typeof callback !== "function") throw new TypeError("onUpdate 需要函数回调");
                const update = (dt, time) => callback(dt, time, this);
                this._codeUpdates.add(update);
                this.app.onUpdate(update);
                return update;
            }
            _showError(error) {
                this.error.textContent = error && (error.stack || error.message) || String(error);
                this.error.dataset.visible = "true";
            }
            async run() {
                if (this._busy) return;
                this._busy = true;
                this.error.dataset.visible = "false";
                this.error.textContent = "";
                this._clearUserScene();
                this._setStatus("正在执行场景代码");
                try {
                    const AsyncFunction = Object.getPrototypeOf(async function() {}).constructor;
                    const execute = new AsyncFunction("N", "app", "scene", "camera", "assets", "loadModel", "onUpdate", "clearScene", "net", "pace", "sync", '"use strict";\n' + this.editor.value);
                    await execute(N, this.app, this.scene, this.camera, this.assets, this.loadModel.bind(this), this.onUpdate.bind(this), this._clearUserScene.bind(this), this._netApi(), this.pace, this.sync);
                    this._setStatus("场景运行完成");
                } catch (error) {
                    this._setStatus(error.message || "代码执行失败", true);
                    this._showError(error);
                } finally {
                    this._busy = false;
                    this._refreshObjects()
                }
            }
            dispose() {
                clearInterval(this._hud);
                if (this.sync && this.net && this.net.open) this.sync.leave(); // 主动离开，让服务器马上删掉自己（leave 送到后它会自己关连接）
                else if (this.net) this.net.close();
                if (this.pace) this.pace.detach();
                this.app.stop();
                for (const [target, type, fn, options] of this._listeners) target.removeEventListener(type, fn, options);
                this._listeners.length = 0;
                for (const url of this._assetURLs.values()) URL.revokeObjectURL(url);
                this._assetURLs.clear();
                this.root.remove();
            }
        }

        N.Studio = Studio;
        N.createStudio = options => new Studio(options);
        return Studio;
    };
});
