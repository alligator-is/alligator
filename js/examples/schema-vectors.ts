/**
 * Generates vectors/schema.json: checking values against schemas (SPEC 7.2, 9.3, PLANUNG
 * 3b.4) and the descriptions of the admin API. Go and Rust must report the same first violation
 * (path and reason) and return the same descriptions.
 *
 *   node examples/schema-vectors.ts ../spec/vectors/schema.json
 */
import { writeFileSync } from "node:fs";
import { ADMIN_DESCRIBE, checkSchema, createIdentity, createService, describeFault, describeLang, descriptionsIn, encodeValue, LANG_MAX, pickText, renamedFrom, schemaFault, schemaMessage, schemaPathText, toHex, type Value } from "../src/main.ts";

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
	["admin.roots.scope with unknown key", ADMIN_DESCRIBE["admin.roots.scope"]!["args"]!, [bytes(34), { prefixes: [], admit: true }]],
	["admin.roots.scope with maxDays (MD1)", ADMIN_DESCRIBE["admin.roots.scope"]!["args"]!, [bytes(34), { prefixes: [], maxDays: 7 }]],
	["admin.roots.scope with too many days", ADMIN_DESCRIBE["admin.roots.scope"]!["args"]!, [bytes(34), { maxDays: 366 }]],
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
	["desc in several languages", { t: "str", desc: { en: "name", de: "Name", "zh-Hant-TW": "名稱" } }],
	["desc without a language", { t: "str", desc: {} }],
	["desc: language without a text", { t: "str", desc: { en: "name", de: 1 } }],
	["desc: key is no language", { t: "str", desc: { en: "name", d: "Name" } }],
	["desc: deep in a schema", { t: "tuple", elems: [{ t: "struct", fields: { a: { t: "str", desc: { de_CH: "Name" } } } }] }],
	["deeply nested", { t: "struct", fields: { a: { t: "array", items: { t: "tuple", elems: [{ t: "map", values: { t: "nix" } }] } } } }],
];

const both = (en: string, de: string) => ({ en, de });
const LONGEST = "aaaaaaaa-bbbbbbbb-cccccccc-dddddddd";
const describes: Array<[string, Value]> = [
	["complete", { desc: "x", args: { t: "tuple", elems: [] }, item: { t: "uint" }, input: { t: "str" }, result: { t: "null" }, idempotent: true }],
	["args not a tuple", { args: { t: "array", items: { t: "str" } } }],
	["input broken", { args: { t: "tuple", elems: [] }, input: { t: "struct", fields: { a: { t: "?" } } } }],
	["result broken", { result: { t: "str", opt: 1 } }],
	["timeoutS", { timeoutS: 86_400 }],
	["timeoutS above one day", { timeoutS: 86_401 }],
	["timeoutS as float -0.0", { timeoutS: -0 }],
	["desc and usage in several languages", { desc: { en: "greets", "de-CH": "begrüsst" }, usage: { fr: "saluer <nom>" } }],
	["desc not a text", { desc: 1 }],
	["desc a list", { desc: ["greets"] }],
	["usage without a language", { usage: {} }],
	["desc: null instead of a text", { desc: { de: null, en: "greets" } }],
	["desc: the same language twice, case does not count", { desc: { de: "a", DE: "b", en: "c" } }],
	["desc: underscore instead of hyphen", { desc: { de_CH: "a" } }],
	["desc: empty part", { desc: { "de-": "a" } }],
	["desc: digits in the first part", { desc: { d3: "a" } }],
	["desc: empty key", { desc: { "": "a" } }],
	["desc: part with nine letters", { desc: { "de-aaaaaaaaa": "a" } }],
	["desc: language with 35 bytes", { desc: { [LONGEST]: "a" } }],
	["desc: language with 36 bytes", { desc: { [LONGEST.slice(0, -1) + "-a"]: "a" } }],
	["desc: letters outside ASCII", { desc: { "dé": "a" } }],
	["replacedBy", { desc: "x", replacedBy: "shop.order.v2" }],
	["replacedBy with all kinds of characters", { replacedBy: "A-z_0.9/a:b" }],
	["replacedBy with 128 bytes", { replacedBy: "a".repeat(128) }],
	["replacedBy with 129 bytes", { replacedBy: "a".repeat(129) }],
	["replacedBy empty", { replacedBy: "" }],
	["replacedBy a protocol method", { replacedBy: "$manifest" }],
	["replacedBy with a space", { replacedBy: "shop.order now" }],
	["replacedBy with a line break at the end", { replacedBy: "shop.order\n" }],
	["replacedBy with a letter that looks like another", { replacedBy: "shop.\u043erder" }],
	["replacedBy in several languages", { replacedBy: { en: "shop.order" } }],
	["replacedBy not a text", { replacedBy: true }],
	["deprecated", { deprecated: true }],
	["deprecated: false", { deprecated: false, replacedBy: "shop.order.v2" }],
	["deprecated not a bool", { deprecated: "soon" }],
	["deprecated before replacedBy before desc", { desc: 1, replacedBy: 1, deprecated: 1 }],
	["replacedBy before desc", { desc: 1, replacedBy: 1 }],
	["desc before usage before args", { args: { t: "array" }, usage: 1, desc: { en: 1 } }],
];

