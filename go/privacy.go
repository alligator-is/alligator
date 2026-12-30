package alligator

// Data access and erasure (SPEC 13.4, PLANUNG 3b.6, RF26): admin.privacy.export,
// admin.privacy.log and admin.privacy.delete. A node stores for a peer ID: tokens in the store tokens/
// (and the same ones in the authorizer), entries in the audit log (as pseudonym, 13.3), the
// static ML-KEM key in the cache, open connections, redemptions of invitations, its address
// record, failed setups and, with the DHT on, its address as contact there (2.4). The operator's
// own settings name peers too: own devices (invites/devices), the inviting node of own tokens
// (held/<ref>.from) and node.json. The deletion keeps those and counts them. A new store belongs
// into both methods (privacy_stores_test.go reminds of it).
// Same in JS (privacy.ts) and Rust (privacy.rs).

import (
	"bytes"
	"cmp"
	"context"
	"encoding/hex"
	"errors"
	"fmt"
	"iter"
	"maps"
	"net"
	"os"
	"path/filepath"
	"slices"
	"sort"
	"strings"
	"time"
)

// AdminPrivacyMethodIDs are the IDs of admin.privacy.export, .delete and .log.
type AdminPrivacyMethodIDs struct{ Export, Delete, Log uint64 }

// DefaultAdminPrivacyIDs are the IDs when the caller chooses no others.
var DefaultAdminPrivacyIDs = AdminPrivacyMethodIDs{Export: 55, Delete: 56, Log: 85}

// PrivacyExportBytes: admin.privacy.export names the latest entries of the log as long as the
// answer has at most this many bytes; one message takes 65519 (5).
const PrivacyExportBytes = 60_000

// TokenRevocationIDs returns the revocation IDs (8.8) directly from the protobuf: the
// signature of each block, authority first. Without checking the signatures.
func TokenRevocationIDs(token []byte) ([][]byte, error) {
	top, err := protoFields(token)
	if err != nil {
		return nil, err
	}
	var out [][]byte
	for _, no := range []uint64{2, 3} {
		for _, f := range top {
			if f.no != no || !f.isLen {
				continue
			}
			signed, err := protoFields(f.bytes)
			if err != nil {
				return nil, err
			}
			sig := firstBytes(signed, 3)
			if sig == nil {
				return nil, errors.New("SignedBlock without signature")
			}
			out = append(out, append([]byte{}, sig...))
		}
	}
	return out, nil
}

// StoreEntries returns all readable tokens in the store with their ref, without
// changing the order of use (data access, 13.4).
func StoreEntries(s *TokenStore) [][2]any {
	s.mu.Lock()
	defer s.mu.Unlock()
	var out [][2]any
	for e := s.order.Front(); e != nil; e = e.Next() {
		key := e.Value.(string)
		raw := s.mem[key]
		if s.dir != "" {
			raw, _ = os.ReadFile(filepath.Join(s.dir, key))
		}
		ref, _ := hex.DecodeString(key)
		if v, err := DecodeValue(raw); err == nil {
			if b, ok := BundleFromValue(v); ok && bytes.Equal(TokenRef(b.Token), ref) {
				out = append(out, [2]any{ref, b})
			}
		}
	}
	return out
}

// StoreRemove removes a token from the store (erasure, 13.4); false if it was missing.
func StoreRemove(s *TokenStore, ref []byte) bool {
	s.mu.Lock()
	defer s.mu.Unlock()
	key := hex.EncodeToString(ref)
	if _, ok := s.index[key]; !ok {
		return false
	}
	s.drop(key)
	return true
}

// KeyCacheOf is the cache that handshakes with this configuration use.
func KeyCacheOf(cfg HandshakeConfig) *KeyCache { return keyCache(cfg) }

