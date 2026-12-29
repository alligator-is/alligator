package alligator

// Mandate for a partner (SPEC 8.13, PLANUNG DK2 to DK19): a root lets the tokens of another root
// count within a scope and until a day. Here its form, issuing and checking; same behaviour as
// js/src/mandate.ts and rust/src/mandate.rs (vectors/mandate.json).

import (
	"bytes"
	"crypto/rand"
	"crypto/sha512"
	"errors"
	"strings"
)

const (
	// MaxMandateSize: a mandate is at most this large, with its signatures.
	MaxMandateSize = 16 * 1024
	// MaxMandateDays: most days between From and Until.
	MaxMandateDays = 365
	// MaxPartnerTokenDays: most days in MaxDays of the scope, how long a token of the partner may hold.
	MaxPartnerTokenDays = 30
	// MandateClockS: From may be this many seconds in the future: the clock of the issuer may be ahead.
	MandateClockS = 5 * 60

	mandateVersion   = 1
	mandateNonceSize = 16
	daySeconds       = 86_400
)

var (
	mandateAAD = []byte("alligator/2 mandate")
	// partnerPrefix comes before the root ID of a partner in PartnerRevocationID.
	partnerPrefix = []byte("alligator/2 partner")
)

// ErrMandate: a mandate whose size, form or signature does not match 8.13.
var ErrMandate = errors.New("alligator: invalid mandate")

// Mandate is the content of a mandate; From and Until are Unix times in seconds. The scope always
// has MaxDays, unlike that of a root in "roots" (8.12).
type Mandate struct {
	Issuer  []byte
	Partner []byte
	Scope   RootScope
	From    uint64
	Until   uint64
	Nonce   []byte
	// ID is the SHA-512 of the payload; a revocation names it (8.8). SignMandate ignores it.
	ID []byte
}

func mandatePayload(m Mandate) ([]byte, error) {
	if m.Scope.MaxDays < 0 {
		return nil, ErrMandate
	}
	list := func(names []string) []any {
		out := make([]any, len(names))
		for i, n := range names {
			out[i] = n
		}
		return out
	}
	scope := []any{list(m.Scope.Prefixes), list(m.Scope.Groups), uint64(m.Scope.MaxDays)}
	return EncodeValue([]any{uint64(mandateVersion), m.Issuer, m.Partner, scope, m.From, m.Until, m.Nonce})
}

// mandateNames reads distinct names that are not empty (8.3), at most MaxScopeEntries.
func mandateNames(v any) ([]string, bool) {
	list, ok := v.([]any)
	if !ok || len(list) > MaxScopeEntries {
		return nil, false
	}
	seen := map[string]bool{}
	out := make([]string, len(list))
	for i, x := range list {
		s, ok := x.(string)
		if !ok || s == "" || !namePattern.MatchString(s) || seen[s] {
			return nil, false
		}
		seen[s] = true
		out[i] = s
	}
	return out, true
}

func mandateScope(v any) (RootScope, bool) {
	a, ok := v.([]any)
	if !ok || len(a) != 3 {
		return RootScope{}, false
	}
	prefixes, ok1 := mandateNames(a[0])
	groups, ok2 := mandateNames(a[1])
	days, ok3 := a[2].(uint64)
	if !ok1 || !ok2 || !ok3 || days < 1 || days > MaxPartnerTokenDays || len(prefixes)+len(groups) == 0 {
		return RootScope{}, false
	}
	for _, p := range prefixes {
		// a partner never gets methods of the administration, whatever the issuer signed (PLANUNG DK5, DK14)
		if p == "admin" || strings.HasPrefix(p, "admin.") {
			return RootScope{}, false
		}
	}
	return RootScope{Prefixes: prefixes, Groups: groups, MaxDays: int(days)}, true
}

// ParseMandatePayload reads the payload of a mandate strictly as in 8.13.
func ParseMandatePayload(payload []byte) (Mandate, bool) {
	v, err := DecodeValue(payload)
	a, ok := v.([]any)
	if err != nil || !ok || len(a) != 7 || a[0] != uint64(mandateVersion) {
		return Mandate{}, false
	}
	rootID := func(v any) []byte {
		b, _ := v.([]byte)
		id, err := ParseRootID(b)
		if err != nil {
			return nil
		}
		return id
	}
	issuer, partner := rootID(a[1]), rootID(a[2])
	scope, ok1 := mandateScope(a[3])
	from, ok2 := a[4].(uint64)
	until, ok3 := a[5].(uint64)
	nonce, ok4 := a[6].([]byte)
	if issuer == nil || partner == nil || !ok1 || !ok2 || !ok3 || !ok4 || len(nonce) != mandateNonceSize {
		return Mandate{}, false
	}
	if bytes.Equal(issuer, partner) || RootIDProfile(issuer) != RootIDProfile(partner) {
		return Mandate{}, false
	}
	if until > maxSafeInt || from >= until || until-from > MaxMandateDays*daySeconds {
		return Mandate{}, false
	}
	id := sha512.Sum512(payload)
	return Mandate{Issuer: issuer, Partner: partner, Scope: scope, From: from, Until: until, Nonce: nonce, ID: id[:]}, true
}

