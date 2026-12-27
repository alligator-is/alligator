package alligator

import (
	"bytes"
	"context"
	"encoding/hex"
	"encoding/json"
	"io"
	"net/http"
	"net/http/httptest"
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

type pkarrVectors struct {
	Z32        []struct{ Hex, Z32 string }   `json:"z32"`
	Z32Invalid []struct{ What, Text string } `json:"z32Invalid"`
	Identity   []struct {
		Seed, Profile, AppKey, Name, Key string
		Day                              uint32
	} `json:"identity"`
	Days []struct {
		NowMs uint64
		Days  []uint32
	} `json:"days"`
	Signable []struct {
		TimestampUs uint64
		Packet, Hex string
	} `json:"signable"`
	Create []struct {
		What, Seed, Profile, AppKey, Nonce, Name, Payload string
		Addrs                                             []string
		TimestampUs                                       uint64
	} `json:"create"`
	Open []struct {
		What, Seed, Profile, AppKey, Payload, Error string
		NowUs                                       uint64
		Day                                         uint32
		Addrs                                       []string
	} `json:"open"`
}

func pkarrIdentity(t *testing.T, seed, profile string) *Identity {
	s, _ := hex.DecodeString(seed)
	p := ProfileClassic
	if profile == "pq" {
		p = ProfilePQ
	}
	id, err := NewIdentity(s, p)
	if err != nil {
		t.Fatal(err)
	}
	return &id
}

func unhexP(t *testing.T, s string) []byte {
	b, err := hex.DecodeString(s)
	if err != nil {
		t.Fatal(err)
	}
	return b
}

func TestPkarrVectors(t *testing.T) {
	raw, err := os.ReadFile("../spec/vectors/pkarr.json")
	if err != nil {
		t.Fatal(err)
	}
	var v pkarrVectors
	if err := json.Unmarshal(raw, &v); err != nil {
		t.Fatal(err)
	}
	for _, c := range v.Z32 {
		if Z32Encode(unhexP(t, c.Hex)) != c.Z32 {
			t.Errorf("z32 %s", c.Hex)
		}
		if b, ok := Z32Decode(c.Z32); !ok || hex.EncodeToString(b) != c.Hex {
			t.Errorf("z32 read %s", c.Z32)
		}
	}
	for _, c := range v.Z32Invalid {
		if _, ok := Z32Decode(c.Text); ok {
			t.Errorf("z32 valid: %s", c.What)
		}
	}
	for _, c := range v.Identity {
		p := pkarrIdentity(t, c.Seed, c.Profile).PeerID
		if name, err := PkarrName(NetKey(c.AppKey), p, c.Day); err != nil || name != c.Name || hex.EncodeToString(PkarrKey(NetKey(c.AppKey), p)) != c.Key {
			t.Errorf("name/key %s %s %s", c.Seed, c.Profile, c.AppKey)
		}
	}
	for _, c := range v.Days {
		wantEqual(t, "days", PkarrDays(c.NowMs), c.Days)
	}
	for _, c := range v.Signable {
		if hex.EncodeToString(PkarrSignable(c.TimestampUs, unhexP(t, c.Packet))) != c.Hex {
			t.Errorf("signable %d", c.TimestampUs)
		}
	}
	for _, c := range v.Create {
		addrs := make([][]byte, len(c.Addrs))
		for i, a := range c.Addrs {
			addrs[i], _ = ParseMultiaddr(a)
		}
		name, p, err := CreatePkarr(pkarrIdentity(t, c.Seed, c.Profile), NetKey(c.AppKey), addrs, c.TimestampUs, unhexP(t, c.Nonce))
		if err != nil || name != c.Name || hex.EncodeToString(p) != c.Payload {
			t.Errorf("create %s: %v", c.What, err)
		}
	}
	for _, c := range v.Open {
		addrs, _, e := OpenPkarr(unhexP(t, c.Payload), pkarrIdentity(t, c.Seed, c.Profile).PeerID, NetKey(c.AppKey), c.NowUs, c.Day)
		if e != c.Error {
			t.Errorf("open %s: %q instead of %q", c.What, e, c.Error)
			continue
		}
		if e == "" {
			got := []string{}
			for _, a := range addrs {
				s, _ := MultiaddrText(a)
				got = append(got, s)
			}
			if !reflect.DeepEqual(got, c.Addrs) {
				t.Errorf("open %s: %v", c.What, got)
			}
		}
	}
}

// Small relay in the test: checks the signature, rejects older ones (like servePkarrRelay in js).
func testPkarrRelay() *httptest.Server {
	var mu sync.Mutex
	store := map[string][]byte{}
	return httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		key := strings.TrimPrefix(r.URL.Path, "/")
		ed, ok := Z32Decode(key)
		if !ok {
			w.WriteHeader(400)
			return
		}
		mu.Lock()
		defer mu.Unlock()
		if r.Method == http.MethodGet {
			if p, ok := store[key]; ok {
				w.Write(p)
			} else {
				w.WriteHeader(404)
			}
			return
		}
		body, _ := io.ReadAll(io.LimitReader(r.Body, 2000))
		ts, _, e := VerifyPkarr(body, ed)
		if e != "" {
			w.WriteHeader(400)
			return
		}
		if old, ok := store[key]; ok {
			oldTs, _, _ := VerifyPkarr(old, ed)
			if oldTs > ts || (oldTs == ts && !bytes.Equal(old, body)) {
				w.WriteHeader(409)
				return
			}
		}
		store[key] = body
		w.WriteHeader(204)
	}))
}

