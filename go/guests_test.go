package alligator

// Guests at a relay (PLANUNG 68.9, RF1–RF8; the same cases in js/src/guests.test.ts and
// rust/tests/guests.rs): the switch, what a guest may do, its limits, the reasons a caller
// learns, and that wrong codes over a relay do not lock out a valid one.

import (
	"bytes"
	"context"
	"crypto/rand"
	"errors"
	"iter"
	"net"
	"path/filepath"
	"strings"
	"testing"
	"testing/synctest"
	"time"
)

var guestEcho = []ServiceMethod{{Name: "echo", ID: 8, Handler: func(_ context.Context, c Request) (any, error) { return c.Args[0], nil }}}

// guestDir is a node folder with 1 s until the admission deadline; code: rights of the token of
// the root 7 it holds.
func guestDir(t *testing.T, seed byte, extra map[string]any, code string) string {
	t.Helper()
	rootID, _, _ := OwnRootID(seedOf(7), ProfileClassic)
	cfg := map[string]any{"roots": []string{RootIDText(rootID)}, "limits": map[string]any{"datalogTimeMs": 1000, "admissionS": 1}}
	for k, v := range extra {
		cfg[k] = v
	}
	dir := redeemDir(t, seed, "classic", cfg)
	if code != "" {
		if err := saveHeld(HeldDir(filepath.Join(dir, "node.json")), nodeToken(t, seedOf(7), peerOf(seed), code)); err != nil {
			t.Fatal(err)
		}
	}
	return dir
}

func guestRelay(t *testing.T, mode string, guests bool) *RunningNode {
	t.Helper()
	return runOrFail(t, guestDir(t, 20, map[string]any{"mode": mode, "relay": map[string]any{"serve": true, "guests": guests}}, ""), RunOptions{})
}

// guestDial connects to a node with the tokens given; none = a stranger.
func guestDial(t *testing.T, addr string, seed byte, tokens ...TokenBundle) *RPCConn {
	t.Helper()
	hc := HandshakeConfig{Profile: ProfileClassic, AppKey: "test", Seed: seedOf(seed), Remote: PeerID(peerOf(20))}
	sc, err := DialHello(context.Background(), "tcp", addr, hc, Hello{TokenRefs: TokenRefsOf(tokens)})
	if err != nil {
		t.Fatal(err)
	}
	c := ServeRPC(sc, nil, RPCConfig{Tokens: tokens})
	t.Cleanup(func() { CloseRPC(c) })
	return c
}

// guestTarget: the target (seed 31) serves echo and holds a reservation at the relay.
func guestTarget(t *testing.T, addr string) {
	t.Helper()
	ctx, cancel := context.WithCancel(context.Background())
	t.Cleanup(cancel)
	c := guestDial(t, addr, 31, nodeToken(t, seedOf(7), peerOf(31), `right("node.relay.reserve"); right("node.relay.accept");`))
	ln, err := RelayListen(ctx, c, nil)
	if err != nil {
		t.Fatal(err)
	}
	svc, _ := NewService(guestEcho)
	go ServeListener(ctx, ln, svc, NodeConfig{Accept: AcceptConfig{Handshake: HandshakeConfig{Profile: ProfileClassic, AppKey: "test", Seed: seedOf(31)}, FailureDelay: -1}})
}

func relayTo(relay *RPCConn, seed, to byte) (*SecureConn, error) {
	ctx, cancel := context.WithTimeout(context.Background(), 15*time.Second)
	defer cancel()
	return RelayConnect(ctx, relay, HandshakeConfig{Profile: ProfileClassic, AppKey: "test", Seed: seedOf(seed), Remote: PeerID(peerOf(to))}, Hello{})
}

// guestThrough connects to the target over the relay; its calls go to the target.
func guestThrough(t *testing.T, relay *RPCConn, seed byte) *RPCConn {
	t.Helper()
	var sc *SecureConn
	var err error
	for range 100 { // until the reservation is there
		if sc, err = relayTo(relay, seed, 31); !errors.Is(err, ErrRelayAbsent) {
			break
		}
		time.Sleep(20 * time.Millisecond)
	}
	if err != nil {
		t.Fatal(err)
	}
	c := ServeRPC(sc, nil, RPCConfig{})
	t.Cleanup(func() { CloseRPC(c) })
	return c
}

