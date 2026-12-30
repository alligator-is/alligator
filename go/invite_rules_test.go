package alligator

// Rules on own devices and invitations (SPEC 2, PLANUNG IW1 to IW9): what an own device renews for the
// token of another one, whose word counts when a device is lost, how many counter-tokens a guest leaves,
// how an invitation is closed, and that nobody becomes an own device without having asked for it. The
// same cases as in js/src/invite-rules.test.ts.

import (
	"bytes"
	"context"
	"crypto/rand"
	"errors"
	"fmt"
	"path/filepath"
	"regexp"
	"slices"
	"strings"
	"sync"
	"testing"
	"time"

	"github.com/eclipse-biscuit/biscuit-go/v2"
	"github.com/eclipse-biscuit/biscuit-go/v2/parser"
)

const rulesNone = "403 no redemption"

func rulesPeer(t *testing.T, b byte, profile Profile) PeerID {
	t.Helper()
	id, err := NewIdentity(seedOf(b), profile)
	if err != nil {
		t.Fatal(err)
	}
	return id.PeerID
}

// rulesNode is a node from node.json that does not run.
func rulesNode(t *testing.T, b byte, profile string, groups ...string) *NodeSetup {
	t.Helper()
	if len(groups) == 0 {
		groups = []string{"chat", "files"}
	}
	dir := redeemDir(t, b, profile, map[string]any{"listen": []string{}, "invite": map[string]any{"groups": groups}})
	loaded, err := LoadNodeConfig(filepath.Join(dir, "node.json"))
	if err != nil {
		t.Fatal(err)
	}
	n, err := NodeFromConfig(loaded, time.Now())
	if err != nil {
		t.Fatal(err)
	}
	return n
}

func rulesDir(n *NodeSetup) string { return filepath.Dir(n.Path) }

func rulesRoot(t *testing.T, b byte, profile Profile) *RootKey {
	t.Helper()
	r, err := NewRootKey(seedOf(b), profile)
	if err != nil {
		t.Fatal(err)
	}
	return r
}

type rulesDevice struct {
	peer PeerID
	root *RootKey
}

// rulesDevices are own devices of n, each with an invitation root of its own that n trusts for its groups.
func rulesDevices(t *testing.T, n *NodeSetup, bs ...byte) []rulesDevice {
	t.Helper()
	profile := n.Handshake.Profile
	var out []rulesDevice
	var d InviteDevices
	for _, b := range bs {
		x := rulesDevice{rulesPeer(t, b, profile), rulesRoot(t, 100+b, profile)}
		if ok, err := addNodeRoot(n, x.root.ID, x.root.PQKey, &RootScope{Prefixes: []string{}, Groups: slices.Clone(n.Invite.Groups)}); !ok || err != nil {
			t.Fatal(ok, err)
		}
		out = append(out, x)
		d.Devices = append(d.Devices, OwnDevice{Peer: []byte(x.peer), RootID: x.root.ID})
	}
	if err := saveInviteDevices(rulesDir(n), d); err != nil {
		t.Fatal(err)
	}
	return out
}

// rulesShow: who shows a token on n.
func rulesShow(t *testing.T, n *NodeSetup, who PeerID, b TokenBundle) []byte {
	t.Helper()
	if r := AddToken(n.Authorizer, []byte(who), b); r != "ok" {
		t.Fatal("token:", r)
	}
	if err := StorePut(n.RPC.Access.Store, b); err != nil {
		t.Fatal(err)
	}
	return TokenRef(b.Token)
}

func rulesRenew(n *NodeSetup, who PeerID, ref []byte, at time.Time) (TokenBundle, error) {
	v, err := inviteRenewMethod(n, 66, func() time.Time { return at }).Handler(context.Background(), Request{Peer: who, Method: InviteRenewMethod, Args: []any{ref}})
	if err != nil {
		return TokenBundle{}, err
	}
	b, ok := BundleFromValue(v.([]any)[1])
	if !ok {
		return b, errors.New("no token")
	}
	return b, nil
}

func rulesMust(t *testing.T, b TokenBundle, err error) TokenBundle {
	t.Helper()
	if err != nil {
		t.Fatal(err)
	}
	return b
}

// rulesGrant is a token of root for who, issued ago before now; chat for an hour if g says nothing else.
func rulesGrant(t *testing.T, root *RootKey, who PeerID, ago time.Duration, g InviteGrant) TokenBundle {
	t.Helper()
	g.Holder = []byte(who)
	if g.Groups == nil {
		g.Groups = []string{"chat"}
	}
	if g.ValidS == 0 {
		g.ValidS = 3600
	}
	b, err := IssueInviteToken(root, g, time.Now().Add(-ago))
	return rulesMust(t, b, err)
}

