package alligator

// Evaluating one token with its limits, and what that may cost a peer (SPEC 8.5, 9.2, PLANUNG HL1,
// HL2, HL20, TK4). Every step in the Biscuit library runs guarded. Part of authorizer.go.

import (
	"encoding/hex"
	"errors"
	"fmt"
	"maps"
	"time"

	"github.com/eclipse-biscuit/biscuit-go/v2"
	"github.com/eclipse-biscuit/biscuit-go/v2/datalog"
	"github.com/eclipse-biscuit/biscuit-go/v2/parser"
)

const (
	// BusyChecks: this many checks of a peer per BusyWindow may end because of time; then none
	// starts until the window ends (9.2, PLANUNG HL2).
	BusyChecks = 8
	BusyWindow = time.Second
	// BusyShare: these checks may take this part of the time (one quarter), however slow the
	// computer is (PLANUNG HL20).
	BusyShare = 4
	// CostlyShare: a decision that takes longer than this part of the time limit (a fifth) counts for
	// that quarter too, even if no check of it reached the limit: 8 tokens just below it cost almost
	// 40 ms (PLANUNG TK4).
	CostlyShare = 5
)

// guarded runs f, a step in the Biscuit library. A panic in it is an error like any other: the token
// gives no right, and neither the connection nor the node ends (8.5, PLANUNG TK2).
func guarded[T any](f func() (T, error)) (v T, err error) {
	defer func() {
		if r := recover(); r != nil {
			err = fmt.Errorf("alligator: the Biscuit library failed: %v", r)
		}
	}()
	return f()
}

// parseFacts reads the facts of a call or of a question about groups.
func parseFacts(text string) (biscuit.ParsedBlock, error) {
	return guarded(func() (biscuit.ParsedBlock, error) { return parser.FromStringBlock(text) })
}

// callBlock gives the library the facts of CallFactsText, but the arguments as terms and not as text: its
// parser reads no negative integer, and so nothing that a peer sends goes through a parser (8.3,
// PLANUNG TK2).
func (az *Authorizer) callBlock(c CallFacts) (biscuit.ParsedBlock, error) {
	args := c.Args[:min(len(c.Args), MaxArgFacts)]
	c.Args = nil
	text, ok := CallFactsText(az, c)
	if !ok {
		return biscuit.ParsedBlock{}, errors.New("alligator: method name not allowed")
	}
	b, err := parseFacts(text)
	if err != nil {
		return b, err
	}
	for i, v := range args {
		if t := argTerm(v); t != nil {
			b.Facts = append(b.Facts, biscuit.Fact{Predicate: biscuit.Predicate{Name: "arg", IDs: []biscuit.Term{biscuit.Integer(i), t}}})
		}
	}
	return b, nil
}

// argTerm is an argument as a term of the library; nil if it does not become an arg fact (ArgLiteral).
func argTerm(v any) biscuit.Term {
	if _, ok := ArgLiteral(v); !ok {
		return nil
	}
	switch x := v.(type) {
	case bool:
		return biscuit.Bool(x)
	case uint64:
		return biscuit.Integer(x)
	case int64:
		return biscuit.Integer(x)
	case []byte:
		return biscuit.Bytes(x)
	case string:
		return biscuit.String(x)
	}
	return nil
}

// signedBy reads a token that has passed the precheck and gives the one of roots that signed it; no root:
// none of them; no token: the library cannot read it.
func signedBy(token []byte, roots []*azRoot) (*biscuit.Biscuit, *azRoot) {
	tok, err := guarded(func() (*biscuit.Biscuit, error) { return biscuit.Unmarshal(token) })
	if err != nil {
		return nil, nil
	}
	for _, r := range roots {
		if isSignedBy(tok, r) {
			return tok, r
		}
	}
	return tok, nil
}

func isSignedBy(tok *biscuit.Biscuit, r *azRoot) bool {
	_, err := guarded(func() (biscuit.Authorizer, error) { return tok.Authorizer(r.key) })
	return err == nil
}

// busyChecks are the checks of a peer that ended because of time or cost much: the start of the first,
// how many ended, and how long all took.
type busyChecks struct {
	from time.Time
	n    int
	took time.Duration
}

// busyUntil: until when the counter counts, a window long enough that its checks took at most the share.
func busyUntil(w busyChecks) time.Time { return w.from.Add(max(BusyWindow, w.took*BusyShare)) }

// isSpent: too many checks, or they took too long together.
func isSpent(w busyChecks) bool { return w.n >= BusyChecks || w.took*BusyShare >= BusyWindow }

