package alligator

import (
	"bytes"
	"encoding/hex"
	"fmt"
	"maps"
	"os"
	"path/filepath"
	"regexp"
	"slices"
	"sort"
	"strings"
	"sync"
	"time"
)

// NodeSetup is everything ServeListener needs for a node from node.json
// (PLANUNG 3b.0, SPEC 11.4; same as nodeFromConfig in js/src/node.ts).
type NodeSetup struct {
	Identity  Identity
	Handshake HandshakeConfig
	// Keys are the keys of the network and the clock they go by (2.6); the handshake uses the
	// same.
	Keys *NodeKeys
	// Limits are the limits for the listener (9.2).
	Limits Limits
	// RPC is the call layer: access, revocations, audit log and limits per connection.
	RPC RPCConfig
	// Listen are the TCP addresses from listen as host:port.
	Listen []string
	// WSListen are the WebSocket addresses from listen (SPEC 3.1).
	WSListen []WSTarget
	// QUICListen are the QUIC addresses from listen as host:port (SPEC 3.2).
	QUICListen []string
	// Proxy is `proxy` from node.json for the node's own dials (3.1): nil = from the
	// environment, false = none, a string = that URL.
	Proxy any
	// Roots are the root IDs from roots and the own root (8.1).
	Roots [][]byte
	// Lookup: own record and record store for $lookup (SPEC 2, 7.1); the same as
	// RPC.Lookup.
	Lookup *Lookup
	// For the admin API (11.1): path of node.json, authorizer, local group rights.
	Path       string
	Authorizer *Authorizer
	// Conns: open connections of a running node; a new own token is presented on them with
	// $present (PLANUNG 4e.6). nil = none.
	Conns func() []*RPCConn
	// Invite from node.json and the invitation root (EL2, EL4); both nil without invite.
	Invite     *InviteConfig
	InviteRoot *RootKey
	// KeyTodo is renewals.todo: is this node a guest in the network, and whom it excludes (2.6);
	// under mu once the node runs.
	KeyTodo KeyTodo
	// OnLost of a running node: an own device is lost, reported here or by another one; true if there
	// is a new network key now (2.6). Called without mu.
	OnLost func(peer PeerID, reported bool) (bool, error)
	// OnAccepted of a running node: it has accepted an invitation over this connection, and asks there
	// for the network key (2.6). Called without mu.
	OnAccepted func(conn *RPCConn)
	// waiting: redemptions waiting for confirmation (EL14); hook and admin API share them.
	waiting *inviteWaiting
	// renewing: one renewal of the own tokens at a time (renewHeld).
	renewing sync.Mutex
	// brake of $invite (EL11); a running node removes from it what is over (13.3)
	brake *inviteBrake

	mu     sync.Mutex
	access []AccessFact
	// held: own tokens as holder (held/), go into every new connection via NodeRPC; per
	// connection only those of HeldFor (PLANUNG EL26)
	held []TokenBundle
}

// NodeRPC returns the settings of a new connection with the current own
// tokens (for NodeConfig.RPCFunc).
func NodeRPC(n *NodeSetup) RPCConfig {
	n.mu.Lock()
	defer n.mu.Unlock()
	r := n.RPC
	r.Tokens = slices.Clone(n.held)
	return r
}

// HeldDir is the folder of the own tokens next to node.json.
func HeldDir(path string) string { return filepath.Join(filepath.Dir(path), "held") }

var heldName = regexp.MustCompile(`^[0-9a-f]{32}$`)

// LoadHeld reads held/: one file per token, name = token-ref (hex), content as in tokens/.
func LoadHeld(dir string) ([]TokenBundle, error) {
	if err := os.MkdirAll(dir, 0o700); err != nil {
		return nil, err
	}
	names, err := os.ReadDir(dir)
	if err != nil {
		return nil, err
	}
	var files []string
	for _, n := range names {
		if heldName.MatchString(n.Name()) {
			files = append(files, n.Name())
		}
	}
	sort.Strings(files)
	var out []TokenBundle
	for _, f := range files {
		if b, ok := readHeld(dir, f); ok {
			out = append(out, b)
		}
	}
	return out, nil
}

