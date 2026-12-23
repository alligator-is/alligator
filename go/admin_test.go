package alligator

import (
	"bytes"
	"context"
	"errors"
	"math"
	"net"
	"os"
	"path/filepath"
	"regexp"
	"sort"
	"testing"
	"time"
)

func codeOfErr(err error) uint64 {
	var ce *CallError
	if errors.As(err, &ce) {
		return ce.Code
	}
	return 0
}

type adminNode struct {
	tn    *testNode
	svc   *Service
	admin *AdminState
}

// startAdminNode: node (seed 2) from node.json with root 7 and the three admin methods.
func startAdminNode(t *testing.T) *adminNode {
	t.Helper()
	rootID, _, _ := OwnRootID(seedOf(7), ProfileClassic)
	dir := nodeDir(t, `, "roots": ["`+RootIDText(rootID)+`"]`, "")
	ln0, err := LoadNodeConfig(filepath.Join(dir, "node.json"))
	if err != nil {
		t.Fatal(err)
	}
	n, err := NodeFromConfig(ln0, time.Now())
	if err != nil {
		t.Fatal(err)
	}
	admin := NewAdmin(n.Identity.PeerID, ProfileClassic, 0, n.RPC.Audit, time.Now())
	svc, err := NewService(append([]ServiceMethod{
		{Name: "echo", ID: 8, Handler: func(_ context.Context, c Request) (any, error) { return c.Args[0], nil }},
		{Name: "secret", ID: 10, Handler: func(context.Context, Request) (any, error) { return "secret", nil }},
	}, AdminMethods(admin, AdminIDs)...))
	if err != nil {
		t.Fatal(err)
	}
	ln, err := net.Listen("tcp", "127.0.0.1:0")
	if err != nil {
		t.Fatal(err)
	}
	ctx, cancel := context.WithCancel(context.Background())
	tn := &testNode{addr: ln.Addr().String(), conns: make(chan *RPCConn, 16), stop: cancel}
	go ServeListener(ctx, ln, svc, NodeConfig{Accept: AcceptConfig{Handshake: n.Handshake, FailureDelay: -1}, RPC: n.RPC, Limits: n.Limits,
		OnConn: func(c *RPCConn) { TrackConn(admin, c, "in") }})
	t.Cleanup(cancel)
	return &adminNode{tn: tn, svc: svc, admin: admin}
}

func peerOf(seed byte) []byte {
	id, _ := NewIdentity(seedOf(seed), ProfileClassic)
	return []byte(id.PeerID)
}

func next(t *testing.T, s *Stream) map[any]any {
	t.Helper()
	ctx, cancel := context.WithTimeout(context.Background(), 3*time.Second)
	defer cancel()
	v, err := StreamRecv(ctx, s)
	if err != nil {
		t.Fatal(err)
	}
	if m, ok := v.(map[any]any); ok {
		return m
	}
	return map[any]any{"_": v}
}

func TestAdminReadAPI(t *testing.T) {
	ctx := context.Background()
	a := startAdminNode(t)
	c := dialSeed(t, a.tn, a.svc, seedOf(1), []TokenBundle{nodeToken(t, seedOf(7), peerOf(1), `right_prefix("admin.");`)})
	v, err := InvokeName(ctx, c, "admin.status", nil)
	if err != nil {
		t.Fatal(err)
	}
	st := v.(map[any]any)
	var keys []string
	for k := range st {
		keys = append(keys, k.(string))
	}
	sort.Strings(keys)
	if want := "addresses connections metadata-level peer-id profile reach uptime-s version"; fmtKeys(keys) != want {
		t.Fatal(keys)
	}
	if st["version"] != "alligator/2" || st["profile"] != "classic" || !bytes.Equal(st["peer-id"].([]byte), []byte(a.admin.PeerID)) || st["connections"] != uint64(1) {
		t.Fatal(st)
	}

	peers, err := OpenStreamName(ctx, c, "admin.peers", []any{false})
	if err != nil {
		t.Fatal(err)
	}
	p := next(t, peers)
	if !bytes.Equal(p["peer-id"].([]byte), peerOf(1)) || p["direction"] != "in" || p["open-calls"] != uint64(1) ||
		!regexp.MustCompile(`^127\.0\.0\.1:\d+$`).MatchString(p["address"].(string)) {
		t.Fatal(p)
	}
	if r, err := StreamResult(ctx, peers); err != nil || r != uint64(1) {
		t.Fatal(r, err)
	}

	if _, err := InvokeName(ctx, c, "secret", nil); codeOfErr(err) != CodeForbidden {
		t.Fatal(err)
	}
	log, err := OpenStreamName(ctx, c, "admin.log", []any{uint64(0), false})
	if err != nil {
		t.Fatal(err)
	}
	e := next(t, log)["_"].([]any)
	if e[1] != "forbidden" || e[4] != "secret" {
		t.Fatal(e)
	}
	if r, err := StreamResult(ctx, log); err != nil || r != uint64(1) {
		t.Fatal(r, err)
	}
	zero, err := OpenStreamName(ctx, c, "admin.log", []any{math.Copysign(0, -1), false}) // a float, no uint (SPEC 5.4)
	if err != nil {
		t.Fatal(err)
	}
	if _, err := StreamResult(ctx, zero); codeOfErr(err) != CodeBadRequest {
		t.Fatal(err)
	}
	bad, err := OpenStreamName(ctx, c, "admin.log", []any{int64(-1), false})
	if err != nil {
		t.Fatal(err)
	}
	if _, err := StreamResult(ctx, bad); codeOfErr(err) != CodeBadRequest {
		t.Fatal(err)
	}
	other := dialSeed(t, a.tn, a.svc, seedOf(3), []TokenBundle{nodeToken(t, seedOf(7), peerOf(3), `right("echo");`)})
	if _, err := InvokeName(ctx, other, "admin.status", nil); codeOfErr(err) != CodeForbidden {
		t.Fatal(err)
	}
}

