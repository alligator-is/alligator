package alligator

// Configuration of a node (PLANUNG 3.2): node.json and access.datalog. The checks are
// the same in TS, Go and Rust (vectors/config.json): unknown keys are errors,
// missing values get the recommendations from SPEC 9.2, all errors come at once.

import (
	"bytes"
	"encoding/hex"
	"encoding/json"
	"fmt"
	"math"
	"net"
	"os"
	"path/filepath"
	"regexp"
	"slices"
	"sort"
	"strings"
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
}

// RootScope is what tokens of a root may do on this node (PLANUNG BR2): method prefixes and
// groups.
type RootScope struct {
	Prefixes []string `json:"prefixes"`
	Groups   []string `json:"groups"`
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
		if k != "prefixes" && k != "groups" {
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
	if !ok {
		return nil, false
	}
	return &RootScope{Prefixes: prefixes, Groups: groups}, true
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
	V       int      `json:"v"`
	Seed    string   `json:"seed"`
	AppKey  string   `json:"appKey"`
	Profile string   `json:"profile"`
	Listen  []string `json:"listen"`
	// Announce: addresses of the own record (SPEC 2, 11.4), at most 16; nil = the
	// public addresses from listen.
	Announce []string   `json:"announce"`
	// Roots: trusted roots (11.4), unrestricted as text, with a scope as object (PLANUNG BR1).
	Roots    []RootEntry `json:"roots"`
	Mode     string     `json:"mode"`
	Access   *string    `json:"access"`
	Limits   NodeLimits `json:"limits"`
	// Metadata: metadata level 0–2 (5.3), bits 0–1 of the features in the HELLO; default 1.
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
	// MDNS: answer questions for the hidden ID in the LAN (SPEC 2), default true.
	MDNS bool `json:"mdns"`
	// Pkarr: pkarr relays (SPEC 2); empty = off (default, 14.2).
	Pkarr []string `json:"pkarr"`
	// Load: offer node.load.get and node.load.watch (13.5, 14.2); default false.
	Load bool `json:"load"`
	// Nat: reachability help and hole punching, each on its own (13.2, 13.4, PLANUNG Y1–Y5).
	Nat NatConfig `json:"nat"`
	// PortMapping: ask the router per UPnP-IGD for a forwarding (13.2, D7); default false.
	PortMapping bool `json:"portMapping"`
	// Relay (13.3): Serve offers node.relay.* to peers with the right; default off.
	Relay RelayConfig `json:"relay"`
	// Hw: equipment for node.load.* (13.5); nil = none given.
	Hw *Hw `json:"hw"`
	// WS: allowed browser origins, trusted proxies and TLS when listening (3.1).
	WS WSConfig `json:"ws"`
	// Proxy: HTTP proxy for outgoing connections (3.1): nil = from the environment,
	// false = none, otherwise "http://host:port".
	Proxy any `json:"proxy"`
	// Invite: invitations (PLANUNG 68, EL4); nil = off (default, 14.2).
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

// hwKeys are the known keys of hw (13.5); others are "unknown" in node.json.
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

// IsRelayURL: http:// or https://, then a host, at most 256 characters, only visible
// ASCII, without ? and # (same in js and rust).
func IsRelayURL(s string) bool {
	var rest string
	switch {
	case strings.HasPrefix(s, "https://"):
		rest = s[8:]
	case strings.HasPrefix(s, "http://"):
		rest = s[7:]
	default:
		return false
	}
	if len(s) > 256 || rest == "" || rest[0] == '/' {
		return false
	}
	for i := 0; i < len(s); i++ {
		if c := s[i]; c < 0x21 || c > 0x7e || c == '?' || c == '#' {
			return false
		}
	}
	return true
}

// MaxAnnounce is the largest number of addresses in announce (as in the record, SPEC 2).
const MaxAnnounce = 16

var topKeys = []string{"v", "seed", "appKey", "profile", "listen", "announce", "mdns", "pkarr", "roots", "mode", "metadata", "local", "access", "limits", "adminRemote", "trustGroupsFrom", "load", "nat", "portMapping", "relay", "hw", "invite", "ws", "proxy"}

// namePattern: names according to SPEC 8.3, only ASCII letters, digits and _ . : / -.
var namePattern = regexp.MustCompile(`^[A-Za-z0-9_.:/-]{0,128}$`)

// IsListenAddr checks multiaddr text for listening: /ip4|ip6|dns|dns4|dns6/<host>/tcp/<port>,
// optionally followed by /ws or /tls/ws and /http-path/<p> (the same rules as
// ParseMultiaddr, SPEC 2, 3.1).
func IsListenAddr(s string) bool {
	b, err := ParseMultiaddr(s)
	if err != nil {
		return false
	}
	if _, err := WebSocketTarget(b); err == nil {
		return true
	}
	n, _, err := DialTarget(b)
	return err == nil && n != "unix"
}

// IsWSListen says whether an address from listen is a WebSocket address (3.1).
func IsWSListen(s string) bool {
	_, ok := wsListen(s)
	return ok
}

func wsListen(s string) (WSTarget, bool) {
	b, err := ParseMultiaddr(s)
	if err != nil {
		return WSTarget{}, false
	}
	t, err := WebSocketTarget(b)
	return t, err == nil
}

// parsesMa says whether multiaddr text parses (host checks with the rules of SPEC 2).
func parsesMa(s string) bool {
	_, err := ParseMultiaddr(s)
	return err == nil
}

// isURLHost: DNS name, IPv4 or [IPv6] (rules of SPEC 2).
func isURLHost(h string) bool {
	if strings.HasPrefix(h, "[") && strings.HasSuffix(h, "]") {
		return parsesMa("/ip6/" + h[1:len(h)-1])
	}
	if strings.ContainsAny(h, "/:") {
		return false
	}
	if strings.Trim(h, "0123456789.") == "" {
		return parsesMa("/ip4/" + h)
	}
	return parsesMa("/dns/" + h)
}

// isURLPort: 1 to 65535, decimal without leading zeros.
func isURLPort(p string) bool {
	n, ok := decimal(p, 65535)
	return ok && n > 0
}

// splitHostPort splits host[:port] (IPv6 in brackets); ok is false if malformed.
func splitHostPort(s string) (host, port string, hasPort, ok bool) {
	if strings.HasPrefix(s, "[") {
		i := strings.IndexByte(s, ']')
		if i < 0 {
			return "", "", false, false
		}
		host, s = s[:i+1], s[i+1:]
		if s == "" {
			return host, "", false, true
		}
		if s[0] != ':' || strings.ContainsAny(s[1:], ":") {
			return "", "", false, false
		}
		return host, s[1:], true, true
	}
	if strings.ContainsAny(s, "[]") {
		return "", "", false, false
	}
	switch strings.Count(s, ":") {
	case 0:
		return s, "", false, true
	case 1:
		i := strings.IndexByte(s, ':')
		return s[:i], s[i+1:], true, true
	}
	return "", "", false, false
}

// IsOrigin: origin for ws.origins, http:// or https://, a host, optional port, no path (3.1).
func IsOrigin(s string) bool {
	var rest string
	switch {
	case strings.HasPrefix(s, "https://"):
		rest = s[8:]
	case strings.HasPrefix(s, "http://"):
		rest = s[7:]
	default:
		return false
	}
	host, port, hasPort, ok := splitHostPort(rest)
	return ok && isURLHost(host) && (!hasPort || isURLPort(port))
}

// IsTrustedProxy: entry of ws.trustedProxies, IP address or prefix a.b.c.d/n, ip6/n.
func IsTrustedProxy(s string) bool {
	parts := strings.Split(s, "/")
	if len(parts) > 2 {
		return false
	}
	v6 := strings.Contains(parts[0], ":")
	if v6 && !parsesMa("/ip6/"+parts[0]) || !v6 && !parsesMa("/ip4/"+parts[0]) {
		return false
	}
	if len(parts) == 1 {
		return true
	}
	max := 32
	if v6 {
		max = 128
	}
	_, ok := decimal(parts[1], max)
	return ok
}

// IsProxyURL: proxy, http://host:port, visible ASCII, at most 256 characters (3.1).
func IsProxyURL(s string) bool {
	if !strings.HasPrefix(s, "http://") || len(s) > 256 {
		return false
	}
	for i := 0; i < len(s); i++ {
		if s[i] < 0x21 || s[i] > 0x7e {
			return false
		}
	}
	host, port, hasPort, ok := splitHostPort(s[7:])
	return ok && hasPort && isURLHost(host) && isURLPort(port)
}

// ListenHostPort turns an address from listen into "host:port" (IPv6 in brackets).
func ListenHostPort(ma string) string {
	p := strings.Split(ma, "/")
	if len(p) != 5 {
		return ""
	}
	return net.JoinHostPort(p[2], p[4])
}

// ConfigSummary is a line for confirmation at start (same in TS, Go and Rust).
func ConfigSummary(n *LoadedNode) string {
	c := n.Config
	listen := strings.Join(c.Listen, ",")
	if listen == "" {
		listen = "-"
	}
	return fmt.Sprintf("config ok: profile=%s mode=%s roots=%d facts=%d listen=%s", c.Profile, c.Mode, len(c.Roots), len(n.Access), listen)
}

// checkInt: integer in the range; 1.0 and 1e3 count as integers.
func checkInt(v any, lo, hi int64) (int64, string) {
	var f float64
	switch x := v.(type) {
	case json.Number:
		var err error
		if f, err = x.Float64(); err != nil {
			return 0, "type"
		}
	case float64:
		f = x
	default:
		return 0, "type"
	}
	if math.IsInf(f, 0) || math.IsNaN(f) || f != math.Trunc(f) {
		return 0, "type"
	}
	if f < float64(lo) || f > float64(hi) {
		return 0, "range"
	}
	return int64(f), ""
}

// CheckNodeConfig checks a parsed node.json (json.Decoder with UseNumber).
func CheckNodeConfig(raw any) (*NodeConfigFile, []ConfigIssue) {
	var issues []ConfigIssue
	add := func(path, code, msg string) { issues = append(issues, ConfigIssue{path, code, msg}) }
	obj, ok := raw.(map[string]any)
	if !ok {
		return nil, []ConfigIssue{{"", "type", "configuration must be a JSON object"}}
	}
	for k := range obj {
		if !slices.Contains(topKeys, k) {
			add(k, "unknown", fmt.Sprintf("unknown key \"%s\"", k))
		}
	}
	str := func(key string, required bool) (string, bool) {
		v, present := obj[key]
		if !present {
			if required {
				add(key, "missing", fmt.Sprintf("\"%s\" missing", key))
			}
			return "", false
		}
		s, ok := v.(string)
		if !ok {
			add(key, "type", fmt.Sprintf("\"%s\" must be a string", key))
			return "", false
		}
		return s, true
	}

	if v, present := obj["v"]; !present {
		add("v", "missing", "\"v\" missing (version of the file, 1)")
	} else if _, c := checkInt(v, 1, 1); c != "" {
		add("v", c, "\"v\" must be 1")
	}
	seed, okSeed := str("seed", true)
	if okSeed && seed == "" {
		add("seed", "format", "path of the seed file is empty")
	}
	appKey, okApp := str("appKey", true)
	if okApp && (len(appKey) == 0 || len(appKey) > 256) {
		add("appKey", "format", "appKey must be 1 to 256 bytes long")
	}
	profile := "pq"
	if p, ok := str("profile", false); ok {
		if p == "pq" || p == "classic" {
			profile = p
		} else {
			add("profile", "format", "profile must be \"pq\" or \"classic\"")
		}
	}
	mode := "closed"
	if m, ok := str("mode", false); ok {
		if m == "closed" || m == "open" {
			mode = m
		} else {
			add("mode", "format", "mode must be \"closed\" or \"open\"")
		}
	}
	metadata := 1
	if v, present := obj["metadata"]; present {
		n, c := checkInt(v, 0, MaxMetadataLevel)
		if c != "" {
			add("metadata", c, "\"metadata\" must be an integer from 0 to 2 (SPEC 5.3)")
		} else {
			metadata = int(n)
		}
	}
	var local any
	switch v := obj["local"].(type) {
	case nil:
	case bool:
		if v {
			add("local", "type", "\"local\" must be a path, false or null")
		} else {
			local = false
		}
	case string:
		if v == "" {
			add("local", "format", "path of the local transport is empty")
		} else {
			local = v
		}
	default:
		add("local", "type", "\"local\" must be a path, false or null")
	}
	mdns := true
	if v, present := obj["mdns"]; present {
		if b, ok := v.(bool); ok {
			mdns = b
		} else {
			add("mdns", "type", "\"mdns\" must be true or false")
		}
	}
	load := false
	if v, present := obj["load"]; present {
		if b, ok := v.(bool); ok {
			load = b
		} else {
			add("load", "type", "\"load\" must be true or false")
		}
	}
	natRaw, natPresent := obj["nat"]
	nat := parseNat(natRaw, natPresent, add)
	ws := parseWS(obj["ws"], add)
	var proxy any
	if v, present := obj["proxy"]; present && v != nil {
		switch x := v.(type) {
		case bool:
			if x {
				add("proxy", "type", "\"proxy\" must be null, false or a URL")
			} else {
				proxy = false
			}
		case string:
			if IsProxyURL(x) {
				proxy = x
			} else {
				add("proxy", "format", "not a proxy URL: "+x+" (http://host:port)")
			}
		default:
			add("proxy", "type", "\"proxy\" must be null, false or a URL")
		}
	}
	portMapping := false
	if v, present := obj["portMapping"]; present {
		if b, ok := v.(bool); ok {
			portMapping = b
		} else {
			add("portMapping", "type", "\"portMapping\" must be true or false")
		}
	}
	relay := RelayConfig{Use: []string{}}
	if v, present := obj["relay"]; present && v != nil {
		if r, ok := v.(map[string]any); !ok {
			add("relay", "type", "\"relay\" must be an object")
		} else {
			for k, x := range r {
				switch k {
				case "serve":
					if b, ok := x.(bool); ok {
						relay.Serve = b
					} else {
						add("relay.serve", "type", "\"relay.serve\" must be true or false")
					}
				case "use":
					relay.Use = parseRelayUse(x, add)
				default:
					add("relay."+k, "unknown", "unknown key \""+k+"\"")
				}
			}
		}
	}
	var invite *InviteConfig
	if v, present := obj["invite"]; present && v != nil {
		if m, ok := v.(map[string]any); !ok {
			add("invite", "type", "\"invite\" must be an object or null")
		} else {
			ic := InviteConfig{}
			ok := true
			for k := range m {
				if k != "groups" && k != "confirm" {
					add("invite."+k, "unknown", "unknown key \""+k+"\"")
				}
			}
			g, present := m["groups"]
			ic.Groups, ok = checkRootGroups(g, present, "invite.groups", add)
			if c, present := m["confirm"]; present {
				if b, isBool := c.(bool); isBool {
					ic.Confirm = b
				} else {
					add("invite.confirm", "type", "\"invite.confirm\" must be true or false")
				}
			}
			if ok {
				invite = &ic
			}
		}
	}
	var hw *Hw
	if v, present := obj["hw"]; present && v != nil {
		h, ok := v.(map[string]any)
		if !ok {
			add("hw", "type", "\"hw\" must be an object or null")
		} else {
			unknownIn := func(v any, allowed []string, path string) {
				m, ok := v.(map[string]any)
				if !ok {
					return
				}
				for k := range m {
					if !slices.Contains(allowed, k) {
						add(path+"."+k, "unknown", fmt.Sprintf("unknown key %q", k))
					}
				}
			}
			unknownIn(h, hwKeys[""], "hw")
			unknownIn(h["cpu"], hwKeys["cpu"], "hw.cpu")
			unknownIn(h["net"], hwKeys["net"], "hw.net")
			if list, ok := h["gpu"].([]any); ok {
				for i, g := range list {
					unknownIn(g, hwKeys["gpu"], fmt.Sprintf("hw.gpu[%d]", i))
				}
			}
			parsed, err := ParseHw(h)
			if err != nil {
				add("hw", "format", err.Error())
			} else {
				hw = parsed
			}
		}
	}
	adminRemote := false
	if v, present := obj["adminRemote"]; present {
		if b, ok := v.(bool); ok {
			adminRemote = b
		} else {
			add("adminRemote", "type", "\"adminRemote\" must be true or false")
		}
	}
	var access *string
	if v, present := obj["access"]; present && v != nil {
		if s, ok := v.(string); !ok {
			add("access", "type", "\"access\" must be a string or null")
		} else if s == "" {
			add("access", "format", "path of access.datalog is empty")
		} else {
			access = &s
		}
	}
	list := func(key string, each func(s, path string) (string, bool)) []string {
		out := []string{}
		v, present := obj[key]
		if !present {
			return out
		}
		arr, ok := v.([]any)
		if !ok {
			add(key, "type", fmt.Sprintf("\"%s\" must be a list", key))
			return out
		}
		for i, x := range arr {
			path := fmt.Sprintf("%s[%d]", key, i)
			s, ok := x.(string)
			if !ok {
				add(path, "type", "entry must be a string")
				continue
			}
			if r, ok := each(s, path); ok {
				out = append(out, r)
			}
		}
		return out
	}
	listen := list("listen", func(s, path string) (string, bool) {
		if !IsListenAddr(s) {
			add(path, "format", "not an address to listen on: "+s+" (e.g. /ip4/0.0.0.0/tcp/4100)")
			return "", false
		}
		if t, ok := wsListen(s); ok && t.TLS && ws.TLS == nil {
			add(path, "conflict", s+" needs \"ws.tls\" (certificate and key)")
		}
		return s, true
	})
	var announce []string
	if v, present := obj["announce"]; present && v != nil {
		seenMa := map[string]bool{}
		announce = list("announce", func(s, path string) (string, bool) {
			b, err := ParseMultiaddr(s)
			if err != nil {
				add(path, "format", "not a valid multiaddr: "+s)
				return "", false
			}
			if seenMa[string(b)] {
				add(path, "duplicate", "address appears twice in the list")
				return "", false
			}
			seenMa[string(b)] = true
			return s, true
		})
		if arr, ok := v.([]any); ok && len(arr) > MaxAnnounce {
			add("announce", "range", fmt.Sprintf("at most %d addresses (SPEC 2)", MaxAnnounce))
		}
	}
	seenRelay := map[string]bool{}
	pkarr := list("pkarr", func(s, path string) (string, bool) {
		if !IsRelayURL(s) {
			add(path, "format", "not a URL of a pkarr relay: "+s+" (http:// or https://)")
			return "", false
		}
		if seenRelay[s] {
			add(path, "duplicate", "relay appears twice in the list")
			return "", false
		}
		seenRelay[s] = true
		return s, true
	})
	if arr, ok := obj["pkarr"].([]any); ok {
		if len(arr) > MaxPkarrRelays {
			add("pkarr", "range", fmt.Sprintf("at most %d relays", MaxPkarrRelays))
		}
		if metadata == 2 && len(arr) > 0 {
			add("pkarr", "conflict", "in metadata level 2 pkarr is off (SPEC 5.3)")
		}
	}
	rootID := func(s, path string, seen map[string]bool) (string, bool) {
		id, err := ParseRootIDText(s)
		if err != nil {
			add(path, "format", "not a valid root ID")
			return "", false
		}
		text := RootIDText(id)
		if seen[text] {
			add(path, "duplicate", "root appears twice in the list")
			return "", false
		}
		seen[text] = true
		if profile == "pq" && RootIDProfile(id) == "classic" {
			add(path, "profile", "root in profile classic has no PQ seal and grants no rights in profile pq (SPEC 8.11)")
			return "", false
		}
		return text, true
	}
	rootList := func(key string) []string {
		seen := map[string]bool{}
		return list(key, func(s, path string) (string, bool) { return rootID(s, path, seen) })
	}
	// PLANUNG BR1: a root ID or {id, scope}; unrestricted roots always as text.
	roots := []RootEntry{}
	if v, present := obj["roots"]; present {
		arr, isArr := v.([]any)
		if !isArr {
			add("roots", "type", "\"roots\" must be a list")
		}
		seen := map[string]bool{}
		for i, x := range arr {
			path := fmt.Sprintf("roots[%d]", i)
			if s, isStr := x.(string); isStr {
				if id, ok := rootID(s, path, seen); ok {
					roots = append(roots, RootEntry{ID: id})
				}
				continue
			}
			m, isMap := x.(map[string]any)
			if !isMap {
				add(path, "type", "entry must be a root ID or an object with id and scope")
				continue
			}
			for k := range m {
				if k != "id" && k != "scope" {
					add(path+"."+k, "unknown", fmt.Sprintf("unknown key \"%s\"", k))
				}
			}
			id, idOK := "", false
			if raw, present := m["id"]; !present {
				add(path+".id", "missing", "\"id\" is missing")
			} else if s, isStr := raw.(string); !isStr {
				add(path+".id", "type", "\"id\" must be a string")
			} else {
				id, idOK = rootID(s, path+".id", seen)
			}
			scope, scopeOK := CheckRootScope(m["scope"], path+".scope", add)
			if idOK && scopeOK {
				roots = append(roots, RootEntry{ID: id, Scope: scope})
			}
		}
	}
	// PLANUNG GZ6: nil = all roots; same rules as for roots.
	var trustGroupsFrom []string
	if v, present := obj["trustGroupsFrom"]; present && v != nil {
		trustGroupsFrom = rootList("trustGroupsFrom")
	}
	limits := DefaultNodeLimits()
	if v, present := obj["limits"]; present {
		m, ok := v.(map[string]any)
		if !ok {
			add("limits", "type", "\"limits\" must be an object")
		}
		for k, x := range m {
			i := slices.IndexFunc(limitRanges, func(r limitRange) bool { return r.name == k })
			if i < 0 {
				add("limits."+k, "unknown", fmt.Sprintf("unknown limit \"%s\"", k))
				continue
			}
			r := limitRanges[i]
			n, c := checkInt(x, r.min, r.max)
			if c != "" {
				add("limits."+k, c, fmt.Sprintf("%s must be an integer from %d to %d", k, r.min, r.max))
				continue
			}
			*r.field(&limits) = n
		}
	}
	sort.SliceStable(issues, func(i, j int) bool { return issues[i].Path < issues[j].Path })
	if len(issues) > 0 {
		return nil, issues
	}
	return &NodeConfigFile{V: 1, Seed: seed, AppKey: appKey, Profile: profile, Listen: listen, Announce: announce, Roots: roots, Mode: mode, Access: access, Limits: limits, Metadata: metadata, Local: local, AdminRemote: adminRemote, TrustGroupsFrom: trustGroupsFrom, MDNS: mdns, Pkarr: pkarr, Load: load, Nat: nat, PortMapping: portMapping, Relay: relay, Hw: hw, Invite: invite, WS: ws, Proxy: proxy}, nil
}

// AccessFact is a local group right (SPEC 8.4): group_right or group_prefix.
type AccessFact struct {
	Kind, Group, Value string
}

// MaxAccessFacts is the maximum number of facts in access.datalog.
const MaxAccessFacts = 10_000

// AccessError names the line of the first error in access.datalog.
type AccessError struct {
	Line int
	Msg  string
}

func (e *AccessError) Error() string {
	return fmt.Sprintf("access.datalog, line %d: %s", e.Line, e.Msg)
}

// ParseAccess reads access.datalog: only group_right("g", "m"); and group_prefix("g", "p");
// with names according to SPEC 8.3 as well as comments // ….
func ParseAccess(text string) ([]AccessFact, error) {
	facts := []AccessFact{}
	i, line := 0, 1
	fail := func(msg string) error { return &AccessError{line, msg} }
	skip := func() {
		for i < len(text) {
			switch c := text[i]; {
			case c == '\n':
				line++
				i++
			case c == ' ' || c == '\t' || c == '\r':
				i++
			case c == '/' && i+1 < len(text) && text[i+1] == '/':
				for i < len(text) && text[i] != '\n' {
					i++
				}
			default:
				return
			}
		}
	}
	expect := func(ch byte) error {
		skip()
		if i >= len(text) || text[i] != ch {
			return fail(fmt.Sprintf("\"%c\" expected", ch))
		}
		i++
		return nil
	}
	str := func() (string, error) {
		skip()
		if i >= len(text) || text[i] != '"' {
			return "", fail("string expected")
		}
		end := strings.IndexByte(text[i+1:], '"')
		nl := strings.IndexByte(text[i+1:], '\n')
		if end < 0 || (nl >= 0 && nl < end) {
			return "", fail("string not terminated")
		}
		s := text[i+1 : i+1+end]
		if !namePattern.MatchString(s) {
			return "", fail(fmt.Sprintf("name not allowed: %q (only A–Z, a–z, 0–9 and _ . : / -, at most 128 bytes)", s))
		}
		i += end + 2
		return s, nil
	}
	for {
		skip()
		if i >= len(text) {
			return facts, nil
		}
		j := i
		for j < len(text) && j-i < 32 && (text[j] == '_' || (text[j] >= 'a' && text[j] <= 'z')) {
			j++
		}
		if j == i {
			return nil, fail("fact expected (group_right or group_prefix)")
		}
		kind := text[i:j]
		i = j
		if kind != "group_right" && kind != "group_prefix" {
			return nil, fail(fmt.Sprintf("unknown fact \"%s\"; allowed are group_right and group_prefix", kind))
		}
		if err := expect('('); err != nil {
			return nil, err
		}
		group, err := str()
		if err != nil {
			return nil, err
		}
		if group == "" {
			return nil, fail("group name is empty")
		}
		if err := expect(','); err != nil {
			return nil, err
		}
		value, err := str()
		if err != nil {
			return nil, err
		}
		if value == "" && kind == "group_right" {
			return nil, fail("method name is empty")
		}
		if err := expect(')'); err != nil {
			return nil, err
		}
		if err := expect(';'); err != nil {
			return nil, err
		}
		if len(facts) >= MaxAccessFacts {
			return nil, fail(fmt.Sprintf("more than %d facts", MaxAccessFacts))
		}
		facts = append(facts, AccessFact{kind, group, value})
	}
}

// AccessCode is the canonical Datalog text for the authorizer: one fact per line.
func AccessCode(facts []AccessFact) string {
	lines := make([]string, len(facts))
	for i, f := range facts {
		lines[i] = fmt.Sprintf("%s(%q, %q);", f.Kind, f.Group, f.Value)
	}
	return strings.Join(lines, "\n")
}

// LoadedNode is a loaded and checked configuration.
type LoadedNode struct {
	Path   string
	Config NodeConfigFile
	Seed   []byte
	Roots  [][]byte
	// Scopes of restricted roots (PLANUNG BR1), keyed by the binary root ID.
	Scopes map[string]RootScope
	Access []AccessFact
}

// ConfigError contains all findings when loading.
type ConfigError struct {
	Path   string
	Issues []ConfigIssue
}

func (e *ConfigError) Error() string {
	var b strings.Builder
	fmt.Fprintf(&b, "%s is invalid:", e.Path)
	for _, x := range e.Issues {
		p := x.Path
		if p == "" {
			p = "(file)"
		}
		fmt.Fprintf(&b, "\n  %s: %s", p, x.Message)
	}
	return b.String()
}

// ParseSeedFile reads a seed file: 64 hex characters, whitespace at the end allowed.
func ParseSeedFile(text []byte) ([]byte, bool) {
	t := bytes.TrimSpace(text)
	if len(t) != 64 {
		return nil, false
	}
	b, err := hex.DecodeString(string(t))
	return b, err == nil
}

// LoadNodeConfig loads node.json together with seed and access.datalog; paths relative to the file.
func LoadNodeConfig(path string) (*LoadedNode, error) {
	abs, err := filepath.Abs(path)
	if err != nil {
		return nil, err
	}
	rel := func(p string) string {
		if filepath.IsAbs(p) {
			return p
		}
		return filepath.Join(filepath.Dir(abs), p)
	}
	data, err := os.ReadFile(abs)
	if err != nil {
		return nil, &ConfigError{path, []ConfigIssue{{"", "missing", "file not readable"}}}
	}
	dec := json.NewDecoder(bytes.NewReader(data))
	dec.UseNumber()
	var raw any
	if err := dec.Decode(&raw); err != nil || dec.More() {
		return nil, &ConfigError{path, []ConfigIssue{{"", "format", "not valid JSON"}}}
	}
	cfg, issues := CheckNodeConfig(raw)
	if cfg == nil {
		return nil, &ConfigError{path, issues}
	}
	var more []ConfigIssue
	var seed []byte
	if b, err := os.ReadFile(rel(cfg.Seed)); err != nil {
		more = append(more, ConfigIssue{"seed", "missing", "seed file not readable: " + rel(cfg.Seed)})
	} else if s, ok := ParseSeedFile(b); !ok {
		more = append(more, ConfigIssue{"seed", "format", "seed file must contain exactly 64 hex characters"})
	} else {
		seed = s
	}
	access := []AccessFact{}
	if cfg.Access != nil {
		if b, err := os.ReadFile(rel(*cfg.Access)); err != nil {
			more = append(more, ConfigIssue{"access", "missing", "access.datalog not readable: " + rel(*cfg.Access)})
		} else if facts, err := ParseAccess(string(b)); err != nil {
			more = append(more, ConfigIssue{"access", "format", err.Error()})
		} else {
			access = facts
		}
	}
	if len(more) > 0 {
		return nil, &ConfigError{path, more}
	}
	roots := make([][]byte, len(cfg.Roots))
	scopes := map[string]RootScope{}
	for i, r := range cfg.Roots {
		roots[i], _ = ParseRootIDText(r.ID)
		if r.Scope != nil {
			scopes[string(roots[i])] = *r.Scope
		}
	}
	return &LoadedNode{Path: abs, Config: *cfg, Seed: seed, Roots: roots, Scopes: scopes, Access: access}, nil
}

// RelayConfig is "relay" in node.json (13.3).
// NatConfig: Observe offers node.nat.observed, Dialback node.nat.dialback, Punch
// node.nat.punch and node.nat.sync and allows HolePunch (PLANUNG Y2). In node.json true,
// false or an object; missing entries are true (Y1).
type NatConfig struct {
	Observe  bool `json:"observe"`
	Dialback bool `json:"dialback"`
	Punch    bool `json:"punch"`
}

// parseNat reads "nat" (Y1, Y4).
func parseNat(v any, present bool, add func(path, code, msg string)) NatConfig {
	nat := NatConfig{true, true, true}
	if !present {
		return nat
	}
	switch x := v.(type) {
	case bool:
		nat = NatConfig{x, x, x}
	case map[string]any:
		for k, y := range x {
			b, ok := y.(bool)
			switch {
			case k != "observe" && k != "dialback" && k != "punch":
				add("nat."+k, "unknown", "unknown key \""+k+"\"")
			case !ok:
				add("nat."+k, "type", "\"nat."+k+"\" must be true or false")
			case k == "observe":
				nat.Observe = b
			case k == "dialback":
				nat.Dialback = b
			default:
				nat.Punch = b
			}
		}
	default:
		add("nat", "type", "\"nat\" must be true, false or an object")
	}
	return nat
}

type RelayConfig struct {
	Serve bool `json:"serve"`
	// Use: relays to hold a reservation at, as written (PLANUNG U1).
	Use []string `json:"use"`
}

// parseWS reads "ws": an object with origins, trustedProxies and tls; missing entries get
// the default (3.1, 11.4).
func parseWS(v any, add func(path, code, msg string)) WSConfig {
	ws := WSConfig{Origins: []string{}, TrustedProxies: []string{}}
	if v == nil {
		return ws
	}
	m, ok := v.(map[string]any)
	if !ok {
		add("ws", "type", "\"ws\" must be an object")
		return ws
	}
	for k := range m {
		if k != "origins" && k != "trustedProxies" && k != "tls" {
			add("ws."+k, "unknown", "unknown key \""+k+"\"")
		}
	}
	strs := func(key string, max int, ok func(string) bool, what string) []string {
		out := []string{}
		x, present := m[key]
		if !present {
			return out
		}
		arr, isArr := x.([]any)
		if !isArr {
			add("ws."+key, "type", "\"ws."+key+"\" must be a list")
			return out
		}
		for i, e := range arr {
			path := fmt.Sprintf("ws.%s[%d]", key, i)
			s, isStr := e.(string)
			switch {
			case !isStr:
				add(path, "type", "entry must be a string")
				continue
			case key == "origins" && s == "*":
				if len(arr) != 1 {
					add(path, "format", "\"*\" only alone")
					continue
				}
			case !ok(s):
				add(path, "format", "not "+what+": "+s)
				continue
			}
			if slices.Contains(out, s) {
				add(path, "duplicate", "entry appears twice in the list")
				continue
			}
			out = append(out, s)
		}
		if len(arr) > max {
			add("ws."+key, "range", fmt.Sprintf("at most %d entries", max))
		}
		return out
	}
	ws.Origins = strs("origins", MaxWSOrigins, IsOrigin, "an origin (http:// or https://, host, optional port)")
	ws.TrustedProxies = strs("trustedProxies", MaxTrustedProxies, IsTrustedProxy, "an IP address or prefix")
	if t, present := m["tls"]; present && t != nil {
		tm, ok := t.(map[string]any)
		if !ok {
			add("ws.tls", "type", "\"ws.tls\" must be null or an object")
			return ws
		}
		// Also with errors in it: then there is no configuration, and listen gets no conflict.
		tls := &WSTLS{}
		for k := range tm {
			if k != "cert" && k != "key" {
				add("ws.tls."+k, "unknown", "unknown key \""+k+"\"")
			}
		}
		for _, k := range []string{"cert", "key"} {
			x, present := tm[k]
			s, isStr := x.(string)
			switch {
			case !present:
				add("ws.tls."+k, "missing", "\"ws.tls."+k+"\" is missing")
			case !isStr:
				add("ws.tls."+k, "type", "\"ws.tls."+k+"\" must be a string")
			case s == "":
				add("ws.tls."+k, "format", "path is empty")
			case k == "cert":
				tls.Cert = s
			default:
				tls.Key = s
			}
		}
		ws.TLS = tls
	}
	return ws
}

// MaxRelayUse is the largest number of relays in "relay": {"use"} (PLANUNG U1).
const MaxRelayUse = 4

func parseRelayUse(x any, add func(path, code, msg string)) []string {
	out := []string{}
	if x == nil {
		return out
	}
	list, ok := x.([]any)
	if !ok {
		add("relay.use", "type", "\"relay.use\" must be a list")
		return out
	}
	var seen [][]byte
	for i, v := range list {
		path := fmt.Sprintf("relay.use[%d]", i)
		t, ok := v.(string)
		if !ok {
			add(path, "type", "entry must be a string")
			continue
		}
		b, err := ParseMultiaddr(t)
		if err == nil {
			if _, _, isRelay := RelayBase(b); !isRelay {
				err = ErrMultiaddr
			}
		}
		if err != nil {
			add(path, "format", "not a relay address: "+t+" (…/tcp/<port>/alg-relay/<peer-id>)")
			continue
		}
		if slices.ContainsFunc(seen, func(s []byte) bool { return bytes.Equal(s, b) }) {
			add(path, "duplicate", "relay appears twice in the list")
			continue
		}
		seen = append(seen, b)
		out = append(out, t)
	}
	if len(list) > MaxRelayUse {
		add("relay.use", "range", fmt.Sprintf("at most %d relays", MaxRelayUse))
	}
	return out
}
