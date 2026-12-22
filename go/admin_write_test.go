package alligator

import (
	"bytes"
	"context"
	"net"
	"os"
	"path/filepath"
	"reflect"
	"testing"
	"time"

	"github.com/eclipse-biscuit/biscuit-go/v2"
)

type writeNode struct {
	tn    *testNode
	svc   *Service
	n     *NodeSetup
	admin *AdminState
	stop  context.CancelFunc
}

// writeDir: node.json with root 7; time limit high because 5 ms are not always enough under load.
func writeDir(t *testing.T, extra string) string {
	rootID, _, _ := OwnRootID(seedOf(7), ProfileClassic)
	return nodeDir(t, `, "roots": ["`+RootIDText(rootID)+`"], "limits": {"datalogTimeMs": 1000}`+extra, "")
}

func startWriteNode(t *testing.T, dir string) *writeNode {
	t.Helper()
	ln0, err := LoadNodeConfig(filepath.Join(dir, "node.json"))
	if err != nil {
		t.Fatal(err)
	}
	n, err := NodeFromConfig(ln0, time.Now())
	if err != nil {
		t.Fatal(err)
	}
	admin := NewAdmin(n.Identity.PeerID, ProfileClassic, 0, n.RPC.Audit, time.Now())
	methods := []ServiceMethod{
		{Name: "echo", ID: 8, Handler: func(_ context.Context, c Request) (any, error) { return c.Args[0], nil }},
		{Name: "kontakte.put", ID: 9, Handler: func(context.Context, Request) (any, error) { return nil, nil }},
	}
	methods = append(methods, AdminMethods(admin, AdminIDs)...)
	methods = append(methods, AdminInviteMethods(n, admin, AdminInviteIDs, nil)...)
	svc, err := NewService(append(methods, AdminWriteMethods(n, AdminWriteIDs)...))
	if err != nil {
		t.Fatal(err)
	}
	ln, err := net.Listen("tcp", "127.0.0.1:0")
	if err != nil {
		t.Fatal(err)
	}
	ctx, cancel := context.WithCancel(context.Background())
	tn := &testNode{addr: ln.Addr().String(), conns: make(chan *RPCConn, 16), stop: cancel}
	go ServeListener(ctx, ln, svc, NodeConfig{Accept: AcceptConfig{Handshake: n.Handshake, FailureDelay: -1}, Limits: n.Limits,
		RPCFunc: func() RPCConfig { return NodeRPC(n) }, OnConn: func(c *RPCConn) { TrackConn(admin, c, "in") }})
	t.Cleanup(cancel)
	return &writeNode{tn: tn, svc: svc, n: n, admin: admin, stop: cancel}
}

func callCode(c *RPCConn, m string, args ...any) uint64 {
	ctx, cancel := context.WithTimeout(context.Background(), 15*time.Second)
	defer cancel()
	if _, err := InvokeName(ctx, c, m, args); err != nil {
		if code := codeOfErr(err); code != 0 {
			return code
		}
		return 1
	}
	return 0
}

func must(t *testing.T, c *RPCConn, m string, args ...any) any {
	t.Helper()
	v, err := InvokeName(context.Background(), c, m, args)
	if err != nil {
		t.Fatal(m, err)
	}
	return v
}

var protected = []string{"admin.roots.ls", "admin.roots.add", "admin.roots.remove", "admin.config.set"}

func TestTakeoverProtectionOff(t *testing.T) {
	w := startWriteNode(t, writeDir(t, ""))
	exact := dialSeed(t, w.tn, w.svc, seedOf(1), []TokenBundle{nodeToken(t, seedOf(7), peerOf(1),
		`right("admin.roots.ls"); right("admin.roots.add"); right("admin.roots.remove"); right("admin.config.set"); right("admin.groups.ls");`)})
	for _, m := range protected {
		if c := callCode(exact, m); c != CodeForbidden {
			t.Fatal(m, c)
		}
	}
	if c := callCode(exact, "admin.groups.ls"); c != 0 {
		t.Fatal(c)
	}
	prefix := dialSeed(t, w.tn, w.svc, seedOf(3), []TokenBundle{nodeToken(t, seedOf(7), peerOf(3), `right_prefix("admin.");`)})
	for _, m := range protected {
		if c := callCode(prefix, m); c != CodeForbidden {
			t.Fatal(m, c)
		}
	}
	for _, m := range []string{"admin.groups.ls", "admin.tokens.ls", "admin.config.get"} {
		if c := callCode(prefix, m); c != 0 {
			t.Fatal(m, c)
		}
	}
}

