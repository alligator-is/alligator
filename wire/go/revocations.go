package wire

// Widerrufe verteilen (SPEC 8.8; PLANUNG 3.5): Prüfung signierter Einträge, Speicher pro
// Root, Antworten auf $revocations und Abfrage bei der Gegenseite. Gleiches Verhalten wie
// js/src/revocations.ts und rust/src/revocations.rs (vectors/revocation.json).

import (
	"bytes"
	"context"
	"crypto/ed25519"
	"crypto/mldsa"
	"encoding/hex"
	"errors"
	"maps"
	"math"
	"os"
	"path/filepath"
	"slices"
	"sync"
	"time"

	"golang.org/x/crypto/blake2s"
)

const (
	// RevocationPoll: Abfrageintervall pro Root (SPEC 8.8: mindestens alle 15 min).
	RevocationPoll = 15 * time.Minute
	// MaxRevocationsPerPoll: höchstens so viele Einträge nimmt eine Abfrage an.
	MaxRevocationsPerPoll = 10_000
)

var (
	revokeAAD = []byte("alligator-wire/2 revoke")
	hdrEdDSA  = []byte{0xa1, 0x01, 0x27}       // {1: -8}
	hdrMLDSA  = []byte{0xa1, 0x01, 0x38, 0x30} // {1: -49}
	// ErrRevocation: Eintrag ungültig.
	ErrRevocation = errors.New("wire: Widerruf ungültig")
)

// Revocation ist die Payload eines Widerrufs.
type Revocation struct {
	RootID       []byte
	Seq          uint64
	RevocationID []byte
	Bis          uint64
}

// ParseRevocationPayload liest [root-id, seq: uint, revocation-id (64 Byte), bis: uint]
// ohne Signatur; die Codierung muss genau stimmen.
func ParseRevocationPayload(payload []byte) (Revocation, bool) {
	v, err := DecodeValue(payload)
	a, ok := v.([]any)
	if err != nil || !ok || len(a) != 4 {
		return Revocation{}, false
	}
	rid, ok1 := a[0].([]byte)
	seq, ok2 := a[1].(uint64)
	id, ok3 := a[2].([]byte)
	bis, ok4 := a[3].(uint64)
	// Grenze wie in JS (Number.MAX_SAFE_INTEGER), damit alle drei gleich entscheiden.
	if !ok1 || !ok2 || !ok3 || !ok4 || len(id) != 64 || seq > 1<<53-1 || bis > 1<<53-1 {
		return Revocation{}, false
	}
	return Revocation{RootID: rid, Seq: seq, RevocationID: id, Bis: bis}, true
}

func emptyMap(v any) bool {
	m, ok := v.(map[any]any)
	return ok && len(m) == 0
}

func revocationParts(entry []byte) ([]any, Revocation, bool) {
	v, err := DecodeValue(entry)
	a, ok := v.([]any)
	if err != nil || !ok || len(a) != 4 || !emptyMap(a[1]) {
		return nil, Revocation{}, false
	}
	payload, ok := a[2].([]byte)
	if !ok {
		return nil, Revocation{}, false
	}
	r, ok := ParseRevocationPayload(payload)
	return a, r, ok
}

