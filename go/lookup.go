package alligator

// Finding addresses (SPEC 2, 7.1, PLANUNG 4.5): the own address record, $lookup from the
// record store and the filtering of addresses when publishing and when dialing.
// Same as js/src/lookup.ts, checked with vectors/lookup.json.
//
//   - Own record: addresses from announce, otherwise the public ones from listen;
//     seq = max(now, last + 1); new after ¾ of the ttl and when addresses change.
//   - $lookup([peer-id]): every admitted peer gets the own record; foreign ones only
//     with the right "$lookup". For these, even with a stored record, the node asks a directly
//     connected peer for its own record (one hop, not further).

import (
	"bytes"
	"context"
	"slices"
	"strings"
	"sync"
	"time"
)

// OwnRecordTTL is the default ttl of the own record in seconds.
const OwnRecordTTL = 3600

const (
	// LookupFresh is how long the record of a connected peer counts after it was asked for it (PLANUNG CI33).
	LookupFresh = time.Second
	// LookupAsk is how long $lookup waits for a connected peer whose record is already stored.
	LookupAsk = 2 * time.Second
)

// MaxLookupRecords is the largest number of records in an answer of $lookup.
const MaxLookupRecords = 16

// Kind of an address (SPEC 2): who may publish it and who may dial it.
const (
	ScopePublic = "public"
	// ScopeLAN: private and link-local networks (10/8, 172.16/12, 192.168/16, 169.254/16, fc00::/7,
	// fe80::/10) and *.local; announced only via mDNS.
	ScopeLAN = "lan"
	// ScopeLoopback: 127.0.0.0/8, ::1, localhost and *.localhost; not dialed from foreign records.
	ScopeLoopback = "loopback"
	// ScopeUnspecified: 0.0.0.0/8 and ::; not dialed from foreign records.
	ScopeUnspecified = "unspecified"
	// ScopeMulticast: 224.0.0.0 and above (multicast, reserved, broadcast) and ff00::/8; not dialed
	// from foreign records.
	ScopeMulticast = "multicast"
	// ScopeLocal: unix, the local transport on the own machine; not dialed from foreign records.
	ScopeLocal = "local"
)

