# Nano 引擎整合包 (≧▽≦)

先说清楚：这是个**底层引擎，不是游戏**。拿来做网页游戏、3D 展示、可视化，或者其他需要联机和服务器校验的东西都行。
战斗、技能、跳跃手感这些玩法不在里面，引擎给机制和钩子，玩法自己写。

大致分两头：

- 浏览器端：NanoEngine (WebGL2)，外面挂着 nano-net / nano-pace / nano-sync / nano-collide / nano-assets 和 Studio (load.js)
- 服务端：Go，除了标准库只用了 gorilla/websocket
- 中间走 WebSocket

另外 `exhibit/` 是个多人 3D 展厅示例，`nano-pack` / `nano-publish` 是打包发布脚本（Node，零依赖），`native/framepace.cpp` 给原生宿主用。

## 跑起来

```bash
bash run-tests.sh      # 全量检查，需要 go、node 22+、g++
cd server && go run ./cmd/server -addr :8080 -static ../web      # web/ 里要有 nanoengine_min.js
# 浏览器开 http://localhost:8080/index.html ，多开几个标签页玩
```

常用参数：

- `-token-key 密钥`：开账号体系，之后 WebSocket 必须带 `?token=`
- `-data db.log`：用 FileStore，重启不丢数据
- `-origins host1,host2`：限制来源
- `-node n1 -nodes n1=wss://a/ws,n2=wss://b/ws`：集群
- 其他还有 `-checkpoint 5s`、`-demo-walls`、`-trust-proxy`

## 各个模块

括号后面的“注意”是用之前最好知道的坑。

### 服务端

**anticheat.go**：连接层管 Origin、HMAC 令牌、单 IP 并发和建连频率、封禁；消息层管速率、车道、长度、槽位、NaN、范围、变化速率，违规攒分。
注意：它认不出外挂（自瞄、透视），只保证输入像话。位移上限那些默认值只是占位，按自己的世界调。

**room.go**：位置由服务器算，客户端只发输入，所以没法瞬移加速。带序号防回放、兴趣管理、球体对静态盒碰撞。
注意：只有位置和朝向，跳跃战斗技能用 `OnTick` / `OnJoin` 自己加。快照是明文浮点，没做增量和量化。
地面类场景记得开 `Planar`（默认关，三轴自由移动），浏览器那边对应 `Sync({planar:true})`。

**rooms.go**：多房间。意外掉线实体保留 30 秒可以重连（账号认身份，匿名认签名令牌），主动离开立刻删，空房回收，有检查点。
注意：检查点只存 id、位置、朝向、玩家身份，`UserData` 和房间外的业务状态自己存。

**cluster.go**：rendezvous 哈希决定房间归哪个节点，节点下线只搬它自己的房间，连错节点回 421。
注意：节点列表和健康检查靠你的编排系统。切换瞬间可能短暂双主，要根治得上分布式租约。

**store.go**：5 个方法的 `Store` 接口，自带内存版和文件版。
注意：FileStore 只能单进程用，多机请自己接 Redis 或 SQL。

**accounts.go**：注册登录 (PBKDF2-SHA256)、锁号、IP 限速、存档接口（带版本号）。
注意：限速计数和存档互斥都只在单进程内有效。

**chat.go**：聊天，发送者由服务器盖章，过滤控制字符和双向覆盖字符，限速。
注意：服务器不转义 HTML，客户端显示一定要用 `textContent`。

**world.go**：加载世界几何 JSON，启动时检查（出生点卡墙里会直接报错）。

**collide.go / nano-collide.js**：静态 AABB 的推出和射线检测，两端靠 600+200 条共享向量对齐（误差 5e-7）。
注意：不是连续碰撞，每步位移要远小于最薄的墙；动态物体之间不碰撞。

**static.go**：预压缩 br/gz、哈希文件长缓存、不列目录、防穿越。

### 浏览器和工具

**nano-pack.js**：检查 GLB/glTF，哈希命名，压缩，出 manifest。
注意：包围盒是局部坐标的并集，不精确；不做 Draco/KTX2 压缩，需要的话打包前先处理。

