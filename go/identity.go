// Package alligator implements Alligator v2 (SPEC.md).
package alligator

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

// Profile is the profile of a network (SPEC 1.1).
type Profile int

const (
	ProfilePQ      Profile = iota // default
	ProfileClassic                // option for very narrow links
)

var (
	prefixClassic = []byte{0xED, 0x01}             // Multicodec ed25519-pub
	prefixPQ      = []byte{0x81, 0x80, 0xC0, 0x01} // varint(0x300001)
)

const (
	// PeerIDLenClassic is the length of a peer ID in profile classic: prefix and Ed25519 key.
	PeerIDLenClassic = 34
	// PeerIDLenPQ is the length of a peer ID in profile pq: prefix, Ed25519 key and BLAKE2s-256 of
	// the ML-KEM key (SPEC 1).
	PeerIDLenPQ = 68
	mlkemLabel  = "alligator/2 mlkem"
)

var (
	// ErrPeerIDLength: a binary peer ID whose length does not fit its prefix (34 or 68 bytes).
	ErrPeerIDLength = errors.New("alligator: peer ID has wrong length")
	// ErrPeerIDPrefix: a binary peer ID with a prefix of neither profile.
	ErrPeerIDPrefix = errors.New("alligator: peer ID has unknown prefix")
	// ErrPeerIDText: the text form is not "b" + canonical base32 of a peer ID.
	ErrPeerIDText = errors.New("alligator: text form of the peer ID invalid")
	// ErrKeyInvalidPoint: the Ed25519 public key does not decode to a curve point.
	ErrKeyInvalidPoint = errors.New("alligator: Ed25519 key is not a curve point")
	// ErrKeyNonCanonical: the Ed25519 public key is not canonically encoded (y ≥ p).
	ErrKeyNonCanonical = errors.New("alligator: Ed25519 key not canonically encoded")
	// ErrKeySmallOrder: the Ed25519 public key is a point of small order (SPEC 1).
	ErrKeySmallOrder = errors.New("alligator: Ed25519 key has small order")
	// ErrKeyTorsion: the Ed25519 public key has a torsion component, [L]A ≠ O (SPEC 1).
	ErrKeyTorsion = errors.New("alligator: Ed25519 key has a torsion component")
	// ErrStaticKeyHash: a static ML-KEM key that does not match the hash in the peer ID.
	ErrStaticKeyHash = errors.New("alligator: static ML-KEM key does not match the peer ID")
	// ErrStaticKeyProfile: a static ML-KEM key for a peer ID of profile classic, which has none.
	ErrStaticKeyProfile = errors.New("alligator: peer ID in profile classic has no ML-KEM key")
	// ErrSeedLength: a seed that is not 32 bytes long.
	ErrSeedLength = errors.New("alligator: seed must be 32 bytes long")
)

var b32 = base32.StdEncoding.WithPadding(base32.NoPadding)

// Identity is the identity of a node: plain data, all logic is in the
// functions of this package (SPEC 1).
type Identity struct {
	Profile Profile
	Seed    [32]byte
	Ed25519 ed25519.PrivateKey
	MLKEM   *mlkem.DecapsulationKey768 // only profile pq
	PeerID  PeerID
}

// NewIdentity derives all keys from the seed.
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

// X25519Private is the static Noise key: clamp(SHA-512(seed)[0..32]).
func X25519Private(seed []byte) []byte {
	h := sha512.Sum512(seed)
	k := h[:32]
	k[0] &= 248
	k[31] &= 127
	k[31] |= 64
	return append([]byte{}, k...)
}

// MLKEMSeed returns d ‖ z = HKDF(seed, "alligator/2 mlkem", 64 bytes).
func MLKEMSeed(seed []byte) []byte {
	out := NoiseHKDF(seed, []byte(mlkemLabel), 2)
	return append(out[0], out[1]...)
}

// NoiseHKDF is HKDF from the Noise specification (section 4.3) with HMAC-BLAKE2s.
// ck is the chaining key, ikm the input key material; n outputs of 32 bytes each.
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
		input := append(append(make([]byte, 0, len(prev)+1), prev...), byte(i))
		prev = mac(temp, input)
		out = append(out, prev)
		clear(input)
	}
	clear(temp)
	return out
}

// PeerID is the binary peer ID (SPEC 1). Comparable as string and usable as map key.
type PeerID string

// ParsePeerID checks a binary peer ID: prefix, length and Ed25519 key (B4).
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

// ParsePeerIDText reads the text form: multibase "b" + base32 lowercase, without padding.
// Upper/lower case does not matter; only the canonical encoding is accepted.
func ParsePeerIDText(s string) (PeerID, error) {
	l := lowerText(s)
	if len(l) < 2 || l[0] != 'b' {
		return "", ErrPeerIDText
	}
	b, err := b32.DecodeString(strings.ToUpper(l[1:]))
	if err != nil {
		return "", ErrPeerIDText
	}
	if "b"+strings.ToLower(b32.EncodeToString(b)) != l {
		return "", ErrPeerIDText // padding bits not zero
	}
	return ParsePeerID(b)
}

// CheckEd25519Key rejects non-points, non-canonical encodings, points
// of small order and points with a torsion component (SPEC 1, B4).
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

// lMinus1 is L − 1 (L the order of the base group), little endian.
var lMinus1, _ = edwards25519.NewScalar().SetCanonicalBytes([]byte{
	0xec, 0xd3, 0xf5, 0x5c, 0x1a, 0x63, 0x12, 0x58, 0xd6, 0x9c, 0xf7, 0xa2, 0xde, 0xf9, 0xde, 0x14,
	0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0x10,
})

// TorsionFree reports whether [L]P = O, i.e. P lies in the base group (SPEC 1).
func TorsionFree(p *edwards25519.Point) bool {
	q := new(edwards25519.Point).ScalarMult(lMinus1, p)
	return q.Add(q, p).Equal(edwards25519.NewIdentityPoint()) == 1
}

// VerifyEd25519 checks an Ed25519 signature outside of Noise and Biscuit (SPEC 1): the key passes
// CheckEd25519Key, no cofactor, s < L, and R compares byte by byte.
func VerifyEd25519(sig, msg, pk []byte) bool {
	return CheckEd25519Key(pk) == nil && ed25519.Verify(pk, msg, sig)
}

// PeerIDText returns the text form (56 or 110 characters).
func PeerIDText(p PeerID) string { return "b" + strings.ToLower(b32.EncodeToString([]byte(p))) }

// PeerIDProfile returns the profile of a valid peer ID.
func PeerIDProfile(p PeerID) Profile {
	if len(p) == PeerIDLenClassic {
		return ProfileClassic
	}
	return ProfilePQ
}

// PeerIDEd25519 returns the Ed25519 public key from the peer ID.
func PeerIDEd25519(p PeerID) ed25519.PublicKey {
	if PeerIDProfile(p) == ProfileClassic {
		return ed25519.PublicKey(p[2:])
	}
	return ed25519.PublicKey(p[4:36])
}

// PeerIDX25519 is the static Noise key of the peer: Edwards → Montgomery.
func PeerIDX25519(p PeerID) []byte {
	pt, err := new(edwards25519.Point).SetBytes(PeerIDEd25519(p))
	if err != nil {
		return nil // not possible after ParsePeerID
	}
	return pt.BytesMontgomery()
}

// VerifyStaticKey checks a static ML-KEM key against the hash in the peer ID.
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
