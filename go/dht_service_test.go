package alligator

import (
	"bytes"
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"net"
	"net/netip"
	"os"
	"path/filepath"
	"reflect"
	"slices"
	"strings"
	"sync"
	"sync/atomic"
	"testing"
	"time"
)

var (
	dhtTestNet  = NetKey("dht-test")
	dhtLoopback = net.IP{127, 0, 0, 1}
)

func dhtTestID(t *testing.T, n byte) Identity {
	t.Helper()
	id, err := NewIdentity(bytes.Repeat([]byte{n}, 32), ProfileClassic)
	if err != nil {
		t.Fatal(err)
	}
	return id
}

func dhtUntil(t *testing.T, what string, ok func() bool) {
	t.Helper()
	for range 1000 { // 20 s: with few contacts a node looks again only after 5 s
		if ok() {
			return
		}
		time.Sleep(20 * time.Millisecond)
	}
	t.Fatalf("not reached: %s", what)
}

// dhtStart starts a service on 127.0.0.1; it ends with the test.
func dhtStart(t *testing.T, n byte, change func(*DHTServiceOptions)) *DHTService {
	t.Helper()
	o := DHTServiceOptions{Identity: dhtTestID(t, n), KNet: dhtTestNet, IPs: []string{"127.0.0.1"}, Server: func() bool { return true }, TCPPort: 4100 + uint16(n), PerSubnet: 2}
	if change != nil {
		change(&o)
	}
	s, err := StartDHT(o)
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { CloseDHT(s) })
	return s
}

func dhtAt(s *DHTService) DHTAddress {
	return DHTAddress{IP: dhtLoopback, Port: s.Port, PeerID: s.Options.Identity.PeerID}
}

func dhtContactOf(s *DHTService) DHTContact {
	return DHTContact{PeerID: s.Options.Identity.PeerID, IP: dhtLoopback, Port: s.Port}
}

func dhtAskOK(t *testing.T, s *DHTService, to DHTAddress, q DHTQuery) DHTReply {
	t.Helper()
	a, err := DHTAsk(context.Background(), s, to, q)
	if err != nil {
		t.Fatalf("%s: %v", q.Kind, err)
	}
	if to.PeerID != "" && a.PeerID != to.PeerID {
		t.Fatalf("%s: signed by another peer", q.Kind)
	}
	return a.Reply
}

func dhtTestEntry(t *testing.T, n byte) (*DHTEntry, []byte) {
	t.Helper()
	addr, err := ParseMultiaddr("/ip4/192.0.2.1/tcp/4100")
	if err != nil {
		t.Fatal(err)
	}
	now := nowMs()
	e, err := CreateDHTEntry(dhtTestID(t, n), dhtTestNet, [][]byte{addr}, 3600, now, uint32(now/86_400_000), dhtRandom(12))
	if err != nil {
		t.Fatal(err)
	}
	return &e, DHTTarget(e.BlindKey)
}

// dhtWire is a bare socket that sees every packet.
type dhtWire struct {
	conn *net.UDPConn
	port uint16
	mu   sync.Mutex
	seen [][]byte
}

func dhtNewWire(t *testing.T, port int) *dhtWire {
	t.Helper()
	c, err := net.ListenUDP("udp4", &net.UDPAddr{IP: dhtLoopback, Port: port})
	if err != nil {
		t.Fatal(err)
	}
	w := &dhtWire{conn: c, port: dhtPortOf(c)}
	t.Cleanup(func() { c.Close() })
	go func() {
		b := make([]byte, 4096)
		for {
			n, _, err := c.ReadFromUDP(b)
			if errors.Is(err, net.ErrClosed) {
				return
			}
			if err == nil {
				w.mu.Lock()
				w.seen = append(w.seen, bytes.Clone(b[:n]))
				w.mu.Unlock()
			}
		}
	}()
	return w
}