// ForgetStaticKey removes the static key of a peer (erasure, 13.4).
func ForgetStaticKey(c *KeyCache, p PeerID) bool {
	c.mu.Lock()
	defer c.mu.Unlock()
	_, ok := c.keys[p]
	delete(c.keys, p)
	return ok
}

type heldToken struct {
	ref    []byte
	bundle TokenBundle
}

// tokensOf: tokens in the store whose holder is the peer, ascending by token-ref.
func tokensOf(n *NodeSetup, peer []byte) []heldToken {
	if n.RPC.Access == nil || n.RPC.Access.Store == nil {
		return nil
	}
	var out []heldToken
	for _, e := range StoreEntries(n.RPC.Access.Store) {
		b := e[1].(TokenBundle)
		holders, err := TokenHolders(b.Token)
		if err != nil {
			continue
		}
		for _, h := range holders {
			if bytes.Equal(h, peer) {
				out = append(out, heldToken{e[0].([]byte), b})
				break
			}
		}
	}
	sort.Slice(out, func(i, j int) bool { return bytes.Compare(out[i].ref, out[j].ref) < 0 })
	return out
}

// logOf: entries of the audit log for this peer, day by day: pseudonym with every existing
// log-key (13.3).
func logOf(n *NodeSetup, peer []byte) iter.Seq[[]AuditEntry] {
	return func(yield func([]AuditEntry) bool) {
		l := n.RPC.Audit
		if l == nil {
			return
		}
		names := map[string]bool{}
		l.mu.Lock()
		for _, k := range l.keys {
			names[string(AuditPseudonym(k.key, peer))] = true
		}
		l.mu.Unlock()
		own := func(entries []AuditEntry) []AuditEntry {
			return slices.DeleteFunc(entries, func(e AuditEntry) bool { return e.Peer == nil || !names[string(e.Peer)] })
		}
		if l.dir == "" {
			yield(own(AuditEntries(l, 0)))
			return
		}
		for _, day := range AuditDays(l, 0) {
			if !yield(own(ReadAuditDay(l, day, 0))) {
				return
			}
		}
	}
}

// latestLog: the latest entries of this peer that fit into room bytes, oldest first, and how many
// there are.
func latestLog(n *NodeSetup, peer []byte, room int) ([]any, uint64) {
	latest, sizes := []any{}, []int{}
	used, total := 0, uint64(0)
	for entries := range logOf(n, peer) {
		total += uint64(len(entries))
		for _, e := range entries {
			size := len(encodeEntry(e))
			latest, sizes = append(latest, AuditEntryValue(e)), append(sizes, size)
			used += size
		}
		first := 0
		for ; first < len(sizes) && used > room; first++ {
			used -= sizes[first]
		}
		latest, sizes = slices.Clone(latest[first:]), slices.Clone(sizes[first:])
	}
	return latest, total
}

func connsOf(s *AdminState, peer []byte) []*PeerRecord {
	s.mu.Lock()
	defer s.mu.Unlock()
	var out []*PeerRecord
	for _, r := range s.conns {
		if string(r.Peer) == string(peer) {
			out = append(out, r)
		}
	}
	return out
}

// revocationsOf: known revocations of blocks of these tokens.
func revocationsOf(n *NodeSetup, tokens []heldToken) uint64 {
	if n.RPC.Revocations == nil {
		return 0
	}
	revoked := map[string]bool{}
	for _, id := range RevokedIDs(n.RPC.Revocations) {
		revoked[string(id)] = true
	}
	count := uint64(0)
	for _, t := range tokens {
		ids, _ := TokenRevocationIDs(t.bundle.Token)
		for _, id := range ids {
			if revoked[string(id)] {
				count++
			}
		}
	}
	return count
}

// settingsOf: where the operator's own files name the peer, each as in the export.
type settingsOf struct {
	devices, reports, from, config []any
}

