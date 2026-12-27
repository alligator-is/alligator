package main

import (
	"bytes"
	"context"
	"errors"
	"fmt"
	"net"
	"testing"

	alligator "alligator.is/go"
)

// connect starts a node with methods() and connects a caller to it, in this process over
// 127.0.0.1, with fixed test keys and without node.json.
func connect(t *testing.T) *alligator.RPCConn {
	ctx, cancel := context.WithCancel(context.Background())
	t.Cleanup(cancel)
	service, err := alligator.NewService(methods())
	if err != nil {
		t.Fatal(err)
	}
	ln, err := net.Listen("tcp", "127.0.0.1:0")
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { ln.Close() })
	server := alligator.HandshakeConfig{Profile: alligator.ProfilePQ, AppKey: "test", Seed: bytes.Repeat([]byte{2}, 32)}
	go alligator.ServeListener(ctx, ln, service, alligator.NodeConfig{Accept: alligator.AcceptConfig{Handshake: server}})

	id, err := alligator.NewIdentity(server.Seed, server.Profile)
	if err != nil {
		t.Fatal(err)
	}
	caller := alligator.HandshakeConfig{Profile: server.Profile, AppKey: server.AppKey, Seed: bytes.Repeat([]byte{1}, 32), Remote: id.PeerID}
	sc, err := alligator.DialHello(ctx, "tcp", ln.Addr().String(), caller, alligator.Hello{})
	if err != nil {
		t.Fatal(err)
	}
	conn := alligator.ServeRPC(sc, nil, alligator.RPCConfig{})
	t.Cleanup(func() { alligator.CloseRPC(conn) })
	return conn
}

func TestHelloGreets(t *testing.T) {
	r, err := alligator.Call(t.Context(), connect(t), "my-service.hello", "Anna")
	if err != nil || r != "Hello, Anna!" {
		t.Fatalf("%v, %v", r, err)
	}
}

func TestHelloRefusesANumber(t *testing.T) {
	_, err := alligator.Call(t.Context(), connect(t), "my-service.hello", 42)
	var e *alligator.CallError
	if !errors.As(err, &e) || e.Code != 400 {
		t.Fatalf("%v", err)
	}
}

func TestPlayMovesAndEndsWithThePoints(t *testing.T) {
	s, err := alligator.Source(t.Context(), connect(t), "my-service.play", 5)
	if err != nil {
		t.Fatal(err)
	}
	var last any
	for position, err := range alligator.Items(t.Context(), s) {
		if err != nil {
			t.Fatal(err)
		}
		last = position
	}
	// positions may be missing, the result is not; over TCP the newest one always arrives
	if fmt.Sprint(last) != "[5 0]" {
		t.Fatalf("last position %v", last)
	}
	points, err := alligator.StreamResult(t.Context(), s)
	if err != nil || points != uint64(50) {
		t.Fatalf("%v, %v", points, err)
	}
}
