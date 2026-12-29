package alligator

import (
	"bytes"
	"context"
	"crypto/ed25519"
	"encoding/hex"
	"os"
	"path/filepath"
	"testing"
	"time"

	"github.com/eclipse-biscuit/biscuit-go/v2"
)

type revocationVectors struct {
	Roots map[string]struct {
		RootID    string `json:"rootId"`
		RootPQKey string `json:"rootPqKey"`
	} `json:"roots"`
	Cases []struct {
		Name         string `json:"name"`
		Root         string `json:"root"`
		Entry        string `json:"entry"`
		RootPQKey    string `json:"rootPqKey"`
		Valid        bool   `json:"valid"`
		Seq          uint64 `json:"seq"`
		RevocationID string `json:"revocationId"`
		Until        uint64 `json:"until"`
	} `json:"cases"`
	Store struct {
		Root    string            `json:"root"`
		Now     string            `json:"now"`
		Entries map[string]string `json:"entries"`
		Steps   []map[string]any  `json:"steps"`
	} `json:"store"`
}

func TestRevocationVectors(t *testing.T) {
	var v revocationVectors
	readJSON(t, "../spec/vectors/revocation.json", &v)
	for _, c := range v.Cases {
		r, err := VerifyRevocation(unhexT(t, c.Entry), unhexT(t, v.Roots[c.Root].RootID), unhexOrNil(t, c.RootPQKey))
		if (err == nil) != c.Valid {
			t.Errorf("%s: %v", c.Name, err)
			continue
		}
		if err == nil && (r.Seq != c.Seq || hex.EncodeToString(r.RevocationID) != c.RevocationID || r.Until != c.Until) {
			t.Errorf("%s: %+v", c.Name, r)
		}
	}
}

func runRevocationSteps(t *testing.T, v revocationVectors, s *RevocationStore) {
	now, _ := time.Parse(time.RFC3339, v.Store.Now)
	root := unhexT(t, v.Store.Root)
	seqs := func(entries [][]byte) []uint64 {
		out := []uint64{}
		for _, e := range entries {
			r, err := VerifyRevocation(e, root, nil)
			if err != nil {
				t.Fatal(err)
			}
			out = append(out, r.Seq)
		}
		return out
	}
	for i, st := range v.Store.Steps {
		switch {
		case st["gapless"] != nil:
			if got, _ := RevocationsGapless(s, root); float64(got) != st["gapless"] {
				t.Errorf("step %d gapless: %d, expected %v", i, got, st["gapless"])
			}
		case st["add"] != nil:
			if got, _ := AddRevocation(s, unhexT(t, v.Store.Entries[st["add"].(string)]), now); got != st["expect"] {
				t.Errorf("step %d add %v: %s, expected %v", i, st["add"], got, st["expect"])
			}
		case st["prune"] != nil:
			at, _ := time.Parse(time.RFC3339, st["prune"].(string))
			if got := PruneRevocations(s, at); float64(got) != st["expect"] {
				t.Errorf("step %d prune: %d", i, got)
			}
		default:
			r := root
			if st["sinceRoot"] != nil {
				r = unhexT(t, st["sinceRoot"].(string))
			}
			entries, maxSeq, known := RevocationsSince(s, r, uint64(st["since"].(float64)))
			want := st["expect"].(map[string]any)
			wantSeqs := []uint64{}
			for _, q := range want["seqs"].([]any) {
				wantSeqs = append(wantSeqs, uint64(q.(float64)))
			}
			got := seqs(entries)
			okMax := (want["maxSeq"] == nil && !known) || (known && want["maxSeq"] == float64(maxSeq))
			if !okMax || len(got) != len(wantSeqs) || (len(got) > 0 && hex.EncodeToString(encodeSeqs(got)) != hex.EncodeToString(encodeSeqs(wantSeqs))) {
				t.Errorf("step %d since %v: %v %d %v, expected %v", i, st["since"], got, maxSeq, known, want)
			}
		}
	}
}

// encodeSeqs only for the comparison in the test.
func encodeSeqs(q []uint64) []byte {
	b, _ := EncodeValue(q)
	return b
}

func TestRevocationStore(t *testing.T) {
	var v revocationVectors
	readJSON(t, "../spec/vectors/revocation.json", &v)
	roots := []RevocationRootConfig{{RootID: unhexT(t, v.Store.Root)}}
	s, _ := NewRevocationStore(roots, "", 0, time.Now())
	runRevocationSteps(t, v, s)
	// on disk: loaded and checked again
	dir := t.TempDir()
	d, _ := NewRevocationStore(roots, dir, 0, time.Now())
	runRevocationSteps(t, v, d)
	if files, _ := os.ReadDir(dir); len(files) != 1 || files[0].Name() != v.Store.Root {
		t.Fatal(files)
	}
	now, _ := time.Parse(time.RFC3339, v.Store.Now)
	d2, _ := NewRevocationStore(roots, dir, 0, now)
	if _, maxSeq, _ := RevocationsSince(d2, roots[0].RootID, 0); maxSeq != 5 || len(RevokedIDs(d2)) != 1 {
		t.Fatal(maxSeq, len(RevokedIDs(d2)))
	}
}