// ReadMandate reads a mandate without checking its signatures: a node looks at the issuer, the time
// and the revocations first (8.13).
func ReadMandate(mandate []byte) (Mandate, bool) {
	if len(mandate) > MaxMandateSize {
		return Mandate{}, false
	}
	_, payload, _, ok := coseParts(mandate)
	if !ok {
		return Mandate{}, false
	}
	return ParseMandatePayload(payload)
}

// VerifyMandate checks a mandate with its signatures, in profile pq with the ML-DSA-65 key of the issuer.
func VerifyMandate(mandate, issuerPQKey []byte) (Mandate, error) {
	m, ok := ReadMandate(mandate)
	if !ok {
		return Mandate{}, ErrMandate
	}
	if _, ok := verifyRootCose(mandate, m.Issuer, mandateAAD, issuerPQKey); !ok {
		return Mandate{}, ErrMandate
	}
	return m, nil
}

// SignMandate issues a mandate with a root, signed as a revocation is (8.8). The issuer is always the
// root itself, and without a Nonce it gets a random one. What no node would accept is ErrMandate.
func SignMandate(r *RootKey, m Mandate) ([]byte, error) {
	m.Issuer = r.ID
	if m.Nonce == nil {
		m.Nonce = make([]byte, mandateNonceSize)
		if _, err := rand.Read(m.Nonce); err != nil {
			return nil, err
		}
	}
	payload, err := mandatePayload(m)
	if err != nil {
		return nil, err
	}
	if _, ok := ParseMandatePayload(payload); !ok {
		return nil, ErrMandate
	}
	return signRootCose(r, mandateAAD, payload)
}

// PartnerRevocationID is the ID an issuer revokes to end everything it has given a partner (8.13, PLANUNG
// DK34): SHA-512 of "alligator/2 partner" ‖ root ID of the partner. All mandates of this issuer for the partner
// stop counting, also those it no longer knows of, and those it signs later.
func PartnerRevocationID(partner []byte) []byte {
	id := sha512.Sum512(append(bytes.Clone(partnerPrefix), partner...))
	return id[:]
}

// MandateHolds: whether a mandate holds at this time (Unix seconds), revocations apart.
func MandateHolds(m Mandate, now int64) bool {
	return now >= 0 && m.From <= uint64(now)+MandateClockS && uint64(now) < m.Until
}

// ErrMandateText: invalid text form of a mandate.
var ErrMandateText = errors.New("alligator: invalid text form of the mandate")

// MandateText is the text form of a mandate, as the partner gets it (11.2): "alm1" + base32(CBOR
// [mandate, ? issuer-pq-key]).
func MandateText(b BundleMandate) string {
	v := []any{b.Mandate}
	if len(b.IssuerPQKey) > 0 {
		v = append(v, b.IssuerPQKey)
	}
	raw, _ := EncodeValue(v)
	return "alm1" + strings.ToLower(b32.EncodeToString(raw))
}

// ParseMandateText reads the text form; case-insensitive. Only the structure is checked, not the mandate.
func ParseMandateText(s string) (BundleMandate, error) {
	l := lowerText(trimText(s))
	if !strings.HasPrefix(l, "alm1") {
		return BundleMandate{}, ErrMandateText
	}
	raw, err := b32.DecodeString(strings.ToUpper(l[4:]))
	if err != nil || "alm1"+strings.ToLower(b32.EncodeToString(raw)) != l {
		return BundleMandate{}, ErrMandateText
	}
	v, err := DecodeValue(raw)
	list, ok := v.([]any)
	if err != nil || !ok || len(list) < 1 || len(list) > 2 {
		return BundleMandate{}, ErrMandateText
	}
	var parts [2][]byte
	for i, x := range list {
		if parts[i], ok = x.([]byte); !ok {
			return BundleMandate{}, ErrMandateText
		}
	}
	return BundleMandate{parts[0], parts[1]}, nil
}
