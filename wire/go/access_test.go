package wire

import (
	"bytes"
	"context"
	"crypto/ed25519"
	"encoding/hex"
	"fmt"
	"os"
	"testing"
	"time"

	"github.com/eclipse-biscuit/biscuit-go/v2"
	"github.com/eclipse-biscuit/biscuit-go/v2/parser"
)

// Root mit Seed 7 wie in js/src/access.test.ts; Client Seed 1, Server Seed 2 (cfgs).
func accessToken(t *testing.T, holder []byte, rights ...string) TokenBundle {
	t.Helper()
	code := fmt.Sprintf("holder(hex:%x);", holder)
	for _, r := range rights {
		code += fmt.Sprintf(` right(%q);`, r)
	}
	code += fmt.Sprintf(` check if time($t), $t < %s;`, time.Now().Add(30*24*time.Hour).UTC().Format(time.RFC3339))
	b := biscuit.NewBuilder(ed25519.NewKeyFromSeed(seedOf(7)))
	blk, err := parser.FromStringBlock(code)
	if err != nil {
		t.Fatal(err)
	}
	if err := b.AddBlock(blk); err != nil {
		t.Fatal(err)
	}
	tok, err := b.Build()
	if err != nil {
		t.Fatal(err)
	}
	data, err := tok.Serialize()
	if err != nil {
		t.Fatal(err)
	}
	return TokenBundle{Token: data}
}

func accessService(t *testing.T) *Service {
	t.Helper()
	svc, err := NewService([]ServiceMethod{
		{Name: "echo", ID: 8, Handler: func(_ context.Context, c Request) (any, error) { return c.Args[0], nil }},
		{Name: "geheim", ID: 9, Handler: func(context.Context, Request) (any, error) { return "geheim", nil }},
	})
	if err != nil {
		t.Fatal(err)
	}
	return svc
}

func newAccess(t *testing.T, open bool, dir string, admission time.Duration) *Access {
	t.Helper()
	server, _ := NewIdentity(seedOf(2), ProfileClassic)
	rootID, _, _ := OwnRootID(seedOf(7), ProfileClassic)
	az, err := NewAuthorizer(AuthorizerOptions{Profile: ProfileClassic, Node: []byte(server.PeerID), Roots: [][]byte{rootID}})
	if err != nil {
		t.Fatal(err)
	}
	store, err := NewTokenStore(dir, 0)
	if err != nil {
		t.Fatal(err)
	}
	return &Access{Authorizer: az, Open: open, Store: store, Admission: admission}
}

func dialAccess(t *testing.T, n *testNode, svc *Service, tokens []TokenBundle, refs [][]byte) *RPCConn {
	t.Helper()
	hc, _ := cfgs(t)
	sc, err := DialHello(context.Background(), "tcp", n.addr, hc, Hello{ManifestHash: svc.ManifestHash, TokenRefs: refs})
	if err != nil {
		t.Fatal(err)
	}
	c := ServeRPC(sc, svc, RPCConfig{Tokens: tokens})
	t.Cleanup(func() { CloseRPC(c) })
	return c
}

func clientID(t *testing.T) []byte {
	id, _ := NewIdentity(seedOf(1), ProfileClassic)
	return []byte(id.PeerID)
}

func TestAccessHelloTokenAndStore(t *testing.T) {
	ctx := context.Background()
	dir := t.TempDir()
	a := newAccess(t, false, dir, 2*time.Second)
	svc := accessService(t)
	n := startNode(t, svc, RPCConfig{Access: a}, Limits{})
	tok := accessToken(t, clientID(t), "echo")
	c := dialAccess(t, n, svc, []TokenBundle{tok}, TokenRefsOf([]TokenBundle{tok}))
	if v, err := InvokeName(ctx, c, "echo", []any{"hi"}); err != nil || v != "hi" {
		t.Fatal(v, err)
	}
	if _, err := InvokeName(ctx, c, "geheim", nil); code(err) != CodeForbidden {
		t.Fatal(err)
	}
	if _, err := Describe(ctx, c); err != nil {
		t.Fatal(err)
	}
	files, _ := os.ReadDir(dir)
	if len(files) != 1 || files[0].Name() != hex.EncodeToString(TokenRef(tok.Token)) {
		t.Fatal(files)
	}
	// Zweite Verbindung: Token aus dem Speicher, der Client liefert es nicht mehr aus.
	c2 := dialAccess(t, n, svc, nil, TokenRefsOf([]TokenBundle{tok}))
	if v, err := InvokeName(ctx, c2, "echo", []any{"wieder"}); err != nil || v != "wieder" {
		t.Fatal(v, err)
	}
	// Mit der letzten Verbindung fallen die Tokens des Peers weg (8.5).
	CloseRPC(c)
	CloseRPC(c2)
	deadline := time.Now().Add(2 * time.Second)
	for PeerTokenCount(a.Authorizer, clientID(t)) != 0 {
		if time.Now().After(deadline) {
			t.Fatal("Tokens nicht entfernt")
		}
		time.Sleep(10 * time.Millisecond)
	}
	s2, _ := NewTokenStore(dir, 0)
	if _, ok := StoreGet(s2, TokenRef(tok.Token)); !ok {
		t.Fatal("Speicher auf der Platte")
	}
}

