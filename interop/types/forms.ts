/**
 * The methods of a service for `interop/types.ts`: every form a schema can have (SPEC 7.2),
 * streams in every direction, methods whose schema has changed, and names and descriptions
 * that try to break out of a comment or a string literal of the generated code.
 */
import { KIND, type ServiceMethod, type Value } from "alligator";

const int = { t: "int" };
const uint = { t: "uint" };
const str = { t: "str" };
const opt = (s: object) => ({ ...s, opt: true });
const tuple = (...elems: object[]) => ({ t: "tuple", elems });
const union = (...elems: object[]) => ({ t: "union", elems });

const point = { t: "struct", desc: "a point", fields: { x: { t: "float", desc: "to the right" }, y: { t: "float" }, label: opt(str) } };

const all = {
	t: "struct",
	fields: {
		str,
		bytes: { t: "bytes" },
		int,
		uint,
		small: { t: "uint", max: 255 },
		float: { t: "float" },
		bool: { t: "bool" },
		null: { t: "null" },
		any: { t: "any" },
		"peer-id": { t: "peer-id" },
		list: { t: "array", items: point },
		grid: { t: "array", items: { t: "array", items: int } },
		map: { t: "map", values: uint },
		color: { t: "enum", enum: ["red", "dark blue", "", "*/"] },
		level: { t: "enum", enum: [1, 2, 3] },
		pair: tuple(str, { t: "bool", desc: "on" }, opt(int)),
		maybe: union(str, { t: "null" }),
		"maybe-point": union({ t: "null" }, point),
		"maybe-list": union({ t: "array", items: str }, { t: "null" }),
		shape: union(point, { t: "array", items: point }, str, uint),
		empty: { t: "struct", fields: {} },
		"opt-str": opt(str),
		"opt-list": opt({ t: "array", items: uint }),
		"opt-point": opt(point),
		"opt-shape": opt(union(str, { t: "float" })),
		// two fields with the same words, reserved words, and nothing usable
		"a-b": int,
		"a.b": int,
		type: str,
		self: str,
		"…": str,
		["__proto__"]: str,
	},
};

const hostile = [
	"*/ throw new Error('out') /*",
	"\nthrow new Error('out')\n//",
	"\u2028throw new Error('out')\u2029",
	"\r\nimport \"os\"\r\nfunc init() { os.Exit(3) }",
	"```\npanic!(\"out\")\n```",
	"</script><script>alert(1)</script> `x` [a](b) \\",
	"\"; ${process.exit(3)} `${process.exit(3)}` ' \\\" \\",
	"@ts-nocheck\u0000 \u202eevil\u202c \u200b\ufeff",
	"go:embed /etc/passwd",
	"    indented(\"out\")",
	"# Heading\n- list\n  - list\n1. one",
	"nocheck \u{1f980} größe",
];

/** What came in, as it was sent. */
const echo = (c: { args: Value[] }) => c.args[0]!;

export const methods: ServiceMethod[] = [
	{ name: "forms.all", id: 8, describe: { desc: "gives back what it gets", args: tuple({ ...all, desc: "value" }), result: all }, handler: echo },
	{
		name: "forms.optional",
		id: 9,
		describe: { args: tuple(str, opt({ ...uint, desc: "count" }), opt(point), opt({ t: "bytes", desc: "the data to use, or nothing at all" })), result: { t: "array", items: { t: "any" } } },
		handler: (c) => c.args,
	},
	{
		name: "forms.sum",
		id: 10,
		kind: KIND.input,
		describe: { desc: "adds up numbers and points", args: tuple({ ...int, desc: "start" }), input: union(int, point), result: { t: "float" } },
		stream: async (c, input) => {
			let sum = Number(c.args[0]);
			for await (const v of input) sum += typeof v === "object" ? (v as { x: number }).x : Number(v);
			return sum;
		},
	},
	{
		name: "forms.chat",
		id: 11,
		kind: KIND.duplex,
		describe: { desc: "answers every point", input: point, item: tuple(uint, point), args: tuple(), result: { t: "null" } },
		stream: async (_c, input, output) => {
			let n = 0;
			for await (const v of input) await output([++n, v]);
			return null;
		},
	},
	{ name: "forms.note", id: 12, kind: KIND.notify, describe: { desc: "keeps a note", args: tuple({ ...str, desc: "note" }) }, handler: (c) => ((note = c.args[0]!), null) },
	{ name: "forms.noted", id: 13, describe: { desc: "the last note", args: tuple(), result: str }, handler: () => note },
	// says nothing about itself
	{ name: "forms.unknown", id: 14, handler: (c) => c.args.length },
	// what a newer version of the node could answer instead: the check calls `now-…` with the functions of the others
	{ name: "forms.wrong", id: 15, describe: { args: tuple(), result: { t: "struct", fields: { n: uint } } }, handler: () => ({ n: 1 }) },
	{ name: "forms.wrong-items", id: 16, kind: KIND.output, describe: { args: tuple(), item: uint, result: str }, stream: async () => "end" },
	{ name: "forms.now-wrong", id: 21, describe: { args: tuple(), result: { t: "struct", fields: { n: str } } }, handler: () => ({ n: "one" }) },
	{ name: "forms.now-wrong-items", id: 22, kind: KIND.output, describe: { args: tuple(), item: { t: "any" }, result: str }, stream: async (_c, _input, output) => (await output(1), await output("two"), "end") },
	// names that are reserved, or the same after they became identifiers
	{ name: "forms.delete", id: 17, describe: { args: tuple({ ...str, desc: "type" }, { ...str, desc: "node" }), result: { t: "null" } }, handler: () => null },
	{ name: "forms.held-for", id: 18, describe: { args: tuple(), result: str }, handler: () => "held-for" },
	{ name: "forms.heldFor", id: 19, describe: { args: tuple(), result: str }, handler: () => "heldFor" },
	{ name: "forms.…", id: 20, describe: { args: tuple(), result: str }, handler: () => "…" },
	...hostile.map(
		(text, i): ServiceMethod => ({
			name: `forms.h${i} ${text}`,
			id: 100 + i,
			describe: {
				desc: text,
				args: tuple({ ...str, desc: text }, { t: "enum", enum: [text, "ok"], desc: text }),
				result: { t: "struct", desc: text, fields: { [text]: { ...str, desc: text }, [`${text}2`]: { t: "enum", enum: [text], desc: text } } },
			},
			handler: (c) => ({ [text]: c.args[0]!, [`${text}2`]: text }),
		}),
	),
];

let note: Value = "";
