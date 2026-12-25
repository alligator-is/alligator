package alligator

// Several keys of one network at the same time (SPEC 2.6): the handshake, the search in the LAN,
// invitations and what somebody with a replaced key no longer gets. Same cases in
// js/src/node-keys.test.ts and rust/tests/node_keys.rs.

import (
	"context"
	"encoding/hex"
	"encoding/json"
	"errors"
	"fmt"
	"net"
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

// keysT0 is 2026-12-25 12:00 UTC.
const keysT0 = uint64(1_798_200_000_000)

// keysClock is a clock that only the test moves (ms).
type keysClock struct{ ms atomic.Uint64 }

func keysClockAt(ms uint64) *keysClock {
	c := &keysClock{}
	c.ms.Store(ms)
	return c
}

func (c *keysClock) now() time.Time { return time.UnixMilli(int64(c.ms.Load())) }

func keysPeer(t *testing.T, b byte, profile Profile) PeerID {
	t.Helper()
	id, err := NewIdentity(seedOf(b), profile)
	if err != nil {
		t.Fatal(err)
	}
	return id.PeerID
}

// renewKeys renews the key at now to key; the same note counts for all.
func renewKeys(t *testing.T, key string, now uint64, c RenewalChange, all ...*NodeKeys) {
	t.Helper()
	e, _ := mustMakeRenewal(t, NodeRing(all[0]), classicSigner(t, seedOf(90)), now, c, key)
	for _, k := range all {
		ChangeRing(k, func(r *KeyRing) {
			if got := TakeRenewal(r, e, []string{key}, now, anySigner); got != "ok" {
				t.Fatalf("renewal to %s: %s", key, got)
			}
		})
	}
}

func keysConfig(b byte, k *NodeKeys, profile Profile) HandshakeConfig {
	return HandshakeConfig{Profile: profile, AppKey: NodeRing(k).Start, Net: NetworkKeysOf(k), Seed: seedOf(b)}
}

func keysWithout(b byte, appKey string) HandshakeConfig {
	return HandshakeConfig{Profile: ProfileClassic, AppKey: appKey, Seed: seedOf(b)}
}

type keysAccepted struct {
	sc  *SecureConn
	err error
}

// keysServer is a listener: what it accepted or why not, and how many tried.
type keysServer struct {
	addr  string
	got   chan keysAccepted
	tried atomic.Int64
}

func keysListen(t *testing.T, hs HandshakeConfig) *keysServer {
	t.Helper()
	ln, err := net.Listen("tcp4", "127.0.0.1:0")
	if err != nil {
		t.Fatal(err)
	}
	s := &keysServer{addr: ln.Addr().String(), got: make(chan keysAccepted, 100)}
	var mu sync.Mutex
	var conns []net.Conn
	t.Cleanup(func() {
		ln.Close()
		mu.Lock()
		defer mu.Unlock()
		for _, c := range conns {
			c.Close()
		}
	})
	go func() {
		for {
			c, err := ln.Accept()
			if err != nil {
				return
			}
			s.tried.Add(1)
			mu.Lock()
			conns = append(conns, c)
			mu.Unlock()
			go func() {
				sc, err := AcceptHello(c, AcceptConfig{Handshake: hs, FailureDelay: -1}, Hello{}, nil)
				s.got <- keysAccepted{sc, err}
			}()
		}
	}()
	return s
}

// accepted is the next connection that came about, past the attempts that failed.
func (s *keysServer) accepted(t *testing.T) *SecureConn {
	t.Helper()
	for {
		select {
		case x := <-s.got:
			if x.err == nil {
				return x.sc
			}
		case <-time.After(10 * time.Second):
			t.Fatal("no connection")
		}
	}
}

func keysDial(t *testing.T, s *keysServer, hs HandshakeConfig, remote PeerID) (*SecureConn, error) {
	hs.Remote = remote
	sc, err := DialHello(context.Background(), "tcp", s.addr, hs, Hello{})
	if err == nil {
		t.Cleanup(func() { sc.Conn.Close() })
	}
	return sc, err
}

func TestKeysAwayAndFresh(t *testing.T) {
	for _, profile := range []Profile{ProfileClassic, ProfilePQ} {
		t.Run(fmt.Sprint(profile), func(t *testing.T) {
			t.Parallel()
			clock := keysClockAt(keysT0)
			fresh := NewNodeKeys(CreateKeyRing("one"), clock.now)
			away := NewNodeKeys(CreateKeyRing("one"), clock.now)
			renewKeys(t, "two", keysT0, RenewalChange{}, fresh)
			a, b := keysListen(t, keysConfig(1, fresh, profile)), keysListen(t, keysConfig(2, away, profile))
			// dial returns whether each side sees an old key: who dials, who accepts
			dial := func(from byte, k *NodeKeys, to *keysServer, remote byte) (bool, bool) {
				t.Helper()
				sc, err := keysDial(t, to, keysConfig(from, k, profile), keysPeer(t, remote, profile))
				if err != nil {
					t.Fatal(err)
				}
				return ComesWithOldKey(sc), ComesWithOldKey(to.accepted(t))
			}
			// before the switch both use the old one
			d, l := dial(2, away, a, 1)
			wantEqual(t, "before the switch", []bool{d, l}, []bool{false, false})
			at := keysT0 + durationMs(RenewalSpread)
			clock.ms.Store(at)
			wantEqual(t, "the active key", ActiveKey(fresh), "two")
			// the node that knows more accepts the old key and tries it when dialing; the one who was
			// away does not know better
			d, l = dial(2, away, a, 1)
			wantEqual(t, "away dials fresh", []bool{d, l}, []bool{false, true})
			before := b.tried.Load()
			d, l = dial(1, fresh, b, 2)
			wantEqual(t, "fresh dials away", []bool{d, l}, []bool{true, false})
			wantEqual(t, "first the new key, then the old one", b.tried.Load()-before, int64(2))
			// 90 days after the switch the old key opens nothing any more
			clock.ms.Store(at + durationMs(RenewalGrace) - 1)
			dial(2, away, a, 1)
			clock.ms.Store(at + durationMs(RenewalGrace))
			if _, err := keysDial(t, a, keysConfig(2, away, profile), keysPeer(t, 1, profile)); !errors.Is(err, ErrHandshake) {
				t.Errorf("away dials fresh after 90 days: %v", err)
			}
			if _, err := keysDial(t, b, keysConfig(1, fresh, profile), keysPeer(t, 2, profile)); !errors.Is(err, ErrHandshake) {
				t.Errorf("fresh dials away after 90 days: %v", err)
			}
		})
	}
}

func TestKeysClockBehind(t *testing.T) {
	at := keysT0 + durationMs(RenewalFast)
	ahead := NewNodeKeys(CreateKeyRing("one"), keysClockAt(at).now)
	behind := NewNodeKeys(CreateKeyRing("one"), keysClockAt(at-60_000).now)
	renewKeys(t, "two", keysT0, RenewalChange{Fast: true}, ahead, behind)
	wantEqual(t, "the clock is behind", ActiveKey(behind), "one")
	b := keysListen(t, keysConfig(2, behind, ProfileClassic))
	// as in hole punching: only the active key, on a connection that is there already
	conn, err := net.Dial("tcp4", b.addr)
	if err != nil {
		t.Fatal(err)
	}
	defer conn.Close()
	hs := keysConfig(1, ahead, ProfileClassic)
	hs.Remote = PeerID(peerOf(2))
	if _, err := InitiateHello(context.Background(), conn, hs, Hello{}); err != nil {
		t.Fatal(err)
	}
	if ComesWithOldKey(b.accepted(t)) {
		t.Error("a key to come is not an old one")
	}
	if _, err := keysDial(t, b, keysWithout(1, "three"), PeerID(peerOf(2))); !errors.Is(err, ErrHandshake) {
		t.Errorf("unknown key: %v", err)
	}
	if x := <-b.got; !errors.Is(x.err, ErrHandshake) {
		t.Errorf("unknown key at the listener: %v", x.err)
	}
}

// Hole punching has one connection, so only one attempt: the active key.
func TestKeysPunchedOnlyActive(t *testing.T) {
	clock := keysClockAt(keysT0 + durationMs(RenewalSpread))
	fresh, away := NewNodeKeys(CreateKeyRing("one"), clock.now), NewNodeKeys(CreateKeyRing("one"), clock.now)
	renewKeys(t, "two", keysT0, RenewalChange{}, fresh)
	b := keysListen(t, keysConfig(2, away, ProfileClassic))
	conn, err := net.Dial("tcp4", b.addr)
	if err != nil {
		t.Fatal(err)
	}
	defer conn.Close()
	hs := keysConfig(1, fresh, ProfileClassic)
	hs.Remote = PeerID(peerOf(2))
	if _, err := InitiateHello(context.Background(), conn, hs, Hello{}); !errors.Is(err, ErrHandshake) {
		t.Errorf("%v", err)
	}
	wantEqual(t, "attempts", b.tried.Load(), int64(1))
}

func TestKeysExcluded(t *testing.T) {
	k := NewNodeKeys(CreateKeyRing("one"), keysClockAt(keysT0).now)
	a := keysListen(t, keysConfig(1, k, ProfileClassic))
	thief := func(appKey string) error {
		_, err := keysDial(t, a, keysWithout(3, appKey), PeerID(peerOf(1)))
		return err
	}
	if err := thief("one"); err != nil {
		t.Fatal(err)
	}
	renewKeys(t, "two", keysT0, RenewalChange{Fast: true, Out: [][]byte{peerOf(3)}}, k)
	// at once, not only from the switch on; the same silence as with a wrong key
	for _, key := range []string{"one", "two"} {
		if err := thief(key); !errors.Is(err, ErrHandshake) {
			t.Errorf("with %s: %v", key, err)
		}
	}
	tried := a.tried.Load()
	if _, err := keysDial(t, a, keysConfig(1, k, ProfileClassic), PeerID(peerOf(3))); !errors.Is(err, ErrExcluded) {
		t.Errorf("dialing the excluded one: %v", err)
	}
	near, far := net.Pipe()
	defer near.Close()
	defer far.Close()
	hs := keysConfig(1, k, ProfileClassic)
	hs.Remote = PeerID(peerOf(3))
	if _, err := InitiateHello(context.Background(), near, hs, Hello{}); !errors.Is(err, ErrExcluded) {
		t.Errorf("hole punching to the excluded one: %v", err)
	}
	wantEqual(t, "nobody is dialed", a.tried.Load(), tried)
	// the others are not affected, and somebody who is taken back neither
	if _, err := keysDial(t, a, keysConfig(4, k, ProfileClassic), PeerID(peerOf(1))); err != nil {
		t.Error(err)
	}
	renewKeys(t, "three", keysT0+1, RenewalChange{Back: [][]byte{peerOf(3)}}, k)
	if err := thief("one"); err != nil {
		t.Errorf("taken back: %v", err)
	}
}

func TestKeysReplacedKeyIsClosed(t *testing.T) {
	clock := keysClockAt(keysT0)
	k := NewNodeKeys(CreateKeyRing("one"), clock.now)
	renewKeys(t, "two", keysT0, RenewalChange{}, k)
	a := keysListen(t, keysConfig(1, k, ProfileClassic))
	svc, err := NewService([]ServiceMethod{
		{Name: "echo", ID: 601, Handler: func(_ context.Context, r Request) (any, error) { return r.Args[0], nil }},
		{Name: "guests", ID: 600, Guests: true, Handler: func(context.Context, Request) (any, error) { return "in", nil }},
	})
	if err != nil {
		t.Fatal(err)
	}
	access := newAccess(t, true, "", 5*time.Second)
	// may returns whether the peer is admitted at once and whether it is a guest
	may := func(appKey string) []bool {
		t.Helper()
		sc, err := keysDial(t, a, keysWithout(5, appKey), PeerID(peerOf(1)))
		if err != nil {
			t.Fatal(err)
		}
		c, s := ServeRPC(sc, nil, RPCConfig{}), ServeRPC(a.accepted(t), svc, RPCConfig{Access: access})
		defer CloseRPC(c)
		defer CloseRPC(s)
		s.mu.Lock()
		admitted := s.admitted
		s.mu.Unlock()
		return []bool{admitted, guestFrom(s, 600) != ""}
	}
	wantEqual(t, "until the switch", may("one"), []bool{true, true})
	clock.ms.Store(keysT0 + durationMs(RenewalSpread))
	wantEqual(t, "with the replaced key", may("one"), []bool{false, false})
	wantEqual(t, "with the new one", may("two"), []bool{true, true})
}

func TestKeysInTheLAN(t *testing.T) {
	clock := keysClockAt(keysT0)
	k := NewNodeKeys(CreateKeyRing("one"), clock.now)
	renewKeys(t, "two", keysT0, RenewalChange{}, k)
	one, two := NetKey("one"), NetKey("two")
	announced := func() [][]byte { return AnnounceKeys(k, SwitchClock, SwitchClock) }
	r, err := ServeMDNS(MDNSServeOptions{KNets: announced, Peer: PeerID(peerOf(1)), TCPPort: 4100, IPs: func() [][]byte { return [][]byte{IPBytes("192.168.1.9")} }, Bind: "127.0.0.1:0"})
	if err != nil {
		t.Fatal(err)
	}
	defer CloseMDNS(r)
	found := func(kNet []byte) bool {
		addrs, _ := FindMDNS(context.Background(), MDNSFindOptions{KNet: kNet, Peer: PeerID(peerOf(1)), To: r.Addr().String(), Timeout: 300 * time.Millisecond})
		return len(addrs) > 0
	}
	at, around := keysT0+durationMs(RenewalSpread), durationMs(SwitchClock)
	for _, c := range []struct {
		what       string
		time       uint64
		keys       [][]byte
		old, newer bool
	}{
		{"long before", at - around - 1, [][]byte{one}, true, false},
		{"5 min before", at - around, [][]byte{one, two}, true, true},
		{"the switch", at, [][]byte{two, one}, true, true},
		{"just before 5 min after", at + around - 1, [][]byte{two, one}, true, true},
		{"5 min after", at + around, [][]byte{two}, false, true},
	} {
		clock.ms.Store(c.time)
		wantEqual(t, c.what, announced(), c.keys)
		wantEqual(t, c.what+": found", []bool{found(one), found(two)}, []bool{c.old, c.newer})
	}
	// searching where a question tells nobody anything: the active key, then the older ones that count
	wantEqual(t, "search", SearchKeys(k, 2), [][]byte{two, one})
	clock.ms.Store(at + durationMs(RenewalGrace))
	wantEqual(t, "search after 90 days", SearchKeys(k, 2), [][]byte{two})
}

// keysNodeDir is a folder with node.json (appKey one, nothing but TCP on 127.0.0.1), the seed and,
// if there is a ring, renewals.key.
func keysNodeDir(t *testing.T, b byte, entries map[string]any, ring *KeyRing) string {
	t.Helper()
	dir := t.TempDir()
	cfg := map[string]any{"v": 1, "seed": "node.seed", "appKey": "one", "profile": "classic", "listen": []string{"/ip4/127.0.0.1/tcp/0"},
		"mdns": false, "local": false, "roots": []string{}}
	for name, v := range entries {
		cfg[name] = v
	}
	text, err := json.Marshal(cfg)
	if err != nil {
		t.Fatal(err)
	}
	for name, content := range map[string]string{"node.json": string(text), "node.seed": strings.Repeat(fmt.Sprintf("%02x", b), 32)} {
		if err := os.WriteFile(filepath.Join(dir, name), []byte(content), 0o600); err != nil {
			t.Fatal(err)
		}
	}
	if ring != nil {
		if err := SaveKeyRing(filepath.Join(dir, RenewalsFile), ring); err != nil {
			t.Fatal(err)
		}
	}
	return dir
}

func TestKeysInvitations(t *testing.T) {
	ctx := context.Background()
	// renewed 8 days ago, so the new key took over yesterday
	k := NewNodeKeys(CreateKeyRing("one"), nil)
	renewKeys(t, "two", nowMs()-8*86_400_000, RenewalChange{}, k)
	node := func(b byte, ring *KeyRing) (*RunningNode, string) {
		dir := keysNodeDir(t, b, map[string]any{"invite": map[string]any{"groups": []string{"visitors"}}}, ring)
		return runOrFail(t, dir, RunOptions{}), dir
	}
	a, dir := node(1, NodeRing(k))
	for _, m := range AdminInviteMethods(a.Setup, a.Admin, AdminInviteIDs, nil) {
		if m.Name != "admin.invites.create" {
			continue
		}
		made, err := m.Handler(ctx, Request{Args: []any{map[any]any{"groups": []any{"visitors"}, "net": true}}})
		if err != nil {
			t.Fatal(err)
		}
		inv, err := ParseInvite(made.(map[string]any)["text"].(string))
		if err != nil {
			t.Fatal(err)
		}
		wantEqual(t, "the key in the invitation", inv.Net, "two")
	}
	invite := func(net string) string {
		t.Helper()
		_, text, err := CreateInvite(dir, &InviteConfig{Groups: []string{"visitors"}}, a.PeerID, net, [][]byte{addrOfNode(t, a)},
			InviteCreate{Groups: []string{"visitors"}, Net: net != ""}, time.Now(), nil)
		if err != nil {
			t.Fatal(err)
		}
		return text
	}
	accepts := func(what string, n *RunningNode, nets ...string) {
		t.Helper()
		for _, net := range nets {
			if _, err := AcceptInvite(ctx, n, invite(net), nil); err != nil {
				t.Errorf("%s, %q: %v", what, net, err)
			}
		}
	}
	knows, _ := node(2, NodeRing(k))
	accepts("knows", knows, "one", "two")
	// away for long: a key it never heard of is another network, the old one still opens the handshake
	away, awayDir := node(3, nil)
	hasNew := func() bool {
		_, err := os.Stat(filepath.Join(awayDir, RenewalsFile))
		return err == nil
	}
	if _, err := AcceptInvite(ctx, away, invite("two"), nil); err == nil || !strings.Contains(err.Error(), "invitation for another network") {
		t.Errorf("away, two: %v", err)
	}
	wantEqual(t, "nothing new yet", hasNew(), false)
	accepts("away", away, "")
	// from now on it follows the node that invited it, which hands it the new key
	dhtUntil(t, "it has the new key", hasNew)
	accepts("away, with the new key", away, "one", "two")
}

func TestKeysFromFile(t *testing.T) {
	const day = 86_400_000
	dir := keysNodeDir(t, 1, nil, nil)
	path := filepath.Join(dir, "node.json")
	active := func(now uint64) string {
		t.Helper()
		loaded, err := LoadNodeConfig(path)
		if err != nil {
			t.Fatal(err)
		}
		n, err := NodeFromConfig(loaded, time.Now())
		if err != nil {
			t.Fatal(err)
		}
		n.Keys.Now = keysClockAt(now).now
		return ActiveKey(n.Keys)
	}
	wantEqual(t, "without the file", active(keysT0+30*day), "one")
	k := NewNodeKeys(CreateKeyRing("one"), nil)
	renewKeys(t, "two", keysT0, RenewalChange{}, k)
	file := filepath.Join(dir, RenewalsFile)
	if err := SaveKeyRing(file, NodeRing(k)); err != nil {
		t.Fatal(err)
	}
	wantEqual(t, "before the switch", active(keysT0), "one")
	wantEqual(t, "after the switch", active(keysT0+30*day), "two")
	if err := os.WriteFile(file, []byte("nonsense"), 0o600); err != nil {
		t.Fatal(err)
	}
	if _, err := LoadNodeConfig(path); err == nil || !strings.Contains(err.Error(), "renewals.key is broken") {
		t.Errorf("broken file: %v", err)
	}
	if _, err := RunNode(path, RunOptions{}); err == nil {
		t.Error("the node starts with a broken file")
	}
}

// The prologue of several keys: trying a key must give the same as the library with that key, or no
// connection would come about; a changed byte fits no key.
func TestKeysFirstMessage(t *testing.T) {
	keys := []string{"zero", "one", "two", "three"}
	resp := HandshakeConfig{Profile: ProfileClassic, Seed: seedOf(1)}
	for _, key := range keys {
		i := HandshakeConfig{Profile: ProfileClassic, AppKey: key, Seed: seedOf(2), Remote: PeerID(peerOf(1))}
		hs, err := NewInitiator(i)
		if err != nil {
			t.Fatal(err)
		}
		m, _, _, err := hs.WriteMessage(nil, []byte("hello"))
		if err != nil {
			t.Fatal(err)
		}
		_, payload, got, err := ReadFirstMessage(resp, keys, m)
		if err != nil || got != key || string(payload) != "hello" {
			t.Errorf("%s: %q %q %v", key, got, payload, err)
		}
		for _, others := range [][]string{{"four", "five"}, {"four"}, nil} {
			if _, _, _, err := ReadFirstMessage(resp, others, m); !errors.Is(err, ErrHandshake) {
				t.Errorf("%s with %v: %v", key, others, err)
			}
		}
		for at := range m { // e, the encrypted static key, the payload
			bad := append([]byte{}, m...)
			bad[at] ^= 1
			if _, _, _, err := ReadFirstMessage(resp, keys, bad); !errors.Is(err, ErrHandshake) {
				t.Fatalf("byte %d changed: %v", at, err)
			}
			if _, _, _, err := ReadFirstMessage(resp, keys, m[:at]); !errors.Is(err, ErrHandshake) {
				t.Fatalf("only %d bytes: %v", at, err)
			}
		}
	}
}

// Readers never see half a change, and a ring once read stays as it is.
func TestKeysRingChangesWhileRead(t *testing.T) {
	k := NewNodeKeys(CreateKeyRing("one"), keysClockAt(keysT0+1000).now)
	first := NodeRing(k)
	stop := make(chan struct{})
	var readers sync.WaitGroup
	for range 4 {
		readers.Go(func() {
			for {
				select {
				case <-stop:
					return
				default:
				}
				r := NodeRing(k)
				for _, x := range RingKeys(r) {
					if _, ok := RingKey(r, x.ID); !ok {
						t.Error("half a change: a renewal without its key")
						return
					}
				}
				NodeKeysNow(k)
				IsExcluded(r, peerOf(3))
				SearchKeys(k, 2)
			}
		})
	}
	var writers sync.WaitGroup
	for i := range 8 {
		writers.Go(func() {
			key := fmt.Sprint("key ", i)
			ChangeRing(k, func(r *KeyRing) {
				e, _ := mustMakeRenewal(t, r, classicSigner(t, seedOf(90)), keysT0+uint64(i), RenewalChange{Fast: true}, key)
				if got := TakeRenewal(r, e, []string{key}, keysT0+1000, anySigner); got != "ok" {
					t.Errorf("%s: %s", key, got)
				}
			})
		})
	}
	writers.Wait()
	close(stop)
	readers.Wait()
	accept := NodeKeysNow(k).Accept
	for i := range 8 {
		if key := fmt.Sprint("key ", i); !slices.Contains(accept, key) {
			t.Errorf("%s got lost", key)
		}
	}
	if !reflect.DeepEqual(first, CreateKeyRing("one")) {
		t.Error("the first ring has changed")
	}
}

func TestKeysFirstMessageHex(t *testing.T) {
	// nothing but the prologue differs between two keys: es and the encrypted static key are the same
	// for the same ephemeral key, except for h in the check value
	var m [2][]byte
	for i, key := range []string{"one", "two"} {
		hs, err := NewInitiator(HandshakeConfig{Profile: ProfileClassic, AppKey: key, Seed: seedOf(2), Remote: PeerID(peerOf(1)), Random: strings.NewReader(strings.Repeat("e", 32))})
		if err != nil {
			t.Fatal(err)
		}
		if m[i], _, _, err = hs.WriteMessage(nil, nil); err != nil {
			t.Fatal(err)
		}
	}
	wantEqual(t, "e and s", hex.EncodeToString(m[0][:64]), hex.EncodeToString(m[1][:64]))
	if string(m[0][64:80]) == string(m[1][64:80]) {
		t.Error("the check value of s does not depend on the appKey")
	}
}
