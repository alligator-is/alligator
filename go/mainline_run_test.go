package alligator

// The Mainline DHT as client, in a small network on 127.0.0.1 (SPEC 2.5, PLANUNG DH21–DH24).
// No test may reach the real network: every client here has its own bootstrap.

import (
	"bytes"
	"context"
	"crypto/rand"
	"crypto/sha1"
	"encoding/binary"
	"encoding/hex"
	"encoding/json"
	"fmt"
	"net"
	"net/netip"
	"os"
	"path/filepath"
	"slices"
	"strings"
	"sync"
	"sync/atomic"
	"testing"
	"time"
)

const mainlineTestAt = "/ip4/203.0.113.7/tcp/4100"

type mainlineAsked struct {
	q, id string
	ro    any
}

// mainlineFake is a node of the public network, as far as a client sees one; answer lets it lie or
// be silent (nil).
type mainlineFake struct {
	id     []byte
	port   int
	items  map[string]map[string]any
	asked  []mainlineAsked
	answer func(q string, r map[string]any) any
}

type mainlineNet struct {
	mu        sync.Mutex
	nodes     []*mainlineFake
	bootstrap []string
}

func mainlineUDP(t *testing.T) *net.UDPConn {
	t.Helper()
	c, err := net.ListenUDP("udp4", &net.UDPAddr{IP: dhtLoopback})
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { c.Close() })
	return c
}

func mainlineNetwork(t *testing.T, n int) *mainlineNet {
	t.Helper()
	w := &mainlineNet{}
	var conns []*net.UDPConn
	for range n {
		c := mainlineUDP(t)
		id := make([]byte, 20)
		rand.Read(id)
		w.nodes = append(w.nodes, &mainlineFake{id: id, port: int(dhtPortOf(c)), items: map[string]map[string]any{}})
		conns = append(conns, c)
	}
	w.bootstrap = []string{fmt.Sprintf("127.0.0.1:%d", w.nodes[0].port)}
	for i, c := range conns {
		go func() {
			b := make([]byte, 2000)
			for {
				n, from, err := c.ReadFromUDPAddrPort(b)
				if err != nil {
					if t.Context().Err() != nil || strings.Contains(err.Error(), "closed") {
						return
					}
					continue
				}
				if out := w.reply(w.nodes[i], b[:n]); out != nil {
					c.WriteToUDPAddrPort(out, from)
				}
			}
		}()
	}
	return w
}

func (w *mainlineNet) reply(f *mainlineFake, packet []byte) []byte {
	v, err := DecodeBencode(packet)
	if err != nil {
		return nil
	}
	m := v.(map[string]any)
	a, q := m["a"].(map[string]any), string(m["q"].([]byte))
	w.mu.Lock()
	defer w.mu.Unlock()
	f.asked = append(f.asked, mainlineAsked{q, hex.EncodeToString(a["id"].([]byte)), m["ro"]})
	r := map[string]any{"id": f.id}
	if target, ok := a["target"].([]byte); ok {
		near := slices.Clone(w.nodes)
		slices.SortFunc(near, func(x, y *mainlineFake) int { return DHTCompareDistance(target, x.id, y.id) })
		var list []byte
		for _, x := range near[:min(8, len(near))] {
			list = binary.BigEndian.AppendUint16(append(append(list, x.id...), 127, 0, 0, 1), uint16(x.port))
		}
		r["nodes"] = list
		if q == "get" {
			r["token"] = []byte("token")
			for k, x := range f.items[string(target)] {
				r[k] = x
			}
		}
	}
	if q == "put" {
		key := string(MainlineTarget(a["k"].([]byte)))
		if sum := sha1.Sum(a["k"].([]byte)); string(sum[:]) != key || string(a["token"].([]byte)) != "token" {
			return nil
		}
		if old, ok := f.items[key]; ok && old["seq"].(int64) >= a["seq"].(int64) {
			return EncodeBencode(map[string]any{"e": []any{int64(302), []byte("old")}, "t": m["t"], "y": []byte("e")})
		}
		f.items[key] = map[string]any{"k": a["k"], "seq": a["seq"], "sig": a["sig"], "v": a["v"]}
	}
	var out any = r
	if f.answer != nil {
		out = f.answer(q, r)
	}
	switch out := out.(type) {
	case []byte:
		return out
	case map[string]any:
		return EncodeBencode(map[string]any{"r": out, "t": m["t"], "y": []byte("r")})
	}
	return nil
}

