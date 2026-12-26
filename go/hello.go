package alligator

import (
	"crypto/mlkem"
	"crypto/subtle"
	"encoding/hex"
	"errors"
	"fmt"
)

// EmptyManifestHash is the hash of the empty manifest `80` (SPEC 7). Whoever offers nothing
// sends it; there is no null hash for "no manifest". EncodeHello sets it
// when ManifestHash is nil.
var EmptyManifestHash, _ = hex.DecodeString("fc8447d55641beee0c65d385e8d8539a")

// HELLO_I and HELLO_R (SPEC 4, 4.1, Appendix C). In profile pq three ML-KEM fields are added.

const (
	// HashSize is the length of manifest-hash and token-ref.
	HashSize = 16
	// HelloTokenSlots is the number of token-refs to whose size a HELLO is padded from
	// metadata level 1 on.
	HelloTokenSlots = 8
	// MaxMetadataLevel is the highest metadata level (SPEC 5.3).
	MaxMetadataLevel = 2
	// KEMKeySize and KEMCiphertextSize are the lengths of ek and ct with ML-KEM-768.
	KEMKeySize = mlkem.EncapsulationKeySize768
	// KEMCiphertextSize is the length of an ML-KEM-768 ciphertext ct in bytes.
	KEMCiphertextSize = mlkem.CiphertextSize768
	// SupportedMetadataLevel is the highest level this implementation supports.
	// Level 2 is still missing; if it is requested, the handshake fails (SPEC 4).
	SupportedMetadataLevel = 1
)

// ErrHello stands for a HELLO that does not conform to Appendix C. At the responder it makes the
// handshake fail silently, at the initiator it is a connection error.
var ErrHello = errors.New("alligator: invalid HELLO")

// Hello is the content of a HELLO. PeerID only exists in HELLO_I.
type Hello struct {
	Features     uint64
	PeerID       PeerID
	ManifestHash []byte
	TokenRefs    [][]byte
	// Only profile pq (SPEC 4.1); nil stands for null. If KEM is set, it is encoded in
	// format pq.
	KEM       []byte // HELLO_I: kem-ek (ephemeral), HELLO_R: kem-ct (answer to it)
	KEMStatic []byte // HELLO_I: kem-ct-r, HELLO_R: kem-ct-i
	StaticEK  []byte // HELLO_I: static-ek-i, HELLO_R: static-ek-r
}

// MetadataLevel reads the requested metadata level from features (bits 0–1). The value 3
// is not defined and an error.
func MetadataLevel(features uint64) (int, error) {
	l := int(features & 3)
	if l > MaxMetadataLevel {
		return 0, ErrHello
	}
	return l, nil
}

// FeatureProbe is bit 2 of features in HELLO_I: this connection only asks a question (e.g. the
// probe for the public address of a port, 12.4) and closes again; it never competes with
// others (5.2).
const FeatureProbe uint64 = 4

// FeatureGuests is bit 3 of features: this node is a relay with guests (12.3, PLANUNG RF2). It
// answers node.relay.connect (ID 64) and, if it offers it, node.nat.observed (ID 59) also for
// peers that are not admitted, under exactly these IDs.
const FeatureGuests uint64 = 8

// FeatureKeySync is bit 4 of features: this node compares renewals of the network key with
// node.key.sync (2.6), under exactly the ID 94.
const FeatureKeySync uint64 = 16

// FeatureRenewed is bit 5 of features, only with bit 4: it has renewals already.
const FeatureRenewed uint64 = 32

// FeatureQUIC is bit 6 of features: this node dials over QUIC, too, and takes addresses for QUIC in
// node.nat.punch (12.4) and node.nat.dialback (12.2).
const FeatureQUIC uint64 = 64

// WithMetadataLevel sets bits 0–1 of features to level.
func WithMetadataLevel(features uint64, level int) uint64 {
	return features&^3 | uint64(level)
}

// EncodeHello encodes a HELLO_I (initiator = true) or HELLO_R. From metadata level 1 on
// the list of token-refs is mandatory and pad fills up to the size of 8 token-refs.
// With KEM set, it is encoded in the format of profile pq (SPEC 4.1).
func EncodeHello(h Hello, initiator bool) ([]byte, error) {
	level, err := MetadataLevel(h.Features)
	if err != nil {
		return nil, err
	}
	pq := h.KEM != nil
	if h.ManifestHash == nil {
		h.ManifestHash = EmptyManifestHash
	}
	if len(h.ManifestHash) != HashSize {
		return nil, fmt.Errorf("%w: HELLO: ManifestHash must have %d bytes (whoever offers nothing leaves it out: hash of the empty manifest)", ErrValue, HashSize)
	}
	if initiator && (PeerIDProfile(h.PeerID) == ProfilePQ) != pq {
		return nil, ErrValue
	}
	var tail []any // ML-KEM fields after the list of token-refs
	if pq {
		if !kemSizesOK(h, initiator) {
			return nil, ErrValue
		}
		tail = []any{h.KEM, bytesOrNil(h.KEMStatic), bytesOrNil(h.StaticEK)}
	} else if h.KEMStatic != nil || h.StaticEK != nil {
		return nil, ErrValue
	}
	v := []any{h.Features}
	if initiator {
		v = append(v, []byte(h.PeerID))
	}
	v = append(v, h.ManifestHash)
	refs := []any{}
	for _, r := range h.TokenRefs {
		if len(r) != HashSize {
			return nil, ErrValue
		}
		refs = append(refs, r)
	}
	if level == 0 {
		if len(refs) > 0 || pq { // in profile pq the list is always present
			v = append(v, refs)
		}
		return EncodeValue(append(v, tail...))
	}
	if len(refs) > HelloTokenSlots {
		return nil, ErrValue
	}
	// Fixed size: as large as with 8 token-refs and empty pad (SPEC 4).
	full := make([]any, HelloTokenSlots)
	for i := range full {
		full[i] = make([]byte, HashSize)
	}
	target, err := EncodeValue(append(append(append([]any{}, v...), full), append(tail, []byte{})...))
	if err != nil {
		return nil, err
	}
	base, err := EncodeValue(append(append(append([]any{}, v...), refs), tail...))
	if err != nil {
		return nil, err
	}
	need := len(target) - len(base) // bytes for pad including head
	padLen := need - 1
	if padLen >= 24 {
		padLen = need - 2
	}
	b, err := EncodeValue(append(append(v, refs), append(tail, make([]byte, padLen))...))
	if err != nil || len(b) != len(target) {
		return nil, ErrValue
	}
	return b, nil
}