func echoText(c *RPCConn, v any) string {
	ctx, cancel := context.WithTimeout(context.Background(), 10*time.Second)
	defer cancel()
	got, err := InvokeName(ctx, c, "echo", []any{v})
	if err != nil {
		return errText(err)
	}
	if b, ok := v.([]byte); ok && !bytes.Equal(got.([]byte), b) || !ok && got != v {
		return "another value"
	}
	return "ok"
}

// streamText opens a stream by ID and gives how it ended.
func streamText(c *RPCConn, method uint64, kind uint8, args ...any) string {
	ctx, cancel := context.WithTimeout(context.Background(), 15*time.Second)
	defer cancel()
	s, err := OpenStream(ctx, c, method, kind, args)
	if err == nil {
		_, err = StreamRecv(ctx, s)
	}
	return errText(err)
}

func TestGuestThroughTheRelay(t *testing.T) {
	r := guestRelay(t, "closed", true)
	guestTarget(t, r.Addresses[0])
	// a stranger, and one whose token the relay does not know
	for seed, tokens := range map[byte][]TokenBundle{32: nil, 33: {nodeToken(t, seedOf(8), peerOf(33), `right("node.relay.connect");`)}} {
		c := guestDial(t, r.Addresses[0], seed, tokens...)
		if !TakesGuests(c) {
			t.Fatal("the relay does not say so in its HELLO")
		}
		if v, err := AskObserved(context.Background(), c); err != nil || len(v.([]byte)) == 0 {
			t.Fatal("its own address, for hole punching:", err)
		}
		inner := guestThrough(t, c, seed)
		// the admission deadline (1 s) rests while the connection runs (8.10)
		time.Sleep(1500 * time.Millisecond)
		if got := echoText(inner, "hi"); got != "ok" {
			t.Fatal(got)
		}
		// everything else waits for an admission that never comes
		rest := make(chan string, 3)
		go func() { _, err := InvokeName(context.Background(), c, "admin.status", nil); rest <- errText(err) }()
		go func() { rest <- streamText(c, RelayIDs.Reserve, KindOutput) }()
		go func() { rest <- streamText(c, RelayIDs.Accept, KindDuplex, uint64(1)) }()
		time.Sleep(200 * time.Millisecond)
		CloseRPC(inner)
		for range 3 {
			if got := <-rest; got != "502" {
				t.Fatal("not closed after the rest of the deadline:", got)
			}
		}
	}
}

func TestGuestInOpenMode(t *testing.T) {
	r := guestRelay(t, "open", true)
	guestTarget(t, r.Addresses[0])
	c := guestDial(t, r.Addresses[0], 32)
	if got := echoText(guestThrough(t, c, 32), "hi"); got != "ok" {
		t.Fatal(got)
	}
	if got := streamText(c, RelayIDs.Reserve, KindOutput); got != "403" {
		t.Fatal("reserving needs a right:", got)
	}
	connect := func(c *RPCConn) string { return streamText(c, RelayIDs.Connect, KindDuplex, []byte(peerOf(99))) }
	// a peer with the right is no guest: more attempts than a guest has in a minute
	own := guestDial(t, r.Addresses[0], 33, nodeToken(t, seedOf(7), peerOf(33), `right("node.relay.connect");`))
	for range DefaultGuestLimits.PerMinute + 2 {
		if got := connect(own); got != "503 no reservation" {
			t.Fatal(got)
		}
	}
	// every attempt of the stranger counts, also without a reservation (RF8)
	last := ""
	for i := 0; i <= DefaultGuestLimits.PerMinute && last != "429 guests"; i++ {
		if last = connect(c); last != "503 no reservation" && last != "429 guests" {
			t.Fatal(last)
		}
	}
	if last != "429 guests" {
		t.Fatal("no limit per minute:", last)
	}
	if _, err := relayTo(c, 32, 31); !errors.Is(err, ErrRelayBusy) {
		t.Fatal(err)
	}
	// the node counts them where it also removes them (13.3)
	r.guests.mu.Lock()
	defer r.guests.mu.Unlock()
	if len(r.guests.tries) != 1 {
		t.Fatal("counted elsewhere:", r.guests.tries)
	}
}