func TestTakeoverProtectionRemote(t *testing.T) {
	dir := writeDir(t, `, "adminRemote": true, "access": "access.datalog"`)
	os.WriteFile(filepath.Join(dir, "access.datalog"), []byte("group_prefix(\"admins\", \"admin.\");\n"), 0o600)
	w := startWriteNode(t, dir)
	root9, _, _ := OwnRootID(seedOf(9), ProfileClassic)
	exact := dialSeed(t, w.tn, w.svc, seedOf(1), []TokenBundle{nodeToken(t, seedOf(7), peerOf(1), `right("admin.roots.ls");`)})
	if c := callCode(exact, "admin.roots.ls"); c != 0 {
		t.Fatal(c)
	}
	if c := callCode(exact, "admin.roots.add", root9); c != CodeForbidden {
		t.Fatal(c)
	}
	prefix := dialSeed(t, w.tn, w.svc, seedOf(3), []TokenBundle{nodeToken(t, seedOf(7), peerOf(3), `right_prefix("admin.");`)})
	if c := callCode(prefix, "admin.roots.ls"); c != CodeForbidden {
		t.Fatal(c)
	}
	group := dialSeed(t, w.tn, w.svc, seedOf(4), []TokenBundle{nodeToken(t, seedOf(7), peerOf(4), `group("admins");`)})
	if c := callCode(group, "admin.roots.ls"); c != CodeForbidden {
		t.Fatal(c)
	}
	if c := callCode(group, "admin.groups.ls"); c != 0 {
		t.Fatal(c)
	}
}

func revocationIDOf(t *testing.T, tok []byte) []byte {
	b, err := biscuit.Unmarshal(tok)
	if err != nil {
		t.Fatal(err)
	}
	return b.RevocationIds()[0]
}

