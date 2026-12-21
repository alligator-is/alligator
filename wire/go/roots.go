package wire

// Root-IDs (SPEC 8.11): Profil classic wie eine Peer-ID, Profil pq 68 Byte mit Präfix
// 0x82 0x80 0xC0 0x01, Ed25519-Schlüssel und BLAKE2s-256 des ML-DSA-65-Schlüssels.

import (
	"bytes"
	"errors"
	"strings"
)

var prefixRootPQ = []byte{0x82, 0x80, 0xc0, 0x01}

var ErrRootID = errors.New("wire: Root-ID ungültig")

// ParseRootID prüft eine binäre Root-ID und gibt eine Kopie zurück.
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

// ParseRootIDText liest die Textform wie bei der Peer-ID ("b" + base32).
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

// RootIDText ist die Textform einer Root-ID.
func RootIDText(id []byte) string {
	return "b" + strings.ToLower(b32.EncodeToString(id))
}

// TokenText ist die Textform eines Tokens (11.2): "alt1" + base32(CBOR [token, ? siegel, ? root-pq-key]).
func TokenText(b TokenBundle) string {
	raw, _ := EncodeValue(BundleValue(b))
	return "alt1" + strings.ToLower(b32.EncodeToString(raw))
}

// ParseTokenText liest die Textform (11.2); Groß- und Kleinschreibung egal.
func ParseTokenText(s string) (TokenBundle, error) {
	l := strings.ToLower(strings.TrimSpace(s))
	if !strings.HasPrefix(l, "alt1") {
		return TokenBundle{}, ErrTokenText
	}
	raw, err := b32.DecodeString(strings.ToUpper(l[4:]))
	if err != nil || "alt1"+strings.ToLower(b32.EncodeToString(raw)) != l {
		return TokenBundle{}, ErrTokenText // auch Füllbits ungleich null (11.2)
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

// ErrTokenText: Textform des Tokens ungültig.
var ErrTokenText = errors.New("wire: Textform des Tokens ungültig")

// RootIDProfile ist "pq" für hybride Roots, sonst "classic".
func RootIDProfile(id []byte) string {
	if bytes.HasPrefix(id, prefixRootPQ) {
		return "pq"
	}
	return "classic"
}