// limitedRelay is a relay with its own limits for guests; gives its address.
func limitedRelay(t *testing.T, l GuestLimits) string {
	t.Helper()
	loaded, err := LoadNodeConfig(filepath.Join(guestDir(t, 20, nil, ""), "node.json"))
	if err != nil {
		t.Fatal(err)
	}
	n, err := NodeFromConfig(loaded, time.Now())
	if err != nil {
		t.Fatal(err)
	}
	svc, err := NewService(RelayMethodsWith(RelayOptions{Guests: true, Limits: l}))
	if err != nil {
		t.Fatal(err)
	}
	ln, err := net.Listen("tcp", "127.0.0.1:0")
	if err != nil {
		t.Fatal(err)
	}
	ctx, cancel := context.WithCancel(context.Background())
	t.Cleanup(func() { cancel(); ln.Close() })
	go ServeListener(ctx, ln, svc, NodeConfig{Accept: AcceptConfig{Handshake: n.Handshake, FailureDelay: -1}, Hello: Hello{Features: FeatureGuests}, RPC: n.RPC, Limits: n.Limits})
	return ln.Addr().String()
}

// relayEnd waits until the relay ended the connection under inner and gives its error.
func relayEnd(t *testing.T, inner *RPCConn) string {
	t.Helper()
	s := inner.SC.Conn.(*relayConn).s
	eventually(t, "the relay did not end the connection", func() bool { return streamError(s) != nil })
	return errText(streamError(s))
}

func TestGuestLimitsOfAConnection(t *testing.T) {
	l := DefaultGuestLimits
	l.Bytes, l.Time = 60_000, 1500*time.Millisecond
	addr := limitedRelay(t, l)
	guestTarget(t, addr)
	c := guestDial(t, addr, 32)
	inner := guestThrough(t, c, 32)
	big := make([]byte, 20_000)
	if got := echoText(inner, big); got != "ok" {
		t.Fatal("within the limit, both directions together:", got)
	}
	if got := echoText(inner, big); got == "ok" {
		t.Fatal("more bytes than a guest has")
	}
	if got := relayEnd(t, inner); got != "429 guest limit" {
		t.Fatal("bytes:", got)
	}
	start := time.Now()
	if got := relayEnd(t, guestThrough(t, c, 32)); got != "429 guest limit" {
		t.Fatal("time:", got)
	}
	if d := time.Since(start); d < time.Second || d > 4*time.Second {
		t.Fatal(d)
	}
}

// The call for the next connection may overtake the end of the last one, as in profile pq after fetching the
// static key (PLANUNG CI40): the relay waits a moment for the place, and only then refuses.
func TestGuestPlaceBecomesFree(t *testing.T) {
	l := DefaultGuestLimits
	l.PerSource = 1
	addr := limitedRelay(t, l)
	guestTarget(t, addr)
	c := guestDial(t, addr, 32)
	first := guestThrough(t, c, 32)
	time.AfterFunc(100*time.Millisecond, func() { CloseRPC(first) })
	if got := echoText(guestThrough(t, c, 32), "hi"); got != "ok" {
		t.Fatal(got)
	}
	start := time.Now()
	if _, err := relayTo(c, 32, 31); !errors.Is(err, ErrRelayBusy) {
		t.Fatal("the place is taken:", err)
	}
	if d := time.Since(start); d < guestPlaceWait || d > guestPlaceWait+3*time.Second {
		t.Fatal(d)
	}
}

