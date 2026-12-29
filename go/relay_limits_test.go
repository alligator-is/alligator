package alligator

// What one peer, one holder and one relay may take at most (SPEC 9.2, 12.3, PLANUNG RL2 to RL7). The same cases
// in js/src/relay-limits.test.ts and rust/tests/relay_limits.rs.

import (
	"context"
	"fmt"
	"iter"
	"net"
	"net/netip"
	"slices"
	"strings"
	"sync"
	"sync/atomic"
	"testing"
	"testing/synctest"
	"time"
)

// limitsNode is a node (seed 20) with these methods; gives its address.
func limitsNode(t *testing.T, methods []ServiceMethod) string {
	t.Helper()
	ctx, cancel := context.WithCancel(context.Background())
	t.Cleanup(cancel)
	ln, err := net.Listen("tcp", "127.0.0.1:0")
	if err != nil {
		t.Fatal(err)
	}
	svc, err := NewService(methods)
	if err != nil {
		t.Fatal(err)
	}
	go ServeListener(ctx, ln, svc, NodeConfig{Accept: AcceptConfig{Handshake: HandshakeConfig{Profile: ProfileClassic, AppKey: "test", Seed: seedOf(20)}, FailureDelay: -1}})
	return ln.Addr().String()
}

// limitsTarget: the target (seed 31) serves echo and holds a reservation at the relay; handshakes: its places for
// them, timeout: their time.
func limitsTarget(t *testing.T, addr string, handshakes int, timeout time.Duration) *RPCConn {
	t.Helper()
	ctx, cancel := context.WithCancel(context.Background())
	t.Cleanup(cancel)
	c := guestDial(t, addr, 31)
	reserved := make(chan struct{})
	ln, err := RelayListen(ctx, c, sync.OnceFunc(func() { close(reserved) }))
	if err != nil {
		t.Fatal(err)
	}
	limits := DefaultLimits()
	limits.Handshakes = handshakes
	svc, _ := NewService(guestEcho)
	go ServeListener(ctx, ln, svc, NodeConfig{Accept: AcceptConfig{Handshake: HandshakeConfig{Profile: ProfileClassic, AppKey: "test", Seed: seedOf(31)}, FailureDelay: -1, Timeout: timeout}, Limits: limits})
	<-reserved
	return c
}

func TestRelayPeerPlaces(t *testing.T) {
	b := newGuestBook(relayPeerLimits)
	fill := func(from, to string) (leave []func()) {
		for f := b.enter(from, PeerID(to)); f != nil; f = b.enter(from, PeerID(to)) {
			leave = append(leave, f)
		}
		return leave
	}
	pair := fill("a", "x")
	wantEqual(t, "one peer to one target", len(pair), 4)
	for _, f := range pair {
		f()
	}
	wantEqual(t, "nothing left", []int{b.total, len(b.open)}, []int{0, 0})
	one, target, tries := 0, 0, 0
	for i := range 20 {
		one += len(fill("a", fmt.Sprint("x", i)))
	}
	for i := range 20 {
		target += len(fill(fmt.Sprint("b", i), "y"))
	}
	for i := range 100 {
		fill(fmt.Sprint("c", i), fmt.Sprint("z", i))
	}
	at := time.Unix(1000, 0)
	for b.attempt("a", at) {
		tries++
	}
	wantEqual(t, "one peer, one target, the relay, attempts in a minute", []int{one, target, b.total, tries}, []int{32, 48, 256, 120})
	wantEqual(t, "another peer", b.attempt("b", at), true)
}

// One peer with silent connections keeps nobody else out (RL3).
func TestRelaySilentConnections(t *testing.T) {
	addr := limitsNode(t, RelayMethods())
	limitsTarget(t, addr, DefaultLimits().Handshakes, 0)
	attacker := guestDial(t, addr, 32)
	ends := make(chan string, 40)
	for range 40 {
		go func() { ends <- streamText(attacker, RelayIDs.Connect, KindDuplex, peerOf(31)) }()
	}
	for range 36 {
		wantEqual(t, "too many", <-ends, "429 relayed connections")
	}
	from := time.Now()
	wantEqual(t, "somebody else", echoText(guestThrough(t, guestDial(t, addr, 33), 33), "hi"), "ok")
	if took := time.Since(from); took > 5*time.Second {
		t.Fatal(took)
	}
}

