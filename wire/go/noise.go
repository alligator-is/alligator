package wire

import (
	"errors"
	"io"

	"github.com/flynn/noise"
)

// NoiseProtocol ist das Noise-Muster beider Profile (SPEC 4).
const NoiseProtocol = "Noise_IK_25519_ChaChaPoly_BLAKE2s"

var noiseSuite = noise.NewCipherSuite(noise.DH25519, noise.CipherChaChaPoly, noise.HashBLAKE2s)

// ErrHandshake steht für jedes Scheitern des Handshakes; die Gründe werden nach außen
// nicht unterschieden (SPEC 4, „Einheitliches Scheitern“).
var ErrHandshake = errors.New("wire: Handshake gescheitert")

// Prologue = "alligator-wire/2" ‖ 0x00 ‖ UTF-8(profil) ‖ 0x00 ‖ UTF-8(appKey).
func Prologue(profile Profile, appKey string) []byte {
	name := "pq"
	if profile == ProfileClassic {
		name = "classic"
	}
	b := append([]byte("alligator-wire/2"), 0)
	b = append(append(b, name...), 0)
	return append(b, appKey...)
}

// HandshakeConfig beschreibt eine Seite des Handshakes.
type HandshakeConfig struct {
	Profile Profile
	AppKey  string
	// Seed der eigenen Identität; daraus wird der statische X25519-Schlüssel abgeleitet.
	Seed []byte
	// Nur Initiator: Peer-ID des Ziels (liefert dessen statischen Schlüssel).
	Remote PeerID
	// Nur für Testvektoren: Quelle des Ephemeral-Keys. Sonst nil (crypto/rand).
	Random io.Reader
	// Nur Profil pq: Cache statischer ML-KEM-Schlüssel; nil = gemeinsamer Cache des Prozesses.
	Keys *KeyCache
	// Nur für Testvektoren: Zufall für ML-KEM (64 Byte KeyGen, je 32 Byte Encaps, in der
	// Reihenfolge des Ablaufs). Sonst nil (crypto/rand).
	KEMRandom io.Reader
}

// Transport sind die Schlüssel nach dem Handshake.
type Transport struct {
	Send, Recv    *noise.CipherState
	HandshakeHash []byte
}

// NewInitiator beginnt einen Handshake als Initiator.
func NewInitiator(c HandshakeConfig) (*noise.HandshakeState, error) {
	return newHandshake(c, true, PeerIDX25519(c.Remote))
}

// NewResponder beginnt einen Handshake als Responder.
func NewResponder(c HandshakeConfig) (*noise.HandshakeState, error) {
	return newHandshake(c, false, nil)
}

func newHandshake(c HandshakeConfig, initiator bool, rs []byte) (*noise.HandshakeState, error) {
	if len(c.Seed) != 32 {
		return nil, ErrSeedLength
	}
	priv := X25519Private(c.Seed)
	kp, err := noise.DH25519.GenerateKeypair(fixedReader(priv))
	if err != nil {
		return nil, err
	}
	return noise.NewHandshakeState(noise.Config{
		CipherSuite:   noiseSuite,
		Pattern:       noise.HandshakeIK,
		Initiator:     initiator,
		Prologue:      Prologue(c.Profile, c.AppKey),
		StaticKeypair: kp,
		PeerStatic:    rs,
		Random:        c.Random,
	})
}

// WriteHandshake schreibt die nächste Handshake-Nachricht. Nach der letzten Nachricht ist
// der Transport gesetzt.
func WriteHandshake(hs *noise.HandshakeState, initiator bool, payload []byte) ([]byte, *Transport, error) {
	msg, cs1, cs2, err := hs.WriteMessage(nil, payload)
	if err != nil {
		return nil, nil, ErrHandshake
	}
	return msg, transport(hs, initiator, cs1, cs2), nil
}

// ReadHandshake liest die nächste Handshake-Nachricht und liefert die Payload.
func ReadHandshake(hs *noise.HandshakeState, initiator bool, msg []byte) ([]byte, *Transport, error) {
	payload, cs1, cs2, err := hs.ReadMessage(nil, msg)
	if err != nil {
		return nil, nil, ErrHandshake
	}
	return payload, transport(hs, initiator, cs1, cs2), nil
}

func transport(hs *noise.HandshakeState, initiator bool, cs1, cs2 *noise.CipherState) *Transport {
	if cs1 == nil {
		return nil
	}
	t := &Transport{Send: cs1, Recv: cs2, HandshakeHash: hs.ChannelBinding()}
	if !initiator {
		t.Send, t.Recv = cs2, cs1
	}
	return t
}

type fixedReader []byte

func (r fixedReader) Read(p []byte) (int, error) { return copy(p, r), nil }

// NewInitiatorRaw ist nur für Tests: Initiator mit beliebigem statischem X25519-Schlüssel
// des Ziels, ohne Peer-ID.
func NewInitiatorRaw(seed []byte, profile Profile, appKey string, rs []byte) (*noise.HandshakeState, error) {
	return newHandshake(HandshakeConfig{Profile: profile, AppKey: appKey, Seed: seed}, true, rs)
}
