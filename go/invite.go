package alligator

import (
	"bytes"
	"encoding/binary"
	"encoding/hex"
	"errors"
	"fmt"
	"slices"
	"strings"

	"golang.org/x/crypto/blake2s"
)

// Invite (PLANUNG 68, EL5–EL8, EL14): "ali1" ‖ base32(CBOR [[peer-id, [* multiaddr]], code,
// expires, flags, ? net]) for QR codes and links. A ticket without static-ek plus a one-time
// code, an expiry and flags. Same behaviour as js/src/invite.ts and rust/src/invite.rs
// (vectors/invite.json).

// InvitePrefix precedes every invite (case-insensitive when reading); it tells every reader
// that a secret is inside.
const InvitePrefix = "ali1"

// InviteLinkPrefix is the link form of the command and the app (EL8).
const InviteLinkPrefix = "alligator://invite/"

const (
	// MaxInviteChars is the longest invite tools and libraries may create (EL7).
	MaxInviteChars = 300
	// InviteCodeLen is the length of the one-time code in bytes (EL5).
	InviteCodeLen = 16
	// maxInviteInt bounds expires and flags (exact as a number in JS).
	maxInviteInt = 1<<53 - 1
	maxInviteNet = 256
)

// Flag bits of an invite (EL6); unknown bits are kept but ignored.
const (
	InviteConfirm uint64 = 1 << 0
	// InviteMutual: the redeeming node may send back a token for the inviting node.
	InviteMutual uint64 = 1 << 1
	// InviteDevice: the redeeming node becomes an own device of the inviter; set with InviteMutual.
	InviteDevice uint64 = 1 << 2
)

// ErrInvite reports an invalid invite.
var ErrInvite = errors.New("alligator: invalid invite")

// ErrInviteTooLong reports an invite above MaxInviteChars.
var ErrInviteTooLong = errors.New("alligator: invite longer than 300 characters")

// Invite is the content of an invite.
type Invite struct {
	PeerID  PeerID
	Addrs   [][]byte
	Code    []byte // InviteCodeLen bytes
	Expires uint64 // Unix time in seconds
	Flags   uint64
	Net     string // the appKey; "" = not part of the invite
}

func inviteRaw(inv Invite) ([]byte, error) {
	addrs := make([]any, len(inv.Addrs))
	for i, a := range inv.Addrs {
		addrs[i] = a
	}
	v := []any{[]any{[]byte(inv.PeerID), addrs}, inv.Code, inv.Expires, inv.Flags}
	if inv.Net != "" {
		v = append(v, inv.Net)
	}
	return EncodeValue(v)
}

// InviteText creates the text form; the rules are the same as when reading, and the text
// has at most MaxInviteChars characters (EL7).
func InviteText(inv Invite) (string, error) {
	raw, err := inviteRaw(inv)
	if err != nil {
		return "", ErrInvite
	}
	s := InvitePrefix + strings.ToLower(b32.EncodeToString(raw))
	if _, err := ParseInvite(s); err != nil {
		return "", err
	}
	if len(s) > MaxInviteChars {
		return "", ErrInviteTooLong
	}
	return s, nil
}

// FitInvite takes the candidate addresses in their order as long as the invite stays within
// MaxInviteChars and returns the text and the addresses taken (EL7). An invite that is too
// long even without addresses (for example because of net) is an error, never cut silently.
func FitInvite(inv Invite, candidates [][]byte) (string, [][]byte, error) {
	inv.Addrs = nil
	s, err := InviteText(inv)
	if err != nil {
		return "", nil, err
	}
	for _, a := range candidates {
		if len(inv.Addrs) == MaxRecordAddrs {
			break
		}
		next := inv
		next.Addrs = append(append([][]byte{}, inv.Addrs...), a)
		t, err := InviteText(next)
		if errors.Is(err, ErrInviteTooLong) {
			continue
		}
		if err != nil {
			return "", nil, err
		}
		inv, s = next, t
	}
	return s, inv.Addrs, nil
}

// OmittedAddrs are the candidate addresses that are not in the invite text, in their order
// (PLANUNG RF19); nil if all are in it.
func OmittedAddrs(text string, candidates [][]byte) ([][]byte, error) {
	inv, err := ParseInvite(text)
	if err != nil {
		return nil, err
	}
	var out [][]byte
	for _, c := range candidates {
		if !slices.ContainsFunc(inv.Addrs, func(a []byte) bool { return bytes.Equal(a, c) }) {
			out = append(out, c)
		}
	}
	return out, nil
}

// InviteLink is the link form of an invite for the command and the app (EL8).
func InviteLink(text string) string { return InviteLinkPrefix + text }

