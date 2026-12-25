/**
 * What a node does in the Mainline DHT by itself (SPEC 2.5, PLANUNG DH22–DH24): finds its first
 * contacts, publishes its entry and keeps `mainline.cache`. One loop does one thing after the other
 * every `DHT_TICK_MS`, or at once when it is woken. Same behaviour as go/mainline_run.go and
 * rust/src/mainline_run.rs.
 *
 * Nobody looks whether the entry is still there, as the own DHT does: publishing begins with a
 * search for the own entry anyway, the nodes keep it for two hours, and it goes out every hour.
 */
import { lookup as dnsLookup } from "node:dns/promises";
import { isIP } from "node:net";
import { equalBytes } from "./bytes.ts";
import { type DhtCached, dhtCacheMerge, saveDhtCache } from "./dht-cache.ts";
import { DHT_CACHE_MS, DHT_START_CONTACTS, DHT_TICK_MS, type DhtState } from "./dht-run.ts";
import { dhtScheduleChanged, dhtScheduleDone, dhtScheduleDue, type DhtSchedule, dhtStartRetryMs } from "./dht-schedule.ts";
import { dhtUsable } from "./dht-table.ts";
import type { Identity } from "./identity.ts";
import { loadMainlineCache } from "./mainline-cache.ts";
import { createMainlineEntry, mainlineFits, mainlineKey, mainlineTarget, openMainlineEntry } from "./mainline-entry.ts";
import { mainlineFind } from "./mainline-lookup.ts";
import { closeMainline, type MainlineAddress, mainlineAsk, mainlineContactCount, mainlineNode, mainlineRandomId, type MainlineService, mainlineTable } from "./mainline-service.ts";
import { ipBytes } from "./mdns.ts";

/** An entry goes out again after this; the nodes keep it for two hours. */
export const MAINLINE_PUBLISH_MS = 3_600_000;
/** Without a search for this long there is one for a random target, so that the contacts stay fresh. */
export const MAINLINE_REFRESH_MS = 3_600_000;
/** How long the names of the start contacts may take, all together. */
export const MAINLINE_DNS_MS = 5000;

export type MainlineRunOptions = {
	identity: Identity;
	/** Network keys under which the node publishes: the one that applies, before a switch also the next (2.6). */
	kNets: () => Uint8Array[];
	/** Addresses to publish, asked at every tick; empty: nothing goes out. */
	addrs: () => Uint8Array[];
	/** `"bootstrap"` from node.json, `host:port`. */
	bootstrap: string[];
	/** Path of `mainline.cache`; without it the contacts are lost at the end. */
	cache?: string;
	/** Tests: another time than `DHT_TICK_MS`. */
	tickMs?: number;
	/** Random numbers in [0, 1). */
	random?: () => number;
};

/** What goes out under one network key: `published` nodes took the last entry, `seqs` is its `seq` per day. */
export type MainlineName = { kNet: Uint8Array; schedule: DhtSchedule; published: number; seqs: Map<number, number> };

/** The Mainline DHT of a running node; `closeMainlineRun` ends it. */
export type MainlineRun = {
	service: MainlineService;
	options: MainlineRunOptions;
	state: DhtState;
	/** One per network key, first the one that applies. */
	names: MainlineName[];
	/** The addresses in the last own entry. */
	addrs: Uint8Array[];
	/** They fit into no entry: nothing goes out until they change. */
	tooLarge: boolean;
	/** Contacts from `mainline.cache`, the ID in `peerId`. */
	cached: DhtCached[];
	/** Attempts in a row without a contact, and when the next one is due (clock). */
	fails: number;
	retry: number;
	/** When `mainline.cache` was written last (clock). */
	saved: number;
	timer?: NodeJS.Timeout;
	running?: Promise<void>;
	again: boolean;
};

