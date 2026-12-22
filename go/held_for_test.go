package alligator

// Own tokens per connection (SPEC 8.7, PLANUNG EL26): a token of an invitation only goes to
// the inviting node and its own devices, tokens without .from to everyone, at most 8 per
// HELLO; a node with more than 8 tokens still dials and answers at metadata level 1.

import (
	"bytes"
	"context"
	"fmt"
	"os"
	"path/filepath"
	"slices"
	"strings"
	"testing"
)

func sameRefs(a, b [][]byte) bool {
	a, b = slices.Clone(a), slices.Clone(b)
	slices.SortFunc(a, bytes.Compare)
	slices.SortFunc(b, bytes.Compare)
	return slices.EqualFunc(a, b, bytes.Equal)
}

func TestHeldFor(t *testing.T) {
	dir := t.TempDir()
	n := &NodeSetup{Path: filepath.Join(dir, "node.json")}
	hd := HeldDir(n.Path)
	tok := func(s string) TokenBundle { return TokenBundle{Token: []byte(s)} }
	from := func(b TokenBundle, f heldFrom) {
		t.Helper()
		if err := saveHeldFrom(hd, TokenRef(b.Token), f); err != nil {
			t.Fatal(err)
		}
	}
	open := tok("open")
	inviters := make([]PeerID, 9)
	invited := make([]TokenBundle, 9)
	dev, lost := PeerID(peerOf(60)), PeerID(peerOf(61))
	n.held = []TokenBundle{open} // the open one first: the bound ones still come before it
	for k := range inviters {
		inviters[k] = PeerID(peerOf(byte(40 + k)))
		invited[k] = tok(fmt.Sprint("invited ", k))
		f := heldFrom{Peer: inviters[k], At: 1}
		if k == 0 {
			f.Devices, f.Lost = []PeerID{dev, lost}, []PeerID{lost}
		}
		from(invited[k], f)
		n.held = append(n.held, invited[k])
	}
	for k, p := range inviters {
		got := HeldFor(n, p)
		if !sameRefs(TokenRefsOf(got), TokenRefsOf([]TokenBundle{invited[k], open})) || !bytes.Equal(got[0].Token, invited[k].Token) {
			t.Fatal("inviter", k, len(got))
		}
	}
	// an own device of the inviting node gets its token, a lost one does not
	if got := HeldFor(n, dev); !sameRefs(TokenRefsOf(got), TokenRefsOf([]TokenBundle{invited[0], open})) {
		t.Fatal("device", len(got))
	}
	if got := HeldFor(n, lost); !sameRefs(TokenRefsOf(got), TokenRefsOf([]TokenBundle{open})) {
		t.Fatal("lost device", len(got))
	}
	// a stranger only gets the open one
	if got := HeldFor(n, PeerID(peerOf(70))); len(got) != 1 || !bytes.Equal(got[0].Token, open.Token) {
		t.Fatal("stranger", len(got))
	}

	// 9 open tokens: the first 8
	n.held = nil
	for k := range 9 {
		n.held = append(n.held, tok(fmt.Sprint("open ", k)))
	}
	if got := HeldFor(n, inviters[0]); len(got) != HelloTokenSlots || !slices.EqualFunc(got, n.held[:HelloTokenSlots], func(a, b TokenBundle) bool { return bytes.Equal(a.Token, b.Token) }) {
		t.Fatal("open", len(got))
	}
	// 9 of one inviting node and one open: the 8 first ones of it, the open one stays out
	n.held = []TokenBundle{open}
	for k := range 9 {
		b := tok(fmt.Sprint("same ", k))
		from(b, heldFrom{Peer: inviters[1], At: 1})
		n.held = append(n.held, b)
	}
	if got := HeldFor(n, inviters[1]); len(got) != HelloTokenSlots || !slices.EqualFunc(got, n.held[1:1+HelloTokenSlots], func(a, b TokenBundle) bool { return bytes.Equal(a.Token, b.Token) }) {
		t.Fatal("same inviter", len(got))
	}
	// without held/ at all: nothing
	if got := HeldFor(&NodeSetup{Path: filepath.Join(t.TempDir(), "node.json")}, inviters[0]); len(got) != 0 {
		t.Fatal("empty", len(got))
	}
}

