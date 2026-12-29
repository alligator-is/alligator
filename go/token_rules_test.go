package alligator

// What a peer cannot do with a call, an answer or a wrong clock (SPEC 8.3, 8.5, 8.8, 9.5, 8.12, PLANUNG
// TK1, TK2, TK3, TK5, TK7). The same cases as in js/src/token-rules.test.ts.

import (
	"bytes"
	"context"
	"encoding/hex"
	"fmt"
	"slices"
	"strconv"
	"strings"
	"sync"
	"testing"
	"time"

	"github.com/eclipse-biscuit/biscuit-go/v2"
)

// handSide is a side made by hand: how often it was asked for revocations, and what else it got.
type handSide struct {
	mu    sync.Mutex
	asked int
	got   []Frame
}

func (h *handSide) times() int {
	h.mu.Lock()
	defer h.mu.Unlock()
	return h.asked
}

func (h *handSide) has(ok func(f Frame) bool) bool {
	h.mu.Lock()
	defer h.mu.Unlock()
	return slices.ContainsFunc(h.got, ok)
}

func dialSeedHello(t *testing.T, n *testNode, seed byte, refs [][]byte) *SecureConn {
	t.Helper()
	hc, _ := cfgs(t)
	hc.Seed = seedOf(seed)
	sc, err := DialHello(context.Background(), "tcp", n.addr, hc, Hello{ManifestHash: accessService(t).ManifestHash, TokenRefs: refs})
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { sc.Conn.Close() })
	return sc
}

// byHand calls echo with empty bytes, gives its token and answers $revocations with answer (nil: never).
func byHand(t *testing.T, sc *SecureConn, tok TokenBundle, answer func(id uint64, rootID []byte) []Frame) *handSide {
	t.Helper()
	h := &handSide{}
	reply := func(frames ...Frame) {
		if b, err := EncodeFrames(frames...); err == nil && len(frames) > 0 {
			Send(sc, b)
		}
	}
	go func() {
		for {
			msg, err := Recv(sc)
			if err != nil {
				return
			}
			frames, _ := DecodeFrames(msg)
			for _, f := range frames {
				h.mu.Lock()
				switch {
				case f.Type != FrameCall:
					h.got = append(h.got, f)
				case f.Method == MethodToken:
					reply(Frame{Type: FrameDone, ID: f.ID, Value: BundleValue(tok), HasValue: true})
				case f.Method == MethodRevocations:
					h.asked++
					reply(answer(f.ID, f.Args[0].([]byte))...)
				default:
					reply(Frame{Type: FrameError, ID: f.ID, Code: CodeNotFound})
				}
				h.mu.Unlock()
			}
		}
	}()
	reply(Frame{Type: FrameCall, ID: 1, Method: 8, Args: []any{[]byte{}}}) // the node waits for the first message
	return h
}

func inADay() uint64 { return uint64(time.Now().Add(24 * time.Hour).Unix()) }

// pollScene: a node with a short time for an answer. Peer 1 holds a revoked token and answers as given;
// honest is a second side, peer 3, that knows the revocation.
func pollScene(t *testing.T, poll time.Duration, answer func(id uint64, rootID []byte) []Frame) (az *Authorizer, store *RevocationStore, hand *handSide, bad TokenBundle, honest func()) {
	t.Helper()
	rootID, _, _ := OwnRootID(seedOf(7), ProfileClassic)
	roots := []RevocationRootConfig{{RootID: rootID}}
	access := newAccess(t, false, "", 2*time.Second)
	store, _ = NewRevocationStore(roots, "", poll, time.Now())
	store.answerMs = 300 * time.Millisecond
	svc := accessService(t)
	n := startNode(t, svc, RPCConfig{Access: access, Revocations: store}, Limits{})
	bad = accessToken(t, peerOf(1), "echo")
	hand = byHand(t, dialSeedHello(t, n, 1, TokenRefsOf([]TokenBundle{bad})), bad, answer)
	untilOK(t, "the node asks the first side", func() bool { return hand.times() > 0 })
	return access.Authorizer, store, hand, bad, func() {
		own, _ := NewRevocationStore(roots, "", time.Hour, time.Now())
		if r, _ := AddRevocation(own, signRevocationClassic(t, seedOf(7), 1, revocationIDOf(t, bad.Token), inADay()), time.Now()); r != "ok" {
			t.Fatal(r)
		}
		tok := accessToken(t, peerOf(3), "echo")
		c := ServeRPC(dialSeedHello(t, n, 3, TokenRefsOf([]TokenBundle{tok})), svc, RPCConfig{Tokens: []TokenBundle{tok}, Revocations: own})
		t.Cleanup(func() { CloseRPC(c) })
	}
}

