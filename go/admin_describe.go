package alligator

// Descriptions and schemas of the admin API for $describe (SPEC 7.2, 11.1, PLANUNG 3b.4);
// same as ADMIN_DESCRIBE in js/src/admin.ts (vectors/schema.json). The node checks
// args before the handler.

type sm = map[string]any

func bytesS(desc string) sm { return sm{"t": "bytes", "desc": desc} }
func strS(desc string) sm   { return sm{"t": "str", "desc": desc} }
func strsS(desc string) sm  { return sm{"t": "array", "items": sm{"t": "str"}, "desc": desc} }
func tupleS(elems ...any) sm {
	if elems == nil {
		elems = []any{}
	}
	return sm{"t": "tuple", "elems": elems}
}

var nullS = sm{"t": "null"}

// AdminDescribe: description of each admin method by name.
var AdminDescribe = map[string]map[string]any{
	"admin.status": {"desc": "node state", "args": tupleS(), "result": sm{"t": "map"}},
	"admin.peers": {"desc": "connections; with live, new and ended ones follow", "args": tupleS(sm{"t": "bool", "desc": "live"}),
		"item": sm{"t": "map"}, "result": sm{"t": "uint"}},
	"admin.log": {"desc": "audit log from since (time in ms); with live, new entries follow",
		"args": tupleS(sm{"t": "uint", "desc": "since"}, sm{"t": "bool", "desc": "live"}), "item": sm{"t": "array"}, "result": sm{"t": "uint"}},
	"admin.roots.ls":     {"desc": "roots from node.json", "args": tupleS(), "result": sm{"t": "array", "items": sm{"t": "bytes"}}},
	"admin.roots.add": {"desc": "add a root; a scope only for a new root", "args": tupleS(bytesS("root-id"),
		sm{"t": "union", "elems": []any{sm{"t": "bytes"}, sm{"t": "null"}}, "opt": true, "desc": "root-pq-key"}, scopeOrNull(true)), "result": nullS},
	"admin.roots.info":   {"desc": "roots from node.json with their scopes", "args": tupleS(), "result": sm{"t": "array", "items": sm{"t": "map"}}},
	"admin.roots.scope":  {"desc": "set the scope of a root; null = unrestricted", "args": tupleS(bytesS("root-id"), scopeOrNull(false)), "result": nullS},
	"admin.roots.remove": {"desc": "remove a root", "args": tupleS(bytesS("root-id")), "result": nullS},
	"admin.groups.ls": {"desc": "groups with methods and prefixes", "args": tupleS(),
		"result": sm{"t": "array", "items": tupleS(sm{"t": "str"}, sm{"t": "array", "items": sm{"t": "str"}}, sm{"t": "array", "items": sm{"t": "str"}})}},
	"admin.groups.set":      {"desc": "set a group (replaces it completely)", "args": tupleS(strS("name"), strsS("methods"), strsS("prefixes")), "result": nullS},
	"admin.groups.remove":   {"desc": "remove a group", "args": tupleS(strS("name")), "result": nullS},
	"admin.tokens.ls":       {"desc": "own tokens (token-refs)", "args": tupleS(), "result": sm{"t": "array", "items": sm{"t": "bytes"}}},
	"admin.tokens.put":      {"desc": "add an own token in text form", "args": tupleS(strS("token-text")), "result": sm{"t": "bytes"}},
	"admin.tokens.remove":   {"desc": "remove an own token", "args": tupleS(bytesS("token-ref")), "result": nullS},
	"admin.revocations.put": {"desc": "add a revocation", "args": tupleS(bytesS("entry")), "result": nullS},
	"admin.privacy.export":  {"desc": "export: everything the node stores about this peer ID", "args": tupleS(bytesS("peer-id")), "result": sm{"t": "map"}},
	"admin.privacy.delete":  {"desc": "deletion: what was deleted and what is retained until the end of the period", "args": tupleS(bytesS("peer-id")), "result": sm{"t": "map"}},
	"admin.config.get":      {"desc": "settings from node.json with defaults", "args": tupleS(), "result": sm{"t": "map"}},
	"admin.config.set": {"desc": "change settings; takes effect after restart", "args": tupleS(sm{"t": "struct", "fields": sm{
		"mode":            sm{"t": "enum", "enum": []any{"open", "closed"}, "opt": true},
		"listen":          sm{"t": "array", "items": sm{"t": "str"}, "opt": true},
		"limits":          sm{"t": "map", "values": sm{"t": "uint"}, "opt": true},
		"metadata":        sm{"t": "uint", "opt": true},
		"adminRemote":     sm{"t": "bool", "opt": true},
		"trustGroupsFrom": sm{"t": "union", "elems": []any{sm{"t": "array", "items": sm{"t": "str"}}, sm{"t": "null"}}, "opt": true},
	}}), "result": nullS},
}

// scopeOrNull: schema of a scope of a root (PLANUNG BR1, BR10) or null = unrestricted.
func scopeOrNull(opt bool) sm {
	names := sm{"t": "array", "items": sm{"t": "str"}, "opt": true}
	s := sm{"t": "union", "elems": []any{sm{"t": "struct", "fields": sm{"prefixes": names, "groups": names}}, sm{"t": "null"}}, "desc": "scope"}
	if opt {
		s["opt"] = true
	}
	return s
}
