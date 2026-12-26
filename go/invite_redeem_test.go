package alligator

// Redeeming invitations (PLANUNG step 4c.4, EL9–EL12, EL16, EL18, EL19): $invite at A,
// AcceptInvite at B, admission, brakes, HELLO without code, revoke and privacy.

import (
	"bytes"
	"context"
	"crypto/rand"
	"encoding/hex"
	"encoding/json"
	"errors"
	"fmt"
	"net"
	"os"
	"path/filepath"
	"regexp"
	"strings"
	"sync"
	"testing"
	"time"
)

var redeemMethods = []ServiceMethod{
	{Name: "echo", ID: 8, Handler: func(_ context.Context, r Request) (any, error) { return r.Args[0], nil }},
	{Name: "secret", ID: 9, Handler: func(context.Context, Request) (any, error) { return "secret", nil }},
}

// redeemDir: A with invite (group visitors may call echo), B without.
func redeemDir(t *testing.T, b byte, profile string, extra map[string]any) string {
	t.Helper()
	dir := t.TempDir()
	os.WriteFile(filepath.Join(dir, "node.seed"), []byte(hex.EncodeToString(seedOf(b))+"\n"), 0o600)
	os.WriteFile(filepath.Join(dir, "access.datalog"), []byte(`group_right("visitors", "echo");`+"\n"), 0o600)
	cfg := map[string]any{"v": 1, "seed": "node.seed", "appKey": "test", "profile": profile, "listen": []string{"/ip4/127.0.0.1/tcp/0"},
		"mdns": false, "local": false, "access": "access.datalog", "limits": map[string]any{"datalogTimeMs": 1000}}
	for k, v := range extra {
		cfg[k] = v
	}
	raw, _ := json.Marshal(cfg)
	if err := os.WriteFile(filepath.Join(dir, "node.json"), raw, 0o600); err != nil {
		t.Fatal(err)
	}
	return dir
}

// redeemInvite writes an invitation into A's folder (as admin.invites.create does).
func redeemInvite(t *testing.T, dir string, peer PeerID, addr string, c InviteCreate, at time.Time) Invite {
	t.Helper()
	_, port, _ := net.SplitHostPort(addr)
	c.Groups = []string{"visitors"}
	_, text, err := CreateInvite(dir, &InviteConfig{Groups: []string{"visitors"}}, peer, "test", [][]byte{mustMa(t, "/ip4/127.0.0.1/tcp/"+port)}, c, at, nil)
	if err != nil {
		t.Fatal(err)
	}
	inv, err := ParseInvite(text)
	if err != nil {
		t.Fatal(err)
	}
	return inv
}

// rawClient: a connection with its own identity, without tokens.
func rawClient(t *testing.T, network, addr string, profile Profile, remote PeerID, s byte) *RPCConn {
	t.Helper()
	cfg := HandshakeConfig{Profile: profile, AppKey: "test", Seed: seedOf(s), Remote: remote}
	var sc *SecureConn
	var err error
	if network == "local" {
		sc, err = DialHelloLocal(context.Background(), addr, cfg, Hello{})
	} else {
		sc, err = DialHello(context.Background(), network, addr, cfg, Hello{})
	}
	if err != nil {
		t.Fatal(err)
	}
	svc, _ := NewService(nil)
	c := ServeRPC(sc, svc, RPCConfig{})
	t.Cleanup(func() { CloseRPC(c) })
	return c
}

func errText(err error) string {
	var ce *CallError
	if errors.As(err, &ce) {
		if ce.Message == "" {
			return fmt.Sprint(ce.Code)
		}
		return fmt.Sprintf("%d %s", ce.Code, ce.Message)
	}
	if err == nil {
		return "ok"
	}
	return err.Error()
}

func redeemCode(c *RPCConn, args ...any) string {
	_, err := Invoke(context.Background(), c, MethodInvite, args)
	return errText(err)
}

