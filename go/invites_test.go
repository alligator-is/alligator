package alligator

import (
	"bytes"
	"context"
	"encoding/hex"
	"os"
	"path/filepath"
	"slices"
	"strings"
	"testing"
	"time"

	"github.com/eclipse-biscuit/biscuit-go/v2"
)

func TestInviteRecordVectors(t *testing.T) {
	var v struct {
		Records []struct {
			Name     string   `json:"name"`
			ID       string   `json:"id"`
			CodeHash string   `json:"code_hash"`
			Groups   []string `json:"groups"`
			Uses     uint64   `json:"uses"`
			Expires  uint64   `json:"expires"`
			ValidS   uint64   `json:"valid_s"`
			Flags    uint64   `json:"flags"`
			Anywhere bool     `json:"anywhere"`
			Created  uint64   `json:"created"`
			Label    *string  `json:"label"`
			Net      *string  `json:"net"`
			Redeemed []struct {
				Peer   string `json:"peer"`
				Time   uint64 `json:"time"`
				Until  uint64 `json:"until"`
				Tokens []struct {
					Token string `json:"token"`
					Seal  string `json:"seal"`
				} `json:"tokens"`
				Groups []string `json:"groups"`
			} `json:"redeemed"`
			Via    []string `json:"via"`
			Record string   `json:"record"`
		} `json:"records"`
		OldRecords []struct {
			Name   string `json:"name"`
			Old    string `json:"old"`
			Record string `json:"record"`
		} `json:"old_records"`
		InvalidRecords []struct {
			Name   string `json:"name"`
			Record string `json:"record"`
		} `json:"invalid_records"`
	}
	readJSON(t, "../spec/vectors/invite.json", &v)
	if len(v.Records) == 0 || len(v.OldRecords) == 0 || len(v.InvalidRecords) == 0 {
		t.Fatal("no record vectors")
	}
	for _, x := range v.Records {
		r := InviteRecord{CodeHash: unhexT(t, x.CodeHash), Groups: x.Groups, Uses: x.Uses, Expires: x.Expires, ValidS: x.ValidS, Flags: x.Flags,
			Anywhere: x.Anywhere, Created: x.Created, Label: x.Label, Net: x.Net}
		for _, d := range x.Redeemed {
			rd := InviteRedemption{Peer: unhexT(t, d.Peer), Time: d.Time, Until: d.Until, Groups: d.Groups}
			for _, tk := range d.Tokens {
				rd.Tokens = append(rd.Tokens, TokenBundle{Token: unhexT(t, tk.Token), Seal: unhexOrNil(t, tk.Seal)})
			}
			r.Redeemed = append(r.Redeemed, rd)
		}
		for _, p := range x.Via {
			r.Via = append(r.Via, unhexT(t, p))
		}
		b, err := EncodeInviteRecord(r)
		if err != nil || hex.EncodeToString(b) != x.Record || r.ID() != x.ID {
			t.Fatalf("%s: %x %v", x.Name, b, err)
		}
		back, err := DecodeInviteRecord(b)
		if err != nil {
			t.Fatalf("%s: %v", x.Name, err)
		}
		wantEqual(t, x.Name+": via", back.Via, r.Via)
		for i, d := range r.Redeemed {
			wantEqual(t, x.Name+": own groups", back.Redeemed[i].Groups, d.Groups)
		}
		again, _ := EncodeInviteRecord(back)
		if !bytes.Equal(again, b) {
			t.Fatalf("%s: read back differs", x.Name)
		}
	}
	for _, x := range v.OldRecords {
		r, err := DecodeInviteRecord(unhexT(t, x.Old))
		if err != nil {
			t.Fatalf("%s: %v", x.Name, err)
		}
		if b, err := EncodeInviteRecord(r); err != nil || hex.EncodeToString(b) != x.Record || x.Old == x.Record {
			t.Fatalf("%s: %x %v", x.Name, b, err)
		}
	}
	for _, x := range v.InvalidRecords {
		if _, err := DecodeInviteRecord(unhexT(t, x.Record)); err == nil {
			t.Errorf("%s: accepted", x.Name)
		}
	}
}

