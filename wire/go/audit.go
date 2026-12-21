package wire

// Audit-Log (SPEC 9.3, 14.3; PLANUNG 3.6): abgelehnte Aufrufe (403), ungültige Tokens,
// Verbindungsfehler (5.1) und abgewiesene Verbindungen (9.2, 8.10). Peer-IDs stehen nur
// pseudonym darin (BLAKE2s-128(key = log-key, peer-id)), IP-Adressen werden nach 7
// Tagen gekürzt, Einträge nach 30 Tagen gelöscht. Das Log hat ein Rate-Limit.
//
// Eintrag: CBOR [zeit-ms, art, peer (16 Byte) / null, ip / null, detail]. Gleiches
// Verhalten wie js/src/audit.ts und rust/src/audit.rs (vectors/audit.json).

import (
	"bytes"
	"crypto/rand"
	"fmt"
	"net"
	"net/netip"
	"os"
	"path/filepath"
	"regexp"
	"sort"
	"strconv"
	"strings"
	"sync"
	"time"
	"weak"

	"golang.org/x/crypto/blake2s"
)

const (
	auditDay = 24 * time.Hour
	// AuditKeep: Frist für Einträge und Wechsel des log-key (14.3).
	AuditKeep = 30 * auditDay
	// AuditIP: danach werden IP-Adressen gekürzt (14.3).
	AuditIP = 7 * auditDay
	// DefaultAuditRate: Einträge pro Sekunde (9.3).
	DefaultAuditRate = 100
	// AuditMemory: Einträge im Speicher (für admin.log).
	AuditMemory = 10_000
)

// AuditEntry ist ein Eintrag. Peer ist das Pseudonym (16 Byte) oder nil, IP leer = null.
type AuditEntry struct {
	Time   int64 // Millisekunden seit 1970
	Kind   string
	Peer   []byte
	IP     string
	Detail string
}

type auditKey struct {
	start int64
	key   []byte
}

// AuditLog ist das Log eines Knotens; sicher für mehrere Verbindungen.
type AuditLog struct {
	mu        sync.Mutex
	dir       string
	rate      int
	keys      []auditKey
	entries   []AuditEntry
	window    int64
	count     int
	dropped   int
	lastPrune int64
	// listeners bekommen jeden neuen Eintrag (admin.log mit live, 11.1); unter mu
	// aufgerufen, dürfen also nicht blockieren.
	listeners map[int]func(AuditEntry)
	nextID    int
}

// AuditPseudonym: BLAKE2s-128 mit dem log-key als Schlüssel (14.3).
func AuditPseudonym(key, peerID []byte) []byte {
	h, err := blake2s.New128(key)
	if err != nil {
		panic(err) // nur bei leerem oder zu langem Schlüssel
	}
	h.Write(peerID)
	return h.Sum(nil)
}

// FormatIPv6 schreibt 8 Gruppen nach RFC 5952.
func formatIPv6(g [8]uint16) string {
	best, n := -1, 0
	for i := 0; i < 8; {
		if g[i] != 0 {
			i++
			continue
		}
		j := i
		for j < 8 && g[j] == 0 {
			j++
		}
		if j-i > n && j-i >= 2 {
			best, n = i, j-i
		}
		i = j
	}
	hex := func(a []uint16) string {
		s := make([]string, len(a))
		for i, x := range a {
			s[i] = strconv.FormatUint(uint64(x), 16)
		}
		return strings.Join(s, ":")
	}
	if best < 0 {
		return hex(g[:])
	}
	return hex(g[:best]) + "::" + hex(g[best+n:])
}

func parseIP(s string) (netip.Addr, bool) {
	if i := strings.IndexByte(s, '%'); i >= 0 {
		s = s[:i]
	}
	a, err := netip.ParseAddr(s)
	if err != nil {
		return netip.Addr{}, false
	}
	return a.Unmap(), true
}

func groups(a netip.Addr) [8]uint16 {
	b := a.As16()
	var g [8]uint16
	for i := range g {
		g[i] = uint16(b[2*i])<<8 | uint16(b[2*i+1])
	}
	return g
}