**nano-assets.js**：下载后做 SHA-256 校验，带并发限制、重试、进度、可选 Cache API。
注意：`.glb` 能完整校验；`.gltf` 的外部依赖是引擎自己 fetch 的，用 `deps()` 预取或者干脆换 glb。

**nano-publish.js**：脚本样式改哈希名、加 SRI、预压缩。不做 minify 和 tree-shaking。

**nano-pace.js**：FramePace 调度部分的 JS 版。
注意：接上后会关掉引擎自带的 AdaptiveQuality。ResidencyHeap / BatchBuilder / PSO 没搬。

**load.js (Studio)**：HUD、协作同步变换、`streamModel`、布局导出导入。
注意：还是写代码 + 检查器的方式，不是可视化关卡编辑器，布局里只有变换。

**framepace.cpp**：原生用的，浏览器里没用它（线程模型对不上）。

## 协议速查

应用层格式 `[kind u8][slot u16 LE][body]`

| kind | 名字 | 内容 |
|---|---|---|
| 1 | state | 变换同步，房间内转发 |
| 2 | event | 房间内可靠事件 |
| 3 | hello | 上行 `{"room","resume"}`；下行 `[3][0][0]` + 实体 id u32 + `{"room","resume","resumed"}` |
| 4 | input | 20 字节：`seq u32, ax ay az f32, buttons u32` |
| 5 | snapshot | 服务器快照 |
| 6 | error | 出错 |
| 7 | leave | 主动离开 |
| 8 | chat | 上行是文本；下行 `id u16, nameLen u8, name, text` |

## 展厅示例 (exhibit/)

访客能在展厅里走动、互相看见，走近展台有讲解，可以收藏展品和聊天。模型和展厅数据都过哈希校验。

```bash
node exhibit/build.js --out dist          # 想用自己的模型就加 --models 目录
cd server && go run ./cmd/server -addr :8080 -static ../dist -world ../dist/hall.json \
     -token-key 换成你的密钥 -data ../db.log
# 打开 http://localhost:8080/
```

不带 `-token-key` 就是游客模式，收藏只在本次有效。

改展厅的话：改 `exhibit/hall.json`，跑 `node exhibit/tools/gen-solids.js exhibit/hall.json`，再 build。
墙和展台只有这一份数据，服务器和浏览器都读它，看到哪堵墙就撞哪堵。

测试会检查数据合法、solids 没过期、每件展品都走得到、模型法线朝外。端到端里还会试飞天、穿墙、改文件这些，
改某个模型只会让那一个加载失败，改 `hall.json` 整个展厅直接不启动。

## 踩过的坑（都修了）

- Go：`http.Server` 没有 `ReadBufferSize` 导致编不过；FEC 没喂数据帧所以从来不恢复；ping 被当成 pong 发；首帧丢了救不回；空连接 `Close` 会 panic
- C++：g++13 编不过（`vector<Job>` 里有 atomic、`Job` 没限定、`build()` 写在 `Ctx` 前面、tuple 类型不对）；`FrameArena` 超限还返回越界 span，同帧扩容会悬空；`ResidencyHeap` 淘汰时从头走 `prev`，基本淘汰不掉东西
- 后来写的部分：封禁计数字段重名、检查点 json tag 共用丢字段、重复握手冒出幽灵实体、`listening` 日志打早了

## 还没实测的 (´∩｡• ᵕ •｡∩`)

- 真浏览器里的渲染没跑过。`index.html` 建方块和 `exhibit.js` 里调引擎的那几处是照 Studio 示例抄的，测试用的是假引擎。画面效果、手机上的样式也都没看
- 演示模型只是程序生成的三个几何体，不是正经美术资源
- 真实公网下的丢包、高延迟、手机网络没测。WebSocket 走 TCP 有队头阻塞，格斗竞速这类毫秒级的游戏得换 WebRTC 不可靠通道
- 没压测。快照每帧一个包、最多 70 个实体，别拿这个估并发
- 令牌放在 URL 参数里会进访问日志，记得用短有效期 + wss。`wslat.go` 里 gorilla 的 `CheckOrigin` 是全放行的，Origin 靠 `Guard.Middleware` 挡，上线一定要配 `-origins`