// The facts of a token and their order are the same in every language (SPEC 2, PLANUNG IW1).
func TestInviteTokenCode(t *testing.T) {
	x := func(b byte) string { return "hex:" + hex.EncodeToString(peerOf(b)) }
	got, err := InviteTokenCode(InviteGrant{Holder: peerOf(4), Groups: []string{"chat", "files.read"}, Node: peerOf(2), ValidS: 3600, Via: [][]byte{peerOf(7), peerOf(6)}}, time.Unix(1_800_000_000, 0))
	if err != nil {
		t.Fatal(err)
	}
	wantEqual(t, "code", got, strings.Join([]string{"holder(" + x(4) + ");", `group("chat");`, `group("files.read");`, "valid_s(3600);", "via(" + x(7) + ");", "via(" + x(6) + ");",
		"check if time($t), $t < 2027-01-15T09:00:00Z;", "check if node(" + x(2) + ");"}, "\n"))
	if _, err := InviteTokenCode(InviteGrant{Holder: peerOf(4), Groups: []string{"chat"}, ValidS: 3600, Via: [][]byte{{1, 2}}}, time.Unix(1_800_000_000, 0)); err == nil {
		t.Fatal("via with an invalid peer ID")
	}
}

// The token of the invitation root (EL13): precheck, holder, groups, expiry, node check
// and in profile pq the seal; the revocation signed by the root (EL18).
func TestInviteTokenAndRevocation(t *testing.T) {
	now := time.Unix(1_800_000_000, 0)
	nodeA := peerOf(2)
	for _, p := range []Profile{ProfileClassic, ProfilePQ} {
		r, err := NewRootKey(seedOf(11), p)
		if err != nil {
			t.Fatal(err)
		}
		tb, err := IssueInviteToken(r, InviteGrant{Holder: peerOf(4), Groups: []string{"chat", "files.read"}, Node: nodeA, ValidS: 3600}, now)
		if err != nil {
			t.Fatal(p, err)
		}
		if _, err := TokenPrecheck(tb.Token, DefaultTokenLimits); err != nil {
			t.Fatal(p, err)
		}
		tok, err := biscuit.Unmarshal(tb.Token)
		if err != nil {
			t.Fatal(err)
		}
		code := tok.String()
		for _, want := range []string{"holder(hex:" + hex.EncodeToString(peerOf(4)) + ")", `group("chat")`, `group("files.read")`,
			"check if time($t), $t < 2027-01-15T09:00:00Z", "check if node(hex:" + hex.EncodeToString(nodeA) + ")"} {
			if !strings.Contains(code, want) {
				t.Fatalf("%v: %q missing in %s", p, want, code)
			}
		}
		if p == ProfilePQ {
			if len(tb.Seal) == 0 || !bytes.Equal(tb.RootPQKey, r.PQKey) || !VerifySeal(r.ID, r.PQKey, tok.RevocationIds()[0], tb.Seal) {
				t.Fatal("seal")
			}
		} else if tb.Seal != nil {
			t.Fatal("seal in classic")
		}
		// anywhere: no node check
		tb2, _ := IssueInviteToken(r, InviteGrant{Holder: peerOf(4), Groups: []string{"chat"}, ValidS: 3600}, now)
		tok2, _ := biscuit.Unmarshal(tb2.Token)
		if strings.Contains(tok2.String(), "node(") {
			t.Fatal("anywhere with node check")
		}
		for _, g := range []InviteGrant{{Holder: []byte{1}, Groups: []string{"a"}, ValidS: 1}, {Holder: peerOf(4), ValidS: 1},
			{Holder: peerOf(4), Groups: []string{"a b"}, ValidS: 1}, {Holder: peerOf(4), Groups: []string{"a"}, ValidS: MaxInviteValidS + 1}} {
			if _, err := IssueInviteToken(r, g, now); err == nil {
				t.Fatalf("%+v issued", g)
			}
		}

		rev, err := SignRevocation(r, 3, tok.RevocationIds()[0], 1_800_003_600)
		if err != nil {
			t.Fatal(err)
		}
		got, err := VerifyRevocation(rev, r.ID, r.PQKey)
		if err != nil || got.Seq != 3 || !bytes.Equal(got.RevocationID, tok.RevocationIds()[0]) || got.Until != 1_800_003_600 {
			t.Fatal(p, got, err)
		}
		if p == ProfilePQ {
			a, _ := DecodeValue(rev)
			if sigs, _ := a.([]any)[3].([]any); len(sigs) != 2 {
				t.Fatal("pq revocation needs both signatures")
			}
		}
		if _, err := VerifyRevocation(rev, r.ID[:len(r.ID)-1], r.PQKey); err == nil {
			t.Fatal("other root accepted")
		}
	}
}

