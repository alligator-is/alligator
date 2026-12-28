package alligator

// A check of the rights that takes too long is no missing right: 429 busy, and it holds nobody else
// up (SPEC 8.5, 9.2, PLANUNG HL1 to HL3, HL10, TK4). The same cases as in js/src/busy.test.ts.

import (
	"context"
	"crypto/rand"
	"encoding/hex"
	"encoding/json"
	"errors"
	"fmt"
	"os"
	"slices"
	"testing"
	"time"

	"github.com/eclipse-biscuit/biscuit-go/v2"
	"github.com/eclipse-biscuit/biscuit-go/v2/parser"
)

// slowToken for the client (seed 1): a check over 200^3 combinations.
func slowToken(t *testing.T) TokenBundle {
	t.Helper()
	raw, err := os.ReadFile("../spec/vectors/authorizer.json")
	if err != nil {
		t.Fatal(err)
	}
	var v struct {
		Tokens map[string]struct{ Token string }
	}
	if err := json.Unmarshal(raw, &v); err != nil {
		t.Fatal(err)
	}
	return TokenBundle{Token: unhexT(t, v.Tokens["slow"].Token)}
}

func TestBusyChecksAreLimited(t *testing.T) {
	az := newAccess(t, false, "", time.Second).Authorizer
	if r := AddToken(az, clientID(t), slowToken(t)); r != "ok" {
		t.Fatal(r)
	}
	ask := func() Decision {
		return Authorize(az, CallFacts{Peer: clientID(t), Method: "echo", Now: time.Now()})
	}
	for i := range 501 {
		if d := ask(); d != (Decision{Busy: true}) {
			t.Fatal(i, d)
		}
	}
	// counted, not timed: how long they take depends on the computer (PLANUNG CI30)
	if w := az.busy[hex.EncodeToString(clientID(t))]; len(az.busy) != 1 || w.n < 1 || w.n > BusyChecks {
		t.Error(len(az.busy), w)
	}
	SweepBusyChecks(az, time.Now().Add(60*BusyWindow)) // on a slow computer the window is longer
	if len(az.busy) != 0 {
		t.Error("the counter stays")
	}
}

// Whether a peer holds a valid token is asked for many methods at once: slow tokens end at the same limit
// there (NS13).
func TestHoldsValidTokenIsLimited(t *testing.T) {
	az := newAccess(t, false, "", time.Second).Authorizer
	if r := AddToken(az, clientID(t), slowToken(t)); r != "ok" {
		t.Fatal(r)
	}
	calls := make([]CallFacts, 800)
	for i := range calls {
		calls[i].Method = fmt.Sprintf("m%d", i)
	}
	from := time.Now()
	if holdsValidToken(az, clientID(t), time.Now(), calls) {
		t.Error("a slow token counts as valid")
	}
	if d := time.Since(from); d > 3*time.Second { // each of them alone may take 5 ms, and once more
		t.Error("800 methods:", d)
	}
	// a good one behind it is found all the same, also one that is only for one of the last methods
	later, id := newAccess(t, false, "", time.Second).Authorizer, clientID(t)
	later.limits.TimeMs = 200 // from a fifth of it on a check counts, which a good one must stay below
	good := accessCode(t, fmt.Sprintf(`holder(hex:%x); right("m9"); check if method("m9");`, id))
	for _, b := range []TokenBundle{slowToken(t), good} {
		if r := AddToken(later, id, b); r != "ok" {
			t.Fatal(r)
		}
	}
	wantEqual(t, "behind a slow one", []bool{holdsValidToken(later, id, time.Now(), calls[:12]), holdsValidToken(later, id, time.Now(), calls[:9])}, []bool{true, false})
}