func (w *dhtWire) got() [][]byte {
	w.mu.Lock()
	defer w.mu.Unlock()
	return slices.Clone(w.seen)
}

func (w *dhtWire) send(packet []byte, port uint16) {
	w.conn.WriteToUDPAddrPort(packet, netip.AddrPortFrom(netip.AddrFrom4([4]byte{127, 0, 0, 1}), port))
}

func dhtTestRequest(t *testing.T, q DHTQuery, at time.Time, kNet []byte) []byte {
	t.Helper()
	m, err := EncodeDHTRequest(DHTRequest{TxID: dhtRandom(8), T: uint64(at.Unix()), Query: q})
	if err != nil {
		t.Fatal(err)
	}
	return dhtTestSeal(t, m, kNet)
}

func dhtTestSeal(t *testing.T, message, kNet []byte) []byte {
	t.Helper()
	p, err := SealDHTPacket(DHTPacketKey(kNet), message, dhtRandom(12))
	if err != nil {
		t.Fatal(err)
	}
	return p
}

func TestDHTThreeNodes(t *testing.T) {
	a, b, c := dhtStart(t, 1, nil), dhtStart(t, 2, nil), dhtStart(t, 3, nil)
	// a and c know only b; b learns both from their requests, a and c each other from its answers
	DHTHint(a, dhtContactOf(b))
	DHTHint(c, dhtContactOf(b))
	dhtUntil(t, "b knows a and c", func() bool { return DHTStatusOf(b).Contacts == 2 })
	if r := dhtAskOK(t, a, dhtAt(b), DHTQuery{Kind: DHTPing}); !r.ObservedIP.Equal(dhtLoopback) || r.ObservedPort != a.Port || r.TCPPort != 4102 {
		t.Errorf("pong: %+v", r)
	}
	nodes := dhtAskOK(t, a, dhtAt(b), DHTQuery{Kind: DHTFindNode, Target: DHTNodeID(dhtTestNet, c.Options.Identity.PeerID)})
	if len(nodes.Contacts) != 2 || !reflect.DeepEqual(nodes.Contacts[0], dhtContactOf(c)) || !reflect.DeepEqual(nodes.Contacts[1], dhtContactOf(a)) {
		t.Errorf("find_node: %+v", nodes.Contacts)
	}
	dhtUntil(t, "a knows c, c knows a", func() bool { return DHTStatusOf(a).Contacts == 2 && DHTStatusOf(c).Contacts == 2 })
	a.mu.Lock()
	for _, n := range DHTNearest(a.table, a.table.Self, 8) {
		if n.Port == b.Port && n.TCPPort != 4102 {
			t.Errorf("TCP port from the pong lost after find_node: %d", n.TCPPort)
		}
	}
	a.mu.Unlock()

	entry, target := dhtTestEntry(t, 9)
	if r := dhtAskOK(t, c, dhtAt(b), DHTQuery{Kind: DHTFindValue, Target: target}); r.Entry != nil || len(r.Contacts) != 2 {
		t.Errorf("find_value before store: %+v", r)
	}
	forged := *entry
	forged.Seq++
	for _, s := range []struct {
		entry *DHTEntry
		want  string
	}{{entry, "ok"}, {entry, "known"}, {&forged, "invalid"}} {
		if r := dhtAskOK(t, a, dhtAt(b), DHTQuery{Kind: DHTStoreCall, Entry: s.entry}); r.Result != s.want {
			t.Errorf("store: %s, want %s", r.Result, s.want)
		}
	}
	if r := dhtAskOK(t, c, dhtAt(b), DHTQuery{Kind: DHTFindValue, Target: target}); r.Entry == nil || !reflect.DeepEqual(r.Entry, entry) {
		t.Errorf("find_value: %+v", r)
	}
	if n := DHTStatusOf(b).Stored; n != 1 {
		t.Errorf("%d stored", n)
	}
}

