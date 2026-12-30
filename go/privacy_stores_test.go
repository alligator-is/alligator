package alligator

// Data access and erasure cover every store of a node that names a peer (SPEC 13.4, PLANUNG
// RF26), like js/src/privacy-stores.test.ts: own devices, .from of own tokens, node.json, address
// records, failed setups. The last test reminds of the two methods when a new store appears.

import (
	"bytes"
	"context"
	"encoding/hex"
	"fmt"
	"io/fs"
	"os"
	"path/filepath"
	"regexp"
	"slices"
	"strings"
	"testing"
	"time"
)

const storesAt = "/ip4/127.0.0.1/tcp/4105"

func storesPeer(b byte) PeerID { return PeerID(peerOf(b)) }

func storesRoot(b byte) []byte {
	id, _, _ := OwnRootID(seedOf(b), ProfileClassic)
	return id
}

type storesNode struct {
	dir    string
	n      *NodeSetup
	s      *AdminState
	ticket string
	mine   TokenBundle
	refs   [][]byte
	now    uint64
}

// storesFilled: node 2 with peer 5 in every store on disk; 6 and 8 are other peers. The
// invitation root of peer 5, an own device of the node, has seed 15.
func storesFilled(t *testing.T) storesNode {
	t.Helper()
	p5 := PeerIDText(storesPeer(5))
	ticket, err := TicketText(Ticket{PeerID: storesPeer(5), Addrs: [][]byte{mustMA(t, storesAt)}})
	if err != nil {
		t.Fatal(err)
	}
	dir := nodeDir(t, fmt.Sprintf(`, "limits": {"datalogTimeMs": 1000}, "roots": [%q, {"id": %q, "scope": {"groups": ["guests"]}}],
		"invite": {"groups": ["guests"]}, "peers": {"anna": %q, "bert": %q, "laptop": %q}, "connect": {"keep": [%q, %q]},
		"relay": {"use": ["/ip4/127.0.0.1/tcp/4106/alg-relay/%s"]},
		"dht": {"bootstrap": ["/ip4/127.0.0.1/udp/4107", "/ip4/127.0.0.1/udp/4108/alg-dht/%s"]}`,
		RootIDText(storesRoot(7)), RootIDText(storesRoot(15)), p5, PeerIDText(storesPeer(6)), ticket, PeerIDText(storesPeer(6)), ticket, p5, p5), "")
	now := uint64(time.Now().UnixMilli())
	// peer 6 excludes peer 5 from the network (2.6)
	ring := CreateKeyRing("test")
	signer, err := NewIdentity(seedOf(6), ProfileClassic)
	if err != nil {
		t.Fatal(err)
	}
	renewed, key, err := MakeRenewal(ring, RenewalSigner{Identity: &signer}, now, RenewalChange{Out: [][]byte{peerOf(5)}}, "")
	if err != nil {
		t.Fatal(err)
	}
	if r := TakeRenewal(ring, renewed, []string{key}, now, func(Renewal, RenewalEntry) (RenewalTrust, bool) {
		return RenewalTrust{By: [][]byte{RenewalMarkOf(peerOf(13))}}, true // peer 13 has handed it over
	}); r != "ok" {
		t.Fatal(r)
	}
	if err := SaveKeyRing(filepath.Join(dir, RenewalsFile), ring); err != nil {
		t.Fatal(err)
	}
	// and this node has peer 7 on its list
	if err := SaveKeyTodo(dir, KeyTodo{Peers: []KeyTodoPeer{{storesPeer(5), now, KeyTodoDone}, {storesPeer(7), now, KeyTodoWait}}}); err != nil {
		t.Fatal(err)
	}
	loaded, err := LoadNodeConfig(filepath.Join(dir, "node.json"))
	if err != nil {
		t.Fatal(err)
	}
	n, err := NodeFromConfig(loaded, time.Now())
	if err != nil {
		t.Fatal(err)
	}
	x := storesNode{dir: dir, n: n, ticket: ticket, now: now}
	x.s = NewAdmin(n.Identity.PeerID, ProfileClassic, 0, n.RPC.Audit, time.Now())
	if err := saveInviteDevices(dir, InviteDevices{
		Devices: []OwnDevice{
			{Peer: peerOf(5), RootID: storesRoot(15), Todo: []DeviceOp{{DeviceOpRevoke, peerOf(6)}}},
			{Peer: peerOf(8), RootID: storesRoot(18), Todo: []DeviceOp{{DeviceOpLost, peerOf(5)}, {DeviceOpRevoke, peerOf(6)}}},
		},
		Gone: []DeviceGone{{Contact: peerOf(6), Lost: peerOf(5)}, {Contact: peerOf(6), Lost: peerOf(9)}},
	}); err != nil {
		t.Fatal(err)
	}
	held := func(right string, f heldFrom) []byte {
		ref, err := keepInviteToken(n, storesRoot(16), nodeToken(t, seedOf(16), []byte(n.Identity.PeerID), fmt.Sprintf("right(%q);", right)), f)
		if err != nil {
			t.Fatal(err)
		}
		return ref
	}
	x.refs = [][]byte{
		held("a", heldFrom{Peer: storesPeer(5), At: 1_700_000_000, Devices: []PeerID{storesPeer(8)}}),
		held("b", heldFrom{Peer: storesPeer(8), At: 1_700_000_001, Devices: []PeerID{storesPeer(5), storesPeer(9)}, Lost: []PeerID{storesPeer(5)}}),
	}
	held("c", heldFrom{Peer: storesPeer(6), At: 1_700_000_002})
	x.mine = nodeToken(t, seedOf(7), peerOf(5), `right("echo");`)
	if err := StorePut(n.RPC.Access.Store, x.mine); err != nil {
		t.Fatal(err)
	}
	if r, _ := AddRevocation(n.RPC.Revocations, signRevocationClassic(t, seedOf(7), 1, revocationIDOf(t, x.mine.Token), 0), time.Now()); r != "ok" {
		t.Fatal(r)
	}
	id, err := NewIdentity(seedOf(5), ProfileClassic)
	if err != nil {
		t.Fatal(err)
	}
	rec, err := CreateAddressRecord(id, [][]byte{mustMA(t, storesAt)}, 3600, x.now, false)
	if err != nil {
		t.Fatal(err)
	}
	if _, r := PutAddressRecord(n.Lookup.Book, rec, x.now); r != RecordOK {
		t.Fatal(r)
	}
	return x
}

