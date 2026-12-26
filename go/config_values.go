package alligator

// Checks of single values in node.json: relay URLs, names, listen addresses, origins,
// proxies, integers, and the start summary. Part of config.go.

import (
	"encoding/json"
	"fmt"
	"math"
	"net"
	"regexp"
	"strings"
)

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

// namePattern: names according to SPEC 8.3, only ASCII letters, digits and _ . : / -.
var namePattern = regexp.MustCompile(`^[A-Za-z0-9_.:/-]{0,128}$`)

// isRightName: names a right can grant, those of namePattern and the built-in method
// $lookup, whose foreign records need the right "$lookup" (SPEC 7.1; finding of 4f.3).
func isRightName(s string) bool {
	return s == "$lookup" || namePattern.MatchString(s)
}

// IsListenAddr checks multiaddr text for listening: /ip4|ip6|dns|dns4|dns6/<host>/tcp/<port>,
// optionally followed by /ws or /tls/ws and /http-path/<p>, or …/udp/<port>/quic-v1 (the same rules as
// ParseMultiaddr, SPEC 2, 3.1, 3.2).
func IsListenAddr(s string) bool {
	b, err := ParseMultiaddr(s)
	if err != nil {
		return false
	}
	return isNetAddr(b)
}

// isQUICListen says whether an address from listen is a QUIC address (3.2).
func isQUICListen(s string) bool {
	b, err := ParseMultiaddr(s)
	return err == nil && isQUICAddr(b)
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