// A slow token does not hide a good one of the same call, only the next call is limited (HL20).
func TestSlowTokenHidesNoGoodOne(t *testing.T) {
	az := newAccess(t, false, "", time.Second).Authorizer
	az.limits.TimeMs = 130 // as on a slow computer: twice 130 ms is more than all of a window may take
	for _, b := range []TokenBundle{slowToken(t), accessToken(t, clientID(t), "echo")} {
		if r := AddToken(az, clientID(t), b); r != "ok" {
			t.Fatal(r)
		}
	}
	ask := func(method string) Decision {
		return Authorize(az, CallFacts{Peer: clientID(t), Method: method, Now: time.Now()})
	}
	if d := ask("echo"); d != (Decision{Allow: true}) {
		t.Error(d)
	}
	if d := ask("other"); d != (Decision{Busy: true}) {
		t.Error(d)
	}
}

// Slow checks are limited by their time, however few they are (HL20).
func TestBusyChecksAreLimitedByTime(t *testing.T) {
	from := time.Now()
	for _, c := range []struct {
		n           int
		took, after time.Duration
		limited     bool
	}{
		{BusyChecks - 1, 249 * time.Millisecond, 500 * time.Millisecond, false},
		{BusyChecks, 40 * time.Millisecond, 999 * time.Millisecond, true},
		{BusyChecks, 40 * time.Millisecond, time.Second, false},
		// one check of 400 ms: the next one after 1600 ms, so a quarter of the time
		{1, 400 * time.Millisecond, 1599 * time.Millisecond, true},
		{1, 400 * time.Millisecond, 1600 * time.Millisecond, false},
	} {
		if got := busyLimited(busyChecks{from: from, n: c.n, took: c.took}, from.Add(c.after)); got != c.limited {
			t.Error(c, got)
		}
	}
}

// costlyToken for peer 2: numbers in the authority block, and in every block a check over all pairs of
// them that does not hold.
func costlyToken(t *testing.T, blocks int) TokenBundle {
	t.Helper()
	const check = " check if n($a), n($b), $a - $b > 1000000;"
	code := `right("echo");`
	for i := range 90 {
		code += fmt.Sprintf(" n(%d);", i)
	}
	tok, err := biscuit.Unmarshal(nodeToken(t, seedOf(7), peerOf(2), code+check).Token)
	if err != nil {
		t.Fatal(err)
	}
	for range blocks - 1 {
		blk, err := parser.FromStringBlock(check)
		if err != nil {
			t.Fatal(err)
		}
		b := tok.CreateBlock()
		b.AddBlock(blk)
		if tok, err = tok.Append(rand.Reader, b.Build()); err != nil {
			t.Fatal(err)
		}
	}
	data, err := tok.Serialize()
	if err != nil {
		t.Fatal(err)
	}
	return TokenBundle{Token: data}
}

// costlyAsk gives an authorizer with this token and time limit, and a way to ask it: the decision and
// how long it took.
func costlyAsk(t *testing.T, tok TokenBundle, limit time.Duration) (*Authorizer, func(i int) (Decision, time.Duration)) {
	t.Helper()
	az := newAccess(t, false, "", time.Second).Authorizer
	az.limits.TimeMs = int(limit / time.Millisecond)
	if r := AddToken(az, peerOf(2), tok); r != "ok" {
		t.Fatal(r)
	}
	return az, func(i int) (Decision, time.Duration) {
		from := shortClock()
		d := Authorize(az, CallFacts{Peer: peerOf(2), Method: fmt.Sprint("m", i), Now: time.Now()})
		return d, shortClock() - from
	}
}

// fastest of six: without what else the computer does.
func fastest(t *testing.T, tok TokenBundle) time.Duration {
	t.Helper()
	az, ask := costlyAsk(t, tok, 100*time.Second)
	best := time.Hour
	for i := range 6 {
		d, took := ask(i)
		if d != (Decision{}) {
			t.Fatal(d)
		}
		best = min(best, took)
	}
	if len(az.busy) != 0 {
		t.Error("counted far below a fifth of the limit")
	}
	return best
}