// filesNaming: the files of the node that name the peer, as bytes, as hex or in text form.
func filesNaming(t *testing.T, dir string, peer PeerID) []string {
	t.Helper()
	out := []string{}
	err := filepath.WalkDir(dir, func(path string, d fs.DirEntry, err error) error {
		if err != nil || d.IsDir() {
			return err
		}
		raw, err := os.ReadFile(path)
		if err != nil {
			return err
		}
		for _, form := range []string{string(peer), hex.EncodeToString([]byte(peer)), PeerIDText(peer)} {
			if bytes.Contains(raw, []byte(form)) {
				rel, _ := filepath.Rel(dir, path)
				out = append(out, filepath.ToSlash(rel))
				break
			}
		}
		return nil
	})
	if err != nil {
		t.Fatal(err)
	}
	slices.Sort(out)
	return out
}

// Who invited, when another of its devices has renewed the token, and who gave a counter-token (11.4,
// PLANUNG IW1, IW3).
func TestPrivacyExportInviterAndBack(t *testing.T) {
	x := storesFilled(t)
	keep := func(right string, f heldFrom) []byte {
		ref, err := keepInviteToken(x.n, storesRoot(16), nodeToken(t, seedOf(16), []byte(x.n.Identity.PeerID), fmt.Sprintf("right(%q);", right)), f)
		if err != nil {
			t.Fatal(err)
		}
		return ref
	}
	ref := keep("d", heldFrom{Peer: storesPeer(8), At: 1, Inviter: storesPeer(14)})
	e, err := PrivacyExport(x.n, x.s, peerOf(14))
	if err != nil {
		t.Fatal(err)
	}
	empty := []any{}
	wantEqual(t, "inviter", e["from"], []any{map[string]any{"ref": ref, "peer": peerOf(8), "time": uint64(1), "devices": empty, "lost": empty, "key": false, "inviter": peerOf(14)}})
	ref = keep("e", heldFrom{Peer: storesPeer(12), At: 2, Back: "00112233445566ff"})
	back, err := PrivacyExport(x.n, x.s, peerOf(12))
	if err != nil {
		t.Fatal(err)
	}
	wantEqual(t, "back", back["from"], []any{map[string]any{"ref": ref, "peer": peerOf(12), "time": uint64(2), "devices": empty, "lost": empty, "key": false, "back": "00112233445566ff"}})
	for _, v := range []map[string]any{e, back} {
		if bad := CheckSchema(AdminDescribe["admin.privacy.export"]["result"], v); bad != nil {
			t.Errorf("the answer does not fit its description: %+v", *bad)
		}
	}
}

