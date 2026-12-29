package alligator

// Distributing revocations (SPEC 8.8; PLANUNG 3.5): checking signed entries, store per
// root, answers to $revocations and polling the other side. Same behaviour as
// js/src/revocations.ts and rust/src/revocations.rs (vectors/revocation.json).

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
)

const (
	// RevocationPoll: poll interval per root (SPEC 8.8: at least every 15 min).
	RevocationPoll = 15 * time.Minute
	// RevocationAnswer: the whole answer to one poll of a root has to be there after this time (SPEC
	// 8.8, PLANUNG TK3).
	RevocationAnswer = 30 * time.Second
	// clockSlack: the clock may go back by this much before deleted entries are fetched again (SPEC
	// 8.8, 9.5).
	clockSlack = 5 * time.Minute
	// RevocationPeers: so many different peers have to answer per root and interval: one alone could keep an
	// entry back (SPEC 8.8, PLANUNG RE9).
	RevocationPeers = 3
	// MaxRevocationsPerPoll: a poll accepts at most this many entries, the next one goes on where this one was
	// cut off (SPEC 8.8, 9.2).
	MaxRevocationsPerPoll = 10_000
)

var (
	revokeAAD = []byte("alligator/2 revoke")
	hdrEdDSA  = []byte{0xa1, 0x01, 0x27}       // {1: -8}
	hdrMLDSA  = []byte{0xa1, 0x01, 0x38, 0x30} // {1: -49}
	// ErrRevocation: invalid entry.
	ErrRevocation = errors.New("alligator: invalid revocation")
)

// Revocation is the payload of a revocation.
type Revocation struct {
	RootID       []byte
	Seq          uint64
	RevocationID []byte
	Until        uint64
}

// ParseRevocationPayload reads [root-id, seq: uint, revocation-id (64 bytes), until: uint]
// without signature; the encoding must match exactly.
func ParseRevocationPayload(payload []byte) (Revocation, bool) {
	v, err := DecodeValue(payload)
	a, ok := v.([]any)
	if err != nil || !ok || len(a) != 4 {
		return Revocation{}, false
	}
	rid, ok1 := a[0].([]byte)
	seq, ok2 := a[1].(uint64)
	id, ok3 := a[2].([]byte)
	until, ok4 := a[3].(uint64)
	// Limit as in JS (Number.MAX_SAFE_INTEGER), so that all three decide the same way.
	if !ok1 || !ok2 || !ok3 || !ok4 || len(id) != 64 || seq > 1<<53-1 || until > 1<<53-1 {
		return Revocation{}, false
	}
	return Revocation{RootID: rid, Seq: seq, RevocationID: id, Until: until}, true
}

func emptyMap(v any) bool {
	m, ok := v.(map[any]any)
	return ok && len(m) == 0
}

// coseParts splits the COSE array [protected, {}, payload, signatures].
func coseParts(entry []byte) (prot any, payload []byte, sigs any, ok bool) {
	v, err := DecodeValue(entry)
	a, ok := v.([]any)
	if err != nil || !ok || len(a) != 4 || !emptyMap(a[1]) {
		return nil, nil, nil, false
	}
	payload, ok = a[2].([]byte)
	return a[0], payload, a[3], ok
}

// revocationEntryPayload reads the payload of an entry without checking the signature.
func revocationEntryPayload(entry []byte) (Revocation, bool) {
	_, payload, _, ok := coseParts(entry)
	if !ok {
		return Revocation{}, false
	}
	return ParseRevocationPayload(payload)
}

// verifyCose1 checks a COSE_Sign1 with an Ed25519 key, strictly as in 8.8, and returns the
// payload. The key comes from a checked peer ID or root ID.
func verifyCose1(entry []byte, ed ed25519.PublicKey, aad []byte) ([]byte, bool) {
	p, payload, s, ok := coseParts(entry)
	prot, ok1 := p.([]byte)
	sig, ok2 := s.([]byte)
	if !ok || !ok1 || !ok2 || !bytes.Equal(prot, hdrEdDSA) {
		return nil, false
	}
	tbs, err := EncodeValue([]any{"Signature1", prot, aad, payload})
	if err != nil || !ed25519.Verify(ed, tbs, sig) {
		return nil, false
	}
	return payload, true
}

