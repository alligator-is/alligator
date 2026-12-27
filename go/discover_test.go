package alligator

// Finding addresses (step 4f.3, PLANUNG VM3–VM5, VM22): classes of the race, sources in the
// node (mDNS, $lookup, pkarr), the filter of foreign addresses, and local connections outside
// the rule of 5.2 (finding of 4c.8).

import (
	"bytes"
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"net"
	"os"
	"path/filepath"
	"slices"
	"strconv"
	"strings"
	"sync/atomic"
	"testing"
	"time"
)

// findNode runs a node with seed byte seed; json overrides entries of the default node.json
// (nil removes one); code (may be "") gives it an own token in held/.
func findNode(t *testing.T, seed byte, entries map[string]any, code string, opts RunOptions) *RunningNode {
	t.Helper()
	rootID, _, _ := OwnRootID(seedOf(7), ProfileClassic)
	cfg := map[string]any{"v": 1, "seed": "node.seed", "appKey": "test", "profile": "classic", "listen": []string{"/ip4/127.0.0.1/tcp/0"},
		"mdns": false, "local": false, "roots": []string{RootIDText(rootID)}, "limits": map[string]any{"datalogTimeMs": 1000}}
	for k, v := range entries {
		if v == nil {
			delete(cfg, k)
		} else {
			cfg[k] = v
		}
	}
	dir := t.TempDir()
	b, _ := json.Marshal(cfg)
	os.WriteFile(filepath.Join(dir, "node.json"), b, 0o600)
	os.WriteFile(filepath.Join(dir, "node.seed"), []byte(strings.Repeat(fmt.Sprintf("%02x", seed), 32)+"\n"), 0o600)
	if code != "" {
		if err := saveHeld(HeldDir(filepath.Join(dir, "node.json")), nodeToken(t, seedOf(7), peerOf(seed), code)); err != nil {
			t.Fatal(err)
		}
	}
	opts.Methods = append(opts.Methods, ServiceMethod{Name: "echo", ID: 8, Handler: func(_ context.Context, c Request) (any, error) { return c.Args[0], nil }})
	n, err := RunNode(filepath.Join(dir, "node.json"), opts)
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { CloseNode(n) })
	return n
}

// announcedNode is findNode whose own record has its loopback address (announce).
func announcedNode(t *testing.T, seed byte, entries map[string]any, code string, opts RunOptions) *RunningNode {
	t.Helper()
	ln, err := net.Listen("tcp4", "127.0.0.1:0")
	if err != nil {
		t.Fatal(err)
	}
	at := "/ip4/127.0.0.1/tcp/" + strconv.Itoa(ln.Addr().(*net.TCPAddr).Port)
	ln.Close()
	all := map[string]any{"listen": []string{at}, "announce": []string{at}}
	for k, v := range entries {
		all[k] = v
	}
	return findNode(t, seed, all, code, opts)
}

// quietMDNS is a UDP socket that counts the mDNS questions it gets and never answers.
func quietMDNS(t *testing.T) (string, *atomic.Int32) {
	c, err := net.ListenPacket("udp4", "127.0.0.1:0")
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { c.Close() })
	var count atomic.Int32
	go func() {
		buf := make([]byte, 2048)
		for {
			if _, _, err := c.ReadFrom(buf); err != nil {
				return
			}
			count.Add(1)
		}
	}()
	return c.LocalAddr().String(), &count
}

func addrTexts(t *testing.T, addrs [][]byte) []string {
	out := make([]string, len(addrs))
	for i, a := range addrs {
		s, err := MultiaddrText(a)
		if err != nil {
			t.Fatal(err)
		}
		out[i] = s
	}
	return out
}

func drainQueue(q *DialQueue) [][]byte {
	var out [][]byte
	for a := QueueTake(q); a != nil; a = QueueTake(q) {
		out = append(out, a)
	}
	return out
}

func relayAddrOf(t *testing.T, base string, seed byte) []byte {
	return mustMA(t, base+"/alg-relay/"+PeerIDText(PeerID(peerOf(seed))))
}