func TestPrivacyExportNamesEveryStore(t *testing.T) {
	x := storesFilled(t)
	e, err := PrivacyExport(x.n, x.s, peerOf(5))
	if err != nil {
		t.Fatal(err)
	}
	p5 := PeerIDText(storesPeer(5))
	wantEqual(t, "devices", e["devices"], []any{map[string]any{"root": storesRoot(15), "lost": false}})
	wantEqual(t, "reports", e["reports"], []any{
		map[string]any{"to": peerOf(5), "about": peerOf(6), "kind": "revoke"},
		map[string]any{"to": peerOf(8), "about": peerOf(5), "kind": "lost"},
		map[string]any{"to": peerOf(6), "about": peerOf(5), "kind": "gone"},
	})
	from := []any{
		map[string]any{"ref": x.refs[0], "peer": peerOf(5), "time": uint64(1_700_000_000), "devices": []any{peerOf(8)}, "lost": []any{}, "key": false},
		map[string]any{"ref": x.refs[1], "peer": peerOf(8), "time": uint64(1_700_000_001), "devices": []any{peerOf(5), peerOf(9)}, "lost": []any{peerOf(5)}, "key": false},
	}
	if bytes.Compare(x.refs[0], x.refs[1]) > 0 {
		slices.Reverse(from)
	}
	wantEqual(t, "from", e["from"], from)
	entry := func(path, value string) any { return map[string]any{"path": path, "value": value} }
	wantEqual(t, "config", e["config"], []any{
		entry("roots[1]", RootIDText(storesRoot(15))),
		entry("peers.anna", p5),
		entry("peers.laptop", x.ticket),
		entry("connect.keep[1]", x.ticket),
		entry("relay.use[0]", "/ip4/127.0.0.1/tcp/4106/alg-relay/"+p5),
		entry("dht.bootstrap[1]", "/ip4/127.0.0.1/udp/4108/alg-dht/"+p5),
	})
	wantEqual(t, "records", e["records"], []any{map[string]any{"addresses": []any{storesAt}, "time": x.now, "until": x.now + 3_600_000}})
	wantEqual(t, "attempts", e["attempts"], []any{})
	wantEqual(t, "renewals", e["renewals"], []any{map[string]any{"out": true, "time": x.now, "waiting": nil, "signed": []any{}, "passed": []any{}}})
	signer, err := PrivacyExport(x.n, x.s, peerOf(6))
	if err != nil {
		t.Fatal(err)
	}
	wantEqual(t, "renewals of the signer", signer["renewals"], []any{map[string]any{"out": nil, "time": nil, "waiting": nil, "signed": []any{x.now}, "passed": []any{}}})
	waits, err := PrivacyExport(x.n, x.s, peerOf(7))
	if err != nil {
		t.Fatal(err)
	}
	wantEqual(t, "renewals of who waits", waits["renewals"], []any{map[string]any{"out": nil, "time": nil, "waiting": x.now, "signed": []any{}, "passed": []any{}}})
	passed, err := PrivacyExport(x.n, x.s, peerOf(13))
	if err != nil {
		t.Fatal(err)
	}
	wantEqual(t, "renewals on its word", passed["renewals"], []any{map[string]any{"out": nil, "time": nil, "waiting": nil, "signed": []any{}, "passed": []any{x.now}}})
	wantEqual(t, "revocations", e["revocations"], uint64(1))
	for _, x := range []map[string]any{e, signer, waits, passed} { // of the peers 5, 6, 7 and 13
		if bad := CheckSchema(AdminDescribe["admin.privacy.export"]["result"], x); bad != nil {
			t.Errorf("the answer about %x does not fit its description: %+v", x["peer-id"], *bad)
		}
	}
	// a peer the node does not know: every part is there, and empty
	other, err := PrivacyExport(x.n, x.s, peerOf(11))
	if err != nil {
		t.Fatal(err)
	}
	empty := map[string]any{"peer-id": peerOf(11), "revocations": uint64(0), "log-total": uint64(0)}
	for _, k := range []string{"tokens", "log", "connections", "keys", "invites", "devices", "reports", "from", "config", "records", "attempts", "renewals"} {
		empty[k] = []any{}
	}
	wantEqual(t, "unknown peer", other, empty)
}