// rulesNarrowed is a token with a further block.
func rulesNarrowed(t *testing.T, b TokenBundle, code string) TokenBundle {
	t.Helper()
	tok, err := biscuit.Unmarshal(b.Token)
	if err != nil {
		t.Fatal(err)
	}
	block, err := parser.FromStringBlock(code)
	if err != nil {
		t.Fatal(err)
	}
	bb := tok.CreateBlock()
	if err := bb.AddBlock(block); err != nil {
		t.Fatal(err)
	}
	if tok, err = tok.Append(rand.Reader, bb.Build()); err != nil {
		t.Fatal(err)
	}
	if b.Token, err = tok.Serialize(); err != nil {
		t.Fatal(err)
	}
	return b
}

func rulesVia(r InviteRecord) []PeerID {
	var out []PeerID
	for _, p := range r.Via {
		out = append(out, PeerID(p))
	}
	return out
}

const rulesDue = 45 * time.Minute // of an hour: in its last third

func TestRulesRenewForDevice(t *testing.T) {
	for _, profile := range []Profile{ProfileClassic, ProfilePQ} {
		name := map[Profile]string{ProfileClassic: "classic", ProfilePQ: "pq"}[profile]
		t.Run(name, func(t *testing.T) {
			l := rulesNode(t, 1, name)
			h := rulesDevices(t, l, 2)[0]
			b := rulesPeer(t, 9, profile)
			now := time.Now()
			renew := func(x TokenBundle) string {
				RemovePeer(l.Authorizer, []byte(b)) // not the limit of 8 tokens per peer
				_, err := rulesRenew(l, b, rulesShow(t, l, b, x), now)
				return errText(err)
			}

			// an hour stays an hour, and it is due in its last third
			early := rulesShow(t, l, b, rulesGrant(t, h.root, b, 10*time.Minute, InviteGrant{}))
			_, err := rulesRenew(l, b, early, now)
			wantEqual(t, "early", errText(err), "403 not due")
			due := rulesShow(t, l, b, rulesGrant(t, h.root, b, rulesDue, InviteGrant{}))
			got, err := rulesRenew(l, b, due, now)
			rulesMust(t, got, err)
			records := LoadInviteRecords(rulesDir(l))
			if len(records) != 1 {
				t.Fatal("records", len(records))
			}
			r := records[0]
			wantEqual(t, "record", []any{r.Groups, r.ValidS, r.Anywhere, r.Uses, rulesVia(r)}, []any{[]string{"chat"}, uint64(3600), true, uint64(0), []PeerID{h.peer}})
			if until := r.Redeemed[0].Until; until > uint64(now.Unix())+3600 {
				t.Error("valid for longer than the old one was", until)
			}
			// the token itself says and does the same
			g, ok := readDeviceGrant(got.Token)
			wantEqual(t, "token", []any{ok, g.expires, g.validS, g.via}, []any{true, r.Redeemed[0].Until, uint64(3600), [][]byte{[]byte(h.peer)}})
			// the same question again: the same token, no new record
			again, err := rulesRenew(l, b, due, now)
			rulesMust(t, again, err)
			wantEqual(t, "again", TokenRef(again.Token), TokenRef(got.Token))
			wantEqual(t, "records", len(LoadInviteRecords(rulesDir(l))), 1)

			// one that has run out while it was in the list (a peer stays admitted), or holds only at the other device
			_, err = rulesRenew(l, b, early, now.Add(48*time.Hour))
			wantEqual(t, "over", errText(err), rulesNone)
			wantEqual(t, "node", renew(rulesGrant(t, h.root, b, rulesDue, InviteGrant{Node: []byte(h.peer)})), rulesNone)
			// a further block narrows the token down, and so does another check: a new one would be wider
			files := rulesGrant(t, h.root, b, rulesDue, InviteGrant{Groups: []string{"files"}})
			wantEqual(t, "block", renew(rulesNarrowed(t, files, `check if method("echo");`)), rulesNone)
			wantEqual(t, "block that always holds", renew(rulesNarrowed(t, files, `check if peer($p);`)), rulesNone)
			code, err := InviteTokenCode(InviteGrant{Holder: []byte(b), Groups: []string{"chat"}, ValidS: 3600}, now.Add(-rulesDue))
			if err != nil {
				t.Fatal(err)
			}
			by := func(code string) string {
				x, err := IssueTokenCode(h.root, code)
				return renew(rulesMust(t, x, err))
			}
			wantEqual(t, "check", by(code+"\ncheck if peer($p);"), rulesNone)
			// the same check with another condition or a second way is another check, too
			start := now.Add(-time.Hour).UTC().Format("2006-01-02T15:04:05Z")
			wantEqual(t, "condition", by(strings.TrimSuffix(code, ";")+", $t > "+start+";"), rulesNone)
			wantEqual(t, "second way", by(strings.TrimSuffix(code, ";")+" or peer($p);"), rulesNone)
			// one from before 0.162 does not say how long it was for
			wantEqual(t, "old", by(regexp.MustCompile(`valid_s\(\d+\);\n`).ReplaceAllString(code, "")), rulesNone)
			wantEqual(t, "too long", by(strings.Replace(code, "valid_s(3600)", fmt.Sprintf("valid_s(%d)", MaxInviteValidS+1), 1)), rulesNone)
			wantEqual(t, "records at the end", len(LoadInviteRecords(rulesDir(l))), 1)
		})
	}
}

