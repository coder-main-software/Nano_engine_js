package wslat

import (
	"context"
	"fmt"
	"net/http/httptest"
	"strings"
	"sync"
	"testing"
	"time"

	"github.com/gorilla/websocket"
)

func newTestLink(k int) *link {
	return newLink(nil, k, 1<<20, JitterConfig{Min: time.Millisecond, Max: 20 * time.Millisecond, Base: time.Millisecond, FrameDur: time.Millisecond})
}

// 编 k 帧加校验，扔掉一帧，接收端应该能按顺序完整还原
func TestFECRecoversSingleLoss(t *testing.T) {
	const k = 4
	for drop := 0; drop < k; drop++ {
		enc := newFECEncoder(k)
		rx := newTestLink(k)
		var wire [][]byte
		buf := make([]byte, HeaderSize+MaxPayload)
		for i := 0; i < k; i++ {
			p := []byte(strings.Repeat("x", i*7+1) + fmt.Sprint(i))
			g, idx, par := enc.Add(p)
			n := Encode(buf, Frame{Type: TData, Lane: LaneInput, Seq: uint32(i), Group: g, Index: idx, Payload: p})
			wire = append(wire, append([]byte(nil), buf[:n]...))
			if par != nil {
				m := Encode(buf, Frame{Type: TParity, Lane: LaneInput, Seq: uint32(i), Group: g, Index: idx, Payload: par})
				wire = append(wire, append([]byte(nil), buf[:m]...))
			}
		}
		var got []string
		for i, w := range wire {
			if i == drop {
				continue
			}
			rx.ingest(w, func(f Frame) { got = append(got, string(f.Payload)) })
		}
		if len(got) != k {
			t.Fatalf("drop=%d: want %d msgs, got %d (%v)", drop, k, len(got), got)
		}
		for i := 0; i < k; i++ {
			want := strings.Repeat("x", i*7+1) + fmt.Sprint(i)
			if got[i] != want {
				t.Fatalf("drop=%d msg %d: want %q got %q", drop, i, want, got[i])
			}
		}
	}
}

// 真 WebSocket 走一遍：上行、广播下行、RTT 探针有读数
func TestEndToEndAndRTT(t *testing.T) {
	var mu sync.Mutex
	var srvGot []string
	hub := NewHub(ServerOptions{PingEvery: 20 * time.Millisecond, OnMessage: func(s *Session, f Frame) {
		mu.Lock()
		srvGot = append(srvGot, string(f.Payload))
		mu.Unlock()
		s.Send(LaneControl, 0, []byte("echo:"+string(f.Payload)))
	}})
	ts := httptest.NewServer(hub)
	defer ts.Close()

	var cmu sync.Mutex
	var cliGot []string
	ctx, cancel := context.WithCancel(context.Background())
	defer cancel()
	url := "ws" + strings.TrimPrefix(ts.URL, "http")
	cl, err := Dial(ctx, ClientOptions{URL: url, Dialer: websocket.DefaultDialer, PingEvery: 20 * time.Millisecond,
		OnMessage: func(f Frame) { cmu.Lock(); cliGot = append(cliGot, string(f.Payload)); cmu.Unlock() }})
	if err != nil {
		t.Fatal(err)
	}
	go cl.Run(ctx)
	for i := 0; i < 20; i++ {
		cl.Send(LaneControl, 0, []byte(fmt.Sprint("m", i)))
	}
	deadline := time.Now().Add(3 * time.Second)
	for time.Now().Before(deadline) {
		cmu.Lock()
		n := len(cliGot)
		cmu.Unlock()
		srtt, _, _ := cl.rtt.Get()
		if n >= 20 && srtt > 0 {
			break
		}
		time.Sleep(10 * time.Millisecond)
	}
	mu.Lock()
	defer mu.Unlock()
	cmu.Lock()
	defer cmu.Unlock()
	if len(srvGot) != 20 || len(cliGot) != 20 {
		t.Fatalf("server got %d, client got %d (want 20/20)", len(srvGot), len(cliGot))
	}
	for i := 0; i < 20; i++ {
		if srvGot[i] != fmt.Sprint("m", i) || cliGot[i] != "echo:"+fmt.Sprint("m", i) {
			t.Fatalf("order broken at %d: %q / %q", i, srvGot[i], cliGot[i])
		}
	}
	srtt, _, _ := cl.rtt.Get()
	if srtt <= 0 || srtt > time.Second {
		t.Fatalf("srtt not measured sanely: %v", srtt)
	}
	t.Logf("srtt=%v", srtt)
}