// A stored pq revocation survives the restart only with the root's ML-DSA key; it comes
// from roots/<root-id>.pq (11.4) or is learned and stored there.
func TestRevocationPQKeyFile(t *testing.T) {
	var v revocationVectors
	readJSON(t, "../spec/vectors/revocation.json", &v)
	var entry, key []byte
	for _, c := range v.Cases {
		if c.Root == "pq" && c.Valid {
			entry, key = unhexT(t, c.Entry), unhexT(t, c.RootPQKey)
			break
		}
	}
	id := unhexT(t, v.Roots["pq"].RootID)
	dir, keys := t.TempDir(), t.TempDir()
	s, _ := NewRevocationStore([]RevocationRootConfig{{RootID: id}}, dir, 0, time.Now())
	s.KeysDir = keys
	if r, _ := AddRevocation(s, entry, time.Now()); r != "root" {
		t.Fatal("without key:", r)
	}
	if ids := LearnRootPQKeys(s, func([]byte) []byte { return key }); len(ids) != 0 {
		t.Fatal(ids)
	}
	if r, _ := AddRevocation(s, entry, time.Now()); r != "ok" {
		t.Fatal("with key:", r)
	}
	got := LoadRootPQKeys(keys, [][]byte{id})
	if !bytes.Equal(got[string(id)], key) {
		t.Fatal("key not stored")
	}
	with, _ := NewRevocationStore([]RevocationRootConfig{{RootID: id, RootPQKey: got[string(id)]}}, dir, 0, time.Now())
	if len(RevokedIDs(with)) != 1 {
		t.Fatal(len(RevokedIDs(with)))
	}
	// without key: entries wait, the file stays as it is; with the key
	// they come out (for the authorizer)
	before, _ := os.ReadFile(filepath.Join(dir, hex.EncodeToString(id)))
	without, _ := NewRevocationStore([]RevocationRootConfig{{RootID: id}}, dir, 0, time.Now())
	PruneRevocations(without, time.Now())
	if r, _ := AddRevocation(without, entry, time.Now()); len(RevokedIDs(without)) != 0 || r != "root" {
		t.Fatal(len(RevokedIDs(without)), r)
	}
	if after, _ := os.ReadFile(filepath.Join(dir, hex.EncodeToString(id))); !bytes.Equal(before, after) {
		t.Fatal("file changed")
	}
	if ids := LearnRootPQKeys(without, func([]byte) []byte { return key }); len(ids) != 1 || len(RevokedIDs(without)) != 1 {
		t.Fatal(len(ids))
	}
	// admin.roots.add of the known root with its key: taken over at once (no restart)
	again, _ := NewRevocationStore([]RevocationRootConfig{{RootID: id}}, dir, 0, time.Now())
	if ids := AddRevocationRoot(again, RevocationRootConfig{RootID: id}, time.Now()); len(ids) != 0 {
		t.Fatal("without key:", len(ids))
	}
	if ids := AddRevocationRoot(again, RevocationRootConfig{RootID: id, RootPQKey: key}, time.Now()); len(ids) != 1 || len(RevokedIDs(again)) != 1 {
		t.Fatal("with key:", len(ids))
	}
	if r, _ := AddRevocation(again, entry, time.Now()); r != "known" {
		t.Fatal("again:", r)
	}
	// wrong key in the file: skipped
	if err := os.WriteFile(filepath.Join(keys, hex.EncodeToString(id)+".pq"), key[:100], 0o600); err != nil {
		t.Fatal(err)
	}
	if len(LoadRootPQKeys(keys, [][]byte{id})) != 0 {
		t.Fatal("broken file accepted")
	}
}

// signRevocationClassic builds an entry like js/src/roots.ts (only for tests).
func signRevocationClassic(t *testing.T, seed []byte, seq uint64, id []byte, until uint64) []byte {
	rootID, _, _ := OwnRootID(seed, ProfileClassic)
	payload, _ := EncodeValue([]any{rootID, seq, id, until})
	tbs, _ := EncodeValue([]any{"Signature1", hdrEdDSA, revokeAAD, payload})
	sig := ed25519.Sign(ed25519.NewKeyFromSeed(seed), tbs)
	b, err := EncodeValue([]any{hdrEdDSA, map[any]any{}, payload, sig})
	if err != nil {
		t.Fatal(err)
	}
	return b
}

