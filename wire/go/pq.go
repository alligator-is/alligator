package wire

import (
	"crypto/mlkem"
	"crypto/mlkem/mlkemtest"
	"crypto/rand"
	"errors"
	"io"
	"sync"

	"github.com/flynn/noise"
)

// Profil pq: drei ML-KEM-768-Austausche in den HELLO-Payloads und neue Transport-Schlüssel
// (SPEC 4.1).

const (
	// DefaultKeyCacheSize ist die Grenze des Caches statischer Schlüssel (SPEC 9.2).
	DefaultKeyCacheSize = 10000
	pqLabel             = "alligator-wire/2 pq"
)

var (
	// ErrStaticKeyFetched: Der Initiator kannte den statischen Schlüssel des Responders
	// nicht und hat ihn jetzt im Cache. Die Verbindung ist geschlossen; neu aufbauen.
	ErrStaticKeyFetched = errors.New("wire: statischer Schlüssel des Responders abgerufen, neu verbinden")
	// ErrStaticKeyWanted: Der Responder kennt den statischen Schlüssel des Initiators
	// nicht. Die Verbindung ist geschlossen; neu aufbauen und static-ek-i mitsenden.
	ErrStaticKeyWanted = errors.New("wire: Responder braucht den statischen Schlüssel, neu verbinden")
)

// KeyCache hält geprüfte statische ML-KEM-Schlüssel nach Peer-ID (SPEC 4.1) und merkt sich,
// welche Peers den eigenen Schlüssel schon kennen. Verdrängt wird der am längsten nicht
// benutzte Eintrag.
type KeyCache struct {
	mu   sync.Mutex
	max  int
	tick uint64
	keys map[PeerID]*keyEntry
}

type keyEntry struct {
	ek   []byte
	used uint64
	// knowsUs: Eine Verbindung mit kem-ct-i kam zustande, der Peer kennt unseren Schlüssel.
	knowsUs bool
}

// NewKeyCache legt einen Cache an; max ≤ 0 bedeutet DefaultKeyCacheSize.
func NewKeyCache(max int) *KeyCache {
	if max <= 0 {
		max = DefaultKeyCacheSize
	}
	return &KeyCache{max: max, keys: map[PeerID]*keyEntry{}}
}

// defaultKeys gilt für Verbindungen ohne eigenen Cache in der Konfiguration.
var defaultKeys = NewKeyCache(0)

func keyCache(cfg HandshakeConfig) *KeyCache {
	if cfg.Keys != nil {
		return cfg.Keys
	}
	return defaultKeys
}

// CachedStaticKey liefert den gecachten statischen Schlüssel eines Peers oder nil.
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

// StoreStaticKey prüft einen statischen Schlüssel gegen den Hash in der Peer-ID und gegen
// FIPS 203 und legt ihn in den Cache.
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

// MarkKeyKnown hält fest, dass Peer p den eigenen statischen Schlüssel kennt; der
// Initiator sendet static-ek-i dann nicht mehr mit. Der Schlüssel von p muss im Cache sein.
func MarkKeyKnown(c *KeyCache, p PeerID) { setKnowsUs(c, p, true) }

func setKnowsUs(c *KeyCache, p PeerID, v bool) {
	c.mu.Lock()
	defer c.mu.Unlock()
	if e := c.keys[p]; e != nil {
		e.knowsUs = v
	}
}

// kemRandom liest n Byte Zufall: aus cfg.KEMRandom (nur Testvektoren) oder crypto/rand.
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