func TestInviteRedeem(t *testing.T) {
	for _, profile := range []string{"classic", "pq"} {
		t.Run(profile, func(t *testing.T) {
			aDir := redeemDir(t, 1, profile, map[string]any{"invite": map[string]any{"groups": []string{"visitors"}}})
			bDir := redeemDir(t, 2, profile, nil)
			a, err := RunNode(filepath.Join(aDir, "node.json"), RunOptions{Methods: redeemMethods})
			if err != nil {
				t.Fatal(err)
			}
			defer CloseNode(a)
			b, err := RunNode(filepath.Join(bDir, "node.json"), RunOptions{})
			if err != nil {
				t.Fatal(err)
			}
			defer CloseNode(b)
			ctx := context.Background()
			addr := a.Addresses[0]
			inv := redeemInvite(t, aDir, a.PeerID, addr, InviteCreate{}, time.Now())
			text, _ := InviteText(inv)

			// B accepts: in profile pq the first contact fetches the static key (no static-ek in the invite)
			acc, err := AcceptInvite(ctx, b, text, nil)
			if err != nil {
				t.Fatal(err)
			}
			if acc.Peer != a.PeerID {
				t.Fatal("peer")
			}
			if v, err := InvokeName(ctx, acc.Conn, "echo", []any{"hi"}); err != nil || v != "hi" {
				t.Fatal("admitted at once (EL12):", v, err)
			}
			if _, err := InvokeName(ctx, acc.Conn, "secret", nil); codeOfErr(err) != CodeForbidden {
				t.Fatal(err)
			}
			ref := hex.EncodeToString(acc.Ref)
			if _, err := os.Stat(filepath.Join(bDir, "held", ref)); err != nil {
				t.Fatal(err)
			}
			rootText, _ := os.ReadFile(filepath.Join(bDir, "held", ref+".root"))
			if !regexp.MustCompile(`^b[a-z2-7]+\n$`).Match(rootText) {
				t.Fatalf("%q", rootText)
			}
			recs := LoadInviteRecords(aDir)
			if len(recs) != 1 || recs[0].Uses != 0 || len(recs[0].Redeemed) != 1 || !bytes.Equal(recs[0].Redeemed[0].Peer, []byte(b.PeerID)) {
				t.Fatalf("%+v", recs)
			}

			// B again: the same token, no new use
			again, err := AcceptInvite(ctx, b, text, nil)
			if err != nil || !bytes.Equal(again.Ref, acc.Ref) || len(LoadInviteRecords(aDir)[0].Redeemed) != 1 {
				t.Fatal(err)
			}

			// C gets 403, as do a wrong, an expired and a deleted code: all with the same text
			prof := ProfileClassic
			if profile == "pq" {
				prof = ProfilePQ
			}
			c := rawClient(t, "tcp", addr, prof, a.PeerID, 3)
			refused := fmt.Sprintf("%d %s", CodeForbidden, InviteRefused)
			random := func() []byte { b := make([]byte, 16); rand.Read(b); return b }
			if r := redeemCode(c, inv.Code); r != refused {
				t.Fatal("used up:", r)
			}
			if r := redeemCode(c, random()); r != refused {
				t.Fatal("wrong:", r)
			}
			old := redeemInvite(t, aDir, a.PeerID, addr, InviteCreate{ExpiresS: 60}, time.Now().Add(-2*time.Minute))
			if r := redeemCode(c, old.Code); r != refused {
				t.Fatal("expired:", r)
			}
			gone := redeemInvite(t, aDir, a.PeerID, addr, InviteCreate{}, time.Now())
			os.Remove(filepath.Join(aDir, InviteDir, InviteID(gone.Code)))
			if r := redeemCode(c, gone.Code); r != refused {
				t.Fatal("deleted:", r)
			}
			if r := redeemCode(c, random()); r != refused {
				t.Fatal("5th failure:", r)
			}
			// the 6th wrong code from this IP gets 429, a valid one still goes through (IW7)
			if r := redeemCode(c, random()); r != fmt.Sprintf("%d %s", CodeTooMany, InviteTooMany) {
				t.Fatal("6th:", r)
			}
			fresh := redeemInvite(t, aDir, a.PeerID, addr, InviteCreate{}, time.Now())
			if r := redeemCode(c, fresh.Code); r != "ok" {
				t.Fatal("valid:", r)
			}
			for want, args := range map[string][]any{
				"400 code must be 16 bytes": {make([]byte, 15)},
				"400 [code, ? back]":        {},
				"400 arguments too large":   {make([]byte, 40)},
			} {
				if r := redeemCode(c, args...); r != want {
					t.Fatal(want, r)
				}
			}
		})
	}
}

