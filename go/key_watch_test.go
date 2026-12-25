package alligator

// A running node and its renewals.key (SPEC 2.6): a newer file is read without a new start, an
// older or broken one does no harm, excluded peers are cut off, and pkarr hears of the new key in
// time. Same cases in js/src/key-watch.test.ts and rust/tests/key_watch.rs.

import (
	"bytes"
	"context"
	"os"
	"path/filepath"
	"sync"
	"sync/atomic"
	"testing"
	"time"
)

const watchDay = uint64(86_400_000)

// watchRenewed is the ring with one more renewal: key, made at now.
func watchRenewed(t *testing.T, from *KeyRing, key string, now uint64, c RenewalChange) *KeyRing {
	t.Helper()
	k := NewNodeKeys(from, nil)
	renewKeys(t, key, now, c, k)
	return NodeRing(k)
}

func watchSave(t *testing.T, file string, r *KeyRing) {
	t.Helper()
	if err := SaveKeyRing(file, r); err != nil {
		t.Fatal(err)
	}
}

// watchFiles is a watch that looks only when look is called, which returns what was called.
type watchFiles struct {
	file  string
	clock *keysClock
	keys  *NodeKeys
	w     *KeyWatch
	calls []string
}

func watchStart(t *testing.T) *watchFiles {
	t.Helper()
	x := &watchFiles{file: filepath.Join(t.TempDir(), RenewalsFile), clock: keysClockAt(nowMs())}
	x.keys = NewNodeKeys(CreateKeyRing("one"), x.clock.now)
	x.w = StartKeyWatch(KeyWatchOptions{Keys: x.keys, File: x.file, Tick: time.Hour,
		Changed: func() { x.calls = append(x.calls, "changed") }, Names: func() { x.calls = append(x.calls, "names") }})
	t.Cleanup(func() { StopKeyWatch(x.w) })
	return x
}

func (x *watchFiles) look(t *testing.T, what string, want ...string) {
	t.Helper()
	x.calls = nil
	KeyWatchTick(x.w)
	wantEqual(t, what, x.calls, want)
}

// inFile: the file says the same as the ring.
func (x *watchFiles) inFile(t *testing.T, what string) {
	t.Helper()
	r, err := LoadKeyRing(x.file, "one")
	if err != nil {
		t.Fatal(what, err)
	}
	if !bytes.Equal(mustEncodeRing(t, r), mustEncodeRing(t, NodeRing(x.keys))) {
		t.Errorf("%s: the file and the ring differ", what)
	}
}

func (x *watchFiles) accept() []string { return NodeKeysNow(x.keys).Accept }

// A file replaced between loading and the start of the watch is not missed.
func TestKeyWatchFirstLook(t *testing.T) {
	file := filepath.Join(t.TempDir(), RenewalsFile)
	now := nowMs()
	keys := NewNodeKeys(CreateKeyRing("one"), keysClockAt(now).now)
	watchSave(t, file, watchRenewed(t, CreateKeyRing("one"), "two", now, RenewalChange{Out: [][]byte{peerOf(5)}}))
	changed := 0
	w := StartKeyWatch(KeyWatchOptions{Keys: keys, File: file, Tick: time.Hour, Changed: func() { changed++ }, Names: func() {}})
	defer StopKeyWatch(w)
	for range 2 {
		KeyWatchTick(w)
		wantEqual(t, "read once", changed, 1)
	}
	wantEqual(t, "excluded", IsExcluded(NodeRing(keys), peerOf(5)), true)
}