func TestAccessClosedModeDefersCalls(t *testing.T) {
	ctx := context.Background()
	svc := accessService(t)
	n := startNode(t, svc, RPCConfig{Access: newAccess(t, false, "", 2*time.Second)}, Limits{})
	c := dialAccess(t, n, svc, nil, nil)
	res := make(chan any, 1)
	go func() {
		v, err := InvokeName(ctx, c, "echo", []any{"später"})
		if err != nil {
			v = err
		}
		res <- v
	}()
	select {
	case v := <-res:
		t.Fatal("vor der Zulassung beantwortet:", v)
	case <-time.After(150 * time.Millisecond):
	}
	if err := PresentTokens(ctx, c, []TokenBundle{accessToken(t, clientID(t), "echo")}); err != nil {
		t.Fatal(err)
	}
	if v := <-res; v != "später" {
		t.Fatal(v)
	}
}

func TestAccessClosedWithoutValidToken(t *testing.T) {
	svc := accessService(t)
	n := startNode(t, svc, RPCConfig{Access: newAccess(t, false, "", 200*time.Millisecond)}, Limits{})
	server, _ := NewIdentity(seedOf(2), ProfileClassic)
	// Token eines anderen Peers: Holder passt nicht, der Peer wird nicht zugelassen.
	tok := accessToken(t, []byte(server.PeerID), "echo")
	c := dialAccess(t, n, svc, []TokenBundle{tok}, TokenRefsOf([]TokenBundle{tok}))
	if _, err := InvokeName(context.Background(), c, "echo", []any{"x"}); code(err) != CodeConnectionLost {
		t.Fatal(err)
	}
}

func TestAccessOpenMode(t *testing.T) {
	ctx := context.Background()
	svc := accessService(t)
	n := startNode(t, svc, RPCConfig{Access: newAccess(t, true, "", 0)}, Limits{})
	c := dialAccess(t, n, svc, nil, nil)
	if _, err := Describe(ctx, c); err != nil {
		t.Fatal(err)
	}
	if _, err := InvokeName(ctx, c, "echo", []any{"x"}); code(err) != CodeForbidden {
		t.Fatal(err)
	}
}

func TestAccessRevoke(t *testing.T) {
	ctx := context.Background()
	a := newAccess(t, false, "", 0)
	svc := accessService(t)
	n := startNode(t, svc, RPCConfig{Access: a}, Limits{})
	tok := accessToken(t, clientID(t), "echo")
	c := dialAccess(t, n, svc, []TokenBundle{tok}, TokenRefsOf([]TokenBundle{tok}))
	if v, err := InvokeName(ctx, c, "echo", []any{"a"}); err != nil || v != "a" {
		t.Fatal(v, err)
	}
	b, _ := biscuit.Unmarshal(tok.Token)
	Revoke(a.Authorizer, [][]byte{b.RevocationIds()[0]})
	if _, err := InvokeName(ctx, c, "echo", []any{"b"}); code(err) != CodeForbidden {
		t.Fatal(err)
	}
}

func TestTokenStoreLimit(t *testing.T) {
	s, _ := NewTokenStore("", 2)
	id := clientID(t)
	toks := []TokenBundle{accessToken(t, id, "a"), accessToken(t, id, "b"), accessToken(t, id, "c")}
	for _, b := range toks {
		if err := StorePut(s, b); err != nil {
			t.Fatal(err)
		}
	}
	if _, ok := StoreGet(s, TokenRef(toks[0].Token)); ok {
		t.Fatal("ältestes nicht verdrängt")
	}
	if b, ok := StoreGet(s, TokenRef(toks[2].Token)); !ok || !bytes.Equal(b.Token, toks[2].Token) {
		t.Fatal("neuestes fehlt")
	}
}
