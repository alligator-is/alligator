package alligator

// Audit log (SPEC 9.3, 14.3; PLANUNG 3.6, LF): rejected calls (403), invalid tokens, connection
// errors (5.1) and refused connections (9.2, 8.10). Peer IDs appear only pseudonymously
// (BLAKE2s-128(key = log-key, peer-id)). Entries are deleted after 30 days, IP addresses in them
// truncated after 7; "log" in node.json changes both. The log has a rate limit and takes at most
// 16 MiB a day.
//
// Entry: CBOR [time-ms, kind, peer (16 bytes) / null, ip / null, detail] (audit_entry.go), stored
// in daily files (audit_days.go). Same behaviour as js/src/audit.ts and rust/src/audit.rs
// (vectors/audit.json).

import (
	"bytes"
	"crypto/rand"
	"net"
	"os"
	"path/filepath"
	"strconv"
	"sync"
	"time"
	"weak"
)

const (
	// AuditKey: the log-key rotates after this time (14.3).
	AuditKey = 30 * auditDay
	// DefaultAuditRate: entries per second (9.3).
	DefaultAuditRate = 100
	// AuditDayBytes: the log takes at most this many bytes a day (UTC); after that entries are only
	// counted (9.2).
	AuditDayBytes = 16 * 1024 * 1024
)

type auditKey struct {
	start int64
	key   []byte
}

// AuditLog is the log of a node; safe for multiple connections.
type AuditLog struct {
	mu       sync.Mutex
	dir      string
	rate     int
	dayBytes int
	// periods: how long entries and the whole IP addresses in them stay.
	periods auditPeriods
	// keys are the log-keys with the start of their period; the last one is current.
	keys      []auditKey
	days      dayFiles
	window    int64
	count     int
	dropped   int
	lastPrune int64
	// listeners get every new entry (admin.log with live, 11.1); called under mu,
	// so they must not block.
	listeners map[int]func(AuditEntry)
	nextID    int
}

func (l *AuditLog) saveKeys() {
	if l.dir == "" {
		return
	}
	list := make([]any, len(l.keys))
	for i, k := range l.keys {
		list[i] = []any{uint64(k.start), k.key}
	}
	if b, err := EncodeValue(list); err == nil {
		replaceFile(filepath.Join(l.dir, "keys"), b)
	}
}

func loadKeys(dir string) []auditKey {
	b, err := os.ReadFile(filepath.Join(dir, "keys"))
	if err != nil {
		return nil
	}
	v, err := DecodeValue(b)
	list, ok := v.([]any)
	if err != nil || !ok {
		return nil
	}
	var out []auditKey
	for _, x := range list {
		k, ok := x.([]any)
		if !ok || len(k) != 2 {
			continue
		}
		start, ok1 := k[0].(uint64)
		key, ok2 := k[1].([]byte)
		if ok1 && ok2 && len(key) == 32 {
			out = append(out, auditKey{int64(start), key})
		}
	}
	return out
}

// AuditOptions: Dir stores daily files <dir>/YYYY-MM-DD (CBOR sequence) and the log-keys in
// <dir>/keys; Log is "log" of node.json (11.4), nil = the defaults. Rate (0 = DefaultAuditRate),
// DayBytes (0 = AuditDayBytes) and Key (fixed log-key) are for tests.
type AuditOptions struct {
	Dir      string
	Log      *LogConfig
	Rate     int
	DayBytes int
	Key      []byte
}

// NewAuditLog creates the log and enforces the retention periods.
func NewAuditLog(o AuditOptions, now time.Time) (*AuditLog, error) {
	c := LogConfig{KeepDays: LogKeepDays, IPDays: LogIPDays}
	if o.Log != nil {
		c = *o.Log
	}
	l := &AuditLog{dir: o.Dir, rate: o.Rate, dayBytes: o.DayBytes,
		periods: auditPeriods{keepMs: int64(c.KeepDays) * dayMs, ipMs: int64(c.IPDays) * dayMs}}
	if l.rate <= 0 {
		l.rate = DefaultAuditRate
	}
	if l.dayBytes <= 0 {
		l.dayBytes = AuditDayBytes
	}
	if o.Dir != "" {
		if err := os.MkdirAll(o.Dir, 0o700); err != nil {
			return nil, err
		}
		l.keys = loadKeys(o.Dir)
	}
	l.days = openDays(o.Dir)
	if o.Key != nil {
		l.keys = []auditKey{{now.UnixMilli(), bytes.Clone(o.Key)}}
		l.saveKeys()
	}
	PruneAudit(l, now)
	return l, nil
}

// currentKey is the current log-key; it rotates after 30 days (14.3).
func (l *AuditLog) currentKey(now int64) []byte {
	if n := len(l.keys); n > 0 && now-l.keys[n-1].start < AuditKey.Milliseconds() {
		return l.keys[n-1].key
	}
	k := make([]byte, 32)
	rand.Read(k)
	l.keys = append(l.keys, auditKey{now, k})
	l.saveKeys()
	return k
}

// store keeps an entry and tells the listeners; false if the day is full or the file cannot be
// written.
func (l *AuditLog) store(e AuditEntry) bool {
	if !appendDay(&l.days, e, l.dayBytes) {
		return false
	}
	for _, f := range l.listeners {
		f(e)
	}
	return true
}