// with runs f while no node answers.
func (w *mainlineNet) with(f func()) {
	w.mu.Lock()
	defer w.mu.Unlock()
	f()
}

func (w *mainlineNet) seqs(target []byte) (out []int64) {
	w.with(func() {
		for _, n := range w.nodes {
			if x, ok := n.items[string(target)]; ok {
				out = append(out, x["seq"].(int64))
			}
		}
	})
	return out
}

func (w *mainlineNet) count(q string) (n int) {
	w.with(func() {
		for _, x := range w.nodes {
			for _, a := range x.asked {
				if q == "" || a.q == q {
					n++
				}
			}
		}
	})
	return n
}

type mainlineClientOptions struct {
	addrs func() []string
	now   func() time.Time
	clock func() int64
	cache string
}

// mainlineNoon: in the first hour of a day each search asks for yesterday too, in the last one the
// entry of tomorrow goes out.
func mainlineNoon() (uint64, func() time.Time) {
	noon := uint64(DHTDay(nowMs()))*86_400_000 + 43_200_000
	return noon, func() time.Time { return time.UnixMilli(int64(noon)) }
}

func mainlineAt(addrs ...string) func() []string { return func() []string { return addrs } }

// mainlineClient runs a client with its loop. A set clock must go on, or the requests per second
// never end.
func mainlineClient(t *testing.T, n byte, bootstrap []string, o mainlineClientOptions) *MainlineRun {
	t.Helper()
	s, err := StartMainline(MainlineServiceOptions{IPs: []string{"127.0.0.1"}, Timeout: 300 * time.Millisecond, Now: o.now, Clock: o.clock})
	if err != nil {
		t.Fatal(err)
	}
	r := StartMainlineRun(s, MainlineRunOptions{Identity: dhtTestID(t, n), KNets: func() [][]byte { return [][]byte{dhtTestNet} }, Bootstrap: bootstrap, Cache: o.cache, Tick: 50 * time.Millisecond, Random: func() float64 { return 0.5 },
		Addrs: func() [][]byte {
			var out [][]byte
			if o.addrs != nil {
				for _, a := range o.addrs() {
					b, _ := ParseMultiaddr(a)
					out = append(out, b)
				}
			}
			return out
		}})
	t.Cleanup(func() { CloseMainlineRun(r) })
	return r
}

func mainlineFindTexts(t *testing.T, r *MainlineRun, kNet []byte, n byte, found func([]string)) []string {
	t.Helper()
	addrs, _ := MainlineLookup(context.Background(), r.Service, kNet, dhtTestID(t, n).PeerID, func(a [][]byte) {
		if found != nil {
			found(mainlineTexts(t, a))
		}
	})
	return mainlineTexts(t, addrs)
}

func mainlineTargetOf(t *testing.T, n byte, day uint32) []byte {
	t.Helper()
	k, err := MainlineKey(dhtTestNet, dhtTestID(t, n).PeerID, day)
	if err != nil {
		t.Fatal(err)
	}
	return MainlineTarget(k)
}

func mainlineReady(t *testing.T, r *MainlineRun) {
	t.Helper()
	dhtUntil(t, "ready", func() bool { return MainlineRunStatusOf(r).State == DHTReady })
}

func mainlinePublished(t *testing.T, r *MainlineRun) {
	t.Helper()
	dhtUntil(t, "published", func() bool { return MainlineRunStatusOf(r).Published == 8 })
}

func TestMainlineFindEachOther(t *testing.T) {
	t.Parallel()
	w := mainlineNetwork(t, 12)
	_, now := mainlineNoon()
	a := mainlineClient(t, 1, w.bootstrap, mainlineClientOptions{addrs: mainlineAt(mainlineTestAt), now: now})
	mainlinePublished(t, a)
	b := mainlineClient(t, 2, w.bootstrap, mainlineClientOptions{now: now})
	mainlineReady(t, b)
	wantEqual(t, "found", mainlineFindTexts(t, b, dhtTestNet, 1, nil), []string{mainlineTestAt})
	wantEqual(t, "unknown peer", mainlineFindTexts(t, b, dhtTestNet, 3, nil), []string(nil))
	wantEqual(t, "another app", mainlineFindTexts(t, b, NetKey("another"), 1, nil), []string(nil))
	wantEqual(t, "without an address nothing goes out", MainlineRunStatusOf(b).Published, 0)
	w.with(func() {
		ids := map[string]bool{}
		inside := []string{hex.EncodeToString(a.Service.table.Self), hex.EncodeToString(b.Service.table.Self)}
		for _, n := range w.nodes {
			for _, x := range n.asked {
				if x.ro != int64(1) {
					t.Errorf("%s without ro", x.q)
				}
				if slices.Contains(inside, x.id) {
					t.Error("the ID of the table goes out")
				}
				if x.q == "get" {
					ids[x.id] = true
				}
			}
		}
		wantEqual(t, "another ID for every search", len(ids), 4)
	})
}

