package wire

import (
	"container/list"
	"crypto/subtle"
	"errors"
	"sort"
	"sync"
	"unicode/utf8"

	"golang.org/x/crypto/blake2s"
)

// Manifest (SPEC 7): [* [name, id, kind]], sortiert nach name (bytewise UTF-8).

// Arten eines Aufrufs (SPEC 6).
const (
	KindCall   = 0 // Argumente → Ergebnis
	KindInput  = 1 // + Eingabe-Stream
	KindOutput = 2 // + Ausgabe-Stream
	KindDuplex = 3 // beides
	KindNotify = 4 // keine Antwort
)

// IDs der Protokoll-Methoden (SPEC 7.1). 0–7 sind reserviert, Anwendungen beginnen bei 8.
const (
	MethodManifest    = 0
	MethodToken       = 1
	MethodLookup      = 2
	MethodRevocations = 3
	MethodDescribe    = 4
	MethodPresent     = 5
	FirstAppMethodID  = 8
)

// DefaultManifestCacheSize ist die Obergrenze des Manifest-Caches (PLANUNG S5).
const DefaultManifestCacheSize = 1000

// ErrManifest steht für ein Manifest, das nicht SPEC 7 entspricht.
var ErrManifest = errors.New("wire: ungültiges Manifest")

// ErrManifestHash: Die Manifest-Bytes passen nicht zum manifest-hash.
var ErrManifestHash = errors.New("wire: manifest-hash passt nicht")

// Method ist ein Eintrag im Manifest.
type Method struct {
	Name string
	ID   uint64
	Kind uint8
}

func checkMethods(methods []Method) error {
	names := map[string]bool{}
	ids := map[uint64]bool{}
	for _, m := range methods {
		if m.Name == "" || m.Name[0] == '$' || !utf8.ValidString(m.Name) ||
			m.ID < FirstAppMethodID || m.ID > MaxFrameUint || m.Kind > KindNotify ||
			names[m.Name] || ids[m.ID] {
			return ErrManifest
		}
		names[m.Name], ids[m.ID] = true, true
	}
	return nil
}

// EncodeManifest prüft die Methoden, sortiert sie nach Namen und codiert sie kanonisch.
func EncodeManifest(methods []Method) ([]byte, error) {
	if err := checkMethods(methods); err != nil {
		return nil, err
	}
	sorted := append([]Method{}, methods...)
	sort.Slice(sorted, func(i, j int) bool { return sorted[i].Name < sorted[j].Name }) // Go vergleicht bytewise
	v := make([]any, len(sorted))
	for i, m := range sorted {
		v[i] = []any{m.Name, m.ID, uint64(m.Kind)}
	}
	return EncodeValue(v)
}

// DecodeManifest liest Manifest-Bytes und prüft sie: kanonisch, streng nach Namen
// sortiert, Namen und IDs eindeutig, IDs ab 8, kind 0–4, keine $-Namen.
func DecodeManifest(b []byte) ([]Method, error) {
	v, err := DecodeValue(b)
	if err != nil {
		return nil, ErrManifest
	}
	a, ok := v.([]any)
	if !ok {
		return nil, ErrManifest
	}
	out := make([]Method, 0, len(a))
	for i, e := range a {
		t, ok := e.([]any)
		if !ok || len(t) != 3 {
			return nil, ErrManifest
		}
		name, ok1 := t[0].(string)
		id, ok2 := t[1].(uint64)
		kind, ok3 := t[2].(uint64)
		if !ok1 || !ok2 || !ok3 || kind > KindNotify {
			return nil, ErrManifest
		}
		if i > 0 && name <= out[i-1].Name {
			return nil, ErrManifest // nicht sortiert oder doppelt
		}
		out = append(out, Method{name, id, uint8(kind)})
	}
	if err := checkMethods(out); err != nil {
		return nil, err
	}
	return out, nil
}

// ManifestHash = BLAKE2s-256(Manifest-Bytes)[0..16] (SPEC 7).
func ManifestHash(b []byte) []byte {
	h := blake2s.Sum256(b)
	return h[:HashSize]
}

// VerifyManifest prüft Manifest-Bytes (z. B. das Ergebnis von $manifest) gegen den
// manifest-hash aus dem HELLO und liest sie.
func VerifyManifest(result any, hash []byte) ([]Method, error) {
	b, ok := result.([]byte)
	if !ok {
		return nil, ErrManifest
	}
	if len(hash) != HashSize || subtle.ConstantTimeCompare(ManifestHash(b), hash) != 1 {
		return nil, ErrManifestHash
	}
	return DecodeManifest(b)
}

// FindMethod sucht eine Methode im Manifest nach Namen.
func FindMethod(methods []Method, name string) (Method, bool) {
	i := sort.Search(len(methods), func(i int) bool { return methods[i].Name >= name })
	if i < len(methods) && methods[i].Name == name {
		return methods[i], true
	}
	return Method{}, false
}

// ManifestCache speichert geprüfte Manifeste nach (Peer-ID, manifest-hash), mit fester
// Obergrenze und LRU (PLANUNG S5). Sicher für mehrere Goroutinen.
type ManifestCache struct {
	mu      sync.Mutex
	max     int
	order   *list.List // vorne = zuletzt benutzt
	entries map[string]*list.Element
}

type cacheEntry struct {
	key     string
	methods []Method
}

// NewManifestCache legt einen Cache an; max ≤ 0 = DefaultManifestCacheSize.
func NewManifestCache(max int) *ManifestCache {
	if max <= 0 {
		max = DefaultManifestCacheSize
	}
	return &ManifestCache{max: max, order: list.New(), entries: map[string]*list.Element{}}
}

func cacheKey(peer PeerID, hash []byte) string {
	return string(peer) + "\x00" + string(hash)
}

// CacheGet liefert ein Manifest aus dem Cache.
func CacheGet(c *ManifestCache, peer PeerID, hash []byte) ([]Method, bool) {
	c.mu.Lock()
	defer c.mu.Unlock()
	e, ok := c.entries[cacheKey(peer, hash)]
	if !ok {
		return nil, false
	}
	c.order.MoveToFront(e)
	return e.Value.(*cacheEntry).methods, true
}

// CachePut legt ein geprüftes Manifest ab und verdrängt bei Bedarf das älteste.
func CachePut(c *ManifestCache, peer PeerID, hash []byte, methods []Method) {
	c.mu.Lock()
	defer c.mu.Unlock()
	k := cacheKey(peer, hash)
	if e, ok := c.entries[k]; ok {
		c.order.MoveToFront(e)
		return
	}
	c.entries[k] = c.order.PushFront(&cacheEntry{k, methods})
	for c.order.Len() > c.max {
		old := c.order.Back()
		c.order.Remove(old)
		delete(c.entries, old.Value.(*cacheEntry).key)
	}
}

// CacheLen ist die Zahl der Einträge.
func CacheLen(c *ManifestCache) int {
	c.mu.Lock()
	defer c.mu.Unlock()
	return c.order.Len()
}