func TestDHTClient(t *testing.T) {
	var server atomic.Bool
	var ms atomic.Int64
	a := dhtStart(t, 1, func(o *DHTServiceOptions) { o.Server, o.Clock = server.Load, ms.Load })
	b := dhtStart(t, 2, func(o *DHTServiceOptions) { o.Timeout = 300 * time.Millisecond })
	entry, target := dhtTestEntry(t, 9)
	dhtAskOK(t, a, dhtAt(b), DHTQuery{Kind: DHTPing})
	time.Sleep(100 * time.Millisecond)
	if n, m := DHTStatusOf(a).Contacts, DHTStatusOf(b).Contacts; n != 1 || m != 0 {
		t.Errorf("a knows %d, b %d", n, m)
	}
	if _, err := DHTAsk(context.Background(), b, dhtAt(a), DHTQuery{Kind: DHTPing}); err != ErrDHTTimeout {
		t.Errorf("a client answers: %v", err)
	}
	server.Store(true)
	if r := dhtAskOK(t, b, dhtAt(a), DHTQuery{Kind: DHTStoreCall, Entry: entry}); r.Result != "ok" || DHTStatusOf(a).Stored != 1 {
		t.Errorf("store: %+v", r)
	}
	// a short time as client, e.g. after a network change (DU10): nothing goes out, nothing is lost
	server.Store(false)
	if st := DHTStatusOf(a); st != (DHTStatus{Port: a.Port, Contacts: 1, Verified: -1, Stored: 1}) {
		t.Errorf("%+v", st)
	}
	get := DHTQuery{Kind: DHTFindValue, Target: target}
	if _, err := DHTAsk(context.Background(), b, dhtAt(a), get); err != ErrDHTTimeout {
		t.Errorf("a client gives entries out: %v", err)
	}
	ms.Add(DHTKeepStore.Milliseconds() - 1)
	wantEqual(t, "kept", DHTStatusOf(a).Stored, 1)
	server.Store(true)
	if r := dhtAskOK(t, b, dhtAt(a), get); r.Entry == nil {
		t.Error("back in time, but the entry is gone")
	}
	server.Store(false)
	wantEqual(t, "kept again", DHTStatusOf(a).Stored, 1)
	ms.Add(DHTKeepStore.Milliseconds())
	wantEqual(t, "forgotten as client", DHTStatusOf(a).Stored, 0)
}

func TestDHTSilence(t *testing.T) {
	s := dhtStart(t, 1, nil)
	w := dhtNewWire(t, 0)
	ping, now := DHTQuery{Kind: DHTPing}, time.Now()
	first := dhtTestRequest(t, ping, now, dhtTestNet)
	w.send(first, s.Port)
	dhtUntil(t, "an answer", func() bool { return len(w.got()) == 1 })
	answer, err := CreateDHTAnswer(dhtTestID(t, 3), dhtRandom(100), dhtRandom(8), DHTReply{Kind: DHTStoreCall, Result: "ok"})
	if err != nil {
		t.Fatal(err)
	}
	message, err := EncodeDHTAnswer(answer)
	if err != nil {
		t.Fatal(err)
	}
	changed := dhtTestRequest(t, ping, now, dhtTestNet)
	changed[100] ^= 1
	for _, p := range [][]byte{
		first, // repeated
		dhtTestRequest(t, ping, now, NetKey("other")),
		dhtTestRequest(t, ping, now.Add(-62*time.Second), dhtTestNet),
		dhtTestRequest(t, ping, now.Add(62*time.Second), dhtTestNet),
		changed,
		dhtTestRequest(t, ping, now, dhtTestNet)[:255],
		make([]byte, 4000), // longer than the buffer: an error on Windows
		{},
		dhtTestSeal(t, message, dhtTestNet), // an answer nobody asked for
	} {
		w.send(p, s.Port)
	}
	time.Sleep(400 * time.Millisecond)
	if n := len(w.got()); n != 1 {
		t.Errorf("%d answers", n)
	}
	w.send(dhtTestRequest(t, ping, now.Add(-50*time.Second), dhtTestNet), s.Port)
	dhtUntil(t, "still answers", func() bool { return len(w.got()) == 2 })
}