/** Methods of a service with their descriptions (7.3): `[name, description]`, the IDs from 8 on. */
const services: Array<[string, Array<[string, Value]>]> = [
	["the old one before the new one", [["shop.order", { replacedBy: "shop.order.v2" }], ["shop.order.v2", { desc: "x" }]]],
	["the old one after the new one", [["shop.place", {}], ["shop.order", { replacedBy: "shop.place" }]]],
	["an old one names an old one", [["a", { replacedBy: "b" }], ["b", { replacedBy: "c" }], ["c", {}]]],
	["the new one is missing", [["shop.order", { replacedBy: "shop.order.v2" }], ["shop.other", {}]]],
	["names itself", [["shop.order", { replacedBy: "shop.order" }]]],
	["another case is another name", [["shop.order", { replacedBy: "Shop.order.v2" }], ["shop.order.v2", {}]]],
	["the form of the name first", [["shop.order", { replacedBy: "" }]]],
	["going away without a successor", [["shop.order", { deprecated: true }]]],
];

/** `renamedFrom` (7.3): description of the method `shop.order.v2`, and of its old name `shop.order`. */
const renamed: Array<[string, { [key: string]: Value }]> = [
	["everything stays", { desc: both("orders", "bestellt"), args: { t: "tuple", elems: [{ t: "str" }] }, result: { t: "uint" }, idempotent: true, timeoutS: 5 }],
	["renamed once more", { replacedBy: "shop.order.v3" }],
	["no description", {}],
];

/** Text or map, asked language (7.2). */
const texts: Array<[string, Value, string]> = [
	["a text is the same in every language", "greets", "de"],
	["no language: en", { de: "begrüßt", en: "greets", fr: "salue" }, ""],
	["the exact language", { de: "begrüßt", en: "greets", "de-CH": "begrüsst" }, "de-CH"],
	["without the region", { de: "begrüßt", en: "greets" }, "de-CH"],
	["part by part", { en: "greets", zh: "a", "zh-Hant": "b" }, "zh-Hant-TW"],
	["two parts away", { en: "greets", zh: "a" }, "zh-Hant-TW"],
	["never to another region", { "de-CH": "begrüsst", en: "greets" }, "de"],
	["never from one region to another", { "de-CH": "begrüsst", en: "greets" }, "de-AT"],
	["case does not count in the question", { de: "begrüßt", en: "greets" }, "DE-ch"],
	["case does not count in the map", { "DE-ch": "begrüsst", en: "greets" }, "de-CH"],
	["EN is the standard text, too", { DE: "begrüßt", EN: "greets" }, "pt"],
	["unknown language: en", { de: "begrüßt", en: "greets" }, "pt"],
	["without en the first in the alphabet", { fr: "salue", de: "begrüßt" }, "pt"],
	["the alphabet without case", { ZH: "a", fr: "salue" }, ""],
	["the alphabet by letters, not by length", { fr: "salue", "fr-CH": "b", "de-CH": "begrüsst" }, ""],
	["en-GB alone is not en", { "en-GB": "greets", de: "begrüßt" }, ""],
	["en-GB finds en-GB", { "en-GB": "a", en: "b" }, "en-GB"],
	["en without en: the standard text", { fr: "salue", de: "begrüßt" }, "en"],
	["no language at all", { de: "begrüßt", en: "greets" }, "?"],
	["hyphen at the end", { de: "begrüßt", en: "greets" }, "de-"],
	["hyphen at the start", { de: "begrüßt", en: "greets" }, "-de"],
	["the Kelvin sign is no k", { kl: "a", en: "greets" }, "\u212Al"],
];

/** Descriptions of a service and an asked language: the answer of `$describe`. */
const service: { [name: string]: Value } = {
	hello: { desc: both("greets", "begrüßt"), usage: both("hello <name>", "hello <Name>"), args: { t: "tuple", elems: [{ t: "str", desc: both("name", "Name") }] }, result: { t: "str" } },
	"only.de": { desc: { de: "nur deutsch" }, idempotent: true, timeoutS: 5, needs: { must: { desc: both("a", "b") } } },
	plain: { desc: "one text" },
	deep: {
		args: { t: "tuple", elems: [] },
		// a field may be called desc: it is a schema, no text
		input: { t: "struct", fields: { desc: { t: "str", desc: both("text", "Text") }, usage: { t: "uint" } }, desc: both("row", "Zeile") },
		item: { t: "array", items: { t: "map", values: { t: "union", elems: [{ t: "null" }, { t: "str", desc: both("form", "Form") }] } } },
		// values stay as they are, even if they look like texts
		result: { t: "any", enum: [{ desc: both("a", "b") }, both("a", "b")] },
	},
};
const answers: Array<[string, Value, string]> = [
	["standard text", service, ""],
	["German", service, "de-CH"],
	["unknown language", service, "pt"],
	["no methods", {}, "de"],
];

