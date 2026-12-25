package alligator

import (
	"bytes"
	"encoding/hex"
	"encoding/json"
	"errors"
	"os"
	"path/filepath"
	"reflect"
	"regexp"
	"runtime"
	"slices"
	"strings"
	"testing"
)

const renewNow = 1_800_000_000_000

type renewalState struct {
	Active string   `json:"active"`
	Accept []string `json:"accept"`
	Next   *struct {
		Key  string `json:"key"`
		From uint64 `json:"from"`
	} `json:"next"`
}

// renewalStep: exactly one of Take, Make, Resign, At, Excluded and File says what to do.
type renewalStep struct {
	Take     *string         `json:"take"`
	Keys     []string        `json:"keys"`
	Trusted  bool            `json:"trusted"`
	Kept     []string        `json:"kept"`
	Make     *string         `json:"make"`
	Seed     string          `json:"seed"`
	Fast     bool            `json:"fast"`
	Out      []string        `json:"out"`
	Back     []string        `json:"back"`
	Resign   *string         `json:"resign"`
	At       *uint64         `json:"at"`
	Excluded *string         `json:"excluded"`
	File     *string         `json:"file"`
	Now      uint64          `json:"now"`
	Expect   json.RawMessage `json:"expect"`
}

type renewalVectors struct {
	KeyIDs []struct {
		AppKey string `json:"appKey"`
		ID     string `json:"id"`
	} `json:"keyIds"`
	Marks []struct {
		ID  string `json:"id"`
		Who string `json:"who"`
	} `json:"marks"`
	Renewals []struct {
		Name    string `json:"name"`
		Note    string `json:"note"`
		Valid   bool   `json:"valid"`
		Renewal struct {
			Signer string `json:"signer"`
			At     uint64 `json:"at"`
			Keys   []struct {
				ID   string `json:"id"`
				Seq  uint64 `json:"seq"`
				From uint64 `json:"from"`
			} `json:"keys"`
			Marks []struct {
				Who string `json:"who"`
				At  uint64 `json:"at"`
				Out bool   `json:"out"`
			} `json:"marks"`
		} `json:"renewal"`
	} `json:"renewals"`
	Rings []struct {
		Name  string        `json:"name"`
		Start string        `json:"start"`
		Steps []renewalStep `json:"steps"`
	} `json:"rings"`
	Orders []struct {
		Name     string `json:"name"`
		Start    string `json:"start"`
		Renewals []struct {
			Note string   `json:"note"`
			Keys []string `json:"keys"`
		} `json:"renewals"`
		Now uint64 `json:"now"`
		At  []struct {
			Now    uint64       `json:"now"`
			Expect renewalState `json:"expect"`
		} `json:"at"`
		Excluded []struct {
			ID     string `json:"id"`
			Expect bool   `json:"expect"`
		} `json:"excluded"`
		Kept []string `json:"kept"`
	} `json:"orders"`
}

func loadRenewalVectors(t *testing.T) renewalVectors {
	t.Helper()
	var v renewalVectors
	readJSON(t, "../spec/vectors/renewal.json", &v)
	return v
}

func expected[T any](t *testing.T, raw json.RawMessage) T {
	t.Helper()
	var v T
	if err := json.Unmarshal(raw, &v); err != nil {
		t.Fatal(err)
	}
	return v
}

func classicSigner(t *testing.T, seed []byte) RenewalSigner {
	t.Helper()
	root, err := NewRootKey(seed, ProfileClassic)
	if err != nil {
		t.Fatal(err)
	}
	return RenewalSigner{Root: root}
}

func sameState(got KeysNow, want renewalState) bool {
	if got.Active != want.Active || !slices.Equal(got.Accept, want.Accept) || (got.Next == nil) != (want.Next == nil) {
		return false
	}
	return got.Next == nil || (got.Next.Key == want.Next.Key && got.Next.From == want.Next.From)
}

