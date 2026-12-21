import { fail } from "./i18n.ts";

/** Split the command line: positional arguments and options (`--name value`, repeatable, `--switch`). */

export type Args = { positional: string[]; options: Map<string, string[]>; flags: Set<string> };

/** Options without a value. */
const FLAGS = new Set(["pq", "classic", "help", "force", "live", "qr", "light", "static-ek", "schema"]);
/** Options with a value; anything else is an error (no silently ignored typos). */
const OPTIONS = new Set([
	"addr", "app-key", "block", "dir", "expires", "file", "group", "identity", "lang", "listen", "local", "module", "node",
	"only", "out", "peer", "pq-key", "prefix", "profile", "right", "root", "since", "target", "token", "until",
]);

export function parseArgs(argv: string[]): Args {
	const out: Args = { positional: [], options: new Map(), flags: new Set() };
	for (let i = 0; i < argv.length; i++) {
		const a = argv[i]!;
		if (!a.startsWith("--")) {
			out.positional.push(a);
			continue;
		}
		const [name, inline] = a.slice(2).split("=", 2) as [string, string | undefined];
		if (!FLAGS.has(name) && !OPTIONS.has(name)) fail("unknownOption", { name });
		if (FLAGS.has(name) && inline === undefined) {
			out.flags.add(name);
			continue;
		}
		const value = inline ?? argv[++i];
		if (value === undefined) fail("needsValue", { name });
		out.options.set(name, [...(out.options.get(name) ?? []), value]);
	}
	return out;
}

export function one(a: Args, name: string): string | undefined {
	const v = a.options.get(name);
	if (v && v.length > 1) fail("onlyOnce", { name });
	return v?.[0];
}

export function many(a: Args, name: string): string[] {
	return a.options.get(name) ?? [];
}

/** Duration (`90d`, `12h`, `30m`) from `now` or a date (`2027-03-01`, `2027-03-01T12:00:00Z`). */
export function parseExpiry(s: string, now: Date): Date {
	const m = /^(\d+)([dhm])$/.exec(s);
	if (m) {
		const unit = { d: 86_400_000, h: 3_600_000, m: 60_000 }[m[2] as "d" | "h" | "m"];
		return new Date(Math.floor((now.getTime() + Number(m[1]) * unit) / 1000) * 1000);
	}
	const d = new Date(/^\d{4}-\d\d-\d\d$/.test(s) ? `${s}T00:00:00Z` : s);
	if (Number.isNaN(d.getTime())) fail("expiryUnreadable", { s });
	return d;
}