func TestSilentSideHoldsNoOtherUp(t *testing.T) { // TK3
	az, store, hand, bad, honest := pollScene(t, time.Second, func(uint64, []byte) []Frame { return nil })
	honest()
	untilOK(t, "the node learns it from the second side", func() bool { return len(RevokedIDs(store)) == 1 })
	untilOK(t, "and its authorizer", func() bool { return AddToken(az, peerOf(1), bad) == "revoked" })
	if n := hand.times(); n > 2 {
		t.Error("asked again before the interval:", n, "times")
	}
	untilOK(t, "the call is canceled", func() bool {
		return hand.has(func(f Frame) bool { return f.Type == FrameError && f.Code == CodeCanceled })
	})
}

func TestInvalidEntryEndsThePoll(t *testing.T) { // TK3
	other := signRevocationClassic(t, seedOf(8), 1, bytes.Repeat([]byte{1}, 64), inADay())
	for name, entry := range map[string]any{"of an unknown root": other, "broken": []byte{1, 2, 3}, "no bytes": "x"} {
		t.Run(name, func(t *testing.T) {
			_, store, hand, _, honest := pollScene(t, 1200*time.Millisecond, func(id uint64, _ []byte) []Frame {
				return []Frame{{Type: FrameItem, ID: id, Value: entry}, {Type: FrameItem, ID: id, Value: []byte{}}, {Type: FrameDone, ID: id, Value: uint64(9), HasValue: true}}
			})
			honest()
			from := time.Now()
			untilOK(t, "the node learns it from the second side", func() bool { return len(RevokedIDs(store)) == 1 })
			if d := time.Since(from); d > time.Second {
				t.Error("waited for the interval:", d)
			}
			if n := hand.times(); n != 1 {
				t.Error("asked", n, "times")
			}
		})
	}
}

func TestNewEntriesCountBeforeTheNextRoot(t *testing.T) { // TK3
	bad, entry := map[string]TokenBundle{}, map[string][]byte{}
	access := newAccess(t, false, "", 2*time.Second)
	var roots []RevocationRootConfig
	for _, seed := range []byte{7, 8} {
		id, _, _ := OwnRootID(seedOf(seed), ProfileClassic)
		AddRoot(access.Authorizer, id, nil)
		tok := nodeToken(t, seedOf(seed), peerOf(3), `right("echo");`)
		bad[string(id)], entry[string(id)] = tok, signRevocationClassic(t, seedOf(seed), 1, revocationIDOf(t, tok.Token), inADay())
		roots = append(roots, RevocationRootConfig{RootID: id})
	}
	store, _ := NewRevocationStore(roots, "", time.Hour, time.Now())
	store.answerMs = time.Minute
	n := startNode(t, accessService(t), RPCConfig{Access: access, Revocations: store}, Limits{})
	own := accessToken(t, peerOf(1), "echo")
	// The root asked first gets an answer, the other one never.
	first := make(chan string, 2)
	hand := byHand(t, dialSeedHello(t, n, 1, TokenRefsOf([]TokenBundle{own})), own, func(id uint64, rootID []byte) []Frame {
		first <- string(rootID)
		if len(first) > 1 {
			return nil
		}
		return []Frame{{Type: FrameItem, ID: id, Value: entry[string(rootID)]}, {Type: FrameDone, ID: id, Value: uint64(1), HasValue: true}}
	})
	untilOK(t, "both roots are asked for", func() bool { return hand.times() == 2 })
	// Two polls may run side by side: the answer to the first can still be on its way.
	revoked := bad[<-first]
	untilOK(t, "the entry counts", func() bool { return AddToken(access.Authorizer, peerOf(3), revoked) == "revoked" })
}