// busyLimited: no further check starts, as long as the window lasts.
func busyLimited(w busyChecks, now time.Time) bool { return now.Before(busyUntil(w)) && isSpent(w) }

func (az *Authorizer) isFull(peer []byte) bool {
	w, ok := az.busy[hex.EncodeToString(peer)]
	return ok && busyLimited(w, time.Now())
}

// SweepBusyChecks removes the counters of BusyChecks that limit nothing any more (13.3).
func SweepBusyChecks(az *Authorizer, now time.Time) {
	az.mu.Lock()
	defer az.mu.Unlock()
	maps.DeleteFunc(az.busy, func(_ string, w busyChecks) bool { return !now.Before(busyUntil(w)) })
}

// counted runs f, one question about the tokens of peer, and counts what it cost: always if a check in
// it ended because of time, otherwise from CostlyShare of the time limit on (9.2). The caller holds
// az.mu.
func counted[T any](az *Authorizer, peer []byte, f func() T) T { return countedToo(az, peer, nil, f) }

// countedToo adds what it cost to own as well, if there is one.
func countedToo[T any](az *Authorizer, peer []byte, own *busyChecks, f func() T) T {
	slow, from, start := az.slow, time.Now(), shortClock()
	r := f()
	n, took := az.slow-slow, shortClock()-start
	if n == 0 && took*CostlyShare < az.timeLimit() {
		return r
	}
	if own != nil {
		own.n, own.took = own.n+n, own.took+took
	}
	p := hex.EncodeToString(peer)
	w, ok := az.busy[p]
	if !ok || !from.Before(busyUntil(w)) {
		w = busyChecks{from: from}
	}
	w.n += n
	w.took += took
	az.busy[p] = w
	return r
}

// run evaluates a token, inside counted, and returns allow, deny, limit (too many facts or iterations)
// or busy: it took too long, which says nothing about the right (8.5, PLANUNG HL1). limit and busy
// are never cached: which limit takes effect first depends on library and load.
// If the evaluation ends because of time, it is repeated once (9.2: wall-clock time under load).
// The library reads the clock also within a rule; TS and Rust need a limit of steps for that.
// extra: local facts besides access.datalog. full: the peer had too many such checks; a decision
// over several tokens asks once before the first, so a slow token never hides a good one.
func (az *Authorizer) run(t *storedToken, facts biscuit.ParsedBlock, local biscuit.ParsedAuthorizer, extra int, full bool) string {
	if full {
		return "busy"
	}
	o := az.runOnce(t, facts, local, extra)
	if o == "time" {
		o = az.runOnce(t, facts, local, extra)
	}
	if o != "time" {
		return o
	}
	az.slow++
	return "busy"
}

func (az *Authorizer) timeLimit() time.Duration {
	return time.Duration(az.limits.TimeMs) * time.Millisecond
}

// blockTime is the part of the time limit for each block of a token, at least 1 ms: the library
// measures the time anew for every block, so 8 blocks would get 8 times the limit (9.2, PLANUNG TK4).
func blockTime(limit time.Duration, blocks int) time.Duration {
	return max(limit/time.Duration(blocks), min(time.Millisecond, limit))
}

func (az *Authorizer) runOnce(t *storedToken, facts biscuit.ParsedBlock, local biscuit.ParsedAuthorizer, extra int) string {
	_, err := guarded(func() (struct{}, error) {
		// MaxFacts counts all facts of the world; but the limit applies to those from the token (9.2).
		a, err := t.biscuit.Authorizer(t.root.key, biscuit.WithWorldOptions(
			datalog.WithMaxFacts(az.limits.Facts+az.localFacts+extra+callFactsMax),
			datalog.WithMaxIterations(az.limits.Iterations),
			datalog.WithMaxDuration(blockTime(az.timeLimit(), 1+t.biscuit.BlockCount())))) // the authority block does not count there
		if err != nil {
			return struct{}{}, err
		}
		a.AddBlock(facts)
		a.AddAuthorizer(local)
		return struct{}{}, a.Authorize()
	})
	switch {
	case err == nil:
		return "allow"
	case errors.Is(err, datalog.ErrWorldRunLimitTimeout):
		return "time"
	case errors.Is(err, datalog.ErrWorldRunLimitMaxFacts), errors.Is(err, datalog.ErrWorldRunLimitMaxIterations):
		return "limit"
	default:
		return "deny"
	}
}