// CanonicalIP: IPv4 mit Punkten, IPv6 nach RFC 5952, IPv4 in IPv6 als IPv4, ohne Zone.
// false bei ungültiger Adresse.
func CanonicalIP(address string) (string, bool) {
	a, ok := parseIP(address)
	if !ok {
		return "", false
	}
	if a.Is4() {
		return a.String(), true
	}
	return formatIPv6(groups(a)), true
}

// TruncateIP kürzt nach 14.3: IPv4 auf /24, IPv6 auf /48. Schon gekürzte bleiben gleich.
func TruncateIP(ip string) string {
	if strings.Contains(ip, "/") {
		return ip
	}
	a, ok := parseIP(ip)
	if !ok {
		return ip
	}
	if a.Is4() {
		b := a.As4()
		return fmt.Sprintf("%d.%d.%d.0/24", b[0], b[1], b[2])
	}
	g := groups(a)
	return formatIPv6([8]uint16{g[0], g[1], g[2]}) + "/48"
}

// AuditEntryValue: CBOR-Wert eines Eintrags.
func AuditEntryValue(e AuditEntry) any {
	var peer, ip any
	if e.Peer != nil {
		peer = e.Peer
	}
	if e.IP != "" {
		ip = e.IP
	}
	return []any{uint64(e.Time), e.Kind, peer, ip, e.Detail}
}

var auditKinds = map[string]bool{"forbidden": true, "token": true, "conn": true, "rejected": true, "dropped": true}

// AuditEntryFromValue liest einen Eintrag; false bei falscher Form.
func AuditEntryFromValue(v any) (AuditEntry, bool) {
	a, ok := v.([]any)
	if !ok || len(a) != 5 {
		return AuditEntry{}, false
	}
	t, ok1 := a[0].(uint64)
	kind, ok2 := a[1].(string)
	detail, ok3 := a[4].(string)
	if !ok1 || !ok2 || !ok3 || !auditKinds[kind] || t > 1<<53-1 {
		return AuditEntry{}, false
	}
	e := AuditEntry{Time: int64(t), Kind: kind, Detail: detail}
	if a[2] != nil {
		p, ok := a[2].([]byte)
		if !ok || len(p) != 16 {
			return AuditEntry{}, false
		}
		e.Peer = p
	}
	if a[3] != nil {
		ip, ok := a[3].(string)
		if !ok {
			return AuditEntry{}, false
		}
		e.IP = ip
	}
	return e, true
}

func encodeEntry(e AuditEntry) []byte {
	b, _ := EncodeValue(AuditEntryValue(e))
	return b
}

func dayName(t int64) string {
	return time.UnixMilli(t).UTC().Format("2006-01-02")
}

var dayFile = regexp.MustCompile(`^\d{4}-\d{2}-\d{2}$`)

