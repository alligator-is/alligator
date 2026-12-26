/**
 * What a node does in the DHT by itself (SPEC 2.4, PLANUNG DH13, DH17, DH19): finds its first
 * contacts, publishes its entries and looks after them, asks quiet buckets, keeps `dht.cache`. One
 * loop does one thing after the other every `DHT_TICK_MS`, or at once when it is woken. Same
 * behaviour as go/dht_run.go and rust/src/dht_run.rs.
 */
import { lookup as dnsLookup } from "node:dns/promises";
import { isIP } from "node:net";
import { equalBytes, toHex } from "./bytes.ts";
import { dhtBootstrapTarget, type DhtBootstrap } from "./config-dht.ts";
import { type DhtCached, dhtCacheMerge, loadDhtCache, saveDhtCache } from "./dht-cache.ts";
import { createDhtEntry, dhtTarget } from "./dht-entry.ts";
import { dhtLookMs, type DhtPlaced, dhtPlaced, dhtPlacedWithout, dhtSign, dhtSignAt, dhtStillKept } from "./dht-kept.ts";
import { dhtFind } from "./dht-lookup.ts";
import { dhtDay, dhtScheduleChanged, dhtScheduleDone, dhtScheduleDue, type DhtSchedule, dhtStartRetryMs } from "./dht-schedule.ts";
import { dhtBucketTarget } from "./dht-search.ts";
import { closeDht, dhtAsk, dhtContactCount, dhtForget, dhtIsServer, dhtKeep, dhtPingLater, dhtReach, dhtStatus, type DhtAddress, type DhtService } from "./dht-service.ts";
import { dhtDropContacts, type DhtTableContact } from "./dht-table.ts";
import { dhtPrune, dhtRenew } from "./dht-verify.ts";
import type { PeerId } from "./identity.ts";
import { OWN_RECORD_TTL_S } from "./lookup.ts";
import { ipBytes } from "./mdns.ts";
import { parseMultiaddr } from "./multiaddr.ts";

/** How often the loop looks whether something is due. */
export const DHT_TICK_MS = 5_000;
/** A bucket without a search for this long gets a request. */
export const DHT_REFRESH_MS = 3_600_000;
/** How often `dht.cache` is written. */
export const DHT_CACHE_MS = 600_000;
/** Start contacts asked at the same time; as many answers are enough. */
export const DHT_START_CONTACTS = 8;
/** With fewer contacts than `DHT_START_CONTACTS` a node looks for its own ID again, first after this. */
export const DHT_FEW_MS = 5_000;
/** Waiting time after `searches` further ones: 5, 10, 20 … s, at most as long as for a quiet bucket. */
export const dhtFewMs = (searches: number): number => Math.min(DHT_FEW_MS * 2 ** Math.min(searches, 20), DHT_REFRESH_MS);
/** With twice as many contacts as last time an entry goes out again, at the earliest after this. */
export const DHT_GROWN_MS = 60_000;

/** `starting`: no attempt is over yet; `ready`: has contacts; `alone`: nobody has answered. */
export type DhtState = "starting" | "ready" | "alone";

export type DhtRunOptions = {
	/** Addresses to publish, asked at every tick; empty: nothing goes out. */
	addrs: () => Uint8Array[];
	/** `"bootstrap"` from node.json, multiaddr text. */
	bootstrap?: string[];
	/** Path of `dht.cache`; without it the contacts are lost at the end. */
	cache?: string;
	/** Start contacts instead of those of `dht.cache`: the servers of the same network under another key (2.6). */
	contacts?: DhtCached[];
	/** Tests: another time than `DHT_TICK_MS`. */
	tickMs?: number;
	/** Random numbers in [0, 1). */
	random?: () => number;
};

/** The DHT of a running node; `closeDhtRun` ends it. */
export type DhtRun = {
	service: DhtService;
	options: DhtRunOptions;
	state: DhtState;
	schedule: DhtSchedule;
	/** Servers that took the last entry. */
	published: number;
	/** `seq` of the last own entry. */
	seq: number;
	/** The addresses in the last own entry. */
	addrs: Uint8Array[];
	/** Contacts in the table when a server last took an entry, 0 = none yet, and when that was. */
	known: number;
	sent: number;
	/** Contacts from `dht.cache`. */
	cached: DhtCached[];
	/** Attempts in a row without a contact, and when the next one is due (clock). */
	fails: number;
	retry: number;
	/** Searches for the own ID since the state is `ready`, because there are few contacts, and when the next one is due (clock). */
	few: number;
	more: number;
	/** When the start contacts were last asked (clock). */
	asked: number;
	/** The own entries per day as they went out, when one of those servers is asked for today's next (clock), and how often in a row it was gone. */
	placed: Map<number, DhtPlaced>;
	look: number;
	losses: number;
	/** The role at the last tick. */
	server: boolean;
	/** When `dht.cache` was written last (clock). */
	saved: number;
	timer?: NodeJS.Timeout;
	running?: Promise<void>;
	again: boolean;
};