// peerSettings reads invites/devices, held/*.from and node.json.
func peerSettings(n *NodeSetup, peer []byte) (settingsOf, error) {
	n.mu.Lock()
	defer n.mu.Unlock()
	device, reports := devicesOf(n, peer)
	out := settingsOf{devices: []any{}, reports: reports, from: fromOf(n, peer)}
	if device != nil {
		out.devices = append(out.devices, map[string]any{"root": device.RootID, "lost": device.Lost})
	}
	var err error
	out.config, err = configOf(n, peer, device)
	return out, err
}

// devicesOf: the peer in invites/devices: its entry as own device, and the waiting messages to
// it or about it. Under n.mu.
func devicesOf(n *NodeSetup, peer []byte) (*OwnDevice, []any) {
	d := LoadInviteDevices(filepath.Dir(n.Path))
	var device *OwnDevice
	reports := []any{}
	add := func(to, about []byte, kind string) {
		if bytes.Equal(to, peer) || bytes.Equal(about, peer) {
			reports = append(reports, map[string]any{"to": to, "about": about, "kind": kind})
		}
	}
	for i, x := range d.Devices {
		if device == nil && bytes.Equal(x.Peer, peer) {
			device = &d.Devices[i]
		}
		for _, t := range x.Todo {
			kind := "revoke"
			if t.Op == DeviceOpLost {
				kind = "lost"
			}
			add(x.Peer, t.Peer, kind)
		}
	}
	for _, g := range d.Gone {
		add(g.Contact, g.Lost, "gone")
	}
	return device, reports
}

// fromOf: every held/<ref>.from that names the peer, ascending by token-ref. Under n.mu.
func fromOf(n *NodeSetup, peer []byte) []any {
	dir := HeldDir(n.Path)
	files, _ := os.ReadDir(dir) // sorted by name; none = no own tokens
	out := []any{}
	ids := func(list []PeerID) []any {
		v := []any{}
		for _, p := range list {
			v = append(v, []byte(p))
		}
		return v
	}
	for _, e := range files {
		name, ok := strings.CutSuffix(e.Name(), ".from")
		ref, err := hex.DecodeString(name)
		if !ok || err != nil || len(ref) != 16 {
			continue
		}
		f, ok := loadHeldFrom(dir, ref)
		p := PeerID(peer)
		if ok && (f.Peer == p || f.Inviter == p || slices.Contains(f.Devices, p) || slices.Contains(f.Lost, p)) {
			v := map[string]any{"ref": ref, "peer": []byte(f.Peer), "time": f.At, "devices": ids(f.Devices), "lost": ids(f.Lost), "key": f.Key}
			if f.Inviter != "" {
				v["inviter"] = []byte(f.Inviter)
			}
			if f.Back != "" {
				v["back"] = f.Back
			}
			out = append(out, v)
		}
	}
	return out
}

// configOf: the entries of node.json that name the peer, with their path as in 11.4: names and
// tickets, kept peers, relays, start contacts, and roots with its key or the invitation root of
// its entry as own device. Under n.mu.
func configOf(n *NodeSetup, peer []byte, device *OwnDevice) ([]any, error) {
	c, err := readConfig(n.Path)
	if err != nil {
		return nil, err
	}
	out := []any{}
	add := func(path, value string, match bool) {
		if match {
			out = append(out, map[string]any{"path": path, "value": value})
		}
	}
	root := func(text string) bool {
		id, err := ParseRootIDText(text)
		return err == nil && (bytes.Equal(rootIDEd25519(id), PeerIDEd25519(PeerID(peer))) || device != nil && bytes.Equal(id, device.RootID))
	}
	keep := func(text string) bool {
		p, err := KeepPeer(text)
		return err == nil && string(p) == string(peer)
	}
	for i, r := range c.Roots {
		add(fmt.Sprintf("roots[%d]", i), r.ID, root(r.ID))
	}
	for i, r := range c.TrustGroupsFrom {
		add(fmt.Sprintf("trustGroupsFrom[%d]", i), r, root(r))
	}
	for _, name := range slices.Sorted(maps.Keys(c.Peers)) {
		for i, s := range c.Peers[name] {
			path := "peers." + name
			if len(c.Peers[name]) > 1 {
				path = fmt.Sprintf("%s[%d]", path, i)
			}
			add(path, s, keep(s))
		}
	}
	for i, s := range c.Connect.Keep {
		add(fmt.Sprintf("connect.keep[%d]", i), s, keep(s))
	}
	for i, s := range c.Relay.Use {
		b, _ := ParseMultiaddr(s)
		_, relay, ok := RelayBase(b)
		add(fmt.Sprintf("relay.use[%d]", i), s, ok && string(relay) == string(peer))
	}
	for i, s := range c.DHT.Bootstrap {
		b, _ := ParseMultiaddr(s)
		t, err := DHTBootstrapTarget(b)
		add(fmt.Sprintf("dht.bootstrap[%d]", i), s, err == nil && string(t.PeerID) == string(peer))
	}
	return out, nil
}