func TestPrivacyDeleteSaysWhatStays(t *testing.T) {
	x := storesFilled(t)
	stay := []string{"invites/" + InviteDevicesFile, "node.json", KeyTodoFile}
	for _, r := range x.refs {
		stay = append(stay, "held/"+hex.EncodeToString(r)+".from")
	}
	slices.Sort(stay)
	wantEqual(t, "files before", filesNaming(t, x.dir, storesPeer(5)), append(slices.Clone(stay), "tokens/"+hex.EncodeToString(TokenRef(x.mine.Token))))
	del := func(peer []byte) (map[string]any, map[string]any) {
		t.Helper()
		d, err := PrivacyDelete(x.n, x.s, peer)
		if err != nil {
			t.Fatal(err)
		}
		return d["deleted"].(map[string]any), d["retained"].(map[string]any)
	}
	deleted, retained := del(peerOf(5))
	wantEqual(t, "deleted", deleted, map[string]any{"tokens": uint64(1), "keys": uint64(0), "invites": uint64(0), "records": uint64(1), "attempts": uint64(0)})
	wantEqual(t, "retained", retained, map[string]any{"log": uint64(0), "log-until": nil, "revocations": uint64(1), "connections": uint64(0),
		"devices": uint64(1), "reports": uint64(3), "from": uint64(2), "config": uint64(6), "renewals": uint64(1)})
	wantEqual(t, "files after", filesNaming(t, x.dir, storesPeer(5)), stay)
	now := uint64(time.Now().UnixMilli())
	if _, _, ok := GetAddressRecord(x.n.Lookup.Book, storesPeer(5), now); ok {
		t.Error("the address record is still there")
	}
	again, _ := del(peerOf(5))
	wantEqual(t, "again", again, map[string]any{"tokens": uint64(0), "keys": uint64(0), "invites": uint64(0), "records": uint64(0), "attempts": uint64(0)})
	// the own record is no data about another peer: it stays for $lookup
	if _, _, err := OwnRecord(x.n.Lookup, now); err != nil {
		t.Fatal(err)
	}
	own, _ := del([]byte(x.n.Identity.PeerID))
	wantEqual(t, "own record", own["records"], uint64(0))
	if _, _, ok := GetAddressRecord(x.n.Lookup.Book, x.n.Identity.PeerID, now); !ok {
		t.Error("the own record is gone")
	}
}