func TestLearnedKeyAsksAtOnce(t *testing.T) { // TK3
	id, key, _ := OwnRootID(seedOf(7), ProfilePQ)
	s, _ := NewRevocationStore([]RevocationRootConfig{{RootID: id}}, "", 0, time.Now())
	r := s.roots[hex.EncodeToString(id)]
	r.asked["one"] = askedPeer{again: time.Now().Add(time.Hour), counts: true}
	LearnRootPQKeys(s, func([]byte) []byte { return key })
	if len(r.asked) > 0 {
		t.Error("the last poll could check nothing, but still counts")
	}
}

func TestClockThatWasAhead(t *testing.T) { // TK5
	rootID, _, _ := OwnRootID(seedOf(7), ProfileClassic)
	roots, dir := []RevocationRootConfig{{RootID: rootID}}, t.TempDir()
	until := inADay()
	now, ahead := time.Now(), time.Unix(int64(until)+3600, 0)
	first := signRevocationClassic(t, seedOf(7), 1, bytes.Repeat([]byte{5}, 64), until)
	second := signRevocationClassic(t, seedOf(7), 2, bytes.Repeat([]byte{6}, 64), until)
	open := func(dir string, now time.Time) *RevocationStore {
		t.Helper()
		s, err := NewRevocationStore(roots, dir, 0, now)
		if err != nil {
			t.Fatal(err)
		}
		return s
	}
	gapless := func(s *RevocationStore) uint64 {
		q, _ := RevocationsGapless(s, rootID)
		return q
	}
	add := func(s *RevocationStore, entry []byte, now time.Time) string {
		r, _ := AddRevocation(s, entry, now)
		return r
	}
	s := open(dir, now)
	wantEqual(t, "add", add(s, first, now), "ok")
	RefetchAfterClock(s, now)
	wantEqual(t, "nothing was dropped", gapless(s), uint64(1))
	// ahead: the entry seems to be over, a new one as well
	PruneRevocations(s, ahead)
	wantEqual(t, "add ahead", add(s, second, ahead), "expired")
	RefetchAfterClock(s, ahead.Add(-200*time.Second))
	wantEqual(t, "a few minutes are no jump", gapless(s), uint64(2))
	// right again: after a restart and in the running node
	wantEqual(t, "file, right again", gapless(open(dir, now)), uint64(0))
	wantEqual(t, "file, still ahead", gapless(open(dir, ahead)), uint64(2))
	r := s.roots[hex.EncodeToString(rootID)]
	r.asked["one"] = askedPeer{again: time.Now().Add(time.Hour), counts: true}
	RefetchAfterClock(s, now)
	wantEqual(t, "asked for again at once", fmt.Sprint(gapless(s), len(r.asked), r.dropped), "0 0 0")
	wantEqual(t, "again", add(s, first, now), "ok")
	wantEqual(t, "gapless again", gapless(s), uint64(1))
	wantEqual(t, "revoked again", len(RevokedIDs(s)), 1)
	// what is really over does not come back
	old := open("", now)
	wantEqual(t, "over", add(old, signRevocationClassic(t, seedOf(7), 1, bytes.Repeat([]byte{5}, 64), 1000), now), "expired")
	RefetchAfterClock(old, now)
	wantEqual(t, "stays over", gapless(old), uint64(1))
}