func TestKeyWatchFile(t *testing.T) {
	x := watchStart(t)
	now := x.clock.ms.Load
	x.look(t, "no file")
	two := watchRenewed(t, CreateKeyRing("one"), "two", now(), RenewalChange{})
	watchSave(t, x.file, two)
	x.look(t, "7 days before the switch nothing is published yet", "changed")
	x.look(t, "seen already")
	wantEqual(t, "accepted", x.accept(), []string{"two", "one"})
	x.clock.ms.Add(7*watchDay - 3_600_000)
	x.look(t, "an hour before the switch", "names")
	x.clock.ms.Add(3_600_000)
	x.look(t, "the switch", "names")
	wantEqual(t, "the active key", ActiveKey(x.keys), "two")
	// two places have renewed: both count
	three := watchRenewed(t, two, "three", now(), RenewalChange{Fast: true})
	other := watchRenewed(t, two, "four", now()+1, RenewalChange{Out: [][]byte{peerOf(5)}})
	watchSave(t, x.file, three)
	x.look(t, "the first of two", "changed", "names")
	watchSave(t, x.file, other)
	x.look(t, "the second of two", "changed")
	wantEqual(t, "both count", x.accept(), []string{"four", "three", "two", "one"})
	wantEqual(t, "excluded", IsExcluded(NodeRing(x.keys), peerOf(5)), true)
	x.inFile(t, "the file has both")
	x.look(t, "the own file is nothing new")
	// a file from before gets back what is missing
	watchSave(t, x.file, two)
	x.look(t, "an older file")
	x.inFile(t, "the older file is completed")
	whole, err := os.ReadFile(x.file)
	if err != nil {
		t.Fatal(err)
	}
	for _, bad := range [][]byte{whole[:40], {}} {
		if err := os.WriteFile(x.file, bad, 0o600); err != nil {
			t.Fatal(err)
		}
		x.look(t, "a broken file")
		if left, _ := os.ReadFile(x.file); string(left) != string(bad) {
			t.Error("a broken file is not written over: somebody may still need it")
		}
	}
	if err := os.Remove(x.file); err != nil {
		t.Fatal(err)
	}
	x.look(t, "no file any more")
	wantEqual(t, "the ring stays", len(x.accept()), 4)
	// only signed once more: no other key, but the file is newer
	again := NewNodeKeys(NodeRing(x.keys), nil)
	e, err := ResignRenewal(NodeRing(again), classicSigner(t, seedOf(90)), now()+5)
	if err != nil {
		t.Fatal(err)
	}
	ChangeRing(again, func(r *KeyRing) {
		if got := TakeRenewal(r, e, nil, now()+5, anySigner); got != "ok" {
			t.Fatal(got)
		}
	})
	watchSave(t, x.file, NodeRing(again))
	x.look(t, "signed once more", "changed")
	// a file of another network is none for this node
	watchSave(t, x.file, CreateKeyRing("another"))
	x.look(t, "a ring without a renewal")
	x.inFile(t, "completed as well")
	foreign := watchRenewed(t, CreateKeyRing("another"), "theirs", now(), RenewalChange{Fast: true, Out: [][]byte{peerOf(6)}})
	watchSave(t, x.file, foreign)
	x.look(t, "another network")
	wantEqual(t, "nobody is excluded by it", IsExcluded(NodeRing(x.keys), peerOf(6)), false)
}

// A renewal that comes from elsewhere than the file: KeysChanged writes it and says what follows.
func TestKeysChanged(t *testing.T) {
	x := watchStart(t)
	now := x.clock.ms.Load()
	renewKeys(t, "two", now, RenewalChange{Fast: true, Out: [][]byte{peerOf(5)}}, x.keys)
	KeysChanged(x.w)
	wantEqual(t, "a renewal within the hour", x.calls, []string{"changed", "names"})
	x.inFile(t, "written")
	x.look(t, "the own file is nothing new")
	// where nobody may write, e.g. in a secret of Kubernetes, the ring stays in memory
	y := watchStart(t)
	y.w.Options.File = filepath.Join(t.TempDir(), "missing", RenewalsFile)
	renewKeys(t, "two", now, RenewalChange{}, y.keys)
	KeysChanged(y.w)
	wantEqual(t, "without a place for the file", y.calls, []string{"changed"})
	wantEqual(t, "the ring stays", y.accept(), []string{"two", "one"})
	y.look(t, "and nothing is tried again")
}