// The relay gives the target as long as a handshake may take, so its reason comes just after the
// own deadline (RF6). With the clock of the bubble; nothing really waits.
func TestLateReasonOfARelay(t *testing.T) {
	for name, x := range map[string]struct {
		item  []byte        // what comes from the target at once
		after time.Duration // when the relay ends the call
		want  error
		took  time.Duration
	}{
		"in time":                   {nil, 9 * time.Second, ErrRelayAbsent, 9 * time.Second},
		"just after the deadline":   {nil, HandshakeTimeout + 300*time.Millisecond, ErrRelayAbsent, HandshakeTimeout + 300*time.Millisecond},
		"not at all":                {nil, time.Hour, ErrHandshake, HandshakeTimeout + relayReasonWait},
		"the target gives nonsense": {[]byte{0, 1, 255}, 300 * time.Millisecond, ErrHandshake, 0},
	} {
		t.Run(name, func(t *testing.T) {
			synctest.Test(t, func(t *testing.T) {
				ended := make(chan struct{})
				svc, err := NewService([]ServiceMethod{{Name: "node.relay.connect", ID: RelayIDs.Connect, Kind: KindDuplex, Stream: func(ctx context.Context, _ Request, _ iter.Seq2[any, error], out func(any) error) (any, error) {
					defer close(ended)
					if x.item != nil {
						out(x.item)
					}
					select {
					case <-time.After(x.after):
						return nil, NewCallError(CodeUnreachable, relayNotAccepted)
					case <-ctx.Done():
						return nil, ctx.Err()
					}
				}}})
				if err != nil {
					t.Fatal(err)
				}
				a, b := net.Pipe()
				hc := func(seed byte, remote PeerID) HandshakeConfig {
					return HandshakeConfig{Profile: ProfileClassic, AppKey: "test", Seed: seedOf(seed), Remote: remote}
				}
				relay := make(chan *RPCConn, 1)
				go func() {
					sc, err := AcceptHello(b, AcceptConfig{Handshake: hc(20, ""), FailureDelay: -1}, Hello{Features: FeatureGuests}, nil)
					if err != nil {
						t.Error(err)
						close(relay)
						return
					}
					relay <- ServeRPC(sc, svc, RPCConfig{})
				}()
				sc, err := InitiateHello(t.Context(), a, hc(32, PeerID(peerOf(20))), Hello{})
				if err != nil {
					t.Fatal(err)
				}
				c, r := ServeRPC(sc, nil, RPCConfig{}), <-relay
				start := time.Now()
				_, err = RelayConnect(t.Context(), c, hc(32, PeerID(peerOf(31))), Hello{})
				if took := time.Since(start); !errors.Is(err, x.want) || took != x.took {
					t.Errorf("%v after %v, want %v after %v", err, took, x.want, x.took)
				}
				<-ended // also a call without an answer does not stay open at the relay
				if d := time.Since(start) - x.took; d != 0 {
					t.Errorf("the call ran on for %v", d)
				}
				CloseRPC(c)
				CloseRPC(r)
			})
		})
	}
}

func TestGuestPlaces(t *testing.T) {
	b := newGuestBook(GuestLimits{PerMinute: 2, PerSource: 2, PerTarget: 3, Total: 4})
	at := time.Unix(1000, 0)
	if !b.attempt("s", at) || !b.attempt("s", at) || b.attempt("s", at) || !b.attempt("x", at) {
		t.Fatal("attempts per minute and source")
	}
	if !b.attempt("s", at.Add(time.Minute)) {
		t.Fatal("a new minute")
	}
	var leave []func()
	for i, x := range []struct {
		from, to string
		ok       bool
	}{{"s1", "a", true}, {"s1", "a", true}, {"s1", "b", false}, {"s2", "a", true}, {"s3", "a", false}, {"s3", "b", true}, {"s4", "c", false}} {
		f := b.enter(x.from, PeerID(x.to))
		if (f != nil) != x.ok {
			t.Fatal("place", i, f != nil)
		}
		if f != nil {
			leave = append(leave, f)
		}
	}
	leave[0]()
	if b.enter("s4", "a") == nil {
		t.Fatal("a free place")
	}
	for _, f := range leave[1:] {
		f()
	}
	if b.total != 1 || len(b.open) != 3 { // source, target and both
		t.Fatal(b.total, len(b.open))
	}
	if DefaultGuestLimits != (GuestLimits{Bytes: 262144, Time: 180 * time.Second, PerMinute: 10, PerSource: 4, PerTarget: 8, Total: 32}) {
		t.Fatal(DefaultGuestLimits)
	}
}

