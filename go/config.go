package alligator

// Configuration of a node (PLANUNG 3.2): node.json and access.datalog. The checks are
// the same in TS, Go and Rust (vectors/config.json): unknown keys are errors,
// missing values get the recommendations from SPEC 9.2, all errors come at once.

import (
	"encoding/json"
	"fmt"
)

// NodeLimits are the configurable limits (SPEC 9.2).
type NodeLimits struct {
	Connections        int64 `json:"connections"`
	ConnectionsPerPeer int64 `json:"connectionsPerPeer"`
	ConnectionsPerIP   int64 `json:"connectionsPerIp"`
	Handshakes         int64 `json:"handshakes"`
	HandshakeRate      int64 `json:"handshakeRate"`
	IdleTimeoutS       int64 `json:"idleTimeoutS"`
	// HandlerTimeoutS is the maximum duration of handlers and blocked sends (SPEC 4); 0 = never.
	HandlerTimeoutS   int64 `json:"handlerTimeoutS"`
	InboundCalls      int64 `json:"inboundCalls"`
	BufferedBytes     int64 `json:"bufferedBytes"`
	TokensPerPeer     int64 `json:"tokensPerPeer"`
	TokenSize         int64 `json:"tokenSize"`
	TokenBlocks       int64 `json:"tokenBlocks"`
	DatalogFacts      int64 `json:"datalogFacts"`
	DatalogIterations int64 `json:"datalogIterations"`
	DatalogTimeMs     int64 `json:"datalogTimeMs"`
	// AdmissionS is the deadline until admission in closed mode (8.10).
	AdmissionS int64 `json:"admissionS"`
	// Dials: concurrent own connection attempts (12.1, PLANUNG VM17).
	Dials int64 `json:"dials"`
	// DialsPerIP: own connection attempts per target IP (IPv6 /64) and minute (VM17).
	DialsPerIP int64 `json:"dialsPerIp"`
	// KeyFetchesPerIP: fetches of the static key (4.1) per IP (IPv6 /64) and minute when
	// accepting (9.2, PLANUNG Q9).
	KeyFetchesPerIP int64 `json:"keyFetchesPerIp"`
	// Holds: open node.conn.hold in the node (PLANUNG VM10); 0 = none.
	Holds int64 `json:"holds"`
	// DHTRequestsPerIP: requests to the own DHT per IP (IPv6 /64) and second (2.3, PLANUNG DH16).
	DHTRequestsPerIP int64 `json:"dhtRequestsPerIp"`
	// DHTStoresPerIP: entries that one IP may bring to the own DHT per minute (DH16).
	DHTStoresPerIP int64 `json:"dhtStoresPerIp"`
	// DHTEntries: entries the node keeps for others in the own DHT (2.2, DH16); 0 = none.
	DHTEntries int64 `json:"dhtEntries"`
	// CloseWaitS: how long the ending node waits for running calls (6.6, PLANUNG KP3).
	CloseWaitS int64 `json:"closeWaitS"`
}

// RootScope is what tokens of a root may do on this node (PLANUNG BR2): method prefixes and
// groups.
type RootScope struct {
	Prefixes []string `json:"prefixes"`
	Groups   []string `json:"groups"`
	// MaxDays: a token counts only if it ends within so many days (8.12, PLANUNG MD1); 0 = no such limit.
	MaxDays int `json:"maxDays,omitempty"`
}

// RootEntry is a root in "roots": its ID in text form, with a scope only if restricted
// (PLANUNG BR1). In JSON an unrestricted root is text, a restricted one an object.
type RootEntry struct {
	ID    string
	Scope *RootScope
}

// MarshalJSON writes the checked form of BR1.
func (e RootEntry) MarshalJSON() ([]byte, error) {
	if e.Scope == nil {
		return json.Marshal(e.ID)
	}
	return json.Marshal(map[string]any{"id": e.ID, "scope": e.Scope})
}

// MaxScopeEntries: at most this many prefixes and groups in a scope (PLANUNG BR3).
const MaxScopeEntries = 32

// RootIDs returns the IDs of the root entries in text form.
func RootIDs(roots []RootEntry) []string {
	out := make([]string, len(roots))
	for i, r := range roots {
		out[i] = r.ID
	}
	return out
}