func ip4Scope(a []byte) string {
	x, y := a[0], a[1]
	switch {
	case x == 0:
		return ScopeUnspecified
	case x == 127:
		return ScopeLoopback
	case x >= 224: // 224/4 multicast, 240/4 reserved, broadcast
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

// ipScope returns the kind of an IP address given as 4 or 16 bytes.
func ipScope(ip []byte) string {
	if len(ip) == 4 {
		return ip4Scope(ip)
	}
	return ip6Scope(ip)
}

// AddrScope returns the kind of a multiaddr by its first part; unix is "local", and so is one that
// cannot be read: nobody dials or publishes it.
func AddrScope(ma []byte) string {
	cs, err := MultiaddrComponents(ma)
	if err != nil || len(cs) == 0 {
		return ScopeLocal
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

// PublishableAddrs returns the addresses for a record via $lookup or pkarr: only
// public ones (LAN only via mDNS).
func PublishableAddrs(addrs [][]byte) [][]byte {
	var out [][]byte
	for _, a := range addrs {
		if AddrScope(a) == ScopePublic {
			out = append(out, a)
		}
	}
	return out
}

// DialableForeignAddrs returns the addresses from foreign records that a node may
// dial: without loopback, unspecified addresses, multicast and local paths.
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

// LookupConn is what $lookup needs from a connection: peer ID, a query to the
// peer and whether the node may already send there (as responder only after the first
// message, SPEC 4).
type LookupConn struct {
	Peer  PeerID
	Ask   func(ctx context.Context, peer PeerID) (any, error)
	Ready func() bool
	asked uint64 // when the last question over it ended (ms); under Lookup.mu
}

// Lookup is the state for $lookup of a node; shared by all connections.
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

// NewLookup creates the state; ttl 0 means OwnRecordTTL.
func NewLookup(id Identity, book *AddressBook, announce [][]byte, ttl uint64) *Lookup {
	if ttl == 0 {
		ttl = OwnRecordTTL
	}
	return &Lookup{Identity: id, Book: book, TTL: ttl, announce: slices.Clone(announce), conns: map[PeerID][]*LookupConn{}}
}

// SetAnnounce sets the addresses of the own record; new on the next retrieval.
func SetAnnounce(l *Lookup, addrs [][]byte) {
	l.mu.Lock()
	l.announce = slices.Clone(addrs)
	l.mu.Unlock()
}

// Announce returns the addresses of the own record.
func Announce(l *Lookup) [][]byte {
	l.mu.Lock()
	defer l.mu.Unlock()
	return slices.Clone(l.announce)
}

func sameAddrs(a, b [][]byte) bool {
	return slices.EqualFunc(a, b, bytes.Equal)
}

// OwnRecord returns the own record: new if there is none, the addresses have
// changed or ¾ of the ttl have passed; seq = max(now, last seq + 1) (SPEC 2).
// It is also in the record store. Also returns its seq.
func OwnRecord(l *Lookup, nowMs uint64) ([]byte, uint64, error) {
	l.mu.Lock()
	defer l.mu.Unlock()
	if l.own != nil && sameAddrs(l.ownAddrs, l.announce) && nowMs < l.ownSeq+l.TTL*1000*3/4 {
		return l.own, l.ownSeq, nil
	}
	return newOwnRecord(l, nowMs)
}

// RenewOwnRecord makes a new own record at once, with a higher seq than the last one, also
// when the addresses are the same (network change, PLANUNG VM14). Also returns its seq.
func RenewOwnRecord(l *Lookup, nowMs uint64) ([]byte, uint64, error) {
	l.mu.Lock()
	defer l.mu.Unlock()
	return newOwnRecord(l, nowMs)
}

// newOwnRecord: seq = max(now, last seq + 1), into the record store (l.mu is locked).
func newOwnRecord(l *Lookup, nowMs uint64) ([]byte, uint64, error) {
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

// LookupArgs checks the arguments of $lookup: exactly one valid peer ID.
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

// TakeLookupResult takes the record of peer from an answer into the store and returns it, if it is
// there and valid. Others in it do not get into the store: nobody has asked for them, and they could
// push out all honest ones.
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
		_, res := putAddressRecordOf(book, rec, nowMs, &peer)
		if res == "ok" || res == "known" || res == "old" {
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

// LookupAnswer is the answer to $lookup(peer): the own record; otherwise (only with mayOthers)
// that of a directly connected peer, asked anew at most once a second, because its addresses change
// (e.g. once it has a reservation at this relay); without a connection or an answer the stored one.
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
	known, _, ok := GetAddressRecord(l.Book, peer, nowMs())
	l.mu.Lock()
	conns := slices.Clone(l.conns[peer])
	l.mu.Unlock()
	// send lock of the responder: do not wait
	conns = slices.DeleteFunc(conns, func(c *LookupConn) bool { return !c.Ready() })
	now, fresh := nowMs(), true
	l.mu.Lock()
	for _, c := range conns {
		fresh = fresh && now-c.asked < uint64(LookupFresh.Milliseconds())
	}
	l.mu.Unlock()
	if ok && fresh {
		return []any{known}, nil
	}
	if ok {
		var cancel context.CancelFunc
		ctx, cancel = context.WithTimeout(ctx, LookupAsk)
		defer cancel()
	}
	for _, c := range conns {
		found := false
		if res, err := c.Ask(ctx, peer); err == nil {
			_, found = TakeLookupResult(l.Book, peer, res, nowMs())
		}
		l.mu.Lock()
		c.asked = nowMs()
		l.mu.Unlock()
		if found || ctx.Err() != nil {
			break
		}
	}
	if rec, _, ok := GetAddressRecord(l.Book, peer, nowMs()); ok {
		return []any{rec}, nil
	}
	return []any{}, nil
}

// LookupPeer asks the peer for the record of a peer ID ($lookup, 7.1); unchecked.
func LookupPeer(ctx context.Context, c *RPCConn, peer PeerID) ([][]byte, error) {
	r, err := Invoke(ctx, c, MethodLookup, []any{[]byte(peer)})
	if err != nil {
		return nil, err
	}
	list, ok := r.([]any)
	if !ok {
		return nil, NewCallError(CodeBadRequest, "$lookup: list of records expected")
	}
	out := make([][]byte, 0, len(list))
	for _, x := range list {
		b, ok := x.([]byte)
		if !ok {
			return nil, NewCallError(CodeBadRequest, "$lookup: list of records expected")
		}
		out = append(out, b)
	}
	return out, nil
}

// lookupHandler answers $lookup (7.1): every admitted peer gets the own record;
// foreign ones only with the right "$lookup", otherwise 403 or 429 busy (like application methods, 8.5).
func lookupHandler(ctx context.Context, c *RPCConn, args []any) (any, error) {
	l := c.cfg.Lookup
	peer, ok := LookupArgs(args)
	if !ok {
		return nil, NewCallError(CodeBadRequest, "args[0]: peer ID expected")
	}
	if peer != l.Identity.PeerID {
		if r := rightTo(c, ServiceMethod{Name: "$lookup", Kind: KindCall}, args); r != rightAllow {
			auditRefused(c, r, "$lookup")
			if r == rightBusy {
				return nil, NewCallError(CodeTooMany, busyText)
			}
			return nil, NewCallError(CodeForbidden, "")
		}
	}
	return LookupAnswer(ctx, l, peer, true)
}
