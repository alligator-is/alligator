package alligator

// A running node and its renewals.key (SPEC 2.6): a newer file is read without a new start, an
// older or broken one does no harm, excluded peers are cut off, and pkarr hears of the new key in
// time. Same cases in js/src/key-watch.test.ts and rust/tests/key_watch.rs.

import (
	"bytes"
	"context"
	"errors"
	"net"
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

// watchReplace replaces the renewals.key of a running node, watchRead reads it. Both under the lock of
// its watch: on Windows a file that somebody has open can neither be replaced nor, while it is being
// replaced, be read.
func watchReplace(t *testing.T, n *RunningNode, r *KeyRing) {
	t.Helper()
	w := n.keys.Load()
	w.mu.Lock()
	defer w.mu.Unlock()
	watchSave(t, w.Options.File, r)
}

func watchRead(t *testing.T, n *RunningNode) *KeyRing {
	t.Helper()
	w := n.keys.Load()
	w.mu.Lock()
	defer w.mu.Unlock()
	r, err := LoadKeyRing(w.Options.File, NodeRing(w.Options.Keys).Start)
	if err != nil {
		t.Fatal(err)
	}
	return r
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
	watchSave(t, file, watchRenewed(t, CreateKeyRing("one"), "two", nowMs(), RenewalChange{Out: [][]byte{peerOf(5)}}))
	keys, changed := NewNodeKeys(CreateKeyRing("one"), nil), 0
	w := StartKeyWatch(KeyWatchOptions{Keys: keys, File: file, Changed: func() { changed++ }, Names: func() {}, Tick: time.Hour})
	t.Cleanup(func() { StopKeyWatch(w) })
	KeyWatchTick(w)
	wantEqual(t, "the first look", changed, 1)
	wantEqual(t, "excluded", IsExcluded(NodeRing(keys), peerOf(5)), true)
	KeyWatchTick(w)
	wantEqual(t, "the second look", changed, 1)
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
			t.Error("somebody may just be copying it: only if it is still the same at the next look")
		}
		x.look(t, "still broken")
		if left, _ := os.ReadFile(x.file); string(left) != string(whole) {
			t.Error("a file that stays broken is not replaced")
		}
	}
	// without the file the node would know nothing of all this at the next start
	if err := os.Remove(x.file); err != nil {
		t.Fatal(err)
	}
	x.look(t, "no file any more")
	if left, _ := os.ReadFile(x.file); string(left) != string(whole) {
		t.Error("the file is not written again")
	}
	wantEqual(t, "the ring stays", len(x.accept()), 4)
	wantEqual(t, "nothing is left over", namesIn(t, filepath.Dir(x.file)), []string{RenewalsFile})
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

// Without a renewal nothing is written: neither is a missing file made, nor a broken one replaced.
func TestKeyWatchNeverRenewed(t *testing.T) {
	x := watchStart(t)
	x.look(t, "no file")
	x.look(t, "still no file")
	wantEqual(t, "no file is made", namesIn(t, filepath.Dir(x.file)), []string(nil))
	if err := os.WriteFile(x.file, []byte("broken"), 0o600); err != nil {
		t.Fatal(err)
	}
	for range 3 {
		x.look(t, "a broken file")
	}
	left, err := os.ReadFile(x.file)
	wantEqual(t, "it stays", []any{string(left), err}, []any{"broken", nil})
}