// CheckRootScope checks a scope (PLANUNG BR3); nil = unrestricted. Findings go to add with
// paths below path; ok is false on an error.
func CheckRootScope(v any, path string, add func(path, code, msg string)) (scope *RootScope, ok bool) {
	if v == nil {
		return nil, true
	}
	m, isMap := v.(map[string]any)
	if !isMap {
		add(path, "type", "scope must be an object")
		return nil, false
	}
	ok = true
	for k := range m {
		if k != "prefixes" && k != "groups" && k != "maxDays" {
			add(path+"."+k, "unknown", fmt.Sprintf("unknown key \"%s\"", k))
			ok = false
		}
	}
	names := func(key string, valid func(string) bool) []string {
		out := []string{}
		l, present := m[key]
		p := path + "." + key
		if !present {
			return out
		}
		arr, isArr := l.([]any)
		if !isArr {
			add(p, "type", fmt.Sprintf("\"%s\" must be a list", key))
			ok = false
			return out
		}
		if len(arr) > MaxScopeEntries {
			add(p, "range", fmt.Sprintf("at most %d entries", MaxScopeEntries))
			ok = false
		}
		seen := map[string]bool{}
		for j, x := range arr {
			s, isStr := x.(string)
			jp := fmt.Sprintf("%s[%d]", p, j)
			switch {
			case !isStr || !valid(s):
				if key == "prefixes" {
					add(jp, "format", "not a method prefix (SPEC 8.3)")
				} else {
					add(jp, "format", "not a group name (SPEC 8.3, not empty)")
				}
				ok = false
			case seen[s]:
				add(jp, "duplicate", "appears twice in the list")
				ok = false
			default:
				seen[s] = true
				out = append(out, s)
			}
		}
		return out
	}
	prefixes := names("prefixes", namePattern.MatchString)
	groups := names("groups", GroupName.MatchString)
	maxDays := int64(0)
	if d, present := m["maxDays"]; present {
		var code string
		if maxDays, code = checkInt(d, 1, MaxScopeDays); code != "" {
			add(path+".maxDays", code, fmt.Sprintf("must be a whole number of days, 1 to %d", MaxScopeDays))
			ok = false
		}
	}
	if !ok {
		return nil, false
	}
	return &RootScope{Prefixes: prefixes, Groups: groups, MaxDays: int(maxDays)}, true
}

// UnmarshalJSON reads both forms (without checks; those are in CheckNodeConfig).
func (e *RootEntry) UnmarshalJSON(b []byte) error {
	var id string
	if err := json.Unmarshal(b, &id); err == nil {
		*e = RootEntry{ID: id}
		return nil
	}
	var o struct {
		ID    string     `json:"id"`
		Scope *RootScope `json:"scope"`
	}
	if err := json.Unmarshal(b, &o); err != nil {
		return err
	}
	*e = RootEntry{ID: o.ID, Scope: o.Scope}
	return nil
}

// MaxRootGroups: most groups in invite.groups (PLANUNG 68, EL3).
const MaxRootGroups = 16

// checkRootGroups checks the groups of invite.groups: 1 to 16 distinct names (8.3).
func checkRootGroups(v any, present bool, path string, add func(path, code, msg string)) ([]string, bool) {
	if !present {
		add(path, "missing", "groups of the scope missing")
		return nil, false
	}
	arr, ok := v.([]any)
	if !ok {
		add(path, "type", "groups must be a list")
		return nil, false
	}
	ok = true
	if len(arr) == 0 || len(arr) > MaxRootGroups {
		add(path, "range", fmt.Sprintf("1 to %d groups", MaxRootGroups))
		ok = false
	}
	seen := map[string]bool{}
	out := make([]string, 0, len(arr))
	for j, g := range arr {
		p := fmt.Sprintf("%s[%d]", path, j)
		switch s, isStr := g.(string); {
		case !isStr:
			add(p, "type", "group must be a string")
			ok = false
		case s == "" || !namePattern.MatchString(s):
			add(p, "format", "not a valid group name (SPEC 8.3)")
			ok = false
		case seen[s]:
			add(p, "duplicate", "group appears twice in the list")
			ok = false
		default:
			seen[s] = true
			out = append(out, s)
		}
	}
	return out, ok
}

