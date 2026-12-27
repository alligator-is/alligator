package alligator

import (
	"bytes"
	"context"
	"crypto/ed25519"
	"encoding/hex"
	"errors"
	"fmt"
	"iter"
	"os"
	"sync/atomic"
	"testing"
	"time"

	"github.com/eclipse-biscuit/biscuit-go/v2"
	"github.com/eclipse-biscuit/biscuit-go/v2/parser"
)

// Root with seed 7 as in js/src/access.test.ts; client seed 1, server seed 2 (cfgs).
func accessToken(t *testing.T, holder []byte, rights ...string) TokenBundle {
	t.Helper()
	code := fmt.Sprintf("holder(hex:%x);", holder)
	for _, r := range rights {
		code += fmt.Sprintf(` right(%q);`, r)
	}
	return accessCode(t, code)
}

// accessCode is a token of the same root with this code, for 30 days.
func accessCode(t *testing.T, code string) TokenBundle {
	t.Helper()
	code += fmt.Sprintf(` check if time($t), $t < %s;`, time.Now().Add(30*24*time.Hour).UTC().Format(time.RFC3339))
	b := biscuit.NewBuilder(ed25519.NewKeyFromSeed(seedOf(7)))
	blk, err := parser.FromStringBlock(code)
	if err != nil {
		t.Fatal(err)
	}
	if err := b.AddBlock(blk); err != nil {
		t.Fatal(err)
	}
	tok, err := b.Build()
	if err != nil {
		t.Fatal(err)
	}
	data, err := tok.Serialize()
	if err != nil {
		t.Fatal(err)
	}
	return TokenBundle{Token: data}
}

func accessService(t *testing.T) *Service {
	t.Helper()
	svc, err := NewService([]ServiceMethod{
		{Name: "echo", ID: 8, Handler: func(_ context.Context, c Request) (any, error) { return c.Args[0], nil }},
		{Name: "secret", ID: 9, Handler: func(context.Context, Request) (any, error) { return "secret", nil }},
	})
	if err != nil {
		t.Fatal(err)
	}
	return svc
}

func newAccess(t *testing.T, open bool, dir string, admission time.Duration) *Access {
	t.Helper()
	server, _ := NewIdentity(seedOf(2), ProfileClassic)
	rootID, _, _ := OwnRootID(seedOf(7), ProfileClassic)
	az, err := NewAuthorizer(AuthorizerOptions{Profile: ProfileClassic, Node: []byte(server.PeerID), Roots: [][]byte{rootID}})
	if err != nil {
		t.Fatal(err)
	}
	store, err := NewTokenStore(dir, 0)
	if err != nil {
		t.Fatal(err)
	}
	return &Access{Authorizer: az, Open: open, Store: store, Admission: admission}
}

func dialAccess(t *testing.T, n *testNode, svc *Service, tokens []TokenBundle, refs [][]byte) *RPCConn {
	t.Helper()
	hc, _ := cfgs(t)
	sc, err := dialTest(context.Background(), n, hc, Hello{ManifestHash: svc.ManifestHash, TokenRefs: refs})
	if err != nil {
		t.Fatal(err)
	}
	c := ServeRPC(sc, svc, RPCConfig{Tokens: tokens})
	t.Cleanup(func() { CloseRPC(c) })
	return c
}

func clientID(t *testing.T) []byte {
	id, _ := NewIdentity(seedOf(1), ProfileClassic)
	return []byte(id.PeerID)
}

