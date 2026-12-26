package alligator

// Confirmation and counter-invitation (PLANUNG step 4c.5, EL14, EL15, IC1–IC8): OnInvite,
// admin.invites.pending and .confirm, timeout, back with the bit mutual.

import (
	"bytes"
	"context"
	"os"
	"path/filepath"
	"strings"
	"sync"
	"testing"
	"time"
)

func confirmDir(t *testing.T, b byte, profile string) string {
	return redeemDir(t, b, profile, map[string]any{"invite": map[string]any{"groups": []string{"visitors"}}})
}

func inviteTextOf(t *testing.T, dir string, peer PeerID, addr string, c InviteCreate) (Invite, string) {
	t.Helper()
	inv := redeemInvite(t, dir, peer, addr, c, time.Now())
	text, err := InviteText(inv)
	if err != nil {
		t.Fatal(err)
	}
	return inv, text
}

func heldRoots(t *testing.T, dir string) int {
	t.Helper()
	es, _ := os.ReadDir(filepath.Join(dir, "held"))
	n := 0
	for _, e := range es {
		if strings.HasSuffix(e.Name(), ".root") {
			n++
		}
	}
	return n
}

func runOrFail(t *testing.T, dir string, o RunOptions) *RunningNode {
	t.Helper()
	n, err := RunNode(filepath.Join(dir, "node.json"), o)
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { CloseNode(n) })
	return n
}

func TestInviteConfirmHook(t *testing.T) {
	aDir, bDir := confirmDir(t, 1, "classic"), confirmDir(t, 2, "classic")
	var mu sync.Mutex
	var seen []InvitePending
	a := runOrFail(t, aDir, RunOptions{Methods: redeemMethods, OnInvite: func(p InvitePending) bool {
		mu.Lock()
		seen = append(seen, p)
		mu.Unlock()
		return p.Label != nil && *p.Label == "ja"
	}})
	b := runOrFail(t, bDir, RunOptions{})
	ctx := context.Background()
	_, text := inviteTextOf(t, aDir, a.PeerID, a.Addresses[0], InviteCreate{Confirm: true, ConfirmSet: true, Label: "ja"})
	acc, err := AcceptInvite(ctx, b, text, nil)
	if err != nil {
		t.Fatal(err)
	}
	mu.Lock()
	if len(seen) != 1 || seen[0].Peer != b.PeerID {
		t.Fatalf("asked: %+v", seen)
	}
	mu.Unlock()
	if v, err := InvokeName(ctx, acc.Conn, "echo", []any{"hi"}); err != nil || v != "hi" {
		t.Fatal(v, err)
	}
	// B again: no second question
	if _, err := AcceptInvite(ctx, b, text, nil); err != nil {
		t.Fatal(err)
	}
	mu.Lock()
	if len(seen) != 1 {
		t.Fatal("asked again", len(seen))
	}
	mu.Unlock()
	_, no := inviteTextOf(t, aDir, a.PeerID, a.Addresses[0], InviteCreate{Confirm: true, ConfirmSet: true, Label: "nein"})
	if _, err := AcceptInvite(ctx, b, no, nil); errText(err) != "403 invite" {
		t.Fatal(errText(err))
	}
	for _, r := range LoadInviteRecords(aDir) {
		if r.Label != nil && *r.Label == "nein" && r.Uses != 1 {
			t.Fatal("a refusal uses nothing", r.Uses)
		}
	}
}

// A human takes long to confirm: the tokens of the inviting node count here all the same (8.7,
// PLANUNG GZ14).
func TestInviteConfirmSlow(t *testing.T) {
	rootID, _, _ := OwnRootID(seedOf(7), ProfileClassic)
	aDir := confirmDir(t, 1, "classic")
	// the node waits three times this long for tokens: it has given up before the confirmation
	bDir := redeemDir(t, 2, "classic", map[string]any{"invite": map[string]any{"groups": []string{"visitors"}},
		"roots": []string{RootIDText(rootID)}, "limits": map[string]any{"datalogTimeMs": 1000, "admissionS": 1}})
	idA, _ := NewIdentity(seedOf(1), ProfileClassic)
	os.Mkdir(filepath.Join(aDir, "held"), 0o700)
	if err := saveHeld(filepath.Join(aDir, "held"), accessToken(t, []byte(idA.PeerID), "echo")); err != nil {
		t.Fatal(err)
	}
	a := runOrFail(t, aDir, RunOptions{Methods: redeemMethods, OnInvite: func(InvitePending) bool {
		time.Sleep(3300 * time.Millisecond)
		return true
	}})
	b := runOrFail(t, bDir, RunOptions{Methods: redeemMethods})
	ctx := context.Background()
	_, text := inviteTextOf(t, aDir, a.PeerID, a.Addresses[0], InviteCreate{Confirm: true, ConfirmSet: true})
	if _, err := AcceptInvite(ctx, b, text, nil); err != nil {
		t.Fatal(err)
	}
	for end := time.Now().Add(3 * time.Second); ; time.Sleep(20 * time.Millisecond) {
		v, err := InvokeName(ctx, NodeConns(a, b.PeerID)[0], "echo", []any{"back"})
		if err == nil && v == "back" {
			return
		}
		if time.Now().After(end) {
			t.Fatal("still no right", v, err)
		}
	}
}