// verifyRootCose checks what a root signed as a revocation is signed (8.8), with the given
// external_aad; in profile pq with the root's ML-DSA key. Returns the payload.
func verifyRootCose(entry, rootID, aad, rootPQKey []byte) ([]byte, bool) {
	if RootIDProfile(rootID) == "classic" {
		if len(rootID) != PeerIDLenClassic {
			return nil, false
		}
		return verifyCose1(entry, rootIDEd25519(rootID), aad)
	}
	b, payload, s, ok := coseParts(entry)
	body, ok1 := b.([]byte)
	sigs, ok2 := s.([]any)
	if !ok || !ok1 || len(body) != 0 || !ok2 || len(sigs) != 2 || !RootPQKeyMatches(rootID, rootPQKey) {
		return nil, false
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
		tbs, err := EncodeValue([]any{"Signature", body, prot, aad, payload})
		return tbs, sg, err == nil
	}
	tbsEd, sigEd, okEd := sig(sigs[0], hdrEdDSA)
	tbsPq, sigPq, okPq := sig(sigs[1], hdrMLDSA)
	if !okEd || !okPq || !ed25519.Verify(rootIDEd25519(rootID), tbsEd, sigEd) {
		return nil, false
	}
	pk, err := mldsa.NewPublicKey(mldsa.MLDSA65(), rootPQKey)
	if err != nil || mldsa.Verify(pk, tbsPq, sigPq, &mldsa.Options{}) != nil {
		return nil, false
	}
	return payload, true
}

// VerifyRevocation checks an entry against the root ID (in profile pq with the
// root's ML-DSA key), strictly per 8.8.
func VerifyRevocation(entry, rootID, rootPQKey []byte) (Revocation, error) {
	r, ok := revocationEntryPayload(entry)
	if !ok || !bytes.Equal(r.RootID, rootID) {
		return Revocation{}, ErrRevocation
	}
	if _, ok := verifyRootCose(entry, rootID, revokeAAD, rootPQKey); !ok {
		return Revocation{}, ErrRevocation
	}
	return r, nil
}

// RevocationRootConfig: a configured root.
type RevocationRootConfig struct {
	RootID    []byte
	RootPQKey []byte
}

type revEntry struct {
	entry []byte
	r     Revocation
}

// askedPeer: what a poll of a peer has brought. It is not asked again before again (from time.Now, measured
// with its monotonic part). counts: it has answered in full. from: its answer was cut off after this seq, the
// next one begins there (PLANUNG RE12).
type askedPeer struct {
	again  time.Time
	counts bool
	from   uint64
}

type revRoot struct {
	id, pqKey []byte
	maxSeq    uint64
	// gapless: highest seq up to which every one is known (stored, expired or
	// deleted); the since of the next poll (8.8). seen: known seqs above it without
	// a stored entry.
	gapless uint64
	seen    map[uint64]bool
	entries map[uint64]revEntry
	// dropped: the latest time by the own clock (Unix, s) at which an entry was deleted or left out
	// as expired; 0 = never (8.8, PLANUNG TK5).
	dropped uint64
	// asked: who was asked last and what came of it, by peer: a connection is quickly a new one (PLANUNG RE9).
	asked map[PeerID]askedPeer
	// round goes up when everybody is to be asked again: the answer to a poll from before says nothing about that.
	round   uint64
	polling bool
	// pending: entries from the file of a pq root while its ML-DSA key is missing
	// (11.4); they are checked as soon as it is known. Until then the file stays as it is.
	pending        [][]byte
	pendingMax     uint64
	pendingGapless uint64
	// partner: known only through a mandate (8.13), forgotten with the last one (setPartnerRoots).
	partner bool
}

// MaxPartnerRevocations: at most this many entries of a partner are kept (8.13): its list may not fill
// this node. Numbers of expired ones that are remembered count as well (PLANUNG DK36).
const MaxPartnerRevocations = 10_000

func newRevRoot(r RevocationRootConfig) *revRoot {
	return &revRoot{id: bytes.Clone(r.RootID), pqKey: r.RootPQKey, entries: map[uint64]revEntry{}, seen: map[uint64]bool{}, asked: map[PeerID]askedPeer{}}
}

// askAgain: everybody is to be asked about the root again, whatever they have said before.
func (r *revRoot) askAgain() {
	clear(r.asked)
	r.round++
}

// due: is the peer to be asked about the root now (8.8)? Not if it was asked lately, or if enough others have
// answered.
func (r *revRoot) due(peer PeerID, now time.Time, poll time.Duration) bool {
	answered := 0
	for p, a := range r.asked {
		if now.Sub(a.again) >= poll {
			delete(r.asked, p)
		} else if a.counts && now.Before(a.again) {
			answered++
		}
	}
	return answered < RevocationPeers && !now.Before(r.asked[peer].again)
}

