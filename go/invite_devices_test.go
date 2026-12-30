package alligator

// Own devices (PLANUNG step 4c.6b, EL23–EL25, IG1–IG12) with three nodes: H and L are own
// devices (roots swapped, invites/devices), B a contact invited by H. B also calls at L,
// renews at L when H is gone, a revocation on L reaches H (at once or at the next contact),
// "H lost" on L tells B, and reports from others get 403.

import (
	"bytes"
	"context"
	"encoding/hex"
	"encoding/json"
	"errors"
	"net"
	"os"
	"path/filepath"
	"slices"
	"testing"
	"time"
)

func devicesDir(t *testing.T, b byte, profile string) string {
	return redeemDir(t, b, profile, map[string]any{"invite": map[string]any{"groups": []string{"visitors"}},
		"limits": map[string]any{"datalogTimeMs": 1000, "admissionS": 1}})
}

// tokenClient: a connection with its own identity and the given tokens.
func tokenClient(t *testing.T, addr string, profile Profile, remote PeerID, seed []byte, tokens []TokenBundle) *RPCConn {
	t.Helper()
	c, err := tryTokenClient(t, addr, profile, remote, seed, tokens)
	if err != nil {
		t.Fatal(err)
	}
	return c
}

func tryTokenClient(t *testing.T, addr string, profile Profile, remote PeerID, seed []byte, tokens []TokenBundle) (*RPCConn, error) {
	t.Helper()
	cfg := HandshakeConfig{Profile: profile, AppKey: "test", Seed: seed, Remote: remote}
	sc, err := DialHello(context.Background(), "tcp", addr, cfg, Hello{TokenRefs: TokenRefsOf(tokens)})
	if err != nil {
		return nil, err
	}
	svc, _ := NewService(nil)
	c := ServeRPC(sc, svc, RPCConfig{Tokens: tokens})
	t.Cleanup(func() { CloseRPC(c) })
	return c, nil
}