// renewalsOf is the peer in the renewals of the appKey (2.6): excluded or taken back since when, since
// when it waits to be excluded (renewals.todo), and the times of those it signed and of those that count
// on its word, with these also the times of the exclusions of which nothing else is left.
func renewalsOf(n *NodeSetup, peer []byte) []any {
	r, who := NodeRing(n.Keys), RenewalMarkOf(peer)
	out := map[string]any{"out": nil, "time": nil, "waiting": nil}
	marks := RingMarks(r)
	i := slices.IndexFunc(marks, func(m RenewalMark) bool { return bytes.Equal(m.Who, who) })
	if i >= 0 {
		out["out"], out["time"] = marks[i].Out, marks[i].At
	}
	signed, passed := []any{}, []any{}
	var times []uint64
	for _, x := range r.Renewals {
		if bytes.Equal(x.Renewal.Signer, peer) {
			signed = append(signed, x.Renewal.At)
		}
		if hasID(x.By, who) {
			times = append(times, x.Renewal.At)
		}
	}
	for _, l := range r.Left {
		if bytes.Equal(l.By, who) {
			for _, m := range l.Marks {
				times = append(times, m.At)
			}
		}
	}
	slices.SortFunc(times, func(a, b uint64) int { return cmp.Compare(b, a) })
	for _, at := range slices.Compact(times) {
		passed = append(passed, at)
	}
	out["signed"], out["passed"] = signed, passed
	n.mu.Lock()
	defer n.mu.Unlock()
	todo := slices.IndexFunc(n.KeyTodo.Peers, func(x KeyTodoPeer) bool { return bytes.Equal([]byte(x.Peer), peer) })
	if todo >= 0 && n.KeyTodo.Peers[todo].State != KeyTodoDone {
		out["waiting"] = n.KeyTodo.Peers[todo].Since
	}
	if i < 0 && todo < 0 && len(signed) == 0 && len(passed) == 0 {
		return []any{}
	}
	return []any{out}
}

