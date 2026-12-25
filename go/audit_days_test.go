package alligator

// Retention periods, the limit per day and the daily files of the audit log (PLANUNG LF1 to LF6),
// like js/src/audit.test.ts. Every test has a fixed clock.

import (
	"bytes"
	"fmt"
	"os"
	"path/filepath"
	"slices"
	"testing"
	"time"
)

var auditT0 = time.Date(2027, 1, 1, 0, 0, 0, 0, time.UTC).UnixMilli()

func newLog(t *testing.T, o AuditOptions, at int64) *AuditLog {
	t.Helper()
	l, err := NewAuditLog(o, time.UnixMilli(at))
	if err != nil {
		t.Fatal(err)
	}
	return l
}

func auditAt(l *AuditLog, ip, detail string, at int64) string {
	return Audit(l, "rejected", nil, ip, detail, time.UnixMilli(at))
}

func texts(list []AuditEntry, f func(AuditEntry) string) []string {
	out := []string{}
	for _, e := range list {
		out = append(out, f(e))
	}
	return out
}

func entryIP(e AuditEntry) string     { return e.IP }
func entryDetail(e AuditEntry) string { return e.Detail }

func TestAuditDayStaysFull(t *testing.T) {
	o := AuditOptions{Dir: t.TempDir(), DayBytes: 100}
	l := newLog(t, o, auditT0+1000)
	size := len(encodeEntry(AuditEntry{Time: auditT0, Kind: "rejected", Detail: "rate"}))
	fits := int64(100 / size)
	var live []string
	_, _, stop := WatchAudit(l, 0, func(e AuditEntry) { live = append(live, e.Detail) })
	defer stop()
	for i := range fits + 5 {
		want := "ok"
		if i >= fits {
			want = "dropped"
		}
		if got := auditAt(l, "", "rate", auditT0+i); got != want {
			t.Fatal(i, got)
		}
	}
	if len(live) != int(fits) || len(AuditEntries(l, 0)) != int(fits) {
		t.Fatal("an entry that was not stored went on", live)
	}
	again := newLog(t, o, auditT0+1000)
	if got := auditAt(again, "", "rate", auditT0+2000); got != "dropped" {
		t.Fatal(got)
	}
	var want []string
	for i := range fits {
		want = append(want, fmt.Sprint(auditT0+i))
	}
	if got := texts(ReadAudit(again, 0), func(e AuditEntry) string { return fmt.Sprint(e.Time) }); !slices.Equal(got, want) {
		t.Fatal(got)
	}
	if got := auditAt(again, "", "rate", auditT0+dayMs); got != "ok" {
		t.Fatal(got)
	}
	if got := texts(ReadAudit(again, auditT0+dayMs), func(e AuditEntry) string { return e.Kind + " " + e.Detail }); !slices.Equal(got, []string{"dropped 1", "rejected rate"}) {
		t.Fatal(got)
	}
}

func TestAuditCleanupReadsWhatIsDue(t *testing.T) {
	dir := t.TempDir()
	open := func(ipDays int, at int64) *AuditLog {
		return newLog(t, AuditOptions{Dir: dir, Log: &LogConfig{KeepDays: 60, IPDays: ipDays}}, at)
	}
	l := open(7, auditT0)
	for i := range int64(20) {
		auditAt(l, "192.0.2.7", "rate", auditT0+i*dayMs)
	}
	mark := func(want string) {
		t.Helper()
		if b, err := os.ReadFile(filepath.Join(dir, "truncated")); err != nil || string(b) != want+"\n" {
			t.Fatalf("mark %q %v, expected %s", b, err, want)
		}
	}
	allTruncated := func(l *AuditLog) {
		t.Helper()
		list := texts(ReadAudit(l, 0), entryIP)
		if slices.ContainsFunc(list, func(ip string) bool { return ip != "192.0.2.0/24" }) {
			t.Fatal(list)
		}
	}
	now := auditT0 + 20*dayMs
	PruneAudit(l, time.UnixMilli(now))
	// days 0 to 11 are over for more than 7 days
	mark("2027-01-12")
	for i, ip := range texts(ReadAudit(l, 0), entryIP) {
		want := "192.0.2.7"
		if i <= 12 {
			want = "192.0.2.0/24"
		}
		if ip != want {
			t.Fatal(i, ip)
		}
	}
	// A done day is not read again, not even after a restart: a broken end there stays.
	file := filepath.Join(dir, "2027-01-04")
	raw, err := os.ReadFile(file)
	if err != nil {
		t.Fatal(err)
	}
	broken := append(slices.Clone(raw), 0x85, 0xff)
	os.WriteFile(file, broken, 0o600)
	again := open(7, now+dayMs)
	if got, _ := os.ReadFile(file); !bytes.Equal(got, broken) {
		t.Fatalf("a done day was read: %x", got)
	}
	mark("2027-01-13")
	// A shorter period truncates the days since, a longer one brings nothing back.
	open(0, now)
	mark("2027-01-19")
	allTruncated(again)
	open(60, now)
	mark("2027-01-19")
	// A clock that was set back writes into a done day: its new addresses are truncated later.
	again = open(7, now)
	auditAt(again, "192.0.2.9", "rate", auditT0+5*dayMs+5)
	mark("2027-01-05")
	PruneAudit(again, time.UnixMilli(now))
	allTruncated(again)
	// Without the mark, or with a broken one, every day is read once.
	for _, broken := range []string{"yesterday", "2027-99-99"} {
		os.WriteFile(filepath.Join(dir, "truncated"), []byte(broken), 0o600)
		open(7, now)
		mark("2027-01-12")
	}
	if got, _ := os.ReadFile(file); !bytes.Equal(got, raw) {
		t.Fatalf("the broken end is still there: %x", got)
	}
}