func TestRulesLostDeviceTakesRenewed(t *testing.T) {
	l := rulesNode(t, 1, "classic")
	d := rulesDevices(t, l, 2, 3)
	h, m := d[0], d[1]
	guest, other := PeerID(peerOf(9)), PeerID(peerOf(10))
	now := time.Now()
	renew := func(who PeerID, x TokenBundle) (TokenBundle, error) {
		return rulesRenew(l, who, rulesShow(t, l, who, x), now)
	}
	// H gave the guest its token, M renewed it, now L does
	direct, err := renew(guest, rulesGrant(t, h.root, guest, rulesDue, InviteGrant{}))
	rulesMust(t, direct, err)
	chained, err := renew(other, rulesGrant(t, m.root, other, rulesDue, InviteGrant{Via: [][]byte{[]byte(h.peer)}}))
	rulesMust(t, chained, err)
	var via []int
	for _, r := range LoadInviteRecords(rulesDir(l)) {
		via = append(via, len(r.Via))
	}
	slices.Sort(via)
	wantEqual(t, "via", via, []int{1, 2})
	// a device this node does not know, or has already lost: it would not hear of the loss
	_, err = renew(guest, rulesGrant(t, m.root, guest, rulesDue, InviteGrant{Via: [][]byte{peerOf(77)}}))
	wantEqual(t, "unknown device", errText(err), rulesNone)
	// itself it may be named: the token has come back to where it was given
	_, err = renew(guest, rulesGrant(t, m.root, guest, rulesDue, InviteGrant{Groups: []string{"files"}, Via: [][]byte{[]byte(l.Identity.PeerID)}}))
	wantEqual(t, "itself", errText(err), "ok")
	AddToken(l.Authorizer, []byte(guest), direct)
	AddToken(l.Authorizer, []byte(other), chained)
	l.mu.Lock()
	revoked, err := loseDevice(l, []byte(h.peer), true)
	l.mu.Unlock()
	if err != nil || revoked != 2 {
		t.Fatal("lost", revoked, err)
	}
	records := LoadInviteRecords(rulesDir(l))
	if len(records) != 1 || !slices.Equal(rulesVia(records[0]), []PeerID{m.peer}) {
		t.Error("records", len(records))
	}
	wantEqual(t, "token of the guest", AddToken(l.Authorizer, []byte(guest), direct), "revoked")
	wantEqual(t, "token over M", AddToken(l.Authorizer, []byte(other), chained), "revoked")
	// both hear of the loss, although their tokens are gone
	var told []PeerID
	for _, g := range LoadInviteDevices(rulesDir(l)).Gone {
		told = append(told, PeerID(g.Contact))
	}
	if !slices.Contains(told, guest) || !slices.Contains(told, other) {
		t.Error("contacts told", len(told))
	}
	// nobody can say which of them the thief made: he has the root of H
	thief := PeerID(peerOf(66))
	wantEqual(t, "thief", AddToken(l.Authorizer, []byte(thief), rulesGrant(t, h.root, thief, 0, InviteGrant{})), "root")
}

// A record that names fewer devices than the token would stay when one of the others is lost.
func TestRulesRenewedNamesEveryDevice(t *testing.T) {
	l := rulesNode(t, 1, "classic")
	d := rulesDevices(t, l, 2, 3)
	h, m := d[0], d[1]
	guest, now := PeerID(peerOf(9)), time.Now()
	first, err := rulesRenew(l, guest, rulesShow(t, l, guest, rulesGrant(t, m.root, guest, rulesDue, InviteGrant{})), now)
	rulesMust(t, first, err)
	overH := rulesShow(t, l, guest, rulesGrant(t, m.root, guest, rulesDue, InviteGrant{Via: [][]byte{[]byte(h.peer)}}))
	second, err := rulesRenew(l, guest, overH, now)
	rulesMust(t, second, err)
	l.mu.Lock()
	_, err = loseDevice(l, []byte(h.peer), true)
	l.mu.Unlock()
	if err != nil {
		t.Fatal(err)
	}
	wantEqual(t, "rests on M", AddToken(l.Authorizer, []byte(guest), first), "duplicate")
	wantEqual(t, "rests on M and H", AddToken(l.Authorizer, []byte(guest), second), "revoked")
}

