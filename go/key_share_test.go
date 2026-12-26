package alligator

// The handover of a new network key between running nodes (SPEC 2.6, PLANUNG GS13): who gets it,
// whose renewals count, and what an attacker does not get. Same cases in js/src/key-share.test.ts and
// rust/tests/key_share.rs.

import (
	"context"
	"encoding/hex"
	"fmt"
	"io"
	"iter"
	"os"
	"path/filepath"
	"slices"
	"strings"
	"sync/atomic"
	"testing"
	"time"
)

func shareRoot(t *testing.T, b byte) *RootKey {
	t.Helper()
	r, err := NewRootKey(seedOf(b), ProfileClassic)
	if err != nil {
		t.Fatal(err)
	}
	return r
}

// shareSelf signs as this peer, with a token or without one.
func shareSelf(t *testing.T, b byte, token *TokenBundle) RenewalSigner {
	t.Helper()
	id, err := NewIdentity(seedOf(b), ProfileClassic)
	if err != nil {
		t.Fatal(err)
	}
	return RenewalSigner{Identity: &id, Token: token}
}

// shareDir is the folder of a node with the key "one"; without roots in extra it trusts the root 90.
func shareDir(t *testing.T, b byte, extra map[string]any) string {
	t.Helper()
	entries := map[string]any{"roots": []string{RootIDText(shareRoot(t, 90).ID)}, "limits": map[string]any{"datalogTimeMs": 1000}}
	for name, v := range extra {
		entries[name] = v
	}
	return keysNodeDir(t, b, entries, nil)
}

// shareGrant is a token of the root for the peer: a right until this time, and more code.
func shareGrant(t *testing.T, root, peer byte, right string, until time.Time, more string) *TokenBundle {
	t.Helper()
	b, err := IssueTokenCode(shareRoot(t, root), fmt.Sprintf("holder(hex:%x); right(%q); check if time($t), $t < %s; %s",
		peerOf(peer), right, until.UTC().Format(time.RFC3339), more))
	if err != nil {
		t.Fatal(err)
	}
	return &b
}

func inHours(n int) time.Time { return time.Now().Add(time.Duration(n) * time.Hour) }

func shareHold(t *testing.T, dir string, b *TokenBundle) {
	t.Helper()
	if err := saveHeld(filepath.Join(dir, "held"), *b); err != nil {
		t.Fatal(err)
	}
}

// shareRenewed is the ring renewed once more; the key, the signer and the time as given.
func shareRenewed(t *testing.T, from *KeyRing, key string, s RenewalSigner, c RenewalChange, now uint64) *KeyRing {
	t.Helper()
	r := copyRing(from)
	e, _ := mustMakeRenewal(t, r, s, now, c, key)
	if got := TakeRenewal(r, e, []string{key}, now, anySigner); got != "ok" {
		t.Fatal(got)
	}
	return r
}

func sharePut(t *testing.T, dir string, r *KeyRing) {
	t.Helper()
	watchSave(t, filepath.Join(dir, RenewalsFile), r)
}

func shareHas(dir string) bool {
	_, err := os.Stat(filepath.Join(dir, RenewalsFile))
	return err == nil
}

// shareKeysOf are the keys the file of a running node names, newest first.
func shareKeysOf(t *testing.T, n *RunningNode) []string {
	t.Helper()
	return RingAt(watchRead(t, n), nowMs()).Accept
}

// shareQuiet is long enough for a comparison that must not hand over anything.
func shareQuiet() { time.Sleep(300 * time.Millisecond) }

func shareStart(t *testing.T, dir string, now func() time.Time) *RunningNode {
	t.Helper()
	return runOrFail(t, dir, RunOptions{KeyTick: 20 * time.Millisecond, Now: now})
}

func tryShareDial(t *testing.T, from, to *RunningNode) (*RPCConn, error) {
	t.Helper()
	return NodeDial(context.Background(), from, to.PeerID, [][]byte{addrOfNode(t, to)})
}

func shareDial(t *testing.T, from, to *RunningNode) *RPCConn {
	t.Helper()
	c, err := tryShareDial(t, from, to)
	if err != nil {
		t.Fatal(err)
	}
	return c
}

// shareAsk calls the method by hand: what comes back first, and the items after send.
func shareAsk(c *RPCConn, ids []any, send ...any) (want any, items []any, err error) {
	ctx, cancel := context.WithTimeout(context.Background(), 10*time.Second)
	defer cancel()
	st, err := OpenStreamName(ctx, c, KeySync, []any{ids})
	if err != nil {
		return nil, nil, err
	}
	want, err = StreamRecv(ctx, st)
	if err == io.EOF {
		_, err = StreamResult(ctx, st)
		return nil, nil, err
	}
	if err != nil {
		return nil, nil, err
	}
	for _, x := range send {
		_ = StreamSend(ctx, st, x) // a call that has ended says so below
	}
	_ = StreamCloseSend(st)
	for {
		v, err := StreamRecv(ctx, st)
		if err == io.EOF {
			break
		}
		if err != nil {
			return want, items, err
		}
		items = append(items, v)
	}
	_, err = StreamResult(ctx, st)
	return want, items, err
}

func shareItem(e RenewalEntry, keys ...any) any {
	return []any{RenewalEntryValue(e), append([]any{}, keys...), []any{}}
}