func TestPrivacyAttempts(t *testing.T) {
	ctx := context.Background()
	quiet := map[string]any{"connect": map[string]any{"lookup": false}}
	n := findNode(t, 1, quiet, "", RunOptions{DialLoopback: true})
	c := findNode(t, 3, quiet, `right_prefix("admin.");`, RunOptions{DialLoopback: true})
	if _, err := NodeConnect(ctx, c, n.PeerID, ConnectOptions{Addrs: [][]byte{mustMA(t, "/ip4/127.0.0.1/tcp/"+n.Addresses[0][strings.LastIndex(n.Addresses[0], ":")+1:])}}); err != nil {
		t.Fatal(err)
	}
	call := func(m string) map[string]any {
		t.Helper()
		v, err := NodeCall(ctx, c, n.PeerID, m, []any{peerOf(5)}, ConnectOptions{})
		if err != nil {
			t.Fatal(m, err)
		}
		return strMap(v)
	}
	// nothing listens on port 1
	if _, err := NodeConnect(ctx, n, storesPeer(5), ConnectOptions{Addrs: [][]byte{mustMA(t, "/ip4/127.0.0.1/tcp/1")}}); err == nil {
		t.Fatal("connected to nobody")
	}
	wantEqual(t, "attempts", call("admin.privacy.export")["attempts"], []any{map[any]any{"dial": uint64(1), "punch": uint64(0), "addresses": []any{"/ip4/127.0.0.1/tcp/1"}}})
	wantEqual(t, "deleted", strMap(call("admin.privacy.delete")["deleted"])["attempts"], uint64(1))
	wantEqual(t, "attempts after", call("admin.privacy.export")["attempts"], []any{})
	wantEqual(t, "deleted again", strMap(call("admin.privacy.delete")["deleted"])["attempts"], uint64(0))
}

const (
	storeConn  = "ends with the connection, which is under connections"
	storeCount = "counter of a limit by IP address, without a peer ID"
	storeApp   = "belongs to the application, not to the node"
)

// knownStores: every place that writes files, and every map by text or peer ID in the state of
// a node, with where the two methods have it, or why it is not theirs.
var knownStores = map[string]string{
	"file access":         "tokens/: tokens",
	"file admin_write":    "node.json: config; access.datalog names only groups",
	"file audit_days":     "audit/: log, by pseudonym",
	"file config_load":    "node.seed: the node itself",
	"file dht_cache":      "dht.cache: dht",
	"file invite_devices": "invites/devices: devices, reports",
	"file invite_records": "invites/<id>: invites",
	"file invites":        "invites/root.seed: the node itself",
	"file node":           "held/: the own tokens; <ref>.from: from",
	"file renewals_file":  "renewals.key, renewals.todo: renewals",
	"file revocations":    "revocations/: revocations; roots/<id>.pq: keys of roots",

	"access.index": "tokens", "access.mem": "tokens",
	"access.conns":          storeConn,
	"access.known":          "from invites/devices and held/<ref>.from: devices, from",
	"access.changed":        "from invites/<id>: invites",
	"addrrecord.entries":    "records",
	"authorizer.revoked":    "revocations",
	"authorizer.peers":      "the presented ones of tokens, until the connection ends",
	"authorizer.cache":      "decisions, at most 1 min",
	"authorizer.groupCache": "decisions, at most 1 min",
	"authorizer.busy":       "counter of checks that took too long or cost much, at most 1 min",
	"authorizer.rights":     "from access.datalog: groups and their methods, no peer",
	"authorizer.scoped":     "parsed policies, by groups of a scope in node.json",
	"config.Forward":        "own targets of node.json, by name: config",
	"config.Peers":          "node.json: config",
	"config_load.Scopes":    "roots of node.json: config",
	"connmgr.states":        storeConn,
	"connmgr.backoff":       "attempts",
	"connmgr.hints":         "attempts",
	"connmgr.tcpFirst":      "attempts",
	"connmgr.keep":          "from connect.keep: config",
	"connmgr.tickets":       "from peers and connect.keep: config",
	"connmgr.punchWaits":    "attempts",
	"connmgr.punching":      storeConn,
	"connmgr.punchTimers":   "timers of kept peers: config",
	"dht_check.failed":      "dht-verify",
	"dht_check.sources":     storeCount,
	"dht_guard.counts":      storeCount,
	"dht_guard.nets":        "networks of the requests of the last 2 min",
	"dht_service.open":      "own requests, at most seconds",
	"dht_service.pings":     "own requests, at most seconds",
	"dht_service.later":     "own requests that wait for seconds, deleted with the contact",
	"dht_service.asked":     "addresses asked, without a peer ID, 5 min",
	"dht_service.silent":    "IDs of contacts, deleted with the contact",
	"dht_store.Entries":     "entries for others: the node cannot tell whose they are",
	"dht_store.Sources":     storeCount,
	"dht_verify.peers":      "dht-verify; its tokens are under tokens until the connection ends",
	"dht_verify.open":       "checks that wait or run, at most minutes",
	"dht_verify.ended":      "peers that dht.cache drops, at most until its next check",
	"dial_limits.perIP":     storeCount,
	"discover.seen":         "one search",
	"discover.quiet":        "peer ID and time of an mDNS question, 10 min",
	"distribute.measured":   storeApp, "distribute.turns": storeApp, "distribute.dialed": storeApp,
	"distribute.dialing":     storeApp,
	"guests.tries":           storeCount,
	"guests.open":            storeConn,
	"invite_confirm.waiting": "a redemption that waits for a person, at most 110 s",
	"invite_redeem.fails":    storeCount,
	"invite_redeem.shares":   "counter per relay, no address",
	"key_trust.Named":        "node.json: config",
	"limits.perIP":           storeConn,
	"limits.perPeer":         storeConn,
	"limits.rate":            storeCount,
	"limits.keyFetches":      storeCount,
	"lookup.conns":           storeConn,
	"mainline_service.open":  "own requests, at most seconds",
	"manifest.entries":       storeConn,
	"nat.last":               "addresses of a caller that were dialed back, for a limit of 1 min",
	"pool.conns":             storeConn,
	"pool.dialing":           "a running setup, at most 15 s",
	"pq.keys":                "keys",
	"punch.calls":            "times of calls per peer, for a limit of 1 min",
	"punch.pending":          "a running hole punching, at most 10 s",
	"reach.peers":            "helpers of the running check, at most seconds",
	"relay.reservations":     storeConn,
	"renewals.Keys":          "the keys of the network",
	"renewals_marks.keys":    "only while the ring is put in order",
	"revocations.asked":      "who was asked for revocations lately, at most two intervals (30 min)",
	"revocations.roots":      "revocations",
	"rpc.own":                "the own tokens",
	"rpc.shown":              "refs of the own tokens presented over this connection",
	"rpc_service.describe":   "descriptions of the own methods",
	"rpc_service.Describe":   "descriptions of methods",
	"scope_policies.methods": "methods in authorizer.rights",
	"run.names":              "from peers in node.json: config",
	"named_call.byID":        "names under peers in node.json: config",
	"held_watch.ends":        "token-refs of the own tokens in held/: from",
	"run.renewAttempts":      "own tokens and the time of the last renewal",
	"websocket.headers":      "one request",
}