func TestDialClasses(t *testing.T) {
	q := NewDialQueue(nil)
	relay := relayAddrOf(t, "/ip4/198.51.100.9/tcp/4100", 20)
	QueueAdd(q, [][]byte{mustMA(t, "/ip4/203.0.113.5/tcp/1"), relay, mustMA(t, "/ip4/192.168.1.5/tcp/2")}, false)
	QueueAdd(q, [][]byte{mustMA(t, "/ip4/203.0.113.9/tcp/9"), mustMA(t, "/ip4/10.0.0.9/tcp/9")}, true)
	QueueAdd(q, [][]byte{mustMA(t, "/ip4/192.168.1.5/tcp/2")}, false) // duplicate
	want := []string{"/ip4/203.0.113.9/tcp/9", "/ip4/10.0.0.9/tcp/9", "/ip4/192.168.1.5/tcp/2", "/ip4/203.0.113.5/tcp/1", addrTexts(t, [][]byte{relay})[0]}
	if got := addrTexts(t, drainQueue(q)); !slices.Equal(got, want) {
		t.Fatal(got)
	}
}

func TestDialQueueIPv6First(t *testing.T) {
	q := NewDialQueue(nil)
	QueueAdd(q, [][]byte{mustMA(t, "/ip4/203.0.113.1/tcp/1"), mustMA(t, "/ip4/203.0.113.2/tcp/1"), mustMA(t, "/ip6/2001:db8::1/tcp/1"), mustMA(t, "/ip6/2001:db8::2/tcp/1"), mustMA(t, "/ip4/203.0.113.3/tcp/1")}, false)
	want := []string{"/ip6/2001:db8::1/tcp/1", "/ip4/203.0.113.1/tcp/1", "/ip6/2001:db8::2/tcp/1", "/ip4/203.0.113.2/tcp/1", "/ip4/203.0.113.3/tcp/1"}
	if got := addrTexts(t, drainQueue(q)); !slices.Equal(got, want) {
		t.Fatal(got)
	}
}

func TestOpenRelayBeforeOtherRelays(t *testing.T) {
	open := PeerID(peerOf(21))
	q := NewDialQueue(func(r PeerID) bool { return r == open })
	other := relayAddrOf(t, "/ip4/198.51.100.1/tcp/1", 22)
	mine := relayAddrOf(t, "/ip4/198.51.100.2/tcp/1", 21)
	QueueAdd(q, [][]byte{other, mine}, false)
	if got, want := addrTexts(t, drainQueue(q)), addrTexts(t, [][]byte{mine, other}); !slices.Equal(got, want) {
		t.Fatal(got)
	}
}

// The LAN before the relay: an answer of mDNS that comes a little later still wins. It comes after
// 40 ms; in the LAN an attempt takes 20 ms.
func TestRaceLANBeforeRelay(t *testing.T) {
	lan := mustMA(t, "/ip4/192.168.1.7/tcp/7")
	relay := relayAddrOf(t, "/ip4/198.51.100.1/tcp/1", 22)
	direct, viaRelay := &SecureConn{}, &SecureConn{}
	race := func(relayTakes, hold time.Duration, answer bool) (*SecureConn, []string) {
		t.Helper()
		var started []string
		sc, err := RaceFound(context.Background(), PeerID(peerOf(9)), FindOptions{
			Hints: [][]byte{relay},
			Sources: []AddrSource{func(ctx context.Context, _ PeerID, _ func([][]byte)) [][]byte {
				if !answer {
					<-ctx.Done()
				}
				time.Sleep(40 * time.Millisecond)
				return [][]byte{lan}
			}},
			OnStart: func(a []byte) { started = append(started, addrTexts(t, [][]byte{a})[0]) },
			Attempt: func(ctx context.Context, a []byte) (*SecureConn, error) {
				wait, sc := relayTakes, viaRelay
				if string(a) == string(lan) {
					wait, sc = 20*time.Millisecond, direct
				}
				select {
				case <-time.After(wait):
					return sc, nil
				case <-ctx.Done():
					return nil, ctx.Err()
				}
			},
			Delay:     10 * time.Second,
			RelayHold: hold,
		})
		if err != nil {
			t.Fatal(err)
		}
		return sc, started
	}
	// the relay waits for the answer, then for the direct attempt
	if sc, started := race(time.Millisecond, 5*time.Second, true); sc != direct || !slices.Equal(started, addrTexts(t, [][]byte{lan})) {
		t.Fatal("held:", started)
	}
	// it does not wait: then the direct one starts beside it at once, not after Delay
	if sc, started := race(5*time.Second, 0, true); sc != direct || !slices.Equal(started, addrTexts(t, [][]byte{relay, lan})) {
		t.Fatal("beside:", started)
	}
	// no answer: the relay starts once the time is over
	if sc, _ := race(time.Millisecond, 50*time.Millisecond, false); sc != viaRelay {
		t.Fatal("alone")
	}
}

