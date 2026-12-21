// Package wire implementiert Alligator Wire v2 (SPEC.md).
package wire

import (
	"bytes"
	"crypto/ed25519"
	"crypto/hmac"
	"crypto/mlkem"
	"crypto/sha512"
	"encoding/base32"
	"errors"
	"hash"
	"strings"

	"filippo.io/edwards25519"
	"golang.org/x/crypto/blake2s"
)

// Profile ist das Profil eines Netzes (SPEC 1.1).
type Profile int

const (
	ProfilePQ      Profile = iota // Standard
	ProfileClassic                // Option für sehr knappe Leitungen
)

var (
	prefixClassic = []byte{0xED, 0x01}             // Multicodec ed25519-pub
	prefixPQ      = []byte{0x81, 0x80, 0xC0, 0x01} // varint(0x300001)
)

const (
	PeerIDLenClassic = 34
	PeerIDLenPQ      = 68
	mlkemLabel       = "alligator-wire/2 mlkem"
)

var (
	ErrPeerIDLength     = errors.New("wire: Peer-ID hat falsche Länge")
	ErrPeerIDPrefix     = errors.New("wire: Peer-ID hat unbekanntes Präfix")
	ErrPeerIDText       = errors.New("wire: Textform der Peer-ID ungültig")
	ErrKeyInvalidPoint  = errors.New("wire: Ed25519-Schlüssel ist kein Kurvenpunkt")
	ErrKeyNonCanonical  = errors.New("wire: Ed25519-Schlüssel nicht kanonisch codiert")
	ErrKeySmallOrder    = errors.New("wire: Ed25519-Schlüssel hat kleine Ordnung")
	ErrKeyTorsion       = errors.New("wire: Ed25519-Schlüssel hat einen Torsionsanteil")
	ErrStaticKeyHash    = errors.New("wire: statischer ML-KEM-Schlüssel passt nicht zur Peer-ID")
	ErrStaticKeyProfile = errors.New("wire: Peer-ID im Profil classic hat keinen ML-KEM-Schlüssel")
	ErrSeedLength       = errors.New("wire: Seed muss 32 Byte lang sein")
)

var b32 = base32.StdEncoding.WithPadding(base32.NoPadding)

// Identity ist die Identität eines Knotens: einfache Daten, alle Logik steckt in den
// Funktionen dieses Pakets (SPEC 1).
type Identity struct {
	Profile Profile
	Seed    [32]byte
	Ed25519 ed25519.PrivateKey
	MLKEM   *mlkem.DecapsulationKey768 // nur Profil pq
	PeerID  PeerID
}

// NewIdentity leitet alle Schlüssel aus dem Seed ab.
func NewIdentity(seed []byte, profile Profile) (Identity, error) {
	if len(seed) != 32 {
		return Identity{}, ErrSeedLength
	}
	id := Identity{Profile: profile, Ed25519: ed25519.NewKeyFromSeed(seed)}
	copy(id.Seed[:], seed)
	pk := id.Ed25519.Public().(ed25519.PublicKey)
	if profile == ProfileClassic {
		id.PeerID = PeerID(append(append([]byte{}, prefixClassic...), pk...))
		return id, nil
	}
	kem, err := mlkem.NewDecapsulationKey768(MLKEMSeed(seed))
	if err != nil {
		return Identity{}, err
	}
	id.MLKEM = kem
	h := blake2s.Sum256(kem.EncapsulationKey().Bytes())
	id.PeerID = PeerID(append(append(append([]byte{}, prefixPQ...), pk...), h[:]...))
	return id, nil
}

// X25519Private ist der statische Noise-Schlüssel: clamp(SHA-512(seed)[0..32]).
func X25519Private(seed []byte) []byte {
	h := sha512.Sum512(seed)
	k := h[:32]
	k[0] &= 248
	k[31] &= 127
	k[31] |= 64
	return append([]byte{}, k...)
}

// MLKEMSeed liefert d ‖ z = HKDF(seed, "alligator-wire/2 mlkem", 64 Byte).
func MLKEMSeed(seed []byte) []byte {
	out := NoiseHKDF(seed, []byte(mlkemLabel), 2)
	return append(out[0], out[1]...)
}

// NoiseHKDF ist HKDF aus der Noise-Spezifikation (Abschnitt 4.3) mit HMAC-BLAKE2s.
// ck ist der Chaining-Key, ikm das Eingabematerial; n Ausgaben zu je 32 Byte.
func NoiseHKDF(ck, ikm []byte, n int) [][]byte {
	newHash := func() hash.Hash { h, _ := blake2s.New256(nil); return h }
	mac := func(key, data []byte) []byte {
		m := hmac.New(newHash, key)
		m.Write(data)
		return m.Sum(nil)
	}
	temp := mac(ck, ikm)
	out := make([][]byte, 0, n)
	var prev []byte
	for i := 1; i <= n; i++ {
		prev = mac(temp, append(append([]byte{}, prev...), byte(i)))
		out = append(out, prev)
	}
	return out
}