// VerifyRevocation prüft einen Eintrag gegen die Root-ID (im Profil pq mit dem
// ML-DSA-Schlüssel des Roots), streng nach 8.8.
func VerifyRevocation(entry, rootID, rootPQKey []byte) (Revocation, error) {
	a, r, ok := revocationParts(entry)
	pq := RootIDProfile(rootID) == "pq"
	if !ok || !bytes.Equal(r.RootID, rootID) || (pq && len(rootID) != PeerIDLenPQ) || (!pq && len(rootID) != 34) {
		return Revocation{}, ErrRevocation
	}
	payload := a[2].([]byte)
	ed := ed25519.PublicKey(rootID[len(rootID)-32:])
	if RootIDProfile(rootID) == "pq" {
		ed = ed25519.PublicKey(rootID[4:36])
	}
	if RootIDProfile(rootID) == "classic" {
		prot, ok1 := a[0].([]byte)
		sig, ok2 := a[3].([]byte)
		if !ok1 || !ok2 || !bytes.Equal(prot, hdrEdDSA) {
			return Revocation{}, ErrRevocation
		}
		tbs, err := EncodeValue([]any{"Signature1", prot, revokeAAD, payload})
		if err != nil || !ed25519.Verify(ed, tbs, sig) {
			return Revocation{}, ErrRevocation
		}
		return r, nil
	}
	if len(rootPQKey) != mldsaPubSize {
		return Revocation{}, ErrRevocation
	}
	if h := blake2s.Sum256(rootPQKey); !bytes.Equal(h[:], rootID[36:]) {
		return Revocation{}, ErrRevocation
	}
	body, ok1 := a[0].([]byte)
	sigs, ok2 := a[3].([]any)
	if !ok1 || len(body) != 0 || !ok2 || len(sigs) != 2 {
		return Revocation{}, ErrRevocation
	}
	sig := func(s any, hdr []byte) ([]byte, []byte, bool) {
		x, ok := s.([]any)
		if !ok || len(x) != 3 || !emptyMap(x[1]) {
			return nil, nil, false
		}
		prot, ok1 := x[0].([]byte)
		sg, ok2 := x[2].([]byte)
		if !ok1 || !ok2 || !bytes.Equal(prot, hdr) {
			return nil, nil, false
		}
		tbs, err := EncodeValue([]any{"Signature", body, prot, revokeAAD, payload})
		return tbs, sg, err == nil
	}
	tbsEd, sigEd, okEd := sig(sigs[0], hdrEdDSA)
	tbsPq, sigPq, okPq := sig(sigs[1], hdrMLDSA)
	if !okEd || !okPq || !ed25519.Verify(ed, tbsEd, sigEd) {
		return Revocation{}, ErrRevocation
	}
	pk, err := mldsa.NewPublicKey(mldsa.MLDSA65(), rootPQKey)
	if err != nil || mldsa.Verify(pk, tbsPq, sigPq, &mldsa.Options{}) != nil {
		return Revocation{}, ErrRevocation
	}
	return r, nil
}

// RevocationRootConfig: ein konfigurierter Root.
type RevocationRootConfig struct {
	RootID    []byte
	RootPQKey []byte
}

type revEntry struct {
	entry []byte
	r     Revocation
}

type revRoot struct {
	id, pqKey []byte
	maxSeq    uint64
	// gapless: höchste seq, bis zu der jede bekannt ist (gespeichert, abgelaufen oder
	// gelöscht); das since der nächsten Abfrage (8.8). seen: bekannte seqs darüber ohne
	// gespeicherten Eintrag.
	gapless  uint64
	seen     map[uint64]bool
	entries  map[uint64]revEntry
	lastPoll time.Time
	polling  bool
	// pending: Einträge aus der Datei eines pq-Roots, solange sein ML-DSA-Schlüssel fehlt
	// (11.4); sie werden geprüft, sobald er bekannt ist. Bis dahin bleibt die Datei, wie sie ist.
	pending        [][]byte
	pendingMax     uint64
	pendingGapless uint64
}

func newRevRoot(r RevocationRootConfig) *revRoot {
	return &revRoot{id: bytes.Clone(r.RootID), pqKey: r.RootPQKey, entries: map[uint64]revEntry{}, seen: map[uint64]bool{}}
}

// advance hebt gapless, so weit die seqs darüber lückenlos bekannt sind.
func (r *revRoot) advance() {
	for {
		q := r.gapless + 1
		_, stored := r.entries[q]
		if !stored && !r.seen[q] {
			return
		}
		delete(r.seen, q)
		r.gapless = q
	}
}

