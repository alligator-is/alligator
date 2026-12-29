package alligator

// Rights that end while a connection is open (SPEC 8.5, 8.8, 8.10, PLANUNG RE). Same as
// js/src/token-end.test.ts.

import (
	"context"
	"crypto/rand"
	"encoding/hex"
	"fmt"
	"iter"
	"slices"
	"sync"
	"testing"
	"time"

	"github.com/eclipse-biscuit/biscuit-go/v2"
	"github.com/eclipse-biscuit/biscuit-go/v2/parser"
)

func TestTokenEndVectors(t *testing.T) {
	var v struct {
		Tokens []struct {
			Name  string `json:"name"`
			Token string `json:"token"`
			End   *int64 `json:"end"`
			Until *int64 `json:"until"`
		} `json:"tokens"`
	}
	readJSON(t, "../spec/vectors/token-end.json", &v)
	if len(v.Tokens) < 12 {
		t.Fatal(len(v.Tokens))
	}
	for _, c := range v.Tokens {
		raw, _ := hex.DecodeString(c.Token)
		end, ok := TokenEndOf(raw)
		if ok != (c.End != nil) || (ok && end != *c.End) {
			t.Errorf("%s: %d %v", c.Name, end, ok)
		}
		until, ok := tokenExpiry(raw)
		if ok != (c.Until != nil) || (ok && until.Unix() != *c.Until) {
			t.Errorf("%s: until %v %v", c.Name, until, ok)
		}
	}
}

type endSetup struct {
	a     *Access
	audit *AuditLog
	svc   *Service
	n     *testNode
	mu    sync.Mutex
	ended []string
}

// newEndSetup is a node whose streams send one item and then run until somebody ends them.
func newEndSetup(t *testing.T, open bool, admission, ask time.Duration) *endSetup {
	t.Helper()
	x := &endSetup{a: newAccess(t, open, "", admission)}
	x.a.Look, x.a.Ask = 20*time.Millisecond, ask
	run := func(name string, id uint64) ServiceMethod {
		return ServiceMethod{Name: name, ID: id, Kind: KindOutput, Stream: func(ctx context.Context, _ Request, _ iter.Seq2[any, error], out func(any) error) (any, error) {
			if err := out("on"); err != nil {
				return nil, err
			}
			<-ctx.Done()
			x.mu.Lock()
			x.ended = append(x.ended, name)
			x.mu.Unlock()
			return nil, nil
		}}
	}
	slow := func(name string, id uint64, describe map[string]any) ServiceMethod {
		return ServiceMethod{Name: name, ID: id, Describe: describe, Handler: func(ctx context.Context, _ Request) (any, error) {
			select {
			case <-ctx.Done():
				x.mu.Lock()
				x.ended = append(x.ended, name)
				x.mu.Unlock()
			case <-time.After(400 * time.Millisecond):
			}
			return nil, nil
		}}
	}
	svc, err := NewService([]ServiceMethod{
		slow("endless", 12, map[string]any{"timeoutS": 0}), slow("short", 13, nil),
		{Name: "echo", ID: 8, Handler: func(_ context.Context, c Request) (any, error) { return c.Args[0], nil }},
		run("watch", 9), run("other", 10), run("node.conn.hold", 11),
	})
	if err != nil {
		t.Fatal(err)
	}
	if x.audit, err = NewAuditLog(AuditOptions{}, time.Now()); err != nil {
		t.Fatal(err)
	}
	x.svc = svc
	rootID, _, _ := OwnRootID(seedOf(7), ProfileClassic)
	list, _ := NewRevocationStore([]RevocationRootConfig{{RootID: rootID}}, "", 0, time.Now())
	x.n = startNode(t, svc, RPCConfig{Access: x.a, Audit: x.audit, Revocations: list}, Limits{})
	return x
}

func (x *endSetup) dial(t *testing.T, tokens ...TokenBundle) *RPCConn {
	return dialAccess(t, x.n, x.svc, tokens, TokenRefsOf(tokens))
}

func (x *endSetup) drop(t *testing.T, b TokenBundle) {
	t.Helper()
	tok, root := signedBy(b.Token, x.a.Authorizer.roots)
	if root == nil {
		t.Fatal("not of this root")
	}
	Revoke(x.a.Authorizer, tok.RevocationIds()[:1])
}

func (x *endSetup) stopped() []string {
	x.mu.Lock()
	defer x.mu.Unlock()
	return slices.Clone(x.ended)
}

func (x *endSetup) logged(kind string) []string {
	var out []string
	for _, e := range AuditEntries(x.audit, 0) {
		if e.Kind == kind {
			out = append(out, e.Detail)
		}
	}
	return out
}

// running opens a stream and takes its first item.
func running(t *testing.T, c *RPCConn, name string) *Stream {
	t.Helper()
	s, err := OpenStreamName(context.Background(), c, name, nil)
	if err != nil {
		t.Fatal(err)
	}
	if v, err := StreamRecv(context.Background(), s); err != nil || v != "on" {
		t.Fatal(name, v, err)
	}
	return s
}