// inviteFromLink takes the invite out of a link (EL8): after the '#' if there is one, which
// http and https links MUST have (the secret never goes to a web server), otherwise after
// the last '/'. A bare text stays as it is.
func inviteFromLink(s string) (string, bool) {
	i := strings.Index(s, "://")
	if i < 0 {
		return s, true
	}
	if h := strings.IndexByte(s, '#'); h >= 0 {
		return s[h+1:], true
	}
	scheme := strings.ToLower(s[:i])
	if scheme == "http" || scheme == "https" {
		return "", false
	}
	return s[strings.LastIndexByte(s, '/')+1:], true
}

// ParseInvite reads an invite strictly, also from a link (EL6, EL8): prefix, base32 without
// padding and with zero padding bits, deterministic CBOR, a ticket of exactly peer ID and
// at most 16 valid multiaddrs (no static-ek), a code of 16 bytes, expires and flags up to
// 2^53 − 1, net 1 to 256 bytes, at most 1024 bytes of CBOR. The expiry is not checked here.
func ParseInvite(s string) (Invite, error) {
	t, ok := inviteFromLink(strings.TrimSpace(s))
	l := strings.ToLower(t)
	if !ok || !strings.HasPrefix(l, InvitePrefix) {
		return Invite{}, ErrInvite
	}
	raw, err := b32.DecodeString(strings.ToUpper(l[len(InvitePrefix):]))
	if err != nil || len(raw) == 0 || len(raw) > MaxRecordLen || InvitePrefix+strings.ToLower(b32.EncodeToString(raw)) != l {
		return Invite{}, ErrInvite
	}
	v, err := DecodeValue(raw)
	a, ok := v.([]any)
	if err != nil || !ok || (len(a) != 4 && len(a) != 5) {
		return Invite{}, ErrInvite
	}
	if again, err := EncodeValue(v); err != nil || string(again) != string(raw) {
		return Invite{}, ErrInvite
	}
	tk, ok := a[0].([]any)
	if !ok || len(tk) != 2 {
		return Invite{}, ErrInvite
	}
	pid, ok1 := tk[0].([]byte)
	list, ok2 := tk[1].([]any)
	code, ok3 := a[1].([]byte)
	expires, ok4 := a[2].(uint64)
	flags, ok5 := a[3].(uint64)
	if !ok1 || !ok2 || !ok3 || !ok4 || !ok5 || len(list) > MaxRecordAddrs || len(code) != InviteCodeLen || expires > maxInviteInt || flags > maxInviteInt {
		return Invite{}, ErrInvite
	}
	peer, err := ParsePeerID(pid)
	if err != nil {
		return Invite{}, ErrInvite
	}
	inv := Invite{PeerID: peer, Addrs: make([][]byte, len(list)), Code: code, Expires: expires, Flags: flags}
	for i, x := range list {
		b, ok := x.([]byte)
		if !ok {
			return Invite{}, ErrInvite
		}
		if err := CheckPeerAddr(b); err != nil {
			return Invite{}, ErrInvite
		}
		inv.Addrs[i] = b
	}
	if len(a) == 5 {
		n, ok := a[4].(string)
		if !ok || len(n) == 0 || len(n) > maxInviteNet {
			return Invite{}, ErrInvite
		}
		inv.Net = n
	}
	return inv, nil
}

// InviteCodeHash is the only form of the code the inviting node keeps (EL5):
// BLAKE2s-256(key = code, "alligator/2 invite").
func InviteCodeHash(code []byte) []byte {
	h, err := blake2s.New256(code)
	if err != nil {
		panic(err)
	}
	h.Write([]byte("alligator/2 invite"))
	return h.Sum(nil)
}

// InviteID names an invite in lists and the audit log: the first 8 bytes of the code hash
// as 16 hex characters (EL5).
func InviteID(code []byte) string { return hex.EncodeToString(InviteCodeHash(code)[:8]) }

// InviteSAS is the comparison number both sides show (EL14):
// uint32be(BLAKE2s-256(key = code, "alligator/2 invite sas" ‖ peer-id-A ‖ peer-id-B)[0..4])
// mod 1 000 000, A the inviting and B the redeeming node.
func InviteSAS(code []byte, a, b PeerID) uint32 {
	h, err := blake2s.New256(code)
	if err != nil {
		panic(err)
	}
	h.Write([]byte("alligator/2 invite sas"))
	h.Write([]byte(a))
	h.Write([]byte(b))
	return binary.BigEndian.Uint32(h.Sum(nil)[:4]) % 1_000_000
}

// InviteSASText shows the comparison number as six digits in two groups ("012 345").
func InviteSASText(n uint32) string { return fmt.Sprintf("%03d %03d", n/1000, n%1000) }
