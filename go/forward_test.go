package alligator

// Port forwarding (SPEC 12.6, PLANUNG PW): a program reaches a TCP target behind a node over a
// duplex call; with it the right, its end while the connection runs, and the limits. The same cases
// as in js/src/forward.test.ts.

import (
	"bytes"
	"context"
	"crypto/sha256"
	"encoding/hex"
	"errors"
	"fmt"
	"io"
	"net"
	"slices"
	"strings"
	"sync"
	"sync/atomic"
	"testing"
	"time"

	"github.com/eclipse-biscuit/biscuit-go/v2"
)

const forwardRight = `right("node.forward.open"); `

// tcpListener hands every connection to on, in an own goroutine; open counts those it still runs for.
func tcpListener(t *testing.T, on func(*net.TCPConn)) (addr string, open *atomic.Int32) {
	t.Helper()
	ln, err := net.Listen("tcp", "127.0.0.1:0")
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { ln.Close() })
	open = &atomic.Int32{}
	go func() {
		for {
			c, err := ln.Accept()
			if err != nil {
				return
			}
			open.Add(1)
			go func() {
				defer open.Add(-1)
				on(c.(*net.TCPConn))
			}()
		}
	}()
	return ln.Addr().String(), open
}

func echoTCP(c *net.TCPConn) {
	io.Copy(c, c)
	c.Close()
}

type forwardNode struct {
	conn, in *RPCConn
	access   *Access
	audit    *AuditLog
	token    TokenBundle
}

// startForward: a node with these targets, and a connection of the client with a token of this content.
func startForward(t *testing.T, targets map[string]string, code string, limits ForwardLimits) forwardNode {
	t.Helper()
	svc, err := NewService(ForwardMethodsWith(targets, limits))
	if err != nil {
		t.Fatal(err)
	}
	l, _ := NewAuditLog(AuditOptions{Log: &LogConfig{KeepDays: 30, IPDays: 7, Access: true}}, time.Now())
	a := newAccess(t, false, "", 2*time.Second)
	n := startNode(t, svc, RPCConfig{Access: a, Audit: l}, Limits{})
	tok := nodeToken(t, seedOf(7), clientID(t), code)
	c := dialAccess(t, n, svc, []TokenBundle{tok}, TokenRefsOf([]TokenBundle{tok}))
	return forwardNode{c, accepted(n, c), a, l, tok}
}

func (n forwardNode) details(kind string) (out []string) {
	for _, e := range AuditEntries(n.audit, 0) {
		if e.Kind == kind {
			out = append(out, e.Detail)
		}
	}
	return
}

// forwardListener: a listener of the caller; each connection goes to the target name. ends gets how.
func forwardListener(t *testing.T, c *RPCConn, name string) (addr string, ends chan error) {
	ends = make(chan error, 16)
	addr, _ = tcpListener(t, func(p *net.TCPConn) { ends <- ForwardTo(context.Background(), c, name, p) })
	return addr, ends
}

func dialTCP(t *testing.T, addr string) *net.TCPConn {
	t.Helper()
	c, err := net.Dial("tcp", addr)
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { c.Close() })
	return c.(*net.TCPConn)
}

// says the code and the text of a call error.
func said(err error) string {
	var ce *CallError
	if errors.As(err, &ce) {
		return strings.TrimSpace(fmt.Sprint(ce.Code, " ", ce.Message))
	}
	return fmt.Sprint(err)
}

func wantSaid(t *testing.T, what string, err error, want string) {
	t.Helper()
	if got := said(err); got != want {
		t.Errorf("%s: %s, not %s", what, got, want)
	}
}

func TestForwardBytesBothWays(t *testing.T) {
	// the target answers only once the caller has ended its direction
	sum, open1 := tcpListener(t, func(c *net.TCPConn) {
		h := sha256.New()
		io.Copy(h, c)
		io.WriteString(c, hex.EncodeToString(h.Sum(nil)))
		c.Close()
	})
	zeros := bytes.Repeat([]byte{5}, 3_000_000)
	source, open2 := tcpListener(t, func(c *net.TCPConn) {
		c.Write(zeros)
		c.CloseWrite()
		io.Copy(io.Discard, c)
		c.Close()
	})
	n := startForward(t, map[string]string{"sum": sum, "source": source}, forwardRight, DefaultForwardLimits)
	at, ends := forwardListener(t, n.conn, "sum")
	big := make([]byte, 2_000_000)
	for i := range big {
		big[i] = byte(i * 7)
	}
	// several at once over one Alligator connection, one of them without a byte
	var wg sync.WaitGroup
	for _, b := range [][]byte{big, []byte("short"), {}} {
		c := dialTCP(t, at)
		wg.Go(func() {
			c.Write(b)
			c.CloseWrite()
			got, err := io.ReadAll(c)
			if want := fmt.Sprintf("%x", sha256.Sum256(b)); err != nil || string(got) != want {
				t.Error(len(b), string(got), err)
			}
		})
	}
	wg.Wait()
	from, ends2 := forwardListener(t, n.conn, "source")
	c := dialTCP(t, from)
	if got, err := io.ReadAll(c); err != nil || !bytes.Equal(got, zeros) {
		t.Error(len(got), err)
	}
	c.Close()
	for _, ch := range []chan error{ends, ends, ends, ends2} {
		if err := <-ch; err != nil {
			t.Error(err)
		}
	}
	untilOK(t, "nothing left open", func() bool {
		return OpenCalls(n.conn) == 0 && OpenCalls(n.in) == 0 && open1.Load()+open2.Load() == 0
	})
	// with log.access each forwarding is an entry, without the name of the target (9.3, PW8)
	if got := n.details("call"); !slices.Equal(got, slices.Repeat([]string{ForwardOpen}, 4)) {
		t.Error(got)
	}
}

