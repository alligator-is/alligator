package alligator

import (
	"context"
	"encoding/hex"
	"os"
	"path/filepath"
	"slices"
	"strings"
	"testing"
	"time"
)

// groupNode runs a provider with own tokens in held/; work answers its name (4e.6).
func groupNode(t *testing.T, seed byte, name string, held ...TokenBundle) *RunningNode {
	t.Helper()
	rootID, _, _ := OwnRootID(seedOf(7), ProfileClassic)
	dir := t.TempDir()
	os.WriteFile(filepath.Join(dir, "node.seed"), []byte(hex.EncodeToString(seedOf(seed))+"\n"), 0o600)
	os.WriteFile(filepath.Join(dir, "node.json"), []byte(`{"v": 1, "seed": "node.seed", "appKey": "test", "profile": "classic", "listen": ["/ip4/127.0.0.1/tcp/0"], "mdns": false, "local": false, "roots": ["`+RootIDText(rootID)+`"], "limits": {"datalogTimeMs": 1000}}`), 0o600)
	for _, b := range held {
		if err := saveHeld(HeldDir(filepath.Join(dir, "node.json")), b); err != nil {
			t.Fatal(err)
		}
	}
	n, err := RunNode(filepath.Join(dir, "node.json"), RunOptions{Methods: []ServiceMethod{
		{Name: "work", ID: 8, Handler: func(context.Context, Request) (any, error) { return name, nil }},
	}})
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { CloseNode(n) })
	return n
}

// groupConnect dials n as client with access (roots of the caller) and a token from root 7.
func groupConnect(t *testing.T, n *RunningNode, client byte, a *Access, code string) *RPCConn {
	t.Helper()
	tokens := []TokenBundle{nodeToken(t, seedOf(7), peerOf(client), code)}
	hc := HandshakeConfig{Profile: ProfileClassic, AppKey: "test", Seed: seedOf(client), Remote: n.PeerID}
	sc, err := DialHello(context.Background(), "tcp", n.Addresses[0], hc, Hello{TokenRefs: TokenRefsOf(tokens)})
	if err != nil {
		t.Fatal(err)
	}
	c := ServeRPC(sc, nil, RPCConfig{Tokens: tokens, Access: a})
	t.Cleanup(func() { CloseRPC(c) })
	return c
}

func groupAccess(t *testing.T, client byte, roots ...[]byte) *Access {
	t.Helper()
	l := DefaultAuthorizerLimits
	l.TimeMs = 1000
	az, err := NewAuthorizer(AuthorizerOptions{Profile: ProfileClassic, Node: peerOf(client), Roots: roots, Limits: &l})
	if err != nil {
		t.Fatal(err)
	}
	return &Access{Authorizer: az, Open: true}
}

func mustGroups(g ...[]string) BalanceOptions {
	return BalanceOptions{Needs: &Needs{Must: &Requirement{Groups: g}}}
}