func TestInviteDevices(t *testing.T) {
	for _, profile := range []string{"classic", "pq"} {
		t.Run(profile, func(t *testing.T) {
			prof := ProfilePQ
			if profile == "classic" {
				prof = ProfileClassic
			}
			ctx := context.Background()
			hDir, lDir, bDir := devicesDir(t, 1, profile), devicesDir(t, 2, profile), devicesDir(t, 3, profile)
			h := runOrFail(t, hDir, RunOptions{Methods: redeemMethods})
			l := runOrFail(t, lDir, RunOptions{Methods: redeemMethods})
			b := runOrFail(t, bDir, RunOptions{Methods: redeemMethods})
			admin := func(n *RunningNode) []ServiceMethod { return AdminInviteMethods(n.Setup, n.Admin, AdminInviteIDs, nil) }
			call := func(n *RunningNode, name string, args ...any) (any, error) {
				return adminInvoke(t, admin(n), name, args...)
			}
			maOf := func(n *RunningNode) []byte {
				_, port, _ := net.SplitHostPort(n.Addresses[0])
				return mustMa(t, "/ip4/127.0.0.1/tcp/"+port)
			}
			textOf := func(n *RunningNode, dir string, c InviteCreate) string {
				_, text := inviteTextOf(t, dir, n.PeerID, n.Addresses[0], c)
				return text
			}
			roots := func(dir string) string {
				raw, _ := os.ReadFile(filepath.Join(dir, "node.json"))
				var m map[string]any
				json.Unmarshal(raw, &m)
				out, _ := json.Marshal(m["roots"])
				return string(out)
			}
			redeemedBy := func(dir string, p []byte) int {
				k := 0
				for _, r := range LoadInviteRecords(dir) {
					if slices.ContainsFunc(r.Redeemed, func(x InviteRedemption) bool { return bytes.Equal(x.Peer, p) }) {
						k++
					}
				}
				return k
			}

			// H invites L as an own device: the roots are swapped, both know the other
			accL, err := AcceptDevice(ctx, l, textOf(h, hDir, InviteCreate{Device: true}))
			if err != nil || !accL.Device || !accL.Back {
				t.Fatal(accL.Device, accL.Back, err)
			}
			hRoot, _ := LoadInviteRoot(hDir, prof)
			lRoot, _ := LoadInviteRoot(lDir, prof)
			if d := LoadInviteDevices(hDir).Devices; len(d) != 1 || !bytes.Equal(d[0].Peer, []byte(l.PeerID)) || !bytes.Equal(d[0].RootID, lRoot.ID) || d[0].Lost {
				t.Fatal("H's devices", d)
			}
			if d := LoadInviteDevices(lDir).Devices; len(d) != 1 || !bytes.Equal(d[0].Peer, []byte(h.PeerID)) || !bytes.Equal(d[0].RootID, hRoot.ID) {
				t.Fatal("L's devices", d)
			}
			if got := roots(hDir); got != `[{"id":"`+RootIDText(lRoot.ID)+`","scope":{"groups":["visitors"],"prefixes":[]}}]` {
				t.Fatal(got)
			}
			if got := roots(lDir); got != `[{"id":"`+RootIDText(hRoot.ID)+`","scope":{"groups":["visitors"],"prefixes":[]}}]` {
				t.Fatal(got)
			}
			if v, err := call(l, "admin.invites.devices"); err != nil || len(v.([]any)) != 1 || v.([]any)[0].(map[string]any)["lost"] != false {
				t.Fatal(v, err)
			}

			// H invites B (mutual, 1 h): anywhere by default now; B learns L as H's device
			textB := textOf(h, hDir, InviteCreate{Mutual: true, ValidS: 3600})
			if i := slices.IndexFunc(LoadInviteRecords(hDir), func(r InviteRecord) bool { return r.ValidS == 3600 }); i < 0 || !LoadInviteRecords(hDir)[i].Anywhere {
				t.Fatal("anywhere by default with own devices")
			}
			accB, err := AcceptInvite(ctx, b, textB, []string{"visitors"})
			if err != nil || len(accB.Devices) != 1 || accB.Devices[0] != l.PeerID {
				t.Fatal(accB.Devices, err)
			}
			if f, ok := loadHeldFrom(HeldDir(filepath.Join(bDir, "node.json")), accB.Ref); !ok || len(f.Devices) != 1 || f.Devices[0] != l.PeerID {
				t.Fatal(".from", f)
			}

			// B calls at L with H's token
			bToL, err := NodeDial(ctx, b, l.PeerID, [][]byte{maOf(l)})
			if err != nil {
				t.Fatal(err)
			}
			if v, err := InvokeName(ctx, bToL, "echo", []any{"l"}); err != nil || v != "l" {
				t.Fatal(v, err)
			}

			// C redeems at H and L; revoking C on L reaches H at once
			c := rawClient(t, "tcp", h.Addresses[0], prof, h.PeerID, 4)
			if got := redeemCode(c, textCode(t, textOf(h, hDir, InviteCreate{}))); got != "ok" {
				t.Fatal(got)
			}
			cl := rawClient(t, "tcp", l.Addresses[0], prof, l.PeerID, 4)
			if got := redeemCode(cl, textCode(t, textOf(l, lDir, InviteCreate{}))); got != "ok" {
				t.Fatal(got)
			}
			cID, _ := NewIdentity(seedOf(4), prof)
			recOf := func(dir string, p PeerID) string {
				for _, r := range LoadInviteRecords(dir) {
					if slices.ContainsFunc(r.Redeemed, func(x InviteRedemption) bool { return bytes.Equal(x.Peer, []byte(p)) }) {
						return r.ID()
					}
				}
				t.Fatal("no record of", p)
				return ""
			}
			if v, err := call(l, "admin.invites.revoke", recOf(lDir, cID.PeerID)); err != nil || v != uint64(1) {
				t.Fatal(v, err)
			}
			eventually(t, "H revokes C too", func() bool { return redeemedBy(hDir, []byte(cID.PeerID)) == 0 })

			// a report from a peer that is no own device: 403
			if _, err := Invoke(ctx, cl, MethodDevicesRevoke, []any{[]byte(cID.PeerID)}); errText(err) != "403" {
				t.Fatal(errText(err))
			}
			if _, err := Invoke(ctx, bToL, MethodDevicesLost, []any{[]byte(h.PeerID)}); errText(err) != "403 not an own device" {
				t.Fatal(errText(err))
			}

			// H is gone, and B's token is 45 minutes old: B renews at L (first H, then L), the new one comes from L's root
			CloseNode(h)
			if n := RenewInvites(ctx, b, time.Now().Add(45*time.Minute)); n != 0 {
				t.Fatal("due by B's clock, but not by that of L (IW1)", n)
			}
			CloseNode(b)
			bHeld := HeldDir(filepath.Join(bDir, "node.json"))
			from, _ := loadHeldFrom(bHeld, accB.Ref)
			ago := time.Now().Add(-45 * time.Minute)
			from.At = uint64(ago.Unix())
			aged, err := IssueInviteToken(hRoot, InviteGrant{Holder: []byte(b.PeerID), Groups: []string{"visitors"}, ValidS: 3600}, ago)
			if err != nil {
				t.Fatal(err)
			}
			b.Setup.mu.Lock()
			_, err = keepInviteToken(b.Setup, hRoot.ID, aged, from)
			removeHeld(b.Setup, accB.Ref)
			b.Setup.mu.Unlock()
			if err != nil {
				t.Fatal(err)
			}
			b = runOrFail(t, bDir, RunOptions{Methods: redeemMethods})
			if _, err := NodeDial(ctx, b, l.PeerID, [][]byte{maOf(l)}); err != nil {
				t.Fatal(err)
			}
			if n := RenewInvites(ctx, b, time.Now()); n != 1 {
				t.Fatal("renewed", n)
			}
			b.Setup.mu.Lock()
			held := slices.Clone(b.Setup.held)
			b.Setup.mu.Unlock()
			var renewedRef []byte
			for _, x := range held {
				if f, ok := loadHeldFrom(bHeld, TokenRef(x.Token)); ok && f.Peer == l.PeerID {
					renewedRef = TokenRef(x.Token)
					if len(f.Devices) != 1 || f.Devices[0] != h.PeerID {
						t.Fatal("devices of L", f.Devices)
					}
					wantEqual(t, "B still knows who invited", f.Inviter, h.PeerID)
				}
			}
			if renewedRef == nil {
				t.Fatal("the renewed token comes from L")
			}
			if redeemedBy(lDir, []byte(b.PeerID)) != 1 {
				t.Fatal("L has a record for B")
			}
			for _, r := range LoadInviteRecords(lDir) {
				if slices.ContainsFunc(r.Redeemed, func(x InviteRedemption) bool { return bytes.Equal(x.Peer, []byte(b.PeerID)) }) {
					wantEqual(t, "with the validity H gave", []any{r.ValidS, r.Via}, []any{uint64(3600), [][]byte{[]byte(h.PeerID)}})
				}
			}
			bToL2, err := NodeDial(ctx, b, l.PeerID, [][]byte{maOf(l)})
			if err != nil {
				t.Fatal(err)
			}
			if v, err := InvokeName(ctx, bToL2, "echo", []any{"l2"}); err != nil || v != "l2" {
				t.Fatal(v, err)
			}

			// D redeems at L; revoking D while H is away waits, then goes out at the next contact
			dl := rawClient(t, "tcp", l.Addresses[0], prof, l.PeerID, 5)
			if got := redeemCode(dl, textCode(t, textOf(l, lDir, InviteCreate{}))); got != "ok" {
				t.Fatal(got)
			}
			dID, _ := NewIdentity(seedOf(5), prof)
			if v, err := call(l, "admin.invites.revoke", recOf(lDir, dID.PeerID)); err != nil || v != uint64(1) {
				t.Fatal(v, err)
			}
			if v, _ := call(l, "admin.invites.devices"); v.([]any)[0].(map[string]any)["waiting"] != uint64(1) {
				t.Fatal("waiting", v)
			}
			h = runOrFail(t, hDir, RunOptions{Methods: redeemMethods})
			if _, err := NodeDial(ctx, l, h.PeerID, [][]byte{maOf(h)}); err != nil {
				t.Fatal(err)
			}
			eventually(t, "delivered at the next contact", func() bool {
				l.Setup.mu.Lock()
				defer l.Setup.mu.Unlock()
				return len(LoadInviteDevices(lDir).Devices[0].Todo) == 0
			})
			CloseNode(h)

			// H lost on L: H's root goes, L revokes its token for H and the one it gave B for a token of H's root
			// (a thief with H could have asked for one like it), B is told and revokes its counter-token
			v, err := call(l, "admin.invites.lost", []byte(h.PeerID))
			if err != nil {
				t.Fatal(err)
			}
			// the token for H, and the one L renewed for it; B got node.invite.gone at once, and the network gets a new key
			if m := v.(map[string]any); m["revoked"] != uint64(2) || m["waiting"] != uint64(0) || m["renewed"] != true {
				t.Fatal(m)
			}
			if redeemedBy(lDir, []byte(b.PeerID)) != 0 {
				t.Fatal("L has no record for B any more")
			}
			if got := roots(lDir); got != "[]" {
				t.Fatal(got)
			}
			if !LoadInviteDevices(lDir).Devices[0].Lost {
				t.Fatal("not lost")
			}
			if redeemedBy(bDir, []byte(h.PeerID)) != 0 {
				t.Fatal("B revoked its counter-token for H")
			}
			if f, _ := loadHeldFrom(bHeld, renewedRef); len(f.Lost) != 1 || f.Lost[0] != h.PeerID {
				t.Fatal("B marks H lost", f)
			}
			if _, err := call(l, "admin.invites.lost", []byte(h.PeerID)); errText(err) != "400 device already lost" {
				t.Fatal(errText(err))
			}
			if _, err := call(l, "admin.invites.lost", []byte(b.PeerID)); errText(err) != "404 unknown device" {
				t.Fatal(errText(err))
			}

			// H can no longer report L lost: it is excluded, L does not even finish the handshake (2.6)
			hSeed, _ := os.ReadFile(filepath.Join(hDir, "node.seed"))
			seed, _ := hex.DecodeString(string(bytes.TrimSpace(hSeed)))
			hHeld, _ := LoadHeld(HeldDir(filepath.Join(hDir, "node.json")))
			if _, err := tryTokenClient(t, l.Addresses[0], prof, l.PeerID, seed, hHeld); !errors.Is(err, ErrHandshake) {
				t.Fatal("H reaches L", err)
			}
			if !IsExcluded(watchRead(t, l), []byte(h.PeerID)) {
				t.Fatal("H is not excluded")
			}
			// all B had rested on the word of H: it needs a new invitation, and does not get the new key (IW1)
			if _, err := InvokeName(ctx, bToL2, "echo", []any{"l3"}); codeOfErr(err) != CodeForbidden {
				t.Fatal("B still calls at L", err)
			}
			wantEqual(t, "renewals at B", len(watchRead(t, b).Renewals), 0)
			// a new one brings it back
			if _, err := AcceptInvite(ctx, b, textOf(l, lDir, InviteCreate{}), nil); err != nil {
				t.Fatal(err)
			}
			eventually(t, "B heard of it", func() bool { return IsExcluded(watchRead(t, b), []byte(h.PeerID)) })
			if _, err := tryTokenClient(t, b.Addresses[0], prof, b.PeerID, seed, hHeld); !errors.Is(err, ErrHandshake) {
				t.Fatal("H reaches B", err)
			}
		})
	}
}