func TestAdminWritePersists(t *testing.T) {
	dir := writeDir(t, `, "adminRemote": true`)
	w := startWriteNode(t, dir)
	rootID, _, _ := OwnRootID(seedOf(7), ProfileClassic)
	root9, _, _ := OwnRootID(seedOf(9), ProfileClassic)
	admin := dialSeed(t, w.tn, w.svc, seedOf(1), []TokenBundle{nodeToken(t, seedOf(7), peerOf(1),
		`right_prefix("admin."); right("admin.roots.add"); right("admin.roots.ls"); right("admin.roots.remove"); right("admin.config.set");`)})

	member := dialSeed(t, w.tn, w.svc, seedOf(3), []TokenBundle{nodeToken(t, seedOf(7), peerOf(3), `group("ops");`)})
	if c := callCode(member, "kontakte.put"); c != CodeForbidden {
		t.Fatal(c)
	}
	must(t, admin, "admin.groups.set", "ops", []any{"echo"}, []any{"kontakte."})
	if c := callCode(member, "kontakte.put"); c != 0 {
		t.Fatal("group does not take effect immediately", c)
	}
	groups := []any{[]any{"ops", []any{"echo"}, []any{"kontakte."}}}
	if v := must(t, admin, "admin.groups.ls"); !reflect.DeepEqual(v, groups) {
		t.Fatal(v)
	}
	if c := callCode(admin, "admin.groups.set", "ops", []any{}, []any{}); c != CodeBadRequest {
		t.Fatal(c)
	}
	if c := callCode(admin, "admin.groups.set", "o\"ps", []any{"echo"}, []any{}); c != CodeBadRequest {
		t.Fatal(c)
	}

	nine := nodeToken(t, seedOf(9), peerOf(4), `right("echo");`)
	must(t, admin, "admin.roots.add", root9)
	must(t, admin, "admin.roots.add", root9)
	if v := must(t, admin, "admin.roots.ls"); !reflect.DeepEqual(v, []any{rootID, root9}) {
		t.Fatal(v)
	}
	c9 := dialSeed(t, w.tn, w.svc, seedOf(4), []TokenBundle{nine})
	if c := callCode(c9, "echo", "y"); c != 0 {
		t.Fatal(c)
	}
	must(t, admin, "admin.roots.remove", root9)
	if c := callCode(c9, "echo", "z"); c != CodeForbidden {
		t.Fatal(c)
	}
	if c := callCode(admin, "admin.roots.remove", root9); c != CodeNotFound {
		t.Fatal(c)
	}
	must(t, admin, "admin.roots.add", root9)

	own := nodeToken(t, seedOf(7), []byte(w.n.Identity.PeerID), `right("echo");`)
	if v := must(t, admin, "admin.tokens.put", TokenText(own)); !bytes.Equal(v.([]byte), TokenRef(own.Token)) {
		t.Fatal(v)
	}
	if c := callCode(admin, "admin.tokens.put", TokenText(nodeToken(t, seedOf(7), peerOf(1), `right("echo");`))); c != CodeBadRequest {
		t.Fatal(c)
	}
	if c := callCode(admin, "admin.tokens.put", "broken"); c != CodeBadRequest {
		t.Fatal(c)
	}
	if v := must(t, admin, "admin.tokens.ls"); !reflect.DeepEqual(v, []any{TokenRef(own.Token)}) {
		t.Fatal(v)
	}

	victim := nodeToken(t, seedOf(7), peerOf(5), `right("echo");`)
	cv := dialSeed(t, w.tn, w.svc, seedOf(5), []TokenBundle{victim})
	if c := callCode(cv, "echo", "a"); c != 0 {
		t.Fatal(c)
	}
	entry := signRevocationClassic(t, seedOf(7), 1, revocationIDOf(t, victim.Token), 0)
	must(t, admin, "admin.revocations.put", entry)
	must(t, admin, "admin.revocations.put", entry)
	if c := callCode(cv, "echo", "b"); c != CodeForbidden {
		t.Fatal(c)
	}
	if c := callCode(admin, "admin.revocations.put", []byte{1, 2, 3}); c != CodeBadRequest {
		t.Fatal(c)
	}

	must(t, admin, "admin.config.set", map[any]any{"limits": map[any]any{"admissionS": uint64(2)}, "mode": "closed"})
	if c := callCode(admin, "admin.config.set", map[any]any{"limits": map[any]any{"admissionS": uint64(99)}}); c != CodeBadRequest {
		t.Fatal(c)
	}
	if c := callCode(admin, "admin.config.set", map[any]any{"seed": "other.seed"}); c != CodeBadRequest {
		t.Fatal(c)
	}
	cfg := must(t, admin, "admin.config.get").(map[any]any)
	limits := cfg["limits"].(map[any]any)
	if limits["admissionS"] != uint64(2) || limits["connections"] != uint64(1024) || cfg["access"] != "access.datalog" || cfg["adminRemote"] != true ||
		!reflect.DeepEqual(cfg["roots"], []any{RootIDText(rootID), RootIDText(root9)}) {
		t.Fatal(cfg)
	}

	// restart
	w.stop()
	again := startWriteNode(t, dir)
	a2 := dialSeed(t, again.tn, again.svc, seedOf(1), []TokenBundle{nodeToken(t, seedOf(7), peerOf(1), `right_prefix("admin."); right("admin.roots.ls");`)})
	if v := must(t, a2, "admin.groups.ls"); !reflect.DeepEqual(v, groups) {
		t.Fatal(v)
	}
	if v := must(t, a2, "admin.roots.ls"); !reflect.DeepEqual(v, []any{rootID, root9}) {
		t.Fatal(v)
	}
	if v := must(t, a2, "admin.tokens.ls"); !reflect.DeepEqual(v, []any{TokenRef(own.Token)}) {
		t.Fatal(v)
	}
	if r := NodeRPC(again.n); len(r.Tokens) != 1 || !bytes.Equal(r.Tokens[0].Token, own.Token) {
		t.Fatal("own tokens missing in the call layer")
	}
	if l := must(t, a2, "admin.config.get").(map[any]any)["limits"].(map[any]any); l["admissionS"] != uint64(2) {
		t.Fatal(l)
	}
	// revocation stays: the token no longer admits the peer (closed mode)
	if c := callCode(dialSeed(t, again.tn, again.svc, seedOf(5), []TokenBundle{victim}), "echo", "c"); c != CodeConnectionLost {
		t.Fatal(c)
	}
	if c := callCode(dialSeed(t, again.tn, again.svc, seedOf(3), []TokenBundle{nodeToken(t, seedOf(7), peerOf(3), `group("ops");`)}), "kontakte.put"); c != 0 {
		t.Fatal(c)
	}
	must(t, a2, "admin.tokens.remove", TokenRef(own.Token))
	if v := must(t, a2, "admin.tokens.ls"); !reflect.DeepEqual(v, []any{}) {
		t.Fatal(v)
	}
	must(t, a2, "admin.groups.remove", "ops")
	if b, _ := os.ReadFile(filepath.Join(dir, "access.datalog")); len(b) != 0 {
		t.Fatal(string(b))
	}
}

