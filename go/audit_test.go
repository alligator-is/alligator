package alligator

import (
	"bytes"
	"context"
	"crypto/ed25519"
	"encoding/hex"
	"fmt"
	"net"
	"os"
	"path/filepath"
	"slices"
	"testing"
	"time"

	"github.com/eclipse-biscuit/biscuit-go/v2"
	"github.com/eclipse-biscuit/biscuit-go/v2/parser"
)

type auditVectors struct {
	LogKey     string `json:"logKey"`
	Pseudonyms []struct {
		PeerID    string `json:"peerId"`
		Pseudonym string `json:"pseudonym"`
	} `json:"pseudonyms"`
	IPs []struct {
		Input     string  `json:"input"`
		Canonical *string `json:"canonical"`
		Truncated *string `json:"truncated"`
	} `json:"ips"`
	Entries []struct {
		Time   int64   `json:"time"`
		Kind   string  `json:"kind"`
		Peer   *string `json:"peer"`
		IP     *string `json:"ip"`
		Detail string  `json:"detail"`
		CBOR   string  `json:"cbor"`
	} `json:"entries"`
	Log struct {
		Rate  int         `json:"rate"`
		Steps []auditStep `json:"steps"`
	} `json:"log"`
	Logs []struct {
		Name string `json:"name"`
		LogConfig
		Rate     int         `json:"rate"`
		DayBytes int         `json:"dayBytes"`
		Steps    []auditStep `json:"steps"`
	} `json:"logs"`
}

type auditStep struct {
	At  int64 `json:"at"`
	Add *struct {
		Kind   string  `json:"kind"`
		Peer   *string `json:"peer"`
		IP     *string `json:"ip"`
		Detail string  `json:"detail"`
	} `json:"add"`
	Expect  string   `json:"expect"`
	Prune   *int64   `json:"prune"`
	Entries []string `json:"entries"`
}

func str(p *string) string {
	if p == nil {
		return ""
	}
	return *p
}

func entryHex(e AuditEntry) string { return hex.EncodeToString(encodeEntry(e)) }

func TestAuditVectors(t *testing.T) {
	var v auditVectors
	readJSON(t, "../spec/vectors/audit.json", &v)
	key := unhexT(t, v.LogKey)
	for _, p := range v.Pseudonyms {
		if got := hex.EncodeToString(AuditPseudonym(key, unhexT(t, p.PeerID))); got != p.Pseudonym {
			t.Errorf("pseudonym %s: %s", p.PeerID, got)
		}
	}
	for _, x := range v.IPs {
		c, ok := CanonicalIP(x.Input)
		if ok != (x.Canonical != nil) || c != str(x.Canonical) {
			t.Errorf("CanonicalIP(%q) = %q %v, expected %v", x.Input, c, ok, str(x.Canonical))
			continue
		}
		if ok && TruncateIP(c) != str(x.Truncated) {
			t.Errorf("TruncateIP(%q) = %q, expected %q", c, TruncateIP(c), str(x.Truncated))
		}
	}
	for _, e := range v.Entries {
		entry := AuditEntry{Time: e.Time, Kind: e.Kind, IP: str(e.IP), Detail: e.Detail}
		if e.Peer != nil {
			entry.Peer = unhexT(t, *e.Peer)
		}
		if got := entryHex(entry); got != e.CBOR {
			t.Errorf("%s: %s", e.Kind, got)
		}
		dv, _ := DecodeValue(unhexT(t, e.CBOR))
		back, ok := AuditEntryFromValue(dv)
		if !ok || entryHex(back) != e.CBOR {
			t.Errorf("%s: back %+v", e.Kind, back)
		}
	}
	if _, ok := AuditEntryFromValue([]any{uint64(1), "unknown", nil, nil, ""}); ok {
		t.Error("unknown kind accepted")
	}
}

func runAuditSteps(t *testing.T, l *AuditLog, steps []auditStep, read func(*AuditLog, int64) []AuditEntry) {
	t.Helper()
	for i, s := range steps {
		switch {
		case s.Add != nil:
			var peer []byte
			if s.Add.Peer != nil {
				peer = unhexT(t, *s.Add.Peer)
			}
			if got := Audit(l, s.Add.Kind, peer, str(s.Add.IP), s.Add.Detail, time.UnixMilli(s.At)); got != s.Expect {
				t.Errorf("step %d: %s, expected %s", i, got, s.Expect)
			}
		case s.Prune != nil:
			PruneAudit(l, time.UnixMilli(*s.Prune))
		default:
			got := []string{}
			for _, e := range read(l, 0) {
				got = append(got, entryHex(e))
			}
			if !slices.Equal(got, append([]string{}, s.Entries...)) {
				t.Errorf("step %d: %v\nexpected %v", i, got, s.Entries)
			}
		}
	}
}

