package alligator

import (
	"errors"
	"io"

	"github.com/flynn/noise"
	"golang.org/x/crypto/blake2s"
	"golang.org/x/crypto/chacha20poly1305"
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

// NetworkKeys are the keys of a network whose appKey can be renewed (2.6): which apply now, and
// who is excluded.
type NetworkKeys struct {
	Now      func() KeysNow
	Excluded func(PeerID) bool
}

// HandshakeConfig describes one side of the handshake.
type HandshakeConfig struct {
	Profile Profile
	AppKey  string
	// Net, of a node: the keys that apply at the moment (2.6). Then AppKey counts only for a
	// single handshake. nil: only AppKey.
	Net *NetworkKeys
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

// firstMessageMin: ephemeral key, encrypted static key and the tag of an empty payload.
const firstMessageMin = 32 + 48 + 16

// ReadFirstMessage reads message 1 as responder of a network with several keys (2.6): the first of
// appKeys that fits, which it returns too. If none fits, it fails like any wrong key.
func ReadFirstMessage(c HandshakeConfig, appKeys []string, message []byte) (*noise.HandshakeState, []byte, string, error) {
	if len(appKeys) == 1 {
		c.AppKey = appKeys[0]
	} else {
		key, ok := fittingKey(c, appKeys, message)
		if !ok {
			return nil, nil, "", ErrHandshake
		}
		c.AppKey = key
	}
	hs, err := NewResponder(c)
	if err != nil {
		return nil, nil, "", err
	}
	payload, _, err := ReadHandshake(hs, false, message)
	if err != nil {
		return nil, nil, "", err
	}
	return hs, payload, c.AppKey, nil
}

// fittingKey is the appKey of message 1. It goes only into the hash (Noise 5.2, 7.5: tokens e and
// es, then the encrypted static key) and not into the key of the message, so a further one costs
// three hashes and a check of 48 bytes, no DH. The library does not show its state, therefore this
// part is computed here; it then reads the message again with the key that fits.
func fittingKey(c HandshakeConfig, appKeys []string, message []byte) (string, bool) {
	if len(c.Seed) != 32 || len(message) < firstMessageMin {
		return "", false
	}
	re, sealed := message[:32], message[32:80]
	own, err := noise.DH25519.GenerateKeypair(fixedReader(X25519Private(c.Seed)))
	if err != nil {
		return "", false
	}
	es, err := noise.DH25519.DH(own.Private, re)
	if err != nil {
		return "", false
	}
	h0 := blake2s.Sum256([]byte(NoiseProtocol))
	aead, err := chacha20poly1305.New(NoiseHKDF(h0[:], es, 2)[1])
	clear(es)
	if err != nil {
		return "", false
	}
	for _, key := range appKeys {
		h := h0
		for _, x := range [][]byte{Prologue(c.Profile, key), own.Public, re} {
			h = blake2s.Sum256(append(h[:], x...))
		}
		if _, err := aead.Open(nil, make([]byte, chacha20poly1305.NonceSize), sealed, h[:]); err == nil {
			return key, true
		}
	}
	return "", false
}

func transport(hs *noise.HandshakeState, initiator bool, cs1, cs2 *noise.CipherState) *Transport {
	if cs1 == nil {
		return nil
	}
	// Whoever reads the memory later must not be able to compute the keys again (SPEC 4). The library
	// drops the DH results without a word; in profile pq they are not enough for the keys (4.1).
	clear(hs.LocalEphemeral().Private)
	wipeSymmetric(hs)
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