func TestRaceWithSupply(t *testing.T) {
	ctx := context.Background()
	late := mustMA(t, "/ip4/203.0.113.7/tcp/7")
	relay := relayAddrOf(t, "/ip4/198.51.100.1/tcp/1", 22)
	fake := &SecureConn{}
	var started []string
	sc, err := RaceFound(ctx, PeerID(peerOf(9)), FindOptions{
		Hints: [][]byte{mustMA(t, "/ip4/203.0.113.1/tcp/1"), relay},
		Sources: []AddrSource{func(ctx context.Context, _ PeerID, _ func([][]byte)) [][]byte {
			time.Sleep(100 * time.Millisecond)
			return [][]byte{late}
		}},
		OnStart: func(a []byte) { started = append(started, addrTexts(t, [][]byte{a})[0]) },
		Attempt: func(ctx context.Context, a []byte) (*SecureConn, error) {
			wait := 2 * time.Second
			if string(a) == string(late) {
				wait = 50 * time.Millisecond
			}
			select {
			case <-time.After(wait):
			case <-ctx.Done():
				return nil, ctx.Err()
			}
			if string(a) != string(late) {
				return nil, errors.New("slow")
			}
			return fake, nil
		},
		Delay: 50 * time.Millisecond,
	})
	if err != nil || sc != fake {
		t.Fatal(sc, err)
	}
	// the relay did not start before the late direct one won
	if !slices.Equal(started, []string{"/ip4/203.0.113.1/tcp/1", "/ip4/203.0.113.7/tcp/7"}) {
		t.Fatal(started)
	}
	// nothing found: unreachable at once
	_, err = RaceFound(ctx, PeerID(peerOf(9)), FindOptions{
		Sources: []AddrSource{func(context.Context, PeerID, func([][]byte)) [][]byte { return nil }},
		Attempt: func(context.Context, []byte) (*SecureConn, error) { return fake, nil },
	})
	if !errors.Is(err, ErrNoAddress) {
		t.Fatal(err)
	}
}

// A record with quic-v1 counts, but such an address is no attempt and holds up no relay.
func TestRaceSkipsQUIC(t *testing.T) {
	id := mustIdentity(t, seedOf(9))
	quic := [][]byte{mustMA(t, "/ip4/203.0.113.1/udp/1/quic-v1"), relayAddrOf(t, "/ip4/198.51.100.1/udp/1/quic-v1", 21)}
	fake := &SecureConn{}
	race := func(addrs [][]byte) (started []string, sc *SecureConn, err error) {
		b, err := CreateAddressRecord(id, addrs, 3600, nowMs(), false)
		if err != nil {
			t.Fatal(err)
		}
		rec, err := ParseAddressRecord(b)
		if err != nil || len(rec.Addrs) != len(addrs) {
			t.Fatal(rec.Addrs, err)
		}
		sc, err = RaceFound(context.Background(), id.PeerID, FindOptions{
			Sources: []AddrSource{func(context.Context, PeerID, func([][]byte)) [][]byte { return rec.Addrs }},
			OnStart: func(a []byte) { started = append(started, addrTexts(t, [][]byte{a})[0]) },
			Attempt: func(context.Context, []byte) (*SecureConn, error) { return fake, nil },
			Delay:   10 * time.Second, RelayDelay: 10 * time.Second,
		})
		return started, sc, err
	}
	for _, want := range [][]byte{mustMA(t, "/ip4/203.0.113.1/tcp/1"), relayAddrOf(t, "/ip4/198.51.100.1/tcp/1", 22)} {
		t0 := time.Now()
		started, sc, err := race(append(slices.Clone(quic), want))
		if err != nil || sc != fake || !slices.Equal(started, addrTexts(t, [][]byte{want})) {
			t.Fatal(started, err)
		}
		if d := time.Since(t0); d > 5*time.Second {
			t.Fatalf("waited %v for an address that nobody dials", d)
		}
	}
	started, _, err := race(quic)
	if !errors.Is(err, ErrMultiaddr) || !strings.Contains(err.Error(), "not dialable") || len(started) != 0 {
		t.Fatal(started, err)
	}
}

