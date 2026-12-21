package wire

import (
	"crypto/mlkem"
	"crypto/subtle"
	"encoding/hex"
	"errors"
	"fmt"
)

// EmptyManifestHash ist der Hash des leeren Manifests `80` (SPEC 7). Wer nichts anbietet,
// sendet ihn; einen Null-Hash für „kein Manifest“ gibt es nicht. EncodeHello setzt ihn,
// wenn ManifestHash nil ist.
var EmptyManifestHash, _ = hex.DecodeString("fc8447d55641beee0c65d385e8d8539a")

// HELLO_I und HELLO_R (SPEC 4, 4.1, Anhang C). Im Profil pq kommen drei ML-KEM-Felder dazu.

const (
	// HashSize ist die Länge von manifest-hash und token-ref.
	HashSize = 16
	// HelloTokenSlots ist die Zahl der token-refs, auf deren Größe ein HELLO ab
	// Metadaten-Stufe 1 aufgefüllt wird.
	HelloTokenSlots = 8
	// MaxMetadataLevel ist die höchste Metadaten-Stufe (SPEC 5.3).
	MaxMetadataLevel = 2
	// KEMKeySize und KEMCiphertextSize sind die Längen von ek und ct bei ML-KEM-768.
	KEMKeySize        = mlkem.EncapsulationKeySize768
	KEMCiphertextSize = mlkem.CiphertextSize768
	// SupportedMetadataLevel ist die höchste Stufe, die diese Implementierung umsetzt.
	// Stufe 2 fehlt noch; wird sie verlangt, scheitert der Handshake (SPEC 4).
	SupportedMetadataLevel = 1
)

// ErrHello steht für ein HELLO, das nicht Anhang C entspricht. Beim Responder lässt es den
// Handshake still scheitern, beim Initiator ist es ein Verbindungsfehler.
var ErrHello = errors.New("wire: ungültiges HELLO")

// Hello ist der Inhalt eines HELLO. PeerID gibt es nur in HELLO_I.
type Hello struct {
	Features     uint64
	PeerID       PeerID
	ManifestHash []byte
	TokenRefs    [][]byte
	// Nur Profil pq (SPEC 4.1); nil steht für null. Ist KEM gesetzt, wird im Format pq
	// codiert.
	KEM       []byte // HELLO_I: kem-ek (ephemer), HELLO_R: kem-ct (Antwort darauf)
	KEMStatic []byte // HELLO_I: kem-ct-r, HELLO_R: kem-ct-i
	StaticEK  []byte // HELLO_I: static-ek-i, HELLO_R: static-ek-r
}

// MetadataLevel liest die gewünschte Metadaten-Stufe aus features (Bits 0–1). Der Wert 3
// ist nicht definiert und ein Fehler.
func MetadataLevel(features uint64) (int, error) {
	l := int(features & 3)
	if l > MaxMetadataLevel {
		return 0, ErrHello
	}
	return l, nil
}

// WithMetadataLevel setzt die Bits 0–1 von features auf level.
func WithMetadataLevel(features uint64, level int) uint64 {
	return features&^3 | uint64(level)
}

// EncodeHello codiert ein HELLO_I (initiator = true) oder HELLO_R. Ab Metadaten-Stufe 1
// ist die Liste der token-refs Pflicht und pad füllt auf die Größe von 8 token-refs auf.
// Mit gesetztem KEM wird im Format des Profils pq codiert (SPEC 4.1).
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
		return nil, fmt.Errorf("%w: HELLO: ManifestHash muss %d Byte haben (wer nichts anbietet, lässt es weg: Hash des leeren Manifests)", ErrValue, HashSize)
	}
	if initiator && (PeerIDProfile(h.PeerID) == ProfilePQ) != pq {
		return nil, ErrValue
	}
	var tail []any // ML-KEM-Felder nach der Liste der token-refs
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
		if len(refs) > 0 || pq { // im Profil pq ist die Liste immer da
			v = append(v, refs)
		}
		return EncodeValue(append(v, tail...))
	}
	if len(refs) > HelloTokenSlots {
		return nil, ErrValue
	}
	// Feste Größe: so groß wie mit 8 token-refs und leerem pad (SPEC 4).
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
	need := len(target) - len(base) // Bytes für pad samt Kopf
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

// DecodeHello liest ein HELLO_I (initiator = true) oder HELLO_R des Profils und prüft es
// nach Anhang C. Bei HELLO_I wird nur das Format der Peer-ID geprüft; ob sie zum
// statischen Schlüssel passt, prüft CheckHelloI. Die ML-KEM-Schlüssel selbst prüft erst
// der Handshake (SPEC 4.1).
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
		fixed += 4 // Liste und drei ML-KEM-Felder sind Pflicht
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

// CheckHelloI prüft beim Responder, dass die Peer-ID in HELLO_I zum statischen
// Noise-Schlüssel rs des Initiators passt (SPEC 4).
func CheckHelloI(h Hello, rs []byte) error {
	x := PeerIDX25519(h.PeerID)
	if x == nil || subtle.ConstantTimeCompare(x, rs) != 1 {
		return ErrHello
	}
	return nil
}

// AppliedLevel ist die Metadaten-Stufe, die eine Seite anwendet: das Maximum aus eigener
// und gewünschter Stufe der Gegenseite (SPEC 4).
func AppliedLevel(own, remote uint64) int {
	a, _ := MetadataLevel(own)
	b, _ := MetadataLevel(remote)
	return max(a, b)
}

// kemSizesOK prüft die Längen der ML-KEM-Felder (SPEC 4.1).
func kemSizesOK(h Hello, initiator bool) bool {
	kem := KEMCiphertextSize
	if initiator {
		kem = KEMKeySize
	}
	return len(h.KEM) == kem &&
		(h.KEMStatic == nil || len(h.KEMStatic) == KEMCiphertextSize) &&
		(h.StaticEK == nil || len(h.StaticEK) == KEMKeySize)
}

// bytesOrNil liefert nil (CBOR null) für ein fehlendes Feld.
func bytesOrNil(b []byte) any {
	if b == nil {
		return nil
	}
	return b
}

// bytesOrNull liest bstr oder null.
func bytesOrNull(v any) ([]byte, bool) {
	if v == nil {
		return nil, true
	}
	b, ok := v.([]byte)
	return b, ok && len(b) > 0 // ein leerer bstr ist kein null
}

func boolInt(b bool) int {
	if b {
		return 1
	}
	return 0
}