/** Starts the loop for a running service. */
export function startDhtRun(service: DhtService, options: DhtRunOptions): DhtRun {
	const r: DhtRun = {
		service,
		options,
		state: "starting",
		schedule: new Map(),
		published: 0,
		seq: 0,
		addrs: [],
		known: 0,
		sent: 0,
		cached: options.contacts ?? (options.cache ? loadDhtCache(options.cache, service.now()) : []),
		fails: 0,
		retry: service.clock(),
		few: 0,
		more: 0,
		asked: -Infinity,
		placed: new Map(),
		look: 0,
		losses: 0,
		server: false,
		saved: service.clock(),
		again: false,
	};
	r.timer = setInterval(() => dhtWake(r), options.tickMs ?? DHT_TICK_MS);
	r.timer.unref();
	dhtWake(r);
	return r;
}

/** Ends the loop, writes `dht.cache` and closes the service. */
export async function closeDhtRun(r: DhtRun): Promise<void> {
	clearInterval(r.timer);
	save(r);
	await closeDht(r.service);
}

/** Looks now whether something is due, not only at the next tick. */
export function dhtWake(r: DhtRun): void {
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
			if (r.again) dhtWake(r);
		});
}

/** State for `admin.status` (DH19). */
export type DhtRunStatus = {
	mode: "server" | "client";
	state: DhtState;
	contacts: number;
	/** Contacts that have shown a token; null without `"verify"`. */
	verified: number | null;
	/** Entries for others. */
	stored: number;
	/** Servers that took the last own entry. */
	published: number;
	/** Unsolicited requests of the last hour. */
	inbound: number;
};

export function dhtRunStatus(r: DhtRun): DhtRunStatus {
	const s = dhtStatus(r.service);
	return { mode: s.server ? "server" : "client", state: r.state, contacts: s.contacts, verified: s.verified, stored: s.stored, published: r.published, inbound: s.inbound };
}

/** Forgets the contact with this peer ID, in the table, in `dht.cache` and as server with the own entry, and its checks (13.4). True if there was any of it. */
export function dhtForgetPeer(r: DhtRun, peer: PeerId): boolean {
	const cached = r.cached.some((c) => equalBytes(c.peerId, peer));
	r.cached = r.cached.filter((c) => !equalBytes(c.peerId, peer));
	let took = false;
	for (const [day, p] of r.placed) {
		const others = dhtPlacedWithout(p, peer);
		took ||= others?.takers.length !== p.takers.length;
		if (others) r.placed.set(day, others);
		else r.placed.delete(day);
	}
	const known = dhtForget(r.service, peer);
	save(r);
	return known || cached || took;
}

/** The address of `dht.cache` or the table for a peer (13.4), replacements included, or that of a server with the own entry. */
export function dhtKnownPeer(r: DhtRun, peer: PeerId): { ip: Uint8Array; port: number; seen: number } | undefined {
	const table = r.service.table.buckets.flatMap((b) => [...b.contacts, ...b.replacements].map(cachedOf));
	const takers = [...r.placed.values()].flatMap((p) => p.takers.map((n) => ({ peerId: n.peerId, ip: n.ip, port: n.port, seen: p.seq })));
	const c = [...dhtCacheMerge(contacts(r), r.cached, r.service.now()), ...table, ...takers].find((x) => equalBytes(x.peerId, peer));
	return c && { ip: c.ip, port: c.port, seen: c.seen };
}

/** A server that a connected peer has named (`node.dht.info`): asked at once. */
export async function dhtMeet(r: DhtRun, to: DhtAddress): Promise<void> {
	await dhtReach(r.service, to);
	if (r.state !== "ready") dhtWake(r);
}