// encapsulate kapselt an ek; mit cfg.KEMRandom deterministisch.
func encapsulate(cfg HandshakeConfig, ek []byte) (ss, ct []byte, err error) {
	key, err := mlkem.NewEncapsulationKey768(ek) // Länge und Modulus-Prüfung (FIPS 203)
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

// pqInitiator ist der Zustand des Initiators zwischen HELLO_I und HELLO_R.
type pqInitiator struct {
	dk  *mlkem.DecapsulationKey768
	ssR []byte
	ekR bool // statischer Schlüssel des Responders war bekannt
}

// pqHelloI setzt die ML-KEM-Felder in HELLO_I. sendOwn erzwingt static-ek-i.
func pqHelloI(cfg HandshakeConfig, id Identity, h *Hello, sendOwn bool) (*pqInitiator, error) {
	seed, err := kemRandom(cfg, mlkem.SeedSize)
	if err != nil {
		return nil, err
	}
	dk, err := mlkem.NewDecapsulationKey768(seed)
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
		// Ohne ek-r ist es nur ein Abruf; static-ek-i nützt dann nichts (SPEC 4.1).
		if sendOwn || !knowsUs(keys, cfg.Remote) {
			h.StaticEK = id.MLKEM.EncapsulationKey().Bytes()
		}
	}
	return st, nil
}

// pqFinishInitiator wertet HELLO_R aus und leitet die Transport-Schlüssel neu ab.
func pqFinishInitiator(cfg HandshakeConfig, id Identity, st *pqInitiator, r Hello, t *Transport) error {
	keys := keyCache(cfg)
	if !st.ekR {
		// Abruf: der Responder schickt seinen statischen Schlüssel und schließt.
		if r.StaticEK == nil || StoreStaticKey(keys, cfg.Remote, r.StaticEK) != nil {
			return ErrHello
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
	rekey(t, true, ssE, st.ssR, ssI)
	setKnowsUs(keys, cfg.Remote, true)
	return nil
}

// pqResponse ist das Ergebnis des Responders: ohne Schlüssel (nil) dient die Verbindung
// nur dem Abruf und wird nach HELLO_R geschlossen.
type pqResponse struct {
	ssE, ssR, ssI []byte
}

// pqHelloR prüft die ML-KEM-Felder in HELLO_I und setzt sie in HELLO_R.
func pqHelloR(cfg HandshakeConfig, id Identity, hi Hello, r *Hello) (*pqResponse, error) {
	keys := keyCache(cfg)
	if hi.StaticEK != nil {
		if err := StoreStaticKey(keys, hi.PeerID, hi.StaticEK); err != nil {
			return nil, err
		}
	}
	ssE, ct, err := encapsulate(cfg, hi.KEM) // prüft kem-ek
	if err != nil {
		return nil, err
	}
	r.KEM = ct
	if hi.KEMStatic == nil {
		r.StaticEK = id.MLKEM.EncapsulationKey().Bytes() // Abruf von static-ek-r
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
		return nil, nil // kem-ct-i = null: der Initiator baut mit static-ek-i neu auf
	}
	ssI, ctI, err := encapsulate(cfg, ekI)
	if err != nil {
		return nil, err
	}
	r.KEMStatic = ctI
	return &pqResponse{ssE: ssE, ssR: ssR, ssI: ssI}, nil
}

// rekey leitet die Transport-Schlüssel neu ab (SPEC 4.1):
// (k1', k2') = HKDF(h, "alligator-wire/2 pq" ‖ k1 ‖ k2 ‖ ss-e ‖ ss-r ‖ ss-i, 2).
func rekey(t *Transport, initiator bool, ssE, ssR, ssI []byte) {
	c1, c2 := t.Send, t.Recv // c1: Initiator → Responder
	if !initiator {
		c1, c2 = t.Recv, t.Send
	}
	k1, k2 := c1.UnsafeKey(), c2.UnsafeKey()
	ikm := append([]byte(pqLabel), k1[:]...)
	ikm = append(append(append(append(ikm, k2[:]...), ssE...), ssR...), ssI...)
	out := NoiseHKDF(t.HandshakeHash, ikm, 2)
	n1 := noise.UnsafeNewCipherState(noiseSuite, [32]byte(out[0]), 0)
	n2 := noise.UnsafeNewCipherState(noiseSuite, [32]byte(out[1]), 0)
	if initiator {
		t.Send, t.Recv = n1, n2
	} else {
		t.Send, t.Recv = n2, n1
	}
	clear(ikm)
}