func TestRevocationWithinInterval(t *testing.T) {
	ctx := context.Background()
	rootID, _, _ := OwnRootID(seedOf(7), ProfileClassic)
	roots := []RevocationRootConfig{{RootID: rootID}}
	a := newAccess(t, false, "", 600*time.Millisecond)
	serverStore, _ := NewRevocationStore(roots, "", 300*time.Millisecond, time.Now())
	clientStore, _ := NewRevocationStore(roots, "", time.Hour, time.Now())
	svc := accessService(t)
	n := startNode(t, svc, RPCConfig{Access: a, Revocations: serverStore}, Limits{})
	tok := accessToken(t, clientID(t), "echo")
	hc, _ := cfgs(t)
	sc, err := dialTest(ctx, n, hc, Hello{ManifestHash: svc.ManifestHash, TokenRefs: TokenRefsOf([]TokenBundle{tok})})
	if err != nil {
		t.Fatal(err)
	}
	c := ServeRPC(sc, svc, RPCConfig{Tokens: []TokenBundle{tok}, Revocations: clientStore})
	t.Cleanup(func() { CloseRPC(c) })
	if v, err := InvokeName(ctx, c, "echo", []any{"a"}); err != nil || v != "a" {
		t.Fatal(v, err)
	}
	b, _ := biscuit.Unmarshal(tok.Token)
	entry := signRevocationClassic(t, seedOf(7), 1, b.RevocationIds()[0], uint64(time.Now().Add(24*time.Hour).Unix()))
	if res, _ := AddRevocation(clientStore, entry, time.Now()); res != "ok" {
		t.Fatal(res)
	}
	t0 := time.Now()
	for {
		_, err := InvokeName(ctx, c, "echo", []any{"b"})
		if code(err) == CodeForbidden {
			break
		}
		if time.Since(t0) > 1500*time.Millisecond {
			t.Fatal("not rejected within the interval:", err)
		}
		time.Sleep(50 * time.Millisecond)
	}
	// After the deadline (600 ms) the connection stays open: still 403, not disconnected (8.10).
	time.Sleep(700 * time.Millisecond)
	if _, err := InvokeName(ctx, c, "echo", []any{"c"}); code(err) != CodeForbidden {
		t.Fatal("after the deadline:", err)
	}
	// $revocations directly: answer, unknown root, wrong arguments
	read := func(args []any) ([]any, any, error) {
		st, err := OpenStream(ctx, c, MethodRevocations, KindOutput, args)
		if err != nil {
			return nil, nil, err
		}
		var got []any
		for v, err := range Items(ctx, st) {
			if err != nil {
				return nil, nil, err
			}
			got = append(got, v)
		}
		res, err := StreamResult(ctx, st)
		return got, res, err
	}
	if got, res, err := read([]any{rootID, uint64(0)}); err != nil || len(got) != 1 || res != uint64(1) {
		t.Fatal(got, res, err)
	}
	otherID, _, _ := OwnRootID(seedOf(9), ProfileClassic)
	if got, res, err := read([]any{otherID, uint64(0)}); err != nil || len(got) != 0 || res != nil {
		t.Fatal(got, res, err)
	}
	if _, _, err := read([]any{rootID}); code(err) != CodeBadRequest {
		t.Fatal(err)
	}
}

// A side that does not know a root is asked again only after the interval, also over a new
// connection (8.8, RE9).
func TestRevocationUnknownRootWaits(t *testing.T) {
	rootID, _, _ := OwnRootID(seedOf(7), ProfileClassic)
	otherID, _, _ := OwnRootID(seedOf(9), ProfileClassic)
	svc := accessService(t)
	known, _ := NewRevocationStore([]RevocationRootConfig{{RootID: rootID}}, "", time.Hour, time.Now())
	n := startNode(t, svc, RPCConfig{Revocations: known}, Limits{})
	// looks every 400 ms whether a poll is due
	store, _ := NewRevocationStore([]RevocationRootConfig{{RootID: otherID}}, "", 1600*time.Millisecond, time.Now())
	c := dialNode(t, n, svc, RPCConfig{Revocations: store})
	time.Sleep(150 * time.Millisecond)
	sent := c.sentMessages.Load()
	if sent == 0 {
		t.Fatal("not asked at the start")
	}
	other := dialNode(t, n, svc, RPCConfig{Revocations: store})
	time.Sleep(950 * time.Millisecond)
	if got := c.sentMessages.Load(); got != sent {
		t.Fatal("asked again within the interval:", got-sent)
	}
	if other.sentMessages.Load() != 0 {
		t.Fatal("asked over the other connection: it is the same peer")
	}
	// whichever of the two looks first
	waitFor(t, "asked again after the interval", func() bool { return c.sentMessages.Load()+other.sentMessages.Load() > sent })
}
