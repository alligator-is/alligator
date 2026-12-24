/**
 * Generates vectors/schema.json: checking values against schemas (SPEC 7.2, 9.3, PLANUNG
 * 3b.4) and the descriptions of the admin API. Go and Rust must report the same first violation
 * (path and reason) and return the same descriptions.
 *
 *   node examples/schema-vectors.ts ../spec/vectors/schema.json
 */
import { writeFileSync } from "node:fs";
import { ADMIN_DESCRIBE, checkSchema, createIdentity, describeFault, encodeValue, schemaFault, schemaMessage, schemaPathText, toHex, type Value } from "../src/main.ts";

const peer = createIdentity(new Uint8Array(32).fill(1), "classic").peerId;
const peerPq = createIdentity(new Uint8Array(32).fill(1), "pq").peerId;
const badPeer = peer.slice();
badPeer[0] = 0x00;
const bytes = (n: number) => new Uint8Array(n).fill(0xab);

const cases: Array<[string, Value, Value]> = [
	["str", { t: "str" }, "abc"],
	["str instead of bytes", { t: "str" }, bytes(3)],
	["str min in UTF-8 bytes", { t: "str", min: 3 }, "ä"],
	["str max in UTF-8 bytes", { t: "str", max: 3 }, "äö"],
	["str exactly max", { t: "str", max: 4 }, "äö"],
	["bytes", { t: "bytes", min: 2, max: 4 }, bytes(4)],
	["bytes too long", { t: "bytes", max: 4 }, bytes(5)],
	["bytes instead of str", { t: "bytes" }, "ab"],
	["int negative", { t: "int", min: -5 }, -5],
	["int too small", { t: "int", min: -5 }, -6],
	["int instead of float", { t: "int" }, 1.5],
	["int large", { t: "int", min: 0 }, 18446744073709551615n],
	["int at the edge of i64 below min", { t: "int", min: -5 }, -9223372036854775808n],
	["uint", { t: "uint" }, 0],
	["uint negative", { t: "uint" }, -1],
	["uint large above max", { t: "uint", max: 1000 }, 18446744073709551615n],
	["float accepts integer", { t: "float", min: 0.5, max: 2 }, 2],
	["float", { t: "float" }, 1.25],
	["float too large", { t: "float", max: 1 }, 1.5],
	["-0 is float, not int", { t: "int" }, -0],
	["-0 is float, not uint", { t: "uint" }, -0],
	["2^64 is float, not int", { t: "int" }, 2 ** 64],
	["2^64 is float, not uint", { t: "uint" }, 2 ** 64],
	["bool", { t: "bool" }, false],
	["bool instead of null", { t: "bool" }, null],
	["null", { t: "null" }, null],
	["any", { t: "any" }, [1, "x", null]],
	["unknown type", { t: "zahl" }, 1],
	["array with items", { t: "array", items: { t: "uint" }, max: 3 }, [1, 2, 3]],
	["array: first wrong element", { t: "array", items: { t: "uint" } }, [1, "a", -1]],
	["array too long before the elements", { t: "array", items: { t: "uint" }, max: 2 }, ["a", "b", "c"]],
	["array instead of map", { t: "array" }, { a: 1 }],
	["tuple", { t: "tuple", elems: [{ t: "str" }, { t: "uint" }] }, ["a", 1]],
	["tuple: element missing", { t: "tuple", elems: [{ t: "str" }, { t: "uint" }] }, ["a"]],
	["tuple: optional element missing", { t: "tuple", elems: [{ t: "str" }, { t: "uint", opt: true }] }, ["a"]],
	["tuple: one element too many", { t: "tuple", elems: [{ t: "str" }] }, ["a", 1]],
	["tuple: wrong type before missing", { t: "tuple", elems: [{ t: "str" }, { t: "uint" }] }, [1]],
	["empty tuple", { t: "tuple", elems: [] }, []],
	["empty tuple with argument", { t: "tuple", elems: [] }, [true]],
	["map with values", { t: "map", values: { t: "uint" } }, { b: 1, a: 2 }],
	["map: order per W5 (short before long)", { t: "map", values: { t: "uint" } }, { aa: "x", b: "y" }],
	["map with integer keys", { t: "map", values: { t: "str" } }, new Map<string | number, Value>([[1, "a"], [-1, 2], ["x", 3]])],
	["map too large", { t: "map", max: 1 }, { a: 1, b: 2 }],
	["struct", { t: "struct", fields: { name: { t: "str" }, n: { t: "uint", opt: true } } }, { name: "x" }],
	["struct: required field missing", { t: "struct", fields: { name: { t: "str" }, n: { t: "uint", opt: true } } }, { n: 1 }],
	["struct: unknown field before missing", { t: "struct", fields: { name: { t: "str" } } }, { x: 1 }],
	["struct: missing field before unknown", { t: "struct", fields: { a: { t: "str" } } }, { bb: 1 }],
	["struct: wrong value", { t: "struct", fields: { a: { t: "str" }, b: { t: "bool" } } }, { a: "x", b: 1 }],
	["struct with integer key", { t: "struct", fields: {} }, new Map<string | number, Value>([[1, "a"]])],
	["struct nested", { t: "struct", fields: { limits: { t: "map", values: { t: "uint" } } } }, { limits: { a: 1, connections: "many" } }],
	["enum", { t: "enum", enum: ["open", "closed"] }, "closed"],
	["enum: other value", { t: "enum", enum: ["open", "closed"] }, "half-open"],
	["enum with numbers", { t: "enum", enum: [1, 2, 3] }, 2],
	["enum in addition to the type", { t: "str", enum: ["a"], max: 0 }, "a"],
	["peer-id classic", { t: "peer-id" }, peer],
	["peer-id pq", { t: "peer-id" }, peerPq],
	["peer-id with wrong prefix", { t: "peer-id" }, badPeer],
	["peer-id too short", { t: "peer-id" }, peer.subarray(0, 20)],
	["schema without t", { min: 1 }, 1],
	["arguments of admin.config.set", ADMIN_DESCRIBE["admin.config.set"]!["args"]!, [{ mode: "closed", limits: { admissionS: 2 } }]],
	["admin.config.set with unknown key", ADMIN_DESCRIBE["admin.config.set"]!["args"]!, [{ seed: "x", mode: "public" }]],
	["admin.config.set trustGroupsFrom null (4e.6)", ADMIN_DESCRIBE["admin.config.set"]!["args"]!, [{ trustGroupsFrom: null }]],
	["admin.config.set trustGroupsFrom list (4e.6)", ADMIN_DESCRIBE["admin.config.set"]!["args"]!, [{ trustGroupsFrom: ["b2qa"] }]],
	["admin.config.set trustGroupsFrom wrong type (4e.6)", ADMIN_DESCRIBE["admin.config.set"]!["args"]!, [{ trustGroupsFrom: true }]],
	["admin.roots.add without root-pq-key", ADMIN_DESCRIBE["admin.roots.add"]!["args"]!, [bytes(34)]],
	["admin.roots.add with scope (BR10)", ADMIN_DESCRIBE["admin.roots.add"]!["args"]!, [bytes(34), null, { prefixes: ["compute."], groups: [] }]],
	["admin.roots.add with wrong scope", ADMIN_DESCRIBE["admin.roots.add"]!["args"]!, [bytes(34), null, { prefixes: "a." }]],
	["admin.roots.scope null", ADMIN_DESCRIBE["admin.roots.scope"]!["args"]!, [bytes(34), null]],
	["admin.roots.scope with unknown key", ADMIN_DESCRIBE["admin.roots.scope"]!["args"]!, [bytes(34), { prefixes: [], maxDays: 7 }]],
	["admin.peers without live", ADMIN_DESCRIBE["admin.peers"]!["args"]!, []],
	["union: first form", { t: "union", elems: [{ t: "bytes", media: "image/*" }, { t: "str", max: 3 }] }, bytes(4)],
	["union: second form", { t: "union", elems: [{ t: "bytes" }, { t: "str", max: 3 }] }, "abc"],
	["union: no form fits", { t: "union", elems: [{ t: "bytes" }, { t: "str", max: 3 }] }, "abcd"],
	["union in a tuple", { t: "tuple", elems: [{ t: "uint" }, { t: "union", elems: [{ t: "null" }, { t: "array", items: { t: "uint" } }] }] }, [1, [2, "x"]]],
	["union with enum", { t: "union", elems: [{ t: "str" }, { t: "uint" }], enum: ["a", 1] }, "b"],
	["bytes with media: the node does not check the content", { t: "bytes", media: ["image/png", "image/jpeg"] }, bytes(3)],
];

