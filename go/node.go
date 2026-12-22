package alligator

import (
	"bytes"
	"encoding/hex"
	"fmt"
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
	// Limits are the limits for the listener (9.2).
	Limits Limits
	// RPC is the call layer: access, revocations, audit log and limits per connection.
	RPC RPCConfig
	// Listen are the TCP addresses from listen as host:port.
	Listen []string
	// WSListen are the WebSocket addresses from listen (SPEC 3.1).
	WSListen []WSTarget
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
	// Invite from node.json and the invitation root (EL2, EL4); both nil without invite.
	Invite     *InviteConfig
	InviteRoot *RootKey
	// waiting: redemptions waiting for confirmation (EL14); hook and admin API share them.
	waiting *inviteWaiting

	mu     sync.Mutex
	access []AccessFact
	// held: own tokens as holder (held/), go into every new connection via NodeRPC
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
		raw, err := os.ReadFile(filepath.Join(dir, f))
		if err != nil {
			continue
		}
		v, err := DecodeValue(raw)
		if err != nil {
			continue
		}
		if b, ok := BundleFromValue(v); ok && hex.EncodeToString(TokenRef(b.Token)) == f {
			out = append(out, b)
		}
	}
	return out, nil
}

func saveHeld(dir string, b TokenBundle) error {
	raw, err := EncodeValue(BundleValue(b))
	if err != nil {
		return err
	}
	return writeAtomic(filepath.Join(dir, hex.EncodeToString(TokenRef(b.Token))), raw)
}

// keepForeignToken keeps an own token of a foreign root in held/ with the companion file
// held/<token-ref>.root (root ID in text form, PLANUNG EL16); returns its ref. Under n.mu.
func keepForeignToken(n *NodeSetup, rootID []byte, b TokenBundle) ([]byte, error) {
	ref := TokenRef(b.Token)
	dir := HeldDir(n.Path)
	if !slices.ContainsFunc(n.held, func(x TokenBundle) bool { return bytes.Equal(TokenRef(x.Token), ref) }) {
		if err := saveHeld(dir, b); err != nil {
			return nil, err
		}
		n.held = append(n.held, b)
	}
	if err := writeAtomic(filepath.Join(dir, hex.EncodeToString(ref)+".root"), []byte(RootIDText(rootID)+"\n")); err != nil {
		return nil, err
	}
	return ref, nil
}

// keepInviteToken keeps a token of an invitation like keepForeignToken and writes
// held/<ref>.from with the inviting node and the time (PLANUNG IR5). Under n.mu.
func keepInviteToken(n *NodeSetup, rootID []byte, b TokenBundle, from PeerID, at uint64) ([]byte, error) {
	ref, err := keepForeignToken(n, rootID, b)
	if err != nil {
		return nil, err
	}
	file := filepath.Join(HeldDir(n.Path), hex.EncodeToString(ref)+".from")
	return ref, writeAtomic(file, []byte(fmt.Sprintf("%s %d\n", PeerIDText(from), at)))
}

// loadHeldFrom reads held/<ref>.from: the node that issued the token through an invitation
// and when it came (EL17).
func loadHeldFrom(dir string, ref []byte) (PeerID, uint64, bool) {
	raw, err := os.ReadFile(filepath.Join(dir, hex.EncodeToString(ref)+".from"))
	if err != nil {
		return "", 0, false
	}
	var text string
	var at uint64
	if _, err := fmt.Sscanf(strings.TrimSuffix(string(raw), "\n"), "%s %d", &text, &at); err != nil {
		return "", 0, false
	}
	p, err := ParsePeerIDText(text)
	return p, at, err == nil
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
	if c.Metadata > SupportedMetadataLevel {
		return nil, fmt.Errorf("metadata %d: this level is not implemented yet (SPEC 5.3)", c.Metadata)
	}
	profile := ProfilePQ
	if c.Profile == "classic" {
		profile = ProfileClassic
	}
	id, err := NewIdentity(n.Seed, profile)
	if err != nil {
		return nil, err
	}
	az, err := NewAuthorizer(AuthorizerOptions{Profile: profile, Node: []byte(id.PeerID), Roots: n.Roots, RootGroups: n.RootGroups, Access: n.Access,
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
	// Invitation root (EL2): implicitly trusted, but only in the scope of invite.groups (EL3).
	var inviteRoot *RootKey
	if c.Invite != nil {
		if inviteRoot, err = LoadInviteRoot(dir, profile); err != nil {
			return nil, &ConfigError{Path: n.Path, Issues: []ConfigIssue{{Path: "invite", Code: "format", Message: err.Error()}}}
		}
		if !AddRoot(az, inviteRoot.ID, inviteRoot.PQKey, c.Invite.Groups) {
			return nil, fmt.Errorf("invitation root does not match the profile")
		}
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
	Revoke(az, RevokedIDs(revs))
	store, err := NewTokenStore(filepath.Join(dir, "tokens"), 0)
	if err != nil {
		return nil, err
	}
	log, err := NewAuditLog(AuditOptions{Dir: filepath.Join(dir, "audit")}, now)
	if err == nil {
		StartAuditTimer(log) // deadlines daily even without new entries (14.3)
	}
	if err != nil {
		return nil, err
	}
	held, err := LoadHeld(HeldDir(n.Path))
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
	var wsListen []WSTarget
	var listenMa [][]byte
	for _, m := range c.Listen {
		b, err := ParseMultiaddr(m)
		if err != nil {
			continue
		}
		listenMa = append(listenMa, b)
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
	setup := &NodeSetup{
		waiting:    newInviteWaiting(),
		Invite:     c.Invite,
		InviteRoot: inviteRoot,
		Identity:   id,
		Handshake:  HandshakeConfig{Profile: profile, AppKey: c.AppKey, Seed: n.Seed},
		Limits: Limits{Total: int(l.Connections), PerPeer: int(l.ConnectionsPerPeer), PerIP: int(l.ConnectionsPerIP),
			Handshakes: int(l.Handshakes), HandshakeRate: int(l.HandshakeRate)},
		RPC: RPCConfig{
			Access:           &Access{Authorizer: az, Open: c.Mode == "open", Store: store, Admission: time.Duration(l.AdmissionS) * time.Second},
			Revocations:      revs,
			Audit:            log,
			MaxInbound:       int(l.InboundCalls),
			MaxBufferedBytes: int(l.BufferedBytes),
			IdleTimeout:      idle,
			HandlerTimeout:   handler,
			Tokens:           held,
			Lookup:           lookup,
		},
		Lookup:     lookup,
		Listen:     listen,
		WSListen:   wsListen,
		Proxy:      c.Proxy,
		Roots:      roots,
		Path:       n.Path,
		Authorizer: az,
		access:     slices.Clone(n.Access),
		held:       held,
	}
	// $invite only on nodes with invite (PLANUNG EL9)
	if c.Invite != nil && inviteRoot != nil {
		setup.RPC.Invite = NewInviteHook(setup, time.Now)
	}
	return setup, nil
}