func TestMainlineLies(t *testing.T) {
	t.Parallel()
	w := mainlineNetwork(t, 12)
	now, clock := mainlineNoon()
	a := mainlineClient(t, 1, w.bootstrap, mainlineClientOptions{addrs: mainlineAt(mainlineTestAt), now: clock})
	mainlinePublished(t, a)
	other, err := CreateMainlineEntry(dhtTestID(t, 9), dhtTestNet, [][]byte{mustMA(t, "/ip4/198.51.100.1/tcp/1")}, now*1000+1, DHTDay(now), make([]byte, 12))
	if err != nil {
		t.Fatal(err)
	}
	set := func(k string, v any) func(map[string]any) any {
		return func(r map[string]any) any { r[k] = v; return r }
	}
	lies := []func(map[string]any) any{
		set("sig", make([]byte, 64)),
		func(r map[string]any) any { r["seq"] = r["seq"].(int64) + 5; return r }, // later than signed
		func(r map[string]any) any {
			r["k"], r["seq"], r["sig"], r["v"] = other.K, int64(other.Seq), other.Sig, other.V
			return r
		},
		set("id", make([]byte, 20)),
		set("nodes", make([]byte, 27)),
		func(map[string]any) any { return bytes.Repeat([]byte("l"), 20_000) },
		func(map[string]any) any { return nil },
	}
	b := mainlineClient(t, 2, w.bootstrap, mainlineClientOptions{now: clock})
	mainlineReady(t, b)
	w.with(func() {
		i := 0
		for _, n := range w.nodes {
			if len(n.items) == 0 {
				continue
			}
			if i < len(lies) {
				lie := lies[i]
				n.answer = func(q string, r map[string]any) any {
					if q == "get" {
						return lie(r)
					}
					return r
				}
			}
			i++
		}
		wantEqual(t, "holders", i, 8)
	})
	var found [][]string
	got := mainlineFindTexts(t, b, dhtTestNet, 1, func(x []string) { found = append(found, x) })
	wantEqual(t, "one honest one of eight is enough", got, []string{mainlineTestAt})
	wantEqual(t, "passed on", found, [][]string{{mainlineTestAt}})
}

func TestMainlineLaterEntryWins(t *testing.T) {
	t.Parallel()
	w := mainlineNetwork(t, 8)
	now, clock := mainlineNoon()
	day := DHTDay(now)
	for i, n := range w.nodes {
		more := 0
		if i == 5 {
			more = 1
		}
		e, err := CreateMainlineEntry(dhtTestID(t, 1), dhtTestNet, [][]byte{mustMA(t, fmt.Sprintf("/ip4/203.0.113.7/tcp/%d", 4100+more))}, now*1000+uint64(more), day, make([]byte, 12))
		if err != nil {
			t.Fatal(err)
		}
		w.with(func() {
			n.items[string(MainlineTarget(e.K))] = map[string]any{"k": e.K, "seq": int64(e.Seq), "sig": e.Sig, "v": e.V}
		})
	}
	b := mainlineClient(t, 2, w.bootstrap, mainlineClientOptions{now: clock})
	mainlineReady(t, b)
	var found []string
	wantEqual(t, "found", mainlineFindTexts(t, b, dhtTestNet, 1, func(x []string) { found = append(found, x...) }), []string{"/ip4/203.0.113.7/tcp/4101"})
	if len(found) == 0 || len(found) > 2 || found[len(found)-1] != "/ip4/203.0.113.7/tcp/4101" {
		t.Error(found)
	}
}

