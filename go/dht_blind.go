package alligator

// Ed25519 key blinding for the own DHT (SPEC 2.1, PLANUNG DH7), the Mainline DHT (2.5) and pkarr: a key
// pair that changes every day, whose public half anybody computes from peer ID and network key, and whose private half only
// the owner of the seed. The model is the key blinding of Tor onion services v3 (rend-spec,
// appendix A). Same behaviour as js/src/dht-blind.ts and rust/src/dht_blind.rs
// (vectors/dht-blind.json).

import (
	"crypto/sha512"
	"encoding/binary"
	"errors"

	"filippo.io/edwards25519"
	"golang.org/x/crypto/blake2s"
)

const (
	dhtBlindLabel      = "dht blind"
	mainlineBlindLabel = "mainline blind"
	pkarrBlindLabel    = "pkarr blind"
	blindPrefixLabel   = "alligator/2 blind prefix"
)

// ErrBlindFactor: a blinding factor that is not 32 bytes long.
var ErrBlindFactor = errors.New("alligator: blinding factor must be 32 bytes long")

// BlindedKey is a blinded Ed25519 key pair. Scalar and Prefix are as secret as the seed: whoever
// knows Scalar and the blinding factor computes the private key of the node.
type BlindedKey struct {
	// Scalar is a' = h·a mod L, 32 bytes little endian.
	Scalar [32]byte
	// Prefix takes the place of SHA-512(seed)[32..64] when signing (RFC 8032, 5.1.6).
	Prefix [32]byte
	// PublicKey is [h]A = [a']B.
	PublicKey [32]byte
}

func blake2sKeyed(key []byte, parts ...[]byte) []byte {
	h, err := blake2s.New256(key)
	if err != nil {
		panic(err) // key longer than 32 bytes
	}
	for _, p := range parts {
		h.Write(p)
	}
	return h.Sum(nil)
}

// clampScalar sets the bits of RFC 8032, 5.1.5 in place: a multiple of 8 from 2^254 up to 2^255.
func clampScalar(b []byte) []byte {
	b[0] &= 248
	b[31] &= 127
	b[31] |= 64
	return b
}

// DHTBlindFactor is h = clamp(BLAKE2s-256(key = k_net, "dht blind" ‖ peer-id ‖ uint32be(day)))
// with day = floor(Unix time / 86400) as for mDNS (MDNSDay).
func DHTBlindFactor(kNet []byte, peer PeerID, day uint32) []byte {
	return blindFactor(dhtBlindLabel, kNet, peer, day)
}

// MainlineBlindFactor is the same with "mainline blind": nobody sees that a key in Mainline and one
// in the own DHT belong together.
func MainlineBlindFactor(kNet []byte, peer PeerID, day uint32) []byte {
	return blindFactor(mainlineBlindLabel, kNet, peer, day)
}

// PkarrBlindFactor is the same with "pkarr blind" for the own pkarr relays: a key from Mainline finds
// nothing there.
func PkarrBlindFactor(kNet []byte, peer PeerID, day uint32) []byte {
	return blindFactor(pkarrBlindLabel, kNet, peer, day)
}

func blindFactor(label string, kNet []byte, peer PeerID, day uint32) []byte {
	return clampScalar(blake2sKeyed(kNet, []byte(label), []byte(peer), binary.BigEndian.AppendUint32(nil, day)))
}

// BlindPublicKey is [h]A for an Ed25519 public key A. A key that SPEC 1 rejects is an error: with
// a torsion component the result would depend on whether h is reduced modulo L first.
func BlindPublicKey(pk, h []byte) ([]byte, error) {
	if len(h) != 32 {
		return nil, ErrBlindFactor
	}
	if err := CheckEd25519Key(pk); err != nil {
		return nil, err
	}
	a, err := new(edwards25519.Point).SetBytes(pk)
	if err != nil {
		return nil, ErrKeyInvalidPoint
	}
	s, err := edwards25519.NewScalar().SetBytesWithClamping(h)
	if err != nil {
		return nil, ErrBlindFactor
	}
	return a.ScalarMult(s, a).Bytes(), nil
}

// NewBlindedKey derives the blinded key pair for the blinding factor h from the seed:
// a' = h·a mod L and prefix' = BLAKE2s-256(key = prefix, "alligator/2 blind prefix" ‖ [a']B),
// with a and prefix as in RFC 8032. The prefix depends on the blinded key, so two blinded keys
// of a node never use the same nonce, not even for the same message.
func NewBlindedKey(seed, h []byte) (BlindedKey, error) {
	if len(seed) != 32 {
		return BlindedKey{}, ErrSeedLength
	}
	f, err := edwards25519.NewScalar().SetBytesWithClamping(h)
	if err != nil {
		return BlindedKey{}, ErrBlindFactor
	}
	d := sha512.Sum512(seed)
	a, err := edwards25519.NewScalar().SetBytesWithClamping(d[:32])
	if err != nil {
		return BlindedKey{}, err
	}
	a.Multiply(f, a)
	var k BlindedKey
	copy(k.Scalar[:], a.Bytes())
	copy(k.PublicKey[:], new(edwards25519.Point).ScalarBaseMult(a).Bytes())
	copy(k.Prefix[:], blake2sKeyed(d[32:], []byte(blindPrefixLabel), k.PublicKey[:]))
	return k, nil
}

// SignBlinded signs as in RFC 8032, 5.1.6, with Scalar and Prefix of the blinded key. The
// signature is an ordinary Ed25519 signature under PublicKey (VerifyEd25519).
func SignBlinded(k BlindedKey, msg []byte) ([]byte, error) {
	a, err := edwards25519.NewScalar().SetCanonicalBytes(k.Scalar[:])
	if err != nil {
		return nil, err
	}
	r := sha512Scalar(k.Prefix[:], msg)
	sig := new(edwards25519.Point).ScalarBaseMult(r).Bytes()
	c := sha512Scalar(sig, k.PublicKey[:], msg)
	return append(sig, c.MultiplyAdd(c, a, r).Bytes()...), nil
}

// sha512Scalar is SHA-512 over the parts, read as a little endian number, modulo L.
func sha512Scalar(parts ...[]byte) *edwards25519.Scalar {
	h := sha512.New()
	for _, p := range parts {
		h.Write(p)
	}
	s, err := edwards25519.NewScalar().SetUniformBytes(h.Sum(nil))
	if err != nil {
		panic(err) // always 64 bytes
	}
	return s
}