// A revocation reaches the other device before its old token can be renewed there (PLANUNG IW1).
func TestInviteRevocationBeforeRenewing(t *testing.T) {
	ctx := context.Background()
	hDir, lDir := devicesDir(t, 1, "classic"), devicesDir(t, 2, "classic")
	h, l := runOrFail(t, hDir, RunOptions{Methods: redeemMethods}), runOrFail(t, lDir, RunOptions{Methods: redeemMethods})
	_, text := inviteTextOf(t, hDir, h.PeerID, h.Addresses[0], InviteCreate{Device: true})
	if _, err := AcceptDevice(ctx, l, text); err != nil {
		t.Fatal(err)
	}
	// a guest of H whose token is due, H has it in a record
	hRoot, err := LoadInviteRoot(hDir, ProfileClassic)
	if err != nil {
		t.Fatal(err)
	}
	guest, now := peerOf(4), time.Now()
	aged, err := IssueInviteToken(hRoot, InviteGrant{Holder: guest, Groups: []string{"visitors"}, ValidS: 3600}, now.Add(-45*time.Minute))
	if err != nil {
		t.Fatal(err)
	}
	inv, _ := inviteTextOf(t, hDir, h.PeerID, h.Addresses[0], InviteCreate{ValidS: 3600})
	r, ok := inviteRecordOf(hDir, InviteID(inv.Code), InviteCodeHash(inv.Code))
	if !ok {
		t.Fatal("no record")
	}
	r.Redeemed = []InviteRedemption{{Peer: guest, Time: uint64(now.Unix()) - 2700, Until: uint64(now.Unix()) + 900, Tokens: []TokenBundle{aged}}}
	if err := SaveInviteRecord(hDir, r); err != nil {
		t.Fatal(err)
	}
	c := tokenClient(t, l.Addresses[0], ProfileClassic, l.PeerID, seedOf(4), []TokenBundle{aged})
	if v, err := InvokeName(ctx, c, "echo", []any{uint64(1)}); err != nil || v != uint64(1) {
		t.Fatal(v, err)
	}
	// another connection of L is asking about the root right now: what that one knows may be older
	store := l.Setup.RPC.Revocations
	store.mu.Lock()
	store.roots[hex.EncodeToString(hRoot.ID)].polling = true
	store.mu.Unlock()
	if v, err := adminInvoke(t, AdminInviteMethods(h.Setup, h.Admin, AdminInviteIDs, nil), "admin.invites.revoke", r.ID(), guest); err != nil || v != uint64(1) {
		t.Fatal(v, err)
	}
	eventually(t, "L was told", func() bool {
		h.Setup.mu.Lock()
		defer h.Setup.mu.Unlock()
		return len(LoadInviteDevices(hDir).Devices[0].Todo) == 0
	})
	_, err = Invoke(ctx, c, MethodInviteRenew, []any{TokenRef(aged.Token)})
	wantEqual(t, "renewing the old one, no longer admitted", errText(err), "403")
	_, err = InvokeName(ctx, c, "echo", []any{uint64(2)})
	wantEqual(t, "calling", codeOfErr(err), uint64(CodeForbidden))
}

