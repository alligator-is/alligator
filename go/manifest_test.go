package alligator

import (
	"encoding/hex"
	"errors"
	"testing"
)

type manifestVecFile struct {
	Valid []struct {
		Name    string `json:"name"`
		Methods []struct {
			Name string `json:"name"`
			ID   uint64 `json:"id"`
			Kind uint8  `json:"kind"`
		} `json:"methods"`
		Sorted []string `json:"sorted_names"`
		Hex    string   `json:"hex"`
		Hash   string   `json:"manifest_hash"`
	} `json:"valid"`
	Invalid []struct {
		Hex    string `json:"hex"`
		Reason string `json:"reason"`
	} `json:"invalid"`
	InvalidEncode []struct {
		Methods []struct {
			Name string `json:"name"`
			ID   uint64 `json:"id"`
			Kind uint8  `json:"kind"`
		} `json:"methods"`
		Reason string `json:"reason"`
	} `json:"invalid_encode"`
	WrongHash []struct {
		Hex    string `json:"hex"`
		Hash   string `json:"manifest_hash"`
		Reason string `json:"reason"`
	} `json:"wrong_hash"`
}

func TestManifestVectors(t *testing.T) {
	var f manifestVecFile
	readJSON(t, "../spec/vectors/manifest.json", &f)
	for _, v := range f.Valid {
		var ms []Method
		for _, m := range v.Methods {
			ms = append(ms, Method{m.Name, m.ID, m.Kind})
		}
		b, err := EncodeManifest(ms)
		if err != nil || hex.EncodeToString(b) != v.Hex {
			t.Errorf("%s: %x (%v)", v.Name, b, err)
		}
		if hex.EncodeToString(ManifestHash(b)) != v.Hash {
			t.Errorf("%s: Hash", v.Name)
		}
		back, err := VerifyManifest(hx(t, v.Hex), hx(t, v.Hash))
		if err != nil || len(back) != len(v.Sorted) {
			t.Errorf("%s: %v", v.Name, err)
			continue
		}
		for i, m := range back {
			if m.Name != v.Sorted[i] {
				t.Errorf("%s: order %v", v.Name, back)
			}
			if got, ok := FindMethod(back, m.Name); !ok || got != m {
				t.Errorf("%s: FindMethod(%q)", v.Name, m.Name)
			}
		}
	}
	for _, v := range f.Invalid {
		if _, err := DecodeManifest(hx(t, v.Hex)); err == nil {
			t.Errorf("accepted: %s", v.Reason)
		}
	}
	for _, v := range f.InvalidEncode {
		var ms []Method
		for _, m := range v.Methods {
			ms = append(ms, Method{m.Name, m.ID, m.Kind})
		}
		if _, err := EncodeManifest(ms); err == nil {
			t.Errorf("encoded: %s", v.Reason)
		}
	}
	for _, v := range f.WrongHash {
		if _, err := VerifyManifest(hx(t, v.Hex), hx(t, v.Hash)); !errors.Is(err, ErrManifestHash) {
			t.Errorf("accepted: %s (%v)", v.Reason, err)
		}
	}
	if _, err := VerifyManifest("not a bstr", ManifestHash([]byte{0x80})); !errors.Is(err, ErrManifest) {
		t.Errorf("result without bstr accepted")
	}
	if _, ok := FindMethod(nil, "echo"); ok {
		t.Errorf("FindMethod in empty manifest")
	}
}

// The error for own methods names them.
func TestManifestFaults(t *testing.T) {
	for _, c := range []struct {
		ms   []Method
		want string
	}{
		{[]Method{{"a.x", 8, 0}, {"a.y", 8, 0}}, `: methods "a.x" and "a.y" have the same ID 8; every ID may be used once`},
		{[]Method{{"a.x", 8, 0}, {"a.x", 9, 0}}, `: two methods are called "a.x"; every name may be used once`},
		{[]Method{{"a.x", 3, 0}}, `: method "a.x": ID 3 is not allowed; use 8 or higher`},
		{[]Method{{"$x", 8, 0}}, `: method name "$x": not empty and without $ in front`},
	} {
		_, err := EncodeManifest(c.ms)
		if !errors.Is(err, ErrManifest) || err.Error() != ErrManifest.Error()+c.want {
			t.Errorf("got %v, want %s", err, c.want)
		}
	}
}

func TestManifestCacheLRU(t *testing.T) {
	c := NewManifestCache(2)
	a, b := mustID(t, seedOf(1)).PeerID, mustID(t, seedOf(2)).PeerID
	h1, h2 := ManifestHash([]byte{1}), ManifestHash([]byte{2})
	m := []Method{{"echo", 8, KindCall}}
	CachePut(c, a, h1, m)
	CachePut(c, b, h1, nil)
	if _, ok := CacheGet(c, a, h2); ok {
		t.Fatal("wrong hash found")
	}
	if got, ok := CacheGet(c, a, h1); !ok || len(got) != 1 { // a is now most recently used
		t.Fatal("entry missing")
	}
	CachePut(c, a, h2, m) // evicts (b, h1)
	if _, ok := CacheGet(c, b, h1); ok || CacheLen(c) != 2 {
		t.Fatalf("LRU: %d entries", CacheLen(c))
	}
	if _, ok := CacheGet(c, a, h1); !ok {
		t.Fatal("most recently used entry evicted")
	}
	// also bounded by bytes: 68 for each of these; one that is too large alone does not stay
	c = NewManifestCache(2)
	c.maxBytes = 100
	CachePut(c, a, h1, m)
	CachePut(c, a, h2, m)
	if _, ok := CacheGet(c, a, h2); !ok || CacheLen(c) != 1 || c.bytes != 68 {
		t.Fatal("bytes:", ok, CacheLen(c), c.bytes)
	}
	CachePut(c, b, h2, []Method{m[0], {"more", 9, KindCall}})
	if CacheLen(c) != 0 || c.bytes != 0 {
		t.Fatal("too large:", CacheLen(c), c.bytes)
	}
}