func TestAuditKeyStays(t *testing.T) {
	o := AuditOptions{Dir: t.TempDir(), Log: &LogConfig{KeepDays: 90, IPDays: 7}}
	l := newLog(t, o, auditT0)
	peer := peerOf(3)
	for _, day := range []int64{0, 31, 62} {
		Audit(l, "forbidden", peer, "", "echo", time.UnixMilli(auditT0+day*dayMs))
	}
	check := func(l *AuditLog, keys, known int) {
		t.Helper()
		got := 0
		for _, e := range ReadAudit(l, 0) {
			if slices.ContainsFunc(l.keys, func(k auditKey) bool { return bytes.Equal(AuditPseudonym(k.key, peer), e.Peer) }) {
				got++
			}
		}
		if len(l.keys) != keys || got != known {
			t.Fatalf("%d keys, %d known entries, expected %d and %d", len(l.keys), got, keys, known)
		}
	}
	check(l, 3, 3)
	check(newLog(t, o, auditT0+90*dayMs), 3, 3)
	PruneAudit(l, time.UnixMilli(auditT0+121*dayMs))
	check(l, 3, 2)
	PruneAudit(l, time.UnixMilli(auditT0+121*dayMs+1))
	check(l, 2, 1)
}

func TestWatchAuditDayByDay(t *testing.T) {
	l := newLog(t, AuditOptions{Dir: t.TempDir()}, auditT0)
	half := dayMs / 2
	for i := range int64(6) {
		auditAt(l, "", fmt.Sprint(i), auditT0+i*half)
	}
	live := []string{}
	days, last, stop := WatchAudit(l, auditT0+half, func(e AuditEntry) { live = append(live, e.Detail) })
	if !slices.Equal(days, []string{"2027-01-01", "2027-01-02"}) {
		t.Fatal(days)
	}
	for i, want := range [][]string{{"1"}, {"2", "3"}} {
		if got := texts(ReadAuditDay(l, days[i], auditT0+half), entryDetail); !slices.Equal(got, want) {
			t.Fatal(i, got)
		}
	}
	if got := texts(last, entryDetail); !slices.Equal(got, []string{"4", "5"}) {
		t.Fatal(got)
	}
	auditAt(l, "", "6", auditT0+3*dayMs)
	stop()
	auditAt(l, "", "7", auditT0+3*dayMs+1)
	if !slices.Equal(live, []string{"6"}) {
		t.Fatal(live)
	}
	if got := ReadAuditDay(l, "../keys", 0); got != nil {
		t.Fatal(got)
	}
}

func TestAuditFolderGone(t *testing.T) {
	dir := filepath.Join(t.TempDir(), "audit")
	l := newLog(t, AuditOptions{Dir: dir}, auditT0)
	if err := os.RemoveAll(dir); err != nil {
		t.Fatal(err)
	}
	heard := 0
	_, _, stop := WatchAudit(l, 0, func(AuditEntry) { heard++ })
	defer stop()
	if got := Audit(l, "forbidden", peerOf(3), "", "echo", time.UnixMilli(auditT0+1)); got != "dropped" {
		t.Fatal(got)
	}
	PruneAudit(l, time.UnixMilli(auditT0+dayMs))
	if n := len(ReadAudit(l, 0)) + len(AuditEntries(l, 0)) + heard; n != 0 {
		t.Fatal("an entry that was not stored went on")
	}
}
