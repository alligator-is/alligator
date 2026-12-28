package alligator

import (
	"bytes"
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"math"
	"net"
	"os"
	"path/filepath"
	"reflect"
	"strings"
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
		{Name: "contacts.put", ID: 9, Handler: func(context.Context, Request) (any, error) { return nil, nil }},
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

var protected = []string{"admin.roots.ls", "admin.roots.add", "admin.roots.remove", "admin.roots.info", "admin.roots.scope", "admin.config.set"}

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

// The log settings change only at the node itself, also with adminRemote (PLANUNG LF3).
func TestLogSettingsOnlyLocal(t *testing.T) {
	dir := writeDir(t, `, "adminRemote": true`)
	w := startWriteNode(t, dir)
	file := func() map[string]any {
		raw, err := os.ReadFile(filepath.Join(dir, "node.json"))
		if err != nil {
			t.Fatal(err)
		}
		out := map[string]any{}
		if err := json.Unmarshal(raw, &out); err != nil {
			t.Fatal(err)
		}
		return out
	}
	admin := dialSeed(t, w.tn, w.svc, seedOf(1), []TokenBundle{nodeToken(t, seedOf(7), peerOf(1), `right_prefix("admin."); right("admin.config.set");`)})
	set := func(c *RPCConn, m map[any]any) *CallError {
		t.Helper()
		_, err := InvokeName(context.Background(), c, "admin.config.set", []any{m})
		var ce *CallError
		if err != nil && !errors.As(err, &ce) {
			t.Fatal(err)
		}
		return ce
	}
	e := set(admin, map[any]any{"metadata": uint64(0), "log": map[any]any{"keepDays": uint64(1)}})
	if e == nil || e.Code != CodeForbidden || e.Message != `"log" can only be changed at the node itself` {
		t.Fatal(e)
	}
	if e := set(admin, map[any]any{"log": map[any]any{"access": false}}); e == nil || e.Code != CodeForbidden {
		t.Fatal(e)
	}
	if f := file(); f["log"] != nil || f["metadata"] != nil {
		t.Fatal("something of it was taken over", f)
	}
	if log := ReadAudit(w.n.RPC.Audit, 0); len(log) != 2 || log[0].Kind != "forbidden" || log[0].Detail != "admin.config.set" || log[0].Peer == nil || log[0].IP != "" {
		t.Fatal(log)
	}
	if e := set(admin, map[any]any{"metadata": uint64(0)}); e != nil {
		t.Fatal(e)
	}
	// over the local transport: the given keys change, the others stay
	path := shortLocalPath(t)
	lln, err := ListenLocal(path)
	if err != nil {
		t.Fatal(err)
	}
	ctx, cancel := context.WithCancel(context.Background())
	t.Cleanup(cancel)
	go ServeLocal(ctx, lln, w.svc, NodeConfig{Accept: AcceptConfig{Handshake: w.n.Handshake, FailureDelay: -1}, Limits: w.n.Limits, RPCFunc: func() RPCConfig { return NodeRPC(w.n) }})
	here, err := dialLocal(t, &localNode{path: path, svc: w.svc}, seedOf(5), w.n.Identity.PeerID)
	if err != nil {
		t.Fatal(err)
	}
	for _, x := range []map[any]any{{"keepDays": uint64(180)}, {"ipDays": uint64(30)}, {"access": true}} {
		if e := set(here, map[any]any{"log": x}); e != nil {
			t.Fatal(e)
		}
	}
	if got := file()["log"]; !reflect.DeepEqual(got, map[string]any{"keepDays": 180.0, "ipDays": 30.0, "access": true}) {
		t.Fatal(got)
	}
	if got := strMap(strMap(must(t, here, "admin.config.get"))["log"]); !reflect.DeepEqual(got, map[string]any{"keepDays": uint64(180), "ipDays": uint64(30), "access": true}) {
		t.Fatal(got)
	}
	if e := set(here, map[any]any{"log": map[any]any{"keepDays": uint64(10)}}); e == nil || e.Code != CodeBadRequest || !strings.HasPrefix(e.Message, "log.ipDays: ") {
		t.Fatal(e)
	}
	loaded, err := LoadNodeConfig(filepath.Join(dir, "node.json"))
	if err != nil {
		t.Fatal(err)
	}
	again, err := NodeFromConfig(loaded, time.Now())
	if err != nil {
		t.Fatal(err)
	}
	if again.RPC.Audit.periods != (auditPeriods{keepMs: 180 * dayMs, ipMs: 30 * dayMs}) {
		t.Fatal(again.RPC.Audit.periods)
	}
	if got := Audit(again.RPC.Audit, "call", nil, "", "echo", time.Now()); got != "ok" {
		t.Fatal("after the restart: ", got)
	}
}

func TestAdminWritePersists(t *testing.T) {
	dir := writeDir(t, `, "adminRemote": true`)
	w := startWriteNode(t, dir)
	rootID, _, _ := OwnRootID(seedOf(7), ProfileClassic)
	root9, _, _ := OwnRootID(seedOf(9), ProfileClassic)
	admin := dialSeed(t, w.tn, w.svc, seedOf(1), []TokenBundle{nodeToken(t, seedOf(7), peerOf(1),
		`right_prefix("admin."); right("admin.roots.add"); right("admin.roots.ls"); right("admin.roots.remove"); right("admin.config.set");`)})

	member := dialSeed(t, w.tn, w.svc, seedOf(3), []TokenBundle{nodeToken(t, seedOf(7), peerOf(3), `group("ops");`)})
	if c := callCode(member, "contacts.put"); c != CodeForbidden {
		t.Fatal(c)
	}
	must(t, admin, "admin.groups.set", "ops", []any{"echo"}, []any{"contacts."})
	if c := callCode(member, "contacts.put"); c != 0 {
		t.Fatal("group does not take effect immediately", c)
	}
	groups := []any{[]any{"ops", []any{"echo"}, []any{"contacts."}}}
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
	for _, set := range []map[any]any{{"seed": "other.seed"}, {"peers": map[any]any{}}, {"metadata": math.Copysign(0, -1)}} {
		if c := callCode(admin, "admin.config.set", set); c != CodeBadRequest {
			t.Fatal(set, c)
		}
	}
	cfg := must(t, admin, "admin.config.get").(map[any]any)
	limits := cfg["limits"].(map[any]any)
	if limits["admissionS"] != uint64(2) || limits["connections"] != uint64(1024) || cfg["access"] != "access.datalog" || cfg["adminRemote"] != true ||
		!reflect.DeepEqual(cfg["roots"], []any{RootIDText(rootID), RootIDText(root9)}) {
		t.Fatal(cfg)
	}
	// nat, portMapping and relay with their defaults (11.4, 4f.9)
	if !reflect.DeepEqual(cfg["nat"], map[any]any{"observe": true, "dialback": true, "punch": true}) || cfg["portMapping"] != false ||
		!reflect.DeepEqual(cfg["relay"], map[any]any{"serve": false, "guests": false, "use": []any{}}) {
		t.Fatal(cfg)
	}
	// invite like limits: the given keys change, the others stay (PLANUNG BA8)
	must(t, admin, "admin.config.set", map[any]any{"invite": map[any]any{"groups": []any{"friends"}}})
	must(t, admin, "admin.config.set", map[any]any{"invite": map[any]any{"confirm": true}})
	if c := callCode(admin, "admin.config.set", map[any]any{"invite": map[any]any{"groups": "friends"}}); c != CodeBadRequest {
		t.Fatal(c)
	}
	inv := must(t, admin, "admin.config.get").(map[any]any)["invite"].(map[any]any)
	if !reflect.DeepEqual(inv["groups"], []any{"friends"}) || inv["confirm"] != true {
		t.Fatal(inv)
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
	if c := callCode(dialSeed(t, again.tn, again.svc, seedOf(3), []TokenBundle{nodeToken(t, seedOf(7), peerOf(3), `group("ops");`)}), "contacts.put"); c != 0 {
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

// TestRootScopes: scopes of roots over the admin API (PLANUNG BR10).
func TestRootScopes(t *testing.T) {
	dir := writeDir(t, `, "adminRemote": true`)
	w := startWriteNode(t, dir)
	admin := dialSeed(t, w.tn, w.svc, seedOf(1), []TokenBundle{nodeToken(t, seedOf(7), peerOf(1),
		`right_prefix("admin."); right("admin.roots.add"); right("admin.roots.info"); right("admin.roots.scope"); right("admin.config.set");`)})
	root7, _, _ := OwnRootID(seedOf(7), ProfileClassic)
	root9, _, _ := OwnRootID(seedOf(9), ProfileClassic)
	scope := func(prefixes, groups []any) map[any]any {
		return map[any]any{"prefixes": prefixes, "groups": groups}
	}
	must(t, admin, "admin.roots.add", root9, nil, scope([]any{"echo"}, []any{"ops"}))
	info := must(t, admin, "admin.roots.info").([]any)
	if len(info) != 2 {
		t.Fatal(info)
	}
	for _, x := range info {
		m := x.(map[any]any)
		_, has := m["scope"]
		if bytes.Equal(m["id"].([]byte), root9) != has {
			t.Fatal(info)
		}
	}
	nine := dialSeed(t, w.tn, w.svc, seedOf(4), []TokenBundle{nodeToken(t, seedOf(9), peerOf(4), `right("echo"); right("contacts.put");`)})
	if c := callCode(nine, "echo", "x"); c != 0 {
		t.Fatal(c)
	}
	if c := callCode(nine, "contacts.put"); c != CodeForbidden {
		t.Fatal("outside the scope", c)
	}
	// a restricted root never reaches takeover methods (BR6)
	must(t, admin, "admin.roots.scope", root9, scope([]any{"admin.", "echo"}, []any{}))
	boss := dialSeed(t, w.tn, w.svc, seedOf(6), []TokenBundle{nodeToken(t, seedOf(9), peerOf(6), `right("admin.roots.scope"); right("admin.status");`)})
	if c := callCode(boss, "admin.status"); c != 0 {
		t.Fatal(c)
	}
	if c := callCode(boss, "admin.roots.scope", root9, nil); c != CodeForbidden {
		t.Fatal(c)
	}
	must(t, admin, "admin.roots.scope", root9, nil)
	if c := callCode(nine, "contacts.put"); c != 0 {
		t.Fatal(c)
	}
	must(t, admin, "admin.roots.add", root9, nil, scope([]any{}, []any{}))
	if c := callCode(nine, "contacts.put"); c != 0 {
		t.Fatal("add keeps an existing root", c)
	}
	root11, _, _ := OwnRootID(seedOf(11), ProfileClassic)
	if c := callCode(admin, "admin.roots.scope", root11, nil); c != CodeNotFound {
		t.Fatal(c)
	}
	if c := callCode(admin, "admin.roots.scope", root9, map[any]any{"prefixes": []any{"a b"}}); c != CodeBadRequest {
		t.Fatal(c)
	}
	for _, bad := range []map[any]any{{"prefixes": []any{}, "admit": true}, {"prefixes": []any{}, "maxDays": uint64(366)}} {
		if c := callCode(admin, "admin.roots.scope", root9, bad); c != CodeBadRequest {
			t.Fatal(bad, c)
		}
	}
	must(t, admin, "admin.roots.scope", root9, map[any]any{"groups": []any{"ops"}, "maxDays": uint64(7)})
	data, _ := os.ReadFile(filepath.Join(dir, "node.json"))
	ln, err := LoadNodeConfig(filepath.Join(dir, "node.json"))
	if err != nil {
		t.Fatal(err, string(data))
	}
	want := []RootEntry{{ID: RootIDText(root7)}, {ID: RootIDText(root9), Scope: &RootScope{Prefixes: []string{}, Groups: []string{"ops"}, MaxDays: 7}}}
	if !reflect.DeepEqual(ln.Config.Roots, want) {
		t.Fatal(ln.Config.Roots)
	}
	w.stop()
	again := startWriteNode(t, dir)
	week := fmt.Sprintf(`right("echo"); check if time($t), $t < %s;`, time.Now().Add(5*24*time.Hour).UTC().Format(time.RFC3339))
	c9 := dialSeed(t, again.tn, again.svc, seedOf(4), []TokenBundle{nodeToken(t, seedOf(9), peerOf(4), week)})
	if c := callCode(c9, "echo", "y"); c != CodeForbidden {
		t.Fatal("no prefixes: no rights", c)
	}
}

// TestRootOnlyGroups: roots with only group rights (PLANUNG ZB1), like js/src/admin-write.test.ts:
// group rights for every method except admin.*, no direct rights.
func TestRootOnlyGroups(t *testing.T) {
	dir := writeDir(t, `, "adminRemote": true`)
	w := startWriteNode(t, dir)
	root7, _, _ := OwnRootID(seedOf(7), ProfileClassic)
	root9, _, _ := OwnRootID(seedOf(9), ProfileClassic)
	admin := dialSeed(t, w.tn, w.svc, seedOf(1), []TokenBundle{nodeToken(t, seedOf(7), peerOf(1),
		`right_prefix("admin."); right("admin.roots.add"); right("admin.roots.info"); right("admin.roots.scope"); right("admin.roots.remove");`)})
	must(t, admin, "admin.groups.set", "ops", []any{"echo"}, []any{"contacts."})
	must(t, admin, "admin.groups.set", "adm", []any{}, []any{"admin."})
	must(t, admin, "admin.groups.set", "other", []any{"echo"}, []any{})

	for _, g := range []any{[]any{"ops", "ops"}, []any{"o ps"}, "ops"} {
		if c := callCode(admin, "admin.roots.add", root9, nil, map[any]any{"groups": g}); c != CodeBadRequest {
			t.Fatal(g, c)
		}
	}
	must(t, admin, "admin.roots.add", root9, nil, map[any]any{"groups": []any{"ops", "adm"}})
	must(t, admin, "admin.roots.add", root9) // without a scope the scope stays
	scopeOf := func(c *RPCConn) any {
		t.Helper()
		for _, x := range must(t, c, "admin.roots.info").([]any) {
			m := x.(map[any]any)
			if bytes.Equal(m["id"].([]byte), root9) {
				return m["scope"]
			}
		}
		t.Fatal("root9 missing")
		return nil
	}
	if got := scopeOf(admin); !sameCBOR(got, map[string]any{"prefixes": []any{}, "groups": []any{"ops", "adm"}}) {
		t.Fatalf("%v", got)
	}

	// ops grants echo and contacts.*; adm maps to admin., which group rights never reach
	member := dialSeed(t, w.tn, w.svc, seedOf(4), []TokenBundle{nodeToken(t, seedOf(9), peerOf(4),
		`group("ops"); group("adm"); group("other"); right_prefix(""); right("echo");`)})
	for m, want := range map[string]uint64{"echo": 0, "contacts.put": 0, "admin.status": CodeForbidden, "admin.roots.info": CodeForbidden} {
		if c := callCode(member, m, "x"); c != want {
			t.Fatal(m, c)
		}
	}
	// right and right_prefix grant nothing without prefixes in the scope
	direct := dialSeed(t, w.tn, w.svc, seedOf(6), []TokenBundle{nodeToken(t, seedOf(9), peerOf(6), `right_prefix(""); right("echo");`)})
	if c := callCode(direct, "echo", "y"); c != CodeForbidden {
		t.Fatal(c)
	}

	// A new scope replaces the old one at once
	must(t, admin, "admin.roots.scope", root9, map[any]any{"groups": []any{"other"}})
	if c := callCode(member, "contacts.put"); c != CodeForbidden {
		t.Fatal(c)
	}
	if c := callCode(member, "echo", "z"); c != 0 {
		t.Fatal(c)
	}
	ln, err := LoadNodeConfig(filepath.Join(dir, "node.json"))
	if err != nil {
		t.Fatal(err)
	}
	want := []RootEntry{{ID: RootIDText(root7)}, {ID: RootIDText(root9), Scope: &RootScope{Prefixes: []string{}, Groups: []string{"other"}}}}
	if !reflect.DeepEqual(ln.Config.Roots, want) {
		t.Fatal(ln.Config.Roots)
	}

	// Restart: the scope is still there
	w.stop()
	again := startWriteNode(t, dir)
	a2 := dialSeed(t, again.tn, again.svc, seedOf(1), []TokenBundle{nodeToken(t, seedOf(7), peerOf(1), `right("admin.roots.info"); right("admin.roots.ls"); right("admin.roots.remove");`)})
	if got := scopeOf(a2); !sameCBOR(got, map[string]any{"prefixes": []any{}, "groups": []any{"other"}}) {
		t.Fatalf("%v", got)
	}
	m2 := dialSeed(t, again.tn, again.svc, seedOf(4), []TokenBundle{nodeToken(t, seedOf(9), peerOf(4), `group("ops"); group("other");`)})
	if c := callCode(m2, "contacts.put"); c != CodeForbidden {
		t.Fatal(c)
	}
	if c := callCode(m2, "echo", "w"); c != 0 {
		t.Fatal(c)
	}
	must(t, a2, "admin.roots.remove", root9)
	if got := must(t, a2, "admin.roots.ls"); !sameCBOR(got, []any{root7}) {
		t.Fatalf("%v", got)
	}
	if c := callCode(m2, "echo", "v"); c != CodeForbidden {
		t.Fatal("token of the removed root", c)
	}
}

func sameCBOR(a, b any) bool {
	x, err1 := EncodeValue(a)
	y, err2 := EncodeValue(b)
	return err1 == nil && err2 == nil && bytes.Equal(x, y)
}