func TestForwardRefused(t *testing.T) {
	ctx, cancel := context.WithTimeout(context.Background(), 30*time.Second)
	defer cancel()
	echo, open := tcpListener(t, echoTCP)
	gone, err := net.Listen("tcp", "127.0.0.1:0")
	if err != nil {
		t.Fatal(err)
	}
	nobody := gone.Addr().String()
	gone.Close()
	limits := DefaultForwardLimits
	limits.Open = 2
	n := startForward(t, map[string]string{"ssh": echo, "web": echo, "gone": nobody},
		forwardRight+`check if arg(0, "ssh") or arg(0, "gone") or arg(0, "other");`, limits)
	start := func(args ...any) *Stream {
		t.Helper()
		s, err := OpenStreamName(ctx, n.conn, ForwardOpen, args)
		if err != nil {
			t.Fatal(err)
		}
		return s
	}
	end := func(first any, args ...any) error {
		s := start(args...)
		if first != nil {
			StreamSend(ctx, s, first)
		}
		_, err := StreamRecv(ctx, s)
		return err
	}
	wantSaid(t, "unknown name", end(nil, "other"), "404 no such target")
	wantSaid(t, "the token names other targets", end(nil, "web"), "403")
	wantSaid(t, "two arguments", end(nil, "ssh", "x"), "400 args[1]: unknown")
	wantSaid(t, "text", end("text", "ssh"), "400 input: type")
	wantSaid(t, "nobody there", end(nil, "gone"), "503 target not reachable")
	// two at once for each target; a free place is given again
	try := func(b byte) *Stream {
		t.Helper()
		s := start("ssh")
		StreamSend(ctx, s, []byte{b})
		if v, err := StreamRecv(ctx, s); err != nil || !bytes.Equal(v.([]byte), []byte{b}) {
			t.Fatal(v, err)
		}
		return s
	}
	a := try(1)
	try(2)
	wantSaid(t, "a third one", end(nil, "ssh"), "429 forwarded connections")
	StreamCancel(a)
	untilOK(t, "the cancelled one is closed", func() bool { return open.Load() == 1 })
	try(3)
	// the end of the Alligator connection closes what is open at the target
	CloseRPC(n.conn)
	untilOK(t, "all closed", func() bool { return open.Load() == 0 })
}

// A broken connection is no normal end, on both sides.
func TestForwardBroken(t *testing.T) {
	conns := make(chan *net.TCPConn, 4)
	at, _ := tcpListener(t, func(c *net.TCPConn) {
		b := make([]byte, 2)
		io.ReadFull(c, b)
		c.Write(b)
		conns <- c
	})
	n := startForward(t, map[string]string{"ssh": at}, forwardRight, DefaultForwardLimits)
	l, ends := forwardListener(t, n.conn, "ssh")
	open := func() (*net.TCPConn, *net.TCPConn) {
		t.Helper()
		c := dialTCP(t, l)
		io.WriteString(c, "hi")
		b := make([]byte, 2)
		if _, err := io.ReadFull(c, b); err != nil || string(b) != "hi" {
			t.Fatal(string(b), err)
		}
		return c, <-conns
	}
	a, there := open()
	there.SetLinger(0)
	there.Close()
	if _, err := a.Read(make([]byte, 1)); err == nil || err == io.EOF {
		t.Error("a normal end:", err)
	}
	wantSaid(t, "the target", <-ends, "503 target connection lost")
	a, there = open()
	a.SetLinger(0)
	a.Close()
	if _, err := there.Read(make([]byte, 1)); err == nil || err == io.EOF {
		t.Error("a normal end:", err)
	}
	there.Close()
	wantSaid(t, "the program", <-ends, "499 connection of the program lost")
}

