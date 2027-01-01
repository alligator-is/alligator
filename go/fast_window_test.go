package alligator

// A fast stream with "queue" may have as many items on the way as may wait (SPEC 5.7), where there are no
// datagrams. Same tests as js/src/fast-window.test.ts and rust/tests/fast_window.rs.

import (
	"context"
	"errors"
	"iter"
	"net"
	"testing"
	"time"
)

// recvFrames reads n frames, however they are bundled.
func recvFrames(t *testing.T, sc *SecureConn, n int) (all []Frame) {
	t.Helper()
	for len(all) < n {
		sc.Conn.SetReadDeadline(time.Now().Add(5 * time.Second))
		m, err := Recv(sc)
		if err != nil {
			t.Fatalf("after %v: %v", all, err)
		}
		fs, err := DecodeFrames(m)
		if err != nil {
			t.Fatal(err)
		}
		all = append(all, fs...)
	}
	if len(all) != n {
		t.Fatalf("got %v, want %d frames", all, n)
	}
	return all
}

func items(id uint64, n int) (all []Frame) {
	for i := range n {
		all = append(all, Frame{Type: FrameItem, ID: id, Value: uint64(i)})
	}
	return all
}

// isCredit: exactly this CREDIT.
func isCredit(t *testing.T, f Frame, id, n uint64) {
	t.Helper()
	if f.Type != FrameCredit || f.ID != id || f.N != n {
		t.Fatalf("got %+v, want CREDIT [%d, %d]", f, id, n)
	}
}

func isError(t *testing.T, f Frame, id, code uint64) {
	t.Helper()
	if f.Type != FrameError || f.ID != id || f.Code != code {
		t.Fatalf("got %+v, want ERROR [%d, %d]", f, id, code)
	}
}

// The callee lets as many items come as may wait, and not one more.
func TestFastWindowOfTheInput(t *testing.T) {
	stay := func(ctx context.Context, _ Request, _ iter.Seq2[any, error], _ func(any) error) (any, error) {
		<-ctx.Done()
		return nil, ctx.Err()
	}
	n := startNode(t, mustService(t, []ServiceMethod{
		{Name: "wide", ID: 40, Kind: KindInput, Describe: queued(20), Stream: stay},
		{Name: "usual", ID: 41, Kind: KindInput, Describe: queued(16), Stream: stay},
		{Name: "by 8", ID: 42, Kind: KindInput, Describe: queued(24), Stream: stay},
	}), RPCConfig{}, Limits{})
	for method, more := range map[uint64][]uint64{40: {4}, 41: nil, 42: {4, 4}} {
		sc := rawPeer(t, n)
		sendFrames(t, sc, Frame{Type: FrameCall, ID: 1, Method: method, Args: []any{}})
		f := recvFrames(t, sc, 1+len(more)) // $fast, and for the wide ones CREDITs
		if f[0].Type != FrameNotify || f[0].Method != MethodFast {
			t.Fatalf("%+v", f)
		}
		window := StreamWindow
		for i, n := range more {
			isCredit(t, f[1+i], 1, n)
			window += int(n)
		}
		sendFrames(t, sc, append(items(1, window), Frame{Type: FrameCall, ID: 3, Method: 99, Args: []any{}})...)
		isError(t, recvFrames(t, sc, 1)[0], 3, CodeNotFound) // all the items were fine
		sendFrames(t, sc, items(1, 1)...)
		isError(t, recvFrames(t, sc, 1)[0], 1, CodeBadRequest)
	}
}

// The caller does so once it knows the queue from $fast: for calls that run already, and right after the CALL.
func TestFastWindowOfTheOutput(t *testing.T) {
	n := startNode(t, mustService(t, nil), RPCConfig{}, Limits{})
	sc := rawPeer(t, n)
	sendFrames(t, sc, Frame{Type: FramePad}) // now the other side may speak
	c, ctx := <-n.conns, quicContext(t)
	open := func(method uint64) *Stream {
		s, err := Source(ctx, c, method)
		if err != nil {
			t.Fatal(err)
		}
		return s
	}
	called := func(f Frame, id uint64) {
		t.Helper()
		if f.Type != FrameCall || f.ID != id {
			t.Fatalf("got %+v, want CALL %d", f, id)
		}
	}
	open(40)
	called(recvFrames(t, sc, 1)[0], 0)
	said := Frame{Type: FrameNotify, Method: MethodFast, Args: []any{[]any{uint64(40), uint64(20)}, []any{uint64(41), uint64(16)}}}
	sendFrames(t, sc, said, said)
	isCredit(t, recvFrames(t, sc, 1)[0], 0, 4)
	wide := open(40)
	f := recvFrames(t, sc, 2)
	called(f[0], 2)
	isCredit(t, f[1], 2, 4)
	open(41)
	open(40)
	f = recvFrames(t, sc, 3) // nothing for the queue of 16, and nothing twice
	called(f[0], 4)
	called(f[1], 6)
	isCredit(t, f[2], 6, 4)
	sendFrames(t, sc, items(2, 20)...)
	waitFor(t, "20 items", func() bool { return newestItem(wide) == uint64(19) })
	sendFrames(t, sc, items(2, 1)...)
	isError(t, recvFrames(t, sc, 1)[0], 2, CodeBadRequest)
}