func TestInviteRedeemConcurrent(t *testing.T) {
	aDir := redeemDir(t, 1, "classic", map[string]any{"invite": map[string]any{"groups": []string{"visitors"}}})
	a, err := RunNode(filepath.Join(aDir, "node.json"), RunOptions{Methods: redeemMethods})
	if err != nil {
		t.Fatal(err)
	}
	defer CloseNode(a)
	inv := redeemInvite(t, aDir, a.PeerID, a.Addresses[0], InviteCreate{}, time.Now())
	var conns []*RPCConn
	for s := byte(3); s <= 6; s++ {
		conns = append(conns, rawClient(t, "tcp", a.Addresses[0], ProfileClassic, a.PeerID, s))
	}
	results := make([]string, len(conns))
	var wg sync.WaitGroup
	for i, c := range conns {
		wg.Add(1)
		go func() {
			defer wg.Done()
			results[i] = redeemCode(c, inv.Code)
		}()
	}
	wg.Wait()
	ok, refused := 0, 0
	for _, r := range results {
		switch r {
		case "ok":
			ok++
		case fmt.Sprintf("%d %s", CodeForbidden, InviteRefused):
			refused++
		}
	}
	if ok != 1 || refused != 3 {
		t.Fatal(results)
	}
}

type servedA struct {
	n     *NodeSetup
	admin *AdminState
	svc   *Service
	cfg   NodeConfig
	addr  string
	mu    sync.Mutex
	conns []*RPCConn
}

// setInvite swaps the $invite hook of a running A; connections read it under s.mu.
func setInvite(s *servedA, h InviteHook) {
	s.mu.Lock()
	s.n.RPC.Invite = h
	s.mu.Unlock()
}

// serveA: A from node.json served by hand, to wrap the hook and look at connections and
// audit log.
func serveA(t *testing.T, dir string) *servedA {
	t.Helper()
	loaded, err := LoadNodeConfig(filepath.Join(dir, "node.json"))
	if err != nil {
		t.Fatal(err)
	}
	n, err := NodeFromConfig(loaded, time.Now())
	if err != nil {
		t.Fatal(err)
	}
	s := &servedA{n: n, admin: NewAdmin(n.Identity.PeerID, ProfileClassic, 0, n.RPC.Audit, time.Now())}
	s.svc, err = NewService(append(append([]ServiceMethod{}, redeemMethods...), AdminInviteMethods(n, s.admin, AdminInviteIDs, nil)...))
	if err != nil {
		t.Fatal(err)
	}
	s.cfg = NodeConfig{Accept: AcceptConfig{Handshake: n.Handshake, FailureDelay: -1}, Limits: n.Limits, OnConn: func(c *RPCConn) {
		s.mu.Lock()
		s.conns = append(s.conns, c)
		s.mu.Unlock()
	}, RPCFunc: func() RPCConfig {
		s.mu.Lock()
		defer s.mu.Unlock()
		return n.RPC
	}}
	ln, err := net.Listen("tcp", "127.0.0.1:0")
	if err != nil {
		t.Fatal(err)
	}
	ctx, cancel := context.WithCancel(context.Background())
	go ServeListener(ctx, ln, s.svc, s.cfg)
	t.Cleanup(func() {
		cancel()
		ln.Close()
		s.mu.Lock()
		for _, c := range s.conns {
			CloseRPC(c)
		}
		s.mu.Unlock()
	})
	s.addr = ln.Addr().String()
	return s
}

