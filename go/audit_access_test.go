package alligator

// Accesses in the audit log, log.access (SPEC 9.3, PLANUNG LF10 to LF13); same cases as in
// js/src/audit-access.test.ts and rust/tests/audit_access.rs.

import (
	"bytes"
	"context"
	"encoding/hex"
	"os"
	"path/filepath"
	"regexp"
	"slices"
	"testing"
	"time"
)

var accessT0 = auditT0 + 12*3_600_000

func accessLog(t *testing.T, dir string, access bool, at int64) *AuditLog {
	t.Helper()
	return newLog(t, AuditOptions{Dir: dir, Log: &LogConfig{KeepDays: 10, IPDays: 2, Access: access}}, at)
}

func details(list []AuditEntry) []string {
	var out []string
	for _, e := range list {
		out = append(out, e.Detail)
	}
	return out
}

func fileNames(t *testing.T, dir string) []string {
	t.Helper()
	list, err := os.ReadDir(dir)
	if err != nil {
		t.Fatal(err)
	}
	var out []string
	for _, f := range list {
		if !f.IsDir() {
			out = append(out, f.Name())
		}
	}
	return out
}

// off is off: nothing is written, not even a folder
func TestAuditAccessOff(t *testing.T) {
	dir := t.TempDir()
	l := newLog(t, AuditOptions{Dir: dir}, accessT0)
	at := time.UnixMilli(accessT0)
	if r := Audit(l, "open", clientID(t), "192.0.2.7", "in", at); r != "off" {
		t.Error(r)
	}
	if r := Audit(l, "call", clientID(t), "", "echo", at); r != "off" {
		t.Error(r)
	}
	if got := ReadAudit(l, 0); len(got) != 0 {
		t.Error(got)
	}
	if _, err := os.Stat(filepath.Join(dir, "access")); !os.IsNotExist(err) {
		t.Error("folder", err)
	}
}

// many accesses displace nothing: own rate, own bytes per day, own memory (LF12)
func TestAuditAccessDisplacesNothing(t *testing.T) {
	dir := t.TempDir()
	l := newLog(t, AuditOptions{Dir: dir, Log: &LogConfig{KeepDays: 30, IPDays: 7, Access: true}, Rate: 5, DayBytes: 300}, accessT0)
	put := func(kind string, at int64) string {
		return Audit(l, kind, clientID(t), "", "contacts.put", time.UnixMilli(at))
	}
	for i := range int64(20) {
		want := "ok"
		if i >= 5 {
			want = "dropped"
		}
		if r := put("call", accessT0+i); r != want {
			t.Errorf("%d: %s", i, r)
		}
	}
	if r := put("forbidden", accessT0+30); r != "ok" {
		t.Error("rate:", r)
	}
	for s := int64(1); s < 10; s++ {
		put("call", accessT0+s*1000)
	}
	if r := put("call", accessT0+11_000); r != "dropped" {
		t.Error("the day is not full:", r)
	}
	if r := put("forbidden", accessT0+11_000); r != "ok" {
		t.Error("bytes per day:", r)
	}
	refused := 0
	for _, e := range ReadAudit(l, 0) {
		if e.Kind == "forbidden" {
			refused++
		}
	}
	if refused != 2 {
		t.Error(refused)
	}
	// the next day says how many accesses are missing, with its own text
	if r := put("call", accessT0+dayMs); r != "ok" {
		t.Error(r)
	}
	next := ReadAudit(l, accessT0+dayMs-1)
	if len(next) != 2 || next[0].Kind != "dropped" || !regexp.MustCompile(`^\d+ access$`).MatchString(next[0].Detail) || next[1].Kind != "call" {
		t.Error(next)
	}
	if got := fileNames(t, filepath.Join(dir, "access")); !slices.Equal(got, []string{"2027-01-01", "2027-01-02"}) {
		t.Error(got)
	}
}

