package alligator

import (
	"crypto/mlkem"
	"crypto/mlkem/mlkemtest"
	"crypto/rand"
	"errors"
	"io"
	"sync"

	"github.com/flynn/noise"
)

// Profile pq: three ML-KEM-768 exchanges in the HELLO payloads and new transport keys
// (SPEC 4.1).

const (
	// DefaultKeyCacheSize is the limit of the cache of static keys (SPEC 9.2).
	DefaultKeyCacheSize = 10000
	pqLabel             = "alligator/2 pq"
)

var (
	// ErrStaticKeyFetched: the initiator did not know the responder's static key and now
	// has it in the cache. The connection is closed; reconnect.
	ErrStaticKeyFetched = errors.New("alligator: fetched static key of the responder, reconnect")
	// ErrStaticKeyWanted: the responder does not know the initiator's static key.
	// The connection is closed; reconnect and send static-ek-i along.
	ErrStaticKeyWanted = errors.New("alligator: responder needs the static key, reconnect")
)

// KeyCache holds verified static ML-KEM keys by peer ID (SPEC 4.1) and remembers
// which peers already know the own key. The least recently used entry is
// evicted.
type KeyCache struct {
	mu   sync.Mutex
	max  int
	tick uint64
	keys map[PeerID]*keyEntry
}

type keyEntry struct {
	ek   []byte
	used uint64
	// knowsUs: a connection with kem-ct-i was established, the peer knows our key.
	knowsUs bool
}

// NewKeyCache creates a cache; max ≤ 0 means DefaultKeyCacheSize.
func NewKeyCache(max int) *KeyCache {
	if max <= 0 {
		max = DefaultKeyCacheSize
	}
	return &KeyCache{max: max, keys: map[PeerID]*keyEntry{}}
}

// defaultKeys applies to connections without their own cache in the configuration.
var defaultKeys = NewKeyCache(0)

func keyCache(cfg HandshakeConfig) *KeyCache {
	if cfg.Keys != nil {
		return cfg.Keys
	}
	return defaultKeys
}

// CachedStaticKey returns the cached static key of a peer or nil.
func CachedStaticKey(c *KeyCache, p PeerID) []byte {
	c.mu.Lock()
	defer c.mu.Unlock()
	e := c.keys[p]
	if e == nil {
		return nil
	}
	c.tick++
	e.used = c.tick
	return e.ek
}

// StoreStaticKey checks a static key against the hash in the peer ID and against
// FIPS 203 and puts it into the cache.
func StoreStaticKey(c *KeyCache, p PeerID, ek []byte) error {
	if err := VerifyStaticKey(p, ek); err != nil {
		return err
	}
	if _, err := mlkem.NewEncapsulationKey768(ek); err != nil {
		return ErrStaticKeyHash
	}
	c.mu.Lock()
	defer c.mu.Unlock()
	c.tick++
	if e := c.keys[p]; e != nil {
		e.used = c.tick
		return nil
	}
	if len(c.keys) >= c.max {
		var oldest PeerID
		var min uint64
		for k, e := range c.keys {
			if oldest == "" || e.used < min {
				oldest, min = k, e.used
			}
		}
		delete(c.keys, oldest)
	}
	c.keys[p] = &keyEntry{ek: append([]byte{}, ek...), used: c.tick}
	return nil
}

func knowsUs(c *KeyCache, p PeerID) bool {
	c.mu.Lock()
	defer c.mu.Unlock()
	e := c.keys[p]
	return e != nil && e.knowsUs
}

// MarkKeyKnown records that peer p knows the own static key; the initiator then
// no longer sends static-ek-i. The key of p must be in the cache.
func MarkKeyKnown(c *KeyCache, p PeerID) { setKnowsUs(c, p, true) }

func setKnowsUs(c *KeyCache, p PeerID, v bool) {
	c.mu.Lock()
	defer c.mu.Unlock()
	if e := c.keys[p]; e != nil {
		e.knowsUs = v
	}
}

// kemRandom reads n bytes of randomness: from cfg.KEMRandom (test vectors only) or crypto/rand.
func kemRandom(cfg HandshakeConfig, n int) ([]byte, error) {
	b := make([]byte, n)
	r := cfg.KEMRandom
	if r == nil {
		r = rand.Reader
	}
	if _, err := io.ReadFull(r, b); err != nil {
		return nil, err
	}
	return b, nil
}

// encapsulate encapsulates to ek; deterministic with cfg.KEMRandom.
func encapsulate(cfg HandshakeConfig, ek []byte) (ss, ct []byte, err error) {
	key, err := mlkem.NewEncapsulationKey768(ek) // length and modulus check (FIPS 203)
	if err != nil {
		return nil, nil, err
	}
	if cfg.KEMRandom == nil {
		ss, ct = key.Encapsulate()
		return ss, ct, nil
	}
	m, err := kemRandom(cfg, 32)
	if err != nil {
		return nil, nil, err
	}
	return mlkemtest.Encapsulate768(key, m)
}

// pqInitiator is the state of the initiator between HELLO_I and HELLO_R.
type pqInitiator struct {
	dk  *mlkem.DecapsulationKey768
	ssR []byte
	ekR bool // static key of the responder was known
}