// What is sent begins with two bits 0; whoever receives accepts any nonce.
func TestDHTPacketNonce(t *testing.T) {
	s := dhtStart(t, 1, func(o *DHTServiceOptions) { o.RequestsPerIP = 1000 })
	w := dhtNewWire(t, 0)
	ctx, cancel := context.WithCancel(context.Background())
	var asks sync.WaitGroup
	for range 64 {
		asks.Go(func() { DHTAsk(ctx, s, DHTAddress{IP: dhtLoopback, Port: w.port}, DHTQuery{Kind: DHTPing}) })
	}
	dhtUntil(t, "64 requests", func() bool { return len(w.got()) == 64 })
	cancel()
	asks.Wait()
	for i := range 64 {
		m, err := EncodeDHTRequest(DHTRequest{TxID: dhtRandom(8), T: uint64(time.Now().Unix()), Query: DHTQuery{Kind: DHTPing}})
		if err != nil {
			t.Fatal(err)
		}
		nonce := dhtRandom(12)
		nonce[0] |= []byte{0x40, 0x80, 0xc0}[i%3]
		p, err := SealDHTPacket(DHTPacketKey(dhtTestNet), m, nonce)
		if err != nil {
			t.Fatal(err)
		}
		w.send(p, s.Port)
	}
	dhtUntil(t, "64 answers", func() bool { return len(w.got()) == 128 })
	nonces := map[string]bool{}
	for _, p := range w.got() {
		if p[0] > 0x3f {
			t.Fatalf("begins with %#x", p[0])
		}
		nonces[string(p[:12])] = true
	}
	wantEqual(t, "the rest stays random", len(nonces), 128)
}

func TestDHTAnswerSize(t *testing.T) {
	s := dhtStart(t, 1, nil)
	w := dhtNewWire(t, 0)
	entry, target := dhtTestEntry(t, 9)
	for i, c := range []struct {
		q    DHTQuery
		size int
	}{{DHTQuery{Kind: DHTPing}, 256}, {DHTQuery{Kind: DHTFindNode, Target: target}, 1232}, {DHTQuery{Kind: DHTStoreCall, Entry: entry}, 256}, {DHTQuery{Kind: DHTFindValue, Target: target}, 1232}} {
		p := dhtTestRequest(t, c.q, time.Now(), dhtTestNet)
		w.send(p, s.Port)
		dhtUntil(t, c.q.Kind, func() bool { return len(w.got()) == i+1 })
		if n := len(w.got()[i]); n != c.size || n > 3*len(p) {
			t.Errorf("%s: %d → %d", c.q.Kind, len(p), n)
		}
	}
}

func TestDHTLimitsPerIP(t *testing.T) {
	var clock atomic.Int64
	clock.Store(10_000)
	s := dhtStart(t, 1, func(o *DHTServiceOptions) { o.Clock, o.RequestsPerIP, o.StoresPerIP = clock.Load, 3, 1 })
	w := dhtNewWire(t, 0)
	for range 6 {
		w.send(dhtTestRequest(t, DHTQuery{Kind: DHTPing}, time.Now(), dhtTestNet), s.Port)
	}
	time.Sleep(400 * time.Millisecond)
	if n := len(w.got()); n != 3 {
		t.Errorf("%d answers", n)
	}
	b := dhtStart(t, 2, func(o *DHTServiceOptions) { o.Server = func() bool { return false } })
	e8, _ := dhtTestEntry(t, 8)
	e9, _ := dhtTestEntry(t, 9)
	for _, c := range []struct {
		after int64
		entry *DHTEntry
		want  string
	}{{1000, e8, "ok"}, {1000, e9, "full"}, {60_000, e9, "ok"}} {
		clock.Add(c.after)
		if r := dhtAskOK(t, b, dhtAt(s), DHTQuery{Kind: DHTStoreCall, Entry: c.entry}); r.Result != c.want {
			t.Errorf("store: %s, want %s", r.Result, c.want)
		}
	}
}