// Audit writes an entry: peer is the real peer ID (gets pseudonymised) or nil, ip an address in
// any form or empty. Above the limits (per second and per day) entries are dropped and counted;
// the first entry of a later second that has room states the count (dropped). Result "ok" or
// "dropped".
func Audit(l *AuditLog, kind string, peer []byte, ip, detail string, now time.Time) string {
	l.mu.Lock()
	defer l.mu.Unlock()
	t := now.UnixMilli()
	if t-l.lastPrune >= dayMs {
		l.prune(t)
	}
	if t-l.window >= 1000 {
		l.window, l.count = t, 0
		if l.dropped > 0 && l.store(AuditEntry{Time: t, Kind: "dropped", Detail: strconv.Itoa(l.dropped)}) {
			l.dropped = 0
		}
	}
	if l.count >= l.rate {
		l.dropped++
		return "dropped"
	}
	l.count++
	e := AuditEntry{Time: t, Kind: kind, Detail: detail}
	if peer != nil {
		e.Peer = AuditPseudonym(l.currentKey(t), peer)
	}
	if ip != "" {
		e.IP, _ = CanonicalIP(ip)
		if e.IP != "" && l.periods.ipMs == 0 {
			e.IP = TruncateIP(e.IP)
		}
	}
	if !l.store(e) {
		l.dropped++
		return "dropped"
	}
	return "ok"
}

// AuditEntries: entries in memory with Time >= since (for admin.log, 11.1).
func AuditEntries(l *AuditLog, since int64) []AuditEntry {
	l.mu.Lock()
	defer l.mu.Unlock()
	return entriesSince(l.days.entries, since)
}

// AuditDays are the days with entries from the day of since on, ascending, to read them one after
// the other with ReadAuditDay; empty without a folder (AuditEntries has them all then).
func AuditDays(l *AuditLog, since int64) []string {
	l.mu.Lock()
	defer l.mu.Unlock()
	return listDays(&l.days, since)
}

// ReadAuditDay returns the entries of one day with Time >= since; a file with a broken end up to
// the first broken entry.
func ReadAuditDay(l *AuditLog, day string, since int64) []AuditEntry {
	if l.dir == "" || !isDayName(day) {
		return nil
	}
	l.mu.Lock()
	defer l.mu.Unlock()
	return readDay(&l.days, day, since)
}

// ReadAudit returns all entries with Time >= since at once: with a directory from the daily files,
// otherwise from memory. With a long retention period this is a lot; AuditDays goes day by day.
func ReadAudit(l *AuditLog, since int64) []AuditEntry {
	if l.dir == "" {
		return AuditEntries(l, since)
	}
	var out []AuditEntry
	for _, day := range AuditDays(l, since) {
		out = append(out, ReadAuditDay(l, day, since)...)
	}
	return out
}

// WatchAudit returns the entries with Time >= since for admin.log (11.1) and registers f for every
// new entry until stop is called, without a gap in between. last holds the entries of the latest
// day; those of the days before it are still to be read with ReadAuditDay. f runs under the log's
// lock and must not block.
func WatchAudit(l *AuditLog, since int64, f func(AuditEntry)) (days []string, last []AuditEntry, stop func()) {
	l.mu.Lock()
	defer l.mu.Unlock()
	days = listDays(&l.days, since)
	if n := len(days); n > 0 {
		last = readDay(&l.days, days[n-1], since)
		days = days[:n-1]
	} else if l.dir == "" {
		last = entriesSince(l.days.entries, since)
	}
	if l.listeners == nil {
		l.listeners = map[int]func(AuditEntry){}
	}
	id := l.nextID
	l.nextID++
	l.listeners[id] = f
	return days, last, func() {
		l.mu.Lock()
		delete(l.listeners, id)
		l.mu.Unlock()
	}
}

// AuditListeners: number of registered listeners (for tests).
func AuditListeners(l *AuditLog) int {
	l.mu.Lock()
	defer l.mu.Unlock()
	return len(l.listeners)
}

// StartAuditTimer enforces the retention periods daily even when the node writes
// nothing (14.3): checks hourly whether the last cleanup is 24 h ago. The timer does not
// keep the log alive; once it is gone, the timer ends.
func StartAuditTimer(l *AuditLog) {
	w := weak.Make(l)
	go func() {
		t := time.NewTicker(time.Hour)
		defer t.Stop()
		for range t.C {
			l := w.Value()
			if l == nil {
				return
			}
			l.mu.Lock()
			if now := time.Now().UnixMilli(); now-l.lastPrune >= dayMs {
				l.prune(now)
			}
			l.mu.Unlock()
		}
	}()
}

// PruneAudit enforces the retention periods (14.3): at start and at least daily. Reads only the
// daily files in which something is due, one after the other, and cuts off a broken end.
func PruneAudit(l *AuditLog, now time.Time) {
	l.mu.Lock()
	defer l.mu.Unlock()
	l.prune(now.UnixMilli())
}

func (l *AuditLog) prune(now int64) {
	l.lastPrune = now
	// log-keys: a key is needed until the entries of its period are gone
	var keys []auditKey
	for i, k := range l.keys {
		if i == len(l.keys)-1 || now-l.keys[i+1].start <= l.periods.keepMs {
			keys = append(keys, k)
		}
	}
	if len(keys) != len(l.keys) {
		l.keys = keys
		l.saveKeys()
	}
	pruneDays(&l.days, now, l.periods)
}

// hostOf: IP address of a net.Addr without port (for the audit log).
func hostOf(a net.Addr) string {
	if a == nil || isLocalAddr(a) {
		return ""
	}
	host, _, err := net.SplitHostPort(a.String())
	if err != nil {
		return a.String()
	}
	return host
}