func (l *AuditLog) saveKeys() {
	if l.dir == "" {
		return
	}
	list := make([]any, len(l.keys))
	for i, k := range l.keys {
		list[i] = []any{uint64(k.start), k.key}
	}
	b, err := EncodeValue(list)
	if err != nil {
		return
	}
	file := filepath.Join(l.dir, "keys")
	if os.WriteFile(file+".tmp", b, 0o600) == nil {
		os.Rename(file+".tmp", file)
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

// AuditOptions: Dir legt Tagesdateien <dir>/JJJJ-MM-TT (CBOR-Folge) und die log-keys in
// <dir>/keys ab; Rate 0 = DefaultAuditRate; Key nur für Tests (fester log-key).
type AuditOptions struct {
	Dir  string
	Rate int
	Key  []byte
}

// NewAuditLog legt das Log an und setzt die Fristen durch.
func NewAuditLog(o AuditOptions, now time.Time) (*AuditLog, error) {
	l := &AuditLog{dir: o.Dir, rate: o.Rate}
	if l.rate <= 0 {
		l.rate = DefaultAuditRate
	}
	if o.Dir != "" {
		if err := os.MkdirAll(o.Dir, 0o700); err != nil {
			return nil, err
		}
		l.keys = loadKeys(o.Dir)
	}
	if o.Key != nil {
		l.keys = []auditKey{{now.UnixMilli(), bytes.Clone(o.Key)}}
		l.saveKeys()
	}
	l.mu.Lock()
	l.prune(now.UnixMilli())
	l.mu.Unlock()
	return l, nil
}

func (l *AuditLog) currentKey(now int64) []byte {
	if n := len(l.keys); n > 0 && now-l.keys[n-1].start < AuditKeep.Milliseconds() {
		return l.keys[n-1].key
	}
	k := make([]byte, 32)
	rand.Read(k)
	l.keys = append(l.keys, auditKey{now, k})
	l.saveKeys()
	return k
}

func (l *AuditLog) store(e AuditEntry) {
	l.entries = append(l.entries, e)
	if len(l.entries) > AuditMemory {
		l.entries = append([]AuditEntry(nil), l.entries[len(l.entries)-AuditMemory:]...)
	}
	l.notify(e)
	if l.dir == "" {
		return
	}
	f, err := os.OpenFile(filepath.Join(l.dir, dayName(e.Time)), os.O_APPEND|os.O_CREATE|os.O_WRONLY, 0o600)
	if err != nil {
		return
	}
	f.Write(encodeEntry(e))
	f.Close()
}

// notify ruft die Listener; store hat nur die Datei im Blick.
func (l *AuditLog) notify(e AuditEntry) {
	for _, f := range l.listeners {
		f(e)
	}
}

// Audit schreibt einen Eintrag: peer ist die echte Peer-ID (wird pseudonymisiert) oder
// nil, ip eine Adresse in beliebiger Form oder leer. Über dem Rate-Limit wird verworfen
// und gezählt; der erste Eintrag der nächsten Sekunde nennt die Zahl (dropped). Ergebnis
// "ok" oder "dropped".
func Audit(l *AuditLog, kind string, peer []byte, ip, detail string, now time.Time) string {
	l.mu.Lock()
	defer l.mu.Unlock()
	t := now.UnixMilli()
	if t-l.lastPrune >= auditDay.Milliseconds() {
		l.prune(t)
	}
	if t-l.window >= 1000 {
		l.window, l.count = t, 0
		if l.dropped > 0 {
			l.store(AuditEntry{Time: t, Kind: "dropped", Detail: strconv.Itoa(l.dropped)})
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
	}
	l.store(e)
	return "ok"
}

// ReadAudit liefert alle Einträge mit Time >= since für admin.log (11.1): mit Ordner aus
// den Tagesdateien (eine Datei mit kaputtem Ende bis zum ersten kaputten Eintrag), sonst
// aus dem Speicher.
func ReadAudit(l *AuditLog, since int64) []AuditEntry {
	l.mu.Lock()
	defer l.mu.Unlock()
	return l.read(since)
}

func (l *AuditLog) read(since int64) []AuditEntry {
	var out []AuditEntry
	if l.dir == "" {
		for _, e := range l.entries {
			if e.Time >= since {
				out = append(out, e)
			}
		}
		return out
	}
	first := dayName(max(since, 0))
	names, _ := os.ReadDir(l.dir)
	var days []string
	for _, n := range names {
		if dayFile.MatchString(n.Name()) && n.Name() >= first {
			days = append(days, n.Name())
		}
	}
	sort.Strings(days)
	for _, d := range days {
		raw, err := os.ReadFile(filepath.Join(l.dir, d))
		if err != nil {
			continue
		}
		for _, v := range DecodeSequencePrefix(raw) {
			if e, ok := AuditEntryFromValue(v); ok && e.Time >= since {
				out = append(out, e)
			}
		}
	}
	return out
}

// WatchAudit liest wie ReadAudit und meldet danach f für jeden neuen Eintrag an, ohne
// Lücke dazwischen. f läuft unter der Sperre des Logs und darf nicht blockieren. stop
// meldet ab.
func WatchAudit(l *AuditLog, since int64, f func(AuditEntry)) (entries []AuditEntry, stop func()) {
	l.mu.Lock()
	defer l.mu.Unlock()
	entries = l.read(since)
	if l.listeners == nil {
		l.listeners = map[int]func(AuditEntry){}
	}
	id := l.nextID
	l.nextID++
	l.listeners[id] = f
	return entries, func() {
		l.mu.Lock()
		delete(l.listeners, id)
		l.mu.Unlock()
	}
}

// AuditListeners: Zahl der angemeldeten Listener (für Tests).
func AuditListeners(l *AuditLog) int {
	l.mu.Lock()
	defer l.mu.Unlock()
	return len(l.listeners)
}

// AuditEntries: Einträge im Speicher mit Time >= since (für admin.log, 11.1).
func AuditEntries(l *AuditLog, since int64) []AuditEntry {
	l.mu.Lock()
	defer l.mu.Unlock()
	var out []AuditEntry
	for _, e := range l.entries {
		if e.Time >= since {
			out = append(out, e)
		}
	}
	return out
}

// StartAuditTimer setzt die Fristen auch dann täglich durch, wenn der Knoten nichts
// schreibt (14.3): prüft stündlich, ob das letzte Aufräumen 24 h her ist. Der Timer hält
// das Log nicht am Leben; ist es weg, endet er.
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
			if now := time.Now().UnixMilli(); now-l.lastPrune >= auditDay.Milliseconds() {
				l.prune(now)
			}
			l.mu.Unlock()
		}
	}()
}

