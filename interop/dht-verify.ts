/**
 * Protection of the own DHT across languages (SPEC 2.3, 2.4, PLANUNG 4d.5), part of interop/dht.ts.
 *
 * `verify`: twelve servers, four per language. Three of each show a token with the right to
 * `node.dht.join` and take only contacts that do the same (`"verify": true`). The fourth has a token
 * without this right and no `"verify"`.
 * - The nine know only each other; whoever asks them for the servers nearest to the others hears
 *   only of the nine. The others may still ask and store: each finds each other one.
 * - One token per language is revoked at the rest: they are gone at once and stay away.
 * - One token per language ends (moved clocks): the same.
 *
 * `attackers`: twelve servers with the peer IDs nearest to the target of a search answer and name
 * only each other. A search in each language starts at the eight nearest of them and at two honest
 * ones; a third honest one has the entry. With one path the eight nearest have answered before the
 * search asks an honest one, and it ends. With three paths the attackers are not enough for all: one
 * path starts only at attackers, the others come to the honest ones and find the entry.
 */
import { writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import type { TokenBundle } from "../js/src/authorizer.ts";
import { toHex } from "../js/src/bytes.ts";
import { createDhtEntry, dhtBlindKey, dhtNodeId, dhtTarget } from "../js/src/dht-entry.ts";
import { dhtCompareDistance } from "../js/src/dht-table.ts";
import { closeDht, dhtAsk, dhtContactCount, dhtHint, startDht, type DhtService } from "../js/src/dht-service.ts";
import { heldDir, saveHeld } from "../js/src/node.ts";
import { parseMultiaddr } from "../js/src/multiaddr.ts";
import { peerIdText } from "../js/src/identity.ts";
import { createRoot, inspectToken, issueToken, rootIdText, signRevocation } from "../js/src/roots.ts";
import { APP_KEY, everyone, identityOf, kNet, langs, random, report, run, sleep, startNode, stop, until, type Lang, type Member } from "./dht-nodes.ts";

const LIMITS = { dhtRequestsPerIp: 10_000, dhtStoresPerIp: 10_000, dialsPerIp: 1000, handshakeRate: 1000, connectionsPerIp: 1000, datalogTimeMs: 1000 }; // all have the same IP here
const LOOP = new Uint8Array([127, 0, 0, 1]);
const HOUR = 3_600_000;
const DAY = 24 * HOUR;

/** A server of the DHT in this process that takes everyone. */
const service = (n: number, server = true): Promise<DhtService> =>
	startDht({ identity: identityOf(n), kNet, ips: ["127.0.0.1"], port: 0, server: () => server, tcpPort: null, scope: "public", perSubnet: 2, limits: { requestsPerIp: 1_000_000 } });

type Kind = "stays" | "revoked" | "ends" | "stranger";
type Checked = Member & { kind: Kind; n: number; token: Uint8Array };

export async function verify(): Promise<void> {
	const started = Date.now();
	const root = createRoot(random(32), "classic");
	const all: Checked[] = [];
	const add = async (i: number, bootstrap: string[]) => {
		const [lang, n] = [langs[i % 3]!, 0x51 + i];
		const kind = (["stays", "revoked", "ends", "stranger"] as const)[Math.floor(i / 3)]!;
		const expires = new Date(Date.now() + (kind === "ends" ? 2 * HOUR : 30 * DAY));
		const bundle = (await issueToken(root, { holder: identityOf(n).peerId, prefixes: [kind === "stranger" ? "admin." : "node.dht."], expires })) as TokenBundle;
		const prepare = (path: string) => {
			writeFileSync(join(dirname(path), "node.seed"), toHex(new Uint8Array(32).fill(n)) + "\n");
			saveHeld(heldDir(path), bundle);
		};
		const more = { limits: LIMITS, roots: [rootIdText(root.rootId)], connect: { lookup: false } };
		const node = await startNode(lang, { mode: "server", bootstrap, verify: kind !== "stranger" }, more, prepare);
		all[i] = { name: `${lang} (${kind})`, lang, node, kind, n, token: bundle.token };
	};
	const of = (...kinds: Kind[]) => all.filter((m) => kinds.includes(m.kind));
	const spy = await service(0x50, false);
	try {
		await add(0, []);
		await Promise.all(Array.from({ length: 11 }, (_, i) => add(i + 1, [`/ip4/127.0.0.1/udp/${all[0]!.node.port}`])));
		const nine = of("stays", "revoked", "ends");
		const strangers = of("stranger");
		const counts = async (some: Checked[]) => (await Promise.all(some.map((m) => m.node.send("status")))).map((s) => /contacts=\d+/.exec(s)![0] + (/ verified=\d+/.exec(s)?.[0] ?? ""));
		const wrong = async (some: Checked[], n: number) => {
			const got = await counts(some);
			return some.flatMap((m, i) => (got[i] === `contacts=${n} verified=${n}` ? [] : [`${m.name}: ${got[i]}`])).join("; ");
		};
		let last = "";
		const reached = (what: string, ok: () => Promise<string>) => until(what, async () => !(last = await ok())).catch((e: Error) => { throw new Error(`${e.message}: ${last}`); });
		await reached("the nine know each other", () => wrong(nine, 8));
		// who started while the first one was alone has its entry only there, and the search may end before it asks that one:
		// which servers are the nearest changes with the day. After a minute the entry goes to the nearest ones (2.4).
		await Promise.all(all.map((m) => m.node.send("clock 61000")));
		await reached("each finds each other one", () => everyone(all, "lookup"));
		await Promise.all(all.map((m) => m.node.send("clock 0")));
		report("each finds each other one, with a token or without  ", "");

		/** Whom these name if asked for the servers nearest to each node of `about`; none of `about` may be there. */
		const named = async (some: Checked[], about: Checked[]) => {
			const errors: string[] = [];
			for (const m of some)
				for (const a of about) {
					const { reply } = await dhtAsk(spy, { ip: LOOP, port: m.node.port }, { kind: "find_node", target: dhtNodeId(kNet, identityOf(a.n).peerId) });
					const peers = "contacts" in reply ? reply.contacts.map((c) => peerIdText(c.peerId)) : [];
					const bad = about.filter((x) => peers.includes(x.node.peer));
					if (peers.length === 0 || bad.length > 0) errors.push(`${m.name} names ${bad.map((x) => x.name).join() || "nobody"}`);
				}
			return errors.join("; ");
		};
		await sleep(1000); // long enough for a stranger to come into a table, if one could
		// who started while the first one was alone searches again after 5 s (2.4)
		let strangerCounts: string[] = [];
		await until("the others know the nine", async () => (strangerCounts = (await counts(strangers)).filter((s) => !/^contacts=(9|1\d)$/.test(s))).length === 0).catch(() => {});
		report("only the nine with a token know and name each other  ", [await wrong(nine, 8), await named(nine, strangers), ...strangerCounts].filter(Boolean).join("; "));

		const [rest, revoked] = [of("stays", "ends"), of("revoked")];
		const entries = await Promise.all(revoked.map(async (m, i) => signRevocation(root, i + 1, (await inspectToken(m.token, root.rootId)).blocks[0]!.revocationId, 0)));
		const refused: string[] = [];
		for (const [i, by] of strangers.entries()) for (const m of rest) {
			const line = `revoke ${m.node.peer} ${toHex(entries[i]!)}`;
			const r = await by.node.send(line);
			if (r !== "ok") refused.push(`${by.name} → ${m.name}: ${r}`);
		}
		const atOnce = await wrong(rest, 5);
		await sleep(1500);
		report("three tokens revoked: gone at once, and they stay away  ", [...refused, atOnce, await wrong(rest, 5), await named(rest, revoked)].filter(Boolean).join("; "));

		const [stays, ends] = [of("stays"), of("ends")];
		await Promise.all(all.map((m) => m.node.send(`clock ${2 * HOUR - 10_000 - (Date.now() - started)}`)));
		const before = await wrong(stays, 5);
		await Promise.all(all.map((m) => m.node.send(`clock ${2 * HOUR}`)));
		const ended = await wrong(stays, 2);
		await sleep(1500);
		report("three tokens over: until then in the table, then gone  ", [before && `before: ${before}`, ended, await wrong(stays, 2)].filter(Boolean).join("; "));
	} finally {
		await closeDht(spy);
		await Promise.all(all.filter(Boolean).map((m) => stop(m.node.child)));
	}
}

export async function attackers(): Promise<void> {
	const [now, wanted] = [Date.now(), identityOf(0x63)];
	const day = Math.floor(now / DAY);
	const entry = createDhtEntry(wanted, kNet, [parseMultiaddr("/ip4/192.0.2.99/tcp/4100")], 3600, now, day, random(12));
	const target = dhtTarget(dhtBlindKey(kNet, wanted.peerId, day));
	const idAt = (n: number) => dhtNodeId(kNet, identityOf(n).peerId);
	const sorted = Array.from({ length: 40 }, (_, i) => i + 1).sort((a, b) => dhtCompareDistance(target, idAt(a), idAt(b)));
	const evil = await Promise.all(sorted.slice(0, 12).map((n) => service(n)));
	const asker = await service(0x4f, false);
	const honest = {} as Record<Lang, Member>;
	try {
		for (const s of evil) for (const x of evil) if (x !== s) dhtHint(s, { peerId: x.options.identity.peerId, ip: LOOP, port: x.port });
		for (const [i, lang] of langs.entries()) {
			const bootstrap = Object.values(honest).map((m) => `/ip4/127.0.0.1/udp/${m.node.port}`);
			const seed = toHex(new Uint8Array(32).fill(sorted.at(-1 - i)!)) + "\n";
			const node = await startNode(lang, { mode: "server", bootstrap }, { limits: LIMITS, connect: { lookup: false } }, (path) => writeFileSync(join(dirname(path), "node.seed"), seed));
			honest[lang] = { name: lang, lang, node };
		}
		await until("the attackers know each other", async () => evil.every((s) => dhtContactCount(s) === 11));
		await until("the honest ones know each other", async () => (await Promise.all(langs.map((l) => honest[l].node.send("status")))).every((s) => s.includes("contacts=2")));
		const keeper = honest.rust.node;
		const { reply } = await dhtAsk(asker, { ip: LOOP, port: keeper.port }, { kind: "store", entry });
		if (reply.kind !== "store" || reply.result !== "ok") throw new Error("the entry is not stored");
		const start = [...evil.slice(0, 8).map((s) => s.port), honest.ts.node.port, honest.go.node.port].map((port) => `127.0.0.1:${port}`);
		for (const lang of langs) {
			const search = (paths: number) => run(lang, ["find", APP_KEY, String(paths), peerIdText(wanted.peerId), ...start]);
			// one path is lost unless the honest ones happen to answer first
			let one = "";
			for (let i = 0; one !== "none" && i < 5; i++) one = await search(1);
			const three = await search(3);
			report(`${lang.padEnd(6)}1 path: ${one}, 3 paths: ${three}  `, one === "none" && three === "/ip4/192.0.2.99/tcp/4100" ? "" : "unexpected");
		}
	} finally {
		await Promise.all([asker, ...evil].map((s) => closeDht(s)));
		await Promise.all(Object.values(honest).map((m) => stop(m.node.child)));
	}
}