// readHeld reads one token of held/; false if the file is broken or not the token of its name.
func readHeld(dir, name string) (TokenBundle, bool) {
	raw, err := os.ReadFile(filepath.Join(dir, name))
	if err != nil {
		return TokenBundle{}, false
	}
	v, err := DecodeValue(raw)
	if err != nil {
		return TokenBundle{}, false
	}
	b, ok := BundleFromValue(v)
	return b, ok && hex.EncodeToString(TokenRef(b.Token)) == name
}

// IsHolder: is peer the holder of the token? The instances of a service get the same folder held/ with
// a token for each of them (PLANUNG SA5): a node takes only its own.
func IsHolder(b TokenBundle, peer PeerID) bool {
	holders, err := TokenHolders(b.Token)
	return err == nil && slices.ContainsFunc(holders, func(h []byte) bool { return string(h) == string(peer) })
}

func saveHeld(dir string, b TokenBundle) error {
	raw, err := EncodeValue(BundleValue(b))
	if err != nil {
		return err
	}
	return writeAtomic(filepath.Join(dir, hex.EncodeToString(TokenRef(b.Token))), raw)
}

// keepForeignToken keeps an own token of a foreign root in held/ with the companion file
// held/<token-ref>.root (root ID in text form, PLANUNG EL16), written first: a node that reads the
// folder meanwhile shows the token to nobody else (SA2); returns its ref. Under n.mu.
func keepForeignToken(n *NodeSetup, rootID []byte, b TokenBundle) ([]byte, error) {
	ref := TokenRef(b.Token)
	dir := HeldDir(n.Path)
	if err := writeAtomic(filepath.Join(dir, hex.EncodeToString(ref)+".root"), []byte(RootIDText(rootID)+"\n")); err != nil {
		return nil, err
	}
	if !slices.ContainsFunc(n.held, func(x TokenBundle) bool { return bytes.Equal(TokenRef(x.Token), ref) }) {
		if err := saveHeld(dir, b); err != nil {
			return nil, err
		}
		n.held = append(n.held, b)
	}
	return ref, nil
}

// heldFrom is held/<ref>.from (PLANUNG IR5, IG3): the node that issued the token through an
// invitation, when it came, its other own devices and those of them reported lost. Key: this node
// follows that one when the appKey is renewed; Guest: it came into the network as a guest through it;
// Settled: what this node is for the key is written down since this file was written (2.6), a file
// without it is from before 0.163. Inviter: who invited, if another of its devices has renewed the
// token since. Back: a counter-token, given by Peer for the own invitation with this ID (PLANUNG IW3);
// then Peer is no inviting node.
type heldFrom struct {
	Peer    PeerID
	At      uint64
	Devices []PeerID
	Lost    []PeerID
	Key     bool
	Guest   bool
	Settled bool
	Inviter PeerID // "" = Peer
	Back    string // "" = no counter-token
}

// keepInviteToken keeps a token of an invitation like keepForeignToken and writes
// held/<ref>.from. Under n.mu.
func keepInviteToken(n *NodeSetup, rootID []byte, b TokenBundle, from heldFrom) ([]byte, error) {
	if err := saveHeldFrom(HeldDir(n.Path), TokenRef(b.Token), from); err != nil {
		return nil, err
	}
	return keepForeignToken(n, rootID, b)
}

// saveHeldFrom writes held/<ref>.from: `<peer-id> <unix-s>`, then `devices …`, `lost …`, `key`,
// `guest`, `settled`, `inviter <peer-id>` and `back <id>`.
func saveHeldFrom(dir string, ref []byte, f heldFrom) error {
	text := fmt.Sprintf("%s %d\n", PeerIDText(f.Peer), f.At)
	line := func(k string, ps []PeerID) {
		if len(ps) == 0 {
			return
		}
		parts := make([]string, len(ps))
		for i, p := range ps {
			parts[i] = PeerIDText(p)
		}
		text += k + " " + strings.Join(parts, " ") + "\n"
	}
	line("devices", f.Devices)
	line("lost", f.Lost)
	if f.Key {
		text += "key\n"
	}
	if f.Guest {
		text += "guest\n"
	}
	if f.Settled {
		text += "settled\n"
	}
	if f.Inviter != "" {
		text += "inviter " + PeerIDText(f.Inviter) + "\n"
	}
	if f.Back != "" {
		text += "back " + f.Back + "\n"
	}
	return writeAtomic(filepath.Join(dir, hex.EncodeToString(ref)+".from"), []byte(text))
}