// NodeConfigFile is a checked node.json with all default values.
type NodeConfigFile struct {
	V    int    `json:"v"`
	Seed string `json:"seed"`
	// AppKey is the key of the network (4). With AppKeyFile it is empty after CheckNodeConfig, which
	// reads no file; LoadNodeConfig puts it in.
	AppKey string `json:"appKey"`
	// AppKeyFile is the path of a file with the appKey; nil = it is in AppKey.
	AppKeyFile *string  `json:"appKeyFile"`
	Profile    string   `json:"profile"`
	Listen     []string `json:"listen"`
	// Announce: addresses of the own record (SPEC 2, 11.4), at most 16; nil = the
	// public addresses from listen.
	Announce []string `json:"announce"`
	// Roots: trusted roots (11.4), unrestricted as text, with a scope as object (PLANUNG BR1).
	Roots  []RootEntry `json:"roots"`
	Mode   string      `json:"mode"`
	Access *string     `json:"access"`
	Limits NodeLimits  `json:"limits"`
	// Metadata: metadata level 0 or 1 (5.3), bits 0–1 of the features in the HELLO; default 1.
	Metadata int `json:"metadata"`
	// Local: local transport (11.4); nil = default address, false = disabled, otherwise
	// the path as string (relative to node.json; on Windows a named pipe).
	Local any `json:"local"`
	// AdminRemote: admin.roots.* and admin.config.set also over the network (11.1).
	AdminRemote bool `json:"adminRemote"`
	// TrustGroupsFrom: roots whose tokens may confirm groups of peers (PLANUNG GZ6), in text
	// form; nil = all trusted roots (default), empty = none. Entries that are not among the
	// roots count nothing.
	TrustGroupsFrom []string `json:"trustGroupsFrom"`
	// MDNS: mDNS in the LAN (SPEC 2, PLANUNG VM22): Answer answers questions for the own
	// blinded ID, Ask searches peers with it. In node.json true (both), false or an object;
	// missing entries are false, the default is off.
	MDNS MDNSConfig `json:"mdns"`
	// Connect: the connection manager (PLANUNG VM4, VM7, VM9, VM19): Pkarr looks at the relays
	// in pkarr, Lookup asks connected peers with $lookup, Punch starts hole punching by itself
	// over a relay (only with "nat": {"punch": true}), Keep lists the peers held all the time.
	// In node.json true, false or an object; missing entries have their default. false (Off,
	// kept as false): the manager searches nothing and dials only the application's hints.
	Connect ConnectConfig `json:"connect"`
	// Peers: other nodes by name (11.4), each a peer ID in text form (11.2) or a ticket alg1…
	// (2) whose addresses are hints of every connection to it; NamedPeer returns the peer ID. Several
	// for a service with several instances (PLANUNG SA5), see NamedCall.
	Peers map[string]PeerList `json:"peers"`
	// Pkarr: pkarr relays (SPEC 2); empty = off (default, 13.2).
	Pkarr []string `json:"pkarr"`
	// DHT: the own DHT (SPEC 2.1–2.4, PLANUNG DH1), off by default: finds peers only by their
	// peer ID and publishes the own addresses, encrypted.
	DHT DHTConfig `json:"dht"`
	// Mainline: the public Mainline DHT (SPEC 2.5, PLANUNG DH21), off by default: publishes the own
	// addresses there, encrypted, and looks for peers there.
	Mainline MainlineConfig `json:"mainline"`
	// Log: how long the audit log keeps its entries and the whole IP addresses in them (13.3).
	Log LogConfig `json:"log"`
	// Load: offer node.load.get and node.load.watch (12.5, 13.2); default false.
	Load bool `json:"load"`
	// Nat: reachability help and hole punching, each on its own (12.2, 12.4, PLANUNG Y1–Y5).
	Nat NatConfig `json:"nat"`
	// PortMapping: ask the router per UPnP-IGD for a forwarding (12.2, D7); default false.
	PortMapping bool `json:"portMapping"`
	// Relay (12.3): Serve offers node.relay.* to peers with the right, Guests also lets others
	// connect for a short time (RF1); default off.
	Relay RelayConfig `json:"relay"`
	// Forward: port forwarding (12.6), default none: names of TCP targets "host:port" that peers
	// with the right to node.forward.open reach through this node.
	Forward map[string]string `json:"forward"`
	// Hw: equipment for node.load.* (12.5); nil = none given.
	Hw *Hw `json:"hw"`
	// WS: allowed browser origins, trusted proxies and TLS when listening (3.1).
	WS WSConfig `json:"ws"`
	// Proxy: HTTP proxy for outgoing connections (3.1): nil = from the environment,
	// false = none, otherwise "http://host:port".
	Proxy any `json:"proxy"`
	// Invite: invitations (PLANUNG 68, EL4); nil = off (default, 13.2).
	Invite *InviteConfig `json:"invite"`
}

