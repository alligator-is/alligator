package alligator

// Other groups for a single redemption (SPEC 2, PLANUNG GR1): what is taken away ends at once, the new token
// counts at A before the peer has it, B fetches it by itself, the limits of admin.invites.regroup, own devices
// and older nodes.

import (
	"bytes"
	"context"
	"encoding/hex"
	"errors"
	"net"
	"os"
	"path/filepath"
	"regexp"
	"slices"
	"strconv"
	"strings"
	"testing"
	"time"
)

var regroupGroups = []string{"readers", "writers", "others", "fourth", "fifth"}

var regroupMethods = func() []ServiceMethod {
	var out []ServiceMethod
	for i, name := range []string{"read", "write", "more"} {
		out = append(out, ServiceMethod{Name: name, ID: uint64(8 + i), Handler: func(context.Context, Request) (any, error) { return name, nil }})
	}
	return out
}()

func regroupDir(t *testing.T, b byte, profile string) string {
	t.Helper()
	dir := redeemDir(t, b, profile, map[string]any{"invite": map[string]any{"groups": regroupGroups}, "limits": map[string]any{"datalogTimeMs": 1000, "admissionS": 1}})
	rules := "group_right(\"readers\", \"read\");\ngroup_right(\"writers\", \"write\");\ngroup_right(\"others\", \"more\");\n"
	if err := os.WriteFile(filepath.Join(dir, "access.datalog"), []byte(rules), 0o600); err != nil {
		t.Fatal(err)
	}
	return dir
}

func regroupStart(t *testing.T, dir string) *RunningNode {
	return runOrFail(t, dir, RunOptions{Methods: regroupMethods})
}

func regroupMa(t *testing.T, n *RunningNode) []byte {
	_, port, _ := net.SplitHostPort(n.Addresses[0])
	return mustMa(t, "/ip4/127.0.0.1/tcp/"+port)
}

func regroupText(t *testing.T, n *RunningNode, dir string, c InviteCreate) string {
	t.Helper()
	_, text, err := CreateInvite(dir, &InviteConfig{Groups: regroupGroups}, n.PeerID, "test", [][]byte{regroupMa(t, n)}, c, time.Now(), nil)
	if err != nil {
		t.Fatal(err)
	}
	return text
}

// regroupCall: admin.invites.regroup at n, the number of revocation entries or the error as text.
func regroupCall(t *testing.T, n *RunningNode, args ...any) any {
	t.Helper()
	v, err := adminInvoke(t, AdminInviteMethods(n.Setup, n.Admin, AdminInviteIDs, nil), "admin.invites.regroup", args...)
	return regroupOutcome(v, err)
}

func regroupOutcome(v any, err error) any {
	var ce *CallError
	if errors.As(err, &ce) {
		return strings.TrimSpace(strings.Join([]string{strconv.Itoa(int(ce.Code)), ce.Message}, " "))
	}
	if err != nil {
		return err.Error()
	}
	return v
}

// regroupMay: what the peer behind c may do.
func regroupMay(c *RPCConn) string {
	var out []string
	for _, m := range regroupMethods {
		ctx, cancel := context.WithTimeout(context.Background(), 10*time.Second)
		if _, err := InvokeName(ctx, c, m.Name, nil); err == nil {
			out = append(out, m.Name)
		}
		cancel()
	}
	return strings.Join(out, ",")
}

func groupList(names ...string) []any { return namesValue(names) }

// heldTokens: the tokens in held/ of a node in dir.
func heldTokens(t *testing.T, dir string) []TokenBundle {
	t.Helper()
	held, err := LoadHeld(HeldDir(filepath.Join(dir, "node.json")))
	if err != nil {
		t.Fatal(err)
	}
	return held
}

// heldGroupsOf: the groups of the only token in held/.
func heldGroupsOf(t *testing.T, dir string) string {
	t.Helper()
	held := heldTokens(t, dir)
	if len(held) != 1 {
		t.Fatal("one token in held/", len(held))
	}
	text, err := authorityText(held[0].Token)
	if err != nil {
		t.Fatal(err)
	}
	var out []string
	for _, m := range regexp.MustCompile(`group\("(\w+)"\)`).FindAllStringSubmatch(text, -1) {
		out = append(out, m[1])
	}
	return strings.Join(out, ",")
}