// The DHT gives the record before the peer moved first; the later one joins the race (KU10).
func TestRaceLaterDHTRecordJoins(t *testing.T) {
	id, err := NewIdentity(seedOf(9), ProfileClassic)
	if err != nil {
		t.Fatal(err)
	}
	now := time.Now()
	old, moved := mustMA(t, "/ip4/203.0.113.1/tcp/1"), mustMA(t, "/ip4/203.0.113.2/tcp/1")
	record := func(a []byte, at time.Time) []byte {
		r, err := CreateAddressRecord(id, [][]byte{a}, 3600, uint64(at.UnixMilli()), false)
		if err != nil {
			t.Fatal(err)
		}
		return r
	}
	fake := &SecureConn{}
	for _, refused := range []bool{false, true} {
		var started []string
		sources := AddrSources(SourceDeps{
			Book:    NewAddressBook(0),
			Now:     func() time.Time { return now },
			Foreign: func(a [][]byte) [][]byte { return a },
			DHT: func(ctx context.Context, _ PeerID, found func([]byte)) {
				found(record(old, now.Add(-time.Second)))
				time.Sleep(100 * time.Millisecond)
				found(record(moved, now))
				<-ctx.Done() // the search goes on until the race is over
			},
		})
		sc, err := RaceFound(context.Background(), id.PeerID, FindOptions{
			Sources: sources,
			OnStart: func(a []byte) { started = append(started, addrTexts(t, [][]byte{a})[0]) },
			Attempt: func(ctx context.Context, a []byte) (*SecureConn, error) {
				if bytes.Equal(a, moved) {
					return fake, nil
				}
				// nobody is there any more; or somebody who refuses, then nothing runs until the later record
				if !refused {
					<-ctx.Done()
				}
				return nil, errors.New("gone")
			},
			Delay: 20 * time.Millisecond,
		})
		if err != nil || sc != fake || !slices.Equal(started, addrTexts(t, [][]byte{old, moved})) {
			t.Fatal(refused, sc, err, started)
		}
	}
}

// A direct attempt that succeeds after a relay path won is taken late (VM6a).
func TestRaceLateDirectAfterRelay(t *testing.T) {
	direct := mustMA(t, "/ip4/203.0.113.1/tcp/1")
	relay := relayAddrOf(t, "/ip4/198.51.100.1/tcp/1", 22)
	viaRelay, late := &SecureConn{}, &SecureConn{}
	got := make(chan *SecureConn, 1)
	// the caller cancels its context once RaceFound returned: the direct one runs on anyway
	ctx, cancel := context.WithTimeout(context.Background(), 5*time.Second)
	sc, err := RaceFound(ctx, PeerID(peerOf(9)), FindOptions{
		Hints: [][]byte{direct, relay},
		// the direct one needs 400 ms, the relay starts 100 ms after it and wins at once
		Attempt: func(ctx context.Context, a []byte) (*SecureConn, error) {
			if string(a) != string(direct) {
				return viaRelay, nil
			}
			select {
			case <-time.After(400 * time.Millisecond):
				return late, nil
			case <-ctx.Done():
				return nil, ctx.Err()
			}
		},
		Delay:      50 * time.Millisecond,
		RelayDelay: 100 * time.Millisecond,
		Late:       func(x *SecureConn) { got <- x },
	})
	cancel()
	if err != nil || sc != viaRelay {
		t.Fatal("the relay path wins first:", err)
	}
	select {
	case x := <-got:
		if x != late {
			t.Fatal("another connection handed over")
		}
	case <-time.After(2 * time.Second):
		t.Fatal("the direct one did not come")
	}
}