// saw merkt sich eine bekannte seq ohne gespeicherten Eintrag.
func (r *revRoot) saw(q uint64) {
	if q > r.gapless {
		r.seen[q] = true
	}
}

// waitsForKey: pq-Root ohne ML-DSA-Schlüssel; seine Widerrufe lassen sich nicht prüfen.
func (r *revRoot) waitsForKey() bool {
	return r.pqKey == nil && RootIDProfile(r.id) == "pq"
}

// RevocationStore hält Widerrufe pro Root; sicher für mehrere Verbindungen.
type RevocationStore struct {
	mu     sync.Mutex
	dir    string
	pollMs time.Duration
	roots  map[string]*revRoot
	// KeysDir: gelernte ML-DSA-Schlüssel als <root-id hex>.pq dorthin schreiben (11.4);
	// leer = nicht speichern.
	KeysDir string
}

// LoadRootPQKeys liest roots/<root-id hex>.pq für die pq-Roots (11.4). Dateien, die nicht
// zum Hash in der Root-ID passen, werden übergangen.
func LoadRootPQKeys(dir string, roots [][]byte) map[string][]byte {
	out := map[string][]byte{}
	for _, id := range roots {
		if RootIDProfile(id) != "pq" {
			continue
		}
		k, err := os.ReadFile(filepath.Join(dir, hex.EncodeToString(id)+".pq"))
		if err == nil && RootPQKeyMatches(id, k) {
			out[string(id)] = k
		}
	}
	return out
}

// NewRevocationStore legt den Speicher an; mit dir werden vorhandene Dateien geladen und
// geprüft. poll 0 = RevocationPoll.
func NewRevocationStore(roots []RevocationRootConfig, dir string, poll time.Duration, now time.Time) (*RevocationStore, error) {
	if poll <= 0 {
		poll = RevocationPoll
	}
	s := &RevocationStore{dir: dir, pollMs: poll, roots: map[string]*revRoot{}}
	for _, r := range roots {
		s.roots[hex.EncodeToString(r.RootID)] = newRevRoot(r)
	}
	if dir == "" {
		return s, nil
	}
	if err := os.MkdirAll(dir, 0o700); err != nil {
		return nil, err
	}
	for _, root := range s.roots {
		loadRevRoot(dir, root, now)
	}
	return s, nil
}

func loadRevRoot(dir string, root *revRoot, now time.Time) {
	raw, err := os.ReadFile(filepath.Join(dir, hex.EncodeToString(root.id)))
	if err != nil {
		return
	}
	v, err := DecodeValue(raw)
	a, ok := v.([]any)
	// [maxSeq, [* eintrag], gapless]; ohne gapless (ältere Dateien) wird ab 0 nachgeholt
	if err != nil || !ok || (len(a) != 2 && len(a) != 3) {
		return
	}
	maxSeq, ok1 := a[0].(uint64)
	list, ok2 := a[1].([]any)
	if !ok1 || !ok2 {
		return
	}
	var gapless uint64
	if len(a) == 3 {
		if g, ok := a[2].(uint64); ok && g <= maxSeq {
			gapless = g
		}
	}
	if root.waitsForKey() {
		for _, e := range list {
			if b, ok := e.([]byte); ok {
				root.pending = append(root.pending, b)
			}
		}
		root.pendingMax, root.pendingGapless = maxSeq, gapless
		return
	}
	root.maxSeq, root.gapless = maxSeq, gapless
	for _, e := range list {
		if b, ok := e.([]byte); ok {
			addToRoot(root, b, now)
		}
	}
	root.advance()
}