// InviteConfig is "invite" in node.json (PLANUNG 68, EL4): the groups invitations may
// grant (scope of the own invitation root, EL3) and whether every redemption needs a
// confirmation (EL14).
type InviteConfig struct {
	Groups  []string `json:"groups"`
	Confirm bool     `json:"confirm"`
}

// WSConfig is "ws" in node.json (SPEC 3.1, 11.4).
type WSConfig struct {
	// Origins allowed for browsers; ["*"] = all; empty = no browser.
	Origins []string `json:"origins"`
	// TrustedProxies: IP addresses or prefixes whose Forwarded/X-Forwarded-For is believed.
	TrustedProxies []string `json:"trustedProxies"`
	// TLS: certificate and key (PEM, paths relative to node.json) for /tls/ws when listening.
	TLS *WSTLS `json:"tls"`
}

// WSTLS are the files for TLS when listening (3.1).
type WSTLS struct {
	Cert string `json:"cert"`
	Key  string `json:"key"`
}

// MaxWSOrigins is the largest number of entries in ws.origins.
const MaxWSOrigins = 64

// MaxTrustedProxies is the largest number of entries in ws.trustedProxies.
const MaxTrustedProxies = 16

// hwKeys are the known keys of hw (12.5); others are "unknown" in node.json.
var hwKeys = map[string][]string{"": {"cpu", "ram", "gpu", "net"}, "cpu": {"cores", "score"}, "gpu": {"vram", "score", "api"}, "net": {"up", "down"}}

// ConfigIssue is a finding of the check. Code: missing, type, range, format, unknown,
// duplicate, profile, conflict.
type ConfigIssue struct {
	Path    string
	Code    string
	Message string
}

type limitRange struct {
	name          string
	def, min, max int64
	field         func(*NodeLimits) *int64
}

var limitRanges = []limitRange{
	{"connections", 1024, 1, 1_000_000, func(l *NodeLimits) *int64 { return &l.Connections }},
	{"connectionsPerPeer", 4, 1, 1024, func(l *NodeLimits) *int64 { return &l.ConnectionsPerPeer }},
	{"connectionsPerIp", 16, 1, 65_536, func(l *NodeLimits) *int64 { return &l.ConnectionsPerIP }},
	{"handshakes", 64, 1, 65_536, func(l *NodeLimits) *int64 { return &l.Handshakes }},
	{"handshakeRate", 10, 1, 10_000, func(l *NodeLimits) *int64 { return &l.HandshakeRate }},
	{"idleTimeoutS", 300, 0, 86_400, func(l *NodeLimits) *int64 { return &l.IdleTimeoutS }},
	{"handlerTimeoutS", 300, 0, 86_400, func(l *NodeLimits) *int64 { return &l.HandlerTimeoutS }},
	{"inboundCalls", 64, 1, 4096, func(l *NodeLimits) *int64 { return &l.InboundCalls }},
	{"bufferedBytes", 8 << 20, 65_536, 1 << 30, func(l *NodeLimits) *int64 { return &l.BufferedBytes }},
	{"tokensPerPeer", 8, 1, 64, func(l *NodeLimits) *int64 { return &l.TokensPerPeer }},
	{"tokenSize", 4096, 256, 65_536, func(l *NodeLimits) *int64 { return &l.TokenSize }},
	{"tokenBlocks", 8, 1, 64, func(l *NodeLimits) *int64 { return &l.TokenBlocks }},
	{"datalogFacts", 1000, 1, 100_000, func(l *NodeLimits) *int64 { return &l.DatalogFacts }},
	{"datalogIterations", 100, 1, 10_000, func(l *NodeLimits) *int64 { return &l.DatalogIterations }},
	{"datalogTimeMs", 5, 1, 1000, func(l *NodeLimits) *int64 { return &l.DatalogTimeMs }},
	{"admissionS", 10, 1, 60, func(l *NodeLimits) *int64 { return &l.AdmissionS }},
	{"dials", 8, 1, 256, func(l *NodeLimits) *int64 { return &l.Dials }},
	{"dialsPerIp", 10, 1, 1000, func(l *NodeLimits) *int64 { return &l.DialsPerIP }},
	{"keyFetchesPerIp", 10, 1, 10_000, func(l *NodeLimits) *int64 { return &l.KeyFetchesPerIP }},
	{"holds", DefaultHolds, 0, 65_536, func(l *NodeLimits) *int64 { return &l.Holds }},
	{"dhtRequestsPerIp", DHTRequestsPerIP, 1, 10_000, func(l *NodeLimits) *int64 { return &l.DHTRequestsPerIP }},
	{"dhtStoresPerIp", DHTStoresPerIP, 1, 10_000, func(l *NodeLimits) *int64 { return &l.DHTStoresPerIP }},
	{"dhtEntries", DHTMaxStored, 0, 1_000_000, func(l *NodeLimits) *int64 { return &l.DHTEntries }},
	{"closeWaitS", 2, 1, 3600, func(l *NodeLimits) *int64 { return &l.CloseWaitS }},
}