func TestWithoutMDNSNeitherAnswerNorAsk(t *testing.T) {
	to, count := quietMDNS(t)
	a := findNode(t, 3, map[string]any{"mdns": nil}, `right("echo");`, RunOptions{MDNSTest: &MDNSTest{To: to, Timeout: 200 * time.Millisecond}})
	if slices.Contains(a.Discovery, "mdns") || a.MDNSPort != 0 {
		t.Fatal(a.Discovery, a.MDNSPort)
	}
	if _, err := NodeConnect(context.Background(), a, PeerID(peerOf(9)), ConnectOptions{}); !errors.Is(err, ErrNoAddress) {
		t.Fatal(err)
	}
	time.Sleep(50 * time.Millisecond)
	if n := count.Load(); n != 0 {
		t.Fatal("questions:", n)
	}
}

func TestMDNSAskQuietTime(t *testing.T) {
	ctx := context.Background()
	to, count := quietMDNS(t)
	var clock atomic.Int64
	clock.Store(time.Now().UnixNano())
	a := findNode(t, 3, map[string]any{"mdns": map[string]any{"ask": true}}, `right("echo");`, RunOptions{
		MDNSTest: &MDNSTest{To: to, Timeout: 200 * time.Millisecond},
		Now:      func() time.Time { return time.Unix(0, clock.Load()) },
	})
	connect := func(seed byte, want int32, what string) {
		t.Helper()
		if _, err := NodeConnect(ctx, a, PeerID(peerOf(seed)), ConnectOptions{}); !errors.Is(err, ErrNoAddress) {
			t.Fatal(err)
		}
		time.Sleep(50 * time.Millisecond)
		if n := count.Load(); n != want {
			t.Fatal(what, n)
		}
	}
	connect(9, 1, "first question")
	clock.Add(int64(2 * time.Second)) // past the waiting time after the failed setup (VM8)
	connect(9, 1, "quiet")
	connect(10, 2, "another peer is asked")
	clock.Add(int64(MDNSQuiet + time.Millisecond))
	connect(9, 3, "asked again after 10 min")
}

func TestPeerFoundOnlyViaMDNS(t *testing.T) {
	b := findNode(t, 2, map[string]any{"mdns": true}, `right("echo");`, RunOptions{MDNSTest: &MDNSTest{Bind: "127.0.0.1:0"}})
	if b.MDNSPort == 0 {
		t.Fatal("no mDNS port")
	}
	a := findNode(t, 3, map[string]any{"mdns": true}, `right("echo");`, RunOptions{MDNSTest: &MDNSTest{To: "127.0.0.1:" + strconv.Itoa(b.MDNSPort)}})
	if v, err := NodeCall(context.Background(), a, b.PeerID, "echo", []any{"lan"}, ConnectOptions{}); err != nil || v != "lan" {
		t.Fatal(v, err)
	}
}

func TestMDNSNamesTheFirstTCPPort(t *testing.T) {
	listen := []string{"/ip4/127.0.0.1/tcp/0", "/ip4/127.0.0.1/tcp/0"}
	n := findNode(t, 2, map[string]any{"mdns": map[string]any{"answer": true}, "listen": listen}, "", RunOptions{MDNSTest: &MDNSTest{Bind: "127.0.0.1:0"}})
	if len(n.Addresses) != 2 || n.Addresses[0] == n.Addresses[1] {
		t.Fatal(n.Addresses)
	}
	found, err := FindMDNS(context.Background(), MDNSFindOptions{KNet: NetKey("test"), Peer: n.PeerID, To: "127.0.0.1:" + strconv.Itoa(n.MDNSPort)})
	if err != nil || len(found) != 1 || !bytes.Equal(found[0], addrOfNode(t, n)) {
		t.Fatal(found, n.Addresses, err)
	}
}

func TestPeerFoundOnlyViaLookup(t *testing.T) {
	ctx := context.Background()
	b := announcedNode(t, 2, nil, `right("echo");`, RunOptions{})
	c := findNode(t, 4, nil, `right("echo");`, RunOptions{})
	a := findNode(t, 3, nil, `right("echo"); right("$lookup");`, RunOptions{DialLoopback: true})
	plain := findNode(t, 5, nil, `right("echo"); right("$lookup");`, RunOptions{})
	for _, x := range []struct{ from, to *RunningNode }{{c, b}, {a, c}, {plain, c}} { // C knows B
		if _, err := NodeDial(ctx, x.from, x.to.PeerID, [][]byte{addrOfNode(t, x.to)}); err != nil {
			t.Fatal(err)
		}
	}
	// without DialLoopback the record comes, but its loopback address is not dialed (SPEC 2)
	if _, err := NodeConnect(ctx, plain, b.PeerID, ConnectOptions{}); !errors.Is(err, ErrNoAddress) {
		t.Fatal(err)
	}
	if n := len(NodeConns(plain, b.PeerID)); n != 0 {
		t.Fatal("connections:", n)
	}
	if v, err := NodeCall(ctx, a, b.PeerID, "echo", []any{"via lookup"}, ConnectOptions{}); err != nil || v != "via lookup" {
		t.Fatal(v, err)
	}
}

