package alligator

import (
	"bytes"
	"context"
	"io"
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
	if !reflect.DeepEqual(keys, []string{"attempts", "config", "connections", "devices", "from", "invites", "keys", "log", "log-total", "peer-id", "records", "renewals", "reports", "revocations", "tokens"}) {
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

	// more entries than fit into one answer, also under an older log-key (PLANUNG LF4)
	if e["log-total"] != uint64(len(log)) {
		t.Fatal(e["log-total"])
	}
	a, older := n.RPC.Audit, time.Now().UnixMilli()-40*dayMs
	a.mu.Lock()
	a.periods.keepMs = 100 * dayMs
	a.keys = append([]auditKey{{older, seedOf(77)}}, a.keys...)
	a.mu.Unlock()
	var raw []byte
	for i := range int64(3000) {
		raw = append(raw, encodeEntry(AuditEntry{Time: older + i, Kind: "forbidden", Peer: AuditPseudonym(seedOf(77), peerOf(5)), Detail: "contacts.put"})...)
	}
	// the last of them may already lie in the next day; the file name only says where to look
	if err := os.WriteFile(filepath.Join(dir, "audit", dayName(older)), raw, 0o600); err != nil {
		t.Fatal(err)
	}
	big := must(t, adm, "admin.privacy.export", []byte(peerOf(5)))
	all := 3000 + len(log)
	shown := strMap(big)["log"].([]any)
	if total := strMap(big)["log-total"]; total != uint64(all) || len(shown) <= 900 || len(shown) >= all {
		t.Fatal(total, len(shown))
	}
	if size, err := EncodeValue(big); err != nil || len(size) > PrivacyExportBytes {
		t.Fatal(len(size), err)
	}
	st, err := OpenStreamName(ctx, adm, "admin.privacy.log", []any{[]byte(peerOf(5))})
	if err != nil {
		t.Fatal(err)
	}
	var items []any
	for {
		v, err := StreamRecv(ctx, st)
		if err == io.EOF {
			break
		}
		if err != nil {
			t.Fatal(err)
		}
		items = append(items, v)
	}
	if r, err := StreamResult(ctx, st); err != nil || r != uint64(all) || len(items) != all {
		t.Fatal(r, err, len(items))
	}
	if items[0].([]any)[0] != uint64(older) || !reflect.DeepEqual(items[all-1], log[len(log)-1]) || !reflect.DeepEqual(items[all-len(shown):], shown) {
		t.Fatal("not oldest first, or the export does not show the latest ones")
	}

	files, _ := os.ReadDir(filepath.Join(dir, "tokens"))
	before := len(files)

	must(t, adm, "admin.revocations.put", signRevocationClassic(t, seedOf(7), 1, revocationIDOf(t, ty.Token), 0))
	d := strMap(must(t, adm, "admin.privacy.delete", []byte(peerOf(5))))
	if !reflect.DeepEqual(strMap(d["deleted"]), map[string]any{"tokens": uint64(2), "keys": uint64(0), "invites": uint64(0), "records": uint64(0), "attempts": uint64(0)}) {
		t.Fatal(d)
	}
	b := strMap(d["retained"])
	if b["revocations"] != uint64(1) || b["connections"] != uint64(1) || b["log"].(uint64) < uint64(len(log)) || b["log-until"].(uint64) < last+uint64(100*dayMs) {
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