// loadHeldFrom reads held/<ref>.from (EL17, EL23).
func loadHeldFrom(dir string, ref []byte) (heldFrom, bool) {
	raw, err := os.ReadFile(filepath.Join(dir, hex.EncodeToString(ref)+".from"))
	if err != nil {
		return heldFrom{}, false
	}
	lines := strings.FieldsFunc(string(raw), func(r rune) bool { return r == '\n' })
	if len(lines) == 0 {
		return heldFrom{}, false
	}
	var text string
	var f heldFrom
	if _, err := fmt.Sscanf(lines[0], "%s %d", &text, &f.At); err != nil {
		return heldFrom{}, false
	}
	if f.Peer, err = ParsePeerIDText(text); err != nil {
		return heldFrom{}, false
	}
	for _, l := range lines[1:] {
		parts := strings.Split(l, " ")
		var err error
		switch parts[0] {
		case "devices":
			f.Devices, err = peersFromText(parts[1:])
		case "lost":
			f.Lost, err = peersFromText(parts[1:])
		case "key":
			f.Key = true
		case "guest":
			f.Guest = true
		case "settled":
			f.Settled = true
		case "inviter":
			f.Inviter, err = ParsePeerIDText(strings.Join(parts[1:min(2, len(parts))], ""))
		case "back":
			f.Back = strings.Join(parts[1:min(2, len(parts))], "")
		}
		if err != nil {
			return heldFrom{}, false
		}
	}
	return f, true
}

func peersFromText(texts []string) ([]PeerID, error) {
	var out []PeerID
	for _, t := range texts {
		p, err := ParsePeerIDText(t)
		if err != nil {
			return nil, err
		}
		out = append(out, p)
	}
	return out, nil
}

// loadHeldRoot reads the root ID from held/<ref>.root.
func loadHeldRoot(dir string, ref []byte) ([]byte, bool) {
	raw, err := os.ReadFile(filepath.Join(dir, hex.EncodeToString(ref)+".root"))
	if err != nil {
		return nil, false
	}
	id, err := ParseRootIDText(strings.TrimSpace(string(raw)))
	return id, err == nil
}

// removeHeld removes an own token with .root and .from. Under n.mu.
func removeHeld(n *NodeSetup, ref []byte) {
	n.held = slices.DeleteFunc(slices.Clone(n.held), func(x TokenBundle) bool { return bytes.Equal(TokenRef(x.Token), ref) })
	dir := HeldDir(n.Path)
	for _, ext := range []string{"", ".root", ".from"} {
		os.Remove(filepath.Join(dir, hex.EncodeToString(ref)+ext))
	}
}

// writeAtomic writes via a temporary file and rename.
func writeAtomic(file string, data []byte) error {
	if err := os.MkdirAll(filepath.Dir(file), 0o700); err != nil {
		return err
	}
	if err := os.WriteFile(file+".tmp", data, 0o600); err != nil {
		return err
	}
	return os.Rename(file+".tmp", file)
}

