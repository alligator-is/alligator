package alligator

// An entry of the audit log (SPEC 9.3, 13.3): CBOR
// [time-ms, kind, peer (16 bytes) / null, ip / null, detail]. Peer IDs appear only as pseudonyms,
// IP addresses canonical and later truncated. audit.go keeps the log. Same in
// js/src/audit-entry.ts and rust/src/audit_entry.rs (vectors/audit.json).

import (
	"fmt"
	"net/netip"
	"strconv"
	"strings"

	"golang.org/x/crypto/blake2s"
)

// AuditEntry is an entry. Peer is the pseudonym (16 bytes) or nil, empty IP = null.
type AuditEntry struct {
	Time   int64 // milliseconds since 1970
	Kind   string
	Peer   []byte
	IP     string
	Detail string
}

// AuditPseudonym: BLAKE2s-128 with the log-key as key (13.3).
func AuditPseudonym(key, peerID []byte) []byte {
	h, err := blake2s.New128(key)
	if err != nil {
		panic(err) // only with an empty or too long key
	}
	h.Write(peerID)
	return h.Sum(nil)
}

// FormatIPv6 writes 8 groups according to RFC 5952.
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

// CanonicalIP: IPv4 with dots, IPv6 according to RFC 5952, IPv4 in IPv6 as IPv4, without zone.
// false for an invalid address.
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

// TruncateIP truncates according to 13.3: IPv4 to /24, IPv6 to /48. Already truncated ones stay the same.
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

// AuditEntryValue: CBOR value of an entry.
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

var auditKinds = map[string]bool{"forbidden": true, "busy": true, "token": true, "conn": true, "rejected": true, "invite": true, "dropped": true, "open": true, "call": true}

// AuditEntryFromValue reads an entry; false for a wrong form.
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