/** Starts the loop for a running client. */
export function startMainlineRun(service: MainlineService, options: MainlineRunOptions): MainlineRun {
	const r: MainlineRun = {
		service,
		options,
		state: "starting",
		names: [],
		addrs: [],
		tooLarge: false,
		cached: options.cache ? loadMainlineCache(options.cache, service.now()) : [],
		fails: 0,
		retry: service.clock(),
		saved: service.clock(),
		again: false,
	};
	r.timer = setInterval(() => mainlineWake(r), options.tickMs ?? DHT_TICK_MS);
	r.timer.unref();
	mainlineWake(r);
	return r;
}

/** Ends the loop, writes `mainline.cache` and closes the client. */
export async function closeMainlineRun(r: MainlineRun): Promise<void> {
	clearInterval(r.timer);
	save(r);
	await closeMainline(r.service);
}

/** Looks now whether something is due, not only at the next tick. */
export function mainlineWake(r: MainlineRun): void {
	if (r.service.closed) return;
	if (r.running) {
		r.again = true;
		return;
	}
	r.again = false;
	r.running = tick(r)
		.catch(() => {}) // the next tick tries again
		.finally(() => {
			r.running = undefined;
			if (r.again) mainlineWake(r);
		});
}

/**
 * State for `admin.status` (DH24): `published` are the nodes that took the last own entry;
 * `tooLarge`: the own addresses fit into no entry, so nothing goes out.
 */
export type MainlineRunStatus = { state: DhtState; contacts: number; published: number; tooLarge: boolean };

export const mainlineRunStatus = (r: MainlineRun): MainlineRunStatus => ({ state: r.state, contacts: mainlineContactCount(r.service), published: r.names[0]?.published ?? 0, tooLarge: r.tooLarge });

async function tick(r: MainlineRun): Promise<void> {
	const s = r.service;
	if (s.silent) {
		save(r); // they stay start contacts
		s.table = mainlineTable(s.loopback);
		s.silent = false;
	}
	if (mainlineContactCount(s) === 0) {
		if (r.state === "ready") r.state = "alone";
		if (s.clock() >= r.retry) {
			await askStart(r);
			r.fails++;
			r.retry = s.clock() + dhtStartRetryMs(r.fails);
		}
	}
	if (mainlineContactCount(s) === 0) r.state = "alone";
	else {
		if (r.state !== "ready" || s.clock() - s.searched >= MAINLINE_REFRESH_MS) await mainlineFind(s, mainlineRandomId());
		if (s.silent) return; // the start contact is gone again
		if (r.state !== "ready") {
			r.state = "ready";
			[r.fails, r.retry] = [0, s.clock()];
			changed(r);
		}
		await publish(r);
	}
	if (s.clock() - r.saved >= DHT_CACHE_MS) save(r);
}

const random = (r: MainlineRun) => (r.options.random ?? Math.random)();

const systemLookup = async (host: string) => (await dnsLookup(host, { all: true, family: 4 })).map((a) => a.address);

/**
 * The IPv4 addresses of the start contacts, in their order. All names are looked up at the same
 * time; one without an answer after `timeoutMs` is left out. On loopback no name is looked up.
 */
export async function mainlineResolve(loopback: boolean, contacts: string[], lookup: (host: string) => Promise<string[]> = systemLookup, timeoutMs: number = MAINLINE_DNS_MS): Promise<MainlineAddress[]> {
	let timer: NodeJS.Timeout | undefined;
	const late = new Promise<string[]>((r) => (timer = setTimeout(() => r([]), timeoutMs)));
	const one = async (text: string): Promise<MainlineAddress[]> => {
		const at = text.lastIndexOf(":");
		const [host, port] = [text.slice(0, at), Number(text.slice(at + 1))];
		const ips = isIP(host) ? [host] : loopback ? [] : await Promise.race([lookup(host).catch(() => []), late]);
		return ips.map((ip) => ({ ip: ipBytes(ip)!, port }));
	};
	try {
		return (await Promise.all(contacts.map(one))).flat();
	} finally {
		clearTimeout(timer);
	}
}