func TestKeyShareReachesEverybody(t *testing.T) {
	root := RenewalSigner{Root: shareRoot(t, 90)}
	s, c, d := shareDir(t, 1, nil), shareDir(t, 2, nil), shareDir(t, 3, nil)
	shareHold(t, c, shareGrant(t, 90, 2, "echo", inHours(1), ""))
	shareHold(t, d, shareGrant(t, 90, 3, "echo", inHours(1), ""))
	server, client, second := shareStart(t, s, nil), shareStart(t, c, nil), shareStart(t, d, nil)
	shareDial(t, client, server)
	shareDial(t, second, server)
	watchReplace(t, server, shareRenewed(t, CreateKeyRing("one"), "two", root, RenewalChange{}, nowMs()))
	// over open connections, also from a server to its client
	dhtUntil(t, "both have it", func() bool { return len(shareKeysOf(t, client)) == 2 && len(shareKeysOf(t, second)) == 2 })
	for _, n := range []*RunningNode{client, second} {
		wantEqual(t, "keys", shareKeysOf(t, n), []string{"two", "one"})
	}
	// and the next one, which excludes the second: it is cut off and hears nothing more
	watchReplace(t, server, shareRenewed(t, watchRead(t, server), "three", root, RenewalChange{Out: [][]byte{peerOf(3)}}, nowMs()))
	dhtUntil(t, "the first has it", func() bool { return shareKeysOf(t, client)[0] == "three" })
	dhtUntil(t, "the second is gone", func() bool { return len(NodeConns(server, storesPeer(3))) == 0 })
	wantEqual(t, "keys of the second", shareKeysOf(t, second), []string{"two", "one"})
	wantEqual(t, "the first knows the exclusion", IsExcluded(watchRead(t, client), peerOf(3)), true)
	if _, err := tryShareDial(t, second, server); err == nil {
		t.Error("the second still gets in")
	}
}

func TestKeyShareAwayForLong(t *testing.T) {
	s, c := shareDir(t, 1, nil), shareDir(t, 2, nil)
	at := nowMs() - durationMs(RenewalSpread) - 80*watchDay
	sharePut(t, s, shareRenewed(t, CreateKeyRing("one"), "two", RenewalSigner{Root: shareRoot(t, 90)}, RenewalChange{}, at))
	shareHold(t, c, shareGrant(t, 90, 2, "echo", inHours(1), ""))
	server, client := shareStart(t, s, nil), shareStart(t, c, nil)
	shareDial(t, client, server) // 80 days after the switch, with the old key
	dhtUntil(t, "it has the new key", func() bool { return shareHas(c) })
	wantEqual(t, "active", RingAt(watchRead(t, client), nowMs()).Active, "two")
}

// Whoever shows no valid token gets no key: none, expired, revoked over an open connection.
func TestKeyShareNoValidToken(t *testing.T) {
	s := shareDir(t, 1, map[string]any{"mode": "open"})
	var ahead atomic.Int64
	server := shareStart(t, s, func() time.Time { return time.Now().Add(time.Duration(ahead.Load())) })
	dirs := []string{shareDir(t, 2, nil), shareDir(t, 3, nil), shareDir(t, 4, nil)}
	revoked := shareGrant(t, 90, 3, "echo", inHours(1), "")
	shareHold(t, dirs[1], revoked)
	shareHold(t, dirs[2], shareGrant(t, 90, 4, "echo", inHours(1), ""))
	var conns []*RPCConn
	for _, dir := range dirs {
		conns = append(conns, shareDial(t, shareStart(t, dir, nil), server))
	}
	for b := byte(3); b <= 4; b++ { // the server has checked what they show
		dhtUntil(t, "the server has the connection", func() bool { return len(NodeConns(server, storesPeer(b))) == 1 })
		select {
		case <-HelloTokens(NodeConns(server, storesPeer(b))[0]):
		case <-time.After(10 * time.Second):
			t.Fatal("no tokens shown")
		}
	}
	// the token of the second is revoked, that of the third runs out; the connections stay open
	Revoke(server.Setup.Authorizer, [][]byte{revocationIDOf(t, revoked.Token)})
	ahead.Store(int64(2 * time.Hour))
	watchReplace(t, server, shareRenewed(t, CreateKeyRing("one"), "two", RenewalSigner{Root: shareRoot(t, 90)}, RenewalChange{}, nowMs()+2*3_600_000))
	dhtUntil(t, "the server has it", func() bool { return len(NodeRing(server.Setup.Keys).Renewals) == 1 })
	shareQuiet()
	for i, c := range conns {
		if Closed(c) {
			t.Errorf("node %d: closed", i)
			continue
		}
		if want, _, err := shareAsk(c, []any{}); codeOfErr(err) != CodeForbidden || want != nil {
			t.Errorf("node %d: %v, %v", i, want, err)
		}
		// an ID the server does not know makes it ask for that renewal: the refusal comes all the same
		if _, items, err := shareAsk(c, []any{make([]byte, 16)}); codeOfErr(err) != CodeForbidden || len(items) != 0 {
			t.Errorf("node %d, with an unknown ID: %d items, %v", i, len(items), err)
		}
		if shareHas(dirs[i]) {
			t.Errorf("node %d has the key", i)
		}
	}
}

// A token only for one port forwarding is a valid one too.
func TestKeyShareTokenForOneForwarding(t *testing.T) {
	s := shareDir(t, 1, map[string]any{"forward": map[string]any{"ssh": "127.0.0.1:22"}})
	c := shareDir(t, 2, nil)
	sharePut(t, s, shareRenewed(t, CreateKeyRing("one"), "two", RenewalSigner{Root: shareRoot(t, 90)}, RenewalChange{}, nowMs()))
	shareHold(t, c, shareGrant(t, 90, 2, "node.forward.open", inHours(1), `check if method("node.forward.open"), arg(0, "ssh");`))
	server, client := shareStart(t, s, nil), shareStart(t, c, nil)
	shareDial(t, client, server)
	dhtUntil(t, "it has the new key", func() bool { return shareHas(c) })
}

