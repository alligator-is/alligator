package alligator

import (
	"bytes"
	"context"
	"net"
	"os"
	"path/filepath"
	"reflect"
	"sort"
	"testing"
	"time"

	"github.com/eclipse-biscuit/biscuit-go/v2"
)

func TestTokenRevocationIDs(t *testing.T) {
	tok := nodeToken(t, seedOf(7), peerOf(5), `right("echo");`)
	b, err := biscuit.Unmarshal(tok.Token)
	if err != nil {
		t.Fatal(err)
	}
	ids, err := TokenRevocationIDs(tok.Token)
	if err != nil || !reflect.DeepEqual(ids, b.RevocationIds()) {
		t.Fatal(ids, err)
	}
}

func TestPrivacyExportDelete(t *testing.T) {
	dir := writeDir(t, "")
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
	methods = append(methods, AdminWriteMethods(n, AdminWriteIDs)...)
	svc, err := NewService(append(methods, AdminPrivacyMethods(n, admin, DefaultAdminPrivacyIDs)...))
	if err != nil {
		t.Fatal(err)
	}
	ln, err := net.Listen("tcp", "127.0.0.1:0")
	if err != nil {
		t.Fatal(err)
	}
	ctx, cancel := context.WithCancel(context.Background())
	t.Cleanup(cancel)
	tn := &testNode{addr: ln.Addr().String(), conns: make(chan *RPCConn, 16), stop: cancel}
	go ServeListener(ctx, ln, svc, NodeConfig{Accept: AcceptConfig{Handshake: n.Handshake, FailureDelay: -1}, Limits: n.Limits,
		RPCFunc: func() RPCConfig { return NodeRPC(n) }, OnConn: func(c *RPCConn) { TrackConn(admin, c, "in") }})

	tx := nodeToken(t, seedOf(7), peerOf(5), `right("echo");`)
	ty := nodeToken(t, seedOf(7), peerOf(5), `right("lb.addrs");`)
	x := dialSeed(t, tn, svc, seedOf(5), []TokenBundle{tx, ty})
	if c := callCode(x, "echo", "hi"); c != 0 {
		t.Fatal(c)
	}
	if c := callCode(x, "contacts.put"); c != CodeForbidden {
		t.Fatal(c)
	}
	adm := dialSeed(t, tn, svc, seedOf(4), []TokenBundle{nodeToken(t, seedOf(7), peerOf(4), `right_prefix("admin.");`)})

	e := strMap(must(t, adm, "admin.privacy.export", []byte(peerOf(5))))
	keys := []string{}
	for k := range e {
		keys = append(keys, k)
	}
	sort.Strings(keys)
	if !reflect.DeepEqual(keys, []string{"attempts", "config", "connections", "devices", "from", "invites", "keys", "log", "peer-id", "records", "reports", "revocations", "tokens"}) {
		t.Fatal(keys)
	}
	refs := [][]byte{TokenRef(tx.Token), TokenRef(ty.Token)}
	sort.Slice(refs, func(i, j int) bool { return bytes.Compare(refs[i], refs[j]) < 0 })
	got := e["tokens"].([]any)
	if len(got) != 2 || !bytes.Equal(TokenRef(got[0].([]any)[0].([]byte)), refs[0]) || !bytes.Equal(TokenRef(got[1].([]any)[0].([]byte)), refs[1]) {
		t.Fatal(got)
	}
	log := e["log"].([]any)
	forbidden := false
	last := uint64(0)
	for _, v := range log {
		a := v.([]any)
		if a[1] == "forbidden" && a[4] == "contacts.put" {
			forbidden = true
		}
		last = max(last, a[0].(uint64))
	}
	if !forbidden || len(e["connections"].([]any)) != 1 || len(e["keys"].([]any)) != 0 {
		t.Fatal(e)
	}
	other := strMap(must(t, adm, "admin.privacy.export", []byte(peerOf(6))))
	if len(other["tokens"].([]any))+len(other["log"].([]any))+len(other["connections"].([]any)) != 0 {
		t.Fatal(other)
	}
	if c := callCode(adm, "admin.privacy.export", make([]byte, 34)); c != CodeBadRequest {
		t.Fatal(c)
	}
	files, _ := os.ReadDir(filepath.Join(dir, "tokens"))
	before := len(files)

	must(t, adm, "admin.revocations.put", signRevocationClassic(t, seedOf(7), 1, revocationIDOf(t, ty.Token), 0))
	d := strMap(must(t, adm, "admin.privacy.delete", []byte(peerOf(5))))
	if !reflect.DeepEqual(strMap(d["deleted"]), map[string]any{"tokens": uint64(2), "keys": uint64(0), "invites": uint64(0), "records": uint64(0), "attempts": uint64(0)}) {
		t.Fatal(d)
	}
	b := strMap(d["retained"])
	if b["revocations"] != uint64(1) || b["connections"] != uint64(1) || b["log"].(uint64) < uint64(len(log)) || b["log-until"].(uint64) < last+uint64(AuditKeep.Milliseconds()) {
		t.Fatal(b)
	}
	files, _ = os.ReadDir(filepath.Join(dir, "tokens"))
	if len(files) != before-2 {
		t.Fatal(len(files), before)
	}
	if c := callCode(x, "echo", "hi"); c != CodeForbidden {
		t.Fatal(c)
	}
	after := strMap(must(t, adm, "admin.privacy.export", []byte(peerOf(5))))
	if len(after["tokens"].([]any)) != 0 || len(after["log"].([]any)) < len(log) {
		t.Fatal(after)
	}
	again := strMap(must(t, adm, "admin.privacy.delete", []byte(peerOf(5))))
	if !reflect.DeepEqual(strMap(again["deleted"]), map[string]any{"tokens": uint64(0), "keys": uint64(0), "invites": uint64(0), "records": uint64(0), "attempts": uint64(0)}) {
		t.Fatal(again)
	}
}

// strMap: decoded CBOR map (map[any]any) with text keys.
func strMap(v any) map[string]any {
	out := map[string]any{}
	for k, x := range v.(map[any]any) {
		out[k.(string)] = x
	}
	return out
}
