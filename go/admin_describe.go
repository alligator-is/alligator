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

func structS(fields sm) sm { return sm{"t": "struct", "fields": fields} }
func arrayS(items sm) sm   { return sm{"t": "array", "items": items} }

// privacyExportS and privacyDeleteS: results of admin.privacy.* (13.4, Appendix C).
var (
	privacyExportS = func() sm {
		str, uint, bytes := sm{"t": "str"}, sm{"t": "uint"}, sm{"t": "bytes"}
		return structS(sm{
			"peer-id":     bytes,
			"tokens":      arrayS(arrayS(bytes)),
			"log":         arrayS(sm{"t": "array"}),
			"log-total":   uint,
			"connections": arrayS(sm{"t": "map"}),
			"keys":        arrayS(bytes),
			"invites":     arrayS(structS(sm{"id": str, "label": sm{"t": "union", "elems": []any{str, nullS}}, "time": uint, "until": uint, "groups": sm{"t": "array", "items": str, "opt": true}})),
			"devices":     arrayS(structS(sm{"root": bytes, "lost": sm{"t": "bool"}})),
			"reports":     arrayS(structS(sm{"to": bytes, "about": bytes, "kind": sm{"t": "enum", "enum": []any{"revoke", "lost", "gone"}}})),
			"from": arrayS(structS(sm{"ref": bytes, "peer": bytes, "time": uint, "devices": arrayS(bytes), "lost": arrayS(bytes), "key": sm{"t": "bool"},
				"inviter": sm{"t": "bytes", "opt": true}, "back": sm{"t": "str", "opt": true}})),
			"config":   arrayS(structS(sm{"path": str, "value": str})),
			"records":  arrayS(structS(sm{"addresses": arrayS(str), "time": uint, "until": uint})),
			"attempts": arrayS(structS(sm{"dial": uint, "punch": uint, "addresses": arrayS(str), "tcp-until": sm{"t": "uint", "opt": true}})),
			"renewals": arrayS(structS(sm{"out": sm{"t": "union", "elems": []any{sm{"t": "bool"}, nullS}},
				"time": uintOrNull, "waiting": uintOrNull, "signed": arrayS(uint), "passed": arrayS(uint)})),
			"revocations": uint,
			"dht":         sm{"t": "array", "items": structS(sm{"address": str, "seen": uint}), "opt": true},
			"dht-verify":  sm{"t": "array", "items": structS(sm{"until": sm{"t": "union", "elems": []any{uint, nullS}}, "failed": arrayS(str)}), "opt": true},
		})
	}()
	privacyDeleteS = func() sm {
		uint := sm{"t": "uint"}
		return structS(sm{
			"deleted": structS(sm{"tokens": uint, "keys": uint, "invites": uint, "records": uint, "attempts": uint, "dht": sm{"t": "uint", "opt": true}}),
			"retained": structS(sm{"log": uint, "log-until": sm{"t": "union", "elems": []any{uint, nullS}}, "revocations": uint, "connections": uint,
				"devices": uint, "reports": uint, "from": uint, "config": uint, "renewals": uint}),
		})
	}()
)

var uintOrNull = sm{"t": "union", "elems": []any{sm{"t": "uint"}, sm{"t": "null"}}}