// A renewal without the right to it is refused, with a token for it accepted and passed on.
func TestKeyShareRightToRenew(t *testing.T) {
	s := shareDir(t, 1, nil)
	c := shareDir(t, 2, map[string]any{"peers": map[string]any{"server": PeerIDText(storesPeer(1))}})
	d := shareDir(t, 3, nil)
	shareHold(t, c, shareGrant(t, 90, 2, "echo", inHours(1), ""))
	shareHold(t, d, shareGrant(t, 90, 3, "echo", inHours(1), ""))
	server, client, third := shareStart(t, s, nil), shareStart(t, c, nil), shareStart(t, d, nil)
	conn := shareDial(t, client, server)
	shareDial(t, third, server)
	for _, x := range []struct {
		what   string
		signer RenewalSigner
	}{
		{"an unknown root", RenewalSigner{Root: shareRoot(t, 91)}},
		{"a peer without a token", shareSelf(t, 2, nil)},
		{"a token without the right", shareSelf(t, 2, shareGrant(t, 90, 2, "echo", inHours(1), ""))},
		{"the token of another peer", shareSelf(t, 2, shareGrant(t, 90, 4, KeyRenewRight, inHours(1), ""))},
		{"a token of an unknown root", shareSelf(t, 2, shareGrant(t, 91, 2, KeyRenewRight, inHours(1), ""))},
		{"an expired token", shareSelf(t, 2, shareGrant(t, 90, 2, KeyRenewRight, inHours(-1), ""))},
	} {
		e, _ := mustMakeRenewal(t, CreateKeyRing("one"), x.signer, nowMs(), RenewalChange{}, "evil")
		want, items, err := shareAsk(conn, []any{RenewalID(e.Note)}, shareItem(e, "evil"))
		if list, _ := want.([]any); err != nil || len(list) != 1 || len(items) != 0 {
			t.Errorf("%s: wants %d, sends %d, %v", x.what, len(list), len(items), err)
		}
		if shareHas(s) || len(NodeRing(server.Setup.Keys).Renewals) != 0 {
			t.Errorf("%s: accepted", x.what)
		}
	}
	// the right one, but the token next to it is another one or missing: the signature covers it
	signer := shareSelf(t, 2, shareGrant(t, 90, 2, KeyRenewRight, inHours(1), ""))
	mine, _ := mustMakeRenewal(t, CreateKeyRing("one"), signer, nowMs(), RenewalChange{}, "two")
	for what, token := range map[string]*TokenBundle{"another token": shareGrant(t, 90, 2, KeyRenewRight, inHours(2), ""), "no token": nil} {
		e := RenewalEntry{Note: mine.Note, Token: token}
		if _, _, err := shareAsk(conn, []any{RenewalID(e.Note)}, shareItem(e, "two")); codeOfErr(err) != CodeBadRequest {
			t.Errorf("%s: %v", what, err)
		}
	}
	wantEqual(t, "anything taken over", shareHas(s) || len(NodeRing(server.Setup.Keys).Renewals) > 0, false)
	// the right, and the server is named in the settings of the client: it gets the key from there
	watchReplace(t, client, shareRenewed(t, CreateKeyRing("one"), "two", signer, RenewalChange{}, nowMs()))
	dhtUntil(t, "the third has it, from the server", func() bool { return shareHas(d) })
	wantEqual(t, "keys of the third", shareKeysOf(t, third), []string{"two", "one"})
}

// A client hands its key only to a server its settings name.
func TestKeyShareUnnamedServer(t *testing.T) {
	s, c := shareDir(t, 1, nil), shareDir(t, 2, nil)
	shareHold(t, c, shareGrant(t, 90, 2, "echo", inHours(1), ""))
	sharePut(t, c, shareRenewed(t, CreateKeyRing("one"), "two", RenewalSigner{Root: shareRoot(t, 90)}, RenewalChange{}, nowMs()))
	server, client := shareStart(t, s, nil), shareStart(t, c, nil)
	shareDial(t, client, server)
	shareQuiet()
	wantEqual(t, "the server has the key", shareHas(s) || len(NodeRing(server.Setup.Keys).Renewals) > 0, false)
}