func TestBalancedCallGroups(t *testing.T) {
	ctx, cancel := context.WithTimeout(context.Background(), 60*time.Second)
	defer cancel()
	root, _, _ := OwnRootID(seedOf(7), ProfileClassic)
	other, _, _ := OwnRootID(seedOf(8), ProfileClassic)
	ns := []*RunningNode{
		groupNode(t, 31, "ch", nodeToken(t, seedOf(7), peerOf(31), `group("zone:ch");`)),
		groupNode(t, 32, "eu", nodeToken(t, seedOf(7), peerOf(32), `group("zone:eu"); group("org:klinik-nord");`)),
		groupNode(t, 33, "none"),
		groupNode(t, 34, "foreign", nodeToken(t, seedOf(8), peerOf(34), `group("zone:ch");`)),
	}
	a := groupAccess(t, 5, root, other)
	SetTrustGroupsFrom(a, [][]byte{root})
	var conns []*RPCConn
	for _, n := range ns {
		conns = append(conns, groupConnect(t, n, 5, a, distRights))
	}
	b := NewBalancer(BalancerOptions{Conns: func() []*RPCConn { return conns }, NoWatch: true})
	defer CloseBalancer(b)
	call := func(b *Balancer, o BalanceOptions) (any, error) { return BalancedCall(ctx, b, "work", nil, o) }
	for i := 0; i < 4; i++ {
		if v, err := call(b, mustGroups([]string{"zone:ch"})); err != nil || v != "ch" {
			t.Fatal("must zone:ch", v, err)
		}
	}
	ranked, excluded, _, err := BalancerCandidates(ctx, b, "work", KindCall, &Needs{Must: &Requirement{Groups: [][]string{{"zone:ch", "zone:eu"}}}})
	if err != nil || len(ranked) != 2 || len(excluded) != 2 || excluded[0].Reason != "groups" || excluded[1].Reason != "groups" {
		t.Fatal("candidates", ranked, excluded, err)
	}
	var got []string
	for _, r := range ranked {
		got = append(got, strings.Join(r.Candidate.Groups, ","))
	}
	slices.Sort(got)
	if !slices.Equal(got, []string{"org:klinik-nord,zone:eu", "zone:ch"}) {
		t.Fatal("groups", got)
	}
	if v, err := call(b, BalanceOptions{Needs: &Needs{Should: &Requirement{Groups: [][]string{{"zone:eu"}}}}}); err != nil || v != "eu" {
		t.Fatal("should", v, err)
	}
	if v, err := call(b, mustGroups([]string{"org:klinik-nord"}, []string{"zone:eu", "zone:de"})); err != nil || v != "eu" {
		t.Fatal("and form", v, err)
	}
	// default of the application holds in addition to must (GZ10); nobody: 503 names the groups (GZ9)
	strict := NewBalancer(BalancerOptions{Conns: func() []*RPCConn { return conns }, NoWatch: true, Must: &Requirement{Groups: [][]string{{"zone:eu"}}}})
	defer CloseBalancer(strict)
	if v, err := call(strict, BalanceOptions{}); err != nil || v != "eu" {
		t.Fatal("default", v, err)
	}
	if _, err := call(strict, mustGroups([]string{"zone:ch"})); callCodeOf(err) != 503 || !strings.Contains(err.Error(), "proves the groups zone:ch and zone:eu") {
		t.Fatal("503", err)
	}
	none := NewBalancer(BalancerOptions{Conns: func() []*RPCConn { return conns }, NoWatch: true, TrustGroupsFrom: [][]byte{}})
	defer CloseBalancer(none)
	if _, err := call(none, mustGroups([]string{"zone:ch"})); callCodeOf(err) != 503 {
		t.Fatal("no root", err)
	}
	// the node's trustGroupsFrom changes at once
	SetTrustGroupsFrom(a, [][]byte{other})
	if v, err := call(b, mustGroups([]string{"zone:ch"})); err != nil || v != "foreign" {
		t.Fatal("other root", v, err)
	}
	SetTrustGroupsFrom(a, nil)
	if v, err := call(b, mustGroups([]string{"zone:ch"})); err != nil || (v != "ch" && v != "foreign") {
		t.Fatal("all roots", v, err)
	}
	// without access on the connection groups cannot be checked (GZ12)
	plain := []*RPCConn{groupConnect(t, ns[0], 6, nil, distRights), groupConnect(t, ns[1], 6, nil, distRights)}
	blind := NewBalancer(BalancerOptions{Conns: func() []*RPCConn { return plain }, NoWatch: true})
	defer CloseBalancer(blind)
	if _, err := call(blind, mustGroups([]string{"zone:ch"})); callCodeOf(err) != 503 {
		t.Fatal("blind", err)
	}
	if _, err := call(blind, BalanceOptions{}); err != nil {
		t.Fatal("blind without groups", err)
	}
}

func TestGroupsAfterTokensPut(t *testing.T) {
	ctx, cancel := context.WithTimeout(context.Background(), 60*time.Second)
	defer cancel()
	root, _, _ := OwnRootID(seedOf(7), ProfileClassic)
	n := groupNode(t, 35, "late")
	conn := groupConnect(t, n, 5, groupAccess(t, 5, root), distRights)
	b := NewBalancer(BalancerOptions{Conns: func() []*RPCConn { return []*RPCConn{conn} }, NoWatch: true})
	defer CloseBalancer(b)
	o := mustGroups([]string{"zone:late"})
	if _, err := BalancedCall(ctx, b, "work", nil, o); callCodeOf(err) != 503 {
		t.Fatal("before", err)
	}
	admin := groupConnect(t, n, 6, nil, `right_prefix("admin."); right("admin.tokens.put"); right("admin.status");`)
	must(t, admin, "admin.tokens.put", TokenText(nodeToken(t, seedOf(7), peerOf(35), `group("zone:late");`)))
	st, _ := must(t, admin, "admin.status").(map[any]any)
	if g, _ := st["groups"].([]any); len(g) != 1 || g[0] != "zone:late" {
		t.Fatal("admin.status groups", st["groups"])
	}
	counts := func(what string, o BalanceOptions) {
		t.Helper()
		var v any
		for i := 0; i < 50 && v != "late"; i++ {
			v, _ = BalancedCall(ctx, b, "work", nil, o)
			if v != "late" {
				time.Sleep(20 * time.Millisecond)
			}
		}
		if v != "late" {
			t.Fatal(what, v)
		}
	}
	counts("after tokens.put", o)
	// with a root ID as well (PLANUNG CI45)
	must(t, admin, "admin.tokens.put", TokenText(nodeToken(t, seedOf(7), peerOf(35), `group("zone:later");`)), root)
	counts("after tokens.put with a root", mustGroups([]string{"zone:later"}))
}

func TestHeldGroups(t *testing.T) {
	root, _, _ := OwnRootID(seedOf(7), ProfileClassic)
	az, err := NewAuthorizer(AuthorizerOptions{Profile: ProfileClassic, Node: peerOf(41), Roots: [][]byte{root}})
	if err != nil {
		t.Fatal(err)
	}
	held := []TokenBundle{
		nodeToken(t, seedOf(7), peerOf(41), `group("zone:ch"); group("org:x");`),
		nodeToken(t, seedOf(9), peerOf(41), `group("zone:de");`),
		nodeToken(t, seedOf(7), peerOf(42), `group("zone:it");`),
	}
	if g := HeldGroups(az, peerOf(41), held, time.Now()); !slices.Equal(g, []string{"org:x", "zone:ch"}) {
		t.Fatal(g)
	}
}