/** Asks the start contacts until enough have answered: those of `mainline.cache`, then those of node.json. */
async function askStart(r: MainlineRun): Promise<void> {
	const s = r.service;
	let answers = 0;
	const ask = async (list: MainlineAddress[]) => {
		const worker = async () => {
			for (let to = list.shift(); to && answers < DHT_START_CONTACTS && !s.closed; to = list.shift()) {
				if (!dhtUsable(s.table, mainlineNode(to.id ?? mainlineRandomId(), to.ip, to.port))) continue;
				if (await mainlineAsk(s, to, mainlineRandomId(), { kind: "ping" })) answers++;
			}
		};
		await Promise.all(Array.from({ length: DHT_START_CONTACTS }, worker));
	};
	await ask(r.cached.map((c) => ({ ip: c.ip, port: c.port, id: c.peerId })));
	if (answers < DHT_START_CONTACTS) await ask(await mainlineResolve(s.loopback, r.options.bootstrap));
}

const sameList = (a: Uint8Array[], b: Uint8Array[]) => a.length === b.length && a.every((x, i) => equalBytes(x, b[i]!));

/** Every entry goes out again. */
function changed(r: MainlineRun): void {
	for (const n of r.names) dhtScheduleChanged(n.schedule, r.service.now(), random(r));
}

/** Publishes under each network key what is due. An entry under a key that is over ends by itself after two hours. */
async function publish(r: MainlineRun): Promise<void> {
	const s = r.service;
	const kNets = r.options.kNets();
	r.names = kNets.map((kNet) => r.names.find((n) => equalBytes(n.kNet, kNet)) ?? { kNet, schedule: new Map(), published: 0, seqs: new Map() });
	const addrs = r.options.addrs();
	if (!sameList(addrs, r.addrs)) {
		r.addrs = addrs;
		r.tooLarge = addrs.length > 0 && !mainlineFits(r.options.identity.peerId, kNets[0]!, addrs);
		changed(r);
	}
	for (const n of r.names) {
		if (addrs.length === 0 || r.tooLarge) n.published = 0;
		else await publishName(r, n, addrs);
		if (s.closed) return;
	}
}

/** Publishes the entry of one day if it is due: a search for its place, then `put` to the nearest nodes. */
async function publishName(r: MainlineRun, n: MainlineName, addrs: Uint8Array[]): Promise<void> {
	const s = r.service;
	const { identity } = r.options;
	const { kNet } = n;
	const day = dhtScheduleDue(n.schedule, s.now(), random(r));
	if (day === undefined) return;
	const mKey = mainlineKey(kNet, identity.peerId, day);
	let seen = n.seqs.get(day) ?? 0;
	const take = (e: Parameters<typeof openMainlineEntry>[0]): boolean => {
		if ("error" in openMainlineEntry(e, mKey, identity.peerId, kNet, s.now())) return false;
		seen = Math.max(seen, e.seq); // from before a restart
		return true;
	};
	const found = await mainlineFind(s, mainlineTarget(mKey), { take });
	const seq = Math.max(Math.floor(s.now() * 1000), seen + 1);
	const entry = createMainlineEntry(identity, kNet, addrs, seq, day, crypto.getRandomValues(new Uint8Array(12)));
	for (const d of n.seqs.keys()) if (d < day - 1) n.seqs.delete(d);
	n.seqs.set(day, seq);
	const taken = await Promise.all(found.nodes.map(async ({ node, token }) => (token ? await mainlineAsk(s, node, found.id, { kind: "put", token, entry }) : undefined)));
	n.published = taken.filter((a) => a).length;
	dhtScheduleDone(n.schedule, day, s.now(), n.published > 0);
	const e = n.schedule.get(day);
	if (e && n.published > 0) e.due = s.now() + MAINLINE_PUBLISH_MS;
}

function save(r: MainlineRun): void {
	const s = r.service;
	if (s.closed) return;
	r.saved = s.clock();
	const contacts = s.table.buckets.flatMap((b) => b.contacts.map((c): DhtCached => ({ peerId: c.node.id, ip: c.node.ip, port: c.node.port, seen: c.lastSeen })));
	r.cached = dhtCacheMerge(contacts, r.cached, s.now());
	if (!r.options.cache) return;
	try {
		saveDhtCache(r.options.cache, r.cached);
	} catch {
		// not writable: the start contacts of node.json remain
	}
}