func TestDHTPings(t *testing.T) {
	s := dhtStart(t, 1, func(o *DHTServiceOptions) { o.Clock, o.Timeout = func() int64 { return 10_000 }, time.Minute })
	w := dhtNewWire(t, 0)
	c := DHTContact{PeerID: dhtTestID(t, 50).PeerID, IP: dhtLoopback, Port: w.port}
	for range 5 {
		DHTHint(s, c)
	}
	dhtUntil(t, "a ping", func() bool { return len(w.got()) > 0 })
	time.Sleep(200 * time.Millisecond)
	if n := len(w.got()); n != 1 {
		t.Errorf("%d pings to one contact", n)
	}
	for n := range 30 {
		c.PeerID = dhtTestID(t, byte(60+n)).PeerID
		DHTHint(s, c)
	}
	time.Sleep(400 * time.Millisecond)
	if n := len(w.got()); n != 20 {
		t.Errorf("%d pings in one second", n)
	}
}

func TestDHTPingsLater(t *testing.T) {
	var clock atomic.Int64
	clock.Store(10_000)
	s := dhtStart(t, 1, func(o *DHTServiceOptions) { o.Clock, o.Timeout = clock.Load, time.Minute })
	w := dhtNewWire(t, 0)
	hint := func(from, to int) {
		for n := from; n < to; n++ {
			DHTHint(s, DHTContact{PeerID: dhtTestID(t, byte(n)).PeerID, IP: dhtLoopback, Port: w.port})
		}
	}
	check := func(what string, sent, later int) {
		t.Helper()
		dhtUntil(t, what, func() bool { return len(w.got()) >= sent })
		time.Sleep(200 * time.Millisecond)
		s.mu.Lock()
		waiting := len(s.later)
		s.mu.Unlock()
		if n := len(w.got()); n != sent || waiting != later {
			t.Errorf("%s: %d pings sent and %d wait, want %d and %d", what, n, waiting, sent, later)
		}
	}
	hint(60, 90)
	hint(89, 90) // named again: it still waits once
	check("the limit", 20, 10)
	dhtPingLater(s)
	check("the second is not over", 20, 10)
	DHTForget(s, dhtTestID(t, 89).PeerID)
	check("whoever is deleted waits no longer", 20, 9)
	clock.Add(1000)
	dhtPingLater(s)
	check("the next second", 29, 0)
	hint(100, 200)
	check("at most 64 wait", 40, DHTPingsLater)
}