// A changed renewal, a wrong or missing key, another network and a flood of calls.
func TestKeyShareNonsense(t *testing.T) {
	root := RenewalSigner{Root: shareRoot(t, 90)}
	s, c := shareDir(t, 1, nil), shareDir(t, 2, nil)
	shareHold(t, c, shareGrant(t, 90, 2, "echo", inHours(1), ""))
	server, client := shareStart(t, s, nil), shareStart(t, c, nil)
	conn := shareDial(t, client, server)
	e, _ := mustMakeRenewal(t, CreateKeyRing("one"), root, nowMs(), RenewalChange{}, "two")
	ids := []any{RenewalID(e.Note)}
	changed := e
	changed.Note = slices.Clone(e.Note)
	changed.Note[len(changed.Note)-1] ^= 1
	refused := func(what string, code uint64, ids []any, send ...any) {
		t.Helper()
		if _, _, err := shareAsk(conn, ids, send...); codeOfErr(err) != code {
			t.Errorf("%s: %v", what, err)
		}
	}
	ignored := func(what string, ids []any, send ...any) {
		t.Helper()
		if _, items, err := shareAsk(conn, ids, send...); err != nil || len(items) != 0 {
			t.Errorf("%s: %d items, %v", what, len(items), err)
		}
	}
	refused("changed", CodeBadRequest, ids, shareItem(changed, "two"))
	refused("no renewal", CodeBadRequest, ids, []any{"nothing"})
	refused("more than the callee has asked for", CodeBadRequest, ids, shareItem(e), shareItem(e))
	refused("a key longer than node.json allows", CodeBadRequest, ids, shareItem(e, strings.Repeat("x", 257)))
	refused("an empty key", CodeBadRequest, ids, shareItem(e, ""))
	ignored("the longest key, but a wrong one", ids, shareItem(e, strings.Repeat("x", 256)))
	ignored("without its key", ids, shareItem(e))
	ignored("with a wrong key", ids, shareItem(e, "three"))
	foreign, _ := mustMakeRenewal(t, CreateKeyRing("their key"), root, nowMs(), RenewalChange{}, "theirs")
	ignored("of another network", []any{RenewalID(foreign.Note)}, shareItem(foreign, "theirs"))
	future, _ := mustMakeRenewal(t, CreateKeyRing("one"), root, nowMs()+watchDay, RenewalChange{}, "two")
	ignored("from the future", []any{RenewalID(future.Note)}, shareItem(future, "two"))
	wantEqual(t, "anything taken over", shareHas(s) || len(NodeRing(server.Setup.Keys).Renewals) > 0, false)
	refused("a wrong ID", CodeBadRequest, []any{make([]byte, 15)})
	for range KeySyncPerMinute {
		_, _, _ = shareAsk(conn, []any{})
	}
	refused("a flood", CodeTooMany, []any{})
}

// Both halves of a split network have renewed: afterwards both have the same.
func TestKeyShareSplitNetwork(t *testing.T) {
	root := RenewalSigner{Root: shareRoot(t, 90)}
	names := func(b byte) map[string]any {
		return map[string]any{"peers": map[string]any{"other": PeerIDText(storesPeer(b))}}
	}
	a, b := shareDir(t, 1, names(2)), shareDir(t, 2, names(1))
	shareHold(t, b, shareGrant(t, 90, 2, "echo", inHours(1), ""))
	sharePut(t, a, shareRenewed(t, CreateKeyRing("one"), "two", root, RenewalChange{Out: [][]byte{peerOf(8)}}, nowMs()-5000))
	sharePut(t, b, shareRenewed(t, CreateKeyRing("one"), "three", root, RenewalChange{Out: [][]byte{peerOf(9)}}, nowMs()-3000))
	server, client := shareStart(t, a, nil), shareStart(t, b, nil)
	shareDial(t, client, server)
	dhtUntil(t, "both have both", func() bool { return len(watchRead(t, server).Renewals) == 2 && len(watchRead(t, client).Renewals) == 2 })
	for _, n := range []*RunningNode{server, client} {
		wantEqual(t, "keys", shareKeysOf(t, n), []string{"three", "two", "one"})
		wantEqual(t, "both exclusions", []bool{IsExcluded(watchRead(t, n), peerOf(8)), IsExcluded(watchRead(t, n), peerOf(9))}, []bool{true, true})
	}
}

// shareTrust are the rules of a node that is not running.
func shareTrust(t *testing.T, dir string) *KeyTrust {
	t.Helper()
	loaded, err := LoadNodeConfig(filepath.Join(dir, "node.json"))
	if err != nil {
		t.Fatal(err)
	}
	n, err := NodeFromConfig(loaded, time.Now())
	if err != nil {
		t.Fatal(err)
	}
	own, err := OwnRootOf(n)
	if err != nil {
		t.Fatal(err)
	}
	return &KeyTrust{Setup: n, OwnRoot: own, Named: map[string]bool{}, Calls: func() []CallFacts { return nil }}
}

// shareTakes: does the node accept a renewal of the signer that from (0: nobody) brings?
func shareTakes(t *testing.T, k *KeyTrust, s RenewalSigner, from byte, c RenewalChange) bool {
	t.Helper()
	e, key := mustMakeRenewal(t, CreateKeyRing("one"), s, nowMs(), c, "two")
	var by PeerID
	if from != 0 {
		by = storesPeer(from)
	}
	k.Setup.mu.Lock()
	defer k.Setup.mu.Unlock()
	return TakeRenewal(CreateKeyRing("one"), e, []string{key}, nowMs(), func(r Renewal, x RenewalEntry) (RenewalTrust, bool) {
		return trustsRenewal(k, NodeRing(k.Setup.Keys), by, r, x, nil)
	}) == "ok"
}

func shareRole(k *KeyTrust, at time.Time) KeyRole {
	k.Setup.mu.Lock()
	defer k.Setup.mu.Unlock()
	role, _ := keyRole(k, at)
	return role
}

func shareMay(k *KeyTrust, peers ...byte) []bool {
	out := make([]bool, len(peers))
	for i, b := range peers {
		out[i] = MayHaveKeys(k, storesPeer(b))
	}
	return out
}

// deviceSigner signs with the invitation root of the device b.
func deviceSigner(t *testing.T, b byte) RenewalSigner {
	return RenewalSigner{Root: shareRoot(t, b+100)}
}

func shareDevice(t *testing.T, b byte, lost bool) OwnDevice {
	return OwnDevice{Peer: peerOf(b), RootID: shareRoot(t, b+100).ID, Lost: lost}
}

func shareDevices(t *testing.T, dir string, devices ...OwnDevice) string {
	t.Helper()
	if err := saveInviteDevices(dir, InviteDevices{Devices: devices}); err != nil {
		t.Fatal(err)
	}
	return dir
}

var familyInvites = map[string]any{"roots": []string{}, "invite": map[string]any{"groups": []string{"family"}}}

