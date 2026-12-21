package alligator

import (
	"bytes"
	"context"
	"iter"
	"net"
	"testing"
	"time"
)

// Byte budget (SPEC 6.5): above the budget the connection stops reading; fetching
// frees it.
func TestByteBudget(t *testing.T) {
	seed := bytes.Repeat([]byte{2}, 32)
	svc, err := NewService([]ServiceMethod{
		{Name: "who", ID: 8, Handler: func(context.Context, Request) (any, error) { return "b", nil }},
		{Name: "big", ID: 9, Kind: KindOutput, Stream: func(ctx context.Context, req Request, _ iter.Seq2[any, error], out func(any) error) (any, error) {
			for i := range 12 {
				if err := out(bytes.Repeat([]byte{byte(i)}, 20_000)); err != nil {
					return nil, err
				}
			}
			return uint64(12), nil
		}},
	})
	if err != nil {
		t.Fatal(err)
	}
	ln, err := net.Listen("tcp", "127.0.0.1:0")
	if err != nil {
		t.Fatal(err)
	}
	ctx, cancel := context.WithCancel(context.Background())
	defer cancel()
	go ServeListener(ctx, ln, svc, NodeConfig{Accept: AcceptConfig{Handshake: HandshakeConfig{Profile: ProfileClassic, AppKey: "test", Seed: seed}}})
	id, _ := NewIdentity(seed, ProfileClassic)
	cfg := HandshakeConfig{Profile: ProfileClassic, AppKey: "test", Seed: bytes.Repeat([]byte{1}, 32), Remote: id.PeerID}
	sc, err := DialHello(ctx, "tcp", ln.Addr().String(), cfg, Hello{})
	if err != nil {
		t.Fatal(err)
	}
	const budget = 50_000
	c := ServeRPC(sc, nil, RPCConfig{MaxBufferedBytes: budget})
	defer CloseRPC(c)

	s, err := Source(ctx, c, "big")
	if err != nil {
		t.Fatal(err)
	}
	waitFor(t, "budget reached", func() bool { return BufferedBytes(c) > budget })
	// The read loop stands still: another call does not get its answer.
	who := make(chan any, 1)
	go func() { r, _ := Call(ctx, c, "who"); who <- r }()
	select {
	case <-who:
		t.Fatal("answer read despite full budget")
	case <-time.After(150 * time.Millisecond):
	}
	if n := BufferedBytes(c); n > budget+MaxPlaintext {
		t.Fatalf("more than one message above the budget: %d", n)
	}
	n := 0
	for v, err := range Items(ctx, s) {
		if err != nil {
			t.Fatal(err)
		}
		if v.([]byte)[0] != byte(n) {
			t.Fatalf("item %d: %d", n, v.([]byte)[0])
		}
		n++
	}
	if n != 12 {
		t.Fatalf("%d Items", n)
	}
	if r, err := StreamResult(ctx, s); err != nil || r != uint64(12) {
		t.Fatalf("result: %v %v", r, err)
	}
	if r := <-who; r != "b" {
		t.Fatalf("who: %v", r)
	}
	if n := BufferedBytes(c); n != 0 {
		t.Fatalf("budget not freed: %d", n)
	}
}
