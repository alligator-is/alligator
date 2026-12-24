package alligator

// Root IDs (SPEC 8.11): profile classic like a peer ID, profile pq 68 bytes with prefix
// 0x82 0x80 0xC0 0x01, Ed25519 key and BLAKE2s-256 of the ML-DSA-65 key.

import (
	"bytes"
	"crypto/ed25519"
	"errors"
	"strings"
)

var prefixRootPQ = []byte{0x82, 0x80, 0xc0, 0x01}

// ErrRootID: a root ID with unknown prefix, wrong length or invalid key, or invalid text form.
var ErrRootID = errors.New("alligator: invalid root ID")

// ParseRootID checks a binary root ID and returns a copy.
func ParseRootID(b []byte) ([]byte, error) {
	switch {
	case bytes.HasPrefix(b, prefixRootPQ):
		if len(b) != PeerIDLenPQ {
			return nil, ErrRootID
		}
		if err := CheckEd25519Key(b[4:36]); err != nil {
			return nil, ErrRootID
		}
	case bytes.HasPrefix(b, prefixClassic):
		if _, err := ParsePeerID(b); err != nil {
			return nil, ErrRootID
		}
	default:
		return nil, ErrRootID
	}
	return bytes.Clone(b), nil
}

// ParseRootIDText reads the text form as for the peer ID ("b" + base32).
func ParseRootIDText(s string) ([]byte, error) {
	l := strings.ToLower(s)
	if len(l) < 2 || l[0] != 'b' {
		return nil, ErrRootID
	}
	b, err := b32.DecodeString(strings.ToUpper(l[1:]))
	if err != nil || "b"+strings.ToLower(b32.EncodeToString(b)) != l {
		return nil, ErrRootID
	}
	return ParseRootID(b)
}

// rootIDEd25519 is the Ed25519 key in a root ID.
func rootIDEd25519(id []byte) ed25519.PublicKey {
	if RootIDProfile(id) == "pq" {
		return ed25519.PublicKey(id[4:36])
	}
	return ed25519.PublicKey(id[len(id)-32:])
}

// RootIDText is the text form of a root ID.
func RootIDText(id []byte) string {
	return "b" + strings.ToLower(b32.EncodeToString(id))
}

// TokenText is the text form of a token (11.2): "alt1" + base32(CBOR [token, ? seal, ? root-pq-key]).
func TokenText(b TokenBundle) string {
	raw, _ := EncodeValue(BundleValue(b))
	return "alt1" + strings.ToLower(b32.EncodeToString(raw))
}

// ParseTokenText reads the text form (11.2); case-insensitive.
func ParseTokenText(s string) (TokenBundle, error) {
	l := strings.ToLower(strings.TrimSpace(s))
	if !strings.HasPrefix(l, "alt1") {
		return TokenBundle{}, ErrTokenText
	}
	raw, err := b32.DecodeString(strings.ToUpper(l[4:]))
	if err != nil || "alt1"+strings.ToLower(b32.EncodeToString(raw)) != l {
		return TokenBundle{}, ErrTokenText // also padding bits not zero (11.2)
	}
	v, err := DecodeValue(raw)
	if err != nil {
		return TokenBundle{}, ErrTokenText
	}
	b, ok := BundleFromValue(v)
	if !ok {
		return TokenBundle{}, ErrTokenText
	}
	return b, nil
}

// ErrTokenText: invalid text form of the token.
var ErrTokenText = errors.New("alligator: invalid text form of the token")

// RootIDProfile is "pq" for hybrid roots, otherwise "classic".
func RootIDProfile(id []byte) string {
	if bytes.HasPrefix(id, prefixRootPQ) {
		return "pq"
	}
	return "classic"
}