func TestMainlinePublishAgain(t *testing.T) {
	t.Parallel()
	w := mainlineNetwork(t, 8)
	today := DHTDay(nowMs())
	midnight := (int64(today) + 1) * 86_400_000
	start := midnight - 3*3_600_000
	real := time.Now()
	var ahead atomic.Int64
	passed := func() int64 { return time.Since(real).Milliseconds() + ahead.Load() }
	var addrs atomic.Pointer[[]string]
	addrs.Store(&[]string{mainlineTestAt})
	a := mainlineClient(t, 1, w.bootstrap, mainlineClientOptions{addrs: func() []string { return *addrs.Load() }, now: func() time.Time { return time.UnixMilli(start + passed()) }, clock: passed})
	target, tomorrow := mainlineTargetOf(t, 1, today), mainlineTargetOf(t, 1, today+1)
	newer := func(than int64) func() bool {
		return func() bool {
			s := w.seqs(target)
			return len(s) == 8 && !slices.ContainsFunc(s, func(x int64) bool { return x <= than })
		}
	}
	dhtUntil(t, "published", newer(0))
	first := slices.Max(w.seqs(target))
	time.Sleep(200 * time.Millisecond)
	wantEqual(t, "nothing before it is due", slices.Max(w.seqs(target)), first)
	both := []string{mainlineTestAt, "/ip4/203.0.113.7/tcp/4101"}
	addrs.Store(&both)
	dhtUntil(t, "new addresses", newer(first))
	// The next time is set only after the last answer; a clock moved before that would put it off by an hour.
	dhtUntil(t, "the next time set", func() bool {
		a.mu.Lock()
		defer a.mu.Unlock()
		return a.names[0].schedule[today].Due > uint64(start+passed())
	})
	second := slices.Max(w.seqs(target))
	ahead.Store(3_600_000)
	dhtUntil(t, "an hour later", newer(second))
	wantEqual(t, "tomorrow not yet", len(w.seqs(tomorrow)), 0)
	ahead.Store(midnight - start - 600_000)
	dhtUntil(t, "the time for tomorrow drawn", func() bool {
		a.mu.Lock()
		defer a.mu.Unlock()
		_, ok := a.names[0].schedule[today+1]
		return ok
	})
	wantEqual(t, "tomorrow drawn only", len(w.seqs(tomorrow)), 0)
	ahead.Store(midnight - start - 200_000)
	dhtUntil(t, "tomorrow", func() bool { return len(w.seqs(tomorrow)) == 8 })
	b := mainlineClient(t, 2, w.bootstrap, mainlineClientOptions{now: func() time.Time { return time.UnixMilli(midnight + 1000) }})
	mainlineReady(t, b)
	wantEqual(t, "after midnight", mainlineFindTexts(t, b, dhtTestNet, 1, nil), both)
}

// Before a switch of the network key the entry goes out under both, after it only under the new one
// (2.6).
func TestMainlineSwitchOfTheKey(t *testing.T) {
	t.Parallel()
	w := mainlineNetwork(t, 8)
	next := NetKey("two")
	noon, clock := mainlineNoon()
	real := time.Now()
	// the clock of the services goes on, or the requests per second never end
	var ahead atomic.Int64
	passed := func() int64 { return time.Since(real).Milliseconds() + ahead.Load() }
	var kNets atomic.Pointer[[][]byte]
	kNets.Store(&[][]byte{dhtTestNet})
	s, err := StartMainline(MainlineServiceOptions{IPs: []string{"127.0.0.1"}, Timeout: 300 * time.Millisecond,
		Now: func() time.Time { return time.UnixMilli(int64(noon) + ahead.Load()) }, Clock: passed})
	if err != nil {
		t.Fatal(err)
	}
	a := StartMainlineRun(s, MainlineRunOptions{Identity: dhtTestID(t, 1), KNets: func() [][]byte { return *kNets.Load() }, Bootstrap: w.bootstrap,
		Addrs: func() [][]byte { return [][]byte{mustMA(t, mainlineTestAt)} }, Tick: 50 * time.Millisecond, Random: func() float64 { return 0.5 }})
	t.Cleanup(func() { CloseMainlineRun(a) })
	// under holds which keys the loop has and how many nodes took the entry of each
	under := func() string {
		a.mu.Lock()
		defer a.mu.Unlock()
		out := []string{}
		for _, n := range a.names {
			out = append(out, fmt.Sprintf("%v %d", bytes.Equal(n.kNet, next), n.published))
		}
		return strings.Join(out, ", ")
	}
	b := mainlineClient(t, 2, w.bootstrap, mainlineClientOptions{now: clock})
	mainlineReady(t, b)
	dhtUntil(t, "published", func() bool { return under() == "false 8" })
	wantEqual(t, "not yet under the next one", mainlineFindTexts(t, b, next, 1, nil), []string(nil))
	kNets.Store(&[][]byte{dhtTestNet, next})
	dhtUntil(t, "under both", func() bool { return under() == "false 8, true 8" })
	wantEqual(t, "under the old one", mainlineFindTexts(t, b, dhtTestNet, 1, nil), []string{mainlineTestAt})
	wantEqual(t, "under the next one", mainlineFindTexts(t, b, next, 1, nil), []string{mainlineTestAt})
	wantEqual(t, "the status is that of the first", MainlineRunStatusOf(a).Published, 8)
	kNets.Store(&[][]byte{next})
	dhtUntil(t, "only the new one", func() bool { return under() == "true 8" })
	before := w.count("put")
	ahead.Store(3_700_000)
	dhtUntil(t, "an hour later", func() bool { return w.count("put") == before+8 })
	wantEqual(t, "still only the new one", under(), "true 8")
}