// PrivacyExport: {peer-id, tokens: [* token-bundle], log: [* audit-entry], log-total,
// connections: [* peer-info], keys: [* bstr], invites: [* {id, label, time, until}],
// devices: [? {root, lost}], reports: [* {to, about, kind}], from: [* {ref, peer, time, devices,
// lost, key}], config: [* {path, value}], records: [? {addresses, time, until}], attempts: [? {dial,
// punch, addresses}], renewals: [? {out, time, waiting, signed, passed}], revocations, ? dht: [? {address, seen}], ? dht-verify: [? {until, failed}]}
// (Appendix C, privacy-export;
// invites since PLANUNG EL19, devices to revocations since RF26). log holds the latest entries
// that fit (PrivacyExportBytes), log-total their number in the log; admin.privacy.log sends them
// all.
func PrivacyExport(n *NodeSetup, s *AdminState, peer []byte) (map[string]any, error) {
	settings, err := peerSettings(n, peer)
	if err != nil {
		return nil, err
	}
	held := tokensOf(n, peer)
	tokens := []any{}
	for _, t := range held {
		tokens = append(tokens, BundleValue(t.bundle))
	}
	conns := []any{}
	for _, r := range connsOf(s, peer) {
		conns = append(conns, PeerValue(r, 0))
	}
	keys := []any{}
	if ek := peekStaticKey(KeyCacheOf(n.Handshake), PeerID(peer)); ek != nil {
		keys = append(keys, ek)
	}
	n.mu.Lock()
	invites := inviteRedemptionsOf(filepath.Dir(n.Path), peer)
	n.mu.Unlock()
	records := []any{}
	if _, r, ok := GetAddressRecord(n.Lookup.Book, PeerID(peer), uint64(time.Now().UnixMilli())); ok {
		records = append(records, map[string]any{"addresses": multiaddrTexts(r.Addrs), "time": r.Seq, "until": r.Seq + r.TTL*1000})
	}
	tried := []any{}
	if m := adminManager(s); m != nil {
		if a, ok := managerAttempts(m, PeerID(peer)); ok {
			v := map[string]any{"dial": uint64(a.dial), "punch": uint64(a.punch), "addresses": multiaddrTexts(a.addrs)}
			if !a.tcpUntil.IsZero() {
				v["tcp-until"] = uint64(a.tcpUntil.UnixMilli())
			}
			tried = append(tried, v)
		}
	}
	out := map[string]any{"peer-id": append([]byte{}, peer...), "tokens": tokens, "log": []any{}, "log-total": uint64(0), "connections": conns, "keys": keys, "invites": invites,
		"devices": settings.devices, "reports": settings.reports, "from": settings.from, "config": settings.config,
		"records": records, "attempts": tried, "renewals": renewalsOf(n, peer), "revocations": revocationsOf(n, held)}
	if d := adminDHT(s); d != nil {
		contacts, checks := []any{}, []any{}
		p := NodeDHTPeerOf(d, PeerID(peer))
		if c := p.Contact; p.IsContact {
			contacts = append(contacts, map[string]any{"address": AddressText(&net.TCPAddr{IP: c.IP, Port: int(c.Port)}), "seen": c.Seen})
		}
		if p.IsChecked {
			failed := []any{}
			for _, n := range p.Failed {
				failed = append(failed, AddressText(&net.TCPAddr{IP: n.IP, Port: int(n.Port)}))
			}
			slices.SortFunc(failed, func(a, b any) int { return strings.Compare(a.(string), b.(string)) })
			checks = append(checks, map[string]any{"until": p.Until, "failed": failed})
		}
		out["dht"], out["dht-verify"] = contacts, checks
	}
	rest, err := EncodeValue(out)
	if err != nil {
		return nil, err
	}
	// the length of the list and the number take up to 12 bytes more than now
	out["log"], out["log-total"] = latestLog(n, peer, PrivacyExportBytes-len(rest)-12)
	return out, nil
}

func peekStaticKey(c *KeyCache, p PeerID) []byte {
	c.mu.Lock()
	defer c.mu.Unlock()
	if e := c.keys[p]; e != nil {
		return append([]byte{}, e.ek...)
	}
	return nil
}