func TestInviteRegroup(t *testing.T) {
	for _, profile := range []string{"classic", "pq"} {
		t.Run(profile, func(t *testing.T) {
			t.Parallel()
			prof := ProfilePQ
			if profile == "classic" {
				prof = ProfileClassic
			}
			ctx := context.Background()
			aDir, bDir := regroupDir(t, 1, profile), regroupDir(t, 2, profile)
			a, b := regroupStart(t, aDir), regroupStart(t, bDir)
			acc, err := AcceptInvite(ctx, b, regroupText(t, a, aDir, InviteCreate{Groups: []string{"readers", "writers"}, Uses: 5}), nil)
			if err != nil {
				t.Fatal(err)
			}
			record := func() InviteRecord { return LoadInviteRecords(aDir)[0] }
			id, peer := record().ID(), []byte(b.PeerID)
			wantEqual(t, "before", regroupMay(acc.Conn), "read,write")
			// looks into the node, not into the folder: under Windows a file that is just read cannot be removed
			held := func() []TokenBundle {
				b.Setup.mu.Lock()
				defer b.Setup.mu.Unlock()
				return b.Setup.held
			}
			fetched := func(old []byte) func() bool {
				return func() bool { return len(held()) == 1 && !bytes.Equal(TokenRef(held()[0].Token), old) }
			}

			// the same groups: nothing happens
			wantEqual(t, "the same", regroupCall(t, a, id, peer, groupList("writers", "readers")), uint64(0))
			if d := record().Redeemed[0]; d.Groups != nil || len(d.Tokens) != 1 {
				t.Fatal("changed by nothing", d.Groups, len(d.Tokens))
			}

			// one more: nothing is revoked, the invitation stays open
			wantEqual(t, "one more", regroupCall(t, a, id, peer, groupList("readers", "writers", "others")), uint64(0))
			wantEqual(t, "at once, on the same connection", regroupMay(acc.Conn), "read,write,more")
			waitUntil(t, "B fetches the new token", fetched(acc.Ref))
			wantEqual(t, "held", heldGroupsOf(t, bDir), "readers,writers,others")
			if r := record(); r.Uses != 4 || len(r.Redeemed[0].Tokens) != 2 {
				t.Fatal("the first still holds and can be revoked", r.Uses, len(r.Redeemed[0].Tokens))
			}
			info := InviteInfo(record())
			wantEqual(t, "groups in the list", info["redeemed"].([]any)[0].(map[string]any)["groups"], any(groupList("readers", "writers", "others")))

			// two are taken away: both tokens so far are revoked, the invitation is closed
			old := heldTokens(t, bDir)
			wantEqual(t, "two less", regroupCall(t, a, id, peer, groupList("readers")), uint64(2))
			wantEqual(t, "two less, at once", regroupMay(acc.Conn), "read")
			wantEqual(t, "closed", record().Uses, uint64(0))
			waitUntil(t, "B fetches it again", fetched(TokenRef(old[0].Token)))
			wantEqual(t, "held", heldGroupsOf(t, bDir), "readers")

			// B is away and its groups change; A starts again; the old token opens nothing any more, the peer ID does
			CloseNode(b)
			wantEqual(t, "other groups", regroupCall(t, a, id, peer, groupList("writers")), uint64(1))
			CloseNode(a)
			a = regroupStart(t, aDir)
			raw := tokenClient(t, a.Addresses[0], prof, a.PeerID, seedOf(2), old)
			wantEqual(t, "a node that knows nothing of it has the new groups here", regroupMay(raw), "write")
			CloseRPC(raw)
			stranger := tokenClient(t, a.Addresses[0], prof, a.PeerID, seedOf(3), old)
			wantEqual(t, "somebody else with the same token has nothing", regroupMay(stranger), "")
			b = regroupStart(t, bDir)
			conn, err := NodeDial(ctx, b, a.PeerID, [][]byte{regroupMa(t, a)})
			if err != nil {
				t.Fatal(err)
			}
			wantEqual(t, "B again", regroupMay(conn), "write")
			tokens := record().Redeemed[0].Tokens
			last := TokenRef(tokens[len(tokens)-1].Token)
			waitUntil(t, "fetched on the next connection", func() bool { return len(held()) == 1 && bytes.Equal(TokenRef(held()[0].Token), last) })

			// what the node stores about the peer names the groups; after revoking, nothing counts any more
			wantEqual(t, "export", inviteRedemptionsOf(aDir, peer)[0].(map[string]any)["groups"], any(groupList("writers")))
			v, err := adminInvoke(t, AdminInviteMethods(a.Setup, a.Admin, AdminInviteIDs, nil), "admin.invites.revoke", id, peer)
			wantEqual(t, "only the one that still held", regroupOutcome(v, err), any(uint64(1)))
			wantEqual(t, "revoked", regroupMay(conn), "")
			again := tokenClient(t, a.Addresses[0], prof, a.PeerID, seedOf(2), heldTokens(t, bDir))
			wantEqual(t, "revoked, on a new connection", regroupMay(again), "")
		})
	}
}