func TestDHTAnswerChecks(t *testing.T) {
	s := dhtStart(t, 1, func(o *DHTServiceOptions) { o.Timeout = 500 * time.Millisecond })
	w, other := dhtNewWire(t, 0), dhtNewWire(t, 0)
	id5, id6 := dhtTestID(t, 5), dhtTestID(t, 6)
	answer := func(packet []byte, signer Identity, kind string, change ...func(*DHTRequest)) DHTAnswer {
		b, err := OpenDHTPacket(s.kDHT, packet)
		if err != nil {
			t.Fatal(err)
		}
		m, err := DecodeDHTMessage(b)
		if err != nil {
			t.Fatal(err)
		}
		r := DHTReply{Kind: kind, ObservedIP: dhtLoopback, ObservedPort: 1}
		if kind == DHTStoreCall {
			r = DHTReply{Kind: kind, Result: "ok"}
		}
		for _, f := range change { // it answers another request with the same txid
			f(m.Request)
			if b, err = EncodeDHTRequest(*m.Request); err != nil {
				t.Fatal(err)
			}
		}
		a, err := CreateDHTAnswer(signer, b, m.Request.TxID, r)
		if err != nil {
			t.Fatal(err)
		}
		return a
	}
	send := func(from *dhtWire, a DHTAnswer) {
		b, err := EncodeDHTAnswer(a)
		if err != nil {
			t.Fatal(err)
		}
		from.send(dhtTestSeal(t, b, dhtTestNet), s.Port)
	}
	ask := func(peer PeerID, reply func(packet []byte)) (PeerID, error) {
		n := len(w.got())
		type result struct {
			peer PeerID
			err  error
		}
		done := make(chan result, 1)
		go func() {
			a, err := DHTAsk(context.Background(), s, DHTAddress{IP: dhtLoopback, Port: w.port, PeerID: peer}, DHTQuery{Kind: DHTPing})
			done <- result{a.PeerID, err}
		}()
		dhtUntil(t, "the request", func() bool { return len(w.got()) > n })
		reply(w.got()[n])
		r := <-done
		return r.peer, r.err
	}
	for _, c := range []struct {
		what  string
		reply func([]byte)
		want  error
	}{
		{"signed by another peer", func(p []byte) { send(w, answer(p, id6, DHTPing)) }, ErrDHTAnswer},
		{"wrong signature", func(p []byte) { a := answer(p, id6, DHTPing); a.PeerID = id5.PeerID; send(w, a) }, ErrDHTAnswer},
		{"answer to another question", func(p []byte) { send(w, answer(p, id5, DHTStoreCall)) }, ErrDHTAnswer},
		{"signed for another request with the same txid", func(p []byte) {
			send(w, answer(p, id5, DHTPing, func(r *DHTRequest) { r.Query = DHTQuery{Kind: DHTFindNode, Target: dhtRandom(32)} }))
		}, ErrDHTAnswer},
		{"from another address", func(p []byte) { send(other, answer(p, id5, DHTPing)) }, ErrDHTTimeout},
	} {
		if _, err := ask(id5.PeerID, c.reply); err != c.want {
			t.Errorf("%s: %v, want %v", c.what, err, c.want)
		}
	}
	if n := DHTStatusOf(s).Contacts; n != 0 {
		t.Errorf("%d contacts", n)
	}
	if p, err := ask(id5.PeerID, func(p []byte) { send(w, answer(p, id5, DHTPing)) }); err != nil || p != id5.PeerID {
		t.Errorf("right answer: %v", err)
	}
	if p, err := ask("", func(p []byte) { send(w, answer(p, id6, DHTPing)) }); err != nil || p != id6.PeerID {
		t.Errorf("without a peer ID anybody: %v", err)
	}
	if n := DHTStatusOf(s).Contacts; n != 2 {
		t.Errorf("%d contacts", n)
	}
	for range 3 {
		if _, err := ask(id5.PeerID, func([]byte) {}); err != ErrDHTTimeout {
			t.Errorf("no answer: %v", err)
		}
	}
	if n := DHTStatusOf(s).Contacts; n != 1 {
		t.Errorf("%d contacts after three unanswered requests", n)
	}
}

func TestDHTClosedPortAndClose(t *testing.T) {
	s := dhtStart(t, 1, func(o *DHTServiceOptions) { o.Timeout = 200 * time.Millisecond })
	b, gone := dhtStart(t, 2, nil), dhtStart(t, 3, nil)
	CloseDHT(gone)
	ping := DHTQuery{Kind: DHTPing}
	if _, err := DHTAsk(context.Background(), s, dhtAt(gone), ping); err != ErrDHTTimeout {
		t.Errorf("closed port: %v", err)
	}
	dhtAskOK(t, s, dhtAt(b), ping)
	if _, err := DHTAsk(context.Background(), s, DHTAddress{IP: net.ParseIP("2001:db8::1"), Port: 4100}, ping); err != ErrDHTAddress {
		t.Errorf("IPv6 without a socket: %v", err)
	}
	ctx, cancel := context.WithCancel(context.Background())
	cancel()
	if _, err := DHTAsk(ctx, s, dhtAt(gone), ping); err != context.Canceled {
		t.Errorf("cancelled: %v", err)
	}
	done := make(chan error)
	go func() {
		_, err := DHTAsk(context.Background(), s, dhtAt(gone), ping)
		done <- err
	}()
	dhtUntil(t, "an open request", func() bool { s.mu.Lock(); defer s.mu.Unlock(); return len(s.open) == 1 })
	CloseDHT(s)
	if err := <-done; err != ErrDHTClosed {
		t.Errorf("open request at the end: %v", err)
	}
	if _, err := DHTAsk(context.Background(), s, dhtAt(b), ping); err != ErrDHTClosed {
		t.Errorf("after the end: %v", err)
	}
}