// Own devices and a lost one: whose renewal counts, who gets the key.
func TestKeyTrustDevices(t *testing.T) {
	k := shareTrust(t, shareDevices(t, shareDir(t, 1, familyInvites), shareDevice(t, 2, false), shareDevice(t, 3, true)))
	root := RenewalSigner{Root: shareRoot(t, 90)}
	for _, x := range []struct {
		what   string
		signer RenewalSigner
		from   byte
		want   bool
	}{
		{"itself", shareSelf(t, 1, nil), 9, true},
		{"its invitation root", RenewalSigner{Root: k.Setup.InviteRoot}, 9, true},
		{"a device, whoever brings it", shareSelf(t, 2, nil), 9, true},
		{"the invitation root of a device", deviceSigner(t, 2), 9, true},
		{"whatever a device has accepted", root, 2, true},
		{"a stranger brings it", root, 9, false},
		{"the lost device, from the other", shareSelf(t, 3, nil), 2, false},
		{"the lost device, from itself", shareSelf(t, 3, nil), 3, false},
		{"the lost device, from a stranger", shareSelf(t, 3, nil), 9, false},
		{"its root, from the other", deviceSigner(t, 3), 2, false},
		{"its root, from itself", deviceSigner(t, 3), 3, false},
		{"its root, from a stranger", deviceSigner(t, 3), 9, false},
	} {
		wantEqual(t, x.what, shareTakes(t, k, x.signer, x.from, RenewalChange{}), x.want)
	}
	wantEqual(t, "who may have the keys", shareMay(k, 1, 2, 3, 9), []bool{false, true, false, false})
	wantEqual(t, "role", shareRole(k, time.Now()), KeyLeads)
	// a list that cannot be read may name anybody as lost: until it can be, nobody gets the key
	k.Named[hex.EncodeToString(peerOf(9))] = true
	wantEqual(t, "named in node.json", shareMay(k, 9), []bool{true})
	list := filepath.Join(filepath.Dir(k.Setup.Path), InviteDir, InviteDevicesFile)
	if err := os.WriteFile(list, []byte("broken"), 0o600); err != nil {
		t.Fatal(err)
	}
	wantEqual(t, "with a broken list", shareMay(k, 2, 9), []bool{false, false})
	wantEqual(t, "the lost device, with a broken list", shareTakes(t, k, shareSelf(t, 3, nil), 3, RenewalChange{}), false)
	wantEqual(t, "itself, with a broken list", shareTakes(t, k, shareSelf(t, 1, nil), 1, RenewalChange{}), false)
	wantEqual(t, "without invitations", shareRole(shareTrust(t, shareDir(t, 4, map[string]any{"roots": []string{}})), time.Now()), KeyAlone)
}

// A guest follows the node through which it came, not another one that invited it later.
func TestKeyTrustGuest(t *testing.T) {
	dir := shareDevices(t, shareDir(t, 5, familyInvites), shareDevice(t, 6, false))
	if err := SaveKeyTodo(dir, KeyTodo{Guest: true}); err != nil {
		t.Fatal(err)
	}
	first := shareTrust(t, dir)
	invited := func(root, from byte, key bool) {
		t.Helper()
		b := shareGrant(t, root, 5, "echo", inHours(1), "")
		if _, err := keepInviteToken(first.Setup, shareRoot(t, root).ID, *b, heldFrom{Peer: storesPeer(from), At: 1,
			Devices: []PeerID{storesPeer(from + 1), storesPeer(from + 2)}, Lost: []PeerID{storesPeer(from + 2)}, Key: key}); err != nil {
			t.Fatal(err)
		}
	}
	invited(91, 11, true)
	invited(90, 21, false)
	k := shareTrust(t, dir)
	for _, x := range []struct {
		what   string
		signer RenewalSigner
		from   byte
		out    []byte
		want   bool
	}{
		{"the inviting node", shareSelf(t, 11, nil), 11, nil, true},
		{"signed by it, a stranger brings it", shareSelf(t, 11, nil), 9, nil, true},
		{"signed with its invitation root", RenewalSigner{Root: shareRoot(t, 91)}, 9, nil, true},
		{"whatever a device of the inviting node has accepted", deviceSigner(t, 9), 12, nil, true},
		{"the lost device of it has signed", shareSelf(t, 13, nil), 11, nil, false},
		{"the lost device of it brings it", deviceSigner(t, 9), 13, nil, false},
		// the other one let it in too, but it does not decide about the network
		{"the other one", shareSelf(t, 21, nil), 21, nil, false},
		{"the other one, from its device", shareSelf(t, 21, nil), 22, nil, false},
		{"the other one, from a stranger", shareSelf(t, 21, nil), 9, nil, false},
		{"the root of the other one", RenewalSigner{Root: shareRoot(t, 90)}, 21, nil, false},
		// nobody else excludes this node or its devices
		{"this node excluded", shareSelf(t, 11, nil), 11, peerOf(5), false},
		{"its device excluded", shareSelf(t, 11, nil), 11, peerOf(6), false},
		{"somebody else excluded", shareSelf(t, 11, nil), 11, peerOf(7), true},
	} {
		c := RenewalChange{}
		if x.out != nil {
			c.Out = [][]byte{x.out}
		}
		wantEqual(t, x.what, shareTakes(t, k, x.signer, x.from, c), x.want)
	}
	wantEqual(t, "who may have the keys", shareMay(k, 11, 12, 13, 21, 6, 9), []bool{true, true, false, true, true, false})
	wantEqual(t, "role", shareRole(k, time.Now()), KeyFollows)
	k.Setup.mu.Lock()
	defer k.Setup.mu.Unlock()
	for b, want := range map[byte]bool{12: true, 21: false} {
		if got, err := followsInviter(k.Setup, storesPeer(b)); err != nil || got != want {
			t.Errorf("follows %d: %v %v", b, got, err)
		}
	}
}