// The same while the entries still wait for the ML-DSA key of their root: learning it must not bring
// back what was known by the wrong clock (TK5).
func TestClockThatWasAheadWithoutKey(t *testing.T) {
	id, key, _ := OwnRootID(seedOf(7), ProfilePQ)
	s, _ := NewRevocationStore([]RevocationRootConfig{{RootID: id}}, "", 0, time.Now())
	r := s.roots[hex.EncodeToString(id)]
	r.pendingMax, r.pendingGapless, r.dropped = 4, 4, uint64(time.Now().Add(time.Hour).Unix())
	RefetchAfterClock(s, time.Now())
	LearnRootPQKeys(s, func([]byte) []byte { return key })
	if q, _ := RevocationsGapless(s, id); q != 0 {
		t.Error("asks only from", q)
	}
}

// Empty bytes as an argument of a call that waited: an answer, and the node goes on (TK2).
func TestEmptyBytesInAWaitingCall(t *testing.T) {
	access := newAccess(t, false, "", 200*time.Millisecond)
	n := startNode(t, accessService(t), RPCConfig{Access: access}, Limits{})
	tok := accessToken(t, peerOf(1), "echo")
	if r := AddToken(access.Authorizer, peerOf(1), tok); r != "ok" {
		t.Fatal(r)
	}
	done := func(h *handSide) func() bool {
		return func() bool { return h.has(func(f Frame) bool { return f.Type == FrameDone }) }
	}
	never := func(uint64, []byte) []Frame { return nil }
	// It names a token that it never gives, so the call waits and a timer continues it.
	untilOK(t, "an answer", done(byHand(t, dialSeedHello(t, n, 1, [][]byte{bytes.Repeat([]byte{9}, 16)}), TokenBundle{Token: []byte{}}, never)))
	untilOK(t, "the node goes on", done(byHand(t, dialSeedHello(t, n, 1, TokenRefsOf([]TokenBundle{tok})), tok, never)))
}

// The arguments reach the library as CallFactsText says, also those that its parser does not read:
// negative integers (TK2).
func TestArgFactsReachTheLibrary(t *testing.T) {
	az := newAccess(t, false, "", time.Second).Authorizer
	az.limits.TimeMs = 1000
	peer := peerOf(1)
	c := CallFacts{Peer: peer, Method: "echo", Now: time.Now(), Args: []any{true, uint64(0), uint64(1<<63 - 1), []byte{}, []byte{0}, "", "// a", "/* a", "ä\u0085\u2028", "$x {y}", `a"b`, uint64(1 << 63), nil}}
	text, _ := CallFactsText(az, c)
	want, err := parseFacts(text)
	if err != nil {
		t.Fatal(err)
	}
	got, err := az.callBlock(c)
	if err != nil {
		t.Fatal(err)
	}
	wantEqual(t, "facts", got.Facts, want.Facts)
	if r := AddToken(az, peer, nodeToken(t, seedOf(7), peer, `right("echo"); check if arg(0, $n), 0 - $n == 7;`)); r != "ok" {
		t.Fatal(r)
	}
	for arg, allow := range map[int64]bool{-7: true, -8: false, -1<<63 + 1: false} {
		SweepBusyChecks(az, time.Now().Add(time.Hour)) // the decision alone, however slow the computer is (CI34)
		wantEqual(t, fmt.Sprint(arg), Authorize(az, CallFacts{Peer: peer, Method: "echo", Args: []any{arg}, Now: time.Now()}), Decision{Allow: allow})
	}
	if _, err := az.callBlock(CallFacts{Peer: peer, Method: `a"b`, Now: time.Now()}); err == nil {
		t.Error("a method name that is not allowed")
	}
}

// A check cannot hold a node up (TK7): biscuit-go reads the clock within a rule too, so there is no
// weight here as in TypeScript and Rust.
func TestCheckHoldsNoNodeUp(t *testing.T) {
	many := func(n int, f func(i int) string) string {
		out := make([]string, n)
		for i := range out {
			out[i] = f(i)
		}
		return strings.Join(out, ", ")
	}
	facts := `right("echo"); `
	for i := range 20 {
		facts += fmt.Sprintf("a(%d); ", i)
	}
	const four = "a($a), a($b), a($c), a($d), $a > 99;"
	ones := many(200, func(int) string { return "1" })
	vars := many(200, func(i int) string { return fmt.Sprintf("$v%d", i) })
	set := many(700, strconv.Itoa)
	for _, code := range []string{
		"p(" + ones + "); check if p(" + vars + "), " + four,
		"s([" + set + "]); check if s($s), " + four,
	} {
		peer := peerOf(1)
		az := newAccess(t, false, "", time.Second).Authorizer
		if r := AddToken(az, peer, nodeToken(t, seedOf(7), peer, facts+code)); r != "ok" {
			t.Fatal(r)
		}
		from := time.Now()
		if d := Authorize(az, CallFacts{Peer: peer, Method: "echo", Now: time.Now()}); !d.Busy {
			t.Error(d)
		}
		if took := time.Since(from); took > 700*time.Millisecond {
			t.Error(took)
		}
	}
}