func adminInvoke(t *testing.T, ms []ServiceMethod, name string, args ...any) (any, error) {
	t.Helper()
	for _, m := range ms {
		if m.Name == name {
			return m.Handler(context.Background(), Request{Args: args})
		}
	}
	t.Fatal("no method", name)
	return nil, nil
}

func TestInviteRedeemAdmission(t *testing.T) {
	dir := redeemDir(t, 1, "classic", map[string]any{"invite": map[string]any{"groups": []string{"visitors"}}, "limits": map[string]any{"datalogTimeMs": 1000, "admissionS": 1}})
	s := serveA(t, dir)
	real := s.n.RPC.Invite
	setInvite(s, func(ctx context.Context, q InviteQuery) (any, TokenBundle, error) {
		time.Sleep(1500 * time.Millisecond)
		return real(ctx, q)
	})
	ctx := context.Background()
	inv := redeemInvite(t, dir, s.n.Identity.PeerID, s.addr, InviteCreate{}, time.Now())
	c := rawClient(t, "tcp", s.addr, ProfileClassic, s.n.Identity.PeerID, 3)
	// longer than the admission deadline of 1 s: the connection stays and is admitted afterwards
	if r := redeemCode(c, inv.Code); r != "ok" {
		t.Fatal(r)
	}
	if v, err := InvokeName(ctx, c, "echo", []any{uint64(7)}); err != nil || v != uint64(7) {
		t.Fatal(v, err)
	}
	if _, err := InvokeName(ctx, c, "secret", nil); codeOfErr(err) != CodeForbidden {
		t.Fatal(err)
	}

	// the code is in none of the two HELLO payloads
	h1, _ := EncodeHello(c.SC.RemoteHello, false)
	s.mu.Lock()
	h2, _ := EncodeHello(s.conns[0].SC.RemoteHello, true)
	s.mu.Unlock()
	if bytes.Contains(h1, inv.Code) || bytes.Contains(h2, inv.Code) {
		t.Fatal("code in a HELLO")
	}

	// audit: kind invite with reason and id, never the code
	var details []string
	for _, e := range ReadAudit(s.n.RPC.Audit, 0) {
		if e.Kind == "invite" {
			details = append(details, e.Detail)
		}
	}
	if strings.Join(details, ",") != "ok "+InviteID(inv.Code) {
		t.Fatal(details)
	}

	// privacy: the redemption is in the export
	peerC := []byte(peerOf(3))
	exp, err := PrivacyExport(s.n, s.admin, peerC)
	if err != nil {
		t.Fatal(err)
	}
	if list := exp["invites"].([]any); len(list) != 1 || list[0].(map[string]any)["id"] != InviteID(inv.Code) {
		t.Fatal(exp["invites"])
	}

	// revoke: one entry, the token stops working on the open connection, the redemption is gone
	ms := AdminInviteMethods(s.n, s.admin, AdminInviteIDs, nil)
	if v, err := adminInvoke(t, ms, "admin.invites.revoke", InviteID(inv.Code)); err != nil || v != uint64(1) {
		t.Fatal(v, err)
	}
	if _, err := InvokeName(ctx, c, "echo", []any{uint64(1)}); codeOfErr(err) != CodeForbidden {
		t.Fatal(err)
	}
	if len(LoadInviteRecords(dir)) != 0 {
		t.Fatal("used up and all tokens revoked: record deleted (EL19)")
	}
	if _, err := adminInvoke(t, ms, "admin.invites.revoke", InviteID(inv.Code)); codeOfErr(err) != CodeNotFound {
		t.Fatal(err)
	}

	// privacy delete: a second redemption goes, its token is revoked first
	setInvite(s, real)
	two := redeemInvite(t, dir, s.n.Identity.PeerID, s.addr, InviteCreate{Uses: 2}, time.Now())
	d := rawClient(t, "tcp", s.addr, ProfileClassic, s.n.Identity.PeerID, 4)
	if r := redeemCode(d, two.Code); r != "ok" {
		t.Fatal(r)
	}
	del, err := PrivacyDelete(s.n, s.admin, []byte(peerOf(4)))
	if err != nil {
		t.Fatal(err)
	}
	if del["deleted"].(map[string]any)["invites"] != uint64(1) || del["retained"].(map[string]any)["revocations"] != uint64(1) {
		t.Fatal(del)
	}
	// the invitation is closed with it, although one use was left: whoever lost its token knows the text
	if n := len(LoadInviteRecords(dir)); n != 0 {
		t.Fatal("record kept", n)
	}
}