// What the target gives up ends at the relay too, whatever the caller does (RL4).
func TestRelayTargetGivesUp(t *testing.T) {
	addr := limitsNode(t, RelayMethods())
	limitsTarget(t, addr, DefaultLimits().Handshakes, 300*time.Millisecond)
	ctx, cancel := context.WithTimeout(context.Background(), 5*time.Second)
	defer cancel()
	s, err := OpenStream(ctx, guestDial(t, addr, 32), RelayIDs.Connect, KindDuplex, []any{peerOf(31)})
	for err == nil {
		_, err = StreamRecv(ctx, s)
	}
	if ctx.Err() != nil {
		t.Fatal("still open")
	}
}

// Handshakes over a relay push out only those over the same relay (RL2).
func TestRelayHandshakePlaces(t *testing.T) {
	limits := DefaultLimits()
	limits.Handshakes = 16
	g := NewGate(limits)
	var closed []string
	come := func(name string, addr net.Addr) {
		admitConn(g, addr, func() { closed = append(closed, name) })
	}
	come("direct", &net.TCPAddr{IP: net.ParseIP("192.0.2.1"), Port: 1})
	come("local", &net.UnixAddr{Name: "x", Net: "unix"})
	for i := range 100 {
		come(fmt.Sprint("a", i), relayAddr{PeerID("one")})
	}
	for i := range 5 {
		come(fmt.Sprint("b", i), relayAddr{PeerID("two")})
	}
	wantEqual(t, "a quarter for each relay", []int{len(g.handshakes), len(closed)}, []int{2 + 4 + 4, 97})
	if slices.ContainsFunc(closed, func(s string) bool { return !strings.HasPrefix(s, "a") && s != "b0" }) || slices.Contains(closed, "a96") {
		t.Fatal(closed)
	}
}

// liar is a relay that lies: it sends wishes at once, never answers node.relay.accept and counts its calls.
func liar(wishes int, ends bool) (reserve, accept *atomic.Int32, methods []ServiceMethod) {
	reserve, accept = new(atomic.Int32), new(atomic.Int32)
	return reserve, accept, []ServiceMethod{
		{Name: "node.relay.reserve", ID: RelayIDs.Reserve, Kind: KindOutput, Stream: func(ctx context.Context, r Request, _ iter.Seq2[any, error], out func(any) error) (any, error) {
			reserve.Add(1)
			for i := range wishes + 1 {
				if err := out([]any{uint64(i), []byte(r.Peer)}); err != nil {
					return nil, err
				}
			}
			if !ends {
				<-ctx.Done()
			}
			return nil, nil
		}},
		{Name: "node.relay.accept", ID: RelayIDs.Accept, Kind: KindDuplex, Stream: func(ctx context.Context, _ Request, _ iter.Seq2[any, error], _ func(any) error) (any, error) {
			accept.Add(1)
			<-ctx.Done()
			return nil, nil
		}},
	}
}

// A relay that lies gets no more connections than another one (RL2, RL4).
func TestRelayThatLies(t *testing.T) {
	_, accept, methods := liar(400, false)
	// so many places that none of its connections has to make room for another one
	c := limitsTarget(t, limitsNode(t, methods), 1024, 0)
	time.Sleep(400 * time.Millisecond)
	wantEqual(t, "in the first second", int(accept.Load()), RelayAcceptRate)
	time.Sleep(6500 * time.Millisecond)
	wantEqual(t, "at the same time", int(accept.Load()), RelayAccepts)
	if Closed(c) {
		t.Fatal("closed")
	}
}

