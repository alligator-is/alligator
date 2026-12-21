package alligator

import (
	"bytes"
	"context"
	"errors"
	"io"
	"net"
	"testing"
	"time"
)

type pair struct {
	client, server *SecureConn
	helloI, helloR []byte
}

func seedOf(b byte) []byte { return bytes.Repeat([]byte{b}, 32) }

// connectPair establishes a connection over TCP on 127.0.0.1.
func connectPair(t *testing.T, clientCfg HandshakeConfig, serverCfg AcceptConfig) (*pair, error) {
	t.Helper()
	ln, err := net.Listen("tcp", "127.0.0.1:0")
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { ln.Close() })
	type res struct {
		sc     *SecureConn
		helloI []byte
		err    error
	}
	ch := make(chan res, 1)
	go func() {
		conn, err := ln.Accept()
		if err != nil {
			ch <- res{err: err}
			return
		}
		var got []byte
		sc, err := Accept(conn, serverCfg, func(h, rs []byte) ([]byte, error) {
			got = h
			return []byte("hello-r"), nil
		})
		ch <- res{sc, got, err}
	}()
	c, helloR, err := Dial(context.Background(), "tcp", ln.Addr().String(), clientCfg, []byte("hello-i"))
	r := <-ch
	if err != nil {
		return nil, err
	}
	if r.err != nil {
		return nil, r.err
	}
	return &pair{c, r.sc, r.helloI, helloR}, nil
}

func cfgs(t *testing.T) (HandshakeConfig, AcceptConfig) {
	server, err := NewIdentity(seedOf(2), ProfileClassic)
	if err != nil {
		t.Fatal(err)
	}
	return HandshakeConfig{Profile: ProfileClassic, AppKey: "test", Seed: seedOf(1), Remote: server.PeerID},
		AcceptConfig{Handshake: HandshakeConfig{Profile: ProfileClassic, AppKey: "test", Seed: seedOf(2)}, FailureDelay: -1}
}

func TestTransportRoundTrip(t *testing.T) {
	cc, sc := cfgs(t)
	p, err := connectPair(t, cc, sc)
	if err != nil {
		t.Fatal(err)
	}
	if string(p.helloI) != "hello-i" || string(p.helloR) != "hello-r" {
		t.Fatalf("HELLO: %q %q", p.helloI, p.helloR)
	}
	if !bytes.Equal(p.server.RemoteStatic, PeerIDX25519(mustID(t, seedOf(1)).PeerID)) {
		t.Fatal("static key of the initiator")
	}
	for _, n := range []int{0, 1, 1000, MaxPlaintext} {
		msg := bytes.Repeat([]byte{byte(n)}, n)
		for _, dir := range [][2]*SecureConn{{p.client, p.server}, {p.server, p.client}} {
			if err := Send(dir[0], msg); err != nil {
				t.Fatal(err)
			}
			got, err := Recv(dir[1])
			if err != nil || !bytes.Equal(got, msg) {
				t.Fatalf("%d bytes: %v", n, err)
			}
		}
	}
	if err := Send(p.client, make([]byte, MaxPlaintext+1)); !errors.Is(err, ErrMessageTooLarge) {
		t.Fatalf("65520 bytes accepted: %v", err)
	}
}

func mustID(t *testing.T, seed []byte) Identity {
	id, err := NewIdentity(seed, ProfileClassic)
	if err != nil {
		t.Fatal(err)
	}
	return id
}

func TestTransportMACError(t *testing.T) {
	cc, sc := cfgs(t)
	p, err := connectPair(t, cc, sc)
	if err != nil {
		t.Fatal(err)
	}
	// Forged message: correct length, wrong MAC.
	WriteFrame(p.client.Conn, bytes.Repeat([]byte{7}, 40))
	if _, err := Recv(p.server); !errors.Is(err, ErrConnection) {
		t.Fatalf("MAC error: %v", err)
	}
	// The connection is closed: the client reads EOF.
	p.client.Conn.SetReadDeadline(time.Now().Add(2 * time.Second))
	if _, err := Recv(p.client); !errors.Is(err, io.EOF) {
		t.Fatalf("connection not closed: %v", err)
	}
}

func TestTransportZeroLength(t *testing.T) {
	cc, sc := cfgs(t)
	p, err := connectPair(t, cc, sc)
	if err != nil {
		t.Fatal(err)
	}
	p.client.Conn.Write([]byte{0, 0})
	if _, err := Recv(p.server); !errors.Is(err, ErrConnection) {
		t.Fatalf("length 0: %v", err)
	}
}

func TestHandshakeWrongAppKeyFailsSilently(t *testing.T) {
	cc, sc := cfgs(t)
	cc.AppKey = "wrong"
	start := time.Now()
	if _, err := connectPair(t, cc, sc); err == nil {
		t.Fatal("wrong appKey accepted")
	}
	if time.Since(start) > 5*time.Second {
		t.Fatal("too slow")
	}
}

func TestHandshakeRejectedByRespond(t *testing.T) {
	cc, sc := cfgs(t)
	ln, _ := net.Listen("tcp", "127.0.0.1:0")
	defer ln.Close()
	go func() {
		conn, _ := ln.Accept()
		Accept(conn, sc, func(h, rs []byte) ([]byte, error) { return nil, errors.New("no") })
	}()
	if _, _, err := Dial(context.Background(), "tcp", ln.Addr().String(), cc, nil); err == nil {
		t.Fatal("rejected handshake accepted")
	}
}

func TestHandshakeTimeout(t *testing.T) {
	_, sc := cfgs(t)
	sc.Timeout = 200 * time.Millisecond
	a, b := net.Pipe()
	defer b.Close()
	done := make(chan error, 1)
	go func() {
		_, err := Accept(a, sc, func(h, rs []byte) ([]byte, error) { return nil, nil })
		done <- err
	}()
	select {
	case err := <-done:
		if err == nil {
			t.Fatal("handshake without message accepted")
		}
	case <-time.After(3 * time.Second):
		t.Fatal("no timeout")
	}
}