async function tick(r: DhtRun): Promise<void> {
	const s = r.service;
	const server = dhtIsServer(s);
	const turned = server && !r.server; // others learn of a new server by its requests
	r.server = server;
	dhtPrune(s);
	if (r.state === "ready" && (await entryLost(r))) dhtScheduleChanged(r.schedule, s.now(), random(r));
	if (r.state === "ready") await nobodyAnswers(r);
	if (dhtContactCount(s) === 0) {
		if (r.state === "ready") {
			r.state = "alone";
			r.retry = s.clock();
		}
		if (s.clock() >= r.retry) {
			await askStart(r);
			r.fails++;
			r.retry = s.clock() + dhtStartRetryMs(r.fails);
		}
	}
	if (dhtContactCount(s) === 0) r.state = "alone";
	else if (r.state !== "ready" || turned) {
		await dhtFind(s, s.table.self);
		if (r.state !== "ready") {
			r.state = "ready";
			[r.fails, r.retry] = [0, s.clock()];
			r.few = 0;
			r.more = s.clock() + dhtFewMs(0);
			s.searches.buckets.clear(); // now every bucket with a contact
			dhtScheduleChanged(r.schedule, s.now(), random(r));
		}
	} else {
		// the start contact may have been alone at the first search
		const few = dhtContactCount(s) < DHT_START_CONTACTS && s.clock() >= r.more;
		if (few) r.more = s.clock() + dhtFewMs(++r.few);
		// after a disturbance two parts of a network would stay apart: each names only its own
		const news = (few || s.clock() - r.asked >= DHT_REFRESH_MS) && (await askStart(r)).grown;
		if (few || news) await dhtFind(s, s.table.self);
	}
	await publish(r);
	await refresh(r);
	dhtPingLater(s);
	dhtRenew(s);
	if (dropEnded(r) || s.clock() - r.saved >= DHT_CACHE_MS) save(r);
}

/** Looks after today's entry if it is time or there is a sign. True: it has to go out again. */
async function entryLost(r: DhtRun): Promise<boolean> {
	const s = r.service;
	const today = dhtDay(s.now());
	for (const day of r.placed.keys()) if (day < today || day > today + 1) r.placed.delete(day);
	const p = r.placed.get(today);
	if (!p || r.schedule.get(today)?.fails) return false; // after a failure publishing has its own waiting time
	if (dhtSign(p, s.table)) r.look = Math.min(r.look, dhtSignAt(p, r.losses, s.clock(), random(r)));
	if (s.clock() < r.look) return false;
	const kept = await dhtStillKept(s, p, random(r));
	r.losses = kept ? 0 : r.losses + 1;
	r.look = s.clock() + dhtLookMs(r.losses, random(r));
	return !kept;
}

/**
 * Many contacts in a row have not answered, and nobody else has. If start contacts at other addresses do,
 * it is not the own network: the contacts are gone, and the node begins anew with those.
 */
async function nobodyAnswers(r: DhtRun): Promise<void> {
	const s = r.service;
	if (s.silent.size === 0) [r.fails, r.retry] = [0, s.clock()];
	const contacts = dhtContactCount(s);
	if (contacts === 0 || s.silent.size < Math.min(DHT_START_CONTACTS, contacts) || s.clock() < r.retry) return;
	save(r); // they stay start contacts
	const { places } = await askStart(r);
	if (places.size === 0) {
		r.fails++;
		r.retry = s.clock() + dhtStartRetryMs(r.fails);
		return;
	}
	// only those that were asked: the others may still be there
	dhtDropContacts(s.table, (n) => places.has(placeOf(n)) || !s.silent.has(toHex(n.id)));
	r.state = "alone"; // from here on as after the start
}

const random = (r: DhtRun) => (r.options.random ?? Math.random)();

/** The IPs of a start contact; a name may have several (one per server). */
async function resolve(b: DhtBootstrap): Promise<string[]> {
	if (isIP(b.host)) return [b.host];
	const family = b.network === "udp4" ? 4 : b.network === "udp6" ? 6 : 0;
	return (await dnsLookup(b.host, { all: true, family }).catch(() => [])).map((a) => a.address);
}

const placeOf = (c: DhtAddress) => `${toHex(c.ip)} ${c.port}`;

/**
 * Asks the start contacts that are not in the table, first those of `dht.cache`, until enough have
 * answered. Returns the addresses that have, and whether the table has grown.
 */
async function askStart(r: DhtRun): Promise<{ places: Set<string>; grown: boolean }> {
	r.asked = r.service.clock();
	const known = new Set(contacts(r).map(placeOf));
	let list: DhtAddress[] = r.cached.map((c) => ({ ip: c.ip, port: c.port, peerId: c.peerId }));
	for (const text of r.options.bootstrap ?? []) {
		const b = dhtBootstrapTarget(parseMultiaddr(text));
		for (const ip of await resolve(b)) list.push({ ip: ipBytes(ip)!, port: b.port, ...(b.peerId ? { peerId: b.peerId } : {}) });
	}
	list = list.filter((c) => !known.has(placeOf(c)));
	const own = r.service.options.identity.peerId;
	const places = new Set<string>();
	const worker = async () => {
		for (let to = list.shift(); to && places.size < DHT_START_CONTACTS && !r.service.closed; to = list.shift()) {
			const peer = await dhtReach(r.service, to);
			if (peer && !equalBytes(peer, own)) places.add(placeOf(to)); // a name may lead to the node itself
		}
	};
	await Promise.all(Array.from({ length: DHT_START_CONTACTS }, worker));
	return { places, grown: dhtContactCount(r.service) > known.size };
}