func ringNotes(r *KeyRing) []string {
	out := []string{}
	for _, x := range r.Renewals {
		out = append(out, hex.EncodeToString(x.Entry.Note))
	}
	return out
}

func anySigner(Renewal, RenewalEntry) bool { return true }

func unhexAll(t *testing.T, list []string) [][]byte {
	t.Helper()
	var out [][]byte
	for _, s := range list {
		out = append(out, unhexT(t, s))
	}
	return out
}

func mustMakeRenewal(t *testing.T, r *KeyRing, s RenewalSigner, now uint64, c RenewalChange, key string) (RenewalEntry, string) {
	t.Helper()
	e, k, err := MakeRenewal(r, s, now, c, key)
	if err != nil {
		t.Fatal(err)
	}
	return e, k
}

func mustEncodeRing(t *testing.T, r *KeyRing) []byte {
	t.Helper()
	b, err := EncodeKeyRing(r)
	if err != nil {
		t.Fatal(err)
	}
	return b
}

func TestRenewalIDs(t *testing.T) {
	v := loadRenewalVectors(t)
	if len(v.KeyIDs) == 0 || len(v.Marks) == 0 {
		t.Fatal("no vectors")
	}
	for _, c := range v.KeyIDs {
		eq(t, c.AppKey, AppKeyID(c.AppKey), c.ID)
	}
	for _, c := range v.Marks {
		eq(t, c.ID, RenewalMarkOf(unhexT(t, c.ID)), c.Who)
	}
}

func TestRenewalVectors(t *testing.T) {
	v := loadRenewalVectors(t)
	if len(v.Renewals) != 51 {
		t.Fatalf("%d renewals", len(v.Renewals))
	}
	for _, c := range v.Renewals {
		got, err := VerifyRenewal(RenewalEntry{Note: unhexT(t, c.Note)})
		if (err == nil) != c.Valid {
			t.Errorf("%s: %v", c.Name, err)
			continue
		}
		if err != nil {
			if !errors.Is(err, ErrRenewal) {
				t.Errorf("%s: %v", c.Name, err)
			}
			continue
		}
		want := Renewal{Signer: unhexT(t, c.Renewal.Signer), At: c.Renewal.At}
		for _, k := range c.Renewal.Keys {
			want.Keys = append(want.Keys, RenewalKey{ID: unhexT(t, k.ID), Seq: k.Seq, From: k.From})
		}
		for _, m := range c.Renewal.Marks {
			want.Marks = append(want.Marks, RenewalMark{Who: unhexT(t, m.Who), At: m.At, Out: m.Out})
		}
		if !reflect.DeepEqual(got, want) {
			t.Errorf("%s: %+v, expected %+v", c.Name, got, want)
		}
	}
}

func TestRenewalVectorsPQ(t *testing.T) {
	var v struct {
		Cases []struct {
			Name      string `json:"name"`
			Note      string `json:"note"`
			RootPQKey string `json:"rootPqKey"`
			Valid     bool   `json:"valid"`
		} `json:"cases"`
	}
	readJSON(t, "../spec/vectors/renewal-pq.json", &v)
	if len(v.Cases) != 17 {
		t.Fatalf("%d cases", len(v.Cases))
	}
	for _, c := range v.Cases {
		if _, err := VerifyRenewal(RenewalEntry{Note: unhexT(t, c.Note), RootPQKey: unhexOrNil(t, c.RootPQKey)}); (err == nil) != c.Valid {
			t.Errorf("%s: %v", c.Name, err)
		}
	}
}

func TestRingVectors(t *testing.T) {
	v := loadRenewalVectors(t)
	if len(v.Rings) != 55 {
		t.Fatalf("%d rings", len(v.Rings))
	}
	for _, c := range v.Rings {
		r := CreateKeyRing(c.Start)
		for i, s := range c.Steps {
			runRingStep(t, r, c.Start, s, func(format string, args ...any) {
				t.Helper()
				t.Errorf("%s, step %d: "+format, append([]any{c.Name, i}, args...)...)
			})
		}
	}
}

