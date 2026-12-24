package alligator

// "mainline" in node.json (SPEC 2.5, 11.4, PLANUNG DH21): whether the node uses the public Mainline
// DHT, and the first nodes it asks there. Part of config.go. mainline_node.go starts it with them.
// Same rules as js/src/config-mainline.ts and rust/src/config_mainline.rs.

import (
	"fmt"
	"slices"
	"strings"
	"unicode/utf8"
)

// MainlineBootstrap are the start contacts without "bootstrap": public ones, run by others.
var MainlineBootstrap = []string{"router.bittorrent.com:6881", "dht.transmissionbt.com:6881", "dht.libtorrent.org:25401"}

const (
	// MaxMainlineBootstrap: at most this many start contacts.
	MaxMainlineBootstrap = 8
	// AppKeyMin: fewer characters of appKey can be guessed (PLANUNG AK8).
	AppKeyMin = 20
)

// IsWeakAppKey: is appKey short enough to guess? Then the key in Mainline hides the node only from
// those who do not know its peer ID (DQ11). A long one that is public, e.g. in an app, is no better.
func IsWeakAppKey(appKey string) bool { return utf8.RuneCountInString(appKey) < AppKeyMin }

// MainlineConfig is the checked form of "mainline" in node.json, where it is false (default), true
// (all defaults) or an object without On; missing entries have their default.
type MainlineConfig struct {
	On bool `json:"on"`
	// Bootstrap: start contacts, host:port with a DNS name or an IPv4 address.
	Bootstrap []string `json:"bootstrap"`
	// Port: UDP port of the node; nil = any.
	Port *int `json:"port"`
}

// parseMainline reads "mainline": false, true or an object (DH21).
func parseMainline(v any, present bool, add func(path, code, msg string)) MainlineConfig {
	c := MainlineConfig{Bootstrap: slices.Clone(MainlineBootstrap)}
	if !present {
		return c
	}
	if on, ok := v.(bool); ok {
		c.On = on
		return c
	}
	m, isObject := v.(map[string]any)
	if !isObject {
		add("mainline", "type", "\"mainline\" must be true, false or an object")
		return c
	}
	for k := range m {
		if k != "bootstrap" && k != "port" {
			add("mainline."+k, "unknown", "unknown key \""+k+"\"")
		}
	}
	c.On = true
	if x := m["port"]; x != nil {
		if n, code := checkInt(x, 1, 65535); code != "" {
			add("mainline.port", code, "\"mainline.port\" must be null or an integer from 1 to 65535")
		} else {
			port := int(n)
			c.Port = &port
		}
	}
	if x, present := m["bootstrap"]; present {
		c.Bootstrap = mainlineBootstrapList(x, add)
	}
	return c
}

func mainlineBootstrapList(v any, add func(path, code, msg string)) []string {
	out := []string{}
	list, ok := v.([]any)
	if !ok {
		add("mainline.bootstrap", "type", "\"mainline.bootstrap\" must be a list")
		return out
	}
	for i, x := range list {
		path := fmt.Sprintf("mainline.bootstrap[%d]", i)
		switch s, isText := x.(string); {
		case !isText:
			add(path, "type", "entry must be a string")
		case !isHostPort(s):
			add(path, "format", "entry must be <host>:<port> with a DNS name or an IPv4 address")
		case slices.Contains(out, s):
			add(path, "duplicate", "start contact twice")
		default:
			out = append(out, s)
		}
	}
	if len(list) > MaxMainlineBootstrap {
		add("mainline.bootstrap", "range", fmt.Sprintf("at most %d start contacts", MaxMainlineBootstrap))
	}
	return out
}

// isHostPort: a start contact of the Mainline DHT, host:port with a DNS name or an IPv4 address.
func isHostPort(s string) bool {
	host, port, hasPort, ok := splitHostPort(s)
	return ok && !strings.HasPrefix(host, "[") && isURLHost(host) && hasPort && isURLPort(port)
}