// News that could not be written is written later, also what came before the start of the watch.
func TestKeyWatchWritesLater(t *testing.T) {
	now := nowMs()
	x := &watchFiles{file: filepath.Join(t.TempDir(), RenewalsFile), keys: NewNodeKeys(watchRenewed(t, CreateKeyRing("one"), "two", now, RenewalChange{}), nil)}
	x.w = StartKeyWatch(KeyWatchOptions{Keys: x.keys, File: x.file, Changed: func() {}, Names: func() {}, Tick: time.Hour})
	t.Cleanup(func() { StopKeyWatch(x.w) })
	KeyWatchTick(x.w)
	x.inFile(t, "what came before the start")
	// a folder in its place cannot be replaced, like a file another program has open under Windows
	if err := errors.Join(os.Remove(x.file), os.Mkdir(x.file, 0o700)); err != nil {
		t.Fatal(err)
	}
	renewKeys(t, "three", now+1, RenewalChange{Out: [][]byte{peerOf(5)}}, x.keys)
	KeysChanged(x.w)
	KeyWatchTick(x.w)
	if err := os.Remove(x.file); err != nil {
		t.Fatal(err)
	}
	KeyWatchTick(x.w)
	x.inFile(t, "written later")
	r, _ := LoadKeyRing(x.file, "one")
	wantEqual(t, "excluded in the file", IsExcluded(r, peerOf(5)), true)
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

// While the node starts there is no watch yet: a renewal that comes then closes the excluded at once.
func TestKeysChangedBeforeWatch(t *testing.T) {
	open := map[string]any{"mode": "open"}
	n, other := runOrFail(t, keysNodeDir(t, 1, open, nil), RunOptions{}), runOrFail(t, keysNodeDir(t, 2, open, nil), RunOptions{})
	if _, err := NodeDial(context.Background(), other, n.PeerID, [][]byte{addrOfNode(t, n)}); err != nil {
		t.Fatal(err)
	}
	dhtUntil(t, "connected", func() bool { return len(NodeConns(n, other.PeerID)) == 1 })
	w := n.keys.Swap(nil)
	defer n.keys.Store(w)
	renewKeys(t, "two", nowMs(), RenewalChange{Out: [][]byte{[]byte(other.PeerID)}}, n.Setup.Keys)
	n.share.Options.Changed()
	dhtUntil(t, "closed", func() bool { return len(NodeConns(n, other.PeerID)) == 0 })
}

func TestKeyWatchRunningNode(t *testing.T) {
	ctx := context.Background()
	relay := testPkarrRelay()
	t.Cleanup(relay.Close)
	var ahead atomic.Int64
	now := func() time.Time { return time.Now().Add(time.Duration(ahead.Load())) }
	at := uint64(now().UnixMilli())
	node := func(n byte, entries map[string]any) *RunningNode {
		t.Helper()
		all := map[string]any{"mode": "open"}
		for name, v := range entries {
			all[name] = v
		}
		dir := keysNodeDir(t, n, all, nil)
		return runOrFail(t, dir, RunOptions{DialLoopback: true, Now: now, KeyTick: 50 * time.Millisecond})
	}
	a := node(1, map[string]any{"pkarr": []string{relay.URL}, "announce": []string{"/ip4/127.0.0.1/tcp/4101"}})
	b := node(2, nil)
	c := node(3, nil)
	reaches := func(n *RunningNode) bool {
		_, err := NodeConnect(ctx, n, a.PeerID, ConnectOptions{Addrs: [][]byte{addrOfNode(t, a)}})
		return err == nil
	}
	wantEqual(t, "both reach A", []bool{reaches(b), reaches(c)}, []bool{true, true})
	found := func(key string) int {
		addrs, err := FindPkarr(ctx, relay.URL, a.PeerID, [][]byte{NetKey(key)}, uint64(now().UnixMilli()), nil)
		if err != nil {
			t.Error(err)
		}
		return len(addrs)
	}
	wantEqual(t, "at the relay", []int{found("one"), found("two")}, []int{1, 0})
	ring := watchRenewed(t, CreateKeyRing("one"), "two", at, RenewalChange{Fast: true, Out: [][]byte{peerOf(3)}})
	for _, n := range []*RunningNode{a, b} {
		watchReplace(t, n, ring)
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
			KeysChanged(n.keys.Load())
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

// The same for a peer this node dials: it hears of the exclusion before the other side has answered.
func TestKeyWatchExcludedWhileDialing(t *testing.T) {
	dir := keysNodeDir(t, 1, nil, nil)
	n := runOrFail(t, dir, RunOptions{KeyTick: 20 * time.Millisecond})
	other := PeerID(peerOf(2))
	ln, err := net.Listen("tcp4", "127.0.0.1:0")
	if err != nil {
		t.Fatal(err)
	}
	defer ln.Close()
	opened := make(chan *SecureConn, 1)
	go func() {
		defer close(opened)
		c, err := ln.Accept()
		if err != nil {
			return
		}
		// the node has checked the peer already; now it learns of the exclusion
		watchReplace(t, n, watchRenewed(t, CreateKeyRing("one"), "two", nowMs(), RenewalChange{Out: [][]byte{[]byte(other)}}))
		dhtUntil(t, "the node knows it", func() bool { return IsExcluded(NodeRing(n.Setup.Keys), []byte(other)) })
		if sc, err := AcceptHello(c, AcceptConfig{Handshake: keysWithout(2, "one"), FailureDelay: -1}, Hello{ManifestHash: make([]byte, 16)}, nil); err == nil {
			opened <- sc
		} else {
			t.Error("the handshake itself should come about:", err)
			c.Close()
		}
	}()
	dial := func(addr string) error {
		_, err := NodeDial(context.Background(), n, other, [][]byte{mustMA(t, addr)})
		return err
	}
	_, port, _ := net.SplitHostPort(ln.Addr().String())
	_ = dial("/ip4/127.0.0.1/tcp/" + port) // it may have failed already
	sc := <-opened
	if sc == nil {
		t.Fatal("no connection came about")
	}
	defer sc.Conn.Close()
	c := ServeRPC(sc, nil, RPCConfig{})
	defer CloseRPC(c)
	dhtUntil(t, "closed again", func() bool { return Closed(c) && len(NodeConns(n, other)) == 0 })
	if dial("/ip4/127.0.0.1/tcp/1") == nil {
		t.Error("it dials whoever is excluded")
	}
}

// Somebody replaces the file just before the node hears of something itself: both stay.
func TestKeyWatchReplacedMeanwhile(t *testing.T) {
	x := watchStart(t)
	x.w.Options.Read = func() { x.calls = append(x.calls, "read") }
	now := x.clock.ms.Load()
	x.look(t, "no file")
	watchSave(t, x.file, watchRenewed(t, CreateKeyRing("one"), "by hand", now, RenewalChange{Out: [][]byte{peerOf(5)}}))
	renewKeys(t, "from a peer", now+1, RenewalChange{Out: [][]byte{peerOf(6)}}, x.keys)
	KeysChanged(x.w)
	inFile, err := LoadKeyRing(x.file, "one")
	if err != nil {
		t.Fatal(err)
	}
	for _, r := range []*KeyRing{NodeRing(x.keys), inFile} {
		wantEqual(t, "both are excluded", []bool{IsExcluded(r, peerOf(5)), IsExcluded(r, peerOf(6))}, []bool{true, true})
	}
	wantEqual(t, "the peers hear of the one from the file, too", x.calls, []string{"changed", "changed", "read"})
	// half copied at this moment: it is not replaced yet, only if it stays like that
	whole, err := os.ReadFile(x.file)
	if err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(x.file, whole[:40], 0o600); err != nil {
		t.Fatal(err)
	}
	renewKeys(t, "one more", now+2, RenewalChange{}, x.keys)
	KeysChanged(x.w)
	left, _ := os.ReadFile(x.file)
	wantEqual(t, "half copied", left, whole[:40])
	KeyWatchTick(x.w)
	x.inFile(t, "it stayed like that")
	wantEqual(t, "keys", len(x.accept()), 4)
}

// A file that excludes whoever signed what the ring says has the last word, but not over the roots of the
// settings.
func TestMergeKeyRingLastWord(t *testing.T) {
	now := nowMs()
	root, thief := shareRoot(t, 90).ID, shareRoot(t, 91)
	from := watchRenewed(t, CreateKeyRing("one"), "good", now, RenewalChange{Out: [][]byte{thief.ID}})
	evil := shareRenewed(t, CreateKeyRing("one"), "evil", RenewalSigner{Root: thief}, RenewalChange{Out: [][]byte{root}}, now)
	ring := copyRing(evil)
	wantEqual(t, "something new", MergeKeyRing(ring, from, now, nil), true)
	wantEqual(t, "the thief is out", []any{RingAt(ring, now).Accept, IsExcluded(ring, thief.ID), IsExcluded(ring, root)}, []any{[]string{"good", "one"}, true, false})
	kept := copyRing(from)
	wantEqual(t, "the file of the thief", MergeKeyRing(kept, evil, now, [][]byte{root}), false)
	wantEqual(t, "the root stays", RingAt(kept, now).Accept, []string{"good", "one"})
}

// Whom somebody has excluded whom the file excludes stays out, but nobody who has signed what the file says.
func TestMergeKeyRingLeft(t *testing.T) {
	now := nowMs()
	root, thief, two := shareRoot(t, 90).ID, shareRoot(t, 91), shareRoot(t, 92)
	ring := shareRenewed(t, CreateKeyRing("one"), "honest", RenewalSigner{Root: two}, RenewalChange{Out: outIDs(6)}, now)
	ring = shareRenewed(t, ring, "evil", RenewalSigner{Root: thief}, RenewalChange{Out: append(outIDs(5), root, two.ID)}, now+1)
	from := watchRenewed(t, CreateKeyRing("one"), "good", now, RenewalChange{Out: [][]byte{thief.ID}})
	wantEqual(t, "something new", MergeKeyRing(ring, from, now+2, nil), true)
	var out []bool
	for _, id := range [][]byte{root, two.ID, thief.ID, peerOf(5), peerOf(6)} {
		out = append(out, IsExcluded(ring, id))
	}
	wantEqual(t, "who is out", out, []bool{false, true, true, true, true})
	wantEqual(t, "keys", RingAt(ring, now).Accept, []string{"good", "one"})
	whole := mustEncodeRing(t, ring)
	wantEqual(t, "the same file once more", MergeKeyRing(ring, from, now+2, nil), false)
	wantEqual(t, "the ring itself", MergeKeyRing(ring, copyRing(ring), now+2, nil), false)
	wantEqual(t, "one without renewals", MergeKeyRing(ring, CreateKeyRing("one"), now+2, nil), false)
	wantEqual(t, "nothing changed", mustEncodeRing(t, ring), whole)
}

// A file that excludes somebody and readmits them later does not take their word away.
func TestMergeKeyRingReadmitted(t *testing.T) {
	now := nowMs()
	two := shareRoot(t, 92)
	ring := shareRenewed(t, CreateKeyRing("one"), "two", RenewalSigner{Root: two}, RenewalChange{Out: outIDs(5)}, now)
	once := watchRenewed(t, CreateKeyRing("one"), "out", now, RenewalChange{Out: [][]byte{two.ID}})
	from := watchRenewed(t, once, "back", now+1, RenewalChange{Back: [][]byte{two.ID}})
	if len(from.Renewals) == 1 { // the first one stays too: it still says something
		from.Renewals = append(from.Renewals, once.Renewals...)
	}
	wantEqual(t, "something new", MergeKeyRing(ring, from, now+1, nil), true)
	wantEqual(t, "the word of the readmitted one", []bool{IsExcluded(ring, two.ID), IsExcluded(ring, peerOf(5))}, []bool{false, true})
}