func runRingStep(t *testing.T, r *KeyRing, start string, s renewalStep, wrong func(string, ...any)) {
	t.Helper()
	switch {
	case s.Take != nil:
		want := expected[string](t, s.Expect)
		if got := TakeRenewal(r, RenewalEntry{Note: unhexT(t, *s.Take)}, s.Keys, s.Now, func(Renewal, RenewalEntry) bool { return s.Trusted }); got != want {
			wrong("take: %s, expected %s", got, want)
		}
		if got := ringNotes(r); !slices.Equal(got, s.Kept) {
			wrong("kept: %v, expected %v", got, s.Kept)
		}
	case s.Make != nil:
		c := RenewalChange{Fast: s.Fast, Out: unhexAll(t, s.Out), Back: unhexAll(t, s.Back)}
		e, _ := mustMakeRenewal(t, r, classicSigner(t, unhexT(t, s.Seed)), s.Now, c, *s.Make)
		if got := hex.EncodeToString(e.Note); got != expected[string](t, s.Expect) {
			wrong("make: %s", got)
		}
	case s.Resign != nil:
		e, err := ResignRenewal(r, classicSigner(t, unhexT(t, *s.Resign)), s.Now)
		if got := hex.EncodeToString(e.Note); err != nil || got != expected[string](t, s.Expect) {
			wrong("resign: %s, %v", got, err)
		}
	case s.At != nil:
		want := expected[renewalState](t, s.Expect)
		if got := RingAt(r, *s.At); !sameState(got, want) {
			wrong("at %d: %+v, expected %+v", *s.At, got, want)
		}
	case s.Excluded != nil:
		if got := IsExcluded(r, unhexT(t, *s.Excluded)); got != expected[bool](t, s.Expect) {
			wrong("excluded: %v", got)
		}
	case s.File != nil:
		if got := hex.EncodeToString(mustEncodeRing(t, r)); got != *s.File {
			wrong("file: %s, expected %s", got, *s.File)
		}
		again, err := DecodeKeyRing(unhexT(t, *s.File), start)
		if err != nil {
			wrong("file: %v", err)
		} else if got := hex.EncodeToString(mustEncodeRing(t, again)); got != *s.File {
			wrong("file read and written: %s, expected %s", got, *s.File)
		}
	default:
		wrong("unknown step")
	}
}

func permutations[T any](a []T) [][]T {
	if len(a) < 2 {
		return [][]T{a}
	}
	var out [][]T
	for i, x := range a {
		for _, p := range permutations(append(slices.Clone(a[:i]), a[i+1:]...)) {
			out = append(out, append([]T{x}, p...))
		}
	}
	return out
}

// The order in which renewals arrive changes nothing.
func TestRingVectorsEveryOrder(t *testing.T) {
	v := loadRenewalVectors(t)
	if len(v.Orders) != 3 {
		t.Fatalf("%d sets", len(v.Orders))
	}
	for _, c := range v.Orders {
		for n, p := range permutations(c.Renewals) {
			r := CreateKeyRing(c.Start)
			for range p {
				for _, x := range p {
					TakeRenewal(r, RenewalEntry{Note: unhexT(t, x.Note)}, x.Keys, c.Now, anySigner)
				}
			}
			for _, e := range c.At {
				if got := RingAt(r, e.Now); !sameState(got, e.Expect) {
					t.Errorf("%s, order %d, at %d: %+v", c.Name, n, e.Now, got)
				}
			}
			for _, e := range c.Excluded {
				if IsExcluded(r, unhexT(t, e.ID)) != e.Expect {
					t.Errorf("%s, order %d: excluded %s", c.Name, n, e.ID)
				}
			}
			if got := ringNotes(r); !slices.Equal(got, c.Kept) {
				t.Errorf("%s, order %d: kept %v", c.Name, n, got)
			}
		}
	}
}