func TestAccessHelloTokenAndStore(t *testing.T) {
	ctx := context.Background()
	dir := t.TempDir()
	a := newAccess(t, false, dir, 2*time.Second)
	svc := accessService(t)
	n := startNode(t, svc, RPCConfig{Access: a}, Limits{})
	tok := accessToken(t, clientID(t), "echo")
	c := dialAccess(t, n, svc, []TokenBundle{tok}, TokenRefsOf([]TokenBundle{tok}))
	if v, err := InvokeName(ctx, c, "echo", []any{"hi"}); err != nil || v != "hi" {
		t.Fatal(v, err)
	}
	if _, err := InvokeName(ctx, c, "secret", nil); code(err) != CodeForbidden {
		t.Fatal(err)
	}
	if _, err := Describe(ctx, c); err != nil {
		t.Fatal(err)
	}
	files, _ := os.ReadDir(dir)
	if len(files) != 1 || files[0].Name() != hex.EncodeToString(TokenRef(tok.Token)) {
		t.Fatal(files)
	}
	// Second connection: token from the store, the client no longer hands it out.
	c2 := dialAccess(t, n, svc, nil, TokenRefsOf([]TokenBundle{tok}))
	if v, err := InvokeName(ctx, c2, "echo", []any{"again"}); err != nil || v != "again" {
		t.Fatal(v, err)
	}
	// With the last connection the peer's tokens are dropped (8.5).
	CloseRPC(c)
	CloseRPC(c2)
	deadline := time.Now().Add(2 * time.Second)
	for PeerTokenCount(a.Authorizer, clientID(t)) != 0 {
		if time.Now().After(deadline) {
			t.Fatal("tokens not removed")
		}
		time.Sleep(10 * time.Millisecond)
	}
	s2, _ := NewTokenStore(dir, 0)
	if _, ok := StoreGet(s2, TokenRef(tok.Token)); !ok {
		t.Fatal("store on disk")
	}
}

func TestAccessClosedModeDefersCalls(t *testing.T) {
	ctx := context.Background()
	svc := accessService(t)
	n := startNode(t, svc, RPCConfig{Access: newAccess(t, false, "", 2*time.Second)}, Limits{})
	c := dialAccess(t, n, svc, nil, nil)
	res := make(chan any, 1)
	go func() {
		v, err := InvokeName(ctx, c, "echo", []any{"later"})
		if err != nil {
			v = err
		}
		res <- v
	}()
	select {
	case v := <-res:
		t.Fatal("answered before admission:", v)
	case <-time.After(150 * time.Millisecond):
	}
	if err := PresentTokens(ctx, c, []TokenBundle{accessToken(t, clientID(t), "echo")}); err != nil {
		t.Fatal(err)
	}
	if v := <-res; v != "later" {
		t.Fatal(v)
	}
}

// $goaway loses no deferred call (6.6, 8.10).
func TestAccessGoawayKeepsDeferredCalls(t *testing.T) {
	ctx, cancel := context.WithTimeout(context.Background(), 10*time.Second)
	defer cancel()
	svc := accessService(t)
	redeemed := make(chan TokenBundle)
	invite := func(context.Context, InviteQuery) (any, TokenBundle, error) { return "welcome", <-redeemed, nil }
	n := startNode(t, svc, RPCConfig{Access: newAccess(t, false, "", 2*time.Second), Invite: invite}, Limits{})
	call := func(c *RPCConn, method uint64, args ...any) chan any {
		res := make(chan any, 1)
		go func() {
			v, err := Invoke(ctx, c, method, args)
			if err != nil {
				v = err
			}
			res <- v
		}()
		return res
	}
	// the own $goaway: the call did not run and may be repeated elsewhere
	c := dialAccess(t, n, svc, nil, nil)
	res, server := call(c, 8, "a"), <-n.conns
	waitUntil(t, "call waits", func() bool { return OpenCalls(server) == 1 })
	GoawayRPC(server, GoawayDuplicate, 0, 0)
	var ce *CallError
	if err, _ := (<-res).(error); !errors.As(err, &ce) || ce.Code != CodeGoingAway {
		t.Fatal(err)
	}
	<-RPCDone(server)
	// the $goaway of the caller while its $invite runs: its call still runs
	c = dialAccess(t, n, svc, nil, nil)
	invited := call(c, MethodInvite)
	res, server = call(c, 8, "b"), <-n.conns
	waitUntil(t, "call waits", func() bool { return OpenCalls(server) == 2 })
	GoawayRPC(c, GoawayDuplicate, 0, 0)
	waitUntil(t, "$goaway arrived", func() bool { _, ok := GoawayReceived(server); return ok })
	redeemed <- accessToken(t, clientID(t), "echo")
	if v, w := <-invited, <-res; v != "welcome" || w != "b" {
		t.Fatal(v, w)
	}
	<-RPCDone(c)
}