// PeerID ist die binäre Peer-ID (SPEC 1). Als string vergleichbar und als Map-Schlüssel nutzbar.
type PeerID string

// ParsePeerID prüft eine binäre Peer-ID: Präfix, Länge und Ed25519-Schlüssel (B4).
func ParsePeerID(b []byte) (PeerID, error) {
	var pk []byte
	switch {
	case bytes.HasPrefix(b, prefixClassic):
		if len(b) != PeerIDLenClassic {
			return "", ErrPeerIDLength
		}
		pk = b[2:]
	case bytes.HasPrefix(b, prefixPQ):
		if len(b) != PeerIDLenPQ {
			return "", ErrPeerIDLength
		}
		pk = b[4:36]
	default:
		return "", ErrPeerIDPrefix
	}
	if err := CheckEd25519Key(pk); err != nil {
		return "", err
	}
	return PeerID(b), nil
}

// ParsePeerIDText liest die Textform: Multibase "b" + base32 klein, ohne Padding.
// Groß-/Kleinschreibung spielt keine Rolle; nur die kanonische Codierung wird angenommen.
func ParsePeerIDText(s string) (PeerID, error) {
	l := strings.ToLower(s)
	if len(l) < 2 || l[0] != 'b' {
		return "", ErrPeerIDText
	}
	b, err := b32.DecodeString(strings.ToUpper(l[1:]))
	if err != nil {
		return "", ErrPeerIDText
	}
	if "b"+strings.ToLower(b32.EncodeToString(b)) != l {
		return "", ErrPeerIDText // Füllbits ungleich null
	}
	return ParsePeerID(b)
}

// CheckEd25519Key lehnt Nicht-Punkte, nicht kanonische Codierungen, Punkte
// kleiner Ordnung und Punkte mit Torsionsanteil ab (SPEC 1, B4).
func CheckEd25519Key(pk []byte) error {
	if len(pk) != 32 {
		return ErrPeerIDLength
	}
	p, err := new(edwards25519.Point).SetBytes(pk)
	if err != nil {
		return ErrKeyInvalidPoint
	}
	if !bytes.Equal(p.Bytes(), pk) {
		return ErrKeyNonCanonical
	}
	if new(edwards25519.Point).MultByCofactor(p).Equal(edwards25519.NewIdentityPoint()) == 1 {
		return ErrKeySmallOrder
	}
	if !TorsionFree(p) {
		return ErrKeyTorsion
	}
	return nil
}

// lMinus1 ist L − 1 (L die Ordnung der Basisgruppe), little endian.
var lMinus1, _ = edwards25519.NewScalar().SetCanonicalBytes([]byte{
	0xec, 0xd3, 0xf5, 0x5c, 0x1a, 0x63, 0x12, 0x58, 0xd6, 0x9c, 0xf7, 0xa2, 0xde, 0xf9, 0xde, 0x14,
	0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0x10,
})

// TorsionFree meldet, ob [L]P = O ist, P also in der Basisgruppe liegt (SPEC 1).
func TorsionFree(p *edwards25519.Point) bool {
	q := new(edwards25519.Point).ScalarMult(lMinus1, p)
	return q.Add(q, p).Equal(edwards25519.NewIdentityPoint()) == 1
}

// PeerIDText liefert die Textform (56 bzw. 110 Zeichen).
func PeerIDText(p PeerID) string { return "b" + strings.ToLower(b32.EncodeToString([]byte(p))) }

// PeerIDProfile liefert das Profil einer gültigen Peer-ID.
func PeerIDProfile(p PeerID) Profile {
	if len(p) == PeerIDLenClassic {
		return ProfileClassic
	}
	return ProfilePQ
}

// PeerIDEd25519 liefert den Ed25519-Public-Key aus der Peer-ID.
func PeerIDEd25519(p PeerID) ed25519.PublicKey {
	if PeerIDProfile(p) == ProfileClassic {
		return ed25519.PublicKey(p[2:])
	}
	return ed25519.PublicKey(p[4:36])
}

// PeerIDX25519 ist der statische Noise-Schlüssel des Peers: Edwards → Montgomery.
func PeerIDX25519(p PeerID) []byte {
	pt, err := new(edwards25519.Point).SetBytes(PeerIDEd25519(p))
	if err != nil {
		return nil // nicht möglich nach ParsePeerID
	}
	return pt.BytesMontgomery()
}

// VerifyStaticKey prüft einen statischen ML-KEM-Schlüssel gegen den Hash in der Peer-ID.
func VerifyStaticKey(p PeerID, ek []byte) error {
	if PeerIDProfile(p) != ProfilePQ {
		return ErrStaticKeyProfile
	}
	h := blake2s.Sum256(ek)
	if !hmac.Equal(h[:], []byte(p[36:])) {
		return ErrStaticKeyHash
	}
	return nil
}