func TestInviteConfirmAdmin(t *testing.T) {
	dir := confirmDir(t, 1, "classic")
	s := serveA(t, dir)
	setInvite(s, newInviteHook(s.n, time.Now, 400*time.Millisecond))
	ms := AdminInviteMethods(s.n, s.admin, AdminInviteIDs, nil)
	pending := func() []map[string]any {
		var items []map[string]any
		for _, m := range ms {
			if m.Name == "admin.invites.pending" {
				if _, err := m.Stream(context.Background(), Request{Args: []any{false}}, nil, func(v any) error { items = append(items, v.(map[string]any)); return nil }); err != nil {
					t.Fatal(err)
				}
			}
		}
		return items
	}

	// no answer: 403 after the wait, audit declined
	slow := redeemInvite(t, dir, s.n.Identity.PeerID, s.addr, InviteCreate{Confirm: true, ConfirmSet: true}, time.Now())
	c := rawClient(t, "tcp", s.addr, ProfileClassic, s.n.Identity.PeerID, 3)
	if got := redeemCode(c, slow.Code); got != "403 invite" {
		t.Fatal(got)
	}
	var details []string
	for _, e := range ReadAudit(s.n.RPC.Audit, 0) {
		if e.Kind == "invite" {
			details = append(details, e.Detail)
		}
	}
	if strings.Join(details, ",") != "declined "+InviteID(slow.Code) {
		t.Fatal(details)
	}

	// pending shows it while it waits; confirm lets it through
	setInvite(s, newInviteHook(s.n, time.Now, 10*time.Second))
	ok := redeemInvite(t, dir, s.n.Identity.PeerID, s.addr, InviteCreate{Confirm: true, ConfirmSet: true}, time.Now())
	d := rawClient(t, "tcp", s.addr, ProfileClassic, s.n.Identity.PeerID, 4)
	done := make(chan string, 1)
	go func() { done <- redeemCode(d, ok.Code) }()
	var items []map[string]any
	for i := 0; i < 200 && len(items) == 0; i++ {
		time.Sleep(10 * time.Millisecond)
		items = pending()
	}
	idD, _ := NewIdentity(seedOf(4), ProfileClassic)
	id5, _ := NewIdentity(seedOf(5), ProfileClassic)
	if len(items) != 1 || items[0]["id"] != InviteID(ok.Code) || !bytes.Equal(items[0]["peer"].([]byte), []byte(idD.PeerID)) ||
		len(items[0]) != 5 {
		t.Fatal(items)
	}
	if _, err := adminInvoke(t, ms, "admin.invites.confirm", InviteID(ok.Code), []byte(id5.PeerID), true); errText(err) != "404 no waiting redemption" {
		t.Fatal(errText(err))
	}
	if _, err := adminInvoke(t, ms, "admin.invites.confirm", "zz", []byte(idD.PeerID), true); errText(err) != "400 id must be 16 lowercase hex characters" {
		t.Fatal(errText(err))
	}
	if _, err := adminInvoke(t, ms, "admin.invites.confirm", InviteID(ok.Code), []byte(idD.PeerID), true); err != nil {
		t.Fatal(err)
	}
	if got := <-done; got != "ok" {
		t.Fatal(got)
	}
	if v, err := InvokeName(context.Background(), d, "echo", []any{"x"}); err != nil || v != "x" {
		t.Fatal(v, err)
	}
	if len(pending()) != 0 {
		t.Fatal("still pending")
	}
}

