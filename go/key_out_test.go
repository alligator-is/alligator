package alligator

// Who is out stays out (SPEC 2.6, PLANUNG GS83 to GS85): a thief with a lost device keeps nothing, a
// founder never becomes the guest of its guest, and nobody who is excluded comes back through an
// invitation it knows. Same cases as js/src/key-out.test.ts and rust/tests/key_out.rs.

import (
	"bytes"
	"context"
	"errors"
	"os"
	"path/filepath"
	"regexp"
	"slices"
	"testing"
	"time"
)

// outNode is a running node that invites into the group visitors, without asking a human.
type outNode struct {
	t   *testing.T
	dir string
	n   *RunningNode
}

func startOut(t *testing.T, b byte) outNode {
	t.Helper()
	dir := redeemDir(t, b, "classic", map[string]any{"invite": map[string]any{"groups": []string{"visitors"}, "confirm": false},
		"limits": map[string]any{"datalogTimeMs": 1000, "admissionS": 1}})
	return outNode{t, dir, runOrFail(t, dir, RunOptions{Methods: redeemMethods, KeyTick: 20 * time.Millisecond})}
}

func (x outNode) text(c InviteCreate) string {
	x.t.Helper()
	_, text := inviteTextOf(x.t, x.dir, x.n.PeerID, x.n.Addresses[0], c)
	return text
}

func (x outNode) code(c InviteCreate) []byte { return textCode(x.t, x.text(c)) }

// as is a connection of the peer with this seed byte, with the tokens it shows.
func (x outNode) as(b byte, tokens ...TokenBundle) *RPCConn {
	x.t.Helper()
	return tokenClient(x.t, x.n.Addresses[0], ProfileClassic, x.n.PeerID, seedOf(b), tokens)
}

func (x outNode) admin(name string, args ...any) any {
	x.t.Helper()
	ms := append(AdminInviteMethods(x.n.Setup, x.n.Admin, AdminInviteIDs, nil), AdminKeyMethods(x.n.renewer, AdminKeyIDs)...)
	v, err := adminInvoke(x.t, ms, name, args...)
	if err != nil {
		x.t.Fatal(name, err)
	}
	return v
}

func (x outNode) ring() *KeyRing { return watchRead(x.t, x.n) }

func (x outNode) uses(code []byte) uint64 {
	for _, r := range LoadInviteRecords(x.dir) {
		if bytes.Equal(r.CodeHash, InviteCodeHash(code)) {
			return r.Uses
		}
	}
	return 99
}

func (x outNode) noted() [2]bool {
	x.t.Helper()
	todo, err := LoadKeyTodo(x.dir)
	if err != nil {
		x.t.Fatal(err)
	}
	return [2]bool{todo.Guest, todo.Founder}
}

// learns: how many keys a caller knows after it asked for the keys of the network.
func learns(c *RPCConn) int {
	mine := CreateKeyRing("test")
	now := uint64(time.Now().UnixMilli())
	_, _ = LearnKeys(context.Background(), c, mine, now)
	return len(RingAt(mine, now).Accept)
}

var outRefused = regexp.MustCompile(`^(403|502)`)