func TestAuditSteps(t *testing.T) {
	var v auditVectors
	readJSON(t, "../spec/vectors/audit.json", &v)
	l, _ := NewAuditLog(AuditOptions{Rate: v.Log.Rate, Key: unhexT(t, v.LogKey)}, time.UnixMilli(v.Log.Steps[0].At))
	runAuditSteps(t, l, v.Log.Steps, AuditEntries)
}

// other periods and a full day, in memory and on disk (PLANUNG LF1, LF5)
func TestAuditPeriodVectors(t *testing.T) {
	var v auditVectors
	readJSON(t, "../spec/vectors/audit.json", &v)
	if len(v.Logs) == 0 {
		t.Fatal("no sequences")
	}
	for _, x := range v.Logs {
		t.Run(x.Name, func(t *testing.T) {
			o := AuditOptions{Log: &x.LogConfig, Rate: x.Rate, DayBytes: x.DayBytes, Key: unhexT(t, v.LogKey)}
			for _, disk := range []bool{false, true} {
				read := AuditEntries
				if disk {
					o.Dir, read = t.TempDir(), ReadAudit
				}
				runAuditSteps(t, newLog(t, o, x.Steps[0].At), x.Steps, read)
			}
		})
	}
}

func TestAuditDisk(t *testing.T) {
	var v auditVectors
	readJSON(t, "../spec/vectors/audit.json", &v)
	dir := t.TempDir()
	t0 := v.Log.Steps[0].At
	l, err := NewAuditLog(AuditOptions{Dir: dir, Rate: v.Log.Rate, Key: unhexT(t, v.LogKey)}, time.UnixMilli(t0))
	if err != nil {
		t.Fatal(err)
	}
	runAuditSteps(t, l, v.Log.Steps[:7], AuditEntries)
	names := func() []string {
		fs, _ := os.ReadDir(dir)
		var out []string
		for _, f := range fs {
			out = append(out, f.Name())
		}
		return out
	}
	if got := names(); !slices.Equal(got, []string{"2027-01-01", "keys"}) {
		t.Fatal(got)
	}
	onDisk := func() []string {
		raw, _ := os.ReadFile(filepath.Join(dir, "2027-01-01"))
		vals, err := DecodeSequence(raw)
		if err != nil {
			t.Fatal(err)
		}
		out := []string{}
		for _, x := range vals {
			b, _ := EncodeValue(x)
			out = append(out, hex.EncodeToString(b))
		}
		return out
	}
	if got := onDisk(); !slices.Equal(got, v.Log.Steps[7].Entries) {
		t.Fatal(got)
	}
	day := int64(24 * time.Hour / time.Millisecond)
	PruneAudit(l, time.UnixMilli(t0+7*day+25))
	if got := onDisk(); !slices.Equal(got, v.Log.Steps[11].Entries) {
		t.Fatal(got)
	}
	again, _ := NewAuditLog(AuditOptions{Dir: dir}, time.UnixMilli(t0+8*day))
	if len(again.keys) != 1 || hex.EncodeToString(again.keys[0].key) != v.LogKey {
		t.Fatal("log-key not loaded")
	}
	PruneAudit(again, time.UnixMilli(t0+31*day+1))
	if got := names(); !slices.Equal(got, []string{"keys"}) {
		t.Fatal(got)
	}
	Audit(again, "forbidden", make([]byte, 34), "", "echo", time.UnixMilli(t0+31*day+2))
	if len(again.keys) != 2 || hex.EncodeToString(again.keys[1].key) == v.LogKey {
		t.Fatal("no new log-key")
	}
	PruneAudit(again, time.UnixMilli(t0+31*day+2+30*day+1))
	if len(again.keys) != 1 {
		t.Fatal("old log-key not deleted")
	}
	// Broken end: cut off during cleanup, even on the same day; a file without
	// a readable entry is deleted.
	t1 := time.Date(2027, 4, 1, 0, 0, 0, 0, time.UTC).UnixMilli()
	ok := encodeEntry(AuditEntry{Time: t1 + 1, Kind: "forbidden", Detail: "echo"})
	os.WriteFile(filepath.Join(dir, "2027-04-01"), append(slices.Clone(ok), 0x85, 0xff), 0o600)
	os.WriteFile(filepath.Join(dir, "2027-04-02"), []byte{0x85, 0xff}, 0o600)
	PruneAudit(again, time.UnixMilli(t1+day+3_600_000))
	if got, _ := os.ReadFile(filepath.Join(dir, "2027-04-01")); !bytes.Equal(got, ok) {
		t.Fatalf("broken end not cut off: %x", got)
	}
	if slices.Contains(names(), "2027-04-02") {
		t.Fatal("unreadable file not deleted")
	}
}

func foreignToken(t *testing.T, holder []byte) TokenBundle {
	t.Helper()
	b := biscuit.NewBuilder(ed25519.NewKeyFromSeed(seedOf(9)))
	blk, err := parser.FromStringBlock(fmt.Sprintf(`holder(hex:%x); right("echo");`, holder))
	if err != nil {
		t.Fatal(err)
	}
	b.AddBlock(blk)
	tok, _ := b.Build()
	data, _ := tok.Serialize()
	return TokenBundle{Token: data}
}

