/**
 * A service in two versions, for `interop/types.ts`: the callers are built with the files made
 * from the first one and call the second (SERVICE_VERSION=2). What it has added must not
 * disturb them; what it has removed or changed must be an error that names the place.
 */
import { KIND, type ServiceMethod, type Value } from "alligator";

const now = process.env["SERVICE_VERSION"] === "2";
/** Only in the first version, only in the second. */
const gone = <T extends object>(x: T): T | object => (now ? {} : x);
const added = <T extends object>(x: T): T | object => (now ? x : {});
const addedLast = <T>(x: T): T[] => (now ? [x] : []);

const uint = { t: "uint" };
const str = { t: "str" };
const opt = (s: object) => ({ ...s, opt: true });
const tuple = (...elems: object[]) => ({ t: "tuple", elems });
const struct = (fields: object) => ({ t: "struct", fields });
const list = (items: object) => ({ t: "array", items });

const home = struct({ city: str, ...added({ zip: uint }) });
// all a cat has a dog has too: only what is left out tells them apart
const cat = struct({ name: str });
const dog = struct({ name: str, breed: str, ...added({ age: opt(uint) }) });
const pet = { t: "union", elems: [cat, dog, tuple(str, ...addedLast(opt(uint))), str] };
const user = struct({
	name: str,
	home,
	homes: list(home),
	years: { t: "map", values: home },
	pair: tuple(uint, home, ...addedLast(str)),
	pets: list(pet),
	"best-pet": { t: "union", elems: [pet, { t: "null" }] },
	...added({ email: str, tags: list(str) }),
});

const bern = { city: "Bern", ...added({ zip: 3000 }) };
const ben = { name: "Ben", breed: "Lab", ...added({ age: 3 }) };

export const methods: ServiceMethod[] = [
	{
		name: "versions.user",
		id: 8,
		describe: { args: tuple(str, ...addedLast(opt(uint))), result: user },
		handler: (c): Value => ({
			name: c.args[0]!,
			home: bern,
			homes: [bern, bern],
			years: { "2026": bern },
			pair: [1, bern, ...addedLast("new")],
			pets: [{ name: "Tom" }, { name: "Rex", breed: "Pug" }, ben, ["Pip", ...addedLast(7)], "fish"],
			"best-pet": ben,
			...added({ email: "anna@example.com", tags: ["new"] }),
		}),
	},
	{
		name: "versions.visits",
		id: 9,
		kind: KIND.output,
		describe: { args: tuple(), item: struct({ home, n: uint, ...added({ by: str }) }), result: struct({ total: uint, ...gone({ note: opt(str) }), ...added({ from: str }) }) },
		stream: async (_c, _input, output) => {
			for (const n of [1, 2]) await output({ home: bern, n, ...added({ by: "Anna" }) });
			return { total: 2, ...added({ from: "today" }) };
		},
	},
	// a new field that may be missing in what the caller sends
	{ name: "versions.move", id: 10, describe: { args: tuple(struct({ city: str, ...added({ zip: opt(uint) }) })), result: str }, handler: (c) => (c.args[0] as { city: string }).city },
	// not compatible: a required field gone, another type, a new text, a new form, items of another type, the method gone
	{ name: "versions.gone", id: 11, describe: { args: tuple(), result: list(struct({ id: uint, ...gone({ name: str }) })) }, handler: () => [{ id: 1, ...gone({ name: "one" }) }] },
	{ name: "versions.changed", id: 12, describe: { args: tuple(), result: struct({ at: struct({ city: now ? uint : str }), ...added({ more: str }) }) }, handler: () => ({ at: { city: now ? 3000 : "Bern" }, ...added({ more: "x" }) }) },
	{ name: "versions.color", id: 13, describe: { args: tuple(), result: { t: "enum", enum: ["red", ...addedLast("blue")] } }, handler: () => (now ? "blue" : "red") },
	{ name: "versions.numbers", id: 14, kind: KIND.output, describe: { args: tuple(), item: now ? { t: "any" } : uint, result: str }, stream: async (_c, _input, output) => (await output(1), await output(now ? "two" : 2), "end") },
	{ name: "versions.shape", id: 17, describe: { args: tuple(), result: { t: "union", elems: [uint, str, ...addedLast({ t: "bool" })] } }, handler: () => (now ? true : 1) },
	// what the caller sends does not fit any more: a new required argument, a field of an argument gone
	{ name: "versions.need", id: 18, describe: { args: tuple(str, ...addedLast(uint)), result: str }, handler: () => "need" },
	{ name: "versions.less", id: 19, describe: { args: tuple(struct({ n: uint, ...gone({ x: str }) })), result: str }, handler: () => "less" },
	now
		? { name: "versions.added", id: 15, describe: { args: tuple(), result: str }, handler: () => "added" }
		: { name: "versions.removed", id: 16, describe: { args: tuple(), result: str }, handler: () => "removed" },
];
