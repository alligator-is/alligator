/**
 * Erzeugt vectors/config.json: Fälle für node.json und access.datalog (PLANUNG 3.2).
 * Go und Rust müssen dieselben Fehler (Pfad und Code) bzw. dieselbe vollständige
 * Konfiguration liefern.
 *
 *   node examples/config-vectors.ts ../vectors/config.json
 */
import { writeFileSync } from "node:fs";
import { accessCode, checkNodeConfig, createRoot, parseAccess, rootIdText } from "../src/main.ts";

const pq7 = rootIdText(createRoot(new Uint8Array(32).fill(7), "pq").rootId);
const pq9 = rootIdText(createRoot(new Uint8Array(32).fill(9), "pq").rootId);
const classic7 = rootIdText(createRoot(new Uint8Array(32).fill(7), "classic").rootId);
const min = { v: 1, seed: "node.seed", appKey: "mein-netz" };

const nodeCases: Array<[string, unknown]> = [
	["minimal", min],
	["vollständig", { ...min, profile: "pq", listen: ["/ip4/0.0.0.0/tcp/4100", "/ip6/::/tcp/4100", "/dns4/knoten.example.org/tcp/443"], roots: [pq7, pq9], mode: "open", access: "access.datalog", limits: { tokenSize: 8192, idleTimeoutS: 0, datalogTimeMs: 10 }, metadata: 0, local: "admin.sock", adminRemote: true, mdns: false, pkarr: ["https://relay.example.org", "http://127.0.0.1:6881/"], announce: ["/dns4/knoten.example.org/tcp/443", "/ip6/2001:db8::1/tcp/4100"] }],
	["classic mit beiden Arten von Roots", { ...min, profile: "classic", roots: [classic7, pq7] }],
	["Root in Großbuchstaben wird klein", { ...min, roots: [pq7.toUpperCase()] }],
	["1.0 und 1e3 sind ganze Zahlen", '{"v": 1.0, "seed": "node.seed", "appKey": "mein-netz", "limits": {"connections": 1e3, "handshakes": 6.4e1}}'],
	["access null", { ...min, access: null }],
	["IPv6 mit IPv4 am Ende", { ...min, listen: ["/ip6/::ffff:10.0.0.1/tcp/0", "/ip6/fe80:0:0:0:0:0:0:1/tcp/65535"] }],
	["kein Objekt", [1, 2]],
	["leeres Objekt", {}],
	["falsche Version", { ...min, v: 2 }],
	["Version als String", { ...min, v: "1" }],
	["unbekannte Schlüssel", { ...min, friends: [], limit: {} }],
	["leerer Seed-Pfad", { ...min, seed: "" }],
	["appKey leer", { ...min, appKey: "" }],
	["appKey zu lang", { ...min, appKey: "ä".repeat(129) }],
	["falsches Profil", { ...min, profile: "PQ" }],
	["falscher Modus", { ...min, mode: "offen" }],
	["listen kein Array", { ...min, listen: "/ip4/0.0.0.0/tcp/1" }],
	["announce null", { ...min, announce: null }],
	["announce leer", { ...min, announce: [] }],
	["announce kein Array", { ...min, announce: "/ip4/1.2.3.4/tcp/1" }],
	["announce schlecht und doppelt", { ...min, announce: ["/ip4/1.2.3.4/tcp/1", "/ip4/1.2.3.4/tcp/1", "/ip4/1.2.3/tcp/1", 7, "/unix/tmp/x.sock"] }],
	["announce zu viele", { ...min, announce: Array.from({ length: 17 }, (_, i) => `/ip4/1.2.3.4/tcp/${i + 1}`) }],
	["schlechte Adressen", { ...min, listen: ["/ip4/1.2.3/tcp/1", "/ip4/01.2.3.4/tcp/1", "/ip4/1.2.3.4/tcp/65536", "/ip4/1.2.3.4/udp/1", "/ip6/fe80::1%eth0/tcp/1", "/ip6/1::2::3/tcp/1", "/dns/-x.example/tcp/1", "/ip4/1.2.3.4/tcp/01", "ip4/1.2.3.4/tcp/1", 4100] }],
	["Roots: kaputt, doppelt, classic im Profil pq", { ...min, roots: ["bxyz", pq7, pq7, classic7, "b" + "a".repeat(55)] }],
	["Grenzen falsch", { ...min, limits: { tokenSize: 100, tokenBlocks: 2.5, datalogTimeMs: "5", unbekannt: 1, connections: true, idleTimeoutS: -1 } }],
	["limits kein Objekt", { ...min, limits: [] }],
	["access falscher Typ und leer", { ...min, access: 5 }],
	["access leer", { ...min, access: "" }],
	["adminRemote kein bool", { ...min, adminRemote: "ja" }],
	["mdns kein bool", { ...min, mdns: 1 }],
	["pkarr keine Liste", { ...min, pkarr: true }],
	["pkarr keine URL", { ...min, pkarr: ["ftp://relay.example.org", "relay.example.org", "http://", "http:///pfad", "https://a b", "https://relay.example.org/?x", 7] }],
	["pkarr doppelt", { ...min, pkarr: ["https://relay.example.org", "https://relay.example.org"] }],
	["pkarr zu viele", { ...min, pkarr: Array.from({ length: 9 }, (_, i) => `https://r${i}.example.org`) }],
	["pkarr in Stufe 2", { ...min, metadata: 2, pkarr: ["https://relay.example.org"] }],
	["pkarr leer in Stufe 2", { ...min, metadata: 2, pkarr: [] }],
	["metadata 0", { ...min, metadata: 0 }],
	["metadata zu groß", { ...min, metadata: 3 }],
	["metadata keine ganze Zahl", { ...min, metadata: 1.5 }],
	["metadata als String", { ...min, metadata: "1" }],
	["local abgeschaltet", { ...min, local: false }],
	["local null", { ...min, local: null }],
	["local true", { ...min, local: true }],
	["local leer", { ...min, local: "" }],
	["local als Zahl", { ...min, local: 4100 }],
];

