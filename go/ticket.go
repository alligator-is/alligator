package alligator

import (
	"errors"
	"strings"
)

// Ticket (SPEC 2): "alg1" ‖ base32(CBOR [peer-id, [* multiaddr], ? static-ek]) for sharing
// via text, config or QR code. Same behaviour as js/src/ticket.ts and
// rust/src/ticket.rs (vectors/ticket.json).

// TicketPrefix precedes every ticket (case-insensitive when reading).
const TicketPrefix = "alg1"

// ErrTicket reports an invalid ticket.
var ErrTicket = errors.New("alligator: invalid ticket")

// Ticket is the content of a ticket.
type Ticket struct {
	PeerID   PeerID
	Addrs    [][]byte
	StaticEK []byte // profile pq only, optional
}

// TicketText creates the text form; the rules are the same as when reading.
func TicketText(t Ticket) (string, error) {
	addrs := make([]any, len(t.Addrs))
	for i, a := range t.Addrs {
		addrs[i] = a
	}
	v := []any{[]byte(t.PeerID), addrs}
	if t.StaticEK != nil {
		v = append(v, t.StaticEK)
	}
	raw, err := EncodeValue(v)
	if err != nil {
		return "", ErrTicket
	}
	s := TicketPrefix + strings.ToLower(b32.EncodeToString(raw))
	if _, err := ParseTicket(s); err != nil {
		return "", err
	}
	return s, nil
}

// ParseTicket reads a ticket strictly: prefix, base32 without padding and with zero padding
// bits, deterministic CBOR, valid peer ID, at most 16 valid multiaddrs, static-ek only
// in profile pq and matching the peer ID, without static-ek at most 1024 bytes.
func ParseTicket(s string) (Ticket, error) {
	l := strings.ToLower(strings.TrimSpace(s))
	if !strings.HasPrefix(l, TicketPrefix) {
		return Ticket{}, ErrTicket
	}
	raw, err := b32.DecodeString(strings.ToUpper(l[len(TicketPrefix):]))
	if err != nil || TicketPrefix+strings.ToLower(b32.EncodeToString(raw)) != l {
		return Ticket{}, ErrTicket
	}
	v, err := DecodeValue(raw)
	a, ok := v.([]any)
	if err != nil || !ok || (len(a) != 2 && len(a) != 3) {
		return Ticket{}, ErrTicket
	}
	pid, ok1 := a[0].([]byte)
	list, ok2 := a[1].([]any)
	if !ok1 || !ok2 || len(list) > MaxRecordAddrs {
		return Ticket{}, ErrTicket
	}
	peer, err := ParsePeerID(pid)
	if err != nil {
		return Ticket{}, ErrTicket
	}
	t := Ticket{PeerID: peer, Addrs: make([][]byte, len(list))}
	for i, x := range list {
		b, ok := x.([]byte)
		if !ok {
			return Ticket{}, ErrTicket
		}
		if _, err := MultiaddrComponents(b); err != nil {
			return Ticket{}, ErrTicket
		}
		t.Addrs[i] = b
	}
	size := len(raw)
	if len(a) == 3 {
		ek, ok := a[2].([]byte)
		if !ok || VerifyStaticKey(peer, ek) != nil {
			return Ticket{}, ErrTicket
		}
		t.StaticEK = ek
		size -= staticEKOverhead
	}
	if size > MaxRecordLen {
		return Ticket{}, ErrTicket
	}
	return t, nil
}