func TestKeyWatchRunningNode(t *testing.T) {
	ctx := context.Background()
	relay := testPkarrRelay()
	t.Cleanup(relay.Close)
	var ahead atomic.Int64
	now := func() time.Time { return time.Now().Add(time.Duration(ahead.Load())) }
	at := uint64(now().UnixMilli())
	node := func(n byte, entries map[string]any) (*RunningNode, string) {
		t.Helper()
		all := map[string]any{"mode": "open"}
		for name, v := range entries {
			all[name] = v
		}
		dir := keysNodeDir(t, n, all, nil)
		return runOrFail(t, dir, RunOptions{DialLoopback: true, Now: now, KeyTick: 50 * time.Millisecond}), filepath.Join(dir, RenewalsFile)
	}
	a, fileA := node(1, map[string]any{"pkarr": []string{relay.URL}, "announce": []string{"/ip4/127.0.0.1/tcp/4101"}})
	b, fileB := node(2, nil)
	c, _ := node(3, nil)
	reaches := func(n *RunningNode) bool {
		_, err := NodeConnect(ctx, n, a.PeerID, ConnectOptions{Addrs: [][]byte{addrOfNode(t, a)}})
		return err == nil
	}
	wantEqual(t, "both reach A", []bool{reaches(b), reaches(c)}, []bool{true, true})
	found := func(key string) int {
		addrs, err := FindPkarr(ctx, relay.URL, a.PeerID, [][]byte{NetKey(key)}, uint64(now().UnixMilli()))
		if err != nil {
			t.Error(err)
		}
		return len(addrs)
	}
	wantEqual(t, "at the relay", []int{found("one"), found("two")}, []int{1, 0})
	ring := watchRenewed(t, CreateKeyRing("one"), "two", at, RenewalChange{Fast: true, Out: [][]byte{peerOf(3)}})
	for _, file := range []string{fileA, fileB} {
		watchSave(t, file, ring)
	}
	dhtUntil(t, "the excluded one is cut off", func() bool { return len(NodeConns(a, c.PeerID)) == 0 && len(NodeConns(c, a.PeerID)) == 0 })
	wantEqual(t, "C reaches A", reaches(c), false)
	wantEqual(t, "the others stay connected", len(NodeConns(b, a.PeerID)), 1)
	dhtUntil(t, "pkarr has it under the new key too", func() bool { return found("two") == 1 })
	ahead.Store(int64(2 * time.Hour))
	dhtUntil(t, "after the switch it is there under the new key", func() bool { return found("two") == 1 })
	wantEqual(t, "B reaches A", reaches(b), true)
}

// The exclusion comes while the handshake of the peer is still running: the check there has already
// let it through, so the node looks once more when the connection is there.
func TestKeyWatchExcludedMeanwhile(t *testing.T) {
	dir := keysNodeDir(t, 1, map[string]any{"mode": "open"}, nil)
	n := runOrFail(t, dir, RunOptions{})
	var once sync.Once
	excluded := n.Setup.Handshake.Net.Excluded
	n.Setup.Handshake.Net.Excluded = func(p PeerID) bool {
		out := excluded(p)
		once.Do(func() { // right after the check
			renewKeys(t, "two", nowMs(), RenewalChange{Out: [][]byte{peerOf(3)}}, n.Setup.Keys)
			KeysChanged(n.keys)
		})
		return out
	}
	sc, err := DialHello(context.Background(), "tcp", n.Addresses[0], HandshakeConfig{Profile: ProfileClassic, AppKey: "one", Seed: seedOf(3), Remote: n.PeerID}, Hello{})
	if err != nil {
		t.Fatal("the handshake itself should come about:", err)
	}
	c := ServeRPC(sc, nil, RPCConfig{})
	defer CloseRPC(c)
	dhtUntil(t, "closed all the same", func() bool { return Closed(c) && len(NodeConns(n, PeerID(peerOf(3)))) == 0 })
}