// advance raises gapless as far as the seqs above it are known without gaps.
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

// drop remembers a known seq without a stored entry, and when the own clock said that it has expired.
func (r *revRoot) drop(q uint64, now time.Time) {
	if q > r.gapless {
		r.seen[q] = true
	}
	r.dropped = max(r.dropped, uint64(max(now.Unix(), 0)))
}

// clockWasAhead: was the clock ahead when an entry was deleted or left out, is that time still to come?
func clockWasAhead(dropped uint64, now time.Time) bool {
	return dropped > uint64(max(now.Add(clockSlack).Unix(), 0))
}

// RefetchAfterClock: if the own clock was ahead when entries of a root were deleted, they may still be
// needed. It forgets which are known, so that the next poll asks for all again, at once (8.8, PLANUNG
// TK5).
func RefetchAfterClock(s *RevocationStore, now time.Time) {
	s.mu.Lock()
	defer s.mu.Unlock()
	for _, root := range s.roots {
		if !clockWasAhead(root.dropped, now) {
			continue
		}
		root.dropped, root.gapless, root.pendingGapless = 0, 0, 0
		clear(root.seen)
		root.askAgain()
		root.advance()
		s.save(root)
	}
}

// waitsForKey: pq root without ML-DSA key; its revocations cannot be checked.
func (r *revRoot) waitsForKey() bool {
	return r.pqKey == nil && RootIDProfile(r.id) == "pq"
}

// RevocationStore holds revocations per root; safe for multiple connections.
type RevocationStore struct {
	mu       sync.Mutex
	dir      string
	pollMs   time.Duration
	answerMs time.Duration // for the whole answer to one poll (RevocationAnswer)
	perPoll  int           // entries one poll takes (MaxRevocationsPerPoll)
	roots    map[string]*revRoot
	// KeysDir: write learned ML-DSA keys there as <root-id hex>.pq (11.4);
	// empty = do not store.
	KeysDir string
}

// LoadRootPQKeys reads roots/<root-id hex>.pq for the pq roots (11.4). Files that do not
// match the hash in the root ID are skipped.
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