func TestConnectOffOnlyHints(t *testing.T) {
	// with "connect": false the manager searches nothing, only the application's hints (VM19)
	ctx := context.Background()
	b := announcedNode(t, 2, nil, `right("echo");`, RunOptions{})
	c := findNode(t, 4, nil, `right("echo");`, RunOptions{})
	off := findNode(t, 6, map[string]any{"connect": false}, `right("echo"); right("$lookup");`, RunOptions{DialLoopback: true})
	for _, x := range []struct{ from, to *RunningNode }{{c, b}, {off, c}} { // C knows B
		if _, err := NodeDial(ctx, x.from, x.to.PeerID, [][]byte{addrOfNode(t, x.to)}); err != nil {
			t.Fatal(err)
		}
	}
	if _, err := NodeConnect(ctx, off, b.PeerID, ConnectOptions{}); !errors.Is(err, ErrNoAddress) {
		t.Fatal(err)
	}
	if v, err := NodeCall(ctx, off, b.PeerID, "echo", []any{"hint"}, ConnectOptions{Addrs: [][]byte{addrOfNode(t, b)}}); err != nil || v != "hint" {
		t.Fatal(v, err)
	}
}

func TestPeerFoundOnlyViaPkarr(t *testing.T) {
	ctx := context.Background()
	relay := testPkarrRelay()
	t.Cleanup(relay.Close)
	b := announcedNode(t, 2, map[string]any{"pkarr": []string{relay.URL}}, `right("echo");`, RunOptions{})
	a := findNode(t, 3, map[string]any{"pkarr": []string{relay.URL}}, `right("echo");`, RunOptions{DialLoopback: true})
	if v, err := NodeCall(ctx, a, b.PeerID, "echo", []any{"pkarr"}, ConnectOptions{}); err != nil || v != "pkarr" {
		t.Fatal(v, err)
	}
	// with connect.pkarr false it is not asked
	off := findNode(t, 5, map[string]any{"pkarr": []string{relay.URL}, "connect": map[string]any{"pkarr": false}}, `right("echo");`, RunOptions{DialLoopback: true})
	if _, err := NodeConnect(ctx, off, b.PeerID, ConnectOptions{}); !errors.Is(err, ErrNoAddress) {
		t.Fatal(err)
	}
	// a relay behind the proxy of the node (3.1): the entry goes there and comes from there
	far := map[string]any{"pkarr": []string{"http://pkarr.example"}, "proxy": relay.URL}
	c := announcedNode(t, 7, far, `right("echo");`, RunOptions{})
	d := findNode(t, 8, far, `right("echo");`, RunOptions{DialLoopback: true})
	if v, err := NodeCall(ctx, d, c.PeerID, "echo", []any{"proxy"}, ConnectOptions{}); err != nil || v != "proxy" {
		t.Fatal(v, err)
	}
}

// slowProxy is a TCP proxy in front of n that connects only after delay.
func slowProxy(t *testing.T, n *RunningNode, delay time.Duration) []byte {
	ln, err := net.Listen("tcp4", "127.0.0.1:0")
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { ln.Close() })
	go func() {
		for {
			c, err := ln.Accept()
			if err != nil {
				return
			}
			go func() {
				time.Sleep(delay)
				up, err := net.Dial("tcp4", n.Addresses[0])
				if err != nil {
					c.Close()
					return
				}
				go func() { io.Copy(up, c); up.Close() }()
				io.Copy(c, up)
				c.Close()
			}()
		}
	}()
	return mustMA(t, "/ip4/127.0.0.1/tcp/"+strconv.Itoa(ln.Addr().(*net.TCPAddr).Port))
}

