package alligator

import (
	"context"
	"crypto/ed25519"
	"encoding/hex"
	"fmt"
	"net"
	"os"
	"path/filepath"
	"regexp"
	"strings"
	"testing"
	"time"

	"github.com/eclipse-biscuit/biscuit-go/v2"
	"github.com/eclipse-biscuit/biscuit-go/v2/parser"
)

// Like js/src/node.test.ts: node with seed 2 from node.json, client seed 1, root seed 7.

func nodeToken(t *testing.T, rootSeed, holder []byte, code string) TokenBundle {
	t.Helper()
	code = fmt.Sprintf("holder(hex:%x); %s check if time($t), $t < %s;", holder, code, time.Now().Add(30*24*time.Hour).UTC().Format(time.RFC3339))
	b := biscuit.NewBuilder(ed25519.NewKeyFromSeed(rootSeed))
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
	data, _ := tok.Serialize()
	return TokenBundle{Token: data}
}

func nodeDir(t *testing.T, extra string, access string) string {
	t.Helper()
	dir := t.TempDir()
	os.WriteFile(filepath.Join(dir, "node.seed"), []byte(strings.Repeat("02", 32)+"\n"), 0o600)
	a := ""
	if access != "" {
		os.WriteFile(filepath.Join(dir, "access.datalog"), []byte(access), 0o600)
		a = `, "access": "access.datalog"`
	}
	os.WriteFile(filepath.Join(dir, "node.json"), []byte(`{"v": 1, "seed": "node.seed", "appKey": "test", "profile": "classic"`+a+extra+`}`), 0o600)
	return dir
}

func nodeService(t *testing.T) *Service {
	t.Helper()
	svc, err := NewService([]ServiceMethod{
		{Name: "echo", ID: 8, Handler: func(_ context.Context, c Request) (any, error) { return c.Args[0], nil }},
		{Name: "contacts.put", ID: 9, Handler: func(context.Context, Request) (any, error) { return nil, nil }},
		{Name: "secret", ID: 10, Handler: func(context.Context, Request) (any, error) { return "secret", nil }},
	})
	if err != nil {
		t.Fatal(err)
	}
	return svc
}

func startConfigNode(t *testing.T, dir string, svc *Service) *testNode {
	t.Helper()
	ln0, err := LoadNodeConfig(filepath.Join(dir, "node.json"))
	if err != nil {
		t.Fatal(err)
	}
	n, err := NodeFromConfig(ln0, time.Now())
	if err != nil {
		t.Fatal(err)
	}
	ln, err := net.Listen("tcp", "127.0.0.1:0")
	if err != nil {
		t.Fatal(err)
	}
	ctx, cancel := context.WithCancel(context.Background())
	tn := &testNode{addr: ln.Addr().String(), conns: make(chan *RPCConn, 16), stop: cancel}
	go ServeListener(ctx, ln, svc, NodeConfig{Accept: AcceptConfig{Handshake: n.Handshake, FailureDelay: -1}, RPC: n.RPC, Limits: n.Limits})
	t.Cleanup(cancel)
	return tn
}

func dialSeed(t *testing.T, tn *testNode, svc *Service, seed []byte, tokens []TokenBundle) *RPCConn {
	t.Helper()
	hc, _ := cfgs(t)
	hc.Seed = seed
	sc, err := DialHello(context.Background(), "tcp", tn.addr, hc, Hello{ManifestHash: svc.ManifestHash, TokenRefs: TokenRefsOf(tokens)})
	if err != nil {
		t.Fatal(err)
	}
	c := ServeRPC(sc, svc, RPCConfig{Tokens: tokens})
	t.Cleanup(func() { CloseRPC(c) })
	return c
}