// An answer that is no token leaves the inviting node no counter-token (PLANUNG IW9).
func TestInviteAnswerNoToken(t *testing.T) {
	visitors := map[string]any{"invite": map[string]any{"groups": []string{"visitors"}}}
	dir, bDir := redeemDir(t, 1, "classic", visitors), redeemDir(t, 2, "classic", visitors)
	s, b := serveA(t, dir), runOrFail(t, bDir, RunOptions{Methods: redeemMethods})
	real := s.n.RPC.Invite
	var mu sync.Mutex
	var back TokenBundle
	setInvite(s, func(ctx context.Context, q InviteQuery) (any, TokenBundle, error) {
		_, x, err := InviteArgs(q.Args)
		if err != nil || x == nil {
			return nil, TokenBundle{}, errors.New("no counter-token")
		}
		mu.Lock()
		back = x.Bundle
		mu.Unlock()
		_, tok, err := real(ctx, q)
		return []any{"no token"}, tok, err
	})
	_, text := inviteTextOf(t, dir, s.n.Identity.PeerID, s.addr, InviteCreate{Mutual: true})
	_, err := AcceptInvite(context.Background(), b, text, []string{"visitors"})
	wantEqual(t, "answer", errText(err), "500 invalid answer to $invite")
	wantEqual(t, "records", len(LoadInviteRecords(bDir)), 0)
	mu.Lock()
	defer mu.Unlock()
	wantEqual(t, "counter-token", AddToken(b.Setup.Authorizer, []byte(s.n.Identity.PeerID), back), "revoked")
	// also after a restart
	loaded, err := LoadNodeConfig(filepath.Join(bDir, "node.json"))
	if err != nil {
		t.Fatal(err)
	}
	n, err := NodeFromConfig(loaded, time.Now())
	if err != nil {
		t.Fatal(err)
	}
	wantEqual(t, "after a restart", AddToken(n.Authorizer, []byte(s.n.Identity.PeerID), back), "revoked")
}

// Over a connection the inviting node has dialed itself $invite is answered, too, and the brake counts for the
// address there (PLANUNG IW10).
func TestInviteRedeemDialed(t *testing.T) {
	dir := redeemDir(t, 1, "classic", map[string]any{"invite": map[string]any{"groups": []string{"visitors"}}})
	a, b := runOrFail(t, dir, RunOptions{Methods: redeemMethods}), runOrFail(t, redeemDir(t, 2, "classic", nil), RunOptions{})
	if _, err := NodeDial(context.Background(), a, b.PeerID, [][]byte{addrOfNode(t, b)}); err != nil {
		t.Fatal(err)
	}
	eventually(t, "B knows the connection", func() bool { return len(NodeConns(b, a.PeerID)) == 1 })
	// nobody answers at the address of the invitation: only the open connection is left
	_, text := inviteTextOf(t, dir, a.PeerID, "127.0.0.1:1", InviteCreate{})
	r, err := AcceptInvite(context.Background(), b, text, nil)
	if err != nil {
		t.Fatal(err)
	}
	v, err := InvokeName(context.Background(), r.Conn, "echo", []any{"hi"})
	wantEqual(t, "echo", []any{v, err}, []any{"hi", error(nil)})
	wrong := func(c *RPCConn, b byte) string { return redeemCode(c, bytes.Repeat([]byte{b}, 16)) }
	for i := range 5 {
		wantEqual(t, "wrong", wrong(r.Conn, byte(i)), fmt.Sprintf("%d %s", CodeForbidden, InviteRefused))
	}
	braked := fmt.Sprintf("%d %s", CodeTooMany, InviteTooMany)
	wantEqual(t, "braked", wrong(r.Conn, 99), braked)
	// the same key as for a connection from there
	wantEqual(t, "from there", wrong(rawClient(t, "tcp", a.Addresses[0], ProfileClassic, a.PeerID, 5), 98), braked)
}