// Errors in the schema itself (7.2): the library checks schemas when the service is created
const wellformed: Array<[string, Value]> = [
	["simple", { t: "str", min: 1, max: 10, desc: "Name" }],
	["not a map", "str"],
	["list instead of map", [{ t: "str" }]],
	["t missing", { min: 1 }],
	["t unknown", { t: "zahl" }],
	["t not a string", { t: 1 }],
	["unknown key", { t: "str", maxLen: 3 }],
	["items with str", { t: "str", items: { t: "uint" } }],
	["fields with map", { t: "map", fields: {} }],
	["opt not a bool", { t: "str", opt: "ja" }],
	["min as text", { t: "uint", min: "1" }],
	["max as floating-point number", { t: "float", max: 0.5 }],
	["desc not a string", { t: "str", desc: 1 }],
	["enum not a list", { t: "enum", enum: "a" }],
	["enum without list", { t: "enum" }],
	["array with broken items", { t: "array", items: { t: "list" } }],
	["map with values", { t: "map", values: { t: "uint" } }],
	["struct with broken field", { t: "struct", fields: { a: { t: "str" }, b: { t: "uint", min: "x" } } }],
	["struct fields not a map", { t: "struct", fields: [] }],
	["tuple with optional end", { t: "tuple", elems: [{ t: "str" }, { t: "uint", opt: true }, { t: "bool", opt: true }] }],
	["tuple: required after optional", { t: "tuple", elems: [{ t: "str", opt: true }, { t: "uint" }] }],
	["tuple elems not a list", { t: "tuple", elems: { t: "str" } }],
	["keys per W5: first t, then short ones", { t: "array", zz: 1, items: { t: "x" } }],
	["media on bytes", { t: "bytes", media: "image/*" }],
	["media as a list", { t: "bytes", media: ["application/zip", "image/png"] }],
	["media on str", { t: "str", media: "text/plain" }],
	["media not a media type", { t: "bytes", media: "png" }],
	["media empty list", { t: "bytes", media: [] }],
	["union", { t: "union", elems: [{ t: "bytes" }, { t: "struct", fields: { url: { t: "str" } } }] }],
	["union without elems", { t: "union" }],
	["union with empty elems", { t: "union", elems: [] }],
	["union with broken form", { t: "union", elems: [{ t: "str" }, { t: "uint", min: "x" }] }],
	["union: optional forms are no tuple rule", { t: "union", elems: [{ t: "str", opt: true }, { t: "uint" }] }],
	["deeply nested", { t: "struct", fields: { a: { t: "array", items: { t: "tuple", elems: [{ t: "map", values: { t: "nix" } }] } } } }],
];