func TestPkarrRelay(t *testing.T) {
	srv := testPkarrRelay()
	defer srv.Close()
	ctx := context.Background()
	id := pkarrIdentity(t, strings.Repeat("02", 32), "classic")
	kNet, other := NetKey("test"), NetKey("other")
	const day = 20_000
	const midnight = uint64(day) * 86_400_000
	type entry struct {
		name    string
		payload []byte
	}
	entryAt := func(ms uint64, addr string) entry {
		t.Helper()
		name, payload, err := CreatePkarr(id, kNet, [][]byte{mustMA(t, addr)}, ms*1000, make([]byte, 12))
		if err != nil {
			t.Fatal(err)
		}
		return entry{name, payload}
	}
	publish := func(name string, payload []byte) error { return PublishPkarr(ctx, srv.URL, name, payload, nil) }
	find := func(ms uint64, keys ...[]byte) string {
		t.Helper()
		addrs, err := FindPkarr(ctx, srv.URL, id.PeerID, keys, ms, nil)
		if err != nil {
			t.Fatal(err)
		}
		var out []string
		for _, a := range addrs {
			s, _ := MultiaddrText(a)
			out = append(out, s)
		}
		return strings.Join(out, " ")
	}
	wantEqual(t, "empty", find(midnight, kNet), "")
	late := entryAt(midnight-60_000, "/ip4/203.0.113.9/tcp/4100")
	for range 2 { // same payload once more: ok
		if err := publish(late.name, late.payload); err != nil {
			t.Fatal(err)
		}
	}
	older := entryAt(midnight-61_000, "/ip4/203.0.113.9/tcp/4100")
	wantEqual(t, "one name per day", older.name, late.name)
	if err := publish(older.name, older.payload); err == nil || !strings.Contains(err.Error(), "409") {
		t.Fatalf("older: %v", err)
	}
	wrong, err := PkarrName(other, id.PeerID, day-1)
	if err != nil {
		t.Fatal(err)
	}
	if err := publish(wrong, late.payload); err == nil || !strings.Contains(err.Error(), "400") {
		t.Fatalf("name of another key: %v", err)
	}
	if got, err := FetchPkarr(ctx, srv.URL, late.name, nil); err != nil || !bytes.Equal(got, late.payload) {
		t.Fatalf("fetch: %v", err)
	}
	// in the first hour of a day the entry of the day before still counts, the newer one wins
	wantEqual(t, "yesterday's", find(midnight+1000, kNet), "/ip4/203.0.113.9/tcp/4100")
	wantEqual(t, "an hour later", find(midnight+3_600_000, kNet), "")
	today := entryAt(midnight+60_000, "/ip4/203.0.113.10/tcp/4100")
	if today.name == late.name {
		t.Fatal("the name of the day before")
	}
	if err := publish(today.name, today.payload); err != nil {
		t.Fatal(err)
	}
	wantEqual(t, "today's", find(midnight+120_000, kNet), "/ip4/203.0.113.10/tcp/4100")
	// who does not know the network key finds nothing; an older key is asked after the new one (2.6)
	wantEqual(t, "without the key", find(midnight+120_000, other), "")
	wantEqual(t, "an older key too", find(midnight+120_000, other, kNet), "/ip4/203.0.113.10/tcp/4100")
}

// TestPkarrRelayLimits: a relay gets no more memory than an entry needs, and sends nobody elsewhere.
func TestPkarrRelayLimits(t *testing.T) {
	ctx := context.Background()
	endless := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, _ *http.Request) {
		for range 1000 {
			if _, err := w.Write(make([]byte, 65_536)); err != nil {
				return
			}
		}
	}))
	defer endless.Close()
	if _, err := FetchPkarr(ctx, endless.URL, "x", nil); err == nil || !strings.Contains(err.Error(), "too long") {
		t.Error("endless answer:", err)
	}
	var elsewhere atomic.Int32
	other := httptest.NewServer(http.HandlerFunc(func(http.ResponseWriter, *http.Request) { elsewhere.Add(1) }))
	defer other.Close()
	redirect := httptest.NewServer(http.RedirectHandler(other.URL, http.StatusFound))
	defer redirect.Close()
	if _, err := FetchPkarr(ctx, redirect.URL, "x", nil); err == nil {
		t.Error("GET followed")
	}
	if err := PublishPkarr(ctx, redirect.URL, "x", make([]byte, 100), nil); err == nil || elsewhere.Load() != 0 {
		t.Error("PUT followed", err)
	}
}

