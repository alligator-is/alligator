package alligator

// Whom a node asks for revocations, how often, and what an answer is worth (SPEC 8.8, PLANUNG RE9, RE12). The
// same cases as in js/src/revocation-polls.test.ts.

import (
	"bytes"
	"encoding/hex"
	"slices"
	"sync"
	"testing"
	"time"
)

// pollAnswer is what a side made by hand sends for $revocations(root, since).
type pollAnswer func(id, since uint64) []Frame

type pollNode struct {
	n     *testNode
	store *RevocationStore
	list  [][]byte // the list of the root: seq 1 to 9
}

type pollSide struct {
	mu    sync.Mutex
	since []uint64
	sc    *SecureConn
}

func (s *pollSide) asked() []uint64 {
	s.mu.Lock()
	defer s.mu.Unlock()
	return slices.Clone(s.since)
}

func newPollNode(t *testing.T, poll time.Duration, perPoll int) *pollNode {
	t.Helper()
	rootID, _, _ := OwnRootID(seedOf(7), ProfileClassic)
	store, _ := NewRevocationStore([]RevocationRootConfig{{RootID: rootID}}, "", poll, time.Now())
	store.answerMs, store.perPoll = 2*time.Second, perPoll
	p := &pollNode{store: store}
	for q := range uint64(9) {
		p.list = append(p.list, signRevocationClassic(t, seedOf(7), q+1, bytes.Repeat([]byte{byte(q + 1)}, 64), inADay()))
	}
	p.n = startNode(t, accessService(t), RPCConfig{Access: newAccess(t, false, "", 2*time.Second), Revocations: store}, Limits{})
	return p
}

// join is a side with a token that answers as given.
func (p *pollNode) join(t *testing.T, peer byte, answer pollAnswer) *pollSide {
	t.Helper()
	tok := accessToken(t, peerOf(peer), "echo")
	s := &pollSide{sc: dialSeedHello(t, p.n, peer, TokenRefsOf([]TokenBundle{tok}))}
	reply := func(frames ...Frame) {
		if b, err := EncodeFrames(frames...); err == nil {
			Send(s.sc, b)
		}
	}
	go func() {
		for {
			msg, err := Recv(s.sc)
			if err != nil {
				return
			}
			frames, _ := DecodeFrames(msg)
			for _, f := range frames {
				switch {
				case f.Type != FrameCall:
				case f.Method == MethodToken:
					reply(Frame{Type: FrameDone, ID: f.ID, Value: BundleValue(tok), HasValue: true})
				case f.Method == MethodRevocations:
					since := f.Args[1].(uint64)
					s.mu.Lock()
					s.since = append(s.since, since)
					s.mu.Unlock()
					reply(answer(f.ID, since)...)
				default:
					reply(Frame{Type: FrameError, ID: f.ID, Code: CodeNotFound})
				}
			}
		}
	}()
	reply(Frame{Type: FrameCall, ID: 1, Method: 8, Args: []any{[]byte{}}}) // the node waits for the first message
	return s
}

// items: these entries, as far as they are after since, and then the end with the highest.
func (p *pollNode) items(id, since uint64, seqs ...uint64) []Frame {
	var out []Frame
	for _, q := range seqs {
		if q > since {
			out = append(out, Frame{Type: FrameItem, ID: id, Value: p.list[q-1], HasValue: true})
		}
	}
	return append(out, Frame{Type: FrameDone, ID: id, Value: slices.Max(seqs), HasValue: true})
}

func (p *pollNode) three(id, since uint64) []Frame { return p.items(id, since, 1, 2, 3) }

func (p *pollNode) root() *revRoot {
	rootID, _, _ := OwnRootID(seedOf(7), ProfileClassic)
	return p.store.roots[hex.EncodeToString(rootID)]
}