// AddRevocationRoot nimmt einen Root auf (admin.roots.add) und lädt seine Datei, falls
// vorhanden (11.4: Dateien entfernter Roots bleiben liegen). Gibt die gespeicherten
// Revocation-IDs zurück.
func AddRevocationRoot(s *RevocationStore, r RevocationRootConfig, now time.Time) [][]byte {
	s.mu.Lock()
	defer s.mu.Unlock()
	key := hex.EncodeToString(r.RootID)
	if _, ok := s.roots[key]; ok {
		return nil
	}
	root := newRevRoot(r)
	s.roots[key] = root
	if s.dir != "" {
		loadRevRoot(s.dir, root, now)
	}
	var ids [][]byte
	for _, e := range root.entries {
		ids = append(ids, e.r.RevocationID)
	}
	return ids
}

// RemoveRevocationRoot vergisst einen Root (admin.roots.remove); seine Datei bleibt liegen.
func RemoveRevocationRoot(s *RevocationStore, rootID []byte) {
	s.mu.Lock()
	defer s.mu.Unlock()
	delete(s.roots, hex.EncodeToString(rootID))
}

func revExpired(r Revocation, now time.Time) bool {
	return r.Bis != 0 && int64(r.Bis) < now.Unix()
}

func addToRoot(root *revRoot, entry []byte, now time.Time) (string, Revocation) {
	r, err := VerifyRevocation(entry, root.id, root.pqKey)
	if err != nil {
		return "invalid", Revocation{}
	}
	if _, ok := root.entries[r.Seq]; ok {
		return "known", r
	}
	root.maxSeq = max(root.maxSeq, r.Seq)
	if revExpired(r, now) {
		root.saw(r.Seq)
		root.advance()
		return "expired", r
	}
	root.entries[r.Seq] = revEntry{bytes.Clone(entry), r}
	root.advance()
	return "ok", r
}

func (s *RevocationStore) save(root *revRoot) {
	if s.dir == "" || root.waitsForKey() {
		return
	}
	seqs := sortedSeqs(root, 0)
	list := make([]any, len(seqs))
	for i, q := range seqs {
		list[i] = root.entries[q].entry
	}
	raw, err := EncodeValue([]any{root.maxSeq, list, root.gapless})
	if err != nil {
		return
	}
	file := filepath.Join(s.dir, hex.EncodeToString(root.id))
	if os.WriteFile(file+".tmp", raw, 0o600) == nil {
		os.Rename(file+".tmp", file)
	}
}

func sortedSeqs(root *revRoot, since uint64) []uint64 {
	var seqs []uint64
	for q := range root.entries {
		if q > since {
			seqs = append(seqs, q)
		}
	}
	slices.Sort(seqs)
	return seqs
}

// AddRevocation prüft und speichert einen Eintrag: ok, known, expired, root oder invalid.
// Bei ok gehört die Revocation-ID in den Authorizer.
func AddRevocation(s *RevocationStore, entry []byte, now time.Time) (string, Revocation) {
	_, p, ok := revocationParts(entry)
	if !ok {
		return "invalid", Revocation{}
	}
	s.mu.Lock()
	defer s.mu.Unlock()
	root := s.roots[hex.EncodeToString(p.RootID)]
	if root == nil || root.waitsForKey() {
		return "root", Revocation{} // ohne ML-DSA-Schlüssel nicht prüfbar (11.4)
	}
	before, beforeGapless := root.maxSeq, root.gapless
	res, r := addToRoot(root, entry, now)
	if res == "ok" || root.maxSeq != before || root.gapless != beforeGapless {
		s.save(root)
	}
	return res, r
}

// RevokedIDs: alle gespeicherten Revocation-IDs (für den Authorizer beim Start).
func RevokedIDs(s *RevocationStore) [][]byte {
	s.mu.Lock()
	defer s.mu.Unlock()
	var out [][]byte
	for _, root := range s.roots {
		for _, e := range root.entries {
			out = append(out, e.r.RevocationID)
		}
	}
	return out
}