// A stranger that goes away does not stay until the deadline (6.6, 8.10, DX20).
func TestAccessGoawayOfAStranger(t *testing.T) {
	ctx, cancel := context.WithTimeout(context.Background(), 4*time.Second) // all six before the first deadline
	defer cancel()
	svc := accessService(t)
	n := startNode(t, svc, RPCConfig{Access: newAccess(t, false, "", 5*time.Second)}, Limits{})
	for range 6 {
		c := dialAccess(t, n, svc, nil, nil)
		res := make(chan error, 1)
		go func() {
			_, err := Invoke(ctx, c, 8, []any{"a"})
			res <- err
		}()
		server := <-n.conns
		waitUntil(t, "call waits", func() bool { return OpenCalls(server) == 1 })
		GoawayRPC(c, GoawayEnd, 0, 0)
		var ce *CallError
		if err := <-res; !errors.As(err, &ce) || ce.Code != CodeGoingAway {
			t.Fatal(err)
		}
		for _, x := range []*RPCConn{c, server} {
			select {
			case <-RPCDone(x):
			case <-ctx.Done():
				t.Fatal("still open")
			}
		}
	}
}

// $goaway while the tokens are fetched (6.6, 8.10, DX18): without them the caller will not be
// admitted, so its call gets 421 at once instead of the end of the deadline. If the token is on
// its way, the call runs.
func TestAccessGoawayWhileTokensAreFetched(t *testing.T) {
	svc := accessService(t)
	n := startNode(t, svc, RPCConfig{Access: newAccess(t, false, "", 5*time.Second)}, Limits{})
	hc, _ := cfgs(t)
	tok := accessToken(t, clientID(t), "echo")
	refs := [][]byte{TokenRef(tok.Token)}
	call := Frame{Type: FrameCall, ID: 1, Method: 8, Args: []any{"a"}}
	goaway := Frame{Type: FrameNotify, Method: MethodGoaway, Args: []any{uint64(GoawayDuplicate)}}
	// the answer to call 1; a call of the node ($token) is answered with the frames of onCall
	answer := func(refs [][]byte, first []Frame, onCall func(id uint64) []Frame) Frame {
		sc, err := dialTest(context.Background(), n, hc, Hello{ManifestHash: svc.ManifestHash, TokenRefs: refs})
		if err != nil {
			t.Fatal(err)
		}
		defer sc.Conn.Close()
		say := func(fs ...Frame) {
			b, err := EncodeFrames(fs...)
			if err == nil {
				err = Send(sc, b)
			}
			if err != nil {
				t.Fatal(err)
			}
		}
		say(first...)
		sc.Conn.SetReadDeadline(time.Now().Add(3 * time.Second))
		for {
			msg, err := Recv(sc)
			if err != nil {
				t.Fatal("no answer to the waiting call: ", err)
			}
			fs, err := DecodeFrames(msg)
			if err != nil {
				t.Fatal(err)
			}
			for _, f := range fs {
				if f.Type == FrameCall {
					say(onCall(f.ID)...)
				} else if f.ID == 1 && f.Type != FrameNotify {
					return f
				}
			}
		}
	}
	refused := func(f Frame) {
		t.Helper()
		if f.Type != FrameError || f.Code != CodeGoingAway {
			t.Fatalf("answer %+v", f)
		}
	}
	away := func(id uint64) Frame { return Frame{Type: FrameError, ID: id, Code: CodeGoingAway} }
	// before the node has asked for the token, or just after
	refused(answer(refs, []Frame{call, goaway}, func(id uint64) []Frame { return []Frame{away(id)} }))
	refused(answer(refs, []Frame{call}, func(id uint64) []Frame { return []Frame{goaway, away(id)} }))
	// the call comes after the $goaway, and a call of the node keeps the connection open
	for range 2 {
		<-n.conns
	}
	go func() { Invoke(context.Background(), <-n.conns, 8, nil) }()
	refused(answer(nil, []Frame{{Type: FrameCall, ID: 3, Method: MethodPing}}, func(uint64) []Frame { return []Frame{goaway, call} }))
	// the token is on its way: the call runs
	f := answer(refs, []Frame{call}, func(id uint64) []Frame {
		return []Frame{goaway, {Type: FrameDone, ID: id, Value: BundleValue(tok), HasValue: true}}
	})
	if f.Type != FrameDone || f.Value != "a" {
		t.Fatalf("answer %+v", f)
	}
}