func wantForbidden(t *testing.T, what string, err error) {
	t.Helper()
	if code(err) != CodeForbidden {
		t.Fatalf("%s: %v", what, err)
	}
}

func recvErr(s *Stream) error {
	ctx, cancel := context.WithTimeout(context.Background(), 5*time.Second)
	defer cancel()
	_, err := StreamRecv(ctx, s)
	return err
}

func TestRevocationEndsStream(t *testing.T) {
	x := newEndSetup(t, false, 2*time.Second, time.Hour)
	one, two := accessToken(t, clientID(t), "watch"), accessToken(t, clientID(t), "other")
	c := x.dial(t, one, two)
	s, o := running(t, c, "watch"), running(t, c, "other")
	x.drop(t, one)
	wantForbidden(t, "watch", recvErr(s))
	waitUntil(t, "its handler stops", func() bool { return slices.Equal(x.stopped(), []string{"watch"}) })
	if d := x.logged("forbidden"); !slices.Equal(d, []string{"watch"}) {
		t.Fatal(d)
	}
	time.Sleep(100 * time.Millisecond)
	c.mu.Lock()
	open := CallActive(o.e.st) || o.e.st.Phase == PhaseOpen
	c.mu.Unlock()
	if !open {
		t.Fatal("the stream with the other token has ended")
	}
}

// A check without a decision keeps a stream running only for a short time (8.8, RE8).
func TestUndecidedEndsStream(t *testing.T) {
	x := newEndSetup(t, false, 2*time.Second, time.Hour)
	one := accessToken(t, clientID(t), "watch")
	// the second token of this holder still counts, but its check never comes to an end
	s := running(t, x.dial(t, one, slowToken(t)), "watch")
	x.drop(t, one)
	wantForbidden(t, "watch", recvErr(s))
	waitUntil(t, "its handler stops", func() bool { return slices.Equal(x.stopped(), []string{"watch"}) })
	if b, f := x.logged("busy"), x.logged("forbidden"); !slices.Equal(b, []string{"watch"}) || len(f) != 0 {
		t.Fatal(b, f)
	}
	// a busy computer: twice in a row is no reason to end it
	var u undecided
	want := []bool{true, true, false, true, true, false, false}
	for i, r := range []right{rightBusy, rightBusy, rightAllow, rightBusy, rightBusy, rightBusy, rightDeny} {
		if got := u.goesOn(r); got != want[i] {
			t.Fatal(i, got)
		}
	}
}

func TestStreamEndsWithToken(t *testing.T) {
	x := newEndSetup(t, false, 2*time.Second, 50*time.Millisecond)
	end := time.Now().Add(2 * time.Second).Truncate(time.Second)
	tok := accessCode(t, fmt.Sprintf(`holder(hex:%x); right("watch"); check if time($t), $t < %s;`, clientID(t), end.UTC().Format(time.RFC3339)))
	s := running(t, x.dial(t, tok), "watch")
	wantForbidden(t, "watch", recvErr(s))
	if now := time.Now(); now.Before(end) || now.After(end.Add(2*time.Second)) {
		t.Fatal("not at its end", now, end)
	}
	// nothing is kept beyond the end (8.5, RE3)
	if Authorize(x.a.Authorizer, CallFacts{Peer: clientID(t), Method: "watch", Kind: KindOutput, Now: time.Now()}).Allow {
		t.Fatal("still allowed")
	}
}

func TestAdmissionEndsWithLastToken(t *testing.T) {
	ctx := context.Background()
	x := newEndSetup(t, false, 2*time.Second, time.Hour)
	old := accessToken(t, clientID(t), "echo")
	c := x.dial(t, old)
	if _, err := Describe(ctx, c); err != nil {
		t.Fatal(err)
	}
	hold := running(t, c, "node.conn.hold")
	x.drop(t, old)
	_, err := Describe(ctx, c)
	wantForbidden(t, "$describe", err)
	_, err = InvokeName(ctx, c, "echo", []any{"x"})
	wantForbidden(t, "echo", err)
	wantForbidden(t, "a stream that needs no right", recvErr(hold))
	if d := x.logged("rejected"); !slices.Equal(d, []string{"admission"}) {
		t.Fatal(d)
	}
	fresh := accessToken(t, clientID(t), "echo")
	if err := PresentTokens(ctx, c, []TokenBundle{fresh}); err != nil {
		t.Fatal(err)
	}
	if v, err := InvokeName(ctx, c, "echo", []any{"again"}); err != nil || v != "again" {
		t.Fatal(v, err)
	}
	if _, err := Describe(ctx, c); err != nil {
		t.Fatal(err)
	}
}