func TestRulesAtMostEightRenewals(t *testing.T) {
	var groups []string
	for i := range 9 {
		groups = append(groups, fmt.Sprintf("g%d", i))
	}
	l := rulesNode(t, 1, "classic", groups...)
	h, b := rulesDevices(t, l, 2)[0], PeerID(peerOf(9))
	for i, g := range groups {
		ref := rulesShow(t, l, b, rulesGrant(t, h.root, b, rulesDue, InviteGrant{Groups: []string{g}}))
		want := "ok"
		if i >= 8 {
			want = rulesNone
		}
		_, err := rulesRenew(l, b, ref, time.Now())
		wantEqual(t, g, errText(err), want)
		RemovePeer(l.Authorizer, []byte(b)) // not the limit of 8 tokens per peer
	}
}

func TestRulesReportOnlyAboutWhoInvited(t *testing.T) {
	trust := shareTrust(t, redeemDir(t, 1, "classic", map[string]any{"invite": map[string]any{"groups": []string{"chat", "files"}}}))
	b := trust.Setup
	dir := rulesDir(b)
	inviter, tablet, victim := PeerID(peerOf(2)), PeerID(peerOf(3)), PeerID(peerOf(4))
	root := rulesRoot(t, 102, ProfileClassic)
	// the inviting node names a stranger as its device, too
	ref, err := keepInviteToken(b, root.ID, rulesGrant(t, root, b.Identity.PeerID, 0, InviteGrant{}), heldFrom{Peer: inviter, At: 1, Devices: []PeerID{tablet, victim}})
	if err != nil {
		t.Fatal(err)
	}
	now := uint64(time.Now().Unix())
	for _, who := range []PeerID{inviter, victim} {
		r, _, err := CreateInvite(dir, b.Invite, b.Identity.PeerID, "test", [][]byte{mustMa(t, "/ip4/127.0.0.1/tcp/1")}, InviteCreate{Groups: []string{"chat"}}, time.Now(), nil)
		if err != nil {
			t.Fatal(err)
		}
		tok := rulesGrant(t, b.InviteRoot, who, 0, InviteGrant{})
		r.Uses, r.Redeemed = 0, []InviteRedemption{{Peer: []byte(who), Time: now, Until: now + 86_400, Tokens: []TokenBundle{tok}}}
		if err := SaveInviteRecord(dir, r); err != nil {
			t.Fatal(err)
		}
		rulesShow(t, b, who, tok)
	}
	gone := func(by, who PeerID) string {
		for _, m := range inviteDeviceMethods(b, AdminInviteIDs) {
			if m.Name == "node.invite.gone" {
				_, err := m.Handler(context.Background(), Request{Peer: by, Args: []any{[]byte(who)}})
				return errText(err)
			}
		}
		return "no method"
	}
	has := func(who PeerID) bool { return slices.Contains(redeemedPeers(b), who) }

	wantEqual(t, "about a stranger", gone(inviter, victim), "ok")
	f, _ := loadHeldFrom(HeldDir(b.Path), ref)
	wantEqual(t, "lost", f.Lost, []PeerID{victim})
	wantEqual(t, "the stranger keeps what it got here", has(victim), true)
	wantEqual(t, "and the keys", MayHaveKeys(trust, victim), true)
	wantEqual(t, "by a stranger", gone(PeerID(peerOf(5)), inviter), "403 not a device of your inviting node")
	wantEqual(t, "about itself", gone(inviter, inviter), "403 not a device of your inviting node")
	// who invited named the tablet itself: its word counts about it
	wantEqual(t, "about who invited", gone(tablet, inviter), "ok")
	wantEqual(t, "its redemption", has(inviter), false)
	wantEqual(t, "its keys", MayHaveKeys(trust, inviter), false)
	wantEqual(t, "role", shareRole(trust, time.Now()), KeyRole("leads"))
}

// About the own devices nobody else decides, not even the node this one follows with the key.
func TestRulesOwnDevicesNotLostByOthers(t *testing.T) {
	b := rulesNode(t, 1, "classic")
	own, stranger := rulesDevices(t, b, 6)[0], PeerID(peerOf(7))
	root := rulesRoot(t, 102, ProfileClassic)
	if _, err := keepInviteToken(b, root.ID, rulesGrant(t, root, b.Identity.PeerID, 0, InviteGrant{}),
		heldFrom{Peer: PeerID(peerOf(2)), At: 1, Lost: []PeerID{own.peer, stranger}, Key: true}); err != nil {
		t.Fatal(err)
	}
	wantEqual(t, "own device", isLost(b, []byte(own.peer)), false)
	wantEqual(t, "another one", isLost(b, []byte(stranger)), true)
}

// rulesMake creates an invitation of a for chat.
func rulesMake(t *testing.T, a *NodeSetup, c InviteCreate) (InviteRecord, string) {
	t.Helper()
	if c.Groups == nil {
		c.Groups = []string{"chat"}
	}
	r, text, err := CreateInvite(rulesDir(a), a.Invite, a.Identity.PeerID, "test", [][]byte{mustMa(t, "/ip4/127.0.0.1/tcp/1")}, c, time.Now(), nil)
	if err != nil {
		t.Fatal(err)
	}
	return r, text
}