// both parts are read together by time and follow the same periods (LF13)
func TestAuditAccessReadTogether(t *testing.T) {
	dir := t.TempDir()
	l := accessLog(t, dir, true, accessT0)
	put := func(kind, ip, detail string, at int64) string {
		return Audit(l, kind, clientID(t), ip, detail, time.UnixMilli(at))
	}
	put("forbidden", "", "a", accessT0)
	put("open", "192.0.2.7", "in", accessT0)
	put("call", "", "b", accessT0+2)
	put("forbidden", "", "c", accessT0+1)
	put("call", "", "d", accessT0+dayMs)
	want := []string{"a", "in", "c", "b", "d"}
	if got := details(ReadAudit(l, 0)); !slices.Equal(got, want) {
		t.Error(got)
	}
	if got := details(AuditEntries(l, 0)); !slices.Equal(got, want) {
		t.Error(got)
	}
	if got := AuditDays(l, 0); !slices.Equal(got, []string{"2027-01-01", "2027-01-02"}) {
		t.Error(got)
	}
	// switched off: what is there stays readable and goes when it is due
	l = accessLog(t, dir, false, accessT0+3*dayMs)
	if r := put("call", "", "e", accessT0+3*dayMs); r != "off" {
		t.Error(r)
	}
	if got := ReadAudit(l, 0); len(got) != 5 || got[1].IP != "192.0.2.0/24" {
		t.Error(got)
	}
	PruneAudit(l, time.UnixMilli(accessT0+12*dayMs))
	if got := ReadAudit(l, 0); len(got) != 0 {
		t.Error(got)
	}
	if got := fileNames(t, filepath.Join(dir, "access")); !slices.Equal(got, []string{"truncated"}) {
		t.Error(got)
	}
}

func accessCallService(t *testing.T) *Service {
	t.Helper()
	ok := func(context.Context, Request) (any, error) { return "ok", nil }
	text := map[string]any{"t": "tuple", "elems": []any{map[string]any{"t": "str"}}}
	svc, err := NewService([]ServiceMethod{
		{Name: "echo", ID: 8, Handler: func(_ context.Context, c Request) (any, error) { return c.Args[0], nil }, Describe: map[string]any{"args": text}},
		{Name: "secret", ID: 9, Handler: ok},
		{Name: "notice", ID: 10, Kind: KindNotify, Handler: ok},
		{Name: "admin.status", ID: 40, Handler: ok},
		{Name: "node.nat.observed", ID: 60, Handler: ok},
	})
	if err != nil {
		t.Fatal(err)
	}
	return svc
}

func shownRows(l *AuditLog) []auditRow {
	var out []auditRow
	for _, e := range AuditEntries(l, 0) {
		out = append(out, auditRow{kind: e.Kind, ip: e.IP, detail: e.Detail})
	}
	return out
}

func waitRows(t *testing.T, l *AuditLog, want []auditRow) {
	t.Helper()
	var got []auditRow
	for range 100 {
		if got = shownRows(l); slices.Equal(got, want) {
			return
		}
		time.Sleep(10 * time.Millisecond)
	}
	t.Fatalf("%v\nexpected %v", got, want)
}