func TestTokenThatHoldsAgainAdmits(t *testing.T) { // RE10
	ctx := context.Background()
	x := newEndSetup(t, false, 2*time.Second, time.Hour)
	c := x.dial(t, accessToken(t, clientID(t), "echo"))
	echo := func(what string) error {
		v, err := InvokeName(ctx, c, "echo", []any{what})
		if err == nil && v != what {
			t.Fatal(v)
		}
		return err
	}
	if err := echo("a"); err != nil {
		t.Fatal(err)
	}
	rootID, _, _ := OwnRootID(seedOf(7), ProfileClassic)
	scope := func(maxDays int) {
		SetRootScope(x.a.Authorizer, rootID, &RootScope{Prefixes: []string{""}, MaxDays: maxDays})
	}
	scope(1) // as with a clock that is wrong: the token itself stays as it is
	// the first call after that is already the one that everybody may make (8.8)
	s, err := OpenStream(ctx, c, MethodRevocations, KindOutput, []any{rootID, uint64(0)})
	if err != nil {
		t.Fatal(err)
	}
	if v, err := StreamResult(ctx, s); err != nil || v != uint64(0) {
		t.Fatal(v, err)
	}
	if d := x.logged("rejected"); !slices.Equal(d, []string{"admission"}) {
		t.Fatal(d)
	}
	wantForbidden(t, "without a token", echo("b"))
	scope(0)
	if err := echo("c"); err != nil {
		t.Fatal(err)
	}
	if _, err := Describe(ctx, c); err != nil {
		t.Fatal(err)
	}
	scope(1) // and it can be lost again
	wantForbidden(t, "lost again", echo("d"))
}

func TestCallWithoutLimitEndsWithRight(t *testing.T) { // RE11
	ctx := context.Background()
	x := newEndSetup(t, false, 2*time.Second, time.Hour)
	tok := accessToken(t, clientID(t), "endless", "short")
	c := x.dial(t, tok)
	var wg sync.WaitGroup
	var errs [2]error
	for i, name := range []string{"endless", "short"} {
		wg.Go(func() { _, errs[i] = InvokeName(ctx, c, name, nil) })
	}
	time.Sleep(50 * time.Millisecond)
	x.drop(t, tok)
	wg.Wait()
	wantForbidden(t, "without a maximum duration", errs[0])
	if errs[1] != nil {
		t.Error("with one it runs to its end:", errs[1])
	}
	if e := x.stopped(); !slices.Equal(e, []string{"endless"}) {
		t.Error(e)
	}
}

func TestExpiredTokenAdmitsNobody(t *testing.T) {
	ctx := context.Background()
	x := newEndSetup(t, false, 200*time.Millisecond, time.Hour)
	past := time.Now().Add(-5 * time.Second).UTC().Format(time.RFC3339)
	c := x.dial(t, accessCode(t, fmt.Sprintf(`holder(hex:%x); right("echo"); check if time($t), $t < %s;`, clientID(t), past)))
	if _, err := Describe(ctx, c); code(err) != CodeConnectionLost {
		t.Fatal(err)
	}
	// open: $describe as before, and a stream that needs no right goes on
	y := newEndSetup(t, true, 2*time.Second, 20*time.Millisecond)
	o := y.dial(t)
	if _, err := Describe(ctx, o); err != nil {
		t.Fatal(err)
	}
	running(t, o, "node.conn.hold")
	time.Sleep(150 * time.Millisecond)
	if e := y.stopped(); len(e) != 0 {
		t.Fatal(e)
	}
}

func TestMaxDaysAdmits(t *testing.T) {
	until := func(days int) string {
		return fmt.Sprintf("check if time($t), $t < %s", time.Now().Add(time.Duration(days)*24*time.Hour).UTC().Format(time.RFC3339))
	}
	issued := func(days int) TokenBundle {
		return accessCode(t, fmt.Sprintf(`holder(hex:%x); right("echo"); %s;`, clientID(t), until(days)))
	}
	for _, c := range []struct {
		what string
		b    TokenBundle
		want bool
	}{
		{"5 days", issued(5), true},
		{"20 days", issued(20), false},
		// the holder shortens it itself: tomorrow it could do so again
		{"20 days, a copy with 5", TokenBundle{Token: withCheck(t, issued(20).Token, until(5))}, false},
	} {
		a := newAccess(t, false, "", time.Second)
		a.Authorizer.roots[0].scope = &RootScope{Prefixes: []string{""}, MaxDays: 7}
		if r := AddToken(a.Authorizer, clientID(t), c.b); r != "ok" {
			t.Fatal(c.what, r)
		}
		if got := tokenAdmits(a.Authorizer, clientID(t), time.Now()); got != c.want {
			t.Errorf("%s: admitted %v", c.what, got)
		}
		if got := Authorize(a.Authorizer, CallFacts{Peer: clientID(t), Method: "echo", Now: time.Now()}).Allow; got != c.want {
			t.Errorf("%s: allowed %v", c.what, got)
		}
	}
}

// withCheck adds a block with one check, as a holder does (8.6).
func withCheck(t *testing.T, token []byte, check string) []byte {
	t.Helper()
	tok, err := biscuit.Unmarshal(token)
	if err != nil {
		t.Fatal(err)
	}
	c, err := parser.FromStringCheck(check)
	if err != nil {
		t.Fatal(err)
	}
	b := tok.CreateBlock()
	if err := b.AddCheck(c); err != nil {
		t.Fatal(err)
	}
	if tok, err = tok.Append(rand.Reader, b.Build()); err != nil {
		t.Fatal(err)
	}
	raw, err := tok.Serialize()
	if err != nil {
		t.Fatal(err)
	}
	return raw
}