// AdminDescribe: description of each admin method by name.
var AdminDescribe = map[string]map[string]any{
	"admin.status": {"desc": "node state", "args": tupleS(), "result": sm{"t": "map"}},
	"admin.peers": {"desc": "connections; with live, new and ended ones follow", "args": tupleS(sm{"t": "bool", "desc": "live"}),
		"item": sm{"t": "map"}, "result": sm{"t": "uint"}},
	"admin.log": {"desc": "audit log from since (time in ms); with live, new entries follow",
		"args": tupleS(sm{"t": "uint", "desc": "since"}, sm{"t": "bool", "desc": "live"}), "item": sm{"t": "array"}, "result": sm{"t": "uint"}},
	"admin.roots.ls": {"desc": "roots from node.json", "args": tupleS(), "result": sm{"t": "array", "items": sm{"t": "bytes"}}},
	"admin.roots.add": {"desc": "add a root; a scope only for a new root", "args": tupleS(bytesS("root-id"),
		sm{"t": "union", "elems": []any{sm{"t": "bytes"}, sm{"t": "null"}}, "opt": true, "desc": "root-pq-key"}, scopeOrNull(true)), "result": nullS},
	"admin.roots.info":   {"desc": "roots from node.json with their scopes", "args": tupleS(), "result": sm{"t": "array", "items": sm{"t": "map"}}},
	"admin.roots.scope":  {"desc": "set the scope of a root; null = unrestricted", "args": tupleS(bytesS("root-id"), scopeOrNull(false)), "result": nullS},
	"admin.roots.remove": {"desc": "remove a root", "args": tupleS(bytesS("root-id")), "result": nullS},
	"admin.groups.ls": {"desc": "groups with methods and prefixes", "args": tupleS(),
		"result": sm{"t": "array", "items": tupleS(sm{"t": "str"}, sm{"t": "array", "items": sm{"t": "str"}}, sm{"t": "array", "items": sm{"t": "str"}})}},
	"admin.groups.set":    {"desc": "set a group (replaces it completely)", "args": tupleS(strS("name"), strsS("methods"), strsS("prefixes")), "result": nullS},
	"admin.groups.remove": {"desc": "remove a group", "args": tupleS(strS("name")), "result": nullS},
	"admin.tokens.ls":     {"desc": "own tokens (token-refs)", "args": tupleS(), "result": sm{"t": "array", "items": sm{"t": "bytes"}}},
	"admin.tokens.put": {"desc": "add an own token in text form; with root-id also of a root this node does not trust",
		"args": tupleS(strS("token-text"), sm{"t": "bytes", "opt": true, "desc": "root-id"}), "result": sm{"t": "bytes"}},
	"admin.tokens.remove":   {"desc": "remove an own token", "args": tupleS(bytesS("token-ref")), "result": nullS},
	"admin.revocations.put": {"desc": "add a revocation", "args": tupleS(bytesS("entry")), "result": nullS},
	"admin.privacy.export":  {"desc": "export: everything the node stores about this peer ID", "args": tupleS(bytesS("peer-id")), "result": privacyExportS},
	"admin.privacy.log": {"desc": "audit log entries of this peer ID, oldest first", "args": tupleS(bytesS("peer-id")),
		"item": sm{"t": "array"}, "result": sm{"t": "uint"}},
	"admin.privacy.delete": {"desc": "deletion: what was deleted, and how much stays until the end of the period or in the operator's settings", "args": tupleS(bytesS("peer-id")), "result": privacyDeleteS},
	"admin.config.get":     {"desc": "settings from node.json with defaults", "args": tupleS(), "result": sm{"t": "map"}},
	"admin.dht.lookup": {"desc": "look for the address record of a peer in the DHT, only there", "args": tupleS(bytesS("peer-id")),
		"result": sm{"t": "union", "elems": []any{sm{"t": "bytes"}, sm{"t": "null"}}}},
	"admin.invites.ls": {"desc": "invitations with redemptions, never the code", "args": tupleS(), "result": sm{"t": "array", "items": sm{"t": "map"}}},
	"admin.invites.create": {"desc": "create an invitation; the code is only in the text", "args": tupleS(sm{"t": "struct", "fields": sm{
		"groups":   sm{"t": "array", "items": sm{"t": "str"}, "min": 1, "max": MaxInviteGroups},
		"uses":     sm{"t": "uint", "min": 1, "max": MaxInviteUses, "opt": true},
		"expiresS": sm{"t": "uint", "min": MinInviteExpiresS, "max": MaxInviteExpiresS, "opt": true},
		"validS":   sm{"t": "uint", "min": MinInviteValidS, "max": MaxInviteValidS, "opt": true},
		"confirm":  sm{"t": "bool", "opt": true},
		"mutual":   sm{"t": "bool", "opt": true},
		"device":   sm{"t": "bool", "opt": true},
		"net":      sm{"t": "bool", "opt": true},
		"anywhere": sm{"t": "bool", "opt": true},
		"label":    sm{"t": "str", "max": MaxInviteLabel, "opt": true},
	}, "desc": "invitation"}),
		"result": sm{"t": "struct", "fields": sm{"id": sm{"t": "str"}, "text": sm{"t": "str"}, "expires": sm{"t": "uint"}, "omitted": sm{"t": "array", "items": sm{"t": "str"}, "opt": true}}}},
	"admin.invites.remove": {"desc": "remove an open invitation", "args": tupleS(strS("id")), "result": nullS},
	"admin.invites.close":  {"desc": "close an invitation: nobody redeems it any more, the tokens stay valid", "args": tupleS(strS("id")), "result": nullS},
	"admin.invites.regroup": {"desc": "give one peer of an invitation other groups; if one is taken away, its tokens so far are revoked and the invitation is closed",
		"args": tupleS(strS("id"), bytesS("peer-id"), sm{"t": "array", "items": sm{"t": "str"}, "min": 1, "max": MaxInviteGroups, "desc": "groups"}), "result": sm{"t": "uint"}},
	"admin.invites.revoke": {"desc": "revoke the tokens of an invitation, of all or one peer, and close it",
		"args": tupleS(strS("id"), sm{"t": "bytes", "opt": true, "desc": "peer-id"}), "result": sm{"t": "uint"}},
	"admin.invites.accept": {"desc": "redeem an invitation of another node; the token goes to held/",
		"args": tupleS(strS("invite-text"), sm{"t": "union", "elems": []any{sm{"t": "array", "items": sm{"t": "str"}, "max": MaxInviteGroups}, nullS}, "opt": true, "desc": "back-groups"},
			sm{"t": "bool", "opt": true, "desc": "device"}, sm{"t": "bool", "opt": true, "desc": "follow"}),
		"result": sm{"t": "struct", "fields": sm{"peer": sm{"t": "bytes"}, "root": sm{"t": "bytes"}, "ref": sm{"t": "bytes"}, "back": sm{"t": "bool"}, "device": sm{"t": "bool"}}}},
	"admin.invites.pending": {"desc": "redemptions waiting for confirmation; with live, new and ended ones follow", "args": tupleS(sm{"t": "bool", "desc": "live"}),
		"item": sm{"t": "map"}, "result": sm{"t": "uint"}},
	"admin.invites.confirm": {"desc": "confirm or decline a waiting redemption", "args": tupleS(strS("id"), sm{"t": "bytes", "desc": "peer-id"}, sm{"t": "bool", "desc": "ok"}), "result": nullS},
	"admin.invites.root":    {"desc": "invitation root for other nodes", "args": tupleS(), "result": tupleS(sm{"t": "bytes", "desc": "root-id"}, sm{"t": "bytes", "opt": true, "desc": "root-pq-key"})},
	"admin.invites.lost": {"desc": "report an own device lost: its root goes, its tokens are revoked, the other devices and the contacts are told, the network gets a new key",
		"args": tupleS(sm{"t": "bytes", "desc": "peer-id"}), "result": sm{"t": "struct", "fields": sm{"revoked": sm{"t": "uint"}, "waiting": sm{"t": "uint"}, "renewed": sm{"t": "bool"}}}},
	"admin.invites.devices": {"desc": "own devices", "args": tupleS(),
		"result": sm{"t": "array", "items": sm{"t": "struct", "fields": sm{"peer": sm{"t": "bytes"}, "root": sm{"t": "bytes"}, "lost": sm{"t": "bool"}, "waiting": sm{"t": "uint"}}}}},
	"admin.key.status": {"desc": "network key: who renews it, since when it applies, who is excluded; never the key itself", "args": tupleS(),
		"result": sm{"t": "struct", "fields": sm{
			"role":    sm{"t": "enum", "enum": []any{"leads", "follows", "right", "alone"}},
			"since":   sm{"t": "uint"},
			"next":    uintOrNull,
			"old":     uintOrNull,
			"out":     sm{"t": "array", "items": sm{"t": "struct", "fields": sm{"peer": sm{"t": "union", "elems": []any{sm{"t": "bytes"}, sm{"t": "null"}}}, "time": sm{"t": "uint"}}}},
			"waiting": sm{"t": "array", "items": sm{"t": "struct", "fields": sm{"peer": sm{"t": "bytes"}, "time": sm{"t": "uint"}}}},
			"renews":  uintOrNull,
			"future":  sm{"t": "uint", "opt": true, "desc": "the last renewal is from the future: a clock is wrong, and until then no other one is possible"},
		}}},
	"admin.key.renew": {"desc": "renew the network key; excluded peers do not get the new one and no connection any more", "args": tupleS(sm{"t": "struct", "opt": true, "fields": sm{
		"fast":  sm{"t": "bool", "opt": true, "desc": "takes over after 1 hour, not 7 days"},
		"later": sm{"t": "bool", "opt": true, "desc": "no second new key within 7 days: exclusions wait until then"},
		"out":   sm{"t": "array", "items": sm{"t": "bytes"}, "opt": true, "desc": "peer IDs to exclude"},
		"back":  sm{"t": "array", "items": sm{"t": "bytes"}, "opt": true, "desc": "peer IDs to admit again"},
	}}), "result": sm{"t": "struct", "fields": sm{
		"from": uintOrNull,
		"also": sm{"t": "array", "items": sm{"t": "bytes"}, "desc": "other known devices of the excluded peers: they stay unless they are excluded too"},
	}}},
	"admin.config.set": {"desc": "change settings; takes effect after restart", "args": tupleS(sm{"t": "struct", "fields": sm{
		"mode":            sm{"t": "enum", "enum": []any{"open", "closed"}, "opt": true},
		"listen":          sm{"t": "array", "items": sm{"t": "str"}, "opt": true},
		"limits":          sm{"t": "map", "values": sm{"t": "uint"}, "opt": true},
		"metadata":        sm{"t": "uint", "opt": true},
		"adminRemote":     sm{"t": "bool", "opt": true},
		"trustGroupsFrom": sm{"t": "union", "elems": []any{sm{"t": "array", "items": sm{"t": "str"}}, sm{"t": "null"}}, "opt": true},
		"invite":          sm{"t": "map", "opt": true},
		"log":             sm{"t": "map", "opt": true},
	}}), "result": nullS},
}

// scopeOrNull: schema of a scope of a root (PLANUNG BR1, BR10) or null = unrestricted.
func scopeOrNull(opt bool) sm {
	names := sm{"t": "array", "items": sm{"t": "str"}, "opt": true}
	s := sm{"t": "union", "elems": []any{sm{"t": "struct", "fields": sm{"prefixes": names, "groups": names, "maxDays": sm{"t": "uint", "min": 1, "max": MaxScopeDays, "opt": true}}}, sm{"t": "null"}}, "desc": "scope"}
	if opt {
		s["opt"] = true
	}
	return s
}
