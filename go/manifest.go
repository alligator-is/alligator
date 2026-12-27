package alligator

import (
	"container/list"
	"crypto/subtle"
	"errors"
	"fmt"
	"sort"
	"sync"
	"unicode/utf8"

	"golang.org/x/crypto/blake2s"
)

// Manifest (SPEC 7): [* [name, id, kind]], sorted by name (bytewise UTF-8).

// Kinds of a call (SPEC 6).
const (
	KindCall   = 0 // arguments → result
	KindInput  = 1 // + input stream
	KindOutput = 2 // + output stream
	KindDuplex = 3 // both
	KindNotify = 4 // no response
)

// IDs of the protocol methods (SPEC 7.1). 0–7 are reserved, applications start at 8.
const (
	MethodManifest = 0
	// MethodToken is $token: fetches a token by its ref (SPEC 8.7).
	MethodToken = 1
	// MethodLookup is $lookup: the address record of a peer (SPEC 2).
	MethodLookup = 2
	// MethodRevocations is $revocations: revocation entries of a root after a seq (SPEC 8.8).
	MethodRevocations = 3
	// MethodDescribe is $describe: descriptions and argument schemas of the methods (SPEC 7.2).
	MethodDescribe = 4
	// MethodPresent is $present: hands in further tokens during a connection (SPEC 8.7).
	MethodPresent = 5
	MethodPing    = 6         // sign of life while calls are open (SPEC 4, 7.1): [] → null
	MethodInvite  = 7         // redeem an invitation (PLANUNG EL9)
	MethodGoaway  = 1 << 20   // NOTIFY [reason]: the sender closes, later CALLs get 421 (PLANUNG VM11)
	MethodFast    = 1<<20 + 1 // NOTIFY [* method]: methods of the sender that take fast data (SPEC 5.7)
	// FirstAppMethodID is the first ID for application methods.
	FirstAppMethodID = 8
	// ProtocolIDsFirst to ProtocolIDsLast also belong to the protocol (PLANUNG EL22).
	ProtocolIDsFirst = 1 << 20
	// ProtocolIDsLast is the last ID of the upper protocol range, 2^21 − 1.
	ProtocolIDsLast = 1<<21 - 1
)

// IsProtocolID: 0–7 or 2^20 to 2^21 − 1, never in a manifest (SPEC 7, PLANUNG EL22).
func IsProtocolID(id uint64) bool {
	return id < FirstAppMethodID || (id >= ProtocolIDsFirst && id <= ProtocolIDsLast)
}

// DefaultManifestCacheSize is the upper limit of the manifest cache (PLANUNG S5).
const DefaultManifestCacheSize = 1000

// manifestCacheBytes is its upper limit in bytes, about what the manifests take in memory (SPEC 9.2).
const manifestCacheBytes = 8 << 20

// ErrManifest stands for a manifest that does not conform to SPEC 7.
var ErrManifest = errors.New("alligator: invalid manifest")

// ErrManifestHash: the manifest bytes do not match the manifest-hash.
var ErrManifestHash = errors.New("alligator: manifest-hash does not match")

// Method is an entry in the manifest.
type Method struct {
	Name string
	ID   uint64
	Kind uint8
}

// methodsFault says what breaks SPEC 7 in these methods, with their names; "": nothing.
func methodsFault(methods []Method) string {
	names := map[string]bool{}
	ids := map[uint64]string{}
	for _, m := range methods {
		if m.Name == "" || m.Name[0] == '$' || !utf8.ValidString(m.Name) {
			return fmt.Sprintf("method name %q: not empty and without $ in front", m.Name)
		}
		if names[m.Name] {
			return fmt.Sprintf("two methods are called %q; every name may be used once", m.Name)
		}
		if IsProtocolID(m.ID) || m.ID > MaxFrameUint {
			return fmt.Sprintf("method %q: ID %d is not allowed; use %d or higher", m.Name, m.ID, FirstAppMethodID)
		}
		if other, ok := ids[m.ID]; ok {
			return fmt.Sprintf("methods %q and %q have the same ID %d; every ID may be used once", other, m.Name, m.ID)
		}
		if m.Kind > KindNotify {
			return fmt.Sprintf("method %q: unknown kind %d", m.Name, m.Kind)
		}
		names[m.Name], ids[m.ID] = true, m.Name
	}
	return ""
}