// A library that fails denies the token, it ends nothing (8.5, TK2).
func TestFailingLibraryDenies(t *testing.T) {
	az := newAccess(t, false, "", time.Second).Authorizer
	peer := peerOf(1)
	az.peers[hex.EncodeToString(peer)] = []*storedToken{{root: az.roots[0], biscuit: &biscuit.Biscuit{}, groups: []string{"g"}}}
	wantEqual(t, "a call", Authorize(az, CallFacts{Peer: peer, Method: "echo", Now: time.Now()}), Decision{})
	wantEqual(t, "groups", PeerGroups(az, peer, time.Now(), nil).Groups, []string{})
	wantEqual(t, "a valid token", holdsValidToken(az, peer, time.Now(), nil), false)
	if tok, root := signedBy([]byte{0x12, 0}, az.roots); tok != nil || root != nil {
		t.Error("a broken token was read")
	}
	if _, err := guarded(func() (int, error) { panic("x") }); err == nil {
		t.Error("no error")
	}
}

// The rights of the groups of a scope follow access.datalog at once (8.12, TK1).
func TestScopedGroupsFollowAccess(t *testing.T) {
	az := newAccess(t, false, "", time.Second).Authorizer
	az.limits.TimeMs = 1000
	peer := peerOf(1)
	rootID, _, _ := OwnRootID(seedOf(7), ProfileClassic)
	if SetRootScope(az, rootID, &RootScope{Groups: []string{`a"b`}}) {
		t.Error("a group that no policy can name")
	}
	SetRootScope(az, rootID, &RootScope{Prefixes: []string{"own."}, Groups: []string{"g", "h"}})
	if r := AddToken(az, peer, nodeToken(t, seedOf(7), peer, `group("h"); right("own.x"); right("a.x");`)); r != "ok" {
		t.Fatal(r)
	}
	allowed := func() string {
		out := ""
		for _, m := range []string{"a.x", "b.x", "b.y", "own.x", "admin.x"} {
			SweepBusyChecks(az, time.Now().Add(time.Hour)) // the decision alone, however slow the computer is (CI34)
			if Authorize(az, CallFacts{Peer: peer, Method: m, Now: time.Now()}).Allow {
				out += m + " "
			}
		}
		return out
	}
	for _, c := range []struct {
		access []AccessFact
		want   string
	}{
		{nil, "own.x "},
		{[]AccessFact{{"group_right", "h", "b.x"}, {"group_prefix", "g", ""}}, "b.x own.x "},
		{[]AccessFact{{"group_prefix", "h", "b."}, {"group_right", "g", "a.x"}}, "b.x b.y own.x "},
		{[]AccessFact{{"group_prefix", "h", ""}}, "a.x b.x b.y own.x "},
		{[]AccessFact{{"group_right", "g", "a.x"}}, "own.x "},
	} {
		if err := SetAccess(az, c.access); err != nil {
			t.Fatal(err)
		}
		wantEqual(t, fmt.Sprint(c.access), allowed(), c.want)
	}
	for i := range 2 * maxScoped {
		if _, err := az.scopedPolicies(false, []string{fmt.Sprint("g", i)}); err != nil {
			t.Fatal(err)
		}
	}
	if len(az.scoped) > maxScoped {
		t.Error("kept policies:", len(az.scoped))
	}
}