// With a root of the network neither devices nor inviting nodes count, only it and its tokens.
func TestKeyTrustRoots(t *testing.T) {
	root := RenewalSigner{Root: shareRoot(t, 90)}
	strict := shareTrust(t, shareDir(t, 6, nil))
	wantEqual(t, "the root", shareTakes(t, strict, root, 9, RenewalChange{}), true)
	wantEqual(t, "the node itself", shareTakes(t, strict, shareSelf(t, 6, nil), 9, RenewalChange{}), false)
	wantEqual(t, "role", shareRole(strict, time.Now()), KeyRight)
	token := shareGrant(t, 90, 8, KeyRenewRight, inHours(1), "")
	signer := shareSelf(t, 8, token)
	wantEqual(t, "a token for it", shareTakes(t, strict, signer, 9, RenewalChange{}), true)
	scoped := shareTrust(t, shareDir(t, 7, map[string]any{"roots": []any{map[string]any{"id": RootIDText(root.Root.ID), "scope": map[string]any{"prefixes": []string{"node."}}}}}))
	wantEqual(t, "a root with a scope", shareTakes(t, scoped, root, 9, RenewalChange{}), false)
	wantEqual(t, "a token of it", shareTakes(t, scoped, signer, 9, RenewalChange{}), false)
	dir := shareDir(t, 8, nil)
	shareHold(t, dir, token)
	wantEqual(t, "with the token", shareRole(shareTrust(t, dir), time.Now()), KeyLeads)
	wantEqual(t, "not any more when the token has run out", shareRole(shareTrust(t, dir), inHours(2)), KeyRight)
	// whoever is excluded signs nothing any more, whatever time the renewal names
	keys := strict.Setup.Keys
	renewed := shareRenewed(t, CreateKeyRing("one"), "two", root, RenewalChange{Out: [][]byte{peerOf(8)}}, nowMs())
	ChangeRing(keys, func(r *KeyRing) { *r = *renewed })
	back, _ := mustMakeRenewal(t, CreateKeyRing("one"), signer, nowMs()-5000, RenewalChange{Back: [][]byte{peerOf(8)}}, "evil")
	strict.Setup.mu.Lock()
	defer strict.Setup.mu.Unlock()
	ChangeRing(keys, func(r *KeyRing) {
		wantEqual(t, "the excluded one", TakeRenewal(r, back, []string{"evil"}, nowMs(), func(x Renewal, e RenewalEntry) (RenewalTrust, bool) {
			return trustsRenewal(strict, r, "", x, e, nil)
		}), "signer")
	})
}

// A caller without a node learns the new key from the node it calls, and only with a valid token.
func TestLearnKeys(t *testing.T) {
	ctx := context.Background()
	root := RenewalSigner{Root: shareRoot(t, 90)}
	s := shareDir(t, 1, map[string]any{"limits": map[string]any{"datalogTimeMs": 1000, "admissionS": 1}})
	sharePut(t, s, shareRenewed(t, CreateKeyRing("one"), "two", root, RenewalChange{Out: [][]byte{peerOf(5)}}, nowMs()-durationMs(RenewalSpread)-watchDay))
	server := shareStart(t, s, nil)
	call := func(to *RunningNode, b byte, appKey string, tokens ...TokenBundle) *RPCConn {
		t.Helper()
		cfg := HandshakeConfig{Profile: ProfileClassic, AppKey: appKey, Seed: seedOf(b), Remote: to.PeerID}
		sc, err := DialHello(ctx, "tcp", to.Addresses[0], cfg, Hello{TokenRefs: TokenRefsOf(tokens)})
		if err != nil {
			t.Fatal(err)
		}
		c := ServeRPC(sc, nil, RPCConfig{Tokens: tokens})
		t.Cleanup(func() { CloseRPC(c) })
		return c
	}
	learn := func(what string, c *RPCConn, ring *KeyRing, want bool) {
		t.Helper()
		if news, err := LearnKeys(ctx, c, ring, nowMs()); err != nil || news != want {
			t.Errorf("%s: %v %v", what, news, err)
		}
	}
	token := *shareGrant(t, 90, 2, "echo", inHours(1), "")
	ring := CreateKeyRing("one")
	learn("with a token", call(server, 2, "one", token), ring, true)
	wantEqual(t, "active", RingAt(ring, nowMs()).Active, "two")
	c := call(server, 2, "two", token)
	learn("nothing new", c, ring, false)
	// what only the caller knows stays with it
	learn("more than the node", c, shareRenewed(t, ring, "three", root, RenewalChange{}, nowMs()), false)
	wantEqual(t, "keys of the node", shareKeysOf(t, server), []string{"two", "one"})
	// no valid token: nothing, and the ring stays as it is
	without := CreateKeyRing("one")
	for what, tokens := range map[string][]TokenBundle{
		"no token":      nil,
		"expired":       {*shareGrant(t, 90, 3, "echo", inHours(-1), "")},
		"another root":  {*shareGrant(t, 91, 3, "echo", inHours(1), "")},
		"another's own": {token},
	} {
		if news, err := LearnKeys(ctx, call(server, 3, "one", tokens...), without, nowMs()); err == nil || news {
			t.Errorf("%s: %v %v", what, news, err)
		}
	}
	wantEqual(t, "renewals without a token", len(without.Renewals), 0)
	// a node that has never renewed is not even asked
	learn("never renewed", call(shareStart(t, shareDir(t, 4, nil), nil), 3, "one"), CreateKeyRing("one"), false)
}