func TestMainlineSeqGrows(t *testing.T) {
	t.Parallel()
	w := mainlineNetwork(t, 8)
	day := DHTDay(nowMs())
	now := int64(day)*86_400_000 + 43_200_000
	at := func(ms int64) func() time.Time { return func() time.Time { return time.UnixMilli(ms) } }
	a := mainlineClient(t, 1, w.bootstrap, mainlineClientOptions{addrs: mainlineAt(mainlineTestAt), now: at(now)})
	mainlinePublished(t, a)
	CloseMainlineRun(a)
	b := mainlineClient(t, 1, w.bootstrap, mainlineClientOptions{addrs: mainlineAt("/ip4/203.0.113.8/tcp/1"), now: at(now - 60_000)})
	mainlinePublished(t, b)
	b.mu.Lock()
	defer b.mu.Unlock()
	wantEqual(t, "seq after a restart with a clock that is behind", b.names[0].seqs, map[uint32]uint64{day: uint64(now)*1000 + 1})
}

func TestMainlineAloneAndCache(t *testing.T) {
	t.Parallel()
	cache := filepath.Join(t.TempDir(), MainlineCacheFile)
	w := mainlineNetwork(t, 8)
	real := time.Now()
	var ahead atomic.Int64
	a := mainlineClient(t, 1, w.bootstrap, mainlineClientOptions{addrs: mainlineAt(mainlineTestAt), cache: cache, clock: func() int64 { return time.Since(real).Milliseconds() + ahead.Load() }})
	mainlinePublished(t, a)
	silent := func(on bool) {
		w.with(func() {
			for _, n := range w.nodes {
				n.answer = nil
				if on {
					n.answer = func(string, map[string]any) any { return nil }
				}
			}
		})
	}
	silent(true)
	wantEqual(t, "nobody answers", mainlineFindTexts(t, a, dhtTestNet, 3, nil), []string(nil))
	dhtUntil(t, "alone", func() bool {
		a.mu.Lock()
		defer a.mu.Unlock()
		return a.state == DHTAlone && a.fails == 1
	})
	wantEqual(t, "contacts", MainlineRunStatusOf(a).Contacts, 0)
	before := w.count("")
	time.Sleep(300 * time.Millisecond)
	wantEqual(t, "it waits", w.count(""), before)
	silent(false)
	ahead.Store(5000)
	mainlineReady(t, a)
	CloseMainlineRun(a)
	wantEqual(t, "in the cache", len(LoadMainlineCache(cache, nowMs())), 8)
	b := mainlineClient(t, 2, nil, mainlineClientOptions{cache: cache})
	mainlineReady(t, b)
	CloseMainlineRun(b)
	if err := os.WriteFile(cache, []byte("broken"), 0o600); err != nil {
		t.Fatal(err)
	}
	// a name is not looked up while the socket is on loopback
	c := mainlineClient(t, 2, []string{"does-not-exist.example.org:1"}, mainlineClientOptions{cache: cache})
	dhtUntil(t, "alone", func() bool { return MainlineRunStatusOf(c).State == DHTAlone })
}