// NodeFromConfig builds a node from node.json. The stores are next to the file:
// tokens/, revocations/, audit/. The own key is always a root (8.1); known
// revocations from revocations/ go into the authorizer before the first call.
func NodeFromConfig(n *LoadedNode, now time.Time) (*NodeSetup, error) {
	c := n.Config
	l := c.Limits
	dir := filepath.Dir(n.Path)
	profile := ProfilePQ
	if c.Profile == "classic" {
		profile = ProfileClassic
	}
	id, err := NewIdentity(n.Seed, profile)
	if err != nil {
		return nil, err
	}
	// not the own peer ID in connect.keep (PLANUNG VM9) or peers; the checker alone does not
	// know it
	for i, k := range c.Connect.Keep {
		if p, err := KeepPeer(k); err == nil && p == id.PeerID {
			return nil, fmt.Errorf("connect.keep[%d]: the own peer ID (format)", i)
		}
	}
	for _, name := range slices.Sorted(maps.Keys(c.Peers)) {
		for _, k := range c.Peers[name] {
			if p, err := KeepPeer(k); err == nil && p == id.PeerID {
				return nil, fmt.Errorf("peers.%s: the own peer ID (format)", name)
			}
		}
	}
	az, err := NewAuthorizer(AuthorizerOptions{Profile: profile, Node: []byte(id.PeerID), Roots: n.Roots, Access: n.Access,
		Limits: &AuthorizerLimits{Facts: int(l.DatalogFacts), Iterations: int(l.DatalogIterations), TimeMs: int(l.DatalogTimeMs),
			TokenSize: int(l.TokenSize), TokenBlocks: int(l.TokenBlocks), TokensPerPeer: int(l.TokensPerPeer)},
		AdminRemote: c.AdminRemote})
	if err != nil {
		return nil, err
	}
	own, err := AddOwnRoot(az, n.Seed)
	if err != nil {
		return nil, err
	}
	roots := append(append([][]byte{}, n.Roots...), own)
	// Scopes of restricted roots (PLANUNG BR1); the own key stays unrestricted (BR7).
	for id, s := range n.Scopes {
		if id != string(own) {
			SetRootScope(az, []byte(id), &s)
		}
	}
	// Invitation root (EL2): implicitly trusted, but only with rights over the groups of
	// invite.groups, no direct rights (PLANUNG ZB1, SPEC 8.12).
	var inviteRoot *RootKey
	if c.Invite != nil {
		if inviteRoot, err = LoadInviteRoot(dir, profile); err != nil {
			return nil, &ConfigError{Path: n.Path, Issues: []ConfigIssue{{Path: "invite", Code: "format", Message: err.Error()}}}
		}
		if !AddRoot(az, inviteRoot.ID, inviteRoot.PQKey) {
			return nil, fmt.Errorf("invitation root does not match the profile")
		}
		SetRootScope(az, inviteRoot.ID, &RootScope{Prefixes: []string{}, Groups: append([]string(nil), c.Invite.Groups...)})
		roots = append(roots, inviteRoot.ID)
	}
	// ML-DSA keys from roots/<root-id>.pq (11.4), before the store checks the
	// revocations: otherwise stored pq revocations would be dropped at startup.
	keysDir := filepath.Join(dir, "roots")
	for id, k := range LoadRootPQKeys(keysDir, n.Roots) {
		SetRootPQKey(az, []byte(id), k)
	}
	// The store only loads files of known roots, therefore only after the own root.
	cfgs := make([]RevocationRootConfig, len(roots))
	for i, r := range roots {
		cfgs[i] = RevocationRootConfig{RootID: r, RootPQKey: RootPQKeyOf(az, r)}
	}
	revs, err := NewRevocationStore(cfgs, filepath.Join(dir, "revocations"), 0, now)
	if err != nil {
		return nil, err
	}
	revs.KeysDir = keysDir
	RevokeBy(az, revokedBy(StoredRevocations(revs)))
	store, err := NewTokenStore(filepath.Join(dir, "tokens"), 0)
	if err != nil {
		return nil, err
	}
	log, err := NewAuditLog(AuditOptions{Dir: filepath.Join(dir, "audit"), Log: &c.Log}, now)
	if err == nil {
		StartAuditTimer(log) // deadlines daily even without new entries (13.3)
	}
	if err != nil {
		return nil, err
	}
	held, err := LoadHeld(HeldDir(n.Path))
	if err != nil {
		return nil, err
	}
	held = slices.DeleteFunc(held, func(b TokenBundle) bool { return !IsHolder(b, id.PeerID) })
	todo, err := LoadKeyTodo(dir)
	if err != nil {
		return nil, err
	}
	idle := time.Duration(l.IdleTimeoutS) * time.Second
	if idle == 0 {
		idle = -1 // 0 in node.json means: never
	}
	handler := time.Duration(l.HandlerTimeoutS) * time.Second
	if handler == 0 {
		handler = -1
	}
	listen := []string{}
	var quicListen []string
	var wsListen []WSTarget
	var listenMa [][]byte
	for _, m := range c.Listen {
		b, err := ParseMultiaddr(m)
		if err != nil {
			continue
		}
		listenMa = append(listenMa, b)
		if _, address, err := QUICTarget(b); err == nil {
			quicListen = append(quicListen, address)
			continue
		}
		if IsWSListen(m) {
			if t, err := WebSocketTarget(b); err == nil {
				wsListen = append(wsListen, t)
			}
			continue
		}
		listen = append(listen, ListenHostPort(m))
	}
	// Own record: addresses from announce, otherwise the public ones from listen (SPEC 2, 11.4)
	announce := PublishableAddrs(listenMa)
	if c.Announce != nil {
		announce = [][]byte{}
		for _, m := range c.Announce {
			if b, err := ParseMultiaddr(m); err == nil {
				announce = append(announce, b)
			}
		}
	}
	lookup := NewLookup(id, NewAddressBook(0), announce, 0)
	keys := NewNodeKeys(n.Ring, nil)
	setup := &NodeSetup{
		waiting:    newInviteWaiting(),
		brake:      newInviteBrake(),
		Invite:     c.Invite,
		InviteRoot: inviteRoot,
		KeyTodo:    todo,
		Identity:   id,
		Handshake:  HandshakeConfig{Profile: profile, AppKey: c.AppKey, Net: NetworkKeysOf(keys), Seed: n.Seed},
		Keys:       keys,
		Limits: Limits{Total: int(l.Connections), PerPeer: int(l.ConnectionsPerPeer), PerIP: int(l.ConnectionsPerIP),
			Handshakes: int(l.Handshakes), HandshakeRate: int(l.HandshakeRate), KeyFetchesPerIP: int(l.KeyFetchesPerIP)},
		RPC: RPCConfig{
			Access:           &Access{Authorizer: az, Open: c.Mode == "open", Store: store, Admission: time.Duration(l.AdmissionS) * time.Second, TrustGroupsFrom: rootIDsOf(c.TrustGroupsFrom)},
			Revocations:      revs,
			Audit:            log,
			MaxInbound:       int(l.InboundCalls),
			MaxBufferedBytes: int(l.BufferedBytes),
			IdleTimeout:      idle,
			HandlerTimeout:   handler,
			Tokens:           held,
			Lookup:           lookup,
			Cache:            NewManifestCache(0), // one for all connections (7)
		},
		Lookup:     lookup,
		Listen:     listen,
		WSListen:   wsListen,
		QUICListen: quicListen,
		Proxy:      c.Proxy,
		Roots:      roots,
		Path:       n.Path,
		Authorizer: az,
		access:     slices.Clone(n.Access),
		held:       held,
	}
	// own tokens per connection: those for the peer, at most 8 (SPEC 8.7, PLANUNG EL26)
	setup.RPC.TokensFor = func(p PeerID) []TokenBundle { return HeldFor(setup, p) }
	// $invite only on nodes with invite (PLANUNG EL9)
	if c.Invite != nil && inviteRoot != nil {
		setup.RPC.Invite = NewInviteHook(setup, time.Now)
	}
	refreshKnownPeers(setup)
	refreshChanged(setup)
	return setup, nil
}

// rootIDsOf turns checked root IDs in text form into bytes; nil stays nil (trustGroupsFrom: all roots).
func rootIDsOf(texts []string) [][]byte {
	if texts == nil {
		return nil
	}
	out := [][]byte{}
	for _, t := range texts {
		if id, err := ParseRootIDText(t); err == nil {
			out = append(out, id)
		}
	}
	return out
}