// manyTokensNode runs a node with seed byte seed, metadata level 1 and the given own
// tokens; from gives the inviting node in held/<ref>.from by index (missing = no .from).
func manyTokensNode(t *testing.T, seed byte, held []TokenBundle, from map[int]PeerID) *RunningNode {
	t.Helper()
	rootID, _, _ := OwnRootID(seedOf(7), ProfileClassic)
	dir := nodeDir(t, `, "listen": ["/ip4/127.0.0.1/tcp/0"], "mdns": false, "local": false, "metadata": 1, "roots": ["`+RootIDText(rootID)+`"], "limits": {"datalogTimeMs": 1000}`, "")
	os.WriteFile(filepath.Join(dir, "node.seed"), []byte(strings.Repeat(fmt.Sprintf("%02x", seed), 32)+"\n"), 0o600)
	hd := HeldDir(filepath.Join(dir, "node.json"))
	for i, b := range held {
		if err := saveHeld(hd, b); err != nil {
			t.Fatal(err)
		}
		if p, ok := from[i]; ok {
			if err := saveHeldFrom(hd, TokenRef(b.Token), heldFrom{Peer: p, At: 1}); err != nil {
				t.Fatal(err)
			}
		}
	}
	n, err := RunNode(filepath.Join(dir, "node.json"), RunOptions{Methods: []ServiceMethod{
		{Name: "echo", ID: 8, Handler: func(_ context.Context, c Request) (any, error) { return c.Args[0], nil }},
	}})
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { CloseNode(n) })
	return n
}

func TestHeldForManyTokens(t *testing.T) {
	ctx := context.Background()
	// A and C invited B; B holds 8 more tokens of other inviting nodes and one open one
	a := manyTokensNode(t, 2, nil, nil)
	c := manyTokensNode(t, 4, nil, nil)
	tA := nodeToken(t, seedOf(7), peerOf(3), `right("echo");`)
	tC := nodeToken(t, seedOf(7), peerOf(3), `right("c");`)
	open := nodeToken(t, seedOf(7), peerOf(3), `right("open");`)
	held := []TokenBundle{tA, tC, open}
	from := map[int]PeerID{0: a.PeerID, 1: c.PeerID}
	var others []TokenBundle
	for k := range 8 {
		b := nodeToken(t, seedOf(7), peerOf(3), fmt.Sprintf(`right("other%d");`, k))
		from[len(held)] = PeerID(peerOf(byte(40 + k)))
		held = append(held, b)
		others = append(others, b)
	}
	b := manyTokensNode(t, 3, held, from)
	if n := len(NodeRPC(b.Setup).Tokens); n != 11 {
		t.Fatal("held", n)
	}

	// B dials A (HELLO_I at level 1): only A's token and the open one; A admits B with it
	bToA, err := NodeDial(ctx, b, a.PeerID, [][]byte{addrOfNode(t, a)})
	if err != nil {
		t.Fatal(err)
	}
	if bToA.SC.Level != 1 {
		t.Fatal("level", bToA.SC.Level)
	}
	if v, err := InvokeName(ctx, bToA, "echo", []any{"hi"}); err != nil || v != "hi" {
		t.Fatal(v, err)
	}
	var atA *RPCConn
	eventually(t, "A sees B", func() bool {
		for _, x := range a.Admin.Conns() {
			if x.Peer == b.PeerID {
				atA = x
			}
		}
		return atA != nil
	})
	if got := atA.SC.RemoteHello.TokenRefs; !sameRefs(got, TokenRefsOf([]TokenBundle{tA, open})) {
		t.Fatal("HELLO_I refs", len(got))
	}
	// $token on B's side hands out only the chosen ones
	if v, err := Invoke(ctx, atA, MethodToken, []any{TokenRef(tA.Token)}); err != nil {
		t.Fatal(v, err)
	}
	for _, x := range append([]TokenBundle{tC}, others...) {
		if _, err := Invoke(ctx, atA, MethodToken, []any{TokenRef(x.Token)}); !isCode(err, CodeNotFound) {
			t.Fatal("$token of another inviting node:", err)
		}
	}

	// C dials B (B answers with HELLO_R at level 1): only C's token and the open one
	cToB, err := NodeDial(ctx, c, b.PeerID, [][]byte{addrOfNode(t, b)})
	if err != nil {
		t.Fatal(err)
	}
	if got := cToB.SC.RemoteHello.TokenRefs; !sameRefs(got, TokenRefsOf([]TokenBundle{tC, open})) {
		t.Fatal("HELLO_R refs", len(got))
	}
	v, err := Invoke(ctx, cToB, MethodToken, []any{TokenRef(tC.Token)})
	if got, ok := BundleFromValue(v); err != nil || !ok || !bytes.Equal(got.Token, tC.Token) {
		t.Fatal(v, err)
	}
	if _, err := Invoke(ctx, cToB, MethodToken, []any{TokenRef(tA.Token)}); !isCode(err, CodeNotFound) {
		t.Fatal("$token of A's token at C:", err)
	}
}