type auditRow struct{ kind, peer, ip, detail string }

func auditRows(l *AuditLog) []auditRow {
	var out []auditRow
	for _, e := range AuditEntries(l, 0) {
		out = append(out, auditRow{e.Kind, hex.EncodeToString(e.Peer), e.IP, e.Detail})
	}
	slices.SortFunc(out, func(a, b auditRow) int {
		return cmpStr(a.kind+a.detail, b.kind+b.detail)
	})
	return out
}

func cmpStr(a, b string) int {
	switch {
	case a < b:
		return -1
	case a > b:
		return 1
	}
	return 0
}

func TestAuditConnections(t *testing.T) {
	ctx := context.Background()
	l, _ := NewAuditLog(AuditOptions{}, time.Now())
	svc, _ := NewService([]ServiceMethod{
		{Name: "echo", ID: 8, Handler: func(_ context.Context, c Request) (any, error) { return c.Args[0], nil }},
		{Name: "secret", ID: 9, Handler: func(context.Context, Request) (any, error) { return "secret", nil }},
		{Name: "hint", ID: 10, Kind: KindNotify, Handler: func(context.Context, Request) (any, error) { return nil, nil }},
	})
	limits := DefaultLimits()
	limits.HandshakeRate = 2
	n := startNode(t, svc, RPCConfig{Access: newAccess(t, false, "", 300*time.Millisecond), Audit: l}, limits)
	tok := accessToken(t, clientID(t), "echo")
	foreign := foreignToken(t, clientID(t))
	c := dialAccess(t, n, svc, []TokenBundle{tok, foreign}, TokenRefsOf([]TokenBundle{tok, foreign}))
	if v, err := InvokeName(ctx, c, "echo", []any{"a"}); err != nil || v != "a" {
		t.Fatal(v, err)
	}
	if _, err := InvokeName(ctx, c, "secret", nil); code(err) != CodeForbidden {
		t.Fatal(err)
	}
	Notify(ctx, c, "hint")
	// other peer without token: deadline 300 ms, then closed
	hc, _ := cfgs(t)
	hc.Seed = seedOf(3)
	if sc, err := DialHello(ctx, "tcp", n.addr, hc, Hello{ManifestHash: svc.ManifestHash}); err == nil {
		other := ServeRPC(sc, svc, RPCConfig{})
		t.Cleanup(func() { CloseRPC(other) })
		send(other, Frame{Type: FramePad})
	} else {
		t.Fatal(err)
	}
	time.Sleep(500 * time.Millisecond)
	// third handshake in the same second: rate per IP
	if raw, err := net.Dial("tcp", n.addr); err == nil {
		time.Sleep(100 * time.Millisecond)
		raw.Close()
	}
	key := l.keys[len(l.keys)-1].key
	other, _ := NewIdentity(seedOf(3), ProfileClassic)
	me := hex.EncodeToString(AuditPseudonym(key, clientID(t)))
	want := []auditRow{
		{"forbidden", me, "", "hint"},
		{"forbidden", me, "", "secret"},
		{"rejected", hex.EncodeToString(AuditPseudonym(key, []byte(other.PeerID))), "127.0.0.1", "admission"},
		{"rejected", "", "127.0.0.1", "rate"},
		{"token", me, "", "root"},
	}
	if got := auditRows(l); !slices.Equal(got, want) {
		t.Fatalf("%v\nexpected %v", got, want)
	}
}

func TestAuditConnErrors(t *testing.T) {
	ctx := context.Background()
	l, _ := NewAuditLog(AuditOptions{}, time.Now())
	svc := accessService(t)
	n := startNode(t, svc, RPCConfig{Access: newAccess(t, false, "", 2*time.Second), Audit: l}, Limits{})
	tok := accessToken(t, clientID(t), "echo")
	c := dialAccess(t, n, svc, []TokenBundle{tok}, TokenRefsOf([]TokenBundle{tok}))
	if _, err := InvokeName(ctx, c, "echo", []any{"a"}); err != nil {
		t.Fatal(err)
	}
	c.SC.Conn.Write([]byte{0, 0}) // length 0 (5.1)
	time.Sleep(200 * time.Millisecond)
	c2 := dialAccess(t, n, svc, []TokenBundle{tok}, TokenRefsOf([]TokenBundle{tok}))
	if _, err := InvokeName(ctx, c2, "echo", []any{"b"}); err != nil {
		t.Fatal(err)
	}
	Send(c2.SC, []byte{0xff}) // not a valid frame
	time.Sleep(200 * time.Millisecond)
	var got []string
	for _, e := range AuditEntries(l, 0) {
		got = append(got, e.Kind+" "+e.IP+" "+e.Detail)
	}
	if !slices.Equal(got, []string{"conn 127.0.0.1 transport", "conn 127.0.0.1 protocol"}) {
		t.Fatal(got)
	}
}
