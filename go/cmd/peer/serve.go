package main

// Basic roles of the test peer: the server (serve) and the client flow (client).
// Part of main.go.

import (
	"bytes"
	"context"
	"crypto/rand"
	"fmt"
	"net"
	"time"

	alligator "alligator.is/go"
)

func serve(addr string, cfg alligator.HandshakeConfig, profile alligator.Profile, local alligator.Hello, rpc alligator.RPCConfig, limits alligator.Limits) {
	id, err := alligator.NewIdentity(cfg.Seed, profile)
	if err != nil {
		fail(err.Error())
	}
	if overQUIC {
		serveQUIC(addr, id, alligator.NodeConfig{Accept: alligator.AcceptConfig{Handshake: cfg}, Hello: local, RPC: rpc, Limits: limits})
	}
	ln, err := net.Listen("tcp", addr)
	if err != nil {
		fail(err.Error())
	}
	var onConn func(*alligator.RPCConn)
	if admin != nil {
		onConn = func(c *alligator.RPCConn) { alligator.TrackConn(admin, c, "in") }
	}
	var rpcFunc func() alligator.RPCConfig
	if node != nil {
		// own tokens from held/ change at run time (admin.tokens.*)
		rpcFunc = func() alligator.RPCConfig { return alligator.NodeRPC(node) }
	}
	svc := service()
	nc := alligator.NodeConfig{Accept: alligator.AcceptConfig{Handshake: cfg}, Hello: local, RPC: rpc, RPCFunc: rpcFunc, Limits: limits, OnConn: onConn}
	if localAt != "" {
		lln, err := alligator.ListenLocal(localAt)
		if err != nil {
			fail("local transport " + localAt + ": " + err.Error())
		}
		go alligator.ServeLocal(context.Background(), lln, svc, nc)
	}
	if announceSelf {
		a := ln.Addr().(*net.TCPAddr)
		proto := "ip4"
		if a.IP.To4() == nil {
			proto = "ip6"
		}
		b, err := alligator.ParseMultiaddr(fmt.Sprintf("/%s/%s/tcp/%d", proto, a.IP, a.Port))
		if err != nil {
			fail(err.Error())
		}
		alligator.SetAnnounce(rpc.Lookup, [][]byte{b})
	}
	if joinAddr != "" {
		// Register with the other node: keep the connection open, $lookup once (SPEC 4)
		jr, err := alligator.ParsePeerIDText(joinRemote)
		if err != nil {
			fail("join: invalid peer ID")
		}
		jc := cfg
		jc.Remote = jr
		sc, err := alligator.DialHello(context.Background(), "tcp", joinAddr, jc, alligator.Hello{Features: local.Features, ManifestHash: svc.ManifestHash})
		if err != nil {
			fail("join: " + err.Error())
		}
		j := alligator.ServeRPC(sc, svc, rpc)
		if _, err := alligator.LookupPeer(context.Background(), j, jr); err != nil {
			fail("join: " + err.Error())
		}
	}
	// mDNS (step 4.6): only with -mdns; can be switched off in node.json with "mdns": false
	mdnsAt := ""
	if mdnsFlag != "" && !mdnsOff {
		a := ln.Addr().(*net.TCPAddr)
		o := alligator.MDNSServeOptions{KNets: func() [][]byte { return [][]byte{alligator.NetKey(cfg.AppKey)} }, Peer: id.PeerID, TCPPort: uint16(a.Port),
			IPs: func() [][]byte { return alligator.LocalIPs(a.IP.String()) }}
		if mdnsFlag != "multicast" {
			o.Bind = mdnsFlag
		}
		r, err := alligator.ServeMDNS(o)
		if err != nil {
			fail("mDNS: " + err.Error())
		}
		mdnsAt = fmt.Sprintf(" mdns=%d", r.Addr().(*net.UDPAddr).Port)
	}
	// pkarr (step 4.7): only with -pkarr or "pkarr" in node.json; the addresses of the own
	// record, then again every 45 min
	relays := pkarrRelays
	if pkarrFlag != "" {
		relays = []string{pkarrFlag}
	}
	pkarrAt := ""
	if len(relays) > 0 {
		publish := func() error {
			nonce := make([]byte, 12)
			rand.Read(nonce)
			name, payload, err := alligator.CreatePkarr(&id, alligator.NetKey(cfg.AppKey), alligator.Announce(rpc.Lookup), uint64(time.Now().UnixMicro()), nonce)
			if err != nil {
				return err
			}
			for _, r := range relays {
				ctx, cancel := context.WithTimeout(context.Background(), 10*time.Second)
				err := alligator.PublishPkarr(ctx, r, name, payload, nil)
				cancel()
				if err != nil {
					return err
				}
			}
			return nil
		}
		if err := publish(); err != nil {
			fail("pkarr: " + err.Error())
		}
		go func() {
			for range time.Tick(alligator.PkarrRepublish) {
				publish()
			}
		}()
		pkarrAt = fmt.Sprintf(" pkarr=%d", len(relays))
	}
	fmt.Printf("listening %s %s%s%s\n", ln.Addr(), alligator.PeerIDText(id.PeerID), mdnsAt, pkarrAt)
	err = alligator.ServeListener(context.Background(), ln, svc, nc)
	fail(fmt.Sprint(err))
}