// pqHelloI sets the ML-KEM fields in HELLO_I. sendOwn forces static-ek-i.
func pqHelloI(cfg HandshakeConfig, id Identity, h *Hello, sendOwn bool) (*pqInitiator, error) {
	seed, err := kemRandom(cfg, mlkem.SeedSize)
	if err != nil {
		return nil, err
	}
	dk, err := mlkem.NewDecapsulationKey768(seed)
	clear(seed)
	if err != nil {
		return nil, err
	}
	st := &pqInitiator{dk: dk}
	h.KEM = dk.EncapsulationKey().Bytes()
	keys := keyCache(cfg)
	if ekR := CachedStaticKey(keys, cfg.Remote); ekR != nil {
		st.ekR = true
		if st.ssR, h.KEMStatic, err = encapsulate(cfg, ekR); err != nil {
			return nil, err
		}
		// Without ek-r it is only a fetch; static-ek-i is of no use then (SPEC 4.1).
		if sendOwn || !knowsUs(keys, cfg.Remote) {
			h.StaticEK = id.MLKEM.EncapsulationKey().Bytes()
		}
	}
	return st, nil
}

// pqFinishInitiator evaluates HELLO_R and re-derives the transport keys.
func pqFinishInitiator(cfg HandshakeConfig, id Identity, st *pqInitiator, r Hello, t *Transport) error {
	keys := keyCache(cfg)
	if !st.ekR {
		// Fetch: the responder sends its static key and closes.
		if r.StaticEK == nil {
			return ErrHello
		}
		if err := StoreStaticKey(keys, cfg.Remote, r.StaticEK); err != nil {
			return err
		}
		return ErrStaticKeyFetched
	}
	if r.StaticEK != nil {
		return ErrHello
	}
	if r.KEMStatic == nil {
		setKnowsUs(keys, cfg.Remote, false)
		return ErrStaticKeyWanted
	}
	ssE, err := st.dk.Decapsulate(r.KEM)
	if err != nil {
		return ErrHello
	}
	ssI, err := id.MLKEM.Decapsulate(r.KEMStatic)
	if err != nil {
		return ErrHello
	}
	st.dk = nil // cannot be overwritten, only given up
	rekey(t, true, ssE, st.ssR, ssI)
	setKnowsUs(keys, cfg.Remote, true)
	return nil
}

// pqResponse is the result of the responder: without keys (nil) the connection only
// serves the fetch and is closed after HELLO_R.
type pqResponse struct {
	ssE, ssR, ssI []byte
}

// pqHelloR checks the ML-KEM fields in HELLO_I and sets them in HELLO_R.
func pqHelloR(cfg HandshakeConfig, id Identity, hi Hello, r *Hello) (*pqResponse, error) {
	keys := keyCache(cfg)
	if hi.StaticEK != nil {
		if err := StoreStaticKey(keys, hi.PeerID, hi.StaticEK); err != nil {
			return nil, err
		}
	}
	ssE, ct, err := encapsulate(cfg, hi.KEM) // checks kem-ek
	if err != nil {
		return nil, err
	}
	r.KEM = ct
	if hi.KEMStatic == nil {
		r.StaticEK = id.MLKEM.EncapsulationKey().Bytes() // fetch of static-ek-r
		return nil, nil
	}
	ssR, err := id.MLKEM.Decapsulate(hi.KEMStatic)
	if err != nil {
		return nil, err
	}
	ekI := hi.StaticEK
	if ekI == nil {
		ekI = CachedStaticKey(keys, hi.PeerID)
	}
	if ekI == nil {
		return nil, nil // kem-ct-i = null: the initiator reconnects with static-ek-i
	}
	ssI, ctI, err := encapsulate(cfg, ekI)
	if err != nil {
		return nil, err
	}
	r.KEMStatic = ctI
	return &pqResponse{ssE: ssE, ssR: ssR, ssI: ssI}, nil
}

// rekey re-derives the transport keys (SPEC 4.1):
// (k1', k2') = HKDF(h, "alligator/2 pq" ‖ k1 ‖ k2 ‖ ss-e ‖ ss-r ‖ ss-i, 2).
// It overwrites the three secrets (SPEC 4).
func rekey(t *Transport, initiator bool, ssE, ssR, ssI []byte) {
	c1, c2 := t.Send, t.Recv // c1: Initiator → Responder
	if !initiator {
		c1, c2 = t.Recv, t.Send
	}
	k1, k2 := c1.UnsafeKey(), c2.UnsafeKey()
	ikm := make([]byte, 0, len(pqLabel)+5*32) // in one piece: growing would leave copies behind
	for _, x := range [][]byte{[]byte(pqLabel), k1[:], k2[:], ssE, ssR, ssI} {
		ikm = append(ikm, x...)
	}
	out := NoiseHKDF(t.HandshakeHash, ikm, 2)
	n1 := noise.UnsafeNewCipherState(noiseSuite, [32]byte(out[0]), 0)
	n2 := noise.UnsafeNewCipherState(noiseSuite, [32]byte(out[1]), 0)
	if initiator {
		t.Send, t.Recv = n1, n2
	} else {
		t.Send, t.Recv = n2, n1
	}
	for _, x := range [][]byte{ikm, out[0], out[1], ssE, ssR, ssI, k1[:], k2[:]} {
		clear(x)
	}
	endCipherState(c1)
	endCipherState(c2)
}