// A renewal refused because of a wrong clock is asked for again over the same connection.
func TestKeyShareAsksAgain(t *testing.T) {
	const ahead = 6 * 60_000
	s, c := shareDir(t, 1, nil), shareDir(t, 2, nil)
	shareHold(t, c, shareGrant(t, 90, 2, "echo", inHours(1), ""))
	sharePut(t, s, shareRenewed(t, CreateKeyRing("one"), "two", RenewalSigner{Root: shareRoot(t, 90)}, RenewalChange{}, nowMs()+ahead))
	server, client := shareStart(t, s, nil), shareStart(t, c, nil)
	conn := shareDial(t, client, server)
	trust := shareTrust(t, c)
	clock := keysClockAt(nowMs())
	trust.Setup.Keys.Now = clock.now
	var changed atomic.Int32
	share := NewKeyShare(context.Background(), KeyShareOptions{Trust: trust, Conns: func() []*RPCConn { return nil }, Changed: func() { changed.Add(1) }})
	defer StopKeyShare(share)
	// what runs, and when the next comparison is due
	state := func() (running int, at time.Time, waits bool) {
		share.mu.Lock()
		defer share.mu.Unlock()
		at, waits = share.later[conn]
		return len(share.running), at, waits
	}
	SyncKeys(share, conn)
	wantEqual(t, "taken over", len(NodeRing(trust.Setup.Keys).Renewals), 0)
	_, at, waits := state()
	if wait := time.Until(at); !waits || wait > KeyAgain || wait < KeyAgain-time.Minute {
		t.Fatalf("asked again: %v, in %s", waits, wait)
	}
	KeySweep(share, time.Now())
	share.runs.Wait()
	if _, still, _ := state(); still != at {
		t.Error("asked again at once")
	}
	share.mu.Lock()
	askLater(share, conn, KeyRefused)
	share.mu.Unlock()
	if _, still, _ := state(); still != at {
		t.Error("the later time counts")
	}
	clock.ms.Add(ahead)
	KeySweep(share, at)
	share.runs.Wait()
	wantEqual(t, "changed", changed.Load(), int32(1))
	wantEqual(t, "keys", RingAt(NodeRing(trust.Setup.Keys), nowMs()).Accept, []string{"two", "one"})
	running, _, waits := state()
	wantEqual(t, "then there is peace", []any{running, waits}, []any{0, false})
}

// Something new while a comparison runs that then fails: the next one follows at once, not only after
// ten minutes.
func TestKeyShareAgainAfterError(t *testing.T) {
	trust := shareTrust(t, shareDir(t, 2, nil))
	ln := keysListen(t, keysWithout(1, "one"))
	sc, err := DialHello(context.Background(), "tcp", ln.addr, HandshakeConfig{Profile: ProfileClassic, AppKey: "one", Seed: seedOf(2), Remote: storesPeer(1)}, Hello{})
	if err != nil {
		t.Fatal(err)
	}
	theirs := <-ln.got
	if theirs.err != nil {
		t.Fatal(theirs.err)
	}
	// a peer that fails once
	var calls atomic.Int32
	runs, fail := make(chan struct{}), make(chan struct{})
	svc, err := NewService([]ServiceMethod{{Name: KeySync, ID: KeySyncID, Kind: KindDuplex, Stream: func(context.Context, Request, iter.Seq2[any, error], func(any) error) (any, error) {
		if calls.Add(1) > 1 {
			return nil, nil
		}
		close(runs)
		<-fail
		return nil, NewCallError(CodeInternal, "once")
	}}})
	if err != nil {
		t.Fatal(err)
	}
	peer := ServeRPC(theirs.sc, svc, RPCConfig{})
	defer CloseRPC(peer)
	sc.RemoteHello.Features = FeatureKeySync
	conn := ServeRPC(sc, nil, RPCConfig{})
	defer CloseRPC(conn)
	share := NewKeyShare(context.Background(), KeyShareOptions{Trust: trust, Conns: func() []*RPCConn { return []*RPCConn{conn} }, Changed: func() {}})
	defer StopKeyShare(share)
	ShareKeys(share, nil)
	<-runs
	SyncKeys(share, conn) // returns at once: one is running
	close(fail)
	share.runs.Wait()
	wantEqual(t, "comparisons", calls.Load(), int32(2))
	share.mu.Lock()
	defer share.mu.Unlock()
	wantEqual(t, "later", len(share.later), 0)
}

