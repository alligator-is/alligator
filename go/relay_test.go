package alligator

// Relay (step 4b.3, PLANUNG R1–R9): a caller reaches a target through a relay node; inside
// runs a complete connection over the items of two duplex calls.

import (
	"bytes"
	"context"
	"testing"
	"time"
)

// streamCode opens a stream and returns the code it ends with.
func streamCode(t *testing.T, c *RPCConn, m string, args ...any) uint64 {
	t.Helper()
	ctx, cancel := context.WithTimeout(context.Background(), 15*time.Second)
	defer cancel()
	s, err := OpenStreamName(ctx, c, m, args)
	if err != nil {
		return callCodeOf(err)
	}
	_, err = StreamRecv(ctx, s)
	return callCodeOf(err)
}

func TestCallThroughTheRelay(t *testing.T) {
	ctx, cancel := context.WithTimeout(context.Background(), 30*time.Second)
	defer cancel()
	_, dial := loadNode(t, `, "relay": {"serve": true}`)
	// the target B (seed 31): a node without IP of its own that only serves echo
	bRel := dial(31, `right("node.relay.reserve"); right("node.relay.accept");`)
	ln, err := RelayListen(ctx, bRel)
	if err != nil {
		t.Fatal(err)
	}
	svc, _ := NewService([]ServiceMethod{{Name: "echo", ID: 8, Handler: func(_ context.Context, c Request) (any, error) { return c.Args[0], nil }}})
	ac := AcceptConfig{Handshake: HandshakeConfig{Profile: ProfileClassic, AppKey: "test", Seed: seedOf(31)}, FailureDelay: -1}
	go ServeListener(ctx, ln, svc, NodeConfig{Accept: ac})

	aRel := dial(32, `right("node.relay.connect");`)
	hc := HandshakeConfig{Profile: ProfileClassic, AppKey: "test", Seed: seedOf(32), Remote: PeerID(peerOf(31))}
	var sc *SecureConn
	for range 100 { // until the reservation is there
		if sc, err = RelayConnect(ctx, aRel, hc, Hello{}); err == nil {
			break
		}
		time.Sleep(20 * time.Millisecond)
	}
	if err != nil {
		t.Fatal(err)
	}
	if sc.Conn.RemoteAddr().Network() != "relay" {
		t.Fatal("no IP inside (R8)")
	}
	inner := ServeRPC(sc, nil, RPCConfig{})
	// 40 KB there and back: several items of at most 16 KiB
	big := make([]byte, 40_000)
	for i := range big {
		big[i] = byte(i)
	}
	v, err := InvokeName(ctx, inner, "echo", []any{big})
	if err != nil || !bytes.Equal(v.([]byte), big) {
		t.Fatal("echo:", err)
	}
	// graceful close works over the relay (empty item = end of a direction, R7)
	CloseRPCGracefully(inner, 2*time.Second)

	// errors (R2, R4, R5)
	if code := streamCode(t, aRel, "node.relay.connect", []byte(peerOf(33))); code != CodeUnreachable {
		t.Fatal("no reservation:", code)
	}
	if code := streamCode(t, aRel, "node.relay.connect", []byte(peerOf(32))); code != CodeBadRequest {
		t.Fatal("to oneself:", code)
	}
	if code := streamCode(t, bRel, "node.relay.accept", uint64(999)); code != CodeNotFound {
		t.Fatal("unknown conn-id:", code)
	}
	if code := streamCode(t, dial(33, `right("admin.status");`), "node.relay.connect", []byte(peerOf(31))); code != CodeForbidden {
		t.Fatal("without a right:", code)
	}
	// a second reservation replaces the first, whose listener ends (R3)
	again, err := RelayListen(ctx, bRel)
	if err != nil {
		t.Fatal(err)
	}
	defer again.Close()
	done := make(chan error, 1)
	go func() { _, err := ln.Accept(); done <- err }()
	select {
	case err := <-done:
		if err == nil {
			t.Fatal("the first reservation is still open")
		}
	case <-time.After(5 * time.Second):
		t.Fatal("the first reservation did not end")
	}
}

func TestRelayOffByDefault(t *testing.T) {
	_, dial := loadNode(t, "")
	c := dial(31, `right("node.relay.reserve");`)
	if code := streamCode(t, c, "node.relay.reserve"); code != CodeNotFound {
		t.Fatal(code)
	}
}