// DefaultNodeLimits are the recommendations from SPEC 9.2.
func DefaultNodeLimits() NodeLimits {
	var l NodeLimits
	for _, r := range limitRanges {
		*r.field(&l) = r.def
	}
	return l
}

// MaxPkarrRelays is the largest number of pkarr relays.
const MaxPkarrRelays = 8

// MaxAnnounce is the largest number of addresses in announce (as in the record, SPEC 2).
const MaxAnnounce = 16

var topKeys = []string{"v", "seed", "appKey", "appKeyFile", "profile", "listen", "announce", "mdns", "connect", "peers", "pkarr", "dht", "mainline", "roots", "mode", "metadata", "local", "access", "limits", "adminRemote", "trustGroupsFrom", "log", "load", "nat", "portMapping", "relay", "forward", "hw", "invite", "ws", "proxy"}

// NatConfig: Observe offers node.nat.observed, Dialback node.nat.dialback, Punch
// node.nat.punch and node.nat.sync and allows HolePunch (PLANUNG Y2). In node.json true,
// false or an object; missing entries are true (Y1).
type NatConfig struct {
	Observe  bool `json:"observe"`
	Dialback bool `json:"dialback"`
	Punch    bool `json:"punch"`
}

// MDNSConfig is "mdns" in node.json (PLANUNG VM22): answer questions, ask for peers.
type MDNSConfig struct {
	Answer bool `json:"answer"`
	Ask    bool `json:"ask"`
}

// ConnectConfig is "connect" in node.json (PLANUNG 71, configuration): sources of the
// connection manager, automatic hole punching (Punch, VM7; only with "nat": {"punch": true})
// and the kept peers (VM9), each a peer ID in text form (11.2) or a ticket alg1… (2) whose
// addresses are hints of every connection to it. Off is "connect": false (VM19): no source, no
// kept peer; checked it stays false.
type ConnectConfig struct {
	Off    bool
	Pkarr  bool
	Lookup bool
	Punch  bool
	// QUIC: dial QUIC addresses of others (3.2, 12.1); also with Off, for hints.
	QUIC bool
	Keep []string
}

// MarshalJSON writes the checked form: false when off, otherwise the object.
func (c ConnectConfig) MarshalJSON() ([]byte, error) {
	if c.Off {
		return []byte("false"), nil
	}
	keep := c.Keep
	if keep == nil {
		keep = []string{}
	}
	return json.Marshal(struct {
		Pkarr  bool     `json:"pkarr"`
		Lookup bool     `json:"lookup"`
		Punch  bool     `json:"punch"`
		QUIC   bool     `json:"quic"`
		Keep   []string `json:"keep"`
	}{c.Pkarr, c.Lookup, c.Punch, c.QUIC, keep})
}

// MaxKeep: at most this many kept peers (PLANUNG VM9).
const MaxKeep = 16