func TestOnePeerDoesNotStandForAll(t *testing.T) { // RE9
	for what, answer := range map[string]pollAnswer{
		"empty": func(id, _ uint64) []Frame {
			return []Frame{{Type: FrameDone, ID: id, Value: uint64(0), HasValue: true}}
		},
		"404":  func(id, _ uint64) []Frame { return []Frame{{Type: FrameError, ID: id, Code: CodeNotFound}} },
		"null": func(id, _ uint64) []Frame { return []Frame{{Type: FrameDone, ID: id, HasValue: true}} },
	} {
		t.Run(what, func(t *testing.T) {
			p := newPollNode(t, time.Hour, 100)
			first := p.join(t, 1, answer)
			untilOK(t, "the first one is asked", func() bool { return len(first.asked()) == 1 })
			// a new connection of the same peer changes nothing
			first.sc.Conn.Close()
			again := p.join(t, 1, answer)
			p.join(t, 3, p.three)
			untilOK(t, "the list comes from the second one", func() bool { return len(RevokedIDs(p.store)) == 3 })
			if a := again.asked(); len(a) > 0 {
				t.Error("asked again:", a)
			}
		})
	}
}

func TestThreeAnswersAreEnough(t *testing.T) { // RE9
	p := newPollNode(t, time.Hour, 100)
	var sides []*pollSide
	for peer := range byte(5) {
		s := p.join(t, 10+peer, p.three)
		sides = append(sides, s)
		if len(sides) <= RevocationPeers {
			untilOK(t, "is asked", func() bool { return len(s.asked()) == 1 })
			// its answer has to be there before the next one comes
			untilOK(t, "counts", func() bool {
				p.store.mu.Lock()
				defer p.store.mu.Unlock()
				return len(p.root().asked) == len(sides)
			})
		}
	}
	time.Sleep(100 * time.Millisecond)
	for i, want := range [][]uint64{{0}, {3}, {3}, nil, nil} {
		if a := sides[i].asked(); !slices.Equal(a, want) {
			t.Error(i, a)
		}
	}
	// after the interval again
	p.store.mu.Lock()
	defer p.store.mu.Unlock()
	r, now := p.root(), time.Now()
	wantEqual(t, "within the interval", r.due("ff", now, time.Hour), false)
	wantEqual(t, "after it", r.due("ff", now.Add(time.Hour), time.Hour), true)
	wantEqual(t, "still known", len(r.asked), 3)
	wantEqual(t, "after two", r.due("ff", now.Add(2*time.Hour), time.Hour), true)
	wantEqual(t, "nobody stays for ever", len(r.asked), 0)
}

func TestLongListComesInParts(t *testing.T) { // RE12
	p := newPollNode(t, 400*time.Millisecond, 3)
	// seq 1 and 2 have expired long ago, nobody has them any more
	s := p.join(t, 1, func(id, since uint64) []Frame { return p.items(id, since, 3, 4, 5, 6, 7, 8, 9) })
	untilOK(t, "all of them", func() bool { return len(RevokedIDs(p.store)) == 7 })
	if a := s.asked(); !slices.Equal(a[:3], []uint64{0, 5, 8}) {
		t.Fatal(a)
	}
	// the next one begins at the gap again: it may be filled meanwhile
	untilOK(t, "asked again", func() bool { return len(s.asked()) > 3 })
	wantEqual(t, "from the gap", s.asked()[3], uint64(0))
}

func TestEntriesOutOfOrderEndThePoll(t *testing.T) { // RE12
	p := newPollNode(t, time.Hour, 100)
	s := p.join(t, 1, func(id, _ uint64) []Frame { return p.items(id, 0, 1, 2, 2, 3) })
	untilOK(t, "up to there", func() bool { return len(RevokedIDs(p.store)) == 2 })
	time.Sleep(50 * time.Millisecond)
	wantEqual(t, "no more", len(RevokedIDs(p.store)), 2)
	wantEqual(t, "asked", len(s.asked()), 1)
	p.store.mu.Lock()
	defer p.store.mu.Unlock()
	for _, a := range p.root().asked {
		wantEqual(t, "counts", a.counts, false)
	}
}