// A pq root and a peer of profile pq sign; what travels with it.
func TestRenewalSignersPQ(t *testing.T) {
	root, err := NewRootKey(seedOf(1), ProfilePQ)
	if err != nil {
		t.Fatal(err)
	}
	id, err := NewIdentity(seedOf(2), ProfilePQ)
	if err != nil {
		t.Fatal(err)
	}
	peer := []byte(id.PeerID)
	// as it arrives at another node
	over := func(e RenewalEntry) RenewalEntry {
		t.Helper()
		b, err := EncodeValue(RenewalEntryValue(e))
		if err != nil {
			t.Fatal(err)
		}
		v, err := DecodeValue(b)
		if err != nil {
			t.Fatal(err)
		}
		got, ok := RenewalEntryFromValue(v)
		if !ok || !reflect.DeepEqual(got, e) {
			t.Fatalf("entry changed on its way: %v", ok)
		}
		return got
	}
	r := CreateKeyRing("start")
	a, aKey := mustMakeRenewal(t, r, RenewalSigner{Root: root}, renewNow, RenewalChange{Out: [][]byte{peer, root.ID}}, "")
	if !regexp.MustCompile(`^[a-z2-7]{26}$`).MatchString(aKey) {
		t.Errorf("new key has the wrong form (%d characters)", len(aKey))
	}
	if got := TakeRenewal(r, RenewalEntry{Note: a.Note}, []string{aKey}, renewNow, anySigner); got != "invalid" {
		t.Errorf("without the ML-DSA key: %s", got)
	}
	junk := &TokenBundle{Token: []byte{1, 2}}
	if got := TakeRenewal(r, RenewalEntry{Note: a.Note, Token: junk, RootPQKey: a.RootPQKey}, []string{aKey}, renewNow, anySigner); got != "invalid" {
		t.Errorf("a pq root with a token: %s", got)
	}
	if got := TakeRenewal(r, over(a), []string{aKey}, renewNow, anySigner); got != "ok" {
		t.Errorf("pq root: %s", got)
	}
	if !IsExcluded(r, peer) || !IsExcluded(r, root.ID) {
		t.Error("not excluded")
	}
	token := &TokenBundle{Token: []byte{1, 2}, Seal: []byte{3}, RootPQKey: []byte{4}}
	b, bKey := mustMakeRenewal(t, r, RenewalSigner{Identity: &id, Token: token}, renewNow+1, RenewalChange{}, "")
	for _, key := range [][]byte{{}, {1}, root.PQKey} {
		if got := TakeRenewal(r, RenewalEntry{Note: b.Note, Token: b.Token, RootPQKey: key}, []string{bKey}, renewNow+1, anySigner); got != "invalid" {
			t.Errorf("a peer with an ML-DSA key of %d bytes: %s", len(key), got)
		}
	}
	var asked []byte
	if got := TakeRenewal(r, over(b), []string{bKey}, renewNow+1, func(x Renewal, e RenewalEntry) bool { asked = x.Signer; return e.Token != nil }); got != "ok" {
		t.Errorf("peer: %s", got)
	}
	if !bytes.Equal(asked, peer) {
		t.Errorf("asked for %x", asked)
	}
	for i, bad := range []any{nil, []any{}, []any{a.Note}, []any{a.Note, nil}, []any{a.Note, []any{}, nil}, []any{a.Note, nil, uint64(1)}, []any{"x", nil, nil}, []any{a.Note, nil, nil, nil}} {
		if _, ok := RenewalEntryFromValue(bad); ok {
			t.Errorf("entry %d accepted", i)
		}
	}
	if _, _, err := MakeRenewal(r, RenewalSigner{}, renewNow, RenewalChange{}, ""); err == nil {
		t.Error("signed by nobody")
	}
}