func TestInviteRegroupLimits(t *testing.T) {
	ctx := context.Background()
	aDir, bDir, lDir := regroupDir(t, 1, "classic"), regroupDir(t, 2, "classic"), regroupDir(t, 3, "classic")
	a, b, l := regroupStart(t, aDir), regroupStart(t, bDir), regroupStart(t, lDir)
	if _, err := AcceptInvite(ctx, b, regroupText(t, a, aDir, InviteCreate{Groups: []string{"readers"}}), nil); err != nil {
		t.Fatal(err)
	}
	r := LoadInviteRecords(aDir)[0]
	id, p := r.ID(), []byte(b.PeerID)
	for _, x := range []struct {
		args []any
		want string
	}{
		{[]any{id, p}, "400 [id, peer-id, [1*4 group]]"},
		{[]any{"x", p, groupList("readers")}, "400 id must be 16 lowercase hex characters"},
		{[]any{"0000000000000000", p, groupList("readers")}, "404 unknown invitation"},
		{[]any{id, "x", groupList("readers")}, "400 peer-id must be bstr"},
		{[]any{id, seedOf(1), groupList("readers")}, "400 not a valid peer ID"},
		{[]any{id, p, "readers"}, "400 args[2]: 1 to 4 groups"},
		{[]any{id, p, groupList()}, "400 args[2]: 1 to 4 groups"},
		{[]any{id, p, groupList(regroupGroups...)}, "400 args[2]: 1 to 4 groups"},
		{[]any{id, p, groupList("readers", "admins")}, "400 args[2][1]: scope"},
		{[]any{id, p, groupList("readers", "readers")}, "400 args[2][1]: duplicate"},
		{[]any{id, p, groupList("a b")}, "400 args[2][0]: not a valid group name"},
		{[]any{id, []byte(l.PeerID), groupList("readers")}, "404 peer has no running redemption"},
	} {
		wantEqual(t, x.want, regroupCall(t, a, x.args...), any(x.want))
	}
	if g := LoadInviteRecords(aDir)[0].Redeemed[0].Groups; g != nil {
		t.Fatal("nothing was changed", g)
	}

	// one that is over, one renewed for another device, an own device
	save := func(change func(r *InviteRecord)) {
		t.Helper()
		x := LoadInviteRecords(aDir)[0]
		x.Redeemed = slices.Clone(r.Redeemed)
		x.Via = nil
		change(&x)
		if err := SaveInviteRecord(aDir, x); err != nil {
			t.Fatal(err)
		}
	}
	save(func(r *InviteRecord) { r.Redeemed[0].Until = uint64(time.Now().Unix()) - 1 })
	wantEqual(t, "over", regroupCall(t, a, id, p, groupList("writers")), any("404 peer has no running redemption"))
	save(func(r *InviteRecord) { r.Via = [][]byte{[]byte(l.PeerID)} })
	wantEqual(t, "via", regroupCall(t, a, id, p, groupList("writers")), any("400 renewed for another device: change it there"))
	save(func(*InviteRecord) {})
	if _, err := AcceptDevice(ctx, l, regroupText(t, a, aDir, InviteCreate{Groups: []string{"readers"}, Device: true})); err != nil {
		t.Fatal(err)
	}
	for _, x := range LoadInviteRecords(aDir) {
		if x.ID() != id {
			wantEqual(t, "own device", regroupCall(t, a, x.ID(), []byte(l.PeerID), groupList("readers")), any("400 an own device has all groups"))
		}
	}

	// only the inviting node may say that something was changed, and the call carries nothing
	call := func(from *RunningNode, to PeerID, name string, args ...any) any {
		cctx, cancel := context.WithTimeout(ctx, 10*time.Second)
		defer cancel()
		return regroupOutcome(NodeCall(cctx, from, to, name, args, ConnectOptions{}))
	}
	wantEqual(t, "from A", call(a, b.PeerID, "node.invite.changed"), nil)
	if got, _ := call(a, b.PeerID, "node.invite.changed", uint64(1)).(string); !strings.HasPrefix(got, "400") {
		t.Fatal(got)
	}
	wantEqual(t, "from B", call(b, a.PeerID, "node.invite.changed"), any("403 not your inviting node"))
	// and without the right for it nobody changes groups
	wantEqual(t, "without the right", call(b, a.PeerID, "admin.invites.regroup", id, p, groupList("readers", "writers")), any("403"))
}