// slowWay passes on everything to addr, each direction by delay later.
func slowWay(t *testing.T, addr string, delay time.Duration) string {
	ln, err := net.Listen("tcp", "127.0.0.1:0")
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { ln.Close() })
	type part struct {
		due time.Time
		b   []byte
	}
	pass := func(from, to net.Conn) {
		way := make(chan part, 1<<16)
		go func() {
			defer to.Close()
			for p := range way {
				time.Sleep(time.Until(p.due))
				if _, err := to.Write(p.b); err != nil {
					return
				}
			}
		}()
		defer close(way)
		for {
			b := make([]byte, 16<<10)
			n, err := from.Read(b)
			if err != nil {
				return
			}
			way <- part{time.Now().Add(delay), b[:n]}
		}
	}
	go func() {
		for {
			from, err := ln.Accept()
			if err != nil {
				return
			}
			to, err := net.Dial("tcp", addr)
			if err != nil {
				from.Close()
				return
			}
			go pass(from, to)
			go pass(to, from)
		}
	}()
	return ln.Addr().String()
}

// 600 items a second with 100 ms there and back are 60 on the way: with 16 only every fourth would arrive. A
// stream has to bring as many as NOTIFY, over TCP and through a relay.
func TestFastQueueOnASlowWay(t *testing.T) {
	const each, all, enough = 30, 1200, 1080
	send := func(out func(any) error) error {
		start := time.Now()
		for i := range uint64(all) {
			if i%each == 0 {
				time.Sleep(time.Until(start.Add(time.Duration(i/each) * 50 * time.Millisecond)))
			}
			if err := out(i); err != nil {
				return err
			}
		}
		return nil
	}
	for _, way := range []string{"tcp", "relay"} {
		t.Run(way, func(t *testing.T) {
			t.Parallel()
			ctx, cancel := context.WithTimeout(context.Background(), 30*time.Second)
			defer cancel()
			got, notes := make(chan any, all), make(chan any, all)
			svc := mustService(t, append(RelayMethods(),
				ServiceMethod{Name: "out", ID: 200, Kind: KindOutput, Describe: queued(256), Stream: func(ctx context.Context, _ Request, _ iter.Seq2[any, error], out func(any) error) (any, error) {
					if err := send(out); err != nil {
						return nil, err
					}
					<-ctx.Done() // what waits at the end would not go out
					return nil, ctx.Err()
				}},
				ServiceMethod{Name: "in", ID: 201, Kind: KindInput, Describe: queued(256), Stream: func(_ context.Context, _ Request, in iter.Seq2[any, error], _ func(any) error) (any, error) {
					for v, err := range in {
						if err != nil {
							return nil, err
						}
						got <- v
					}
					return nil, nil
				}},
				ServiceMethod{Name: "note", ID: 202, Kind: KindNotify, Describe: fast, Handler: func(_ context.Context, r Request) (any, error) {
					notes <- r.Args[0]
					return nil, nil
				}}))
			hc := func(seed, remote byte) HandshakeConfig {
				return HandshakeConfig{Profile: ProfileClassic, AppKey: "test", Seed: seedOf(seed), Remote: PeerID(peerOf(remote))}
			}
			serve := func(ln net.Listener, seed byte) {
				t.Cleanup(func() { ln.Close() })
				own := HandshakeConfig{Profile: ProfileClassic, AppKey: "test", Seed: seedOf(seed)}
				go ServeListener(ctx, ln, svc, NodeConfig{Accept: AcceptConfig{Handshake: own, FailureDelay: -1}, RPC: RPCConfig{MaxInbound: all}}) // no NOTIFY is one too many
			}
			ln, err := net.Listen("tcp", "127.0.0.1:0")
			if err != nil {
				t.Fatal(err)
			}
			serve(ln, 30)
			dial := func(addr string, seed byte) *RPCConn {
				sc, err := DialHello(ctx, "tcp", addr, hc(seed, 30), Hello{})
				if err != nil {
					t.Fatal(err)
				}
				c := ServeRPC(sc, nil, RPCConfig{})
				t.Cleanup(func() { CloseRPC(c) })
				return c
			}
			c := dial(slowWay(t, ln.Addr().String(), 50*time.Millisecond), 32)
			if way == "relay" {
				reserved := make(chan struct{})
				far, err := RelayListen(ctx, dial(ln.Addr().String(), 31), func() { close(reserved) })
				if err != nil {
					t.Fatal(err)
				}
				<-reserved
				serve(far, 31)
				sc, err := RelayConnect(ctx, c, hc(32, 31), Hello{})
				if err != nil {
					t.Fatal(err)
				}
				c = ServeRPC(sc, nil, RPCConfig{})
				t.Cleanup(func() { CloseRPC(c) })
			}
			// up to the last one, which always arrives
			count := func(what string, next func() (any, error)) (n int) {
				for {
					v, err := next()
					if err != nil {
						t.Fatalf("%s: after %d: %v", what, n, err)
					}
					if n++; v == uint64(all-1) {
						return n
					}
				}
			}
			from := func(ch chan any) func() (any, error) {
				return func() (any, error) {
					select {
					case v := <-ch:
						return v, nil
					case <-ctx.Done():
						return nil, ctx.Err()
					}
				}
			}
			out, err := Source(ctx, c, "out")
			if err != nil {
				t.Fatal(err)
			}
			in, err := OpenStreamName(ctx, c, "in", nil)
			if err != nil {
				t.Fatal(err)
			}
			waitFor(t, "no $fast", knowsQueue(c, 201))
			ended := make(chan error, 2)
			go func() { ended <- send(func(v any) error { return StreamSend(ctx, in, v) }) }()
			go func() { ended <- send(func(v any) error { return Notify(ctx, c, uint64(202), v) }) }()
			came := map[string]int{
				"output": count("output", func() (any, error) { return StreamRecv(ctx, out) }),
				"input":  count("input", from(got)),
				"notify": count("notify", from(notes)),
			}
			if err := errors.Join(<-ended, <-ended); err != nil {
				t.Fatal(err)
			}
			for what, n := range came {
				if n < enough {
					t.Errorf("%s: only %d of %d arrived", what, n, all)
				}
			}
			t.Log(came)
		})
	}
}