func fmtKeys(k []string) string {
	s := ""
	for i, x := range k {
		if i > 0 {
			s += " "
		}
		s += x
	}
	return s
}

func TestAdminPeersLive(t *testing.T) {
	ctx := context.Background()
	a := startAdminNode(t)
	c := dialSeed(t, a.tn, a.svc, seedOf(1), []TokenBundle{nodeToken(t, seedOf(7), peerOf(1), `right_prefix("admin.");`)})
	peers, err := OpenStreamName(ctx, c, "admin.peers", []any{true})
	if err != nil {
		t.Fatal(err)
	}
	if _, ok := next(t, peers)["end"]; ok {
		t.Fatal("end at own entry")
	}
	other := dialSeed(t, a.tn, a.svc, seedOf(3), nil)
	added := next(t, peers)
	if !bytes.Equal(added["peer-id"].([]byte), peerOf(3)) || added["end"] != nil {
		t.Fatal(added)
	}
	CloseRPC(other)
	ended := next(t, peers)
	if !bytes.Equal(ended["peer-id"].([]byte), peerOf(3)) || ended["end"] == nil {
		t.Fatal(ended)
	}
	StreamCancel(peers)
	if _, err := StreamResult(ctx, peers); err == nil {
		t.Fatal("no error after abort")
	}
	waitFor(t, "no watcher", func() bool { return AdminWatchers(a.admin) == 0 })
}

func TestAdminLogLive(t *testing.T) {
	ctx := context.Background()
	a := startAdminNode(t)
	c := dialSeed(t, a.tn, a.svc, seedOf(1), []TokenBundle{nodeToken(t, seedOf(7), peerOf(1), `right_prefix("admin.");`)})
	log, err := OpenStreamName(ctx, c, "admin.log", []any{uint64(time.Now().UnixMilli()), true})
	if err != nil {
		t.Fatal(err)
	}
	if _, err := InvokeName(ctx, c, "secret", []any{"x"}); codeOfErr(err) != CodeForbidden {
		t.Fatal(err)
	}
	e := next(t, log)["_"].([]any)
	if e[1] != "forbidden" || e[4] != "secret" {
		t.Fatal(e)
	}
	StreamCancel(log)
	if _, err := StreamResult(ctx, log); err == nil {
		t.Fatal("no error after abort")
	}
	waitFor(t, "no listener", func() bool { return AuditListeners(a.admin.Audit) == 0 })
}

func TestReadAuditBrokenTail(t *testing.T) {
	dir := t.TempDir()
	day := time.Date(2026, 12, 20, 12, 0, 0, 0, time.UTC)
	l, err := NewAuditLog(AuditOptions{Dir: dir}, day)
	if err != nil {
		t.Fatal(err)
	}
	Audit(l, "token", nil, "", "a", day)
	Audit(l, "token", nil, "", "b", day.Add(time.Millisecond))
	Audit(l, "token", nil, "", "c", day.Add(24*time.Hour))
	f, _ := os.OpenFile(filepath.Join(dir, "2026-12-20"), os.O_APPEND|os.O_WRONLY, 0o600)
	f.Write(encodeEntry(AuditEntry{Time: day.UnixMilli() + 2, Kind: "token", Detail: "d"})[:5])
	f.Close()
	details := func(es []AuditEntry) string {
		s := ""
		for _, e := range es {
			s += e.Detail
		}
		return s
	}
	if d := details(ReadAudit(l, 0)); d != "abc" {
		t.Fatal(d)
	}
	if d := details(ReadAudit(l, day.UnixMilli()+1)); d != "bc" {
		t.Fatal(d)
	}
	if d := details(ReadAudit(l, day.Add(24*time.Hour).UnixMilli())); d != "c" {
		t.Fatal(d)
	}
	m, _ := NewAuditLog(AuditOptions{}, day)
	Audit(m, "token", nil, "", "m", day)
	if d := details(ReadAudit(m, 0)); d != "m" {
		t.Fatal(d)
	}
}