// What arrives for a deferred call is kept, a cancelled one never runs (6.2, 8.10).
func TestAccessDeferredStream(t *testing.T) {
	ctx, cancel := context.WithTimeout(context.Background(), 10*time.Second)
	defer cancel()
	var runs atomic.Int32
	svc, err := NewService([]ServiceMethod{{Name: "join", ID: 10, Kind: KindInput, Stream: func(_ context.Context, _ Request, in iter.Seq2[any, error], _ func(any) error) (any, error) {
		runs.Add(1)
		s := ""
		for v, err := range in {
			if err != nil {
				return nil, err
			}
			s += v.(string)
		}
		return s, nil
	}}})
	if err != nil {
		t.Fatal(err)
	}
	n := startNode(t, svc, RPCConfig{Access: newAccess(t, false, "", 2*time.Second)}, Limits{})
	tok := accessToken(t, clientID(t), "join")
	send := func(c *RPCConn, text string) *Stream {
		t.Helper()
		s, err := OpenStream(ctx, c, 10, KindInput, nil)
		if err != nil {
			t.Fatal(err)
		}
		for _, x := range text {
			if err := StreamSend(ctx, s, string(x)); err != nil {
				t.Fatal(err)
			}
		}
		return s
	}
	result := func(s *Stream, want string) {
		t.Helper()
		if err := StreamCloseSend(s); err != nil {
			t.Fatal(err)
		}
		if v, err := StreamResult(ctx, s); err != nil || v != want {
			t.Fatal(v, err)
		}
	}
	// the node still has to fetch the token from the HELLO when the items arrive
	c := dialAccess(t, n, svc, []TokenBundle{tok}, [][]byte{TokenRef(tok.Token)})
	accepted(n, c)
	result(send(c, "abc"), "abc")
	CloseRPC(c)
	time.Sleep(100 * time.Millisecond)

	// not admitted yet: a cancelled call is answered at once and its ID is free again
	d := dialAccess(t, n, svc, nil, nil)
	node := accepted(n, d)
	gone := send(d, "xyz")
	time.Sleep(100 * time.Millisecond)
	if BufferedBytes(node) == 0 {
		t.Fatal("does not count in the byte budget")
	}
	StreamCancel(gone)
	time.Sleep(100 * time.Millisecond)
	d.mu.Lock()
	open := len(d.out)
	d.mu.Unlock()
	if open != 0 || BufferedBytes(node) != 0 {
		t.Fatal("not answered", open, BufferedBytes(node))
	}
	again := send(d, "de")
	if again.e.id != gone.e.id {
		t.Fatal(again.e.id, gone.e.id)
	}
	if err := PresentTokens(ctx, d, []TokenBundle{tok}); err != nil {
		t.Fatal(err)
	}
	if err := StreamSend(ctx, again, "f"); err != nil {
		t.Fatal(err)
	}
	result(again, "def")
	if runs.Load() != 2 || BufferedBytes(node) != 0 {
		t.Fatal(runs.Load(), BufferedBytes(node))
	}
}

func TestAccessClosedWithoutValidToken(t *testing.T) {
	svc := accessService(t)
	n := startNode(t, svc, RPCConfig{Access: newAccess(t, false, "", 200*time.Millisecond)}, Limits{})
	server, _ := NewIdentity(seedOf(2), ProfileClassic)
	// Token of another peer: holder does not match, the peer is not admitted.
	tok := accessToken(t, []byte(server.PeerID), "echo")
	c := dialAccess(t, n, svc, []TokenBundle{tok}, TokenRefsOf([]TokenBundle{tok}))
	if _, err := InvokeName(context.Background(), c, "echo", []any{"x"}); code(err) != CodeConnectionLost {
		t.Fatal(err)
	}
}

// The node dialed itself (e.g. to its relay): after the deadline it does not close,
// CALLs of the peer without a token get 403 (8.10, finding in 4b.6).
func TestAccessOwnConnectionStaysOpen(t *testing.T) {
	ctx := context.Background()
	svc := accessService(t)
	n := startNode(t, svc, RPCConfig{Access: newAccess(t, true, "", 0)}, Limits{})
	rootID, _, _ := OwnRootID(seedOf(7), ProfileClassic)
	az, err := NewAuthorizer(AuthorizerOptions{Profile: ProfileClassic, Node: clientID(t), Roots: [][]byte{rootID}})
	if err != nil {
		t.Fatal(err)
	}
	store, _ := NewTokenStore("", 0)
	hc, _ := cfgs(t)
	sc, err := dialTest(ctx, n, hc, Hello{ManifestHash: svc.ManifestHash})
	if err != nil {
		t.Fatal(err)
	}
	own := ServeRPC(sc, svc, RPCConfig{Access: &Access{Authorizer: az, Store: store, Admission: 200 * time.Millisecond}})
	t.Cleanup(func() { CloseRPC(own) })
	back := <-n.conns
	if _, err := Describe(ctx, own); err != nil { // lifts the responder's send block (B7)
		t.Fatal(err)
	}
	if _, err := InvokeName(ctx, back, "echo", []any{"x"}); code(err) != CodeForbidden {
		t.Fatal("held back, then 403:", err)
	}
	if _, err := InvokeName(ctx, back, "echo", []any{"y"}); code(err) != CodeForbidden {
		t.Fatal(err)
	}
	time.Sleep(100 * time.Millisecond)
	if _, err := Describe(ctx, own); err != nil {
		t.Fatal("the own connection stays open:", err)
	}
}

