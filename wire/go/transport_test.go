package wire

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

// connectPair baut über TCP auf 127.0.0.1 eine Verbindung auf.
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
		t.Fatal("statischer Schlüssel des Initiators")
	}
	for _, n := range []int{0, 1, 1000, MaxPlaintext} {
		msg := bytes.Repeat([]byte{byte(n)}, n)
		for _, dir := range [][2]*SecureConn{{p.client, p.server}, {p.server, p.client}} {
			if err := Send(dir[0], msg); err != nil {
				t.Fatal(err)
			}
			got, err := Recv(dir[1])
			if err != nil || !bytes.Equal(got, msg) {
				t.Fatalf("%d Byte: %v", n, err)
			}
		}
	}
	if err := Send(p.client, make([]byte, MaxPlaintext+1)); !errors.Is(err, ErrMessageTooLarge) {
		t.Fatalf("65520 Byte angenommen: %v", err)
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
	// Gefälschte Nachricht: richtige Länge, falscher MAC.
	WriteFrame(p.client.Conn, bytes.Repeat([]byte{7}, 40))
	if _, err := Recv(p.server); !errors.Is(err, ErrConnection) {
		t.Fatalf("MAC-Fehler: %v", err)
	}
	// Die Verbindung ist geschlossen: der Client liest EOF.
	p.client.Conn.SetReadDeadline(time.Now().Add(2 * time.Second))
	if _, err := Recv(p.client); !errors.Is(err, io.EOF) {
		t.Fatalf("Verbindung nicht geschlossen: %v", err)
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
		t.Fatalf("Länge 0: %v", err)
	}
}

func TestHandshakeWrongAppKeyFailsSilently(t *testing.T) {
	cc, sc := cfgs(t)
	cc.AppKey = "falsch"
	start := time.Now()
	if _, err := connectPair(t, cc, sc); err == nil {
		t.Fatal("falscher appKey angenommen")
	}
	if time.Since(start) > 5*time.Second {
		t.Fatal("zu langsam")
	}
}

func TestHandshakeRejectedByRespond(t *testing.T) {
	cc, sc := cfgs(t)
	ln, _ := net.Listen("tcp", "127.0.0.1:0")
	defer ln.Close()
	go func() {
		conn, _ := ln.Accept()
		Accept(conn, sc, func(h, rs []byte) ([]byte, error) { return nil, errors.New("nein") })
	}()
	if _, _, err := Dial(context.Background(), "tcp", ln.Addr().String(), cc, nil); err == nil {
		t.Fatal("abgelehnter Handshake angenommen")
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
			t.Fatal("Handshake ohne Nachricht angenommen")
		}
	case <-time.After(3 * time.Second):
		t.Fatal("kein Timeout")
	}
}