func TestRelayPathLosesAgainstSlowDirect(t *testing.T) {
	ctx := context.Background()
	r := findNode(t, 20, map[string]any{"relay": map[string]any{"serve": true}}, "", RunOptions{})
	relayAddr := "/ip4/127.0.0.1/tcp/" + r.Addresses[0][strings.LastIndex(r.Addresses[0], ":")+1:] + "/alg-relay/" + r.Peer
	b := findNode(t, 0x31, map[string]any{"relay": map[string]any{"use": []string{relayAddr}}}, `right("node.relay.reserve"); right("node.relay.accept"); right("echo");`, RunOptions{})
	a := findNode(t, 0x32, nil, `right("node.relay.connect"); right("echo");`, RunOptions{})
	// the reservation holds once B is reachable over the relay
	probe := findNode(t, 0x33, nil, `right("node.relay.connect");`, RunOptions{})
	ra := mustMA(t, relayAddr)
	for i := 0; ; i++ {
		c, err := NodeDial(ctx, probe, b.PeerID, [][]byte{ra})
		if err == nil {
			CloseRPC(c)
			break
		}
		if i > 100 {
			t.Fatal(err)
		}
		time.Sleep(50 * time.Millisecond)
	}
	slow := slowProxy(t, b, 300*time.Millisecond)
	c, err := NodeConnect(ctx, a, b.PeerID, ConnectOptions{Addrs: [][]byte{ra, slow}})
	if err != nil {
		t.Fatal(err)
	}
	if RelayedConn(c) {
		t.Fatal("the direct one should win")
	}
	time.Sleep(300 * time.Millisecond)
	for _, x := range NodeConns(b, a.PeerID) {
		if RelayedConn(x) {
			t.Fatal("an attempt over the relay reached B")
		}
	}
	// a node that asks by mDNS waits a little for the answer before it takes the relay
	to, _ := quietMDNS(t)
	d := findNode(t, 0x34, map[string]any{"mdns": map[string]any{"ask": true}}, `right("node.relay.connect"); right("echo");`, RunOptions{MDNSTest: &MDNSTest{To: to}})
	t0 := time.Now()
	c, err = NodeConnect(ctx, d, b.PeerID, ConnectOptions{Addrs: [][]byte{ra}})
	if err != nil || !RelayedConn(c) || time.Since(t0) < RelayAfterMDNS {
		t.Fatal("waited for mDNS:", err, time.Since(t0))
	}
}

func TestLocalConnStaysNextToNetworkOne(t *testing.T) {
	ctx, cancel := context.WithTimeout(context.Background(), 30*time.Second)
	defer cancel()
	path := shortLocalPath(t)
	n := findNode(t, 2, map[string]any{"local": path, "mode": "open"}, "", RunOptions{})
	hs := HandshakeConfig{Profile: ProfileClassic, AppKey: "test", Seed: seedOf(3), Remote: n.PeerID}
	// over the local transport every call is allowed (11.1); over the network the own record
	lc, err := DialHelloLocal(ctx, path, hs, Hello{})
	if err != nil {
		t.Fatal(err)
	}
	local := ServeRPC(lc, nil, RPCConfig{})
	defer CloseRPC(local)
	if v, err := InvokeName(ctx, local, "echo", []any{"local"}); err != nil || v != "local" {
		t.Fatal(v, err)
	}
	sc, err := DialHello(ctx, "tcp", n.Addresses[0], hs, Hello{})
	if err != nil {
		t.Fatal(err)
	}
	remote := ServeRPC(sc, nil, RPCConfig{})
	defer CloseRPC(remote)
	if recs, err := LookupPeer(ctx, remote, n.PeerID); err != nil || len(recs) != 1 {
		t.Fatal(recs, err)
	}
	time.Sleep(300 * time.Millisecond)
	if v, err := InvokeName(ctx, local, "echo", []any{"local again"}); err != nil || v != "local again" {
		t.Fatal("the local one is not drained:", v, err)
	}
	if recs, err := LookupPeer(ctx, remote, n.PeerID); err != nil || len(recs) != 1 {
		t.Fatal(recs, err)
	}
	conns := NodeConns(n, PeerID(peerOf(3)))
	locals := 0
	for _, c := range conns {
		if LocalConn(c) {
			locals++
		}
	}
	if len(conns) != 2 || locals != 1 {
		t.Fatal(len(conns), locals)
	}
}