// RevocationsSince beantwortet $revocations(root-id, since): Einträge mit seq > since,
// aufsteigend, und die höchste seq. known = false: Root unbekannt (Ergebnis null).
func RevocationsSince(s *RevocationStore, rootID []byte, since uint64) (entries [][]byte, maxSeq uint64, known bool) {
	s.mu.Lock()
	defer s.mu.Unlock()
	root := s.roots[hex.EncodeToString(rootID)]
	if root == nil {
		return nil, 0, false
	}
	for _, q := range sortedSeqs(root, since) {
		entries = append(entries, root.entries[q].entry)
	}
	return entries, root.maxSeq, true
}

// RevocationsGapless: höchste lückenlos bekannte seq eines Roots, das since der nächsten
// Abfrage (8.8); known = false: Root unbekannt.
func RevocationsGapless(s *RevocationStore, rootID []byte) (gapless uint64, known bool) {
	s.mu.Lock()
	defer s.mu.Unlock()
	if root := s.roots[hex.EncodeToString(rootID)]; root != nil {
		return root.gapless, true
	}
	return 0, false
}

// PruneRevocations löscht abgelaufene Einträge (bis vorbei, nicht 0; 8.8, 14.3).
func PruneRevocations(s *RevocationStore, now time.Time) int {
	s.mu.Lock()
	defer s.mu.Unlock()
	n := 0
	for _, root := range s.roots {
		before := len(root.entries)
		for q, e := range root.entries {
			if revExpired(e.r, now) {
				delete(root.entries, q)
				root.saw(q)
			}
		}
		if len(root.entries) != before {
			n += before - len(root.entries)
			s.save(root)
		}
	}
	return n
}

// ---- Aufrufschicht ----

// revocationsAnswer: $revocations(root-id, since) als Stream (kind 2).
func revocationsAnswer(ctx context.Context, c *RPCConn, args []any, out func(any) error) (any, error) {
	rootID, ok1 := []byte(nil), len(args) == 2
	var since uint64
	if ok1 {
		var ok2, ok3 bool
		rootID, ok2 = args[0].([]byte)
		since, ok3 = args[1].(uint64)
		ok1 = ok2 && ok3 && since <= math.MaxInt64
	}
	if !ok1 {
		return nil, NewCallError(CodeBadRequest, "[root-id, since] erwartet")
	}
	entries, maxSeq, known := RevocationsSince(c.cfg.Revocations, rootID, since)
	if !known {
		return nil, nil
	}
	for _, e := range entries {
		if err := out(e); err != nil {
			return nil, err
		}
	}
	return maxSeq, nil
}

// startRevocationPoll fragt beim Start und dann regelmäßig ab (jeder Root wartet höchstens
// etwa ein Intervall, über alle Verbindungen).
func startRevocationPoll(c *RPCConn) {
	s := c.cfg.Revocations
	if s == nil {
		return
	}
	tick := min(max(s.pollMs/4, 50*time.Millisecond), time.Minute)
	go func() {
		PollRevocations(context.Background(), c, false)
		t := time.NewTicker(tick)
		defer t.Stop()
		for {
			select {
			case <-c.done:
				return
			case <-t.C:
				PollRevocations(context.Background(), c, false)
			}
		}
	}()
}

// LearnRootPQKeys übernimmt ML-DSA-65-Schlüssel, die der Speicher noch nicht kennt (Profil
// pq), etwa aus dem Authorizer, der sie mit dem ersten gültigen Token gelernt hat (8.11),
// speichert sie in KeysDir und prüft die wartenden Einträge aus der Datei. Gibt deren
// Revocation-IDs zurück; der Aufrufer gibt sie dem Authorizer.
func LearnRootPQKeys(s *RevocationStore, keyOf func(rootID []byte) []byte) [][]byte {
	s.mu.Lock()
	defer s.mu.Unlock()
	var ids [][]byte
	now := time.Now()
	for _, r := range s.roots {
		if !r.waitsForKey() {
			continue
		}
		k := keyOf(r.id)
		if k == nil || !RootPQKeyMatches(r.id, k) {
			continue
		}
		r.pqKey = k
		if s.KeysDir != "" {
			_ = writeAtomic(filepath.Join(s.KeysDir, hex.EncodeToString(r.id)+".pq"), k)
		}
		r.maxSeq = max(r.maxSeq, r.pendingMax)
		r.gapless = max(r.gapless, r.pendingGapless)
		for _, e := range r.pending {
			if res, rev := addToRoot(r, e, now); res == "ok" {
				ids = append(ids, rev.RevocationID)
			}
		}
		r.pending, r.pendingMax, r.pendingGapless = nil, 0, 0
	}
	return ids
}

