package alligator

// A check of the rights that takes too long is no missing right: 429 busy, and it holds nobody else
// up (SPEC 8.5, 9.2, PLANUNG HL1 to HL3, HL10). The same cases as in js/src/busy.test.ts.

import (
	"context"
	"encoding/json"
	"errors"
	"os"
	"slices"
	"testing"
	"time"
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
	from := time.Now()
	for i := range 501 {
		if d := ask(); d != (Decision{Busy: true}) {
			t.Fatal(i, d)
		}
	}
	if d := time.Since(from); d > 3*time.Second {
		t.Error("501 checks:", d)
	}
	if len(az.busy) != 1 {
		t.Error(len(az.busy))
	}
	SweepBusyChecks(az, time.Now().Add(60*BusyWindow)) // on a slow computer the window is longer
	if len(az.busy) != 0 {
		t.Error("the counter stays")
	}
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
