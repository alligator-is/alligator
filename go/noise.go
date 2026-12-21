package alligator

import (
	"errors"
	"io"

	"github.com/flynn/noise"
)

// NoiseProtocol is the Noise pattern of both profiles (SPEC 4).
const NoiseProtocol = "Noise_IK_25519_ChaChaPoly_BLAKE2s"

var noiseSuite = noise.NewCipherSuite(noise.DH25519, noise.CipherChaChaPoly, noise.HashBLAKE2s)

// ErrHandshake stands for every failure of the handshake; the reasons are not
// distinguished externally (SPEC 4, "uniform failure").
var ErrHandshake = errors.New("alligator: handshake failed")

// Prologue = "alligator/2" ‖ 0x00 ‖ UTF-8(profile) ‖ 0x00 ‖ UTF-8(appKey).
func Prologue(profile Profile, appKey string) []byte {
	name := "pq"
	if profile == ProfileClassic {
		name = "classic"
	}
	b := append([]byte("alligator/2"), 0)
	b = append(append(b, name...), 0)
	return append(b, appKey...)
}

// HandshakeConfig describes one side of the handshake.
type HandshakeConfig struct {
	Profile Profile
	AppKey  string
	// Seed of the own identity; the static X25519 key is derived from it.
	Seed []byte
	// Initiator only: peer ID of the target (yields its static key).
	Remote PeerID
	// Only for test vectors: source of the ephemeral key. Otherwise nil (crypto/rand).
	Random io.Reader
	// Profile pq only: cache of static ML-KEM keys; nil = shared cache of the process.
	Keys *KeyCache
	// Only for test vectors: randomness for ML-KEM (64 bytes KeyGen, 32 bytes per Encaps, in
	// the order of the flow). Otherwise nil (crypto/rand).
	KEMRandom io.Reader
}

// Transport are the keys after the handshake.
type Transport struct {
	Send, Recv    *noise.CipherState
	HandshakeHash []byte
}

// NewInitiator starts a handshake as initiator.
func NewInitiator(c HandshakeConfig) (*noise.HandshakeState, error) {
	return newHandshake(c, true, PeerIDX25519(c.Remote))
}

// NewResponder starts a handshake as responder.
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

// WriteHandshake writes the next handshake message. After the last message the
// transport is set.
func WriteHandshake(hs *noise.HandshakeState, initiator bool, payload []byte) ([]byte, *Transport, error) {
	msg, cs1, cs2, err := hs.WriteMessage(nil, payload)
	if err != nil {
		return nil, nil, ErrHandshake
	}
	return msg, transport(hs, initiator, cs1, cs2), nil
}

// ReadHandshake reads the next handshake message and returns the payload.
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

// NewInitiatorRaw is only for tests: initiator with an arbitrary static X25519 key
// of the target, without peer ID.
func NewInitiatorRaw(seed []byte, profile Profile, appKey string, rs []byte) (*noise.HandshakeState, error) {
	return newHandshake(HandshakeConfig{Profile: profile, AppKey: appKey, Seed: seed}, true, rs)
}