func TestMainlineAnswerOnlyFromTheAsked(t *testing.T) {
	t.Parallel()
	s, err := StartMainline(MainlineServiceOptions{IPs: []string{"127.0.0.1"}, Timeout: 300 * time.Millisecond})
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { CloseMainline(s) })
	node, stranger := mainlineUDP(t), mainlineUDP(t)
	id := bytes.Repeat([]byte{7}, 20)
	to := netip.AddrPortFrom(netip.MustParseAddr("127.0.0.1"), s.Port)
	ask := func(what string, from *net.UDPConn, change byte, want []byte, ok bool) {
		t.Helper()
		go func() {
			b := make([]byte, 2000)
			n, _, err := node.ReadFromUDPAddrPort(b)
			if err != nil {
				return
			}
			v, _ := DecodeBencode(b[:n])
			txid := v.(map[string]any)["t"].([]byte)
			txid[0] ^= change
			from.WriteToUDPAddrPort(EncodeBencode(map[string]any{"r": map[string]any{"id": id}, "t": txid, "y": []byte("r")}), to)
		}()
		if a, got := MainlineAsk(context.Background(), s, MainlineAddress{IP: dhtLoopback, Port: dhtPortOf(node), ID: want}, MainlineRandomID(), MainlineQuery{Kind: MainlinePing}); got != ok || (ok && !bytes.Equal(a.ID, id)) {
			t.Errorf("%s: %v", what, got)
		}
	}
	ask("from another port", stranger, 0, nil, false)
	ask("another transaction ID", node, 1, nil, false)
	ask("another node than meant", node, 0, bytes.Repeat([]byte{8}, 20), false)
	ask("the right one", node, 0, id, true)
	s.mu.Lock()
	defer s.mu.Unlock()
	wantEqual(t, "open requests", len(s.open), 0)
}

func TestMainlineRate(t *testing.T) {
	var sent, at []int64
	for now := int64(0); len(at) < 65; {
		w := mainlineWait(&sent, now)
		if w < 0 || w > 1000 {
			t.Fatal(w)
		}
		if w == 0 {
			at = append(at, now)
			w = int64(len(at)%3) * 7
		}
		now += w
	}
	for i := MainlineRate; i < len(at); i++ {
		if at[i]-at[i-MainlineRate] < 1000 {
			t.Errorf("request %d after %d ms", i, at[i]-at[i-MainlineRate])
		}
	}
}

func TestMainlineIP(t *testing.T) {
	for in, want := range map[string]string{
		"": "0.0.0.0", "0.0.0.0 ::": "0.0.0.0", "::": "0.0.0.0", "127.0.0.1 192.0.2.7": "192.0.2.7", "::1 127.0.0.2": "127.0.0.2", "::1": "127.0.0.1",
	} {
		wantEqual(t, in, MainlineIP(strings.Fields(in)), want)
	}
}

// mainlineNodeRun runs a node on 127.0.0.1 that publishes its address; everybody has the right for
// "echo".
func mainlineNodeRun(t *testing.T, n byte, extra map[string]any) (*RunningNode, string, string, error) {
	t.Helper()
	dir := t.TempDir()
	at := fmt.Sprintf("/ip4/127.0.0.1/tcp/%d", dhtFreePort(t))
	cfg := map[string]any{"v": 1, "seed": "node.seed", "appKey": "dht-test", "profile": "classic", "listen": []string{at}, "announce": []string{at}, "mdns": false, "local": false,
		"roots": []string{RootIDText(storesRoot(7))}, "connect": map[string]any{"lookup": false}, "limits": map[string]any{"datalogTimeMs": 1000}, "adminRemote": true}
	for k, v := range extra {
		cfg[k] = v
	}
	b, err := json.Marshal(cfg)
	if err != nil {
		t.Fatal(err)
	}
	path := filepath.Join(dir, "node.json")
	for file, data := range map[string][]byte{path: b, filepath.Join(dir, "node.seed"): []byte(strings.Repeat(fmt.Sprintf("%02x", n), 32) + "\n")} {
		if err := os.WriteFile(file, data, 0o600); err != nil {
			t.Fatal(err)
		}
	}
	if err := saveHeld(HeldDir(path), nodeToken(t, seedOf(7), peerOf(n), `right("echo"); right_prefix("admin.");`)); err != nil {
		t.Fatal(err)
	}
	r, err := RunNode(path, RunOptions{
		Methods:      []ServiceMethod{{Name: "echo", ID: 8, Handler: func(_ context.Context, c Request) (any, error) { return c.Args[0], nil }}},
		DialLoopback: true, MainlineTest: MainlineTest{Tick: 50 * time.Millisecond, Timeout: 300 * time.Millisecond}})
	if err == nil {
		t.Cleanup(func() { CloseNode(r) })
	}
	return r, at, dir, err
}

func mainlineNodeOK(t *testing.T, n byte, extra map[string]any) (*RunningNode, string, string) {
	t.Helper()
	r, at, dir, err := mainlineNodeRun(t, n, extra)
	if err != nil {
		t.Fatal(err)
	}
	return r, at, dir
}

func mainlineNodeState(n *RunningNode, state string) func() bool {
	return func() bool { s, _ := NodeMainlineStatus(n); return s.State == state }
}

