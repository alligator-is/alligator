package alligator

// Renewing tokens of invitations (PLANUNG step 4c.6, EL17, IR1–IR7): node.invite.renew at A
// only in the last third, the same groups, both tokens in the record, revocation of both; a
// foreign token gets 403; B renews by itself with held/<ref>.from.

import (
	"context"
	"encoding/hex"
	"fmt"
	"os"
	"path/filepath"
	"regexp"
	"strings"
	"testing"
	"time"

	"github.com/eclipse-biscuit/biscuit-go/v2"
)

func TestInviteRenew(t *testing.T) {
	for _, profile := range []string{"classic", "pq"} {
		t.Run(profile, func(t *testing.T) {
			prof := ProfilePQ
			if profile == "classic" {
				prof = ProfileClassic
			}
			other, err := NewRootKey(seedOf(7), prof)
			if err != nil {
				t.Fatal(err)
			}
			local := filepath.Join(t.TempDir(), "a.sock")
			if strings.HasPrefix(os.Getenv("OS"), "Windows") {
				local = fmt.Sprintf(`\\.\pipe\alligator-renew-%s-%d`, profile, time.Now().UnixNano())
			}
			aDir := redeemDir(t, 1, profile, map[string]any{"invite": map[string]any{"groups": []string{"visitors"}}, "roots": []string{RootIDText(other.ID)}, "local": local})
			bDir := redeemDir(t, 2, profile, nil)
			a := runOrFail(t, aDir, RunOptions{Methods: redeemMethods})
			b := runOrFail(t, bDir, RunOptions{})
			ctx := context.Background()
			_, text := inviteTextOf(t, aDir, a.PeerID, a.Addresses[0], InviteCreate{ValidS: 3600})
			acc, err := AcceptInvite(ctx, b, text, nil)
			if err != nil {
				t.Fatal(err)
			}
			oldRef := hex.EncodeToString(acc.Ref)
			raw, err := os.ReadFile(filepath.Join(bDir, "held", oldRef+".from"))
			// it came into the network through a, as a guest (2.6)
			if err != nil || !regexp.MustCompile(`^\S+ \d+\nkey\nguest\nsettled\n$`).Match(raw) {
				t.Fatalf("%q %v", raw, err)
			}
			renew := func(c *RPCConn, args ...any) string {
				_, err := Invoke(ctx, c, MethodInviteRenew, args)
				return errText(err)
			}

			// fresh: not due, also with the ref; a wrong argument
			if got := renew(acc.Conn); got != "403 not due" {
				t.Fatal(got)
			}
			if got := renew(acc.Conn, acc.Ref); got != "403 not due" {
				t.Fatal(got)
			}
			if got := renew(acc.Conn, []byte{1, 2, 3}); got != "400 [? token-ref]" {
				t.Fatal(got)
			}
			if n := RenewInvites(ctx, b, time.Now()); n != 0 {
				t.Fatal("B: not due yet", n)
			}

			// A's clock 45 minutes on: 15 minutes left of 60, B's clock as well
			later := time.Now().Add(45 * time.Minute)
			r := LoadInviteRecords(aDir)[0]
			r.Redeemed[0].Until = uint64(time.Now().Unix()) + 900
			if err := SaveInviteRecord(aDir, r); err != nil {
				t.Fatal(err)
			}
			if n := RenewInvites(ctx, b, later); n != 1 {
				t.Fatal("renewed", n)
			}
			b.Setup.mu.Lock()
			held := append([]TokenBundle(nil), b.Setup.held...)
			b.Setup.mu.Unlock()
			if len(held) != 1 {
				t.Fatal(len(held))
			}
			newRef := hex.EncodeToString(TokenRef(held[0].Token))
			for _, ext := range []string{"", ".root", ".from"} {
				if _, err := os.Stat(filepath.Join(bDir, "held", oldRef+ext)); err == nil {
					t.Fatal("old token still in held/", ext)
				}
				if _, err := os.Stat(filepath.Join(bDir, "held", newRef+ext)); err != nil {
					t.Fatal("new token missing", ext)
				}
			}
			if raw, _ := os.ReadFile(filepath.Join(bDir, "held", newRef+".from")); !strings.HasSuffix(string(raw), "\nkey\nguest\nsettled\n") {
				t.Fatalf("it does not say any more through whom it came: %q", raw)
			}
			tok, _ := biscuit.Unmarshal(held[0].Token)
			if !strings.Contains(tok.String(), `group("visitors")`) {
				t.Fatal(tok.String())
			}
			if exp, ok := tokenExpiry(held[0].Token); !ok || exp.Before(time.Now().Add(58*time.Minute)) {
				t.Fatal("no new expiry", exp)
			}
			if n := len(LoadInviteRecords(aDir)[0].Redeemed[0].Tokens); n != 2 {
				t.Fatal("tokens in the record", n)
			}
			// B again at once: A says not due, and no second attempt within the hour
			if n := RenewInvites(ctx, b, later); n != 0 {
				t.Fatal(n)
			}

			// with the new token over a new connection: echo works
			port := a.Addresses[0][strings.LastIndex(a.Addresses[0], ":")+1:]
			conn, err := NodeDial(ctx, b, a.PeerID, [][]byte{mustMa(t, "/ip4/127.0.0.1/tcp/"+port)})
			if err != nil {
				t.Fatal(err)
			}
			if v, err := InvokeName(ctx, conn, "echo", []any{"hi"}); err != nil || v != "hi" {
				t.Fatal(v, err)
			}

			// a foreign token (another root, admitted): 403
			c, _ := NewIdentity(seedOf(3), prof)
			code, err := InviteTokenCode(InviteGrant{Holder: []byte(c.PeerID), Groups: []string{"visitors"}, ValidS: 3600}, time.Now())
			if err != nil {
				t.Fatal(err)
			}
			ft, err := IssueTokenCode(other, code)
			if err != nil {
				t.Fatal(err)
			}
			if ft.Seal != nil {
				ft.RootPQKey = other.PQKey
			}
			cfg := HandshakeConfig{Profile: prof, AppKey: "test", Seed: seedOf(3), Remote: a.PeerID}
			sc, err := DialHello(ctx, "tcp", a.Addresses[0], cfg, Hello{TokenRefs: TokenRefsOf([]TokenBundle{ft})})
			if err != nil {
				t.Fatal(err)
			}
			svc, _ := NewService(nil)
			cc := ServeRPC(sc, svc, RPCConfig{Tokens: []TokenBundle{ft}})
			t.Cleanup(func() { CloseRPC(cc) })
			if v, err := InvokeName(ctx, cc, "echo", []any{"c"}); err != nil || v != "c" {
				t.Fatal("C is admitted with its token", v, err)
			}
			if got := renew(cc); got != "403 no redemption" {
				t.Fatal(got)
			}

			// revocation over the admin API hits old and new
			ms := AdminInviteMethods(a.Setup, a.Admin, AdminInviteIDs, nil)
			id := LoadInviteRecords(aDir)[0].ID()
			if v, err := adminInvoke(t, ms, "admin.invites.revoke", id); err != nil || v != uint64(2) {
				t.Fatal(v, err)
			}
			if got := renew(conn); got != "403" { // no longer admitted
				t.Fatal(got)
			}
		})
	}
}