func TestAccessOpenMode(t *testing.T) {
	ctx := context.Background()
	svc := accessService(t)
	n := startNode(t, svc, RPCConfig{Access: newAccess(t, true, "", 0)}, Limits{})
	c := dialAccess(t, n, svc, nil, nil)
	if _, err := Describe(ctx, c); err != nil {
		t.Fatal(err)
	}
	if _, err := InvokeName(ctx, c, "echo", []any{"x"}); code(err) != CodeForbidden {
		t.Fatal(err)
	}
}

// Only who may be admitted sees the tokens of the node (8.7, 8.10, PLANUNG GZ14).
func TestAccessTokensShown(t *testing.T) {
	ctx := context.Background()
	svc := accessService(t)
	server, _ := NewIdentity(seedOf(2), ProfileClassic)
	own := accessCode(t, fmt.Sprintf(`holder(hex:%x); right("payroll"); group("zone:ch");`, []byte(server.PeerID)))
	ask := func(c *RPCConn) error {
		v, err := Invoke(ctx, c, MethodToken, []any{c.SC.RemoteHello.TokenRefs[0]})
		if err == nil && !bytes.Equal(v.([]any)[0].([]byte), own.Token) {
			t.Fatal("another token")
		}
		return err
	}
	for _, open := range []bool{false, true} {
		a := newAccess(t, open, "", 300*time.Millisecond)
		n := startNode(t, svc, RPCConfig{Access: a, Tokens: []TokenBundle{own}}, Limits{})
		// a stranger: like any other call without admission, and also in the open mode nothing
		want := uint64(CodeConnectionLost)
		if open {
			want = CodeForbidden
		}
		stranger := dialAccess(t, n, svc, nil, nil)
		if err := ask(stranger); code(err) != want {
			t.Fatal(open, err)
		}
		if open {
			// but the application may show one to it, e.g. before it calls back
			if err := PresentTokens(ctx, <-n.conns, []TokenBundle{own}); err != nil {
				t.Fatal(err)
			}
			if err := ask(stranger); err != nil {
				t.Fatal(err)
			}
		}
		tok := accessToken(t, clientID(t), "echo")
		c := dialAccess(t, n, svc, []TokenBundle{tok}, TokenRefsOf([]TokenBundle{tok}))
		if err := ask(c); err != nil {
			t.Fatal(open, err)
		}
		// once its token is revoked it stays connected, but sees nothing any more
		b, _ := biscuit.Unmarshal(tok.Token)
		Revoke(a.Authorizer, [][]byte{b.RevocationIds()[0]})
		if err := ask(c); code(err) != CodeForbidden {
			t.Fatal(open, err)
		}
	}
	// what waits is answered as soon as the peer is admitted: with $present, or by an invitation
	tok := accessToken(t, clientID(t), "echo")
	hook := func(context.Context, InviteQuery) (any, TokenBundle, error) { return "in", tok, nil }
	for name, admit := range map[string]func(*RPCConn) error{
		"$present": func(c *RPCConn) error { return PresentTokens(ctx, c, []TokenBundle{tok}) },
		"$invite":  func(c *RPCConn) error { _, err := Invoke(ctx, c, MethodInvite, nil); return err },
	} {
		n := startNode(t, svc, RPCConfig{Access: newAccess(t, false, "", 2*time.Second), Tokens: []TokenBundle{own}, Invite: hook}, Limits{})
		c := dialAccess(t, n, svc, nil, nil)
		got := make(chan error, 1)
		go func() { got <- ask(c) }()
		select {
		case err := <-got:
			t.Fatal(name, "answered before admission:", err)
		case <-time.After(100 * time.Millisecond):
		}
		if err := admit(c); err != nil {
			t.Fatal(name, err)
		}
		if err := <-got; err != nil {
			t.Fatal(name, err)
		}
	}
}