func inviteNodeDir(t *testing.T) string {
	return writeDir(t, `, "adminRemote": true, "invite": {"groups": ["chat", "files"], "confirm": true}`)
}

func TestInvitesAdmin(t *testing.T) {
	dir := inviteNodeDir(t)
	w := startWriteNode(t, dir)
	w.admin.SetReach(ReachPublic, [][]byte{mustMa(t, "/ip4/203.0.113.5/tcp/4001")})
	admin := dialSeed(t, w.tn, w.svc, seedOf(1), []TokenBundle{nodeToken(t, seedOf(7), peerOf(1), `right_prefix("admin."); right("admin.roots.ls");`)})

	root := must(t, admin, "admin.invites.root").([]any)
	if len(root) != 1 || !bytes.Equal(root[0].([]byte), w.n.InviteRoot.ID) {
		t.Fatal(root)
	}
	seedFile := filepath.Join(dir, InviteDir, InviteRootFile)
	seedText, err := os.ReadFile(seedFile)
	if err != nil || len(seedText) != 65 {
		t.Fatal(err, len(seedText))
	}
	if fi, _ := os.Stat(seedFile); fi.Mode().Perm()&0o077 != 0 && os.PathSeparator == '/' {
		t.Fatal(fi.Mode())
	}
	// The invitation root is not in admin.roots.ls
	if ls := must(t, admin, "admin.roots.ls").([]any); len(ls) != 1 {
		t.Fatal(ls)
	}

	for _, bad := range []map[string]any{
		{}, {"groups": []any{}}, {"groups": []any{"other"}}, {"groups": []any{"chat", "chat"}}, {"groups": []any{"chat"}, "uses": uint64(101)},
		{"groups": []any{"chat"}, "expiresS": uint64(59)}, {"groups": []any{"chat"}, "validS": uint64(100)},
		{"groups": []any{"chat"}, "label": strings.Repeat("x", 65)}, {"groups": []any{"chat"}, "x": true},
		{"groups": []any{"a", "b", "c", "d", "e"}},
	} {
		if c := callCode(admin, "admin.invites.create", bad); c != CodeBadRequest {
			t.Fatal(bad, c)
		}
	}
	res := must(t, admin, "admin.invites.create", map[string]any{"groups": []any{"chat"}, "uses": uint64(3), "label": "Anna"}).(map[any]any)
	text := res["text"].(string)
	inv, err := ParseInvite(text)
	if err != nil {
		t.Fatal(err)
	}
	if inv.PeerID != w.n.Identity.PeerID || inv.Flags != InviteConfirm || inv.Net != "" || len(inv.Addrs) != 1 || InviteID(inv.Code) != res["id"] {
		t.Fatalf("%+v", inv)
	}
	if o, has := res["omitted"]; has {
		t.Fatal("every address is in it", o)
	}
	if exp := res["expires"].(uint64); exp != inv.Expires || exp < uint64(time.Now().Unix())+DefaultInviteExpiresS-5 {
		t.Fatal(exp)
	}
	// The record contains no code, only its hash
	rec, err := os.ReadFile(filepath.Join(dir, InviteDir, res["id"].(string)))
	if err != nil || bytes.Contains(rec, inv.Code) || !bytes.Contains(rec, InviteCodeHash(inv.Code)) {
		t.Fatal("record", err)
	}
	dev := must(t, admin, "admin.invites.create", map[string]any{"groups": []any{"files", "chat"}, "device": true, "confirm": false, "anywhere": true}).(map[any]any)
	dinv, _ := ParseInvite(dev["text"].(string))
	if dinv.Flags != InviteMutual|InviteDevice || dinv.Net != "test" {
		t.Fatalf("%+v", dinv)
	}

	ls := must(t, admin, "admin.invites.ls").([]any)
	if len(ls) != 2 {
		t.Fatal(ls)
	}
	ids := []string{}
	for _, e := range ls {
		m := e.(map[any]any)
		if _, has := m["code"]; has {
			t.Fatal("code in ls")
		}
		ids = append(ids, m["id"].(string))
		if m["id"] == res["id"] && (m["uses"] != uint64(3) || m["label"] != "Anna" || m["anywhere"] != false || m["valid-s"] != uint64(DefaultInviteValidS)) {
			t.Fatal(m)
		}
	}
	if !slices.IsSorted(ids) || !slices.Contains(ids, dev["id"].(string)) {
		t.Fatal(ids)
	}

	// Restart: invitations and root stay
	w.stop()
	again := startWriteNode(t, dir)
	if !bytes.Equal(again.n.InviteRoot.ID, w.n.InviteRoot.ID) {
		t.Fatal("new invitation root after restart")
	}
	a2 := dialSeed(t, again.tn, again.svc, seedOf(1), []TokenBundle{nodeToken(t, seedOf(7), peerOf(1), `right_prefix("admin.");`)})
	if ls := must(t, a2, "admin.invites.ls").([]any); len(ls) != 2 {
		t.Fatal(ls)
	}
	if c := callCode(a2, "admin.invites.remove", "0000000000000000"); c != CodeNotFound {
		t.Fatal(c)
	}
	if c := callCode(a2, "admin.invites.remove", "XYZ"); c != CodeBadRequest {
		t.Fatal(c)
	}
	must(t, a2, "admin.invites.remove", res["id"])
	if ls := must(t, a2, "admin.invites.ls").([]any); len(ls) != 1 {
		t.Fatal(ls)
	}

	// Tokens of the invitation root are valid in the scope of invite.groups only (EL3)
	must(t, a2, "admin.groups.set", "chat", []any{"echo"}, []any{})
	must(t, a2, "admin.groups.set", "other", []any{}, []any{"contacts."})
	tb, err := IssueInviteToken(again.n.InviteRoot, InviteGrant{Holder: peerOf(4), Groups: []string{"chat", "other"}, Node: []byte(again.n.Identity.PeerID), ValidS: 3600}, time.Now())
	if err != nil {
		t.Fatal(err)
	}
	b := dialSeed(t, again.tn, again.svc, seedOf(4), []TokenBundle{tb})
	if c := callCode(b, "echo", "x"); c != 0 {
		t.Fatal(c)
	}
	if c := callCode(b, "contacts.put"); c != CodeForbidden {
		t.Fatal(c)
	}
	// node check: a token for another node grants nothing here
	tbOther, _ := IssueInviteToken(again.n.InviteRoot, InviteGrant{Holder: peerOf(5), Groups: []string{"chat"}, Node: peerOf(9), ValidS: 3600}, time.Now())
	if c := callCode(dialSeed(t, again.tn, again.svc, seedOf(5), []TokenBundle{tbOther}), "echo", "y"); c != CodeForbidden {
		t.Fatal(c)
	}
	// A revocation of the invitation root is accepted by the node
	tok, _ := biscuit.Unmarshal(tb.Token)
	rev, err := SignRevocation(again.n.InviteRoot, 1, tok.RevocationIds()[0], 0)
	if err != nil {
		t.Fatal(err)
	}
	must(t, a2, "admin.revocations.put", rev)
	if c := callCode(b, "echo", "z"); c != CodeForbidden {
		t.Fatal(c)
	}
}