const sameList = (a: Uint8Array[], b: Uint8Array[]) => a.length === b.length && a.every((x, i) => equalBytes(x, b[i]!));

/** Publishes the entry of one day if it is due. */
async function publish(r: DhtRun): Promise<void> {
	const s = r.service;
	const addrs = r.options.addrs();
	const contacts = dhtContactCount(s);
	// in a network that starts all at once the first entry went to few servers, not to the nearest
	const grown = r.known > 0 && contacts >= 2 * r.known && Math.abs(s.now() - r.sent) >= DHT_GROWN_MS;
	if (grown || !sameList(addrs, r.addrs)) {
		if (grown) r.known = contacts;
		r.addrs = addrs;
		dhtScheduleChanged(r.schedule, s.now(), random(r));
	}
	if (addrs.length === 0) {
		r.published = 0;
		return;
	}
	const day = dhtScheduleDue(r.schedule, s.now(), random(r));
	if (day === undefined) return;
	r.seq = Math.max(s.now(), r.seq + 1);
	const entry = createDhtEntry(s.options.identity, s.options.kNet, addrs, OWN_RECORD_TTL_S, r.seq, day, crypto.getRandomValues(new Uint8Array(12)));
	// a server keeps its own entry like one of another; it does not ask itself
	if (dhtIsServer(s)) dhtKeep(s, entry, ipBytes("127.0.0.1")!);
	const target = dhtTarget(entry.blindKey);
	const servers = await dhtFind(s, target);
	const results = await Promise.all(servers.map((n) => dhtAsk(s, n, { kind: "store", entry }).then((a) => (a.reply.kind === "store" ? a.reply.result : undefined), () => undefined)));
	const takers = servers.filter((_, i) => results[i] === "ok" || results[i] === "known");
	r.published = takers.length;
	if (takers.length > 0) {
		[r.known, r.sent] = [contacts, s.now()];
		r.placed.set(day, dhtPlaced(s, day, target, r.seq, takers));
		if (day === dhtDay(s.now())) r.look = s.clock() + dhtLookMs(r.losses, random(r));
	}
	dhtScheduleDone(r.schedule, day, s.now(), takers.length > 0);
}

/** Asks one bucket that had no search for an hour: a random target in it, at its first contact. */
async function refresh(r: DhtRun): Promise<void> {
	const s = r.service;
	const at = s.searches.buckets;
	const i = s.table.buckets.findIndex((b, i) => b.contacts.length > 0 && s.clock() - (at.get(i) ?? -Infinity) >= DHT_REFRESH_MS);
	if (i < 0) return;
	at.set(i, s.clock());
	const target = dhtBucketTarget(s.table.self, i, crypto.getRandomValues(new Uint8Array(32)));
	await dhtAsk(s, s.table.buckets[i]!.contacts[0]!.node, { kind: "find_node", target }).catch(() => {});
	// in a new node all are due at once: one after the other, without waiting for the next tick
	r.again = true;
}

const cachedOf = (c: DhtTableContact): DhtCached => ({ peerId: c.node.peerId, ip: c.node.ip, port: c.node.port, seen: c.lastSeen });
/** The contacts in the table, as they stand in `dht.cache`. */
export const dhtContacts = (r: DhtRun): DhtCached[] => dhtCacheMerge(contacts(r), r.cached, r.service.now());
const contacts = (r: DhtRun): DhtCached[] => r.service.table.buckets.flatMap((b) => b.contacts.map(cachedOf));

/** With `verify`: whoever has no right any more is no start contact either. True: `dht.cache` had one of them. */
function dropEnded(r: DhtRun): boolean {
	const ended = r.service.verify?.ended;
	if (!ended?.size) return false;
	const keep = r.cached.filter((c) => !ended.has(toHex(c.peerId)));
	const dropped = keep.length < r.cached.length;
	r.cached = keep;
	ended.clear();
	return dropped;
}

function save(r: DhtRun): void {
	if (r.service.closed) return;
	r.saved = r.service.clock();
	dropEnded(r);
	r.cached = dhtContacts(r);
	if (!r.options.cache) return;
	try {
		saveDhtCache(r.options.cache, r.cached);
	} catch {
		// not writable: the start contacts of node.json remain
	}
}
