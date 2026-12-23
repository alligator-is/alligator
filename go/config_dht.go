package alligator

// "dht" in node.json (SPEC 11.4, PLANUNG DH1): the settings of the own DHT and its start
// contacts. Part of config.go. dht_node.go starts the DHT with them; bootstrap and paths have no
// effect yet (4d.4, 4d.5).

import (
	"encoding/binary"
	"fmt"
	"net/netip"
	"slices"
)

const (
	// MaxDHTBootstrap: at most this many start contacts (PLANUNG DH17).
	MaxDHTBootstrap = 16
	// MaxDHTPaths: at most this many separate paths of a search (PLANUNG DH14).
	MaxDHTPaths = 4
	// MaxDHTPerSubnet: the size of a bucket; more contacts per subnet would limit nothing.
	MaxDHTPerSubnet = 20
)

var (
	dhtModes  = []string{"auto", "server", "client"}
	dhtScopes = []string{"public", "lan"}
	dhtKeys   = []string{"mode", "port", "bootstrap", "scope", "verify", "paths", "perSubnet"}
)

// DHTConfig is the checked form of "dht" in node.json, where it is false (default), true (all
// defaults) or an object without On; missing entries have their default.
type DHTConfig struct {
	On bool `json:"on"`
	// Mode: "auto" (server while reachable from outside), "server" or "client" (DH2).
	Mode string `json:"mode"`
	// Port: UDP port of a server; nil = the number of the first TCP address in listen (DH3).
	Port *int `json:"port"`
	// Bootstrap: start contacts, multiaddr text (DHTBootstrapTarget, DH17).
	Bootstrap []string `json:"bootstrap"`
	// Scope: "public", or "lan" for networks that are private as a whole (DH11).
	Scope string `json:"scope"`
	// Verify: take only contacts that have shown a token (DH14).
	Verify bool `json:"verify"`
	// Paths: separate paths of every search, 1 to 4 (DH14).
	Paths int `json:"paths"`
	// PerSubnet: contacts per /24 or /48 and bucket; 0 = no limit (DH12).
	PerSubnet int `json:"perSubnet"`
}

func defaultDHTConfig() DHTConfig {
	return DHTConfig{Mode: "auto", Bootstrap: []string{}, Scope: "public", Paths: 1, PerSubnet: 2}
}

// DHTBootstrap is a start contact of the DHT, where its first packet goes.
type DHTBootstrap struct {
	Network string // "udp", "udp4" or "udp6" (dns4 and dns6 resolve one family only)
	Host    string // name or IP, IPv6 without brackets
	Port    uint16
	PeerID  PeerID // empty: the first signed answer from there counts
}

// DHTBootstrapTarget reads /<ip4|ip6|dns|dns4|dns6>/<host>/udp/<port>[/alg-dht/<peer-id>] with a
// port from 1; an error for any other multiaddr.
func DHTBootstrapTarget(b []byte) (DHTBootstrap, error) {
	cs, err := MultiaddrComponents(b)
	if err != nil {
		return DHTBootstrap{}, err
	}
	if len(cs) < 2 || len(cs) > 3 || cs[1].Code != MaUDP || (len(cs) == 3 && cs[2].Code != MaAlgDHT) {
		return DHTBootstrap{}, maErr("not a start contact of the DHT")
	}
	t := DHTBootstrap{Network: "udp", Host: string(cs[0].Value), Port: binary.BigEndian.Uint16(cs[1].Value)}
	switch cs[0].Code {
	case MaIP4, MaIP6:
		a, _ := netip.AddrFromSlice(cs[0].Value)
		t.Host = a.String()
	case MaDNS:
	case MaDNS4:
		t.Network = "udp4"
	case MaDNS6:
		t.Network = "udp6"
	default:
		return DHTBootstrap{}, maErr("not a start contact of the DHT")
	}
	if t.Port == 0 {
		return DHTBootstrap{}, maErr("start contact without a port")
	}
	if len(cs) == 3 {
		t.PeerID = PeerID(cs[2].Value)
	}
	return t, nil
}