func TestInviteRedeemNotFound(t *testing.T) {
	off := serveA(t, redeemDir(t, 1, "classic", nil))
	c := rawClient(t, "tcp", off.addr, ProfileClassic, off.n.Identity.PeerID, 3)
	if r := redeemCode(c, make([]byte, 16)); r != "404" {
		t.Fatal("without invite:", r)
	}

	on := serveA(t, redeemDir(t, 2, "classic", map[string]any{"invite": map[string]any{"groups": []string{"visitors"}}}))
	path := testLocalPath(t.TempDir())
	ln, err := ListenLocal(path)
	if err != nil {
		t.Fatal(err)
	}
	ctx, cancel := context.WithCancel(context.Background())
	defer cancel()
	go ServeLocal(ctx, ln, on.svc, on.cfg)
	defer ln.Close()
	l := rawClient(t, "local", path, ProfileClassic, on.n.Identity.PeerID, 3)
	if r := redeemCode(l, make([]byte, 16)); r != "404" {
		t.Fatal("local transport:", r)
	}
}

func TestTokensPutForeignRoot(t *testing.T) {
	aLoaded, _ := LoadNodeConfig(filepath.Join(redeemDir(t, 1, "pq", map[string]any{"invite": map[string]any{"groups": []string{"visitors"}}}), "node.json"))
	a, err := NodeFromConfig(aLoaded, time.Now())
	if err != nil {
		t.Fatal(err)
	}
	bDir := redeemDir(t, 2, "pq", nil)
	bLoaded, _ := LoadNodeConfig(filepath.Join(bDir, "node.json"))
	b, err := NodeFromConfig(bLoaded, time.Now())
	if err != nil {
		t.Fatal(err)
	}
	ms := AdminWriteMethods(b, AdminWriteIDs)
	rootID := a.InviteRoot.ID
	issue := func(holder PeerID) string {
		tb, err := IssueInviteToken(a.InviteRoot, InviteGrant{Holder: []byte(holder), Groups: []string{"visitors"}, Node: []byte(a.Identity.PeerID), ValidS: 3600}, time.Now())
		if err != nil {
			t.Fatal(err)
		}
		return TokenText(tb)
	}
	good := issue(b.Identity.PeerID)
	for want, args := range map[string][]any{
		"400 token rejected: root":   {good},
		"400 token rejected: holder": {issue(a.Identity.PeerID), rootID},
		"400 not a valid root ID":    {good, []byte{1, 2, 3}},
	} {
		if _, err := adminInvoke(t, ms, "admin.tokens.put", args...); errText(err) != want {
			t.Fatal(want, errText(err))
		}
	}
	v, err := adminInvoke(t, ms, "admin.tokens.put", good, rootID)
	if err != nil {
		t.Fatal(err)
	}
	ref := hex.EncodeToString(v.([]byte))
	for _, f := range []string{ref, ref + ".root"} {
		if _, err := os.Stat(filepath.Join(bDir, "held", f)); err != nil {
			t.Fatal(err)
		}
	}
	if _, err := adminInvoke(t, ms, "admin.tokens.remove", v); err != nil {
		t.Fatal(err)
	}
	if _, err := os.Stat(filepath.Join(bDir, "held", ref+".root")); err == nil {
		t.Fatal(".root kept")
	}
}