/** Arguments of `$describe`. */
const asks: Array<[string, Value[]]> = [
	["none: the standard text", []],
	["a language", ["de-CH"]],
	["empty text", [""]],
	["35 bytes", ["a".repeat(LANG_MAX)]],
	["36 bytes", ["a".repeat(LANG_MAX + 1)]],
	["36 bytes in 12 characters", ["€".repeat(12)]],
	["two languages", ["de", "fr"]],
	["a number", [1]],
	["null", [null]],
	["a list", [["de"]]],
];

/** The error of `createService`, without what each library writes before it. */
function serviceFault(methods: Array<[string, Value]>): string | null {
	try {
		createService(methods.map(([name, d], i) => ({ name, id: 8 + i, describe: d as { [key: string]: Value }, handler: () => null })));
		return null;
	} catch (e) {
		return (e as Error).message.replace(/^.*?(?=method )/, "");
	}
}

const out = {
	comment: [
		"Argument schemas (SPEC 7.2, 9.3, PLANUNG 3b.4).",
		"cases: schema (JSON), value (CBOR hex); error is null or the first violation: path (indices and keys), reason, message (text for ERROR 400, root args).",
		"Reasons: type, enum, min, max, missing, unknown. Order: type, enum, min/max, then the children; maps and structs per W5. A union matches if one of its elems matches, else type. media (on bytes) is not checked by the node.",
		"admin: $describe of the admin API (the same in all implementations).",
		"wellformed: errors in the schema itself (7.2); fault is null or the first error as text (root schema). Reasons: schema, t, key, value, missing, opt.",
		"describes: errors in a description (desc and usage are a text or a map language -> text, args must be a tuple); fault is null or text.",
		"services: methods of a service [name, description], IDs from 8 on; fault is null or the first error (7.3).",
		"renamed: the description of shop.order.v2 (describe), and the one its old name shop.order gets from it (old, 7.3).",
		"texts: the text of a desc or usage for a language (7.2, PLANUNG MB4): exact, then without its last parts, then en, then the first in the alphabet; case does not count.",
		"answers: the answer of $describe for the descriptions of a service (methods) and a language.",
		"asks: arguments of $describe (CBOR hex) and the language they ask for, or null (ERROR 400).",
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
	services: services.map(([name, methods]) => ({ name, methods, fault: serviceFault(methods) })),
	renamed: renamed.map(([name, describe]) => ({ name, describe, old: renamedFrom({ name: "shop.order.v2", id: 9, describe }, "shop.order", 8).describe! })),
	texts: texts.map(([name, text, lang]) => ({ name, text, lang, pick: pickText(text, lang)! })),
	answers: answers.map(([name, methods, lang]) => ({ name, methods, lang, answer: descriptionsIn(methods, lang) })),
	asks: asks.map(([name, args]) => ({ name, args: toHex(encodeValue(args)), lang: describeLang(args) ?? null })),
};
// JSON.stringify writes -0 as 0, but here it must stay a float (SPEC 5.4)
const negZero = (_: string, x: unknown) => (Object.is(x, -0) ? "<-0.0>" : x);
const json = JSON.stringify(out, negZero, 2).replaceAll('"<-0.0>"', "-0.0"); // schemas without bigint (JSON)
writeFileSync(process.argv[2] ?? "../spec/vectors/schema.json", json + "\n");
console.log(`${out.cases.length} cases, ${out.wellformed.length} schemas, ${out.describes.length} descriptions`);
for (const w of [...out.wellformed, ...out.describes]) console.log(`  ${w.name}: ${w.fault}`);
for (const w of out.services) console.log(`  ${w.name}: ${w.fault}`);
for (const t of out.texts) console.log(`  ${t.name}: ${t.lang || "-"} → ${t.pick}`);
for (const a of out.asks) console.log(`  ${a.name}: ${a.lang === null ? 400 : JSON.stringify(a.lang)}`);
for (const [name, d] of Object.entries(service)) if (describeFault(d)) throw new Error(`${name}: ${describeFault(d)}`);
for (const [name, d] of Object.entries(ADMIN_DESCRIBE)) if (describeFault(d)) throw new Error(`${name}: ${describeFault(d)}`);