// TestPkarrOtherRelays: one relay that fails keeps the entry from no other, and the node tries again
// soon.
func TestPkarrOtherRelays(t *testing.T) {
	ctx, cancel := context.WithCancel(context.Background())
	defer cancel()
	var got, asked atomic.Int32
	good := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, _ *http.Request) { got.Add(1); w.WriteHeader(204) }))
	defer good.Close()
	bad := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, _ *http.Request) {
		if asked.Add(1) > 2 { // fails below once directly and once in the loop
			w.WriteHeader(204)
		} else {
			w.WriteHeader(500)
		}
	}))
	defer bad.Close()
	entries := []pkarrEntry{{"a", make([]byte, 100)}, {"b", make([]byte, 100)}}
	err := handToRelays(ctx, []string{bad.URL, "http://127.0.0.1:1", good.URL}, entries, nil)
	if err == nil || !strings.Contains(err.Error(), bad.URL+": 500") || !strings.Contains(err.Error(), "pkarr relay http://127.0.0.1:1: ") || got.Load() != 2 {
		t.Fatal(err, got.Load())
	}
	if err := startPkarrLoop(ctx, func() error { return handToRelays(ctx, []string{bad.URL, good.URL}, entries, nil) }, 20*time.Millisecond); err == nil {
		t.Fatal("no error of the first time")
	}
	// 2 directly, 2 the first time in the loop, 2 once more; only then the time in which nothing more may come
	eventually(t, "not once more", func() bool { return got.Load() >= 6 })
	time.Sleep(300 * time.Millisecond)
	if got.Load() != 6 {
		t.Error("once more, then after the usual time:", got.Load())
	}
}

// TestRunNodeWithoutRelay: a node starts also if a pkarr relay does not answer.
func TestRunNodeWithoutRelay(t *testing.T) {
	dir := t.TempDir()
	if err := os.WriteFile(filepath.Join(dir, "node.seed"), []byte(strings.Repeat("01", 32)), 0o600); err != nil {
		t.Fatal(err)
	}
	cfg, _ := json.Marshal(map[string]any{"v": 1, "seed": "node.seed", "appKey": "test", "profile": "classic", "mode": "open", "mdns": false, "local": false,
		"listen": []string{"/ip4/127.0.0.1/tcp/0"}, "pkarr": []string{"http://127.0.0.1:1"}})
	if err := os.WriteFile(filepath.Join(dir, "node.json"), cfg, 0o600); err != nil {
		t.Fatal(err)
	}
	n, err := RunNode(filepath.Join(dir, "node.json"), RunOptions{})
	if err != nil {
		t.Fatal(err)
	}
	defer CloseNode(n)
	if len(n.Addresses) != 1 || !slices.Contains(n.Discovery, "pkarr") || n.PkarrError == nil || !strings.Contains(n.PkarrError.Error(), "http://127.0.0.1:1") {
		t.Fatal(n.Addresses, n.Discovery, n.PkarrError)
	}
}

// TestPkarrOverProxy: pkarr relays go through the proxy of the other connections (3.1): http:// with the
// whole URL, https:// through a tunnel.
func TestPkarrOverProxy(t *testing.T) {
	ctx := context.Background()
	var asked []string
	proxy := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		asked = append(asked, r.Method+" "+r.RequestURI+" "+r.Host)
		w.WriteHeader(204)
	}))
	defer proxy.Close()
	if err := PublishPkarr(ctx, "http://pkarr.example:8080/r/", "x", make([]byte, 100), proxy.URL); err != nil {
		t.Fatal(err)
	}
	// loopback is always direct
	direct := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, _ *http.Request) { io.WriteString(w, "entry") }))
	defer direct.Close()
	if b, err := FetchPkarr(ctx, direct.URL, "x", proxy.URL); err != nil || string(b) != "entry" {
		t.Fatal(string(b), err)
	}
	if want := []string{"PUT http://pkarr.example:8080/r/x pkarr.example:8080"}; !slices.Equal(asked, want) {
		t.Fatal(asked)
	}
	tunnel := startTestProxy(t, "refuse")
	if _, err := FetchPkarr(ctx, "https://pkarr.example", "x", "http://"+tunnel.addr); err == nil {
		t.Fatal("the proxy refused")
	}
	if got := tunnel.targets(); !slices.Equal(got, []string{"pkarr.example:443"}) {
		t.Fatal(got)
	}
	// proxy: false goes past the environment
	t.Setenv("HTTP_PROXY", proxy.URL)
	if err := PublishPkarr(ctx, "http://pkarr.example", "y", make([]byte, 100), nil); err != nil || len(asked) != 2 {
		t.Fatal("from the environment:", err, asked)
	}
	ctx, cancel := context.WithTimeout(ctx, 300*time.Millisecond)
	defer cancel()
	if err := PublishPkarr(ctx, "http://pkarr.invalid", "y", make([]byte, 100), false); err == nil || len(asked) != 2 {
		t.Fatal("not past the environment:", err, asked)
	}
}
