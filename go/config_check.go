package alligator

// The check of node.json (CheckNodeConfig) with the parsers of nat, ws and relay.use.
// Part of config.go.

import (
	"bytes"
	"fmt"
	"slices"
	"sort"
	"strings"
)

// maxAppKey: an appKey has at most this many bytes (4).
const maxAppKey = 256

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
	// exactly one of appKey and appKeyFile (PLANUNG AK3)
	appKey, okApp := str("appKey", false)
	if okApp && (len(appKey) == 0 || len(appKey) > maxAppKey) {
		add("appKey", "format", "appKey must be 1 to 256 bytes long")
	}
	var appKeyFile *string
	keyFile, okFile := str("appKeyFile", false)
	_, hasKey := obj["appKey"]
	if _, hasFile := obj["appKeyFile"]; !hasKey && !hasFile {
		add("appKey", "missing", "\"appKey\" or \"appKeyFile\" missing")
	} else if okFile && keyFile == "" {
		add("appKeyFile", "format", "path of the app key file is empty")
	} else if okFile && hasKey {
		add("appKeyFile", "conflict", "only one of \"appKey\" and \"appKeyFile\"")
	} else if okFile {
		appKeyFile = &keyFile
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
	mdnsRaw, mdnsPresent := obj["mdns"]
	mdns := parseMDNS(mdnsRaw, mdnsPresent, add)
	if metadata == 2 && mdns.Ask {
		add("mdns", "conflict", "in metadata level 2 the node does not ask via mDNS (SPEC 5.3)")
	}
	connectRaw, connectPresent := obj["connect"]
	connect := parseConnect(connectRaw, connectPresent, add)
	peersRaw, peersPresent := obj["peers"]
	peers := parsePeers(peersRaw, peersPresent, add)
	forwardRaw, forwardPresent := obj["forward"]
	forward := parseForward(forwardRaw, forwardPresent, add)
	load := false
	if v, present := obj["load"]; present {
		if b, ok := v.(bool); ok {
			load = b
		} else {
			add("load", "type", "\"load\" must be true or false")
		}
	}
	dhtRaw, dhtPresent := obj["dht"]
	dht := parseDHT(dhtRaw, dhtPresent, add)
	if metadata == 2 && dht.On {
		add("dht", "conflict", "in metadata level 2 the DHT is off (SPEC 5.3)")
	}
	mainlineRaw, mainlinePresent := obj["mainline"]
	mainline := parseMainline(mainlineRaw, mainlinePresent, add)
	if metadata == 2 && mainline.On {
		add("mainline", "conflict", "in metadata level 2 the Mainline DHT is off (SPEC 5.3)")
	}
	logRaw, logPresent := obj["log"]
	log := parseLog(logRaw, logPresent, add)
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
				case "guests":
					if b, ok := x.(bool); ok {
						relay.Guests = b
					} else {
						add("relay.guests", "type", "\"relay.guests\" must be true or false")
					}
				case "use":
					relay.Use = parseRelayUse(x, add)
				default:
					add("relay."+k, "unknown", "unknown key \""+k+"\"")
				}
			}
			if relay.Guests && !relay.Serve {
				add("relay.guests", "conflict", "\"relay.guests\" needs \"serve\": true")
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
		if metadata == 2 && isQUICListen(s) {
			add(path, "conflict", "in metadata level 2 the node does not use QUIC (SPEC 5.3): "+s)
		}
		return s, true
	})
	var announce []string
	if v, present := obj["announce"]; present && v != nil {
		seenMa := map[string]bool{}
		announce = list("announce", func(s, path string) (string, bool) {
			b, err := ParseMultiaddr(s)
			if err != nil || CheckPeerAddr(b) != nil {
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
	return &NodeConfigFile{V: 1, Seed: seed, AppKey: appKey, AppKeyFile: appKeyFile, Profile: profile, Listen: listen, Announce: announce, Roots: roots, Mode: mode, Access: access, Limits: limits, Metadata: metadata, Local: local, AdminRemote: adminRemote, TrustGroupsFrom: trustGroupsFrom, MDNS: mdns, Connect: connect, Peers: peers, Pkarr: pkarr, DHT: dht, Mainline: mainline, Log: log, Load: load, Nat: nat, PortMapping: portMapping, Relay: relay, Forward: forward, Hw: hw, Invite: invite, WS: ws, Proxy: proxy}, nil
}

// parseMDNS reads "mdns": true (both), false or an object; missing entries and the
// default are false (PLANUNG VM22).
func parseMDNS(v any, present bool, add func(path, code, msg string)) MDNSConfig {
	var m MDNSConfig
	if !present {
		return m
	}
	switch x := v.(type) {
	case bool:
		m = MDNSConfig{x, x}
	case map[string]any:
		for k, y := range x {
			b, ok := y.(bool)
			switch {
			case k != "answer" && k != "ask":
				add("mdns."+k, "unknown", "unknown key \""+k+"\"")
			case !ok:
				add("mdns."+k, "type", "\"mdns."+k+"\" must be true or false")
			case k == "answer":
				m.Answer = b
			default:
				m.Ask = b
			}
		}
	default:
		add("mdns", "type", "\"mdns\" must be true, false or an object")
	}
	return m
}

// ConnectKeys are the parts of "connect" (PLANUNG 71).
var ConnectKeys = []string{"pkarr", "lookup", "punch", "quic", "keep"}

// parseConnect reads "connect" (PLANUNG 71): true, false or an object; missing entries have
// their default (like nat). false stays false: the manager is off (VM19).
func parseConnect(v any, present bool, add func(path, code, msg string)) ConnectConfig {
	c := ConnectConfig{Pkarr: true, Lookup: true, Punch: true, QUIC: true, Keep: []string{}}
	if !present {
		return c
	}
	switch x := v.(type) {
	case bool:
		if !x {
			return ConnectConfig{Off: true, QUIC: true, Keep: []string{}}
		}
	case map[string]any:
		for k, y := range x {
			b, ok := y.(bool)
			switch {
			case k == "keep":
				c.Keep = keepList(y, add)
			case !slices.Contains(ConnectKeys, k):
				add("connect."+k, "unknown", "unknown key \""+k+"\"")
			case !ok:
				add("connect."+k, "type", "\"connect."+k+"\" must be true or false")
			case k == "pkarr":
				c.Pkarr = b
			case k == "lookup":
				c.Lookup = b
			case k == "quic":
				c.QUIC = b
			default:
				c.Punch = b
			}
		}
	default:
		add("connect", "type", "\"connect\" must be true, false or an object")
	}
	return c
}

// KeepPeer is the peer ID of an entry of connect.keep or peers: peer ID in text form or ticket
// (VM9).
func KeepPeer(s string) (PeerID, error) {
	if strings.HasPrefix(s, TicketPrefix) {
		t, err := ParseTicket(s)
		return t.PeerID, err
	}
	return ParsePeerIDText(s)
}

// keepList reads connect.keep: at most 16, each a peer ID or a ticket, no peer ID twice (VM9).
func keepList(x any, add func(path, code, msg string)) []string {
	arr, ok := x.([]any)
	if !ok {
		add("connect.keep", "type", "\"connect.keep\" must be a list")
		return []string{}
	}
	seen := map[PeerID]bool{}
	out := []string{}
	for i, v := range arr {
		path := fmt.Sprintf("connect.keep[%d]", i)
		s, ok := v.(string)
		if !ok {
			add(path, "type", "must be a peer ID or a ticket")
			continue
		}
		peer, err := KeepPeer(s)
		switch {
		case err != nil:
			add(path, "format", "not a peer ID or ticket (mistyped or incomplete?): "+string([]rune(s)[:min(16, len([]rune(s)))])+"…")
		case seen[peer]:
			add(path, "duplicate", "peer appears twice in the list")
		default:
			seen[peer] = true
			out = append(out, s)
		}
	}
	if len(arr) > MaxKeep {
		add("connect.keep", "range", fmt.Sprintf("at most %d kept peers", MaxKeep))
	}
	return out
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

// RelayConfig is "relay" in node.json (12.3): Serve offers node.relay.* to peers with the right
// (default off), Use lists the relays to hold a reservation at.
type RelayConfig struct {
	Serve bool `json:"serve"`
	// Guests: also peers without a right may connect for a short time, so that they can redeem
	// an invitation (PLANUNG RF1–RF8); default off.
	Guests bool `json:"guests"`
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
			add(path, "format", "not a relay address: "+t+" (…/tcp/<port>/alg-relay/<peer-id> or …/udp/<port>/quic-v1/alg-relay/<peer-id>)")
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
