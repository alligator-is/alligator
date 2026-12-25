package alligator

// "forward" in node.json (SPEC 11.4, 12.6, PLANUNG PW1): names of the TCP targets that peers with
// the right reach through this node. Same rules as js/src/config-check.ts and
// rust/src/config_forward.rs.

import "fmt"

// MaxForwardTargets: at most this many targets in "forward" (12.6).
const MaxForwardTargets = 32

// parseForward reads "forward": name → "host:port". Two names may mean the same target.
func parseForward(v any, present bool, add func(path, code, msg string)) map[string]string {
	out := map[string]string{}
	if !present {
		return out
	}
	m, ok := v.(map[string]any)
	if !ok {
		add("forward", "type", "\"forward\" must be an object")
		return out
	}
	for name, x := range m {
		path := "forward." + name
		s, text := x.(string)
		switch {
		case !peerName.MatchString(name):
			add(path, "format", "a name has 1 to 64 characters A–Z a–z 0–9 - _ .")
		case !text:
			add(path, "type", "must be a target host:port")
		case !isForwardTarget(s):
			add(path, "format", "not a target: host:port with a DNS name, an IPv4 address or [IPv6]")
		default:
			out[name] = s
		}
	}
	if len(m) > MaxForwardTargets {
		add("forward", "range", fmt.Sprintf("at most %d targets", MaxForwardTargets))
	}
	return out
}

// isForwardTarget: host:port with a DNS name, an IPv4 address or [IPv6].
func isForwardTarget(s string) bool {
	host, port, hasPort, ok := splitHostPort(s)
	return ok && isURLHost(host) && hasPort && isURLPort(port)
}
