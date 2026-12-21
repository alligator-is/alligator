package wire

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
		Bis          uint64 `json:"bis"`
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
	readJSON(t, "../vectors/revocation.json", &v)
	for _, c := range v.Cases {
		r, err := VerifyRevocation(unhexT(t, c.Entry), unhexT(t, v.Roots[c.Root].RootID), unhexOrNil(t, c.RootPQKey))
		if (err == nil) != c.Valid {
			t.Errorf("%s: %v", c.Name, err)
			continue
		}
		if err == nil && (r.Seq != c.Seq || hex.EncodeToString(r.RevocationID) != c.RevocationID || r.Bis != c.Bis) {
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
				t.Errorf("Schritt %d gapless: %d, erwartet %v", i, got, st["gapless"])
			}
		case st["add"] != nil:
			if got, _ := AddRevocation(s, unhexT(t, v.Store.Entries[st["add"].(string)]), now); got != st["expect"] {
				t.Errorf("Schritt %d add %v: %s, erwartet %v", i, st["add"], got, st["expect"])
			}
		case st["prune"] != nil:
			at, _ := time.Parse(time.RFC3339, st["prune"].(string))
			if got := PruneRevocations(s, at); float64(got) != st["expect"] {
				t.Errorf("Schritt %d prune: %d", i, got)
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
				t.Errorf("Schritt %d since %v: %v %d %v, erwartet %v", i, st["since"], got, maxSeq, known, want)
			}
		}
	}
}

// encodeSeqs nur für den Vergleich im Test.
func encodeSeqs(q []uint64) []byte {
	b, _ := EncodeValue(q)
	return b
}

func TestRevocationStore(t *testing.T) {
	var v revocationVectors
	readJSON(t, "../vectors/revocation.json", &v)
	roots := []RevocationRootConfig{{RootID: unhexT(t, v.Store.Root)}}
	s, _ := NewRevocationStore(roots, "", 0, time.Now())
	runRevocationSteps(t, v, s)
	// auf der Platte: geladen und wieder geprüft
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

// Ein gespeicherter pq-Widerruf überlebt den Neustart nur mit dem ML-DSA-Schlüssel des
// Roots; der kommt aus roots/<root-id>.pq (11.4) oder wird gelernt und dort gespeichert.
func TestRevocationPQKeyFile(t *testing.T) {
	var v revocationVectors
	readJSON(t, "../vectors/revocation.json", &v)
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
		t.Fatal("ohne Schlüssel:", r)
	}
	if ids := LearnRootPQKeys(s, func([]byte) []byte { return key }); len(ids) != 0 {
		t.Fatal(ids)
	}
	if r, _ := AddRevocation(s, entry, time.Now()); r != "ok" {
		t.Fatal("mit Schlüssel:", r)
	}
	got := LoadRootPQKeys(keys, [][]byte{id})
	if !bytes.Equal(got[string(id)], key) {
		t.Fatal("Schlüssel nicht gespeichert")
	}
	with, _ := NewRevocationStore([]RevocationRootConfig{{RootID: id, RootPQKey: got[string(id)]}}, dir, 0, time.Now())
	if len(RevokedIDs(with)) != 1 {
		t.Fatal(len(RevokedIDs(with)))
	}
	// ohne Schlüssel: Einträge warten, die Datei bleibt, wie sie ist; mit dem Schlüssel
	// kommen sie heraus (für den Authorizer)
	before, _ := os.ReadFile(filepath.Join(dir, hex.EncodeToString(id)))
	without, _ := NewRevocationStore([]RevocationRootConfig{{RootID: id}}, dir, 0, time.Now())
	PruneRevocations(without, time.Now())
	if r, _ := AddRevocation(without, entry, time.Now()); len(RevokedIDs(without)) != 0 || r != "root" {
		t.Fatal(len(RevokedIDs(without)), r)
	}
	if after, _ := os.ReadFile(filepath.Join(dir, hex.EncodeToString(id))); !bytes.Equal(before, after) {
		t.Fatal("Datei geändert")
	}
	if ids := LearnRootPQKeys(without, func([]byte) []byte { return key }); len(ids) != 1 || len(RevokedIDs(without)) != 1 {
		t.Fatal(len(ids))
	}
	// falscher Schlüssel in der Datei: übergangen
	if err := os.WriteFile(filepath.Join(keys, hex.EncodeToString(id)+".pq"), key[:100], 0o600); err != nil {
		t.Fatal(err)
	}
	if len(LoadRootPQKeys(keys, [][]byte{id})) != 0 {
		t.Fatal("kaputte Datei angenommen")
	}
}

// signRevocationClassic baut einen Eintrag wie js/src/roots.ts (nur für Tests).
func signRevocationClassic(t *testing.T, seed []byte, seq uint64, id []byte, bis uint64) []byte {
	rootID, _, _ := OwnRootID(seed, ProfileClassic)
	payload, _ := EncodeValue([]any{rootID, seq, id, bis})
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
	sc, err := DialHello(ctx, "tcp", n.addr, hc, Hello{ManifestHash: svc.ManifestHash, TokenRefs: TokenRefsOf([]TokenBundle{tok})})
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
			t.Fatal("nicht innerhalb des Intervalls abgelehnt:", err)
		}
		time.Sleep(50 * time.Millisecond)
	}
	// Nach der Frist (600 ms) bleibt die Verbindung offen: weiter 403, nicht getrennt (8.10).
	time.Sleep(700 * time.Millisecond)
	if _, err := InvokeName(ctx, c, "echo", []any{"c"}); code(err) != CodeForbidden {
		t.Fatal("nach der Frist:", err)
	}
	// $revocations direkt: Antwort, unbekannter Root, falsche Argumente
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