func TestDHTListenIPs(t *testing.T) {
	for _, c := range [][2]string{
		{"", ""},
		{"192.0.2.1 192.0.2.1 2001:db8::1", "192.0.2.1 2001:db8::1"},
		{"192.0.2.1 0.0.0.0 2001:db8::1", "0.0.0.0 2001:db8::1"},
		{":: 127.0.0.1 ::1", ":: 127.0.0.1"},
		{"::ffff:192.0.2.1 192.0.2.1", "192.0.2.1"},
	} {
		if got := strings.Join(DHTListenIPs(strings.Fields(c[0])), " "); got != c[1] {
			t.Errorf("%q: %q, want %q", c[0], got, c[1])
		}
	}
}

// dhtFreePort returns a port that is free for TCP and for UDP: the two have different ones, and
// Windows keeps whole ranges for itself (netsh int ipv4 show excludedportrange udp).
func dhtFreePort(t *testing.T) int {
	t.Helper()
	for range 5000 { // the blocks have 100 ports, several may follow each other
		u, err := net.ListenUDP("udp4", &net.UDPAddr{IP: dhtLoopback})
		if err != nil {
			t.Fatal(err)
		}
		port := int(dhtPortOf(u))
		l, err := net.Listen("tcp4", fmt.Sprintf("127.0.0.1:%d", port))
		u.Close()
		if err == nil {
			l.Close()
			return port
		}
	}
	t.Fatal("no free port")
	return 0
}

// dhtRun runs a node from a node.json with these settings; it ends with the test.
func dhtRun(t *testing.T, extra map[string]any) (*RunningNode, error) {
	t.Helper()
	cfg := map[string]any{"v": 1, "seed": "node.seed", "appKey": "dht-test", "profile": "classic", "listen": []string{fmt.Sprintf("/ip4/127.0.0.1/tcp/%d", dhtFreePort(t))}, "mdns": false, "local": false}
	for k, v := range extra {
		cfg[k] = v
	}
	b, err := json.Marshal(cfg)
	if err != nil {
		t.Fatal(err)
	}
	path := filepath.Join(t.TempDir(), "node.json")
	if err := os.WriteFile(path, b, 0o600); err != nil {
		t.Fatal(err)
	}
	n, err := RunNode(path, RunOptions{})
	if err == nil {
		t.Cleanup(func() { CloseNode(n) })
	}
	return n, err
}

func dhtRunOK(t *testing.T, extra map[string]any) *RunningNode {
	t.Helper()
	n, err := dhtRun(t, extra)
	if err != nil {
		t.Fatal(err)
	}
	return n
}

func dhtTCPPort(t *testing.T, n *RunningNode) int {
	t.Helper()
	a, err := netip.ParseAddrPort(n.Addresses[0])
	if err != nil {
		t.Fatal(err)
	}
	return int(a.Port())
}

// dhtFree: can the UDP port be bound? Then nobody has it.
func dhtFree(port int) bool {
	c, err := net.ListenUDP("udp4", &net.UDPAddr{IP: dhtLoopback, Port: port})
	if err != nil {
		return false
	}
	c.Close()
	return true
}

