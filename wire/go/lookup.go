package wire

// Adressen finden (SPEC 2, 7.1, PLANUNG 4.5): der eigene Adress-Record, $lookup aus dem
// Record-Speicher und das Filtern von Adressen beim Veröffentlichen und beim Wählen.
// Gleich wie js/src/lookup.ts, geprüft mit vectors/lookup.json.
//
//   - Eigener Record: Adressen aus announce, sonst die öffentlichen aus listen;
//     seq = max(jetzt, letzte + 1); neu nach ¾ der ttl und wenn sich Adressen ändern.
//   - $lookup([peer-id]): den eigenen Record bekommt jeder zugelassene Peer; fremde nur
//     mit Recht "$lookup". Ohne gespeicherten Record fragt der Knoten einen direkt
//     verbundenen Peer nach dessen eigenem Record (ein Hop, nicht weiter).

import (
	"bytes"
	"context"
	"slices"
	"strings"
	"sync"
	"time"
)

// OwnRecordTTL ist die Standard-ttl des eigenen Records in Sekunden.
const OwnRecordTTL = 3600

// MaxLookupRecords ist die größte Zahl Records in einer Antwort von $lookup.
const MaxLookupRecords = 16

// Art einer Adresse (SPEC 2): wer sie veröffentlichen und wer sie wählen darf.
const (
	ScopePublic      = "public"
	ScopeLAN         = "lan"
	ScopeLoopback    = "loopback"
	ScopeUnspecified = "unspecified"
	ScopeMulticast   = "multicast"
	ScopeLocal       = "local"
)

func ip4Scope(a []byte) string {
	x, y := a[0], a[1]
	switch {
	case x == 0:
		return ScopeUnspecified
	case x == 127:
		return ScopeLoopback
	case x >= 224: // 224/4 Multicast, 240/4 reserviert, Broadcast
		return ScopeMulticast
	case x == 10 || (x == 172 && y&0xf0 == 16) || (x == 192 && y == 168) || (x == 169 && y == 254):
		return ScopeLAN
	}
	return ScopePublic
}

func ip6Scope(a []byte) string {
	if bytes.Equal(a[:12], []byte{0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0xff, 0xff}) {
		return ip4Scope(a[12:])
	}
	switch {
	case bytes.Equal(a, make([]byte, 16)):
		return ScopeUnspecified
	case bytes.Equal(a[:15], make([]byte, 15)) && a[15] == 1:
		return ScopeLoopback
	case a[0] == 0xff:
		return ScopeMulticast
	case a[0]&0xfe == 0xfc || (a[0] == 0xfe && a[1]&0xc0 == 0x80): // ULA, Link-local
		return ScopeLAN
	}
	return ScopePublic
}

func dnsScope(name string) string {
	n := strings.ToLower(name)
	switch {
	case n == "localhost" || strings.HasSuffix(n, ".localhost"): // RFC 6761
		return ScopeLoopback
	case n == "local" || strings.HasSuffix(n, ".local"): // mDNS
		return ScopeLAN
	}
	return ScopePublic
}

// AddrScope liefert die Art einer Multiaddr nach ihrem ersten Teil; unix ist "local".
func AddrScope(ma []byte) string {
	cs, err := MultiaddrComponents(ma)
	if err != nil || len(cs) == 0 {
		return ScopePublic
	}
	switch h := cs[0]; h.Code {
	case MaIP4:
		return ip4Scope(h.Value)
	case MaIP6:
		return ip6Scope(h.Value)
	case MaDNS, MaDNS4, MaDNS6:
		return dnsScope(string(h.Value))
	case MaUnix:
		return ScopeLocal
	}
	return ScopePublic // alg-relay
}

// PublishableAddrs liefert die Adressen für einen Record über $lookup oder pkarr: nur
// öffentliche (LAN nur über mDNS).
func PublishableAddrs(addrs [][]byte) [][]byte {
	var out [][]byte
	for _, a := range addrs {
		if AddrScope(a) == ScopePublic {
			out = append(out, a)
		}
	}
	return out
}