func TestInvitesOff(t *testing.T) {
	dir := writeDir(t, "")
	w := startWriteNode(t, dir)
	admin := dialSeed(t, w.tn, w.svc, seedOf(1), []TokenBundle{nodeToken(t, seedOf(7), peerOf(1), `right_prefix("admin.");`)})
	if c := callCode(admin, "admin.invites.create", map[string]any{"groups": []any{"chat"}}); c != CodeBadRequest {
		t.Fatal(c)
	}
	if c := callCode(admin, "admin.invites.root"); c != CodeBadRequest {
		t.Fatal(c)
	}
	if ls := must(t, admin, "admin.invites.ls").([]any); len(ls) != 0 {
		t.Fatal(ls)
	}
	if _, err := os.Stat(filepath.Join(dir, InviteDir)); err == nil {
		t.Fatal("invites/ without invite")
	}
}

// An invitation names the addresses that do not fit (RF19).
func TestInviteOmitted(t *testing.T) {
	const direct = "/ip4/203.0.113.5/tcp/4001"
	for _, profile := range []Profile{ProfileClassic, ProfilePQ} {
		name := profileText(profile)
		dir := nodeDir(t, `, "invite": {"groups": ["chat"]}`, "")
		file := filepath.Join(dir, "node.json")
		b, _ := os.ReadFile(file)
		text := strings.Replace(strings.Replace(string(b), `"classic"`, `"`+name+`"`, 1), `"test"`, `"alligator-test"`, 1)
		if err := os.WriteFile(file, []byte(text), 0o600); err != nil {
			t.Fatal(err)
		}
		cfg, err := LoadNodeConfig(file)
		if err != nil {
			t.Fatal(err)
		}
		n, err := NodeFromConfig(cfg, time.Now())
		if err != nil {
			t.Fatal(err)
		}
		s := NewAdmin(n.Identity.PeerID, profile, 0, nil, time.Now())
		id, err := NewIdentity(seedOf(8), profile)
		if err != nil {
			t.Fatal(err)
		}
		relay := "/ip4/203.0.113.10/tcp/4100/alg-relay/" + PeerIDText(id.PeerID)
		s.SetRelays([]string{relay})
		s.SetReserved(0, true)
		s.SetReach(ReachPrivate, [][]byte{mustMa(t, direct), mustMa(t, relay)})
		methods := AdminInviteMethods(n, s, AdminInviteIDs, nil)
		create := methods[slices.IndexFunc(methods, func(m ServiceMethod) bool { return m.Name == "admin.invites.create" })]
		check := func(option string, in, omitted []any) {
			t.Helper()
			arg := map[any]any{"groups": []any{"chat"}}
			if option != "" {
				arg[option] = true
			}
			v, err := create.Handler(context.Background(), Request{Args: []any{arg}})
			if err != nil {
				t.Fatal(name, option, err)
			}
			res := v.(map[string]any)
			inv, err := ParseInvite(res["text"].(string))
			if err != nil {
				t.Fatal(err)
			}
			out, _ := res["omitted"].([]any)
			if !slices.Equal(multiaddrTexts(inv.Addrs), in) || !slices.Equal(out, omitted) {
				t.Fatalf("%s %q: in %v, omitted %v", name, option, multiaddrTexts(inv.Addrs), out)
			}
		}
		if profile == ProfilePQ {
			// without the app key only the relay, with it both (up to 400 characters)
			check("", []any{relay}, []any{direct})
			check("net", []any{relay, direct}, nil)
			check("device", []any{relay, direct}, nil)
			// a relay with a very long name does not fit
			far := "/dns/" + strings.Repeat("a", 60) + ".example/tcp/4100/alg-relay/" + PeerIDText(id.PeerID)
			s.SetRelays([]string{far})
			s.SetReserved(0, true)
			s.SetReach(ReachPrivate, [][]byte{mustMa(t, direct)})
			check("device", []any{direct}, []any{far})
		} else {
			for _, option := range []string{"", "net", "device"} {
				check(option, []any{relay, direct}, nil)
			}
		}
		s.SetRelays(nil)
		s.SetReach(ReachPublic, [][]byte{mustMa(t, direct)})
		check("net", []any{direct}, nil)
	}
}
