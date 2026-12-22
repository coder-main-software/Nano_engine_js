// NanoLink reference server wiring together transport, checks, accounts and saves, rooms (with resume), cluster routing, collision world and static files
//
// App envelope on top of wslat, 3 byte header [kind u8][slot u16 LE][body]
//
//\t1 state  Studio co-editing transform sync (relayed in room)    2 event  reliable room event relay
//\t3 hello  handshake/resume (rooms.go)                           4 input  player input (room.go)
//\t5 snapshot server snapshot                                     6 error  handshake error
package main

import (
	"context"
	"crypto/hmac"
	"crypto/sha256"
	"flag"
	"log"
	"net"
	"net/http"
	"os"
	"os/signal"
	"strings"
	"syscall"
	"time"

	"nano/wslat"
)

func main() {
	addr := flag.String("addr", ":8080", "listen address")
	static := flag.String("static", ".", "static files dir")
	origins := flag.String("origins", "", "allowed Origin hosts, comma separated; empty = no check (set this in production)")
	tokenKey := flag.String("token-key", "", "non-empty enables accounts, WebSocket then needs ?token= (issued by /api/login)")
	trustProxy := flag.Bool("trust-proxy", false, "trust X-Forwarded-For, only behind your own reverse proxy")
	data := flag.String("data", "", "FileStore log path; empty = in memory (lost on restart)")
	node := flag.String("node", "", "this node's id (cluster mode)")
	nodes := flag.String("nodes", "", "cluster nodes id=wss://host/ws,id=... (clients must pass ?room=)")
	checkpoint := flag.Duration("checkpoint", 5*time.Second, "room checkpoint interval (needs -data to survive restarts)")
	worldFile := flag.String("world", "", "world geometry JSON (see world.go; server and browser must use the same file)")
	walls := flag.Bool("demo-walls", false, "put a demo wall in rooms (upright wall at x∈[5,6])")
	flag.Parse()

	var store wslat.Store = wslat.NewMemStore()
	if *data != "" {
		fs, err := wslat.OpenFileStore(*data)
		if err != nil {
			log.Fatal(err)
		}
		defer fs.Close()
		store = fs
	}
	var allowed []string
	if *origins != "" {
		allowed = strings.Split(*origins, ",")
	}
	guard := wslat.NewGuard(wslat.GuardConfig{
		Rules: wslat.NanoLinkRules(), AllowedOrigins: allowed, TokenKey: []byte(*tokenKey),
		TrustProxy: *trustProxy, BanStore: store,
		OnViolation: func(v wslat.Violation) {
			log.Printf("violation ip=%s code=%s score=%.0f kicked=%v %s", v.IP, v.Code, v.Score, v.Kicked, v.Detail)
		},
	})

	var world *wslat.StaticWorld
	if *walls {
		world = wslat.NewStaticWorld([]wslat.AABB{{Min: [3]float32{5, -5, -50}, Max: [3]float32{6, 5, 50}}}, 4)
	}
	// resume token key, derived from token-key when set so every node accepts it
	var resumeKey []byte
	if *tokenKey != "" {
		h := hmac.New(sha256.New, []byte(*tokenKey))
		h.Write([]byte("nano-resume-v1"))
		resumeKey = h.Sum(nil)
	}
	newRoom := func(id string) wslat.RoomConfig {
		return wslat.RoomConfig{TickRate: 30, Speed: 6, Bounds: 100, MaxPlayers: 64, World: world}
	}
	if *worldFile != "" {
		spec, err := wslat.LoadWorldSpec(*worldFile)
		if err != nil {
			log.Fatalf("failed to load world file: %v", err)
		}
		newRoom = func(id string) wslat.RoomConfig {
			return spec.RoomConfig(wslat.RoomConfig{TickRate: 30, Speed: 6, MaxPlayers: 64})
		}
		log.Printf("world: bounds=%g solids=%d spawn=%v", spec.Bounds, len(spec.Solids), spec.Spawn)
	}
	mgr := wslat.NewManager(wslat.ManagerConfig{Store: store, Key: resumeKey, CheckpointEvery: *checkpoint, NewRoom: newRoom})
	go mgr.Run(context.Background())
	go func() { // checkpoint before exit so a restart picks up where we left off
		c := make(chan os.Signal, 1)
		signal.Notify(c, syscall.SIGINT, syscall.SIGTERM)
		<-c
		mgr.CheckpointAll()
		os.Exit(0)
	}()

	var cluster *wslat.Cluster
	if *nodes != "" {
		var ns []wslat.Node
		for _, p := range strings.Split(*nodes, ",") {
			kv := strings.SplitN(p, "=", 2)
			if len(kv) == 2 {
				ns = append(ns, wslat.Node{ID: kv[0], URL: kv[1]})
			}
		}
		cluster = wslat.NewCluster(*node, ns)
	}

	hub := wslat.NewHub(wslat.ServerOptions{
		OnMessage: guard.Wrap(func(s *wslat.Session, f wslat.Frame) {
			if len(f.Payload) < 3 {
				return
			}
			kind, body := f.Payload[0], f.Payload[3:]
			switch kind {
			case wslat.KindHello:
				forced := ""
				if cluster != nil {
					forced = cluster.BoundRoom(s)
				}
				reply, err := mgr.HelloIn(s, guard.UID(s), body, forced)
				if err != nil {
					s.Send(wslat.LaneControl, 0, wslat.ErrorFrame(err))
					return
				}
				s.Send(wslat.LaneControl, 0, reply)
			case wslat.KindInput:
				mgr.Input(s, body)
			case wslat.KindLeave:
				mgr.Leave(s)
			case wslat.KindChat:
				if room := mgr.RoomOf(s); room != nil {
					room.Chat(s, guard.UID(s), body)
				}
			case wslat.KindState, wslat.KindEvent:
				if room := mgr.RoomOf(s); room != nil {
					p := append([]byte(nil), f.Payload...) // the de-jitter buffer still holds this payload, copy before relaying
					lane, slot := uint8(wslat.LaneControl), uint16(0)
					if kind == wslat.KindState {
						lane, slot = wslat.LaneState, uint16(f.Payload[1])|uint16(f.Payload[2])<<8
					}
					room.BroadcastExcept(s, lane, slot, p)
				}
			}
		}),
	})

	var ws http.Handler = guard.Middleware(hub)
	if cluster != nil {
		ws = cluster.Enforce(ws)
	}
	mux := http.NewServeMux()
	mux.Handle("/ws", ws)
	if *tokenKey != "" {
		acct := wslat.NewAccounts(wslat.AccountsConfig{Store: store, Guard: guard})
		mux.Handle("/api/", acct.Handler())
	}
	if cluster != nil {
		mux.Handle("/api/route", cluster.RouteHandler())
	}
	mux.Handle("/", wslat.StaticHandler(wslat.StaticOptions{Dir: *static}))
	ln, err := net.Listen("tcp", *addr) // print ready only once listening, scripts and tests watch this line
	if err != nil {
		log.Fatal(err)
	}
	log.Printf("nano-link listening on %s (static=%s accounts=%v cluster=%v walls=%v)", ln.Addr(), *static, *tokenKey != "", cluster != nil, *walls)
	log.Fatal(http.Serve(ln, mux))
}