// parseDHT reads "dht": false, true or an object (DH1).
func parseDHT(v any, present bool, add func(path, code, msg string)) DHTConfig {
	c := defaultDHTConfig()
	if !present {
		return c
	}
	m, isObject := v.(map[string]any)
	if b, ok := v.(bool); ok {
		c.On = b
		return c
	}
	if !isObject {
		add("dht", "type", "\"dht\" must be true, false or an object")
		return c
	}
	c.On = true
	choice := func(key string, allowed []string, into *string) {
		x, present := m[key]
		if !present {
			return
		}
		s, ok := x.(string)
		switch {
		case !ok:
			add("dht."+key, "type", "\"dht."+key+"\" must be a string")
		case !slices.Contains(allowed, s):
			add("dht."+key, "format", fmt.Sprintf("\"dht.%s\" must be one of %q", key, allowed))
		default:
			*into = s
		}
	}
	number := func(key string, lo, hi int64, into *int) {
		x, present := m[key]
		if !present {
			return
		}
		n, code := checkInt(x, lo, hi)
		if code != "" {
			add("dht."+key, code, fmt.Sprintf("\"dht.%s\" must be an integer from %d to %d", key, lo, hi))
			return
		}
		*into = int(n)
	}
	for k := range m {
		if !slices.Contains(dhtKeys, k) {
			add("dht."+k, "unknown", "unknown key \""+k+"\"")
		}
	}
	choice("mode", dhtModes, &c.Mode)
	choice("scope", dhtScopes, &c.Scope)
	number("paths", 1, MaxDHTPaths, &c.Paths)
	number("perSubnet", 0, MaxDHTPerSubnet, &c.PerSubnet)
	if x := m["port"]; x != nil { // null: the port of the first TCP address
		port := 0
		if number("port", 1, 65535, &port); port != 0 {
			c.Port = &port
		}
	}
	if x, present := m["verify"]; present {
		if b, ok := x.(bool); ok {
			c.Verify = b
		} else {
			add("dht.verify", "type", "\"dht.verify\" must be true or false")
		}
	}
	if x, present := m["bootstrap"]; present {
		c.Bootstrap = dhtBootstrapList(x, add)
	}
	return c
}

func dhtBootstrapList(v any, add func(path, code, msg string)) []string {
	out := []string{}
	list, ok := v.([]any)
	if !ok {
		add("dht.bootstrap", "type", "\"dht.bootstrap\" must be a list")
		return out
	}
	seen := map[string]bool{}
	for i, x := range list {
		path := fmt.Sprintf("dht.bootstrap[%d]", i)
		s, ok := x.(string)
		if !ok {
			add(path, "type", "entry must be a string")
			continue
		}
		b, err := ParseMultiaddr(s)
		if err == nil {
			_, err = DHTBootstrapTarget(b)
		}
		if err != nil {
			add(path, "format", "not a start contact: "+s+" (/ip4/<ip>/udp/<port>, optionally /alg-dht/<peer-id>)")
			continue
		}
		if seen[string(b)] {
			add(path, "duplicate", "address appears twice in the list")
			continue
		}
		seen[string(b)] = true
		out = append(out, s)
	}
	if len(list) > MaxDHTBootstrap {
		add("dht.bootstrap", "range", fmt.Sprintf("at most %d start contacts", MaxDHTBootstrap))
	}
	return out
}

// dhtValue is the checked form for admin.config.get.
func dhtValue(c DHTConfig) map[string]any {
	bootstrap := make([]any, len(c.Bootstrap))
	for i, x := range c.Bootstrap {
		bootstrap[i] = x
	}
	var port any
	if c.Port != nil {
		port = uint64(*c.Port)
	}
	return map[string]any{"on": c.On, "mode": c.Mode, "port": port, "bootstrap": bootstrap, "scope": c.Scope, "verify": c.Verify, "paths": uint64(c.Paths), "perSubnet": uint64(c.PerSubnet)}
}