// PollRevocations fragt bei der Gegenseite neue Widerrufe ab, für jeden Root, dessen letzte
// Abfrage (über alle Verbindungen) mindestens ein Intervall her ist, oder mit force sofort.
// Neue Einträge kommen in den Speicher und in den Authorizer. Gibt ihre Zahl zurück.
func PollRevocations(ctx context.Context, c *RPCConn, force bool) int {
	s := c.cfg.Revocations
	if s == nil || Closed(c) {
		return 0
	}
	// Gelöschte Einträge (bis vorbei) auch im Authorizer vergessen (8.8)
	before := map[string][]byte{}
	for _, id := range RevokedIDs(s) {
		before[string(id)] = id
	}
	PruneRevocations(s, time.Now())
	for _, id := range RevokedIDs(s) {
		delete(before, string(id))
	}
	if a := c.cfg.Access; a != nil && len(before) > 0 {
		ForgetRevoked(a.Authorizer, slices.Collect(maps.Values(before)))
	}
	var added [][]byte
	if a := c.cfg.Access; a != nil {
		added = LearnRootPQKeys(s, func(id []byte) []byte { return RootPQKeyOf(a.Authorizer, id) })
	}
	s.mu.Lock()
	var roots []*revRoot
	for _, r := range s.roots {
		roots = append(roots, r)
	}
	s.mu.Unlock()
	for _, root := range roots {
		s.mu.Lock()
		now := time.Now()
		if root.polling || (!force && now.Sub(root.lastPoll) < s.pollMs) {
			s.mu.Unlock()
			continue
		}
		root.polling = true
		prev := root.lastPoll
		root.lastPoll = now
		since := root.gapless // ab der höchsten lückenlosen seq: eine Lücke wird so gefüllt
		s.mu.Unlock()
		again := pollRoot(ctx, c, s, root.id, since, &added)
		s.mu.Lock()
		if again {
			root.lastPoll = prev // eine andere Verbindung darf es gleich versuchen
		}
		root.polling = false
		s.mu.Unlock()
	}
	if len(added) > 0 && c.cfg.Access != nil {
		Revoke(c.cfg.Access.Authorizer, added)
	}
	return len(added)
}

// pollRoot liest einen Stream; true, wenn die Abfrage nicht zählt (Fehler, Root unbekannt).
func pollRoot(ctx context.Context, c *RPCConn, s *RevocationStore, rootID []byte, since uint64, added *[][]byte) bool {
	st, err := OpenStream(ctx, c, MethodRevocations, KindOutput, []any{rootID, since})
	if err != nil {
		return code404(err)
	}
	n := 0
	for v, err := range Items(ctx, st) {
		if err != nil {
			return code404(err)
		}
		if n++; n > MaxRevocationsPerPoll {
			StreamCancel(st)
			return false
		}
		if b, ok := v.([]byte); ok {
			if res, r := AddRevocation(s, b, time.Now()); res == "ok" {
				*added = append(*added, r.RevocationID)
			}
		}
	}
	res, err := StreamResult(ctx, st)
	if err != nil {
		return code404(err)
	}
	return res == nil
}

// code404: 404 heißt „bietet $revocations nicht an“ und zählt als Abfrage.
func code404(err error) bool {
	var ce *CallError
	return !(errors.As(err, &ce) && ce.Code == CodeNotFound)
}