func rulesRedeem(t *testing.T, a *NodeSetup, text string, who PeerID, more ...any) (TokenBundle, error) {
	t.Helper()
	inv, err := ParseInvite(text)
	if err != nil {
		t.Fatal(err)
	}
	_, b, err := NewInviteHook(a, time.Now)(context.Background(), InviteQuery{Peer: who, From: "192.0.2.1", Args: append([]any{inv.Code}, more...)})
	return b, err
}

func TestRulesOneCounterToken(t *testing.T) {
	a := rulesNode(t, 1, "classic")
	b, root := PeerID(peerOf(9)), rulesRoot(t, 109, ProfileClassic)
	redeemAs := func(who PeerID, text string, x TokenBundle) {
		t.Helper()
		if _, err := rulesRedeem(t, a, text, who, []any{root.ID, BundleValue(x)}); err != nil {
			t.Fatal(err)
		}
	}
	redeem := func(text string, x TokenBundle) {
		t.Helper()
		redeemAs(b, text, x)
	}
	grant := func(valid uint64) TokenBundle {
		return rulesGrant(t, root, a.Identity.PeerID, 0, InviteGrant{ValidS: valid})
	}
	own := grant(86_400)
	a.held = append(a.held, own)
	r, text := rulesMake(t, a, InviteCreate{Mutual: true})
	var back []TokenBundle
	for i := range 10 {
		back = append(back, grant(3600+uint64(i)))
	}
	for _, x := range back {
		redeem(text, x)
	}
	if got := TokenRefsOf(HeldFor(a, b)); !sameRefs(got, TokenRefsOf([]TokenBundle{back[9], own})) {
		t.Error("the last one takes the place of the others", len(got))
	}
	if got := TokenRefsOf(HeldFor(a, PeerID(peerOf(8)))); !sameRefs(got, TokenRefsOf([]TokenBundle{own})) {
		t.Error("nobody else sees it", len(got))
	}
	f, _ := loadHeldFrom(HeldDir(a.Path), TokenRef(back[9].Token))
	wantEqual(t, ".from", []any{f.Back, f.Peer}, []any{r.ID(), b})
	wantEqual(t, "guest", a.KeyTodo.Guest, false)
	a.mu.Lock()
	refreshKnownPeers(a)
	a.mu.Unlock()
	wantEqual(t, "who gives one is no inviting node", len(a.RPC.Access.known), 0)
	// with another invitation another one; and one that was there before stays as it was
	_, text = rulesMake(t, a, InviteCreate{Mutual: true})
	redeem(text, back[0])
	wantEqual(t, "two invitations", len(HeldFor(a, b)), 3)
	was := heldFrom{Peer: PeerID(peerOf(7)), At: 1, Key: true}
	mine, err := keepInviteToken(a, root.ID, back[1], was)
	if err != nil {
		t.Fatal(err)
	}
	_, text = rulesMake(t, a, InviteCreate{Mutual: true})
	redeem(text, back[1])
	f, _ = loadHeldFrom(HeldDir(a.Path), mine)
	wantEqual(t, "one that was there", f, was)
	// of two who redeem the same invitation each has one of its own
	c, d := PeerID(peerOf(10)), PeerID(peerOf(11))
	_, text = rulesMake(t, a, InviteCreate{Mutual: true, Uses: 2})
	redeemAs(c, text, back[2])
	redeemAs(d, text, back[3])
	for i, who := range []PeerID{c, d} {
		if got := TokenRefsOf(HeldFor(a, who)); !sameRefs(got, TokenRefsOf([]TokenBundle{back[2+i], own})) {
			t.Error("two who redeem", i, len(got))
		}
	}
	// that of an own device holds on all own devices, so everyone sees it
	if err := saveInviteDevices(rulesDir(a), InviteDevices{Devices: []OwnDevice{{Peer: []byte(b), RootID: root.ID}}}); err != nil {
		t.Fatal(err)
	}
	wantEqual(t, "of an own device", len(HeldFor(a, PeerID(peerOf(8)))), 3)
}