const describes: Array<[string, Value]> = [
	["complete", { desc: "x", args: { t: "tuple", elems: [] }, item: { t: "uint" }, input: { t: "str" }, result: { t: "null" }, idempotent: true }],
	["args not a tuple", { args: { t: "array", items: { t: "str" } } }],
	["input broken", { args: { t: "tuple", elems: [] }, input: { t: "struct", fields: { a: { t: "?" } } } }],
	["result broken", { result: { t: "str", opt: 1 } }],
	["timeoutS", { timeoutS: 86_400 }],
	["timeoutS above one day", { timeoutS: 86_401 }],
	["timeoutS as float -0.0", { timeoutS: -0 }],
];

const out = {
	comment: [
		"Argument schemas (SPEC 7.2, 9.3, PLANUNG 3b.4).",
		"cases: schema (JSON), value (CBOR hex); error is null or the first violation: path (indices and keys), reason, message (text for ERROR 400, root args).",
		"Reasons: type, enum, min, max, missing, unknown. Order: type, enum, min/max, then the children; maps and structs per W5. A union matches if one of its elems matches, else type. media (on bytes) is not checked by the node.",
		"admin: $describe of the admin API (the same in all implementations).",
		"wellformed: errors in the schema itself (7.2); fault is null or the first error as text (root schema). Reasons: schema, t, key, value, missing, opt.",
		"describes: errors in a description (args must be a tuple); fault is null or text.",
		"Generated with node examples/schema-vectors.ts.",
	],
	cases: cases.map(([name, schema, value]) => {
		const e = checkSchema(schema, value);
		return { name, schema, value: toHex(encodeValue(value)), error: e ? { path: e.path, reason: e.reason, message: schemaMessage(e) } : null };
	}),
	admin: ADMIN_DESCRIBE,
	wellformed: wellformed.map(([name, schema]) => {
		const f = schemaFault(schema);
		return { name, schema, fault: f ? `${schemaPathText("schema", f.path)}: ${f.reason}` : null };
	}),
	describes: describes.map(([name, d]) => ({ name, describe: d, fault: describeFault(d) ?? null })),
};
// JSON.stringify writes -0 as 0, but here it must stay a float (SPEC 5.4)
const negZero = (_: string, x: unknown) => (Object.is(x, -0) ? "<-0.0>" : x);
const json = JSON.stringify(out, negZero, 2).replaceAll('"<-0.0>"', "-0.0"); // schemas without bigint (JSON)
writeFileSync(process.argv[2] ?? "../spec/vectors/schema.json", json + "\n");
console.log(`${out.cases.length} cases, ${out.wellformed.length} schemas, ${out.describes.length} descriptions`);
for (const w of [...out.wellformed, ...out.describes]) console.log(`  ${w.name}: ${w.fault}`);
for (const [name, d] of Object.entries(ADMIN_DESCRIBE)) if (describeFault(d)) throw new Error(`${name}: ${describeFault(d)}`);