// A decision that costs much counts, even if it ends in time (TK4).
func TestCostlyDecisionCounts(t *testing.T) {
	tok := costlyToken(t, 1)
	// a limit at which this token takes about a third of the time
	limitFor := func(one time.Duration) time.Duration { return 3*one + time.Millisecond }
	limit := limitFor(fastest(t, tok))
	az, ask := costlyAsk(t, tok, limit)
	peer := peerOf(2)
	p, asked := hex.EncodeToString(peer), 0
	for ; asked < 1000 && !az.isFull(peer); asked++ {
		before := az.busy[p]
		// one may also be faster than all before, or reach the limit on a busy computer
		d, took := ask(asked)
		if !d.Busy && az.busy[p] == before && took*CostlyShare > limit*5/4 {
			t.Fatal("not counted:", took, "of", limit)
		}
		// the computer was busy while measuring and is faster now: once more, with a limit for that
		if took*CostlyShare < limit && limitFor(took) < limit {
			limit, asked = limitFor(took), -1
			az, ask = costlyAsk(t, tok, limit)
		}
	}
	if asked < 2 || asked == 1000 {
		t.Errorf("limited after %d calls: %+v", asked, az.busy[p])
	}
}

// The blocks of a token share the time limit: none of these reaches it alone (TK4).
func TestBlocksShareTheTimeLimit(t *testing.T) {
	tok := costlyToken(t, 8)
	all := fastest(t, tok)
	limit := all / 4 // twice what one block takes
	_, ask := costlyAsk(t, tok, limit)
	d, took := ask(0)
	if d != (Decision{Busy: true}) || took > 3*limit {
		t.Errorf("%+v after %v, the limit is %v, without one %v", d, took, limit, all)
	}
	for _, c := range []struct {
		limit  time.Duration
		blocks int
		want   time.Duration
	}{
		{5 * time.Millisecond, 1, 5 * time.Millisecond},
		{5 * time.Millisecond, 2, 2500 * time.Microsecond},
		{5 * time.Millisecond, 8, time.Millisecond},
		{80 * time.Millisecond, 8, 10 * time.Millisecond},
		{0, 8, 0},
	} {
		wantEqual(t, fmt.Sprint(c.limit, c.blocks), blockTime(c.limit, c.blocks), c.want)
	}
}

func TestBusyOverAConnection(t *testing.T) {
	ctx := context.Background()
	l, _ := NewAuditLog(AuditOptions{}, time.Now())
	svc, err := NewService([]ServiceMethod{
		{Name: "echo", ID: 8, Handler: func(_ context.Context, c Request) (any, error) { return c.Args[0], nil }},
		{Name: "notice", ID: 10, Kind: KindNotify, Handler: func(context.Context, Request) (any, error) {
			t.Error("must not run")
			return nil, nil
		}},
	})
	if err != nil {
		t.Fatal(err)
	}
	n := startNode(t, svc, RPCConfig{Access: newAccess(t, false, "", time.Second), Audit: l}, Limits{})
	slow := []TokenBundle{slowToken(t)}
	c := dialAccess(t, n, svc, slow, TokenRefsOf(slow))
	for range 20 {
		_, err := InvokeName(ctx, c, "echo", []any{"hi"})
		var ce *CallError
		if !errors.As(err, &ce) || ce.Code != CodeTooMany || ce.Message != "busy" {
			t.Fatal(err)
		}
	}
	Notify(ctx, c, "notice")
	kinds := func() []string {
		var out []string
		for _, r := range shownRows(l) {
			if x := r.kind + " " + r.detail; !slices.Contains(out, x) {
				out = append(out, x)
			}
		}
		slices.Sort(out)
		return out
	}
	want := []string{"busy echo", "busy notice"}
	for i := 0; i < 100 && !slices.Equal(kinds(), want); i++ {
		time.Sleep(10 * time.Millisecond)
	}
	if got := kinds(); !slices.Equal(got, want) {
		t.Error(got)
	}
	// with a token whose check ends the same peer is served, whatever the other one costs
	time.Sleep(BusyWindow)
	good := []TokenBundle{accessToken(t, clientID(t), "echo")}
	d := dialAccess(t, n, svc, good, TokenRefsOf(good))
	var got any
	for i := 0; i < 20 && got != "hi"; i++ { // the test computer may be busy
		if got, err = InvokeName(ctx, d, "echo", []any{"hi"}); err != nil {
			time.Sleep(100 * time.Millisecond)
		}
	}
	if got != "hi" {
		t.Error(got, err)
	}
}