// The counter-token is renewed, too, at the one who gave it: "mutual" does not end after 90 days (IW3).
func TestRulesCounterTokenRenewed(t *testing.T) {
	ctx := context.Background()
	visitors := map[string]any{"invite": map[string]any{"groups": []string{"visitors"}}}
	aDir, bDir := redeemDir(t, 1, "classic", visitors), redeemDir(t, 2, "classic", visitors)
	a, b := runOrFail(t, aDir, RunOptions{Methods: redeemMethods}), runOrFail(t, bDir, RunOptions{Methods: redeemMethods})
	inv, text := inviteTextOf(t, aDir, a.PeerID, a.Addresses[0], InviteCreate{Mutual: true})
	if _, err := AcceptInvite(ctx, b, text, []string{"visitors"}); err != nil {
		t.Fatal(err)
	}
	held := func() ([]byte, heldFrom) {
		t.Helper()
		a.Setup.mu.Lock()
		defer a.Setup.mu.Unlock()
		if len(a.Setup.held) != 1 {
			t.Fatal("held", len(a.Setup.held))
		}
		ref := TokenRef(a.Setup.held[0].Token)
		f, _ := loadHeldFrom(HeldDir(a.Setup.Path), ref)
		return ref, f
	}
	before, from := held()
	wantEqual(t, ".from", []any{from.Peer, from.Back}, []any{b.PeerID, InviteID(inv.Code)})
	// 61 of 90 days later, by the clock of both
	records := LoadInviteRecords(bDir)
	if len(records) != 1 {
		t.Fatal("records", len(records))
	}
	records[0].Redeemed[0].Until -= 61 * 86_400
	if err := SaveInviteRecord(bDir, records[0]); err != nil {
		t.Fatal(err)
	}
	later := time.Now().Add(61 * 24 * time.Hour)
	wantEqual(t, "renewed", RenewInvites(ctx, a, later), 1)
	after, now := held()
	if bytes.Equal(after, before) {
		t.Fatal("the same token")
	}
	wantEqual(t, ".from after it", now, heldFrom{Peer: b.PeerID, At: uint64(later.Unix()), Back: from.Back})
}

func rulesAdmin(t *testing.T, a *NodeSetup, dial InviteDial) func(name string, args ...any) string {
	ms := AdminInviteMethods(a, NewAdmin(a.Identity.PeerID, ProfileClassic, 0, nil, time.Now()), AdminInviteIDs, dial)
	return func(name string, args ...any) string {
		t.Helper()
		_, err := adminInvoke(t, ms, name, args...)
		return errText(err)
	}
}

func TestRulesClosing(t *testing.T) {
	a := rulesNode(t, 1, "classic")
	admin := rulesAdmin(t, a, nil)
	redeem := func(text string, who byte) string {
		_, err := rulesRedeem(t, a, text, PeerID(peerOf(who)))
		return errText(err)
	}
	x, text := rulesMake(t, a, InviteCreate{Uses: 5})
	wantEqual(t, "open", redeem(text, 8), "ok")
	wantEqual(t, "close", admin("admin.invites.close", x.ID()), "ok")
	wantEqual(t, "closed", redeem(text, 9), "403 invite")
	wantEqual(t, "who has redeemed it gets its token again", redeem(text, 8), "ok")
	wantEqual(t, "remove", admin("admin.invites.remove", x.ID()), "400 redeemed: close or revoke it instead")
	wantEqual(t, "unknown", admin("admin.invites.close", "0000000000000000"), "404 unknown invitation")
	wantEqual(t, "bad ID", admin("admin.invites.close", "x"), "400 id must be 16 lowercase hex characters")
	unused, _ := rulesMake(t, a, InviteCreate{})
	wantEqual(t, "close an unused one", admin("admin.invites.close", unused.ID()), "ok")
	wantEqual(t, "nothing is left of one that nobody has redeemed", len(LoadInviteRecords(rulesDir(a))), 1)

	// a guest that was revoked comes back with a new key pair: not with the same code
	y, text := rulesMake(t, a, InviteCreate{Uses: 5})
	wantEqual(t, "first", redeem(text, 10), "ok")
	wantEqual(t, "second", redeem(text, 11), "ok")
	wantEqual(t, "revoke", admin("admin.invites.revoke", y.ID(), peerOf(10)), "ok")
	wantEqual(t, "revoked", redeem(text, 12), "403 invite")
	for _, r := range LoadInviteRecords(rulesDir(a)) {
		if r.ID() == y.ID() && (len(r.Redeemed) != 1 || !bytes.Equal(r.Redeemed[0].Peer, peerOf(11))) {
			t.Error("the other one stays", len(r.Redeemed))
		}
	}
	_, text = rulesMake(t, a, InviteCreate{Uses: 5})
	wantEqual(t, "third", redeem(text, 13), "ok")
	a.mu.Lock()
	found, revoked, err := forgetInviteRedemptions(a, peerOf(13), false, nil)
	a.mu.Unlock()
	wantEqual(t, "forgotten", []any{found, revoked, err}, []any{1, 1, nil})
	wantEqual(t, "after forgetting", redeem(text, 14), "403 invite")
	// also one that nobody has redeemed yet
	z, text := rulesMake(t, a, InviteCreate{Uses: 5})
	wantEqual(t, "revoke an unused one", admin("admin.invites.revoke", z.ID()), "ok")
	wantEqual(t, "after that", redeem(text, 15), "403 invite")

	_, _, err = CreateInvite(rulesDir(a), a.Invite, a.Identity.PeerID, "test", nil, InviteCreate{Groups: []string{"chat"}, Device: true, Uses: 2}, time.Now(), nil)
	wantEqual(t, "uses of a device", errText(err), "400 args[0].uses: 1 for an own device")
}