// A node shows its tokens to whom it has dialed, admitted or not (8.7, PLANUNG GZ14).
func TestAccessTokensShownToTheDialed(t *testing.T) {
	ctx := context.Background()
	svc := accessService(t)
	n := startNode(t, svc, RPCConfig{Access: newAccess(t, true, "", 0)}, Limits{})
	rootID, _, _ := OwnRootID(seedOf(7), ProfileClassic)
	az, err := NewAuthorizer(AuthorizerOptions{Profile: ProfileClassic, Node: clientID(t), Roots: [][]byte{rootID}})
	if err != nil {
		t.Fatal(err)
	}
	store, _ := NewTokenStore("", 0)
	tok := accessToken(t, clientID(t), "echo")
	hc, _ := cfgs(t)
	sc, err := dialTest(ctx, n, hc, Hello{ManifestHash: svc.ManifestHash, TokenRefs: TokenRefsOf([]TokenBundle{tok})})
	if err != nil {
		t.Fatal(err)
	}
	c := ServeRPC(sc, svc, RPCConfig{Access: &Access{Authorizer: az, Store: store}, Tokens: []TokenBundle{tok}})
	t.Cleanup(func() { CloseRPC(c) })
	if v, err := InvokeName(ctx, c, "echo", []any{"hi"}); err != nil || v != "hi" {
		t.Fatal(v, err)
	}
	if v, err := Invoke(ctx, <-n.conns, MethodToken, []any{TokenRef(tok.Token)}); err != nil || !bytes.Equal(v.([]any)[0].([]byte), tok.Token) {
		t.Fatal(v, err)
	}
}

func TestAccessRevoke(t *testing.T) {
	ctx := context.Background()
	a := newAccess(t, false, "", 0)
	svc := accessService(t)
	n := startNode(t, svc, RPCConfig{Access: a}, Limits{})
	tok := accessToken(t, clientID(t), "echo")
	c := dialAccess(t, n, svc, []TokenBundle{tok}, TokenRefsOf([]TokenBundle{tok}))
	if v, err := InvokeName(ctx, c, "echo", []any{"a"}); err != nil || v != "a" {
		t.Fatal(v, err)
	}
	b, _ := biscuit.Unmarshal(tok.Token)
	Revoke(a.Authorizer, [][]byte{b.RevocationIds()[0]})
	if _, err := InvokeName(ctx, c, "echo", []any{"b"}); code(err) != CodeForbidden {
		t.Fatal(err)
	}
}

// The own tokens for a peer are chosen once for each accepted connection (PLANUNG TE2).
func TestOwnTokensChosenOnce(t *testing.T) {
	server, _ := NewIdentity(seedOf(2), ProfileClassic)
	tok := accessToken(t, []byte(server.PeerID), "echo")
	var asked atomic.Int32
	svc := accessService(t)
	n := startNode(t, svc, RPCConfig{Access: newAccess(t, true, "", 2*time.Second), TokensFor: func(PeerID) []TokenBundle {
		asked.Add(1)
		return []TokenBundle{tok}
	}}, Limits{})
	c := dialAccess(t, n, svc, nil, nil)
	if _, err := InvokeName(context.Background(), c, "echo", []any{"a"}); code(err) != CodeForbidden {
		t.Fatal(err)
	}
	<-n.conns
	if got := asked.Load(); got != 1 {
		t.Fatalf("chosen %d times", got)
	}
}

func TestTokenStoreLimit(t *testing.T) {
	s, _ := NewTokenStore("", 2)
	id := clientID(t)
	toks := []TokenBundle{accessToken(t, id, "a"), accessToken(t, id, "b"), accessToken(t, id, "c")}
	for _, b := range toks {
		if err := StorePut(s, b); err != nil {
			t.Fatal(err)
		}
	}
	if _, ok := StoreGet(s, TokenRef(toks[0].Token)); ok {
		t.Fatal("oldest not evicted")
	}
	if b, ok := StoreGet(s, TokenRef(toks[2].Token)); !ok || !bytes.Equal(b.Token, toks[2].Token) {
		t.Fatal("newest missing")
	}
}
