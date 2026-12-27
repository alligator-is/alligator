package main

// Access part of the test peer (PLANUNG 3.4, 3.5, 4e.4): access, revocations and load
// balancing. Part of main.go.

import (
	"context"
	"encoding/hex"
	"fmt"
	"slices"
	"strings"
	"time"

	alligator "alligator.is/go"
)

func newAccess(seed []byte, profile alligator.Profile, rootHex string, local []alligator.AccessFact, admission time.Duration) *alligator.Access {
	id, err := alligator.NewIdentity(seed, profile)
	if err != nil {
		fail(err.Error())
	}
	root, err := hex.DecodeString(rootHex)
	if err != nil {
		fail("invalid root")
	}
	az, err := alligator.NewAuthorizer(alligator.AuthorizerOptions{Profile: profile, Node: []byte(id.PeerID), Roots: [][]byte{root}, Access: local})
	if err != nil {
		fail(err.Error())
	}
	return &alligator.Access{Authorizer: az, Admission: admission}
}

// accessClient checks access like js/src/bin/peer.ts: first without token (tokens apply
// per peer as long as a connection is open, 8.5), then with token in the HELLO, then with $present.
func accessClient(addr string, cfg alligator.HandshakeConfig, tok alligator.TokenBundle) {
	svc := service()
	ctx, cancel := context.WithTimeout(context.Background(), 60*time.Second)
	defer cancel()
	open := func(refs [][]byte, tokens []alligator.TokenBundle) *alligator.RPCConn {
		sc, err := alligator.DialHello(ctx, "tcp", addr, cfg, alligator.Hello{ManifestHash: svc.ManifestHash, TokenRefs: refs})
		if err != nil {
			fail("Handshake: " + err.Error())
		}
		return alligator.ServeRPC(sc, svc, alligator.RPCConfig{Tokens: tokens})
	}
	// 1. without token: the server defers and closes after the deadline
	c0 := open(nil, nil)
	if _, err := alligator.InvokeName(ctx, c0, "echo", []any{"x"}); code(err) != alligator.CodeConnectionLost {
		fail(fmt.Sprint("not closed without token: ", err))
	}
	alligator.CloseRPC(c0)
	// 2. token in the HELLO: echo allowed, callback 403
	c1 := open(alligator.TokenRefsOf([]alligator.TokenBundle{tok}), []alligator.TokenBundle{tok})
	if v, err := alligator.InvokeName(ctx, c1, "echo", []any{"hi"}); err != nil || v != "hi" {
		fail(fmt.Sprint("echo: ", v, err))
	}
	if _, err := alligator.InvokeName(ctx, c1, "callback", []any{"x"}); code(err) != alligator.CodeForbidden {
		fail(fmt.Sprint("callback not 403: ", err))
	}
	alligator.CloseRPC(c1)
	time.Sleep(200 * time.Millisecond) // server sees the connection closed
	// 3. supplied later with $present: the deferred call then goes through
	c2 := open(nil, nil)
	res := make(chan any, 1)
	go func() {
		v, err := alligator.InvokeName(ctx, c2, "echo", []any{"late"})
		if err != nil {
			v = err
		}
		res <- v
	}()
	time.Sleep(100 * time.Millisecond)
	if err := alligator.PresentTokens(ctx, c2, []alligator.TokenBundle{tok}); err != nil {
		fail("$present: " + err.Error())
	}
	if v := <-res; v != "late" {
		fail(fmt.Sprint("echo after $present: ", v))
	}
	alligator.CloseRPC(c2)
}

func newRevocations(rootHex string, poll time.Duration, pqKey []byte) *alligator.RevocationStore {
	root, err := hex.DecodeString(rootHex)
	if err != nil {
		fail("invalid root")
	}
	s, err := alligator.NewRevocationStore([]alligator.RevocationRootConfig{{RootID: root, RootPQKey: pqKey}}, "", poll, time.Now())
	if err != nil {
		fail(err.Error())
	}
	return s
}

// revocationClient: echo works, entry at the client, echo 403 (as in js/src/bin/peer.ts).
func revocationClient(addr string, cfg alligator.HandshakeConfig, tok alligator.TokenBundle, rootHex string, entry []byte) {
	svc := service()
	ctx, cancel := context.WithTimeout(context.Background(), 60*time.Second)
	defer cancel()
	store := newRevocations(rootHex, time.Hour, tok.RootPQKey)
	sc, err := alligator.DialHello(ctx, "tcp", addr, cfg, alligator.Hello{ManifestHash: svc.ManifestHash, TokenRefs: alligator.TokenRefsOf([]alligator.TokenBundle{tok})})
	if err != nil {
		fail("Handshake: " + err.Error())
	}
	c := alligator.ServeRPC(sc, svc, alligator.RPCConfig{Tokens: []alligator.TokenBundle{tok}, Revocations: store})
	defer alligator.CloseRPC(c)
	if v, err := alligator.InvokeName(ctx, c, "echo", []any{"a"}); err != nil || v != "a" {
		fail(fmt.Sprint("echo: ", v, err))
	}
	if res, _ := alligator.AddRevocation(store, entry, time.Now()); res != "ok" {
		fail("entry: " + res)
	}
	t0 := time.Now()
	for {
		_, err := alligator.InvokeName(ctx, c, "echo", []any{"b"})
		if code(err) == alligator.CodeForbidden {
			return
		}
		if time.Since(t0) > 3*time.Second {
			fail(fmt.Sprint("not rejected after 3 s: ", err))
		}
		time.Sleep(50 * time.Millisecond)
	}
}