// A thief with a lost device: what the other device gave on its word goes with the report.
func TestKeyOutThief(t *testing.T) {
	ctx := context.Background()
	// H and L are own devices of one person; L is the one that gets stolen
	h, l := startOut(t, 1), startOut(t, 2)
	if acc, err := AcceptDevice(ctx, l.n, h.text(InviteCreate{Device: true})); err != nil || !acc.Device {
		t.Fatal(acc.Device, err)
	}
	// the thief has L's folder: with L's invitation root it issues a token for a key pair of its own, due at once
	lRoot, err := LoadInviteRoot(l.dir, ProfileClassic)
	if err != nil {
		t.Fatal(err)
	}
	stolen, err := IssueInviteToken(lRoot, InviteGrant{Holder: peerOf(7), Groups: []string{"visitors"}, ValidS: 3600}, time.Now().Add(-45*time.Minute))
	if err != nil {
		t.Fatal(err)
	}
	// for it H, the honest device, gives a token of its own root (EL24)
	c1 := h.as(7, stolen)
	if v, err := InvokeName(ctx, c1, "echo", []any{"hi"}); err != nil || v != "hi" {
		t.Fatal(v, err)
	}
	v, err := InvokeName(ctx, c1, "node.invite.renew", []any{TokenRef(stolen.Token)})
	if err != nil {
		t.Fatal(err)
	}
	fresh, ok := BundleFromValue(v.([]any)[1])
	CloseRPC(c1)
	var given []InviteRecord
	for _, r := range LoadInviteRecords(h.dir) {
		if slices.ContainsFunc(r.Redeemed, func(x InviteRedemption) bool { return bytes.Equal(x.Peer, peerOf(7)) }) {
			given = append(given, r)
		}
	}
	if !ok || len(given) != 1 || given[0].Uses != 0 {
		t.Fatal("records:", ok, len(given))
	}
	wantEqual(t, "the record says on whose word", given[0].Via, [][]byte{[]byte(l.n.PeerID)})
	// a record as a node before 0.162 wrote it, without the device: it counts for each of them
	hRoot, err := LoadInviteRoot(h.dir, ProfileClassic)
	if err != nil {
		t.Fatal(err)
	}
	s := uint64(time.Now().Unix())
	older, err := IssueInviteToken(hRoot, InviteGrant{Holder: peerOf(8), Groups: []string{"visitors"}, ValidS: 3600}, time.Now())
	if err == nil {
		err = SaveInviteRecord(h.dir, InviteRecord{CodeHash: InviteCodeHash(bytes.Repeat([]byte{8}, 16)), Groups: []string{"visitors"}, Expires: s, ValidS: 3600, Anywhere: true, Created: s,
			Redeemed: []InviteRedemption{{Peer: peerOf(8), Time: s, Until: s + 3600, Tokens: []TokenBundle{older}}}})
	}
	if err != nil {
		t.Fatal(err)
	}
	c8 := h.as(8, older)
	if v, err := InvokeName(ctx, c8, "echo", []any{"hi"}); err != nil || v != "hi" {
		t.Fatal(v, err)
	}
	CloseRPC(c8)

	// the owner reports L lost on H: new key, L and its root are excluded, and both tokens are revoked
	lost := h.admin("admin.invites.lost", []byte(l.n.PeerID)).(map[string]any)
	// the token of L, and the two given for a token of another device
	wantEqual(t, "lost", []any{lost["renewed"], lost["revoked"]}, []any{true, uint64(3)})
	ring := h.ring()
	wantEqual(t, "the ring", []any{IsExcluded(ring, []byte(l.n.PeerID)), IsExcluded(ring, lRoot.ID), len(RingAt(ring, uint64(time.Now().UnixMilli())).Accept)}, []any{true, true, 2})
	for _, r := range LoadInviteRecords(h.dir) {
		if len(r.Redeemed) > 0 {
			t.Fatal("a record is left", r.ID())
		}
	}
	for i, x := range []struct {
		b      byte
		tokens TokenBundle
	}{{7, stolen}, {7, fresh}, {8, older}} {
		c := h.as(x.b, x.tokens)
		if _, err := InvokeName(ctx, c, "echo", []any{"x"}); !outRefused.MatchString(errText(err)) {
			t.Fatal(i, "still calls", errText(err))
		}
		wantEqual(t, "and no new key", learns(c), 1)
		CloseRPC(c)
	}
}

// A founder whose invitation records are gone stays the founder, also if it accepts an invitation of
// its guest.
func TestKeyOutFounder(t *testing.T) {
	ctx := context.Background()
	founder, guest := startOut(t, 1), startOut(t, 2)
	if _, err := AcceptInvite(ctx, guest.n, founder.text(InviteCreate{}), nil); err != nil {
		t.Fatal(err)
	}
	roles := func() []KeyRole {
		return []KeyRole{shareRole(shareTrust(t, founder.dir), time.Now()), shareRole(shareTrust(t, guest.dir), time.Now())}
	}
	check := func(what string) {
		t.Helper()
		wantEqual(t, what, []any{roles(), founder.noted(), guest.noted()}, []any{[]KeyRole{KeyLeads, KeyFollows}, [2]bool{false, true}, [2]bool{true, false}})
	}
	check("at first")

	// the founder revokes that invitation (the same when its tokens run out): no record is left of it
	wantEqual(t, "revoked", founder.admin("admin.invites.revoke", LoadInviteRecords(founder.dir)[0].ID()), uint64(1))
	wantEqual(t, "records", len(LoadInviteRecords(founder.dir)), 0)
	// the guest, still in the network, invites the founder
	if _, err := AcceptInvite(ctx, founder.n, guest.text(InviteCreate{}), nil); err != nil {
		t.Fatal(err)
	}
	check("after the founder accepted an invitation of its guest")

	// and what the guest signs counts for nothing at the founder
	f := shareTrust(t, founder.dir)
	gRoot, err := LoadInviteRoot(guest.dir, ProfileClassic)
	if err != nil {
		t.Fatal(err)
	}
	now := uint64(time.Now().UnixMilli())
	e, key, err := MakeRenewal(guest.ring(), RenewalSigner{Root: gRoot}, now, RenewalChange{Fast: true, Out: [][]byte{peerOf(5)}}, "")
	if err != nil {
		t.Fatal(err)
	}
	ring := founder.ring()
	res := TakeRenewal(ring, e, []string{key}, now, func(r Renewal, e RenewalEntry) (RenewalTrust, bool) {
		f.Setup.mu.Lock()
		defer f.Setup.mu.Unlock()
		return trustsRenewal(f, ring, guest.n.PeerID, r, e, nil)
	})
	wantEqual(t, "the word of the guest", []any{res == "ok", IsExcluded(ring, peerOf(5))}, []any{false, false})
}

