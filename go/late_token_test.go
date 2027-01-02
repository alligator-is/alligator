package alligator

import (
	"context"
	"io"
	"net"
	"net/netip"
	"testing"
	"time"
)

// A token that comes while a connection to its peer is being made, or while there is another one than the
// one it came over (PLANUNG CI45). Same cases as js/src/late-token.test.ts and rust/tests/late_token.rs.

// soon calls echo and fails if the answer takes as long as an admission that nothing ends early (8.10).
func soon(t *testing.T, what string, c *RPCConn) {
	t.Helper()
	t0 := time.Now()
	ctx, cancel := context.WithTimeout(context.Background(), 8*time.Second)
	defer cancel()
	if v, err := InvokeName(ctx, c, "echo", []any{"hi"}); err != nil || v != "hi" {
		t.Fatalf("%s: %v %v after %v", what, v, err, time.Since(t0))
	}
}

// heldBack passes one connection on to addr, but only once goOn is closed; came is closed when it is there.
func heldBack(t *testing.T, addr string) (at string, came, goOn chan struct{}) {
	t.Helper()
	ln, err := net.Listen("tcp", "127.0.0.1:0")
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { ln.Close() })
	came, goOn = make(chan struct{}), make(chan struct{})
	go func() {
		c, err := ln.Accept()
		if err != nil {
			return
		}
		defer c.Close()
		close(came)
		<-goOn
		up, err := net.Dial("tcp", addr)
		if err != nil {
			return
		}
		defer up.Close()
		go io.Copy(up, c)
		io.Copy(c, up)
	}()
	return ln.Addr().String(), came, goOn
}

// B dials A, and meanwhile an invitation of A gives it a token over another connection, which then ends.
// The HELLO of the new one does not name the token, and A has forgotten it with the last connection.
func TestTokenWhileDialing(t *testing.T) {
	aDir := confirmDir(t, 1, "classic")
	a := runOrFail(t, aDir, RunOptions{Methods: redeemMethods})
	b := runOrFail(t, confirmDir(t, 2, "classic"), RunOptions{})
	at, came, goOn := heldBack(t, a.Addresses[0])
	type result struct {
		c   *RPCConn
		err error
	}
	got := make(chan result, 1)
	go func() {
		c, err := NodeDial(context.Background(), b, a.PeerID, [][]byte{SocketMultiaddr(netip.MustParseAddrPort(at))})
		got <- result{c, err}
	}()
	<-came // its HELLO is made
	_, text := inviteTextOf(t, aDir, a.PeerID, a.Addresses[0], InviteCreate{})
	acc, err := AcceptInvite(context.Background(), b, text, nil)
	if err != nil {
		t.Fatal(err)
	}
	CloseRPC(acc.Conn)
	eventually(t, "A still has the first connection", func() bool { return len(liveConns(a, b.PeerID)) == 0 })
	close(goOn)
	r := <-got
	if r.err != nil {
		t.Fatal(r.err)
	}
	soon(t, "over the new connection", r.c)
	presented := func(c *RPCConn) int {
		c.mu.Lock()
		defer c.mu.Unlock()
		return len(c.shown)
	}
	if n := presented(r.c); n != 1 {
		t.Fatal(n, "tokens presented, want the late one")
	}
	// the next connection names it in its HELLO, and nothing more goes out
	c, err := NodeDial(context.Background(), b, a.PeerID, [][]byte{SocketMultiaddr(netip.MustParseAddrPort(a.Addresses[0]))})
	if err != nil {
		t.Fatal(err)
	}
	soon(t, "over the next connection", c)
	if n := presented(c); n != 0 {
		t.Fatal(n, "tokens presented again")
	}
}

// Accepting an invitation counts on every open connection between the two, in both directions, not only on
// the one it went over: here B dials A once more while A still confirms.
func TestInviteCountsOnOtherConnections(t *testing.T) {
	aDir := confirmDir(t, 1, "classic")
	var b *RunningNode
	var inv Invite
	var other *RPCConn
	a := runOrFail(t, aDir, RunOptions{Methods: redeemMethods, OnInvite: func(p InvitePending) bool {
		var err error
		other, err = NodeDial(context.Background(), b, inv.PeerID, inv.Addrs)
		return err == nil
	}})
	b = runOrFail(t, confirmDir(t, 2, "classic"), RunOptions{Methods: redeemMethods})
	var text string
	inv, text = inviteTextOf(t, aDir, a.PeerID, a.Addresses[0], InviteCreate{Mutual: true, Confirm: true, ConfirmSet: true})
	acc, err := AcceptInvite(context.Background(), b, text, []string{"visitors"})
	if err != nil {
		t.Fatal(err)
	}
	if other == acc.Conn {
		t.Fatal("no second connection")
	}
	soon(t, "B at A", other)
	back := liveConns(a, b.PeerID)
	if len(back) == 0 {
		t.Fatal("no connection at A")
	}
	for _, c := range back {
		soon(t, "A at B", c)
	}
}