func textCode(t *testing.T, text string) []byte {
	t.Helper()
	inv, err := ParseInvite(text)
	if err != nil {
		t.Fatal(err)
	}
	return inv.Code
}

// A list of devices that cannot be read names perhaps a lost one: no change replaces it by an empty one.
func TestInviteDevicesUnreadable(t *testing.T) {
	dir := shareDevices(t, shareDir(t, 1, familyInvites), shareDevice(t, 2, false), shareDevice(t, 3, true))
	n, file := shareTrust(t, dir).Setup, filepath.Join(dir, InviteDir, InviteDevicesFile)
	if err := os.WriteFile(file, []byte("broken"), 0o600); err != nil {
		t.Fatal(err)
	}
	n.mu.Lock()
	defer n.mu.Unlock()
	_, lost := loseDevice(n, peerOf(2), true)
	for what, err := range map[string]error{
		"a device is lost":     lost,
		"a contact is revoked": tellRevoked(n, [][]byte{peerOf(9)}, DeviceOpRevoke),
		"one more device":      addDevice(n, storesPeer(4), shareRoot(t, 104).ID, nil),
	} {
		if codeOfErr(err) != CodeInternal {
			t.Errorf("%s: %v", what, err)
		}
	}
	left, err := os.ReadFile(file)
	wantEqual(t, "the file", []any{string(left), err}, []any{"broken", nil})
}

// The other devices hear of a loss, also if the key could not be renewed where it was reported.
func TestInviteLostToldAfterError(t *testing.T) {
	a := shareDevices(t, shareDir(t, 1, familyInvites), shareDevice(t, 2, false), shareDevice(t, 3, false))
	b := shareDevices(t, shareDir(t, 2, familyInvites), shareDevice(t, 1, false), shareDevice(t, 3, false))
	na, nb := shareStart(t, a, nil), shareStart(t, b, nil)
	shareDial(t, nb, na)
	na.Setup.OnLost = func(PeerID, bool) (bool, error) { return false, NewCallError(CodeInternal, "no new key") }
	_, err := adminInvoke(t, AdminInviteMethods(na.Setup, na.Admin, AdminInviteIDs, nil), "admin.invites.lost", peerOf(3))
	wantEqual(t, "the error", errText(err), "500 no new key")
	nb.Setup.mu.Lock()
	defer nb.Setup.mu.Unlock()
	d := LoadInviteDevices(b).Devices
	wantEqual(t, "the other device knows it", []bool{len(d) == 2, d[1].Lost}, []bool{true, true})
}
