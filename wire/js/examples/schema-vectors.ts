/**
 * Erzeugt vectors/schema.json: Prüfung von Werten gegen Schemas (SPEC 7.2, 9.3, PLANUNG
 * 3b.4) und die Beschreibungen der Admin-API. Go und Rust müssen denselben ersten Verstoß
 * (Pfad und Grund) melden und dieselben Beschreibungen liefern.
 *
 *   node examples/schema-vectors.ts ../vectors/schema.json
 */
import { writeFileSync } from "node:fs";
import { ADMIN_DESCRIBE, checkSchema, createIdentity, encodeValue, schemaMessage, toHex, type Value } from "../src/main.ts";

const peer = createIdentity(new Uint8Array(32).fill(1), "classic").peerId;
const peerPq = createIdentity(new Uint8Array(32).fill(1), "pq").peerId;
const badPeer = peer.slice();
badPeer[0] = 0x00;
const bytes = (n: number) => new Uint8Array(n).fill(0xab);

const cases: Array<[string, Value, Value]> = [
	["str", { t: "str" }, "abc"],
	["str statt bytes", { t: "str" }, bytes(3)],
	["str min in UTF-8-Bytes", { t: "str", min: 3 }, "ä"],
	["str max in UTF-8-Bytes", { t: "str", max: 3 }, "äö"],
	["str genau max", { t: "str", max: 4 }, "äö"],
	["bytes", { t: "bytes", min: 2, max: 4 }, bytes(4)],
	["bytes zu lang", { t: "bytes", max: 4 }, bytes(5)],
	["bytes statt str", { t: "bytes" }, "ab"],
	["int negativ", { t: "int", min: -5 }, -5],
	["int zu klein", { t: "int", min: -5 }, -6],
	["int statt float", { t: "int" }, 1.5],
	["int groß", { t: "int", min: 0 }, 18446744073709551615n],
	["int am Rand von i64 unter min", { t: "int", min: -5 }, -9223372036854775808n],
	["uint", { t: "uint" }, 0],
	["uint negativ", { t: "uint" }, -1],
	["uint groß über max", { t: "uint", max: 1000 }, 18446744073709551615n],
	["float nimmt Ganzzahl", { t: "float", min: 0.5, max: 2 }, 2],
	["float", { t: "float" }, 1.25],
	["float zu groß", { t: "float", max: 1 }, 1.5],
	["-0 ist float, nicht int", { t: "int" }, -0],
	["bool", { t: "bool" }, false],
	["bool statt null", { t: "bool" }, null],
	["null", { t: "null" }, null],
	["any", { t: "any" }, [1, "x", null]],
	["unbekannter Typ", { t: "zahl" }, 1],
	["array mit items", { t: "array", items: { t: "uint" }, max: 3 }, [1, 2, 3]],
	["array: erstes falsches Element", { t: "array", items: { t: "uint" } }, [1, "a", -1]],
	["array zu lang vor den Elementen", { t: "array", items: { t: "uint" }, max: 2 }, ["a", "b", "c"]],
	["array statt map", { t: "array" }, { a: 1 }],
	["tuple", { t: "tuple", elems: [{ t: "str" }, { t: "uint" }] }, ["a", 1]],
	["tuple: Element fehlt", { t: "tuple", elems: [{ t: "str" }, { t: "uint" }] }, ["a"]],
	["tuple: optionales Element fehlt", { t: "tuple", elems: [{ t: "str" }, { t: "uint", opt: true }] }, ["a"]],
	["tuple: Element zu viel", { t: "tuple", elems: [{ t: "str" }] }, ["a", 1]],
	["tuple: falscher Typ vor fehlendem", { t: "tuple", elems: [{ t: "str" }, { t: "uint" }] }, [1]],
	["leeres tuple", { t: "tuple", elems: [] }, []],
	["leeres tuple mit Argument", { t: "tuple", elems: [] }, [true]],
	["map mit values", { t: "map", values: { t: "uint" } }, { b: 1, a: 2 }],
	["map: Reihenfolge nach W5 (kurz vor lang)", { t: "map", values: { t: "uint" } }, { aa: "x", b: "y" }],
	["map mit Ganzzahl-Schlüsseln", { t: "map", values: { t: "str" } }, new Map<string | number, Value>([[1, "a"], [-1, 2], ["x", 3]])],
	["map zu groß", { t: "map", max: 1 }, { a: 1, b: 2 }],
	["struct", { t: "struct", fields: { name: { t: "str" }, n: { t: "uint", opt: true } } }, { name: "x" }],
	["struct: Pflichtfeld fehlt", { t: "struct", fields: { name: { t: "str" }, n: { t: "uint", opt: true } } }, { n: 1 }],
	["struct: unbekanntes Feld vor fehlendem", { t: "struct", fields: { name: { t: "str" } } }, { x: 1 }],
	["struct: fehlendes Feld vor unbekanntem", { t: "struct", fields: { a: { t: "str" } } }, { bb: 1 }],
	["struct: falscher Wert", { t: "struct", fields: { a: { t: "str" }, b: { t: "bool" } } }, { a: "x", b: 1 }],
	["struct mit Ganzzahl-Schlüssel", { t: "struct", fields: {} }, new Map<string | number, Value>([[1, "a"]])],
	["struct verschachtelt", { t: "struct", fields: { limits: { t: "map", values: { t: "uint" } } } }, { limits: { a: 1, connections: "viele" } }],
	["enum", { t: "enum", enum: ["open", "closed"] }, "closed"],
	["enum: anderer Wert", { t: "enum", enum: ["open", "closed"] }, "offen"],
	["enum mit Zahlen", { t: "enum", enum: [1, 2, 3] }, 2],
	["enum zusätzlich zum Typ", { t: "str", enum: ["a"], max: 0 }, "a"],
	["peer-id classic", { t: "peer-id" }, peer],
	["peer-id pq", { t: "peer-id" }, peerPq],
	["peer-id mit falschem Präfix", { t: "peer-id" }, badPeer],
	["peer-id zu kurz", { t: "peer-id" }, peer.subarray(0, 20)],
	["Schema ohne t", { min: 1 }, 1],
	["Argumente von admin.config.set", ADMIN_DESCRIBE["admin.config.set"]!["args"]!, [{ mode: "closed", limits: { admissionS: 2 } }]],
	["admin.config.set mit unbekanntem Schlüssel", ADMIN_DESCRIBE["admin.config.set"]!["args"]!, [{ seed: "x", mode: "offen" }]],
	["admin.roots.add ohne root-pq-key", ADMIN_DESCRIBE["admin.roots.add"]!["args"]!, [bytes(34)]],
	["admin.peers ohne live", ADMIN_DESCRIBE["admin.peers"]!["args"]!, []],
];

const out = {
	comment: [
		"Argument-Schemas (SPEC 7.2, 9.3, PLANUNG 3b.4).",
		"cases: schema (JSON), value (CBOR hex); error ist null oder der erste Verstoß: path (Indizes und Schlüssel), reason, message (Text für ERROR 400, Wurzel args).",
		"Gründe: type, enum, min, max, missing, unknown. Reihenfolge: Typ, enum, min/max, dann die Kinder; Maps und Structs nach W5.",
		"admin: $describe der Admin-API (alle Implementierungen gleich).",
		"Erzeugt mit node examples/schema-vectors.ts.",
	],
	cases: cases.map(([name, schema, value]) => {
		const e = checkSchema(schema, value);
		return { name, schema, value: toHex(encodeValue(value)), error: e ? { path: e.path, reason: e.reason, message: schemaMessage(e) } : null };
	}),
	admin: ADMIN_DESCRIBE,
};
const json = JSON.stringify(out, null, 2); // Schemas ohne bigint (JSON)
writeFileSync(process.argv[2] ?? "../vectors/schema.json", json + "\n");
console.log(`${out.cases.length} Fälle`);