// EncodeManifest checks the methods, sorts them by name and encodes them canonically; the
// error names the methods.
func EncodeManifest(methods []Method) ([]byte, error) {
	if fault := methodsFault(methods); fault != "" {
		return nil, fmt.Errorf("%w: %s", ErrManifest, fault)
	}
	sorted := append([]Method{}, methods...)
	sort.Slice(sorted, func(i, j int) bool { return sorted[i].Name < sorted[j].Name }) // Go compares bytewise
	v := make([]any, len(sorted))
	for i, m := range sorted {
		v[i] = []any{m.Name, m.ID, uint64(m.Kind)}
	}
	return EncodeValue(v)
}

// DecodeManifest reads manifest bytes and checks them: canonical, strictly sorted by
// name, names and IDs unique, IDs from 8, kind 0–4, no $ names.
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
			return nil, ErrManifest // not sorted or duplicate
		}
		out = append(out, Method{name, id, uint8(kind)})
	}
	if methodsFault(out) != "" {
		return nil, ErrManifest
	}
	return out, nil
}

// ManifestHash = BLAKE2s-256(manifest bytes)[0..16] (SPEC 7).
func ManifestHash(b []byte) []byte {
	h := blake2s.Sum256(b)
	return h[:HashSize]
}

// VerifyManifest checks manifest bytes (e.g. the result of $manifest) against the
// manifest-hash from the HELLO and reads them.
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

// FindMethod looks up a method in the manifest by name.
func FindMethod(methods []Method, name string) (Method, bool) {
	i := sort.Search(len(methods), func(i int) bool { return methods[i].Name >= name })
	if i < len(methods) && methods[i].Name == name {
		return methods[i], true
	}
	return Method{}, false
}

// ManifestCache stores verified manifests by (peer ID, manifest-hash), with a fixed
// upper limit and LRU (PLANUNG S5). Safe for multiple goroutines.
type ManifestCache struct {
	mu       sync.Mutex
	max      int
	bytes    int // of all entries, at most maxBytes
	maxBytes int
	order    *list.List // front = most recently used
	entries  map[string]*list.Element
}

type cacheEntry struct {
	key     string
	methods []Method
	bytes   int
}

// NewManifestCache creates a cache; max ≤ 0 = DefaultManifestCacheSize.
func NewManifestCache(max int) *ManifestCache {
	if max <= 0 {
		max = DefaultManifestCacheSize
	}
	return &ManifestCache{max: max, maxBytes: manifestCacheBytes, order: list.New(), entries: map[string]*list.Element{}}
}

func cacheKey(peer PeerID, hash []byte) string {
	return string(peer) + "\x00" + string(hash)
}

// CacheGet returns a manifest from the cache.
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

// CachePut stores a verified manifest and evicts the oldest ones if needed, one that is too large alone
// at once (its connection still has it).
func CachePut(c *ManifestCache, peer PeerID, hash []byte, methods []Method) {
	c.mu.Lock()
	defer c.mu.Unlock()
	k := cacheKey(peer, hash)
	if e, ok := c.entries[k]; ok {
		c.order.MoveToFront(e)
		return
	}
	bytes := 0 // about what it takes in memory
	for _, m := range methods {
		bytes += 64 + len(m.Name)
	}
	c.bytes += bytes
	c.entries[k] = c.order.PushFront(&cacheEntry{k, methods, bytes})
	for c.order.Len() > c.max || c.bytes > c.maxBytes {
		old := c.order.Remove(c.order.Back()).(*cacheEntry)
		c.bytes -= old.bytes
		delete(c.entries, old.key)
	}
}

// CacheLen is the number of entries.
func CacheLen(c *ManifestCache) int {
	c.mu.Lock()
	defer c.mu.Unlock()
	return c.order.Len()
}
