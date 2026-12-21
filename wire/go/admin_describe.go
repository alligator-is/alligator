package wire

// Beschreibungen und Schemas der Admin-API für $describe (SPEC 7.2, 11.1, PLANUNG 3b.4);
// gleich wie ADMIN_DESCRIBE in js/src/admin.ts (vectors/schema.json). Der Knoten prüft
// args vor dem Handler.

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

// AdminDescribe: Beschreibung jeder Admin-Methode nach Namen.
var AdminDescribe = map[string]map[string]any{
	"admin.status": {"desc": "Zustand des Knotens", "args": tupleS(), "result": sm{"t": "map"}},
	"admin.peers": {"desc": "Verbindungen; mit live folgen neue und beendete", "args": tupleS(sm{"t": "bool", "desc": "live"}),
		"item": sm{"t": "map"}, "result": sm{"t": "uint"}},
	"admin.log": {"desc": "Audit-Log ab since (Zeit in ms); mit live folgen neue Einträge",
		"args": tupleS(sm{"t": "uint", "desc": "since"}, sm{"t": "bool", "desc": "live"}), "item": sm{"t": "array"}, "result": sm{"t": "uint"}},
	"admin.roots.ls":     {"desc": "Roots aus node.json", "args": tupleS(), "result": sm{"t": "array", "items": sm{"t": "bytes"}}},
	"admin.roots.add":    {"desc": "Root hinzufügen", "args": tupleS(bytesS("root-id"), sm{"t": "bytes", "opt": true, "desc": "root-pq-key"}), "result": nullS},
	"admin.roots.remove": {"desc": "Root entfernen", "args": tupleS(bytesS("root-id")), "result": nullS},
	"admin.groups.ls": {"desc": "Gruppen mit Methoden und Präfixen", "args": tupleS(),
		"result": sm{"t": "array", "items": tupleS(sm{"t": "str"}, sm{"t": "array", "items": sm{"t": "str"}}, sm{"t": "array", "items": sm{"t": "str"}})}},
	"admin.groups.set":      {"desc": "Gruppe setzen (ersetzt sie ganz)", "args": tupleS(strS("name"), strsS("methoden"), strsS("präfixe")), "result": nullS},
	"admin.groups.remove":   {"desc": "Gruppe entfernen", "args": tupleS(strS("name")), "result": nullS},
	"admin.tokens.ls":       {"desc": "eigene Tokens (token-refs)", "args": tupleS(), "result": sm{"t": "array", "items": sm{"t": "bytes"}}},
	"admin.tokens.put":      {"desc": "eigenes Token in Textform hinzufügen", "args": tupleS(strS("token-text")), "result": sm{"t": "bytes"}},
	"admin.tokens.remove":   {"desc": "eigenes Token entfernen", "args": tupleS(bytesS("token-ref")), "result": nullS},
	"admin.revocations.put": {"desc": "Widerruf eintragen", "args": tupleS(bytesS("eintrag")), "result": nullS},
	"admin.privacy.export":  {"desc": "Auskunft: alles, was der Knoten zu dieser Peer-ID speichert", "args": tupleS(bytesS("peer-id")), "result": sm{"t": "map"}},
	"admin.privacy.delete":  {"desc": "Löschung: was gelöscht wurde und was bis zum Ende der Frist bleibt", "args": tupleS(bytesS("peer-id")), "result": sm{"t": "map"}},
	"admin.config.get":      {"desc": "Einstellungen aus node.json mit Standardwerten", "args": tupleS(), "result": sm{"t": "map"}},
	"admin.config.set": {"desc": "Einstellungen ändern; wirkt nach dem Neustart", "args": tupleS(sm{"t": "struct", "fields": sm{
		"mode":        sm{"t": "enum", "enum": []any{"open", "closed"}, "opt": true},
		"listen":      sm{"t": "array", "items": sm{"t": "str"}, "opt": true},
		"limits":      sm{"t": "map", "values": sm{"t": "uint"}, "opt": true},
		"metadata":    sm{"t": "uint", "opt": true},
		"adminRemote": sm{"t": "bool", "opt": true},
	}}), "result": nullS},
}