func TestDHTNode(t *testing.T) {
	a := dhtStart(t, 1, func(o *DHTServiceOptions) { o.Timeout = 300 * time.Millisecond })
	ask := func(n *RunningNode) (DHTReply, error) {
		r, err := DHTAsk(context.Background(), a, DHTAddress{IP: dhtLoopback, Port: uint16(n.DHTPort), PeerID: n.PeerID}, DHTQuery{Kind: DHTPing})
		return r.Reply, err
	}
	server := dhtRunOK(t, map[string]any{"dht": map[string]any{"mode": "server"}})
	tcp := dhtTCPPort(t, server)
	if server.DHTPort != tcp || server.DHTPortTaken != 0 || !slices.Equal(server.Discovery, []string{"dht"}) {
		t.Errorf("port %d (taken %d), TCP %d, discovery %v", server.DHTPort, server.DHTPortTaken, tcp, server.Discovery)
	}
	if r, err := ask(server); err != nil || int(r.TCPPort) != tcp {
		t.Errorf("server: %+v %v", r, err)
	}
	if dhtFree(tcp) {
		t.Error("the port of a running server is free")
	}
	CloseNode(server)
	if !dhtFree(tcp) {
		t.Error("the port is still taken after the end")
	}

	auto := dhtRunOK(t, map[string]any{"dht": true})
	if _, err := ask(auto); auto.DHTPort != dhtTCPPort(t, auto) || err != ErrDHTTimeout {
		t.Errorf("auto is client while the reachability is not known: port %d, %v", auto.DHTPort, err)
	}
	if _, err := ask(dhtRunOK(t, map[string]any{"dht": map[string]any{"scope": "lan"}})); err != nil {
		t.Errorf("auto in a private network is server: %v", err)
	}
	client := dhtRunOK(t, map[string]any{"dht": map[string]any{"mode": "client", "port": 65535}})
	if _, err := ask(client); client.DHTPort == 65535 || err != ErrDHTTimeout {
		t.Errorf("client: port %d, %v", client.DHTPort, err)
	}
	if _, err := dhtRun(t, map[string]any{"listen": []string{}, "dht": map[string]any{"mode": "server"}}); err == nil || !strings.Contains(err.Error(), `"dht.port"`) || !strings.Contains(err.Error(), `"listen"`) {
		t.Errorf("server without a port: %v", err)
	}
}

func TestDHTOff(t *testing.T) {
	for _, extra := range []map[string]any{{}, {"dht": false}} {
		n := dhtRunOK(t, extra)
		if n.DHTPort != 0 || n.dht != nil || len(n.Discovery) != 0 || !dhtFree(dhtTCPPort(t, n)) {
			t.Errorf("%v: port %d, discovery %v", extra, n.DHTPort, n.Discovery)
		}
	}
}

func TestDHTPortNotAvailable(t *testing.T) {
	// TCP and UDP have ports of their own: hold the UDP one, then give the node this TCP port
	w := dhtNewWire(t, dhtFreePort(t))
	listen := []string{fmt.Sprintf("/ip4/127.0.0.1/tcp/%d", w.port)}
	n := dhtRunOK(t, map[string]any{"listen": listen, "dht": map[string]any{"mode": "server"}})
	if n.DHTPortTaken != int(w.port) || n.DHTPort == int(w.port) {
		t.Errorf("port %d, taken %d, blocked %d", n.DHTPort, n.DHTPortTaken, w.port)
	}
	dhtAskOK(t, dhtStart(t, 1, nil), DHTAddress{IP: dhtLoopback, Port: uint16(n.DHTPort), PeerID: n.PeerID}, DHTQuery{Kind: DHTPing})
	CloseNode(n)
	_, err := dhtRun(t, map[string]any{"listen": listen, "dht": map[string]any{"mode": "server", "port": w.port}})
	if err == nil || !strings.Contains(err.Error(), fmt.Sprintf("UDP port %d is not available", w.port)) {
		t.Errorf("fixed port: %v", err)
	}
}