func TestMainlineNodes(t *testing.T) {
	t.Parallel()
	ctx := context.Background()
	w := mainlineNetwork(t, 10)
	mainline := map[string]any{"bootstrap": w.bootstrap}
	a, at, dirA := mainlineNodeOK(t, 1, map[string]any{"mainline": mainline})
	b, _, _ := mainlineNodeOK(t, 2, map[string]any{"mainline": mainline, "announce": []string{}})
	dhtUntil(t, "A is published", func() bool { s, _ := NodeMainlineStatus(a); return s.Published == 8 })
	dhtUntil(t, "B is ready", mainlineNodeState(b, DHTReady))
	addrs, err := NodeMainlineLookup(ctx, b, a.PeerID)
	if err != nil {
		t.Fatal(err)
	}
	wantEqual(t, "found", mainlineTexts(t, addrs), []string{at})
	call := func(m string, args ...any) any {
		t.Helper()
		v, err := NodeCall(ctx, b, a.PeerID, m, args, ConnectOptions{})
		if err != nil {
			t.Fatal(m, err)
		}
		return v
	}
	wantEqual(t, "a connection only with the peer ID", call("echo", "hello"), any("hello"))
	status := strMap(strMap(call("admin.status"))["mainline"])
	delete(status, "contacts")
	wantEqual(t, "admin.status", status, map[string]any{"state": "ready", "published": uint64(8), "weak-key": true, "too-large": false})
	wantEqual(t, "admin.config.get", strMap(strMap(call("admin.config.get"))["mainline"]), map[string]any{"on": true, "bootstrap": []any{w.bootstrap[0]}, "port": nil})

	off, _, dirOff := mainlineNodeOK(t, 3, nil)
	if _, on := NodeMainlineStatus(off); on || off.mainline != nil || slices.Contains(off.Discovery, "mainline") || !slices.Contains(a.Discovery, "mainline") {
		t.Error("off means off", off.Discovery, a.Discovery)
	}
	if _, err := NodeMainlineLookup(ctx, off, a.PeerID); err == nil {
		t.Error("a search with mainline off")
	}
	quiet, _, _ := mainlineNodeOK(t, 4, map[string]any{"mainline": mainline, "announce": []string{}, "connect": map[string]any{"lookup": false, "pkarr": false}})
	dhtUntil(t, "ready", mainlineNodeState(quiet, DHTReady))
	before := w.count("get")
	for what, n := range map[string]*RunningNode{"off": off, "connect.pkarr counts for Mainline too": quiet} {
		if _, err := NodeConnect(ctx, n, a.PeerID, ConnectOptions{}); err == nil {
			t.Error("connected:", what)
		}
	}
	wantEqual(t, "no search", w.count("get"), before)
	CloseNode(off)
	CloseNode(a)
	for dir, want := range map[string]bool{dirA: true, dirOff: false} {
		if _, err := os.Stat(filepath.Join(dir, MainlineCacheFile)); (err == nil) != want {
			t.Errorf("mainline.cache: %v, want %v", err, want)
		}
	}
}

// A node that listens only with WebSocket on loopback stays there: it asks these start contacts and
// publishes a private address only if it knows that it is on loopback.
func TestMainlineOnlyWebSocket(t *testing.T) {
	t.Parallel()
	w := mainlineNetwork(t, 10)
	a, _, _ := mainlineNodeOK(t, 1, map[string]any{"mainline": map[string]any{"bootstrap": w.bootstrap}, "listen": []string{"/ip4/127.0.0.1/tcp/0/ws"}})
	dhtUntil(t, "published", func() bool { s, _ := NodeMainlineStatus(a); return s.Published == 8 })
}

// On loopback no packet goes to another address, whoever names it: mainline.cache, node.json or an
// answer.
func TestMainlineLoopbackAsksOnlyLoopback(t *testing.T) {
	t.Parallel()
	w := mainlineNetwork(t, 3)
	far := net.IP{203, 0, 113, 9}
	named := append(append(bytes.Repeat([]byte{5}, 20), far...), 26, 225)
	w.with(func() {
		for _, f := range w.nodes {
			f.answer = func(q string, r map[string]any) any {
				if list, ok := r["nodes"].([]byte); ok {
					r["nodes"] = append(slices.Clone(named), list...)
				}
				return r
			}
		}
	})
	cache := filepath.Join(t.TempDir(), MainlineCacheFile)
	if err := SaveDHTCache(cache, []DHTCached{{PeerID: PeerID(bytes.Repeat([]byte{6}, 20)), IP: far, Port: 6881, Seen: uint64(time.Now().UnixMilli())}}); err != nil {
		t.Fatal(err)
	}
	start := time.Now()
	slow := func() int64 { return time.Since(start).Milliseconds() / 10 } // the times of the requests stay for 10 s
	r := mainlineClient(t, 1, append([]string{"203.0.113.9:6881"}, w.bootstrap...), mainlineClientOptions{addrs: mainlineAt(mainlineTestAt), clock: slow, cache: cache})
	dhtUntil(t, "published", func() bool { return MainlineRunStatusOf(r).Published == 3 })
	r.Service.mu.Lock()
	sent := len(r.Service.sent)
	r.Service.mu.Unlock()
	wantEqual(t, "requests", sent, w.count("ping")+w.count("find_node")+w.count("get")+w.count("put"))
}