// Load balancing (PLANUNG 4e.4): -work, -work-fail and -load on the server.
var (
	workName string
	workFail int
	loadFlag bool
)

// balanceMethods: lb.work answers -work or the error -work-fail; -load offers node.load.*.
func balanceMethods() []alligator.ServiceMethod {
	var ms []alligator.ServiceMethod
	if workName != "" {
		ms = append(ms, alligator.ServiceMethod{Name: "lb.work", ID: 32, Handler: func(context.Context, alligator.Request) (any, error) {
			if workFail != 0 {
				return nil, alligator.NewCallError(uint64(workFail), "")
			}
			return workName, nil
		}})
	}
	if loadFlag {
		ms = append(ms, alligator.LoadMethods(alligator.NewLoadMeter(nil, 64, func() uint64 { return 0 }))...)
	}
	return ms
}

// tokenArg reads a token as hex (only the token) or in the text form alt1… (11.2).
func tokenArg(t string) alligator.TokenBundle {
	b, err := alligator.ParseTokenText(t)
	if !strings.HasPrefix(strings.ToLower(strings.TrimSpace(t)), "alt1") {
		var tok []byte
		tok, err = hex.DecodeString(t)
		b = alligator.TokenBundle{Token: tok}
	}
	if err != nil {
		fail("invalid token")
	}
	return b
}

// balanceClient distributes calls of lb.work round robin over exactly the given providers
// (dialed when needed) and prints the answers and the state of each provider. With group
// only providers that prove one of the groups with a token of the roots of access (4e.6). Then it
// goes on calling until the provider paused is paused: no call waits for a dial when others answer.
func balanceClient(cfg alligator.HandshakeConfig, local alligator.Hello, list string, calls int, access *alligator.Access, group, paused string) string {
	type prov struct {
		addr string
		peer alligator.PeerID
	}
	var ps []prov
	var peers []alligator.PeerID
	for _, x := range strings.Split(list, ",") {
		addr, peerText, _ := strings.Cut(x, "=")
		p, err := alligator.ParsePeerIDText(peerText)
		if err != nil {
			fail("invalid peer ID")
		}
		ps = append(ps, prov{addr, p})
		peers = append(peers, p)
	}
	b := alligator.NewBalancer(alligator.BalancerOptions{
		Providers: peers,
		Only:      true,
		Dial: func(ctx context.Context, peer alligator.PeerID) (*alligator.RPCConn, error) {
			for _, p := range ps {
				if p.peer == peer {
					c := cfg
					c.Remote = peer
					sc, err := alligator.DialHello(ctx, "tcp", p.addr, c, local)
					if err != nil {
						return nil, err
					}
					return alligator.ServeRPC(sc, nil, alligator.RPCConfig{Access: access}), nil
				}
			}
			return nil, fmt.Errorf("unknown provider")
		},
	})
	defer alligator.CloseBalancer(b)
	ctx, cancel := context.WithTimeout(context.Background(), 30*time.Second)
	defer cancel()
	names := map[string]bool{}
	ok := 0
	o := alligator.BalanceOptions{Mode: "roundRobin"}
	if group != "" {
		o.Needs = &alligator.Needs{Must: &alligator.Requirement{Groups: [][]string{strings.Split(group, ",")}}}
	}
	for range calls {
		v, err := alligator.BalancedCall(ctx, b, "lb.work", nil, o)
		if err != nil {
			fail("lb.work: " + err.Error())
		}
		names[fmt.Sprint(v)] = true
		ok++
	}
	state := map[string]string{}
	for _, p := range ps {
		state[alligator.PeerIDText(p.peer)] = alligator.ProviderState(b, p.peer)
	}
	if paused != "" {
		down, err := alligator.ParsePeerIDText(paused)
		if err != nil {
			fail("invalid peer ID")
		}
		for end := time.Now().Add(20 * time.Second); alligator.ProviderState(b, down) != "paused" && time.Now().Before(end); {
			_, _ = alligator.BalancedCall(ctx, b, "lb.work", nil, o)
			time.Sleep(50 * time.Millisecond)
		}
		// only this one: 5 s after its 429 the busy one may be asked again
		state[paused] = alligator.ProviderState(b, down)
	}
	var answered, states []string
	for n := range names {
		answered = append(answered, n)
	}
	for p, s := range state {
		states = append(states, p+":"+s)
	}
	slices.Sort(answered)
	slices.Sort(states)
	return fmt.Sprintf("balance ok=%d answered=%s states=%s", ok, strings.Join(answered, ","), strings.Join(states, ","))
}