func TestNodeFromConfig(t *testing.T) {
	ctx := context.Background()
	rootID, _, _ := OwnRootID(seedOf(7), ProfileClassic)
	dir := nodeDir(t, `, "roots": ["`+RootIDText(rootID)+`"]`, "group_prefix(\"admins\", \"contacts.\");\n")
	svc := nodeService(t)
	tn := startConfigNode(t, dir, svc)
	tok := nodeToken(t, seedOf(7), clientID(t), `group("admins"); right("echo");`)
	c := dialSeed(t, tn, svc, seedOf(1), []TokenBundle{tok})
	if v, err := InvokeName(ctx, c, "echo", []any{"hi"}); err != nil || v != "hi" {
		t.Fatal(v, err)
	}
	if v, err := InvokeName(ctx, c, "contacts.put", []any{"k"}); err != nil || v != nil {
		t.Fatal(v, err)
	}
	if _, err := InvokeName(ctx, c, "secret", nil); code(err) != CodeForbidden {
		t.Fatal(err)
	}
	files, _ := os.ReadDir(filepath.Join(dir, "tokens"))
	if len(files) != 1 || files[0].Name() != hex.EncodeToString(TokenRef(tok.Token)) {
		t.Fatal(files)
	}
	if _, err := os.Stat(filepath.Join(dir, "audit", "keys")); err != nil {
		t.Fatal(err)
	}
	day := regexp.MustCompile(`^\d{4}-\d{2}-\d{2}$`)
	entries, _ := os.ReadDir(filepath.Join(dir, "audit"))
	found := false
	for _, e := range entries {
		found = found || day.MatchString(e.Name())
	}
	if !found {
		t.Fatal("403 not in audit log")
	}
}

func TestNodeFromConfigOwnRootAndAdmission(t *testing.T) {
	ctx := context.Background()
	dir := nodeDir(t, `, "limits": {"admissionS": 1}`, "")
	svc := nodeService(t)
	tn := startConfigNode(t, dir, svc)
	tok := nodeToken(t, seedOf(2), clientID(t), `right("echo");`)
	c := dialSeed(t, tn, svc, seedOf(1), []TokenBundle{tok})
	if v, err := InvokeName(ctx, c, "echo", []any{"own"}); err != nil || v != "own" {
		t.Fatal(v, err)
	}
	// Other peer without token (admission applies per peer): no manifest, closed after about 1 s.
	other := dialSeed(t, tn, svc, seedOf(3), nil)
	t0 := time.Now()
	if _, err := RemoteManifest(ctx, other); code(err) != CodeConnectionLost {
		t.Fatal(err)
	}
	if d := time.Since(t0); d > 2*time.Second {
		t.Fatal(d)
	}
}

func TestNodeFromConfigStoredRevocations(t *testing.T) {
	ctx := context.Background()
	rootID, _, _ := OwnRootID(seedOf(7), ProfileClassic)
	dir := nodeDir(t, `, "roots": ["`+RootIDText(rootID)+`"], "limits": {"admissionS": 1}`, "")
	svc := nodeService(t)
	tok := nodeToken(t, seedOf(7), clientID(t), `right("echo");`)
	first := startConfigNode(t, dir, svc)
	if v, err := InvokeName(ctx, dialSeed(t, first, svc, seedOf(1), []TokenBundle{tok}), "echo", []any{"before"}); err != nil || v != "before" {
		t.Fatal(v, err)
	}
	ln, _ := LoadNodeConfig(filepath.Join(dir, "node.json"))
	n, err := NodeFromConfig(ln, time.Now())
	if err != nil {
		t.Fatal(err)
	}
	b, _ := biscuit.Unmarshal(tok.Token)
	if res, _ := AddRevocation(n.RPC.Revocations, signRevocationClassic(t, seedOf(7), 1, b.RevocationIds()[0], 0), time.Now()); res != "ok" {
		t.Fatal(res)
	}
	again := startConfigNode(t, dir, svc)
	c := dialSeed(t, again, svc, seedOf(1), []TokenBundle{tok})
	if _, err := RemoteManifest(ctx, c); code(err) != CodeConnectionLost {
		t.Fatal(err)
	}
}