// Addresses that fit into no entry: no search, the status says why, and others go out again.
func TestMainlineTooLarge(t *testing.T) {
	t.Parallel()
	w := mainlineNetwork(t, 10)
	var large atomic.Bool
	large.Store(true)
	r := mainlineClient(t, 1, w.bootstrap, mainlineClientOptions{addrs: func() []string {
		if large.Load() {
			return mainlineLongAddrs()
		}
		return []string{mainlineTestAt}
	}})
	mainlineReady(t, r)
	time.Sleep(time.Second) // longer than the first waiting time of the schedule in this test
	wantEqual(t, "searches", w.count("get"), 0)
	s := MainlineRunStatusOf(r)
	wantEqual(t, "status", s, MainlineRunStatus{State: DHTReady, Contacts: s.Contacts, TooLarge: true})
	large.Store(false)
	mainlinePublished(t, r)
	wantEqual(t, "too large", MainlineRunStatusOf(r).TooLarge, false)
}

func TestMainlineNobodyThere(t *testing.T) {
	t.Parallel()
	ctx := context.Background()
	silent := dhtPortOf(mainlineUDP(t))
	a, at, _ := mainlineNodeOK(t, 1, map[string]any{"mainline": map[string]any{"bootstrap": []string{fmt.Sprintf("127.0.0.1:%d", silent), "does-not-exist.example.org:1"}}})
	dhtUntil(t, "alone", mainlineNodeState(a, DHTAlone))
	b, _, _ := mainlineNodeOK(t, 2, nil)
	if _, err := NodeConnect(ctx, b, a.PeerID, ConnectOptions{Addrs: [][]byte{mustMA(t, at)}}); err != nil {
		t.Fatal(err)
	}
	if v, err := NodeCall(ctx, b, a.PeerID, "echo", []any{uint64(1)}, ConnectOptions{}); err != nil || v != uint64(1) {
		t.Errorf("the node runs as usual: %v %v", v, err)
	}
	if _, _, _, err := mainlineNodeRun(t, 3, map[string]any{"mainline": map[string]any{"bootstrap": []string{}, "port": silent}}); err == nil || !strings.Contains(err.Error(), ErrMainlinePort.Error()) {
		t.Errorf("a port that is taken: %v", err)
	}
}

func TestMainlineOnlyPublicAddresses(t *testing.T) {
	var all [][]byte
	for _, a := range []string{"/ip4/203.0.113.5/tcp/4100", "/ip4/192.168.1.5/tcp/4100", "/ip6/2001:db8::5/tcp/4100", "/ip4/127.0.0.1/tcp/1"} {
		all = append(all, mustMA(t, a))
	}
	wantEqual(t, "public", mainlineTexts(t, mainlineOwnAddrs(all, false)), []string{"/ip4/203.0.113.5/tcp/4100", "/ip6/2001:db8::5/tcp/4100"})
	wantEqual(t, "on loopback", mainlineOwnAddrs(all, true), all)
}

func TestMainlineTestOnly(t *testing.T) {
	for in, ok := range map[string]bool{
		`true`: false, `{}`: false, `{"port": 1}`: false, `{"bootstrap": ["127.0.0.1:1", "` + MainlineBootstrap[2] + `"]}`: false,
		`false`: true, `{"bootstrap": []}`: true, `{"bootstrap": ["127.0.0.1:1"]}`: true,
	} {
		// without the seed: the node creates it when it starts
		path := filepath.Join(t.TempDir(), "node.json")
		if err := os.WriteFile(path, []byte(`{"v": 1, "seed": "node.seed", "appKey": "test", "mainline": `+in+`}`), 0o600); err != nil {
			t.Fatal(err)
		}
		if err := MainlineTestOnly(path); (err == nil) != ok {
			t.Errorf("%s: %v", in, err)
		}
	}
}
