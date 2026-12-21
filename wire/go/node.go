package wire

import (
	"encoding/hex"
	"fmt"
	"os"
	"path/filepath"
	"regexp"
	"slices"
	"sort"
	"sync"
	"time"
)

// NodeSetup ist alles, was ServeListener für einen Knoten aus node.json braucht
// (PLANUNG 3b.0, SPEC 11.4; gleich wie nodeFromConfig in js/src/node.ts).
type NodeSetup struct {
	Identity  Identity
	Handshake HandshakeConfig
	// Limits sind die Grenzen für den Listener (9.2).
	Limits Limits
	// RPC ist die Aufrufschicht: Zugang, Widerrufe, Audit-Log und Grenzen pro Verbindung.
	RPC RPCConfig
	// Listen sind die Adressen aus listen als host:port.
	Listen []string
	// Roots sind die Root-IDs aus roots und der eigene Root (8.1).
	Roots [][]byte
	// Lookup: eigener Record und Record-Speicher für $lookup (SPEC 2, 7.1); derselbe wie
	// RPC.Lookup.
	Lookup *Lookup
	// Für die Admin-API (11.1): Pfad von node.json, Authorizer, lokale Gruppenrechte.
	Path       string
	Authorizer *Authorizer

	mu     sync.Mutex
	access []AccessFact
	// held: eigene Tokens als Holder (held/), gehen über NodeRPC in jede neue Verbindung
	held []TokenBundle
}

// NodeRPC liefert die Einstellungen einer neuen Verbindung mit den aktuellen eigenen
// Tokens (für NodeConfig.RPCFunc).
func NodeRPC(n *NodeSetup) RPCConfig {
	n.mu.Lock()
	defer n.mu.Unlock()
	r := n.RPC
	r.Tokens = slices.Clone(n.held)
	return r
}

// HeldDir ist der Ordner der eigenen Tokens neben node.json.
func HeldDir(path string) string { return filepath.Join(filepath.Dir(path), "held") }

var heldName = regexp.MustCompile(`^[0-9a-f]{32}$`)

// LoadHeld liest held/: eine Datei pro Token, Name = token-ref (hex), Inhalt wie in tokens/.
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

// writeAtomic schreibt über eine temporäre Datei und Umbenennen.
func writeAtomic(file string, data []byte) error {
	if err := os.MkdirAll(filepath.Dir(file), 0o700); err != nil {
		return err
	}
	if err := os.WriteFile(file+".tmp", data, 0o600); err != nil {
		return err
	}
	return os.Rename(file+".tmp", file)
}

// NodeFromConfig baut einen Knoten aus node.json. Die Speicher liegen neben der Datei:
// tokens/, revocations/, audit/. Der eigene Schlüssel ist immer Root (8.1); bekannte
// Widerrufe aus revocations/ gehen vor dem ersten Aufruf in den Authorizer.
func NodeFromConfig(n *LoadedNode, now time.Time) (*NodeSetup, error) {
	c := n.Config
	l := c.Limits
	dir := filepath.Dir(n.Path)
	if c.Metadata > SupportedMetadataLevel {
		return nil, fmt.Errorf("metadata %d: diese Stufe ist noch nicht umgesetzt (SPEC 5.3)", c.Metadata)
	}
	profile := ProfilePQ
	if c.Profile == "classic" {
		profile = ProfileClassic
	}
	id, err := NewIdentity(n.Seed, profile)
	if err != nil {
		return nil, err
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
	// ML-DSA-Schlüssel aus roots/<root-id>.pq (11.4), bevor der Speicher die Widerrufe
	// prüft: sonst fielen gespeicherte pq-Widerrufe beim Start weg.
	keysDir := filepath.Join(dir, "roots")
	for id, k := range LoadRootPQKeys(keysDir, n.Roots) {
		SetRootPQKey(az, []byte(id), k)
	}
	// Der Speicher lädt nur Dateien bekannter Roots, darum erst nach dem eigenen Root.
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
		StartAuditTimer(log) // Fristen auch ohne neue Einträge täglich (14.3)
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
		idle = -1 // 0 in node.json heißt: nie
	}
	listen := make([]string, len(c.Listen))
	var listenMa [][]byte
	for i, m := range c.Listen {
		listen[i] = ListenHostPort(m)
		if b, err := ParseMultiaddr(m); err == nil {
			listenMa = append(listenMa, b)
		}
	}
	// Eigener Record: Adressen aus announce, sonst die öffentlichen aus listen (SPEC 2, 11.4)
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
	return &NodeSetup{
		Identity:  id,
		Handshake: HandshakeConfig{Profile: profile, AppKey: c.AppKey, Seed: n.Seed},
		Limits: Limits{Total: int(l.Connections), PerPeer: int(l.ConnectionsPerPeer), PerIP: int(l.ConnectionsPerIP),
			Handshakes: int(l.Handshakes), HandshakeRate: int(l.HandshakeRate)},
		RPC: RPCConfig{
			Access:           &Access{Authorizer: az, Open: c.Mode == "open", Store: store, Admission: time.Duration(l.AdmissionS) * time.Second},
			Revocations:      revs,
			Audit:            log,
			MaxInbound:       int(l.InboundCalls),
			MaxBufferedBytes: int(l.BufferedBytes),
			IdleTimeout:      idle,
			Tokens:           held,
			Lookup:           lookup,
		},
		Lookup:     lookup,
		Listen:     listen,
		Roots:      roots,
		Path:       n.Path,
		Authorizer: az,
		access:     slices.Clone(n.Access),
		held:       held,
	}, nil
}