func TestRedeemOverARelay(t *testing.T) {
	for _, guests := range []bool{true, false} {
		r := guestRelay(t, "closed", guests)
		relay := "/ip4/127.0.0.1/tcp/" + r.Addresses[0][strings.LastIndex(r.Addresses[0], ":")+1:] + "/alg-relay/" + PeerIDText(r.PeerID)
		dir := guestDir(t, 21, map[string]any{"relay": map[string]any{"use": []string{relay}}, "invite": map[string]any{"groups": []string{"visitors"}}}, `right("node.relay.reserve"); right("node.relay.accept");`)
		a := runOrFail(t, dir, RunOptions{Methods: guestEcho})
		// without hole punching: a direct connection would soon replace the one over the relay (421)
		b := runOrFail(t, guestDir(t, 22, map[string]any{"connect": map[string]any{"punch": false}}, ""), RunOptions{})
		accept := func(to PeerID) (InviteAccepted, string) {
			_, text, err := CreateInvite(dir, &InviteConfig{Groups: []string{"visitors"}}, to, "test", [][]byte{mustMa(t, relay)}, InviteCreate{Groups: []string{"visitors"}}, time.Now(), nil)
			if err != nil {
				t.Fatal(err)
			}
			ctx, cancel := context.WithTimeout(context.Background(), 30*time.Second)
			defer cancel()
			got, err := AcceptInvite(ctx, b, text, nil)
			return got, errText(err)
		}
		// the second time within the waiting time after the first (VM8): the same reason (RF17)
		if !guests {
			for _, at := range []string{"dialed", "waiting"} {
				if _, got := accept(a.PeerID); got != "503 "+ErrRelayGuests.Error() {
					t.Fatal(at, got)
				}
			}
			continue
		}
		for _, at := range []string{"dialed", "waiting"} {
			if _, got := accept(PeerID(peerOf(40))); got != "503 "+ErrRelayAbsent.Error() {
				t.Fatal("nobody with this peer ID is there:", at, got)
			}
		}
		for i := 0; ; i++ { // until A holds its reservation
			got, text := accept(a.PeerID)
			if text == "ok" {
				if text = echoText(got.Conn, "hi"); text != "ok" {
					t.Fatal(text)
				}
				break
			}
			if text != "503 "+ErrRelayAbsent.Error() || i > 2 {
				t.Fatal(text)
			}
			time.Sleep(1250 * time.Millisecond << i) // the waiting time after a failed setup is 1, 2, 4 … s, ±20 % (VM8)
		}
	}
}

// Wrong codes lock out no valid one, and a relay has its own share (RF5, IW7).
func TestInviteBrakeOverARelay(t *testing.T) {
	dir := guestDir(t, 1, map[string]any{"invite": map[string]any{"groups": []string{"visitors"}}}, "")
	loaded, err := LoadNodeConfig(filepath.Join(dir, "node.json"))
	if err != nil {
		t.Fatal(err)
	}
	n, err := NodeFromConfig(loaded, time.Now())
	if err != nil {
		t.Fatal(err)
	}
	hook := NewInviteHook(n, time.Now)
	code := func(uses uint64) []byte {
		return redeemInvite(t, dir, n.Identity.PeerID, "127.0.0.1:1", InviteCreate{Uses: uses}, time.Now()).Code
	}
	wrong := func() []byte {
		b := make([]byte, InviteCodeLen)
		rand.Read(b)
		return b
	}
	check := func(what, want, from string, c []byte, by byte) {
		t.Helper()
		_, _, err := hook(context.Background(), InviteQuery{Peer: PeerID(peerOf(by)), From: from, Args: []any{c}})
		if got := errText(err); got != want {
			t.Fatalf("%s: %s", what, got)
		}
	}
	refused, braked := "403 "+InviteRefused, "429 "+InviteTooMany
	used := code(1)
	check("first", "ok", "relay:r1", used, 3)
	for _, from := range []string{"relay:r1", "192.0.2.1"} {
		for range InviteFailures {
			check("wrong", refused, from, wrong(), 3)
		}
		check("the sixth wrong one", braked, from, wrong(), 3)
	}
	check("a used code of another peer counts as wrong", braked, "relay:r1", used, 4)
	check("the same peer gets its token again", "ok", "relay:r1", used, 3)
	check("a valid one goes through", "ok", "relay:r1", code(1), 4)
	check("nor for an address: others are behind it, too (IW7)", "ok", "192.0.2.1", code(1), 4)
	// attempts per minute: one relay uses up neither the share of another nor that of the node
	many := code(3)
	for range InvitePerMinute {
		check("within the share", "ok", "relay:r2", many, 3)
	}
	check("share used up", braked, "relay:r2", many, 3)
	check("another relay", "ok", "relay:r3", many, 3)
	check("a direct address", "ok", "192.0.2.2", many, 3)
}

func TestGuestsKeepIDOfObserved(t *testing.T) {
	dir := guestDir(t, 20, map[string]any{"relay": map[string]any{"serve": true, "guests": true}}, "")
	m := guestEcho[0]
	m.ID = NatIDs.Observed
	if _, err := RunNode(filepath.Join(dir, "node.json"), RunOptions{Methods: []ServiceMethod{m}}); err == nil || !strings.Contains(err.Error(), "ID 59 belongs to node.nat.observed") {
		t.Fatal(err)
	}
}