// Signatures and ML-DSA keys of another length are invalid, nothing worse.
func TestRenewalOddLengthsPQ(t *testing.T) {
	root, err := NewRootKey(seedOf(1), ProfilePQ)
	if err != nil {
		t.Fatal(err)
	}
	e, _ := mustMakeRenewal(t, CreateKeyRing("start"), RenewalSigner{Root: root}, renewNow, RenewalChange{}, "")
	for i := range 2 {
		for _, n := range []int{0, 5, 63, 65, 3308, 3310} {
			v, err := DecodeValue(e.Note)
			if err != nil {
				t.Fatal(err)
			}
			v.([]any)[3].([]any)[i].([]any)[2] = make([]byte, n)
			note, err := EncodeValue(v)
			if err != nil {
				t.Fatal(err)
			}
			if _, err := VerifyRenewal(RenewalEntry{Note: note, RootPQKey: root.PQKey}); err == nil {
				t.Errorf("signature %d with %d bytes accepted", i, n)
			}
		}
	}
	for _, key := range [][]byte{nil, {}, {1}, root.PQKey[1:], append(slices.Clone(root.PQKey), 0)} {
		if _, err := VerifyRenewal(RenewalEntry{Note: e.Note, RootPQKey: key}); err == nil {
			t.Errorf("ML-DSA key with %d bytes accepted", len(key))
		}
	}
}

// A changed byte anywhere makes a renewal invalid.
func TestRenewalChangedByte(t *testing.T) {
	e, _ := mustMakeRenewal(t, CreateKeyRing("start"), classicSigner(t, seedOf(7)), renewNow, RenewalChange{Out: [][]byte{{1}}}, "")
	if _, err := VerifyRenewal(e); err != nil {
		t.Fatal(err)
	}
	for i := range e.Note {
		other := slices.Clone(e.Note)
		other[i] ^= 1 << (i % 8)
		if _, err := VerifyRenewal(RenewalEntry{Note: other}); err == nil {
			t.Errorf("byte %d changed: accepted", i)
		}
	}
}

// What only Go has to watch: numbers beyond 2^53 - 1, differences that wrap, keys that are not text.
func TestRenewalNumbersAndText(t *testing.T) {
	s := classicSigner(t, seedOf(7))
	id := AppKeyID("one")
	for name, x := range map[string]Renewal{
		"at beyond 2^53 - 1":   {At: maxSafeInt + 1, Keys: []RenewalKey{{ID: id}}},
		"from beyond 2^53 - 1": {At: maxSafeInt, Keys: []RenewalKey{{ID: id, Seq: maxSafeInt, From: maxSafeInt + 1}}},
		"from before seq":      {At: 10, Keys: []RenewalKey{{ID: id, Seq: 10, From: 9}}},
		"from far before seq":  {At: renewNow, Keys: []RenewalKey{{ID: id, Seq: renewNow}}},
	} {
		if _, err := SignRenewal(s, x); !errors.Is(err, ErrRenewal) {
			t.Errorf("%s: %v", name, err)
		}
	}
	bad := "\xff\xfe"
	r := CreateKeyRing("start")
	e, _ := mustMakeRenewal(t, r, s, renewNow, RenewalChange{}, bad)
	if got := TakeRenewal(r, e, []string{bad}, renewNow, anySigner); got != "key" {
		t.Errorf("a key that is not UTF-8: %s", got)
	}
}