// PrivacyDelete: tokens (store and authorizer), the static key, the peer's redemptions of
// invitations (after revoking their tokens, EL19), its address record, its failed setups and its
// contact in the DHT go immediately. Until the end of their retention period (13.3) the entries
// in the audit log and the revocations concerning the peer's tokens stay; open connections stay,
// without tokens. Own devices, waiting messages, .from of own tokens, the renewals of the appKey and
// node.json stay too and are only counted: the protection against lost devices and excluded peers
// and the operator's settings depend on them (RF26). The own address record stays as well, $lookup
// answers with it.
// {deleted: {tokens, keys, invites, records, attempts, ? dht}, retained: {log, log-until,
// revocations, connections, devices, reports, from, config, renewals}}.
func PrivacyDelete(n *NodeSetup, s *AdminState, peer []byte) (map[string]any, error) {
	// what stays, before anything goes: an unreadable node.json fails here
	settings, err := peerSettings(n, peer)
	if err != nil {
		return nil, err
	}
	// then the redemptions, so the revocations of their tokens count below
	n.mu.Lock()
	invites, _, err := forgetInviteRedemptions(n, peer, false, nil)
	n.mu.Unlock()
	if err != nil {
		return nil, err
	}
	tokens := tokensOf(n, peer)
	revokedCount := revocationsOf(n, tokens)
	deleted := uint64(0)
	for _, t := range tokens {
		if StoreRemove(n.RPC.Access.Store, t.ref) {
			deleted++
		}
	}
	if n.Authorizer != nil {
		RemovePeer(n.Authorizer, peer)
	}
	key := uint64(0)
	if ForgetStaticKey(KeyCacheOf(n.Handshake), PeerID(peer)) {
		key = 1
	}
	record, tried := uint64(0), uint64(0)
	if string(peer) != string(n.Identity.PeerID) && ForgetAddressRecord(n.Lookup.Book, PeerID(peer)) {
		record = 1
	}
	if m := adminManager(s); m != nil && managerForget(m, PeerID(peer)) {
		tried = 1
	}
	log, last := uint64(0), int64(0)
	for entries := range logOf(n, peer) {
		log += uint64(len(entries))
		for _, e := range entries {
			last = max(last, e.Time)
		}
	}
	var until any
	if log > 0 {
		until = uint64(last + n.RPC.Audit.periods.keepMs)
	}
	gone := map[string]any{"tokens": deleted, "keys": key, "invites": uint64(invites), "records": record, "attempts": tried}
	if d := adminDHT(s); d != nil {
		gone["dht"] = uint64(0)
		if NodeDHTForget(d, PeerID(peer)) {
			gone["dht"] = uint64(1)
		}
	}
	return map[string]any{
		"deleted": gone,
		"retained": map[string]any{
			"log":         log,
			"log-until":   until,
			"revocations": revokedCount,
			"connections": uint64(len(connsOf(s, peer))),
			"devices":     uint64(len(settings.devices)),
			"reports":     uint64(len(settings.reports)),
			"from":        uint64(len(settings.from)),
			"config":      uint64(len(settings.config)),
			"renewals":    uint64(len(renewalsOf(n, peer))),
		},
	}, nil
}

// AdminPrivacyMethods are the three methods for a node from node.json.
func AdminPrivacyMethods(n *NodeSetup, s *AdminState, ids AdminPrivacyMethodIDs) []ServiceMethod {
	method := func(name string, id uint64, f func(*NodeSetup, *AdminState, []byte) (map[string]any, error)) ServiceMethod {
		return ServiceMethod{Name: name, ID: id, Describe: AdminDescribe[name], Handler: func(_ context.Context, r Request) (any, error) {
			p, err := peerArg(r.Args)
			if err != nil {
				return nil, err
			}
			return f(n, s, p)
		}}
	}
	return []ServiceMethod{
		method("admin.privacy.export", ids.Export, PrivacyExport),
		method("admin.privacy.delete", ids.Delete, PrivacyDelete),
		{Name: "admin.privacy.log", ID: ids.Log, Kind: KindOutput, Describe: AdminDescribe["admin.privacy.log"], Stream: func(_ context.Context, r Request, _ iter.Seq2[any, error], out func(any) error) (any, error) {
			p, err := peerArg(r.Args)
			if err != nil {
				return nil, err
			}
			sent := uint64(0)
			for entries := range logOf(n, p) {
				if err := sendEntries(entries, out, &sent); err != nil {
					return nil, err
				}
			}
			return sent, nil
		}},
	}
}