// A lost answer: with an earlier token the peer gets the last one again; at most four are kept.
func TestInviteRegroupLostAnswer(t *testing.T) {
	ctx := context.Background()
	aDir, bDir := regroupDir(t, 1, "classic"), regroupDir(t, 2, "classic")
	a, b := regroupStart(t, aDir), regroupStart(t, bDir)
	acc, err := AcceptInvite(ctx, b, regroupText(t, a, aDir, InviteCreate{Groups: []string{"readers"}, ValidS: 3600}), nil)
	if err != nil {
		t.Fatal(err)
	}
	first := heldTokens(t, bDir)
	CloseNode(b)
	refs := func() []string {
		var out []string
		for _, x := range LoadInviteRecords(aDir)[0].Redeemed[0].Tokens {
			out = append(out, hex.EncodeToString(TokenRef(x.Token)))
		}
		return out
	}
	conn := tokenClient(t, a.Addresses[0], ProfileClassic, a.PeerID, seedOf(2), first)
	due := func() {
		r := LoadInviteRecords(aDir)[0]
		r.Redeemed[0].Until = uint64(time.Now().Unix()) + 900
		if err := SaveInviteRecord(aDir, r); err != nil {
			t.Fatal(err)
		}
	}
	renew := func(ref []byte) string {
		t.Helper()
		v, err := Invoke(ctx, conn, MethodInviteRenew, []any{ref})
		if err != nil {
			t.Fatal(err)
		}
		return hex.EncodeToString(TokenRef(v.([]any)[1].([]any)[0].([]byte)))
	}
	due()
	one := renew(acc.Ref)
	wantEqual(t, "both", refs(), []string{hex.EncodeToString(acc.Ref), one})
	wantEqual(t, "the same again, not 403 not due", renew(acc.Ref), one)
	wantEqual(t, "still both", len(refs()), 2)
	// a token each second, so that they differ
	for range 3 {
		time.Sleep(1050 * time.Millisecond)
		due()
		all := refs()
		last, _ := hex.DecodeString(all[len(all)-1])
		renew(last)
	}
	if all := refs(); len(all) != 4 || slices.Contains(all, hex.EncodeToString(acc.Ref)) {
		t.Fatal("the last four", len(all))
	}
	CloseRPC(conn)
	waitUntil(t, "it is gone", func() bool { return len(a.Admin.Conns()) == 0 })
	alone := tokenClient(t, a.Addresses[0], ProfileClassic, a.PeerID, seedOf(2), first)
	wantEqual(t, "the oldest was revoked, not forgotten", regroupMay(alone), "")
}