// NewRevocationStore creates the store; with dir, existing files are loaded and
// checked. poll 0 = RevocationPoll.
func NewRevocationStore(roots []RevocationRootConfig, dir string, poll time.Duration, now time.Time) (*RevocationStore, error) {
	if poll <= 0 {
		poll = RevocationPoll
	}
	s := &RevocationStore{dir: dir, pollMs: poll, answerMs: RevocationAnswer, perPoll: MaxRevocationsPerPoll, roots: map[string]*revRoot{}}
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
	// [maxSeq, [* entry], gapless, ? dropped]; without gapless (older files) catch-up starts at 0
	if err != nil || !ok || len(a) < 2 || len(a) > 4 {
		return
	}
	maxSeq, ok1 := a[0].(uint64)
	list, ok2 := a[1].([]any)
	if !ok1 || !ok2 {
		return
	}
	var gapless uint64
	if len(a) == 4 {
		root.dropped, _ = a[3].(uint64)
	}
	if clockWasAhead(root.dropped, now) {
		root.dropped = 0 // everything again (8.8, PLANUNG TK5)
	} else if len(a) > 2 {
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

// AddRevocationRoot adds a root (admin.roots.add) and loads its file, if
// present (11.4: files of removed roots are kept). Returns the stored
// revocations. A known pq root still waiting for its ML-DSA key takes over
// the given key at once (like LearnRootPQKeys).
func AddRevocationRoot(s *RevocationStore, r RevocationRootConfig, now time.Time) []Revocation {
	s.mu.Lock()
	key := hex.EncodeToString(r.RootID)
	if known := s.roots[key]; known != nil {
		known.partner = false // now a root of its own
		s.mu.Unlock()
		if r.RootPQKey == nil {
			return nil
		}
		return LearnRootPQKeys(s, func(id []byte) []byte {
			if bytes.Equal(id, r.RootID) {
				return r.RootPQKey
			}
			return nil
		})
	}
	defer s.mu.Unlock()
	return s.addRoot(r, now).revocations()
}

// addRoot adds a root that is not there yet, with its file. The caller holds s.mu.
func (s *RevocationStore) addRoot(r RevocationRootConfig, now time.Time) *revRoot {
	root := newRevRoot(r)
	s.roots[hex.EncodeToString(r.RootID)] = root
	if s.dir != "" {
		loadRevRoot(s.dir, root, now)
	}
	return root
}

func (r *revRoot) revocations() []Revocation {
	out := make([]Revocation, 0, len(r.entries))
	for _, e := range r.entries {
		out = append(out, e.r)
	}
	return out
}

// setPartnerRoots keeps the revocations of exactly these partners besides the roots (8.13, PLANUNG DK24):
// takes on new ones with their files and forgets those without a mandate; their files stay in place. Gives
// the revocations that count from now on, and those that no longer do. The caller holds s.mu.
func (s *RevocationStore) setPartnerRoots(partners []RevocationRootConfig, now time.Time) (added, gone []Revocation) {
	for key, root := range s.roots {
		if root.partner && !slices.ContainsFunc(partners, func(p RevocationRootConfig) bool { return bytes.Equal(p.RootID, root.id) }) {
			gone = append(gone, root.revocations()...)
			delete(s.roots, key)
		}
	}
	for _, p := range partners {
		if s.roots[hex.EncodeToString(p.RootID)] != nil {
			continue
		}
		root := s.addRoot(p, now)
		root.partner = true
		added = append(added, root.revocations()...)
	}
	return added, gone
}

func revokedBy(list []Revocation) []RevokedBy {
	out := make([]RevokedBy, len(list))
	for i, r := range list {
		out[i] = RevokedBy{r.RootID, r.RevocationID}
	}
	return out
}

// RemoveRevocationRoot forgets a root (admin.roots.remove); its file is kept.
func RemoveRevocationRoot(s *RevocationStore, rootID []byte) {
	s.mu.Lock()
	defer s.mu.Unlock()
	delete(s.roots, hex.EncodeToString(rootID))
}

func revExpired(r Revocation, now time.Time) bool {
	return r.Until != 0 && int64(r.Until) < now.Unix()
}

func addToRoot(root *revRoot, entry []byte, now time.Time) (string, Revocation) {
	// Before the signature: what is there already costs nothing, and a long list of a partner no more than
	// what is kept of it.
	p, ok := revocationEntryPayload(entry)
	if !ok {
		return "invalid", Revocation{}
	}
	old, stored := root.entries[p.Seq]
	if stored && bytes.Equal(old.entry, entry) {
		return "known", old.r
	}
	if root.partner && !stored && len(root.entries)+len(root.seen) >= MaxPartnerRevocations {
		return "full", p // it comes again once there is room
	}
	r, err := VerifyRevocation(entry, root.id, root.pqKey)
	if err != nil {
		return "invalid", Revocation{}
	}
	if stored {
		if !bytes.Equal(old.r.RevocationID, r.RevocationID) {
			return "conflict", r
		}
		return "known", r
	}
	root.maxSeq = max(root.maxSeq, r.Seq)
	if revExpired(r, now) {
		root.drop(r.Seq, now)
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
	file := []any{root.maxSeq, list, root.gapless}
	if root.dropped != 0 {
		file = append(file, root.dropped)
	}
	raw, err := EncodeValue(file)
	if err != nil {
		return
	}
	path := filepath.Join(s.dir, hex.EncodeToString(root.id))
	if os.WriteFile(path+".tmp", raw, 0o600) == nil {
		os.Rename(path+".tmp", path)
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

// AddRevocation checks and stores an entry: ok, known, conflict (this seq is there for another
// revocation: the root has lost its list, PLANUNG RE5), expired, root, full (a partner has too many, 8.13)
// or invalid.
// On ok the revocation ID belongs into the authorizer.
func AddRevocation(s *RevocationStore, entry []byte, now time.Time) (string, Revocation) {
	p, ok := revocationEntryPayload(entry)
	if !ok {
		return "invalid", Revocation{}
	}
	s.mu.Lock()
	defer s.mu.Unlock()
	root := s.roots[hex.EncodeToString(p.RootID)]
	if root == nil || root.waitsForKey() {
		return "root", Revocation{} // not checkable without ML-DSA key (11.4)
	}
	before, beforeGapless := root.maxSeq, root.gapless
	res, r := addToRoot(root, entry, now)
	if res == "ok" || root.maxSeq != before || root.gapless != beforeGapless {
		s.save(root)
	}
	return res, r
}

// StoredRevocations: all stored revocations (for the authorizer at startup).
func StoredRevocations(s *RevocationStore) []Revocation {
	s.mu.Lock()
	defer s.mu.Unlock()
	var out []Revocation
	for _, root := range s.roots {
		out = append(out, root.revocations()...)
	}
	return out
}

// RevokedIDs: the IDs of all stored revocations.
func RevokedIDs(s *RevocationStore) [][]byte {
	var out [][]byte
	for _, r := range StoredRevocations(s) {
		out = append(out, r.RevocationID)
	}
	return out
}

// RevocationsSince answers $revocations(root-id, since): entries with seq > since,
// ascending, and the highest seq. known = false: root unknown (result null).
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

// RevocationsGapless: highest gaplessly known seq of a root, the since of the next
// poll (8.8); known = false: root unknown.
func RevocationsGapless(s *RevocationStore, rootID []byte) (gapless uint64, known bool) {
	s.mu.Lock()
	defer s.mu.Unlock()
	if root := s.roots[hex.EncodeToString(rootID)]; root != nil {
		return root.gapless, true
	}
	return 0, false
}

// PruneRevocations deletes expired entries (until passed, not 0; 8.8, 13.3).
func PruneRevocations(s *RevocationStore, now time.Time) int {
	s.mu.Lock()
	defer s.mu.Unlock()
	n := 0
	for _, root := range s.roots {
		before := len(root.entries)
		for q, e := range root.entries {
			if revExpired(e.r, now) {
				delete(root.entries, q)
				root.drop(q, now)
			}
		}
		if len(root.entries) != before {
			n += before - len(root.entries)
			s.save(root)
		}
	}
	return n
}

// ---- call layer ----

// revocationsAnswer: $revocations(root-id, since) as a stream (kind 2).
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
		return nil, NewCallError(CodeBadRequest, "[root-id, since] expected")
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

// look: how often a connection looks what is due.
func (s *RevocationStore) look() time.Duration {
	return min(max(s.pollMs/4, 50*time.Millisecond), time.Minute)
}

// startRevocationPoll polls at start and then regularly (each root waits at most
// about one interval, across all connections).
func startRevocationPoll(c *RPCConn) {
	s := c.cfg.Revocations
	if s == nil {
		return
	}
	tick := s.look()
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

// LearnRootPQKeys adopts ML-DSA-65 keys the store does not know yet (profile
// pq), e.g. from the authorizer, which learned them with the first valid token (8.11),
// stores them in KeysDir and checks the pending entries from the file. Returns these
// revocations; the caller passes them to the authorizer.
func LearnRootPQKeys(s *RevocationStore, keyOf func(rootID []byte) []byte) []Revocation {
	s.mu.Lock()
	defer s.mu.Unlock()
	var found []Revocation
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
		r.askAgain() // until now no entry of it could be checked: ask at once (8.8)
		if s.KeysDir != "" {
			_ = writeAtomic(filepath.Join(s.KeysDir, hex.EncodeToString(r.id)+".pq"), k)
		}
		r.maxSeq = max(r.maxSeq, r.pendingMax)
		r.gapless = max(r.gapless, r.pendingGapless)
		for _, e := range r.pending {
			if res, rev := addToRoot(r, e, now); res == "ok" {
				found = append(found, rev)
			}
		}
		r.pending, r.pendingMax, r.pendingGapless = nil, 0, 0
	}
	return found
}

// asksFor: does this node ask the peer for revocations (8.8, PLANUNG DK41)? Only whom it has dialed, and who may
// be admitted, like those who see its tokens: a stranger need not know whose lists it keeps, and has none to
// offer that would count.
func asksFor(c *RPCConn) bool { return showsTokens(c) }

// pollSoon asks the peer without waiting for the answer: it may be admitted now.
func pollSoon(c *RPCConn) {
	if c.cfg.Revocations != nil {
		go PollRevocations(context.Background(), c, false)
	}
}

// PollRevocations polls the other side for new revocations, for every root for which that is
// due, or immediately with force. Due: this peer was not asked within the interval, and fewer than
// three others have answered in that time (PLANUNG RE9).
// New entries go into the store and into the authorizer. Returns their number.
func PollRevocations(ctx context.Context, c *RPCConn, force bool) int {
	return pollRevocations(ctx, c, force, nil)
}

// pollRevocations is PollRevocations; with only for this root alone. Such a poll asks this side also
// while another one is being asked about the root: what that one says may be older than what this
// side knows (11.5, PLANUNG IW1).
func pollRevocations(ctx context.Context, c *RPCConn, force bool, only []byte) int {
	s := c.cfg.Revocations
	if s == nil || Closed(c) {
		return 0
	}
	RefetchAfterClock(s, time.Now())
	// Forget deleted entries (until passed) in the authorizer too (8.8)
	before := map[string]Revocation{}
	for _, r := range StoredRevocations(s) {
		before[string(r.RootID)+string(r.RevocationID)] = r
	}
	PruneRevocations(s, time.Now())
	for _, r := range StoredRevocations(s) {
		delete(before, string(r.RootID)+string(r.RevocationID))
	}
	a := c.cfg.Access
	if a != nil && len(before) > 0 {
		ForgetRevoked(a.Authorizer, revokedBy(slices.Collect(maps.Values(before))))
	}
	count := 0
	revoked := func(list []Revocation) {
		count += len(list)
		if len(list) > 0 && a != nil {
			RevokeBy(a.Authorizer, revokedBy(list))
		}
	}
	if a != nil {
		syncPartners(s, a.Authorizer)
		revoked(LearnRootPQKeys(s, func(id []byte) []byte { return RootPQKeyOf(a.Authorizer, id) }))
	}
	if !asksFor(c) {
		return count
	}
	s.mu.Lock()
	roots := slices.Collect(maps.Values(s.roots))
	s.mu.Unlock()
	for _, root := range roots {
		if only != nil && !bytes.Equal(only, root.id) {
			continue
		}
		s.mu.Lock()
		now := time.Now()
		if root.polling && only != nil {
			since := root.gapless
			s.mu.Unlock()
			added, _, _ := pollRoot(ctx, c, s, root.id, since)
			revoked(added)
			continue
		}
		if root.polling || (!force && !root.due(c.Peer, now, s.pollMs)) {
			s.mu.Unlock()
			continue
		}
		root.polling = true
		round := root.round
		since := max(root.gapless, root.asked[c.Peer].from) // from the highest gapless seq: this way a gap gets filled
		s.mu.Unlock()
		added, answer, last := pollRoot(ctx, c, s, root.id, since)
		// The authorizer learns them now: the poll of the next root may take long (PLANUNG TK3).
		revoked(added)
		s.mu.Lock()
		root.polling = false
		if root.round == round { // otherwise everybody is to be asked again since then
			// Whoever has nothing to say is left alone for the interval, others may be asked right away.
			a := askedPeer{again: time.Now().Add(s.pollMs)}
			switch {
			case answer == "counts":
				a = askedPeer{again: now.Add(s.pollMs), counts: true}
			case answer == "cut":
				a = askedPeer{again: time.Now().Add(s.look() / 2), from: last}
			case answer == "failed", answer == "useless" && len(added) > 0:
				a.again = time.Now().Add(s.look() / 2)
			}
			root.asked[c.Peer] = a
		}
		s.mu.Unlock()
	}
	return count
}

// pollRoot reads one answer to $revocations from since on and gives the new entries, also when the answer
// ends early. counts: complete; unknown: the other side does not know the root or does not offer
// $revocations; useless: not there in time, or an entry that is invalid or not in order; cut: cut off after the
// seq last, for one poll takes only so many entries; failed: any other error.
func pollRoot(ctx context.Context, c *RPCConn, s *RevocationStore, rootID []byte, since uint64) (added []Revocation, answer string, last uint64) {
	limit, cancel := context.WithTimeout(ctx, s.answerMs)
	defer cancel()
	last = since
	failed := func(err error) string {
		var ce *CallError
		switch {
		case limit.Err() != nil && ctx.Err() == nil:
			return "useless"
		case errors.As(err, &ce) && ce.Code == CodeNotFound:
			return "unknown"
		}
		return "failed"
	}
	st, err := OpenStream(limit, c, MethodRevocations, KindOutput, []any{rootID, since})
	if err != nil {
		return nil, failed(err), last
	}
	n := 0
	for v, err := range Items(limit, st) {
		if err != nil {
			return added, failed(err), last
		}
		if n++; n > s.perPoll {
			return added, "cut", last // leaving the loop cancels the call
		}
		entry, _ := v.([]byte)
		res, r := AddRevocation(s, entry, time.Now())
		if res == "ok" {
			added = append(added, r)
		}
		// a node stores only what it has verified, and gives it in order: whoever repeats an entry would never end
		if res == "invalid" || res == "root" || r.Seq <= last {
			return added, "useless", last
		}
		last = r.Seq
		if res == "full" {
			return added, "counts", last
		}
	}
	res, err := StreamResult(limit, st)
	if err != nil {
		return added, failed(err), last
	}
	if res == nil {
		return added, "unknown", last
	}
	return added, "counts", last
}