// DialableForeignAddrs liefert die Adressen aus fremden Records, die ein Knoten wählen
// darf: ohne Loopback, unspezifizierte Adressen, Multicast und lokale Pfade.
func DialableForeignAddrs(addrs [][]byte) [][]byte {
	var out [][]byte
	for _, a := range addrs {
		switch AddrScope(a) {
		case ScopeLoopback, ScopeUnspecified, ScopeMulticast, ScopeLocal:
		default:
			out = append(out, a)
		}
	}
	return out
}

// LookupConn ist, was $lookup von einer Verbindung braucht: Peer-ID, eine Abfrage beim
// Peer und ob der Knoten dort schon senden darf (als Responder erst nach der ersten
// Nachricht, SPEC 4).
type LookupConn struct {
	Peer  PeerID
	Ask   func(ctx context.Context, peer PeerID) (any, error)
	Ready func() bool
}

// Lookup ist der Zustand für $lookup eines Knotens; geteilt von allen Verbindungen.
type Lookup struct {
	Identity     Identity
	Book         *AddressBook
	TTL          uint64
	WithStaticEK bool

	mu       sync.Mutex
	announce [][]byte
	own      []byte
	ownSeq   uint64
	ownAddrs [][]byte
	conns    map[PeerID][]*LookupConn
}

// NewLookup legt den Zustand an; ttl 0 heißt OwnRecordTTL.
func NewLookup(id Identity, book *AddressBook, announce [][]byte, ttl uint64) *Lookup {
	if ttl == 0 {
		ttl = OwnRecordTTL
	}
	return &Lookup{Identity: id, Book: book, TTL: ttl, announce: slices.Clone(announce), conns: map[PeerID][]*LookupConn{}}
}

// SetAnnounce setzt die Adressen des eigenen Records; neu beim nächsten Abruf.
func SetAnnounce(l *Lookup, addrs [][]byte) {
	l.mu.Lock()
	l.announce = slices.Clone(addrs)
	l.mu.Unlock()
}

// Announce liefert die Adressen des eigenen Records.
func Announce(l *Lookup) [][]byte {
	l.mu.Lock()
	defer l.mu.Unlock()
	return slices.Clone(l.announce)
}

func sameAddrs(a, b [][]byte) bool {
	return slices.EqualFunc(a, b, bytes.Equal)
}

// OwnRecord liefert den eigenen Record: neu, wenn keiner da ist, sich die Adressen
// geändert haben oder ¾ der ttl vorbei sind; seq = max(jetzt, letzte seq + 1) (SPEC 2).
// Er steht auch im Record-Speicher. Liefert außerdem seine seq.
func OwnRecord(l *Lookup, nowMs uint64) ([]byte, uint64, error) {
	l.mu.Lock()
	defer l.mu.Unlock()
	if l.own != nil && sameAddrs(l.ownAddrs, l.announce) && nowMs < l.ownSeq+l.TTL*1000*3/4 {
		return l.own, l.ownSeq, nil
	}
	seq := max(nowMs, l.ownSeq+1)
	rec, err := CreateAddressRecord(l.Identity, l.announce, l.TTL, seq, l.WithStaticEK)
	if err != nil {
		return nil, 0, err
	}
	l.own, l.ownSeq, l.ownAddrs = rec, seq, slices.Clone(l.announce)
	PutAddressRecord(l.Book, rec, max(nowMs, seq))
	return rec, seq, nil
}

func lookupConnOpened(l *Lookup, c *LookupConn) {
	l.mu.Lock()
	l.conns[c.Peer] = append(l.conns[c.Peer], c)
	l.mu.Unlock()
}

func lookupConnClosed(l *Lookup, c *LookupConn) {
	l.mu.Lock()
	defer l.mu.Unlock()
	s := slices.DeleteFunc(l.conns[c.Peer], func(x *LookupConn) bool { return x == c })
	if len(s) == 0 {
		delete(l.conns, c.Peer)
	} else {
		l.conns[c.Peer] = s
	}
}

