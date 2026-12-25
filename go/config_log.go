package alligator

// "log" in node.json (SPEC 11.4, 14.3, PLANUNG LF1, LF10): how long the audit log keeps its entries
// and the whole IP addresses in them, and whether it also has every access. Part of config.go; node.go starts the log with it. Same rules as
// js/src/config-log.ts and rust/src/config_log.rs.

import "fmt"

const (
	// LogKeepDays: days an entry of the audit log stays without keepDays.
	LogKeepDays = 30
	// LogIPDays: days the IP addresses in the audit log stay whole without ipDays.
	LogIPDays = 7
	// MaxLogDays: at most this many days for both.
	MaxLogDays = 730
)

// LogConfig is the checked form of "log" in node.json; missing entries have their default.
type LogConfig struct {
	// KeepDays: days an entry stays, 1 to 730.
	KeepDays int `json:"keepDays"`
	// IPDays: days until the IP address of an entry is truncated, at most KeepDays; 0 = truncated
	// already when written. Default 7, or KeepDays if that is less.
	IPDays int `json:"ipDays"`
	// Access: also write down every admitted connection and accepted call (9.3); default false.
	Access bool `json:"access"`
}

// parseLog reads "log": an object, every entry optional (LF1).
func parseLog(v any, present bool, add func(path, code, msg string)) LogConfig {
	c := LogConfig{KeepDays: LogKeepDays, IPDays: LogIPDays}
	if !present {
		return c
	}
	m, isObject := v.(map[string]any)
	if !isObject {
		add("log", "type", "\"log\" must be an object")
		return c
	}
	for k := range m {
		if k != "keepDays" && k != "ipDays" && k != "access" {
			add("log."+k, "unknown", "unknown key \""+k+"\"")
		}
	}
	if x, present := m["access"]; present {
		on, isBool := x.(bool)
		if !isBool {
			add("log.access", "type", "\"log.access\" must be true or false")
		}
		c.Access = on
	}
	days := func(key string, lo int64, to *int) bool {
		x, present := m[key]
		if !present {
			return true
		}
		n, code := checkInt(x, lo, MaxLogDays)
		if code != "" {
			add("log."+key, code, fmt.Sprintf("\"log.%s\" must be an integer from %d to %d", key, lo, MaxLogDays))
			return false
		}
		*to = int(n)
		return true
	}
	keepOK, ipOK := days("keepDays", 1, &c.KeepDays), days("ipDays", 0, &c.IPDays)
	if _, present := m["ipDays"]; !present {
		c.IPDays = min(LogIPDays, c.KeepDays)
	} else if keepOK && ipOK && c.IPDays > c.KeepDays {
		add("log.ipDays", "conflict", "\"log.ipDays\" must not be larger than \"log.keepDays\"")
	}
	return c
}

func logValue(c LogConfig) map[string]any {
	return map[string]any{"keepDays": uint64(c.KeepDays), "ipDays": uint64(c.IPDays), "access": c.Access}
}