const accessCases: Array<[string, string]> = [
	["leer", ""],
	["Beispiel aus SPEC 8.9", 'group_prefix("admins", "kontakte.");\ngroup_right("admins", "lb.addrs");\n'],
	["Kommentare und Leerraum", '// Admins\r\n  group_right ( "admins" ,"echo" ) ; // Echo\n\n\tgroup_prefix("alle", "");'],
	["Schrägstrich und Doppelpunkt im Namen", 'group_right("ops", "a/b:c-d_e.f");'],
	["anderer Fact", 'right("echo");'],
	["Regel", 'group_right($g, "x") <- group($g);'],
	["Semikolon fehlt", 'group_right("a", "b")\ngroup_right("c", "d");'],
	["Anführungszeichen im Namen", 'group_right("a", "b\\"c");'],
	["Umlaut im Namen", 'group_right("a", "grüße");'],
	["leere Gruppe", 'group_right("", "b");'],
	["leere Methode", '\n\ngroup_right("a", "");'],
	["String nicht abgeschlossen", 'group_right("a, "b");\n'],
	["Kommentar mit /*", '/* nein */ group_right("a", "b");'],
	["drei Argumente", 'group_prefix("a", "b", "c");'],
];

const out = {
	comment: [
		"Konfiguration eines Knotens (PLANUNG 3.2).",
		"node: input ist der Inhalt von node.json (oder json: der Text der Datei); erwartet ist entweder config (vollständig, mit Standardwerten)",
		"oder issues: [pfad, code], sortiert nach Pfad. Codes: missing, type, range, format, unknown, duplicate, profile.",
		"access: input ist der Text von access.datalog; erwartet ist facts [art, gruppe, wert] und code (kanonisch)",
		"oder error_line (Zeile des ersten Fehlers, ab 1).",
		"Erzeugt mit node examples/config-vectors.ts.",
	],
	node: nodeCases.map(([name, given]) => {
		// Ein String ist der Text der Datei (für Zahlen wie 1e3, die JSON.stringify umschreibt).
		const json = typeof given === "string" ? given : undefined;
		const input = json === undefined ? given : JSON.parse(json);
		const r = checkNodeConfig(input);
		const head = json === undefined ? { name, input } : { name, json };
		return r.config ? { ...head, config: r.config } : { ...head, issues: r.issues.map((x) => [x.path, x.code]) };
	}),
	access: accessCases.map(([name, input]) => {
		try {
			const facts = parseAccess(input);
			return { name, input, facts: facts.map((f) => [f.kind, f.group, f.value]), code: accessCode(facts) };
		} catch (e) {
			return { name, input, error_line: (e as { line: number }).line };
		}
	}),
};
writeFileSync(process.argv[2] ?? "../vectors/config.json", JSON.stringify(out, null, 2) + "\n");
console.log(`config.json: ${nodeCases.length} Konfigurationen, ${accessCases.length} access-Texte`);