// A running forwarding ends with the right (PW4).
func TestForwardEndsWithTheRight(t *testing.T) {
	ctx, cancel := context.WithTimeout(context.Background(), 30*time.Second)
	defer cancel()
	echo, open := tcpListener(t, echoTCP)
	run := func(code string, look, ask time.Duration) (forwardNode, *Stream, func()) {
		t.Helper()
		limits := DefaultForwardLimits
		limits.Look, limits.Ask = look, ask
		n := startForward(t, map[string]string{"ssh": echo}, forwardRight+code, limits)
		s, err := OpenStreamName(ctx, n.conn, ForwardOpen, []any{"ssh"})
		if err != nil {
			t.Fatal(err)
		}
		say := func() {
			t.Helper()
			StreamSend(ctx, s, []byte{1})
			if v, err := StreamRecv(ctx, s); err != nil || !bytes.Equal(v.([]byte), []byte{1}) {
				t.Fatal(v, err)
			}
		}
		say()
		return n, s, say
	}
	// revoked: noticed at the next look, long before the node asks by itself
	n, s, say := run("", 20*time.Millisecond, time.Hour)
	time.Sleep(100 * time.Millisecond)
	say()
	b, err := biscuit.Unmarshal(n.token.Token)
	if err != nil {
		t.Fatal(err)
	}
	Revoke(n.access.Authorizer, b.RevocationIds())
	_, err = StreamRecv(ctx, s)
	wantSaid(t, "revoked", err, "403")
	if got := n.details("forbidden"); !slices.Equal(got, []string{ForwardOpen}) {
		t.Error(got)
	}
	// the same with a second token whose check never comes to an end (RE8)
	n, s, _ = run("", 20*time.Millisecond, time.Hour)
	if r := AddToken(n.access.Authorizer, clientID(t), slowToken(t)); r != "ok" {
		t.Fatal(r)
	}
	if b, err = biscuit.Unmarshal(n.token.Token); err != nil {
		t.Fatal(err)
	}
	Revoke(n.access.Authorizer, b.RevocationIds())
	_, err = StreamRecv(ctx, s)
	wantSaid(t, "undecided", err, "403")
	if got := n.details("busy"); !slices.Equal(got, []string{ForwardOpen}) {
		t.Error(got)
	}
	// expired: found by asking again; a token with `arg` is never cached (8.5)
	soon := time.Now().Add(2 * time.Second).UTC().Truncate(time.Second)
	_, s, _ = run(fmt.Sprintf(`check if method("node.forward.open"), arg(0, "ssh"); check if time($t), $t < %s;`, soon.Format(time.RFC3339)), 20*time.Millisecond, 50*time.Millisecond)
	_, err = StreamRecv(ctx, s)
	wantSaid(t, "expired", err, "403")
	if time.Now().Before(soon) {
		t.Error("before its end")
	}
	untilOK(t, "the target is closed", func() bool { return open.Load() == 0 })
}

// Half open and silent: it ends (9.2).
func TestForwardHalfOpen(t *testing.T) {
	ctx, cancel := context.WithTimeout(context.Background(), 30*time.Second)
	defer cancel()
	stop := make(chan struct{})
	defer close(stop)
	mute, _ := tcpListener(t, func(c *net.TCPConn) { io.Copy(io.Discard, c); <-stop; c.Close() })
	limits := DefaultForwardLimits
	limits.Look, limits.Half = 20*time.Millisecond, 100*time.Millisecond
	n := startForward(t, map[string]string{"ssh": mute}, forwardRight, limits)
	if _, err := OpenStreamName(ctx, n.conn, ForwardOpen, []any{"ssh"}); err != nil {
		t.Fatal(err)
	}
	half, err := OpenStreamName(ctx, n.conn, ForwardOpen, []any{"ssh"})
	if err != nil {
		t.Fatal(err)
	}
	StreamSend(ctx, half, []byte{})
	_, err = StreamRecv(ctx, half)
	wantSaid(t, "half open", err, "504 half open")
	if OpenCalls(n.conn) != 1 {
		t.Error("the other one ended too")
	}
}

// node.json: without "forward" there is no method, with it the target is reached.
func TestForwardOfANode(t *testing.T) {
	_, dial := loadNode(t, "")
	if _, err := OpenStreamName(context.Background(), dial(3, forwardRight), ForwardOpen, []any{"ssh"}); err == nil {
		t.Error("the method is there")
	}
	echo, _ := tcpListener(t, echoTCP)
	_, dial = loadNode(t, fmt.Sprintf(`, "forward": {"ssh": %q}`, echo))
	at, _ := forwardListener(t, dial(3, forwardRight), "ssh")
	c := dialTCP(t, at)
	io.WriteString(c, "over a node")
	c.CloseWrite()
	if got, err := io.ReadAll(c); err != nil || string(got) != "over a node" {
		t.Error(string(got), err)
	}
}