func TestRulesClosingWhileRedeeming(t *testing.T) {
	a := rulesNode(t, 1, "classic")
	admin := rulesAdmin(t, a, nil)
	hook := NewInviteHook(a, time.Now)
	for range 5 {
		r, text := rulesMake(t, a, InviteCreate{Uses: 9})
		inv, err := ParseInvite(text)
		if err != nil {
			t.Fatal(err)
		}
		var wg sync.WaitGroup
		redeemed := make([]bool, 2)
		for i := range redeemed {
			wg.Go(func() {
				_, _, err := hook(context.Background(), InviteQuery{Peer: PeerID(peerOf(byte(8 + i))), From: "192.0.2.1", Args: []any{inv.Code}})
				redeemed[i] = err == nil
			})
		}
		wg.Go(func() { admin("admin.invites.close", r.ID()) })
		wg.Wait()
		want := 0
		for _, ok := range redeemed {
			if ok {
				want++
			}
		}
		got, uses := 0, uint64(0)
		for _, x := range LoadInviteRecords(rulesDir(a)) {
			if x.ID() == r.ID() {
				got, uses = len(x.Redeemed), x.Uses
			}
		}
		wantEqual(t, "uses and redemptions", []any{uses, got}, []any{uint64(0), want})
	}
}

func TestRulesDeviceOnlyOnRequest(t *testing.T) {
	b, a := rulesNode(t, 1, "classic"), rulesNode(t, 2, "classic")
	dialed := 0
	dial := func(context.Context, PeerID, [][]byte) (*RPCConn, error) {
		dialed++
		return nil, errors.New("gone")
	}
	_, device := rulesMake(t, a, InviteCreate{Device: true})
	_, plain := rulesMake(t, a, InviteCreate{})
	accept := func(text string, asDevice bool) string {
		_, err := acceptInviteWith(context.Background(), dial, b, text, nil, asDevice, false)
		return errText(err)
	}
	const only = "400 an invitation for an own device: accept it only with device"
	wantEqual(t, "device without asking", accept(device, false), only)
	wantEqual(t, "asked, but it is none", accept(plain, true), "400 not an invitation for an own device")
	wantEqual(t, "dialed", dialed, 0)
	wantEqual(t, "device", accept(device, true), "503 inviting node unreachable")
	admin := rulesAdmin(t, b, dial)
	wantEqual(t, "admin without device", admin("admin.invites.accept", device), only)
	wantEqual(t, "admin with device", admin("admin.invites.accept", device, nil, true), "503 inviting node unreachable")
	wantEqual(t, "admin with a number", admin("admin.invites.accept", plain, nil, uint64(1)), "400 device must be bool")
	wantEqual(t, "admin follows a number", admin("admin.invites.accept", plain, nil, false, uint64(1)), "400 follow must be bool")
	wantEqual(t, "admin with too many", admin("admin.invites.accept", plain, nil, true, true, true), "400 [invite-text, ? back-groups / null, ? device, ? follow]")
	wantEqual(t, "no counter-token for a node that cannot be reached", len(LoadInviteRecords(rulesDir(b))), 0)
}

func TestRulesGroupsOfToday(t *testing.T) {
	a := rulesNode(t, 1, "classic")
	_, text := rulesMake(t, a, InviteCreate{Groups: []string{"chat", "files"}, Uses: 3, ValidS: 3600})
	redeem := func(who byte) (TokenBundle, error) { return rulesRedeem(t, a, text, PeerID(peerOf(who))) }
	groupsOf := func(b TokenBundle) []string {
		g, err := TokenGroups(b.Token)
		if err != nil {
			t.Fatal(err)
		}
		return g
	}
	_, err := redeem(8)
	wantEqual(t, "both", errText(err), "ok")
	a.Invite.Groups = []string{"files"}
	got, err := redeem(9)
	wantEqual(t, "one is left", groupsOf(rulesMust(t, got, err)), []string{"files"})
	first := LoadInviteRecords(rulesDir(a))[0].Redeemed[0].Tokens[0]
	renewed, err := rulesRenew(a, PeerID(peerOf(8)), TokenRef(first.Token), time.Now().Add(3000*time.Second))
	wantEqual(t, "renewed", groupsOf(rulesMust(t, renewed, err)), []string{"files"})
	a.Invite.Groups = []string{"other"}
	_, err = redeem(10)
	wantEqual(t, "none is left", errText(err), "403 invite")
	_, err = rulesRenew(a, PeerID(peerOf(8)), TokenRef(renewed.Token), time.Now().Add(6000*time.Second))
	wantEqual(t, "none to renew", errText(err), rulesNone)
	wantEqual(t, "a refusal uses up nothing", LoadInviteRecords(rulesDir(a))[0].Uses, uint64(1))
	if !slices.ContainsFunc(AuditEntries(a.RPC.Audit, 0), func(e AuditEntry) bool { return strings.HasPrefix(e.Detail, "scope ") }) {
		t.Error("no entry with the reason scope in the log")
	}
	// for the token of another own device, too, whatever its root could give here before
	l := rulesNode(t, 1, "classic")
	h, guest := rulesDevices(t, l, 2)[0], PeerID(peerOf(9))
	l.Invite.Groups = []string{"files"}
	atL := func(groups ...string) (TokenBundle, error) {
		return rulesRenew(l, guest, rulesShow(t, l, guest, rulesGrant(t, h.root, guest, rulesDue, InviteGrant{Groups: groups})), time.Now())
	}
	got, err = atL("chat", "files")
	wantEqual(t, "at another device", groupsOf(rulesMust(t, got, err)), []string{"files"})
	_, err = atL("chat")
	wantEqual(t, "none at another device", errText(err), rulesNone)
}

