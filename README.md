# Nano Engine Complete Toolkit Collection

Details: this is a **low level engine, not a game**. Use it for web games, 3D showcases, visualisation, or anything else that needs networking with server side validation.
Combat, skills and jump feel aren't in it. The engine gives you mechanisms and hooks, the gameplay is yours to write.

Two halves:

- Browser: NanoEngine (WebGL2) with nano-net / nano-pace / nano-sync / nano-collide / nano-assets and Studio (load.js)
- Server: Go, only gorilla/websocket beyond the stdlib
- WebSocket in between

Also `exhibit/` is a multiplayer 3D gallery demo, `nano-pack` / `nano-publish` are pack and release scripts (Node, no dependencies), and `native/framepace.cpp` is for native hosts.

## Running it

```bash
bash run-tests.sh      # every check, needs go, node 22+, g++
cd server && go run ./cmd/server -addr :8080 -static ../web      # web/ needs nanoengine_min.js
# open http://localhost:8080/index.html in a few tabs
```

Common flags:

- `-token-key KEY`: turns on accounts, WebSocket then needs `?token=`
- `-data db.log`: FileStore, data survives restarts
- `-origins host1,host2`: restrict origins
- `-node n1 -nodes n1=wss://a/ws,n2=wss://b/ws`: cluster
- also `-checkpoint 5s`, `-demo-walls`, `-trust-proxy`

## Modules

The "Watch out" lines are the catches worth knowing before you use them.

### Server

**anticheat.go**: connection layer does Origin, HMAC tokens, per IP concurrency and connect rate, bans; message layer does rate, lane, length, slot, NaN, range, rate of change, with violation scoring.
Watch out: it can't detect cheats like aimbots or wallhacks, it only checks input is sane. The movement limits are placeholders, tune them to your world.

**room.go**: the server computes positions, clients only send input, so no teleport or speed hacks. Sequence numbers against replay, interest management, sphere vs static box collision.
Watch out: only position and facing; add jumping, combat and skills through `OnTick` / `OnJoin`. Snapshots are plain floats, no delta or quantisation.
For ground based scenes turn on `Planar` (off by default, free 3 axis movement), and `Sync({planar:true})` in the browser.

**rooms.go**: many rooms. Dropped entities are held 30s for resume (accounts by identity, anonymous by signed token), leaving deletes at once, empty rooms are collected, checkpoints.
Watch out: checkpoints only store id, position, facing and player identity. Save `UserData` and outside state yourself.

**cluster.go**: rendezvous hashing picks the node for a room, a dead node only moves its own rooms, wrong node answers 421.
Watch out: node list and health checks are your orchestrator's job. Brief split brain is possible during switchover, fixing it needs distributed leases.

**store.go**: a 5 method `Store` interface with memory and file versions.
Watch out: FileStore is single process only, bring Redis or SQL for several machines.

**accounts.go**: register and login (PBKDF2-SHA256), lockout, IP rate limit, versioned save API.
Watch out: rate counters and save locking only work within one process.

**chat.go**: chat with server stamped sender, control and bidi override characters filtered, rate limited.
Watch out: the server doesn't escape HTML, always display with `textContent`.

**world.go**: loads world geometry JSON and checks it at startup (spawn inside a wall is an error).

**collide.go / nano-collide.js**: push-out and raycast on static AABBs, both ends kept in step by 600+200 shared vectors (error 5e-7).
Watch out: not continuous, per step movement must be well under the thinnest wall; moving objects don't collide with each other.

**static.go**: precompressed br/gz, long cache for hashed files, no listings, no traversal.

### Browser and tools

**nano-pack.js**: checks GLB/glTF, hashed names, compression, manifest.
Watch out: bounds are a union in local space, not exact; no Draco/KTX2 compression, do that before packing.

**nano-assets.js**: SHA-256 check after download, with concurrency limit, retries, progress, optional Cache API.
Watch out: `.glb` is fully verified; external `.gltf` files are fetched by the engine, prefetch with `deps()` or use glb.

**nano-publish.js**: hashed names, SRI and precompression for scripts and styles. No minify or tree shaking.

**nano-pace.js**: JS port of FramePace's scheduling.
Watch out: it turns off the engine's own AdaptiveQuality. ResidencyHeap / BatchBuilder / PSO weren't ported.

**load.js (Studio)**: HUD, co-edited transforms, `streamModel`, layout export and import.
Watch out: still code plus an inspector, not a visual level editor; layouts only hold transforms.

**framepace.cpp**: for native use, not used in the browser (thread model doesn't fit).

## Protocol cheat sheet

App format `[kind u8][slot u16 LE][body]`

| kind | name | content |
|---|---|---|
| 1 | state | transform sync, relayed in the room |
| 2 | event | reliable room event |
| 3 | hello | up `{"room","resume"}`; down `[3][0][0]` + entity id u32 + `{"room","resume","resumed"}` |
| 4 | input | 20 bytes: `seq u32, ax ay az f32, buttons u32` |
| 5 | snapshot | server snapshot |
| 6 | error | error |
| 7 | leave | deliberate leave |
| 8 | chat | up is text; down `id u16, nameLen u8, name, text` |

## Gallery demo (exhibit/)

Visitors walk around, see each other, get a description near a pedestal, save favorites and chat. Models and gallery data are hash checked.

```bash
node exhibit/build.js --out dist          # add --models DIR for your own models
cd server && go run ./cmd/server -addr :8080 -static ../dist -world ../dist/hall.json \
     -token-key your-secret -data ../db.log
# open http://localhost:8080/
```

Without `-token-key` it's guest mode and favorites only last the session.

To change the gallery: edit `exhibit/hall.json`, run `node exhibit/tools/gen-solids.js exhibit/hall.json`, then build.
Walls and pedestals exist in this one file only, server and browser both read it, so what you see is what you bump into.

Tests check the data is valid, solids are fresh, every exhibit is reachable and normals face out. End to end they also try flying, wall hacking and editing files:
a changed model only fails that model, a changed `hall.json` stops the gallery from starting.

## Bugs hit along the way (all fixed)

- Go: build failed because `http.Server` has no `ReadBufferSize`; FEC never recovered since data frames weren't fed in; ping was sent as pong; a lost first frame was gone for good; `Close` on a nil conn panicked
- C++: didn't build on g++13 (atomic inside `vector<Job>`, unqualified `Job`, `build()` before `Ctx`, wrong tuple type); `FrameArena` returned out of bounds spans over the limit and dangled on same frame growth; `ResidencyHeap` walked `prev` from the head so eviction barely worked
- Later code: duplicate ban counter field, shared checkpoint json tag dropping a field, repeated handshake spawning ghost entities, `listening` logged too early

## Not tested yet (´∩｡• ᵕ •｡∩`)

- Rendering in a real browser. The cube setup in `index.html` and the engine calls in `exhibit.js` are copied from the Studio examples, tests use a fake engine. Visuals and mobile styling unchecked too
- Demo models are three generated shapes, not real art
- Real internet packet loss, high latency and mobile networks. WebSocket runs on TCP with head of line blocking, millisecond games like fighting or racing need WebRTC unreliable channels
- No load test. One snapshot packet per frame, 70 entities max, don't estimate concurrency from that
- Tokens in the URL end up in access logs, use short lifetimes and wss. gorilla's `CheckOrigin` in `wslat.go` allows everything, Origin is enforced by `Guard.Middleware`, so set `-origins` in production