func TestPrivacyKnowsEveryStore(t *testing.T) {
	writes := regexp.MustCompile(`\b(os\.(WriteFile|OpenFile|Create|CreateTemp)|writeAtomic)\(`)
	// by anything but a number: text, a peer ID, or a type with a name of its own that may hold one
	field := regexp.MustCompile(`^\t+(\w+)\s+map\[(\w+)\]`)
	number := regexp.MustCompile(`^u?int\d*$`)
	files, err := filepath.Glob("*.go")
	if err != nil || len(files) == 0 {
		t.Fatal(files, err)
	}
	found := map[string]bool{}
	for _, file := range files {
		if strings.HasSuffix(file, "_test.go") {
			continue
		}
		raw, err := os.ReadFile(file)
		if err != nil {
			t.Fatal(err)
		}
		name := strings.TrimSuffix(file, ".go")
		for _, line := range strings.Split(string(raw), "\n") {
			if writes.MatchString(line) {
				found["file "+name] = true
			}
			if m := field.FindStringSubmatch(line); m != nil && m[1] != "return" && m[1] != "case" && !number.MatchString(m[2]) {
				found[name+"."+m[1]] = true
			}
		}
	}
	for x := range found {
		if knownStores[x] == "" {
			t.Errorf("new store %q: if it keeps a peer ID or an IP address, it belongs into admin.privacy.export and .delete and into SPEC 13.1, 13.3 and 13.4 (also in TS and Rust); then enter it in knownStores with the reason", x)
		}
	}
	for x := range knownStores {
		if !found[x] {
			t.Errorf("%q is gone from the code: take it out of knownStores", x)
		}
	}
}