func TestRulesRecordNamesDevices(t *testing.T) {
	r := InviteRecord{CodeHash: InviteCodeHash(make([]byte, InviteCodeLen)), Groups: []string{"chat"}, Expires: 1, ValidS: DefaultInviteValidS, Flags: InviteMutual,
		Anywhere: true, Created: 1, Via: [][]byte{peerOf(1), []byte(rulesPeer(t, 2, ProfilePQ))}}
	raw, err := EncodeInviteRecord(r)
	if err != nil {
		t.Fatal(err)
	}
	got, err := DecodeInviteRecord(raw)
	if err != nil {
		t.Fatal(err)
	}
	wantEqual(t, "record", got, r)
	for name, via := range map[string][][]byte{"empty": {}, "17": slices.Repeat([][]byte{peerOf(1)}, 17), "no peer ID": {make([]byte, 3)}} {
		r.Via = via
		raw, err := EncodeInviteRecord(r)
		if err != nil {
			t.Fatal(err)
		}
		if _, err := DecodeInviteRecord(raw); !errors.Is(err, ErrInviteRecord) {
			t.Error(name, err)
		}
	}
}

func TestRulesTextOfTickets(t *testing.T) {
	text, err := TicketText(Ticket{PeerID: PeerID(peerOf(1))})
	if err != nil {
		t.Fatal(err)
	}
	tk, err := ParseTicket(" \t\r\n" + strings.ToUpper(text) + "\n ")
	if err != nil || tk.PeerID != PeerID(peerOf(1)) {
		t.Fatal(err)
	}
	for _, c := range []string{"\u00a0", "\u2028", "\ufeff", "\v", "\f", "\u0085"} {
		if _, err := ParseTicket(text + c); err == nil {
			t.Errorf("%q", c)
		}
	}
	// the Kelvin sign is a k in small letters
	wantEqual(t, "lowerText", lowerText("\u212aA"), "\u212aa")
	wantEqual(t, "trimText", trimText("\u00a0a "), "\u00a0a")
	// every text of this kind reads the same
	kelvin := func(s string) string { return strings.Replace(s, "k", "\u212a", 1) }
	root := RootIDText(rulesRoot(t, 9, ProfileClassic).ID)
	peer := PeerIDText(PeerID(peerOf(1)))
	for b := byte(2); !strings.Contains(peer, "k"); b++ {
		peer = PeerIDText(PeerID(peerOf(b)))
	}
	for b := byte(10); !strings.Contains(root, "k"); b++ {
		root = RootIDText(rulesRoot(t, b, ProfileClassic).ID)
	}
	token := TokenText(TokenBundle{Token: bytes.Repeat([]byte{0x52, 0x94, 0xa5}, 20)})
	for name, x := range map[string]struct {
		text string
		read func(string) error
	}{
		"peer ID": {peer, func(s string) error { _, err := ParsePeerIDText(s); return err }},
		"root ID": {root, func(s string) error { _, err := ParseRootIDText(s); return err }},
		"token":   {token, func(s string) error { _, err := ParseTokenText(s); return err }},
	} {
		if !strings.Contains(x.text, "k") {
			t.Fatal(name, "has no k")
		}
		if err := x.read(strings.ToUpper(x.text)); err != nil {
			t.Error(name, "in capitals", err)
		}
		if x.read(kelvin(x.text)) == nil {
			t.Error(name, "with a Kelvin sign")
		}
	}
	if _, err := ParseTokenText("\t" + token + "\r\n"); err != nil {
		t.Error(err)
	}
	if _, err := ParseTokenText(token + "\u00a0"); err == nil {
		t.Error("token before a no-break space")
	}
}