// Own devices: what another one renewed goes as well, what it gave itself stays.
func TestInviteRegroupDevices(t *testing.T) {
	ctx := context.Background()
	hDir, lDir, bDir := regroupDir(t, 1, "classic"), regroupDir(t, 2, "classic"), regroupDir(t, 3, "classic")
	h, l, b := regroupStart(t, hDir), regroupStart(t, lDir), regroupStart(t, bDir)
	if _, err := AcceptDevice(ctx, l, regroupText(t, h, hDir, InviteCreate{Groups: []string{"readers"}, Device: true})); err != nil {
		t.Fatal(err)
	}
	if _, err := AcceptInvite(ctx, b, regroupText(t, h, hDir, InviteCreate{Groups: []string{"readers", "writers"}}), nil); err != nil {
		t.Fatal(err)
	}
	all := LoadInviteRecords(hDir)
	r := all[slices.IndexFunc(all, func(r InviteRecord) bool { return len(r.Groups) == 2 })]
	peer, now := []byte(b.PeerID), uint64(time.Now().Unix())
	// L keeps one record that it renewed for H, and one of its own for the same peer
	for _, x := range []struct {
		code byte
		via  [][]byte
	}{{7, [][]byte{[]byte(h.PeerID)}}, {8, nil}} {
		m := r
		m.CodeHash, m.Via, m.Uses, m.Expires = bytes.Repeat([]byte{x.code}, 32), x.via, 0, now+3600
		m.Redeemed = []InviteRedemption{{Peer: peer, Time: now, Until: now + 3600, Tokens: r.Redeemed[0].Tokens}}
		if err := SaveInviteRecord(lDir, m); err != nil {
			t.Fatal(err)
		}
	}
	todo := func() []DeviceOp { return LoadInviteDevices(hDir).Devices[0].Todo }
	wantEqual(t, "one less", regroupCall(t, h, r.ID(), peer, groupList("readers")), any(uint64(1)))
	waitUntil(t, "L has heard of it", func() bool { return len(todo()) == 0 })
	var left []byte
	for _, x := range LoadInviteRecords(lDir) {
		if slices.ContainsFunc(x.Redeemed, func(d InviteRedemption) bool { return bytes.Equal(d.Peer, peer) }) {
			left = append(left, x.CodeHash[0])
		}
	}
	wantEqual(t, "only what it renewed for H", left, []byte{8})

	// the message waits as its own kind while L is away
	lHeld := heldTokens(t, lDir)
	CloseNode(l)
	waitUntil(t, "L is gone", func() bool {
		return !slices.ContainsFunc(h.Admin.Conns(), func(c *RPCConn) bool { return c.Peer == l.PeerID })
	})
	wantEqual(t, "other groups", regroupCall(t, h, r.ID(), peer, groupList("writers")), any(uint64(1)))
	wantEqual(t, "waiting", todo(), []DeviceOp{{Op: DeviceOpRenewed, Peer: peer}})
	// a device before 0.211 takes only one argument: it gets the message without the second
	got := make(chan int, 4)
	svc, err := NewService([]ServiceMethod{{Name: "node.devices.revoke", ID: MethodDevicesRevoke, Handler: func(_ context.Context, q Request) (any, error) {
		got <- len(q.Args)
		if len(q.Args) != 1 {
			return nil, badRequest("[peer-id]")
		}
		return uint64(1), nil
	}}})
	if err != nil {
		t.Fatal(err)
	}
	cfg := HandshakeConfig{Profile: ProfileClassic, AppKey: "test", Seed: seedOf(2), Remote: h.PeerID}
	sc, err := DialHello(ctx, "tcp", h.Addresses[0], cfg, Hello{TokenRefs: TokenRefsOf(lHeld)})
	if err != nil {
		t.Fatal(err)
	}
	oldL := ServeRPC(sc, svc, RPCConfig{Tokens: lHeld})
	t.Cleanup(func() { CloseRPC(oldL) })
	_, _ = Invoke(ctx, oldL, MethodInviteRenew, nil)
	waitUntil(t, "delivered to the older one", func() bool { return len(todo()) == 0 })
	wantEqual(t, "first with, then without", []int{<-got, <-got}, []int{2, 1})
}
