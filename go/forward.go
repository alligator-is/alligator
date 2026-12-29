package alligator

// Port forwarding (SPEC 12.6, PLANUNG PW): programs that do not know Alligator reach a TCP target
// behind a node. The targets have names in node.json ("forward": {"ssh": "127.0.0.1:22"}); a
// caller only gives a name. One TCP connection is one duplex call of node.forward.open; its items
// are the bytes, an empty one ends one direction (as with the relay, 12.3). Same behaviour as
// js/src/forward.ts and rust/src/forward.rs.

import (
	"context"
	"errors"
	"io"
	"iter"
	"net"
	"sync"
	"sync/atomic"
	"time"
)

const (
	// ForwardOpen is the name of the method that opens a target.
	ForwardOpen = "node.forward.open"
	// ForwardOpenID is its default ID (SPEC 7.1).
	ForwardOpenID = 93
	// ForwardChunk is the largest item of the byte stream.
	ForwardChunk = 16 * 1024
)

// ForwardLimits are the limits and waiting times of the forwarding (SPEC 9.2, 12.6).
type ForwardLimits struct {
	// Open: most connections to one target at the same time; above it ERROR 429.
	Open int
	// Connect: the target must accept within this time.
	Connect time.Duration
	// Half: one direction has ended and nothing more comes in the other for this long: the call ends.
	Half time.Duration
	// Look: how often the node looks whether roots, group rights or revocations have changed.
	Look time.Duration
	// Ask: at the latest after this time it asks for the right again without a change.
	Ask time.Duration
}

// DefaultForwardLimits are the limits of a node.
var DefaultForwardLimits = ForwardLimits{Open: 64, Connect: 10 * time.Second, Half: 5 * time.Minute, Look: 2 * time.Second, Ask: 10 * time.Second}

var forwardDescribe = map[string]any{
	"desc":   "opens a TCP connection to a named target of the node; items are its bytes, an empty one ends one direction (12.6)",
	"args":   map[string]any{"t": "tuple", "elems": []any{map[string]any{"t": "str", "desc": "name of the target"}}},
	"input":  map[string]any{"t": "bytes", "max": ForwardChunk},
	"item":   map[string]any{"t": "bytes"},
	"result": map[string]any{"t": "null"},
}

// ForwardMethods: node.forward.open for a node with "forward" in node.json; targets from there,
// already checked. While a connection runs, the node keeps asking whether the caller still has the
// right.
func ForwardMethods(targets map[string]string) []ServiceMethod {
	return ForwardMethodsWith(targets, DefaultForwardLimits)
}

// ForwardMethodsWith is ForwardMethods with other limits (for tests).
func ForwardMethodsWith(targets map[string]string, limits ForwardLimits) []ServiceMethod {
	var mu sync.Mutex
	open := map[string]int{}
	return []ServiceMethod{{Name: ForwardOpen, ID: ForwardOpenID, Kind: KindDuplex, Describe: forwardDescribe,
		Stream: func(ctx context.Context, r Request, in iter.Seq2[any, error], out func(any) error) (any, error) {
			if len(r.Args) != 1 {
				return nil, NewCallError(CodeBadRequest, "one name")
			}
			name, ok := r.Args[0].(string)
			if !ok {
				return nil, NewCallError(CodeBadRequest, "one name")
			}
			target, ok := targets[name]
			if !ok {
				return nil, NewCallError(CodeNotFound, "no such target")
			}
			mu.Lock()
			full := open[name] >= limits.Open
			if !full {
				open[name]++
			}
			mu.Unlock()
			if full {
				return nil, NewCallError(CodeTooMany, "forwarded connections")
			}
			defer func() {
				mu.Lock()
				defer mu.Unlock()
				if open[name]--; open[name] == 0 {
					delete(open, name)
				}
			}()
			return nil, forwardOpen(ctx, r, target, limits, in, out)
		}}}
}

func forwardOpen(ctx context.Context, r Request, target string, limits ForwardLimits, in iter.Seq2[any, error], out func(any) error) error {
	ctx, stop := context.WithCancelCause(ctx)
	defer stop(nil)
	p := &forwardProgress{start: time.Now()}
	go watchForward(ctx, r, limits, p, stop)
	d := net.Dialer{Timeout: limits.Connect, KeepAlive: time.Minute}
	conn, err := d.DialContext(ctx, "tcp", target)
	if err != nil {
		if ctx.Err() != nil {
			return context.Cause(ctx)
		}
		return NewCallError(CodeUnreachable, "target not reachable")
	}
	p.moved()
	if err := passBytes(ctx, in, out, conn, p, NewCallError(CodeUnreachable, "target connection lost")); err != nil {
		resetConn(conn)
		return err
	}
	conn.Close()
	return nil
}