// renewals.key: written and read, readable only for the user.
func TestKeyRingFile(t *testing.T) {
	file := filepath.Join(t.TempDir(), RenewalsFile)
	load := func(start string) *KeyRing {
		t.Helper()
		r, err := LoadKeyRing(file, start)
		if err != nil {
			t.Fatal(err)
		}
		return r
	}
	if got := load("start"); !reflect.DeepEqual(got, CreateKeyRing("start")) {
		t.Errorf("missing: %+v", got)
	}
	r := CreateKeyRing("start")
	// without renewals: with another appKey in the settings nothing of the old network stays
	if err := SaveKeyRing(file, r); err != nil {
		t.Fatal(err)
	}
	for _, start := range []string{"start", "other"} {
		if got := load(start); !reflect.DeepEqual(got, CreateKeyRing(start)) {
			t.Errorf("no renewals, start key %s: %+v", start, got)
		}
	}
	e, key := mustMakeRenewal(t, r, classicSigner(t, seedOf(7)), renewNow, RenewalChange{}, "")
	if got := TakeRenewal(r, e, []string{key}, renewNow, anySigner); got != "ok" {
		t.Fatal(got)
	}
	// left behind by somebody, readable for all
	if err := os.WriteFile(file+".tmp", []byte("old"), 0o644); err != nil {
		t.Fatal(err)
	}
	if err := SaveKeyRing(file, r); err != nil {
		t.Fatal(err)
	}
	if info, err := os.Stat(file); err != nil || (runtime.GOOS != "windows" && info.Mode().Perm() != 0o600) {
		t.Errorf("%v, %v", info, err)
	}
	if _, err := os.Stat(file + ".tmp"); !errors.Is(err, os.ErrNotExist) {
		t.Errorf("temporary file: %v", err)
	}
	later := uint64(renewNow + 8*86_400_000)
	if got, want := RingAt(load("start"), later), RingAt(r, later); !reflect.DeepEqual(got, want) || got.Active != key {
		t.Error("another ring after reading")
	}
	// invited later: the appKey of the settings is already the new one
	if got := RingAt(load(key), later); got.Active != key {
		t.Error("start is the new key: another one is active")
	}
	// the appKey was replaced by hand: another network, the renewals do not count
	if got := load("other"); !reflect.DeepEqual(got, CreateKeyRing("other")) {
		t.Error("the renewals of another network count")
	}
}

// A broken renewals.key is an error, not a ring without renewals.
func TestKeyRingFileBroken(t *testing.T) {
	file := filepath.Join(t.TempDir(), RenewalsFile)
	r := CreateKeyRing("start")
	e, key := mustMakeRenewal(t, r, classicSigner(t, seedOf(7)), renewNow, RenewalChange{}, "")
	if got := TakeRenewal(r, e, []string{key}, renewNow, anySigner); got != "ok" {
		t.Fatal(got)
	}
	whole := mustEncodeRing(t, r)
	id, entry := AppKeyID("start"), RenewalEntryValue(e)
	encoded := func(v ...any) []byte {
		t.Helper()
		b, err := EncodeValue(v)
		if err != nil {
			t.Fatal(err)
		}
		return b
	}
	for name, b := range map[string][]byte{
		"empty":                          {},
		"cut":                            whole[:len(whole)-1],
		"another version":                encoded(2, id, []any{}, []any{}),
		"no ID":                          encoded(1, nil, []any{}, []any{}),
		"renewal with a wrong signature": encoded(1, id, []any{[]any{[]byte{1, 2}, nil, nil}}, []any{}),
		"the newest key is missing":      encoded(1, id, []any{entry}, []any{"start"}),
		"a key is not text":              encoded(1, id, []any{entry}, []any{key, 1}),
		"too many renewals":              encoded(1, id, slices.Repeat([]any{entry}, 17), []any{key}),
		"a key is not UTF-8":             []byte(strings.Replace(string(whole), key, "\xff"+key[1:], 1)),
	} {
		if err := os.WriteFile(file, b, 0o600); err != nil {
			t.Fatal(err)
		}
		if got, err := LoadKeyRing(file, "start"); !errors.Is(err, ErrRenewalsFile) || got != nil {
			t.Errorf("%s: %v", name, err)
		}
	}
	if err := os.WriteFile(file, whole, 0o600); err != nil {
		t.Fatal(err)
	}
	if _, err := LoadKeyRing(file, "start"); err != nil {
		t.Errorf("whole: %v", err)
	}
}