// closed mode: one entry per admitted connection and accepted call, never an argument (LF11)
func TestAuditAccessClosedMode(t *testing.T) {
	ctx, dir := context.Background(), t.TempDir()
	l, _ := NewAuditLog(AuditOptions{Dir: dir, Log: &LogConfig{KeepDays: 30, IPDays: 7, Access: true}}, time.Now())
	svc := accessCallService(t)
	n := startNode(t, svc, RPCConfig{Access: newAccess(t, false, "", time.Second), Audit: l}, Limits{})
	tokens := []TokenBundle{accessToken(t, clientID(t), "echo", "notice", "admin.status")}
	c := dialAccess(t, n, svc, tokens, TokenRefsOf(tokens))
	call := func(method string, want uint64, args ...any) {
		t.Helper()
		if _, err := InvokeName(ctx, c, method, args); code(err) != want {
			t.Error(method, err)
		}
	}
	call("echo", 0, "a private text")
	call("echo", CodeBadRequest, uint64(5))
	// a later millisecond than echo: at the same time the other entries come before the accesses (9.3)
	time.Sleep(20 * time.Millisecond)
	call("secret", CodeForbidden, "another secret")
	Notify(ctx, c, "notice", "quiet words")
	call("admin.status", 0)
	call("node.nat.observed", 0)
	want := []auditRow{
		{"open", "", "127.0.0.1", "in"},
		{"call", "", "", "echo"},
		{"forbidden", "", "", "secret"},
		{"call", "", "", "notice"},
		{"call", "", "", "admin.status"},
	}
	waitRows(t, l, want)
	me := AuditPseudonym(l.keys[len(l.keys)-1].key, clientID(t))
	for _, e := range AuditEntries(l, 0) {
		if !bytes.Equal(e.Peer, me) {
			t.Error(e.Kind, hex.EncodeToString(e.Peer))
		}
	}
	// not in the files either: no argument, no result, no peer ID
	files := 0
	for _, d := range []string{dir, filepath.Join(dir, "access")} {
		for _, name := range fileNames(t, d) {
			b, err := os.ReadFile(filepath.Join(d, name))
			if err != nil {
				t.Fatal(err)
			}
			files++
			for _, secret := range [][]byte{[]byte("a private text"), []byte("another secret"), []byte("quiet words"), clientID(t)} {
				if bytes.Contains(b, secret) {
					t.Errorf("%s contains %q", name, secret)
				}
			}
		}
	}
	if files < 3 {
		t.Error("files:", files)
	}
}

// a peer without a token is not admitted: no entry until it presents one
func TestAuditAccessPresentLater(t *testing.T) {
	ctx := context.Background()
	l, _ := NewAuditLog(AuditOptions{Log: &LogConfig{KeepDays: 30, IPDays: 7, Access: true}}, time.Now())
	svc := accessCallService(t)
	n := startNode(t, svc, RPCConfig{Access: newAccess(t, false, "", 5*time.Second), Audit: l}, Limits{})
	c := dialAccess(t, n, svc, nil, nil)
	answer := make(chan error, 1)
	go func() {
		_, err := InvokeName(ctx, c, "echo", []any{"x"})
		answer <- err
	}()
	time.Sleep(100 * time.Millisecond)
	if got := shownRows(l); len(got) != 0 {
		t.Error(got)
	}
	if err := PresentTokens(ctx, c, []TokenBundle{accessToken(t, clientID(t), "echo")}); err != nil {
		t.Fatal(err)
	}
	if err := <-answer; err != nil {
		t.Fatal(err)
	}
	waitRows(t, l, []auditRow{{"open", "", "127.0.0.1", "in"}, {"call", "", "", "echo"}})
}

// open mode, own connections and the local transport
func TestAuditAccessOpenOwnLocal(t *testing.T) {
	ctx := context.Background()
	logOf := func() *AuditLog {
		l, _ := NewAuditLog(AuditOptions{Log: &LogConfig{KeepDays: 30, IPDays: 7, Access: true}}, time.Now())
		return l
	}
	svc, log, own, local := accessCallService(t), logOf(), logOf(), logOf()
	mine := dialNode(t, startNode(t, svc, RPCConfig{Access: newAccess(t, true, "", time.Second), Audit: log}, Limits{}), svc,
		RPCConfig{Access: newAccess(t, true, "", time.Second), Audit: own})
	send(mine, mine.lane, Frame{Type: FramePad}) // it counts at the other side from its first message on
	// without access checks, as over the local transport (11.1)
	c := dialAccess(t, startNode(t, svc, RPCConfig{Audit: local}, Limits{}), svc, nil, nil)
	if _, err := InvokeName(ctx, c, "admin.status", nil); err != nil {
		t.Fatal(err)
	}
	waitRows(t, log, []auditRow{{"open", "", "127.0.0.1", "in"}})
	waitRows(t, own, []auditRow{{"open", "", "127.0.0.1", "out"}})
	waitRows(t, local, []auditRow{{"open", "", "127.0.0.1", "local"}, {"call", "", "", "admin.status"}})
}