// Whoever is excluded does not come back through an invitation it knows, and a revoked token closes
// its invitation.
func TestKeyOutExcluded(t *testing.T) {
	founder := startOut(t, 1)
	group := founder.code(InviteCreate{Uses: 5})
	// Mallory (3) and an honest peer (5) redeem the invitation of the group
	wantEqual(t, "redeemed", []string{redeemCode(founder.as(3), group), redeemCode(founder.as(5), group)}, []string{"ok", "ok"})
	// the founder excludes Mallory: her own key pair no longer gets through
	founder.admin("admin.key.renew", map[any]any{"out": []any{peerOf(3)}})
	wantEqual(t, "excluded", IsExcluded(founder.ring(), peerOf(3)), true)
	if _, err := tryTokenClient(t, founder.n.Addresses[0], ProfileClassic, founder.n.PeerID, seedOf(3), nil); !errors.Is(err, ErrHandshake) {
		t.Fatal("Mallory reaches the founder", err)
	}
	// with a new key pair she tries the same invitation once more: it is closed, for everybody
	wantEqual(t, "uses before", founder.uses(group), uint64(3))
	again := founder.as(4)
	wantEqual(t, "her new key pair", []any{redeemCode(again, group), founder.uses(group), learns(again)}, []any{"403 invite", uint64(0), 1})
	wantEqual(t, "somebody new", redeemCode(founder.as(6), group), "403 invite")
	// who had redeemed it before keeps its token and gets it once more
	wantEqual(t, "the honest peer", redeemCode(founder.as(5), group), "ok")

	// a revoked token: the invitation it came from is closed, the other tokens of it stay
	two := founder.code(InviteCreate{Uses: 5})
	wantEqual(t, "redeemed", []string{redeemCode(founder.as(10), two), redeemCode(founder.as(11), two)}, []string{"ok", "ok"})
	id := ""
	for _, r := range LoadInviteRecords(founder.dir) {
		if bytes.Equal(r.CodeHash, InviteCodeHash(two)) {
			id = r.ID()
		}
	}
	wantEqual(t, "revoked", []any{founder.admin("admin.invites.revoke", id, peerOf(10)), founder.uses(two)}, []any{uint64(1), uint64(0)})
	wantEqual(t, "after it", []string{redeemCode(founder.as(10), two), redeemCode(founder.as(12), two), redeemCode(founder.as(11), two)}, []string{"403 invite", "403 invite", "ok"})
}

// Whoever waits to be excluded stays on the list, unless it gets an invitation made after that.
func TestKeyOutWaiting(t *testing.T) {
	founder := startOut(t, 1)
	own, open := founder.code(InviteCreate{}), founder.code(InviteCreate{Uses: 20}) // one for Mallory alone, one for the whole group
	mallory := founder.as(3)
	wantEqual(t, "her own invitation", redeemCode(mallory, own), "ok")
	// the key was renewed a moment ago, so the exclusion of Mallory waits for the next key
	founder.admin("admin.key.renew", map[any]any{})
	wantEqual(t, "later", founder.admin("admin.key.renew", map[any]any{"later": true, "out": []any{peerOf(3)}}).(map[string]any)["from"], nil)
	waiting := func() int { return len(founder.admin("admin.key.status").(map[string]any)["waiting"].([]any)) }
	wantEqual(t, "waiting", waiting(), 1)
	// she still knows the invitation of the group: it is not for her, and it is closed
	time.Sleep(1100 * time.Millisecond)
	wantEqual(t, "the invitation of the group", []any{redeemCode(mallory, open), founder.uses(open)}, []any{"403 invite", uint64(0)})
	time.Sleep(200 * time.Millisecond)
	wantEqual(t, "still waiting", waiting(), 1)
	// the founder changes its mind and gives her a new invitation: she does not wait any more
	wantEqual(t, "a new invitation", redeemCode(mallory, founder.code(InviteCreate{})), "ok")
	eventually(t, "nobody waits", func() bool { return waiting() == 0 })
	wantEqual(t, "not excluded", IsExcluded(founder.ring(), peerOf(3)), false)
}

// Revoking by hand closes an invitation that is still open.
func TestKeyOutRevokeCloses(t *testing.T) {
	founder := startOut(t, 1)
	code := founder.code(InviteCreate{Uses: 2})
	wantEqual(t, "redeemed", redeemCode(founder.as(3), code), "ok")
	CloseNode(founder.n)
	// with the node stopped, as alligator does it in the folder
	n := shareTrust(t, founder.dir).Setup
	r := LoadInviteRecords(founder.dir)[0]
	before := r.Uses
	n.mu.Lock()
	k, err := revokeRedemptions(n, &r, func(InviteRedemption) bool { return true })
	n.mu.Unlock()
	wantEqual(t, "closed", []any{before, k, err, r.Uses}, []any{uint64(1), 1, nil, uint64(0)})
	if err := storeInviteRecord(founder.dir, r, time.Now()); err != nil {
		t.Fatal(err)
	}
	// nothing is left of it: no use, no token
	if _, err := os.Stat(filepath.Join(founder.dir, InviteDir, r.ID())); !errors.Is(err, os.ErrNotExist) {
		t.Fatal("the record is still there", err)
	}
}