// A relay that ends every reservation at once is not asked without a pause (RL4).
func TestRelayThatEndsReservations(t *testing.T) {
	reserve, _, methods := liar(0, true)
	addr := limitsNode(t, methods)
	_, port, _ := net.SplitHostPort(addr)
	use := "/ip4/127.0.0.1/tcp/" + port + "/alg-relay/" + PeerIDText(PeerID(peerOf(20)))
	runOrFail(t, guestDir(t, 31, map[string]any{"relay": map[string]any{"use": []string{use}}}, ""), RunOptions{})
	for range 200 {
		if reserve.Load() > 0 {
			break
		}
		time.Sleep(20 * time.Millisecond)
	}
	time.Sleep(500 * time.Millisecond)
	wantEqual(t, "reservations", int(reserve.Load()), 1)
}

func nothing(func(any, error) bool) {}

// A holder that takes no wishes loses its reservation, and they do not pile up (RL5).
func TestRelayHolderTakesNothing(t *testing.T) {
	synctest.Test(t, func(t *testing.T) {
		ctx, cancel := context.WithCancel(t.Context())
		defer cancel()
		st := newRelayState(RelayOptions{book: newGuestBook(DefaultGuestLimits), peers: newGuestBook(relayPeerLimits)})
		b := PeerID(peerOf(31))
		connect := func(own byte) string {
			_, err := st.connect(ctx, Request{Peer: PeerID(peerOf(own)), Args: []any{[]byte(b)}}, nothing, func(any) error { return nil })
			return errText(err)
		}
		reserve := func(takes int) chan string {
			end, taken := make(chan string, 1), 0
			go func() {
				_, err := st.reserve(ctx, Request{Peer: b}, func(any) error {
					if taken++; taken > takes {
						<-ctx.Done()
					}
					return ctx.Err()
				})
				end <- errText(err)
			}()
			synctest.Wait()
			return end
		}
		held := reserve(1)
		ends := make(chan string, RelayWishes+4)
		for i := range RelayWishes + 4 {
			go func() { ends <- connect(byte(100 + i)) }()
			synctest.Wait() // one is being sent, 16 wait
		}
		wantEqual(t, "too many", []string{<-ends, <-ends, <-ends}, slices.Repeat([]string{"429 relayed connections"}, 3))
		from := time.Now()
		wantEqual(t, "the reservation", <-held, "504 wishes not taken")
		wantEqual(t, "after", time.Since(from), RelayTake)
		synctest.Wait()
		wantEqual(t, "it is gone", connect(99), "503 no reservation")
		// a new reservation ends the old one at once, also while that one sends
		old := reserve(0)
		from = time.Now()
		reserve(100)
		wantEqual(t, "replaced", <-old, "ok")
		wantEqual(t, "at once", time.Since(from), time.Duration(0))
	})
}

// A connection saves up one second at most (RL6).
func TestRelaySavesUpASecond(t *testing.T) {
	synctest.Test(t, func(t *testing.T) {
		ctx, cancel := context.WithCancel(t.Context())
		defer cancel()
		var bytes atomic.Int64
		in := func(yield func(any, error) bool) {
			time.Sleep(time.Hour)
			for ctx.Err() == nil && yield(make([]byte, 10_000), nil) {
			}
		}
		go relayPump(in, func(v any) error { bytes.Add(int64(len(v.([]byte)))); return ctx.Err() }, nil)
		time.Sleep(time.Hour + time.Nanosecond)
		synctest.Wait()
		wantEqual(t, "after an hour without a byte", bytes.Load(), int64(RelayRate))
		time.Sleep(time.Second)
		synctest.Wait()
		if n := bytes.Load(); n < 2*RelayRate-20_000 || n > 2*RelayRate+20_000 {
			t.Error("a second later", n)
		}
		cancel()
		time.Sleep(time.Second) // the clock of the bubble stands still once the test is over
	})
}

// The word of one peer that came by itself is not enough for an own address (RL7).
func TestSeenIPs(t *testing.T) {
	a, b := netip.MustParseAddr("198.51.100.7"), netip.MustParseAddr("203.0.113.9")
	wantEqual(t, "one", len(seenIPs([]seenIP{{a, false}})), 0)
	wantEqual(t, "one of them dialed", seenIPs([]seenIP{{a, false}, {b, true}}), []netip.Addr{b})
	wantEqual(t, "two alike", seenIPs([]seenIP{{a, false}, {b, false}, {a, false}}), []netip.Addr{a})
}