// DecodeHello reads a HELLO_I (initiator = true) or HELLO_R of the profile and checks it
// according to Appendix C. For HELLO_I only the format of the peer ID is checked; whether it
// matches the static key is checked by CheckHelloI. The ML-KEM keys themselves are checked only by
// the handshake (SPEC 4.1).
func DecodeHello(b []byte, initiator bool, profile Profile) (Hello, error) {
	v, err := DecodeValue(b)
	if err != nil {
		return Hello{}, ErrHello
	}
	a, ok := v.([]any)
	fixed := 2
	if initiator {
		fixed = 3
	}
	if profile == ProfilePQ {
		fixed += 4 // list and three ML-KEM fields are mandatory
	}
	if !ok || len(a) < fixed || len(a) > fixed+2 {
		return Hello{}, ErrHello
	}
	var h Hello
	if h.Features, ok = a[0].(uint64); !ok {
		return Hello{}, ErrHello
	}
	level, err := MetadataLevel(h.Features)
	if err != nil {
		return Hello{}, err
	}
	i := 1
	if initiator {
		raw, ok := a[1].([]byte)
		if !ok {
			return Hello{}, ErrHello
		}
		if h.PeerID, err = ParsePeerID(raw); err != nil || PeerIDProfile(h.PeerID) != profile {
			return Hello{}, ErrHello
		}
		i = 2
	}
	if h.ManifestHash, ok = a[i].([]byte); !ok || len(h.ManifestHash) != HashSize {
		return Hello{}, ErrHello
	}
	rest := a[i+1:]
	hasPad := false
	if len(rest) > 0 {
		if refs, ok := rest[0].([]any); ok {
			for _, r := range refs {
				rb, ok := r.([]byte)
				if !ok || len(rb) != HashSize {
					return Hello{}, ErrHello
				}
				h.TokenRefs = append(h.TokenRefs, rb)
			}
			rest = rest[1:]
		} else if profile == ProfilePQ {
			return Hello{}, ErrHello
		}
	}
	if profile == ProfilePQ {
		if len(rest) < 3 {
			return Hello{}, ErrHello
		}
		var okK, okS, okE bool
		h.KEM, okK = rest[0].([]byte)
		h.KEMStatic, okS = bytesOrNull(rest[1])
		h.StaticEK, okE = bytesOrNull(rest[2])
		if !okK || !okS || !okE || !kemSizesOK(h, initiator) {
			return Hello{}, ErrHello
		}
		rest = rest[3:]
	}
	if len(rest) > 0 {
		if _, ok := rest[0].([]byte); !ok || len(rest) > 1 {
			return Hello{}, ErrHello
		}
		hasPad = true
	}
	if level > 0 && (!hasPad || len(a) != fixed+2-boolInt(profile == ProfilePQ)) {
		return Hello{}, ErrHello
	}
	return h, nil
}

// CheckHelloI checks at the responder that the peer ID in HELLO_I matches the static
// Noise key rs of the initiator (SPEC 4).
func CheckHelloI(h Hello, rs []byte) error {
	x := PeerIDX25519(h.PeerID)
	if x == nil || subtle.ConstantTimeCompare(x, rs) != 1 {
		return ErrHello
	}
	return nil
}

// AppliedLevel is the metadata level a side applies: the maximum of own
// and requested level of the other side (SPEC 4).
func AppliedLevel(own, remote uint64) int {
	a, _ := MetadataLevel(own)
	b, _ := MetadataLevel(remote)
	return max(a, b)
}

// kemSizesOK checks the lengths of the ML-KEM fields (SPEC 4.1).
func kemSizesOK(h Hello, initiator bool) bool {
	kem := KEMCiphertextSize
	if initiator {
		kem = KEMKeySize
	}
	return len(h.KEM) == kem &&
		(h.KEMStatic == nil || len(h.KEMStatic) == KEMCiphertextSize) &&
		(h.StaticEK == nil || len(h.StaticEK) == KEMKeySize)
}

// bytesOrNil returns nil (CBOR null) for a missing field.
func bytesOrNil(b []byte) any {
	if b == nil {
		return nil
	}
	return b
}

// bytesOrNull reads bstr or null.
func bytesOrNull(v any) ([]byte, bool) {
	if v == nil {
		return nil, true
	}
	b, ok := v.([]byte)
	return b, ok && len(b) > 0 // an empty bstr is not null
}

func boolInt(b bool) int {
	if b {
		return 1
	}
	return 0
}