// forwardProgress: when bytes last moved, and whether one direction has ended.
type forwardProgress struct {
	start time.Time
	at    atomic.Int64
	half  atomic.Bool
}

func (p *forwardProgress) moved() { p.at.Store(int64(time.Since(p.start))) }

// watchForward ends a running connection when the right is gone (12.6) or a half open one stays
// silent (9.2).
func watchForward(ctx context.Context, r Request, limits ForwardLimits, p *forwardProgress, stop func(error)) {
	var version uint64
	a := r.Conn.cfg.Access
	if a != nil {
		version = AuthorizerVersion(a.Authorizer)
	}
	asked := time.Now()
	var u undecided
	t := time.NewTicker(limits.Look)
	defer t.Stop()
	for {
		select {
		case <-ctx.Done():
			return
		case <-t.C:
		}
		if p.half.Load() && time.Since(p.start)-time.Duration(p.at.Load()) >= limits.Half {
			stop(NewCallError(CodeTimeout, "half open"))
			return
		}
		if a == nil {
			continue
		}
		seen := AuthorizerVersion(a.Authorizer)
		if seen == version && time.Since(asked) < limits.Ask {
			continue
		}
		switch again := rightTo(r.Conn, ServiceMethod{Name: r.Method, Kind: KindDuplex}, r.Args); {
		case u.goesOn(again):
		case again == rightAllow:
			version, asked = seen, time.Now()
		default:
			endedRight(r.Conn, again, r.Method)
			stop(NewCallError(CodeForbidden, ""))
			return
		}
	}
}

// resetConn ends a connection with an error: the program behind it must not take it for a normal end.
func resetConn(c io.Closer) {
	if t, ok := c.(*net.TCPConn); ok {
		t.SetLinger(0)
	}
	c.Close()
}

// passBytes passes the bytes of a connection and the items of a call on, until both directions
// have ended; lost is the error when the connection breaks. The caller closes the connection, which
// also ends what still waits for it.
func passBytes(ctx context.Context, in iter.Seq2[any, error], out func(any) error, conn io.ReadWriteCloser, p *forwardProgress, lost error) error {
	up := func() error {
		for v, err := range in {
			if err != nil {
				return err
			}
			b, ok := v.([]byte)
			if !ok {
				return NewCallError(CodeBadRequest, "bytes only")
			}
			if len(b) == 0 {
				break
			}
			if _, err := conn.Write(b); err != nil {
				return lost
			}
			p.moved()
		}
		// all bytes are written: what goes wrong from here on loses none
		if c, ok := conn.(interface{ CloseWrite() error }); ok {
			c.CloseWrite()
		}
		p.half.Store(true)
		return nil
	}
	down := func() error {
		buf := make([]byte, ForwardChunk)
		for {
			n, err := conn.Read(buf)
			if n > 0 {
				if err := out(append([]byte(nil), buf[:n]...)); err != nil {
					return err
				}
				p.moved()
			}
			if errors.Is(err, io.EOF) {
				break
			}
			if err != nil {
				return lost
			}
		}
		if err := out([]byte{}); err != nil {
			return err
		}
		p.half.Store(true)
		return nil
	}
	errs := make(chan error, 2)
	go func() { errs <- up() }()
	go func() { errs <- down() }()
	for range 2 {
		select {
		case err := <-errs:
			if err != nil {
				return err
			}
		case <-ctx.Done():
			return context.Cause(ctx)
		}
	}
	return nil
}

// ForwardTo opens the target name of another node, passes the bytes of conn there and back until
// both directions have ended, and closes conn. With an error (of the call or of conn) it resets a
// TCP connection. For the end of one direction conn needs CloseWrite, as *net.TCPConn has it. A
// listener for programs of this computer calls it for each connection: who can reach it uses the
// rights of this node.
func ForwardTo(ctx context.Context, c *RPCConn, name string, conn io.ReadWriteCloser) error {
	ctx, stop := context.WithCancel(ctx)
	defer stop()
	s, err := OpenStreamName(ctx, c, ForwardOpen, []any{name})
	if err != nil {
		resetConn(conn)
		return err
	}
	in := func(yield func(any, error) bool) {
		for {
			v, err := StreamRecv(ctx, s)
			if err == io.EOF || !yield(v, err) || err != nil {
				return
			}
		}
	}
	p := &forwardProgress{start: time.Now()}
	err = passBytes(ctx, in, func(v any) error { return StreamSend(ctx, s, v) }, conn, p, NewCallError(CodeCanceled, "connection of the program lost"))
	if err == nil {
		StreamCloseSend(s) // the other side may have been faster
		_, err = StreamResult(ctx, s)
	}
	if err != nil {
		StreamCancel(s)
		resetConn(conn)
		return err
	}
	return conn.Close()
}