func client(addr string, cfg alligator.HandshakeConfig, local alligator.Hello, measure, phase2, fast bool, hisN int) {
	svc := service()
	local.ManifestHash = svc.ManifestHash
	ctx, cancel := context.WithTimeout(context.Background(), 60*time.Second)
	defer cancel()
	sc, err := dial(ctx, addr, cfg, local)
	if err != nil {
		fail("Handshake: " + err.Error())
	}
	if len(sc.RemoteHello.TokenRefs) != len(local.TokenRefs) || !bytes.Equal(sc.RemoteHello.ManifestHash, svc.ManifestHash) {
		fail("HELLO_R does not match")
	}
	// Phase 2: own limit above 64, so that the 65th call reaches the server (429).
	c := alligator.ServeRPC(sc, svc, alligator.RPCConfig{MaxOutbound: 128})
	defer alligator.CloseRPC(c)
	if phase2 {
		if err := phase2Client(ctx, c); err != nil {
			fail("phase 2: " + err.Error())
		}
		fmt.Println("ok phase2")
		return
	}
	if fast {
		seen, err := fastClient(ctx, c)
		if err != nil {
			fail("fast: " + err.Error())
		}
		fmt.Println("ok fast " + seen)
		return
	}
	if hisN >= 0 {
		if err := his(ctx, c, uint64(hisN)); err != nil {
			fail(err.Error())
		}
		fmt.Println("ok his")
		return
	}
	check := func(what string, ok bool) {
		if !ok {
			fail(what)
		}
	}
	same := func(a, b any) bool {
		x, err1 := alligator.EncodeValue(a)
		y, err2 := alligator.EncodeValue(b)
		return err1 == nil && err2 == nil && bytes.Equal(x, y)
	}
	if measure {
		// cold: $manifest and echo; warm: only echo (manifest in the cache)
		for range 2 {
			r, err := alligator.InvokeName(ctx, c, "echo", []any{"hi"})
			check(fmt.Sprintf("echo: %v", err), err == nil && r == "hi")
		}
		if cfg.Profile == alligator.ProfilePQ {
			// Profile pq: one more connection setup with known keys (normal case, SPEC 4.1)
			sc2, err := alligator.DialHello(ctx, "tcp", addr, cfg, local)
			check(fmt.Sprintf("second setup: %v", err), err == nil)
			sc2.Conn.Close()
		}
		fmt.Printf("ok level=%d\n", sc.Level)
		return
	}
	values := []any{
		"hi",
		map[any]any{"a": []any{uint64(1), int64(-2), 1.5, nil, true, []byte{1, 2, 3}}, "b": "ü", uint64(7): false},
		bytes.Repeat([]byte{0xab}, 60000),
	}
	for _, v := range values {
		r, err := alligator.InvokeName(ctx, c, "echo", []any{v})
		check(fmt.Sprintf("echo: %v", err), err == nil && same(r, v))
	}
	_, err = alligator.Invoke(ctx, c, 99, nil)
	check(fmt.Sprintf("unknown method: %v", err), code(err) == alligator.CodeNotFound)
	_, err = alligator.InvokeName(ctx, c, "echo", nil)
	check(fmt.Sprintf("echo without argument: %v", err), code(err) == alligator.CodeBadRequest)
	d, err := alligator.Describe(ctx, c)
	dm, _ := d.(map[any]any)
	em, _ := dm["echo"].(map[any]any)
	check(fmt.Sprintf("$describe: %v", err), err == nil && em["desc"] == "returns the argument")
	r, err := alligator.InvokeName(ctx, c, "callback", []any{"back"})
	check(fmt.Sprintf("callback: %v", err), err == nil && r == "back")
	for i := range 100 {
		r, err := alligator.Invoke(ctx, c, 8, []any{"hi"})
		check(fmt.Sprintf("echo %d: %v", i, err), err == nil && r == "hi")
	}
	// 50 concurrent calls: go out bundled and come back bundled.
	m0, _ := alligator.SentStats(c)
	errs := make(chan error, burst)
	for i := range burst {
		go func() {
			r, err := alligator.Invoke(ctx, c, 8, []any{uint64(i)})
			if err == nil && r != uint64(i) {
				err = fmt.Errorf("%d instead of %d", r, i)
			}
			errs <- err
		}()
	}
	for range burst {
		if err := <-errs; err != nil {
			check(fmt.Sprintf("concurrent calls: %v", err), false)
		}
	}
	m1, _ := alligator.SentStats(c)
	// over QUIC every call has a stream and a message of its own
	check(fmt.Sprintf("bundling: %d messages for %d calls", m1-m0, burst), m1-m0 < burst || overQUIC)
	fmt.Printf("ok level=%d\n", sc.Level)
}
