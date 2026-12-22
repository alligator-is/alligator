package main

// Discovery part of the test peer (PLANUNG 4.5–4.7): pkarr, mDNS and finding addresses,
// with their flags. Part of main.go.

import (
	"context"
	"fmt"
	"time"

	alligator "alligator.is/go"
)

var mdnsFlag string
var mdnsOff bool
var pkarrFlag string
var pkarrRelays []string

// pkarrClient (PLANUNG 4.7, same as in js/src/bin/peer.ts): fetch the entry from the relay,
// open it, filter addresses like foreign ones, dial and call echo.
func pkarrClient(cfg alligator.HandshakeConfig, target alligator.PeerID, relay string, loopback bool) string {
	ctx, cancel := context.WithTimeout(context.Background(), 30*time.Second)
	defer cancel()
	payload, err := alligator.FetchPkarr(ctx, relay, target)
	if err != nil {
		fail("pkarr: " + err.Error())
	}
	if payload == nil {
		return "ok pkarr none"
	}
	addrs, _, e := alligator.OpenPkarr(payload, target, alligator.NetKey(cfg.AppKey), uint64(time.Now().UnixMicro()))
	if e != "" {
		return "ok pkarr error=" + e
	}
	dialable := addrs
	if !loopback {
		dialable = alligator.DialableForeignAddrs(addrs)
	}
	if len(dialable) > 0 {
		svc := service()
		tc := cfg
		tc.Remote = target
		sc, err := alligator.DialAddrs(ctx, dialable, tc, alligator.Hello{ManifestHash: svc.ManifestHash})
		if err != nil {
			fail("dial: " + err.Error())
		}
		c := alligator.ServeRPC(sc, svc, alligator.RPCConfig{})
		if v, err := alligator.InvokeName(ctx, c, "echo", []any{"hi"}); err != nil || v != "hi" {
			fail(fmt.Sprint("echo: ", v, err))
		}
		alligator.CloseRPC(c)
	}
	return fmt.Sprintf("ok pkarr addrs=%d dialable=%d", len(addrs), len(dialable))
}

// mdnsClient (PLANUNG 4.6, same as in js/src/bin/peer.ts): look up target via mDNS,
// dial and call echo.
func mdnsClient(cfg alligator.HandshakeConfig, target alligator.PeerID, at string) string {
	ctx := context.Background()
	addrs, err := alligator.FindMDNS(ctx, alligator.MDNSFindOptions{KNet: alligator.NetKey(cfg.AppKey), Peer: target, To: at})
	if err != nil {
		fail("mDNS: " + err.Error())
	}
	if len(addrs) > 0 {
		svc := service()
		tc := cfg
		tc.Remote = target
		sc, err := alligator.DialAddrs(ctx, addrs, tc, alligator.Hello{ManifestHash: svc.ManifestHash})
		if err != nil {
			fail("dial: " + err.Error())
		}
		c := alligator.ServeRPC(sc, svc, alligator.RPCConfig{})
		if v, err := alligator.InvokeName(ctx, c, "echo", []any{"hi"}); err != nil || v != "hi" {
			fail(fmt.Sprint("echo: ", v, err))
		}
		alligator.CloseRPC(c)
	}
	return fmt.Sprintf("ok mdns addrs=%d", len(addrs))
}

// Finding addresses (PLANUNG 4.5, same as in js/src/bin/peer.ts): ask the node for the
// record of target, take it over, filter, dial and call echo.
var announceSelf bool
var joinAddr, joinRemote string

func findClient(addr string, cfg alligator.HandshakeConfig, target alligator.PeerID, loopback bool) string {
	ctx := context.Background()
	svc := service()
	sc, err := alligator.DialHello(ctx, "tcp", addr, cfg, alligator.Hello{ManifestHash: svc.ManifestHash})
	if err != nil {
		fail("Handshake: " + err.Error())
	}
	c := alligator.ServeRPC(sc, svc, alligator.RPCConfig{})
	recs, err := alligator.LookupPeer(ctx, c, target)
	if err != nil {
		fail("$lookup: " + err.Error())
	}
	list := make([]any, len(recs))
	for i, r := range recs {
		list[i] = r
	}
	r, ok := alligator.TakeLookupResult(alligator.NewAddressBook(0), target, list, uint64(time.Now().UnixMilli()))
	alligator.CloseRPC(c)
	if !ok {
		fail("$lookup: no record")
	}
	dialable := r.Addrs
	if !loopback {
		dialable = alligator.DialableForeignAddrs(r.Addrs)
	}
	if len(dialable) > 0 {
		tc := cfg
		tc.Remote = target
		sc2, err := alligator.DialAddrs(ctx, dialable, tc, alligator.Hello{ManifestHash: svc.ManifestHash})
		if err != nil {
			fail("dial: " + err.Error())
		}
		c2 := alligator.ServeRPC(sc2, svc, alligator.RPCConfig{})
		if v, err := alligator.InvokeName(ctx, c2, "echo", []any{"hi"}); err != nil || v != "hi" {
			fail(fmt.Sprint("echo: ", v, err))
		}
		alligator.CloseRPC(c2)
	}
	return fmt.Sprintf("ok find addrs=%d dialable=%d", len(r.Addrs), len(dialable))
}