// Roots with a scope (PLANUNG 68, EL3), like js/src/admin-write.test.ts.
func TestRootScope(t *testing.T) {
	dir := writeDir(t, `, "adminRemote": true`)
	w := startWriteNode(t, dir)
	root7, _, _ := OwnRootID(seedOf(7), ProfileClassic)
	root9, _, _ := OwnRootID(seedOf(9), ProfileClassic)
	admin := dialSeed(t, w.tn, w.svc, seedOf(1), []TokenBundle{nodeToken(t, seedOf(7), peerOf(1),
		`right_prefix("admin."); right("admin.roots.add"); right("admin.roots.ls"); right("admin.roots.remove");`)})
	must(t, admin, "admin.groups.set", "ops", []any{"echo"}, []any{"kontakte."})
	must(t, admin, "admin.groups.set", "adm", []any{}, []any{"admin."})
	must(t, admin, "admin.groups.set", "other", []any{"echo"}, []any{})

	for _, g := range [][]any{{}, {"ops", "ops"}, {"o ps"}} {
		if c := callCode(admin, "admin.roots.add", root9, nil, g); c != CodeBadRequest {
			t.Fatal(g, c)
		}
	}
	must(t, admin, "admin.roots.add", root9, nil, []any{"ops", "adm"})
	must(t, admin, "admin.roots.add", root9) // without groups the scope stays
	ls := func(c *RPCConn, want ...any) {
		t.Helper()
		if got := must(t, c, "admin.roots.ls"); !sameCBOR(got, want) {
			t.Fatalf("%v", got)
		}
	}
	ls(admin, root7, map[string]any{"id": root9, "groups": []any{"ops", "adm"}})

	// In the scope: ops grants echo and kontakte.*; adm maps to admin., which a scoped root never grants
	member := dialSeed(t, w.tn, w.svc, seedOf(4), []TokenBundle{nodeToken(t, seedOf(9), peerOf(4),
		`group("ops"); group("adm"); group("other"); right_prefix(""); right("echo");`)})
	for m, want := range map[string]uint64{"echo": 0, "kontakte.put": 0, "admin.status": CodeForbidden, "admin.roots.ls": CodeForbidden} {
		if c := callCode(member, m, "x"); c != want {
			t.Fatal(m, c)
		}
	}
	// right and right_prefix of a scoped root grant nothing
	direct := dialSeed(t, w.tn, w.svc, seedOf(6), []TokenBundle{nodeToken(t, seedOf(9), peerOf(6), `right_prefix(""); right("echo");`)})
	if c := callCode(direct, "echo", "y"); c != CodeForbidden {
		t.Fatal(c)
	}

	// A new scope replaces the old one at once
	must(t, admin, "admin.roots.add", root9, nil, []any{"other"})
	if c := callCode(member, "kontakte.put"); c != CodeForbidden {
		t.Fatal(c)
	}
	if c := callCode(member, "echo", "z"); c != 0 {
		t.Fatal(c)
	}
	raw, _ := os.ReadFile(filepath.Join(dir, "node.json"))
	if !bytes.Contains(raw, []byte(`"groups"`)) || !bytes.Contains(raw, []byte(`"other"`)) {
		t.Fatal(string(raw))
	}

	// Restart: the scope is still there
	w.stop()
	again := startWriteNode(t, dir)
	a2 := dialSeed(t, again.tn, again.svc, seedOf(1), []TokenBundle{nodeToken(t, seedOf(7), peerOf(1), `right("admin.roots.ls"); right("admin.roots.remove");`)})
	ls(a2, root7, map[string]any{"id": root9, "groups": []any{"other"}})
	m2 := dialSeed(t, again.tn, again.svc, seedOf(4), []TokenBundle{nodeToken(t, seedOf(9), peerOf(4), `group("ops"); group("other");`)})
	if c := callCode(m2, "kontakte.put"); c != CodeForbidden {
		t.Fatal(c)
	}
	if c := callCode(m2, "echo", "w"); c != 0 {
		t.Fatal(c)
	}
	must(t, a2, "admin.roots.remove", root9)
	ls(a2, root7)
	if c := callCode(m2, "echo", "v"); c != CodeForbidden {
		t.Fatal(c)
	}
}