func TestInviteMutual(t *testing.T) {
	for _, profile := range []string{"classic", "pq"} {
		t.Run(profile, func(t *testing.T) {
			aDir, bDir := confirmDir(t, 1, profile), confirmDir(t, 2, profile)
			a := runOrFail(t, aDir, RunOptions{Methods: redeemMethods})
			b := runOrFail(t, bDir, RunOptions{Methods: redeemMethods})
			ctx := context.Background()
			_, text := inviteTextOf(t, aDir, a.PeerID, a.Addresses[0], InviteCreate{Mutual: true})
			acc, err := AcceptInvite(ctx, b, text, []string{"visitors"})
			if err != nil {
				t.Fatal(err)
			}
			if !acc.Back {
				t.Fatal("no counter-token")
			}
			recs := LoadInviteRecords(bDir)
			if len(recs) != 1 || recs[0].Flags != InviteMutual || !bytes.Equal(recs[0].Redeemed[0].Peer, []byte(a.PeerID)) {
				t.Fatal(recs)
			}
			if heldRoots(t, aDir) != 1 {
				t.Fatal("A has no counter-token in held/")
			}
			// A calls B: the group, not more; over the preferred connection (B is connected to A
			// since the redemption, a second one would go away as a duplicate, 5.2)
			conn, err := NodeConnect(ctx, a, b.PeerID, ConnectOptions{Addrs: [][]byte{mustMa(t, "/ip4/127.0.0.1/tcp/"+b.Addresses[0][strings.LastIndex(b.Addresses[0], ":")+1:])}})
			if err != nil {
				t.Fatal(err)
			}
			if v, err := InvokeName(ctx, conn, "echo", []any{"back"}); err != nil || v != "back" {
				t.Fatal(v, err)
			}
			if _, err := InvokeName(ctx, conn, "secret", nil); errText(err) != "403" {
				t.Fatal(errText(err))
			}
			// accepting again uses the same counter-token
			if _, err := AcceptInvite(ctx, b, text, []string{"visitors"}); err != nil {
				t.Fatal(err)
			}
			if len(LoadInviteRecords(bDir)) != 1 {
				t.Fatal("second counter-token")
			}
			// without the bit mutual: nothing goes back
			_, plain := inviteTextOf(t, aDir, a.PeerID, a.Addresses[0], InviteCreate{})
			q, err := AcceptInvite(ctx, b, plain, []string{"visitors"})
			if err != nil || q.Back || len(LoadInviteRecords(bDir)) != 1 {
				t.Fatal(err, q.Back)
			}
			if _, err := AcceptInvite(ctx, b, plain, []string{"admins"}); errText(err) != "400 back-groups[0]: scope" {
				t.Fatal(errText(err))
			}
			// a refused redemption revokes a new counter-token
			_, used := inviteTextOf(t, aDir, a.PeerID, a.Addresses[0], InviteCreate{Mutual: true})
			c := runOrFail(t, confirmDir(t, 3, profile), RunOptions{})
			if _, err := AcceptInvite(ctx, c, used, nil); err != nil {
				t.Fatal(err)
			}
			os.RemoveAll(filepath.Join(bDir, InviteDir))
			if _, err := AcceptInvite(ctx, b, used, []string{"visitors"}); errText(err) != "403 invite" {
				t.Fatal(errText(err))
			}
			if len(LoadInviteRecords(bDir)) != 0 {
				t.Fatal("revoked counter-token: record stays")
			}
		})
	}
}

func TestInviteBackHolder(t *testing.T) {
	aDir, bDir := confirmDir(t, 1, "classic"), confirmDir(t, 2, "classic")
	a := runOrFail(t, aDir, RunOptions{Methods: redeemMethods})
	loaded, err := LoadNodeConfig(filepath.Join(bDir, "node.json"))
	if err != nil {
		t.Fatal(err)
	}
	nb, err := NodeFromConfig(loaded, time.Now())
	if err != nil {
		t.Fatal(err)
	}
	inv := redeemInvite(t, aDir, a.PeerID, a.Addresses[0], InviteCreate{Mutual: true}, time.Now())
	c := rawClient(t, "tcp", a.Addresses[0], ProfileClassic, a.PeerID, 2)
	issue := func(holder PeerID) any {
		b, err := IssueInviteToken(nb.InviteRoot, InviteGrant{Holder: []byte(holder), Groups: []string{"visitors"}, Node: []byte(nb.Identity.PeerID), ValidS: 3600}, time.Now())
		if err != nil {
			t.Fatal(err)
		}
		return BundleValue(b)
	}
	for _, x := range []struct {
		back any
		want string
	}{
		{[]any{nb.InviteRoot.ID, issue(nb.Identity.PeerID)}, "400 back rejected: holder"},
		{[]any{[]byte{1, 2, 3}, issue(a.PeerID)}, "400 back rejected: root"},
		{[]any{"x"}, "400 back must be [root-id, token-result]"},
	} {
		if got := redeemCode(c, inv.Code, x.back); got != x.want {
			t.Fatal(got, "want", x.want)
		}
	}
	if LoadInviteRecords(aDir)[0].Uses != 1 {
		t.Fatal("a refused back used the invitation")
	}
	if got := redeemCode(c, inv.Code, []any{nb.InviteRoot.ID, issue(a.PeerID)}); got != "ok" {
		t.Fatal(got)
	}
	if heldRoots(t, aDir) != 1 {
		t.Fatal("back not kept")
	}
}