// In a network that has never renewed its key nothing is sent, and an older node is not asked.
func TestKeyShareNeverRenewed(t *testing.T) {
	trust := shareTrust(t, shareDir(t, 1, nil))
	n := trust.Setup
	// does MeetKeys ask a peer with these bits?
	met := func(features uint64, named ...uint64) bool {
		t.Helper()
		s := NewKeyShare(context.Background(), KeyShareOptions{Trust: trust, Conns: func() []*RPCConn { return nil }, Changed: func() {}})
		defer StopKeyShare(s)
		// a connection on which nothing ever comes: the comparison waits for the tokens of the HELLO
		c := &RPCConn{Peer: storesPeer(2), SC: &SecureConn{Initiator: len(named) == 0, RemoteHello: Hello{Features: features}}}
		if len(named) > 0 {
			c.SC.named = named[0]
		}
		MeetKeys(s, c)
		over := make(chan struct{})
		go func() {
			s.runs.Wait()
			close(over)
		}()
		for range 1000 {
			s.mu.Lock()
			asks := s.running[c] != nil
			s.mu.Unlock()
			if asks {
				return true
			}
			select {
			case <-over:
				return false
			case <-time.After(5 * time.Millisecond):
			}
		}
		t.Fatal("neither")
		return false
	}
	wantEqual(t, "bits", RenewalFeatures(n), FeatureKeySync)
	wantEqual(t, "asked", []bool{met(0), met(FeatureKeySync), met(FeatureKeySync | FeatureRenewed)}, []bool{false, false, true})
	// whoever was dialed leaves the asking to the other side
	wantEqual(t, "dialed", []bool{met(FeatureKeySync, FeatureKeySync), met(FeatureKeySync|FeatureRenewed, FeatureKeySync)}, []bool{false, false})
	renewed := shareRenewed(t, CreateKeyRing("one"), "two", RenewalSigner{Root: shareRoot(t, 90)}, RenewalChange{}, nowMs())
	ChangeRing(n.Keys, func(r *KeyRing) { *r = *renewed })
	wantEqual(t, "bits", RenewalFeatures(n), FeatureKeySync|FeatureRenewed)
	wantEqual(t, "asked", []bool{met(0), met(FeatureKeySync)}, []bool{false, true})
	// unless its first renewal has come since its HELLO: the other side does not know that there is one
	wantEqual(t, "dialed", []bool{met(FeatureKeySync, FeatureKeySync|FeatureRenewed), met(FeatureKeySync, FeatureKeySync)}, []bool{false, true})
}

// The first renewal comes between the HELLO and the first message: whoever was dialed asks (HS5).
func TestKeyShareFirstRenewalAfterHello(t *testing.T) {
	server := shareStart(t, shareDir(t, 1, nil), nil)
	var asked atomic.Int32
	svc, err := NewService([]ServiceMethod{{Name: KeySync, ID: KeySyncID, Kind: KindDuplex, Stream: func(context.Context, Request, iter.Seq2[any, error], func(any) error) (any, error) {
		asked.Add(1)
		return nil, nil
	}}})
	if err != nil {
		t.Fatal(err)
	}
	cfg := HandshakeConfig{Profile: ProfileClassic, AppKey: "one", Seed: seedOf(2), Remote: server.PeerID}
	open := func() *SecureConn {
		t.Helper()
		sc, err := DialHello(context.Background(), "tcp", server.Addresses[0], cfg, Hello{Features: FeatureKeySync, ManifestHash: svc.ManifestHash})
		if err != nil {
			t.Fatal(err)
		}
		return sc
	}
	speak := func(sc *SecureConn) {
		c := ServeRPC(sc, svc, RPCConfig{})
		t.Cleanup(func() { CloseRPC(c) })
		send(c, c.lane, Frame{Type: FramePad})
	}
	before := open()
	watchReplace(t, server, shareRenewed(t, CreateKeyRing("one"), "two", RenewalSigner{Root: shareRoot(t, 90)}, RenewalChange{}, nowMs()))
	after := open()
	for after.RemoteHello.Features&FeatureRenewed == 0 {
		after.Conn.Close()
		time.Sleep(150 * time.Millisecond) // at most 10 handshakes per second
		after = open()
	}
	speak(before)
	dhtUntil(t, "asked", func() bool { return asked.Load() == 1 })
	// who knows from the HELLO that there is something asks by itself
	speak(after)
	shareQuiet()
	wantEqual(t, "asked", asked.Load(), int32(1))
}

// The node closes while comparisons run: nothing is left, and closing twice is fine.
func TestKeyShareStops(t *testing.T) {
	trust := shareTrust(t, shareDir(t, 1, nil))
	c := &RPCConn{Peer: storesPeer(2), SC: &SecureConn{Initiator: true, RemoteHello: Hello{Features: FeatureKeySync | FeatureRenewed}}}
	s := NewKeyShare(context.Background(), KeyShareOptions{Trust: trust, Conns: func() []*RPCConn { return []*RPCConn{c} }, Changed: func() {}})
	MeetKeys(s, c)
	dhtUntil(t, "it runs", func() bool {
		s.mu.Lock()
		defer s.mu.Unlock()
		return s.running[c] != nil
	})
	StopKeyShare(s)
	ShareKeys(s, nil)
	StopKeyShare(s)
	s.mu.Lock()
	defer s.mu.Unlock()
	wantEqual(t, "still running", len(s.running), 0)
}

// Never a key or the text of a token in an error or in the log of who is refused.
func TestKeyShareLogNamesNoKey(t *testing.T) {
	s, c := shareDir(t, 1, nil), shareDir(t, 2, nil)
	shareHold(t, c, shareGrant(t, 90, 2, "echo", inHours(1), ""))
	server, client := shareStart(t, s, nil), shareStart(t, c, nil)
	conn := shareDial(t, client, server)
	e, _ := mustMakeRenewal(t, CreateKeyRing("one"), RenewalSigner{Root: shareRoot(t, 91)}, nowMs(), RenewalChange{}, "evil-key")
	if _, _, err := shareAsk(conn, []any{RenewalID(e.Note)}, shareItem(e, "evil-key")); err != nil {
		t.Fatal(err)
	}
	CloseNode(server)
	found := false
	err := filepath.WalkDir(s, func(path string, d os.DirEntry, err error) error {
		if err != nil || d.IsDir() {
			return err
		}
		b, err := os.ReadFile(path)
		if err != nil {
			return err
		}
		if strings.Contains(string(b), "evil-key") || strings.Contains(string(b), hex.EncodeToString([]byte("evil-key"))) {
			t.Error("the key is in " + d.Name())
		}
		found = found || strings.Contains(string(b), "renewal signer")
		return nil
	})
	wantEqual(t, "the refusal is in the log", []any{found, err}, []any{true, nil})
}