// LookupArgs prüft die Argumente von $lookup: genau eine gültige Peer-ID.
func LookupArgs(args []any) (PeerID, bool) {
	if len(args) != 1 {
		return "", false
	}
	b, ok := args[0].([]byte)
	if !ok {
		return "", false
	}
	p, err := ParsePeerID(b)
	return p, err == nil
}

// TakeLookupResult übernimmt Records aus einer Antwort in den Speicher; liefert den
// gültigen Record von peer, falls dabei.
func TakeLookupResult(book *AddressBook, peer PeerID, result any, nowMs uint64) (AddressRecord, bool) {
	list, ok := result.([]any)
	if !ok || len(list) > MaxLookupRecords {
		return AddressRecord{}, false
	}
	found := false
	for _, x := range list {
		rec, ok := x.([]byte)
		if !ok {
			continue
		}
		r, res := PutAddressRecord(book, rec, nowMs)
		if (res == "ok" || res == "known" || res == "old") && r.PeerID == peer {
			found = true
		}
	}
	if !found {
		return AddressRecord{}, false
	}
	_, r, ok := GetAddressRecord(book, peer, nowMs)
	return r, ok
}

func nowMs() uint64 { return uint64(time.Now().UnixMilli()) }

// LookupAnswer ist die Antwort auf $lookup(peer): der eigene Record; sonst (nur mit
// mayOthers) der gespeicherte, und ohne einen solchen der eigene Record eines direkt
// verbundenen Peers.
func LookupAnswer(ctx context.Context, l *Lookup, peer PeerID, mayOthers bool) ([]any, error) {
	if peer == l.Identity.PeerID {
		rec, _, err := OwnRecord(l, nowMs())
		if err != nil {
			return nil, err
		}
		return []any{rec}, nil
	}
	if !mayOthers {
		return []any{}, nil
	}
	if rec, _, ok := GetAddressRecord(l.Book, peer, nowMs()); ok {
		return []any{rec}, nil
	}
	l.mu.Lock()
	conns := slices.Clone(l.conns[peer])
	l.mu.Unlock()
	for _, c := range conns {
		if !c.Ready() {
			continue // Sendesperre des Responders: nicht warten
		}
		res, err := c.Ask(ctx, peer)
		if err != nil {
			continue
		}
		TakeLookupResult(l.Book, peer, res, nowMs())
		if rec, _, ok := GetAddressRecord(l.Book, peer, nowMs()); ok {
			return []any{rec}, nil
		}
	}
	return []any{}, nil
}

// LookupPeer fragt den Peer nach dem Record einer Peer-ID ($lookup, 7.1); ungeprüft.
func LookupPeer(ctx context.Context, c *RPCConn, peer PeerID) ([][]byte, error) {
	r, err := Invoke(ctx, c, MethodLookup, []any{[]byte(peer)})
	if err != nil {
		return nil, err
	}
	list, ok := r.([]any)
	if !ok {
		return nil, NewCallError(CodeBadRequest, "$lookup: Liste von Records erwartet")
	}
	out := make([][]byte, 0, len(list))
	for _, x := range list {
		b, ok := x.([]byte)
		if !ok {
			return nil, NewCallError(CodeBadRequest, "$lookup: Liste von Records erwartet")
		}
		out = append(out, b)
	}
	return out, nil
}

// lookupHandler beantwortet $lookup (7.1): den eigenen Record bekommt jeder zugelassene
// Peer; fremde nur mit Recht "$lookup", sonst 403 (wie Anwendungsmethoden, 8.5).
func lookupHandler(ctx context.Context, c *RPCConn, args []any) (any, error) {
	l := c.cfg.Lookup
	peer, ok := LookupArgs(args)
	if !ok {
		return nil, NewCallError(CodeBadRequest, "args[0]: Peer-ID erwartet")
	}
	if peer != l.Identity.PeerID && !allowed(c, ServiceMethod{Name: "$lookup", Kind: KindCall}, args) {
		auditConn(c, "forbidden", "$lookup")
		return nil, NewCallError(CodeForbidden, "")
	}
	return LookupAnswer(ctx, l, peer, true)
}