// PruneAudit setzt die Fristen durch (14.3): beim Start und mindestens täglich. Liest jede
// Tagesdatei und schneidet ein kaputtes Ende ab.
func PruneAudit(l *AuditLog, now time.Time) {
	l.mu.Lock()
	defer l.mu.Unlock()
	l.prune(now.UnixMilli())
}

func (l *AuditLog) prune(now int64) {
	l.lastPrune = now
	keep, ipMs := AuditKeep.Milliseconds(), AuditIP.Milliseconds()
	fix := func(e AuditEntry) (AuditEntry, bool) {
		if now-e.Time > keep {
			return e, false
		}
		if e.IP != "" && now-e.Time > ipMs {
			e.IP = TruncateIP(e.IP)
		}
		return e, true
	}
	kept := l.entries[:0]
	for _, e := range l.entries {
		if f, ok := fix(e); ok {
			kept = append(kept, f)
		}
	}
	l.entries = kept
	// log-keys: ein Schlüssel wird gebraucht, bis die Einträge seines Zeitraums weg sind
	var keys []auditKey
	for i, k := range l.keys {
		if i == len(l.keys)-1 || now-l.keys[i+1].start <= keep {
			keys = append(keys, k)
		}
	}
	if len(keys) != len(l.keys) {
		l.keys = keys
		l.saveKeys()
	}
	if l.dir == "" {
		return
	}
	files, _ := os.ReadDir(l.dir)
	for _, f := range files {
		if !dayFile.MatchString(f.Name()) {
			continue
		}
		d, err := time.Parse("2006-01-02", f.Name())
		if err != nil {
			continue
		}
		day := d.UnixMilli()
		file := filepath.Join(l.dir, f.Name())
		if now-(day+auditDay.Milliseconds()) > keep {
			os.Remove(file) // alle Einträge älter als die Frist
			continue
		}
		raw, err := os.ReadFile(file)
		if err != nil {
			continue
		}
		// Ein kaputtes Ende (Abbruch beim Schreiben) wird abgeschnitten, sonst wären alle
		// späteren Einträge des Tages dahinter unlesbar. Ohne lesbaren Eintrag geht die Datei.
		var out []byte
		for _, v := range DecodeSequencePrefix(raw) {
			e, ok := AuditEntryFromValue(v)
			if !ok {
				continue
			}
			if g, keepIt := fix(e); keepIt {
				out = append(out, encodeEntry(g)...)
			}
		}
		if len(out) == 0 {
			os.Remove(file)
		} else if !bytes.Equal(out, raw) {
			if os.WriteFile(file+".tmp", out, 0o600) == nil {
				os.Rename(file+".tmp", file)
			}
		}
	}
}

// hostOf: IP-Adresse einer net.Addr ohne Port (für das Audit-Log).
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
