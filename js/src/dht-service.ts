/**
 * UDP service of the own DHT (SPEC 2.3, PLANUNG DH2, DH3, DH5, DH6, DH10, DH11, DH16): sends
 * requests of the node, matches their answers, keeps the routing table (`dht-table.ts`) and, as
 * server, answers the requests of others from the table and the store (`dht-store.ts`).
 *
 * - One request, one answer, no handshake; nothing is ever sent again. A packet that is not
 *   exactly right is dropped without an answer.
 * - A server signs its answers, names itself in its requests and stores entries. A client only
 *   asks: it answers nothing, names nothing and stores nothing.
 * - Whoever is named, by itself or by another, gets a `ping` first and comes into the table
 *   only with its signed answer; with `verify` it must also be verified (`dht-verify.ts`).
 * - Around a switch of the network key (2.6) a node has one service per key on the same port:
 *   what a packet opens with says whose it is.
 *
 * Searches are in `dht-lookup.ts`, publishing and start contacts in `dht-run.ts`. Same behaviour
 * as go/dht_service.go and rust/src/dht_service.rs.
 */
import { createSocket, type RemoteInfo, type Socket } from "node:dgram";
import { equalBytes, toHex } from "./bytes.ts";
import { monotonicNow } from "./clock.ts";
import { createDhtGuard, dhtAdmit, dhtAdmitPing, dhtAdmitStore, type DhtGuard, dhtGuardSweep } from "./dht-guard.ts";
import { decodeDhtEntry, dhtNodeId, dhtPacketKey, dhtTarget, encodeDhtEntry, verifyDhtEntry, type DhtEntry } from "./dht-entry.ts";
import { createDhtAnswer, decodeDhtMessage, DHT_MAX_CONTACTS, dhtPacketNonce, encodeDhtAnswer, encodeDhtRequest, openDhtPacket, sealDhtPacket, verifyDhtAnswer, type DhtAnswer, type DhtContact, type DhtMessage, type DhtQuery, type DhtReply, type DhtRequest } from "./dht-message.ts";
import { createDhtStore, DHT_MAX_STORED, DHT_MAX_STORED_PER_IP, dhtNet, dhtStoreGet, dhtStorePut, dhtStoreSweep, type DhtStore, type DhtStoreResult } from "./dht-store.ts";
import { createDhtTable, dhtAnswered, dhtCandidate, dhtCanonicalIp, dhtCloserCount, dhtFailed, dhtIsContact, dhtNearest, dhtRemove, type DhtNode, type DhtTable } from "./dht-table.ts";
import { closeDhtVerify, createDhtVerify, dhtCheck, dhtPaused, dhtPrune, dhtVerified, dhtVerifiedCount, type DhtVerify, dhtVerifyForget, type DhtVerifyOptions } from "./dht-verify.ts";
import { alligatorError, type AlligatorError } from "./errors.ts";
import type { Identity, PeerId } from "./identity.ts";
import { ipKey } from "./limits.ts";
import { ipScope } from "./lookup.ts";
import { ipBytes } from "./mdns.ts";
import { ip6Text } from "./multiaddr.ts";

/** How long a request waits for its answer. */
export const DHT_TIMEOUT_MS = 2000;
/** How often a server drops expired entries. */
export const DHT_SWEEP_MS = 60_000;
/**
 * A server that becomes client keeps the entries for others this long. After a network change its
 * reachability is unknown for a short time (12.2); back in time, it still has them.
 */
export const DHT_KEEP_STORE_MS = 600_000;
/** A request from an address the node itself has asked within this time says nothing about its firewall. */
export const DHT_SOLICITED_MS = 300_000;
const HOUR_MS = 3_600_000;
const MINUTE_MS = 60_000;
/** Attempts to find one free port for all addresses. */
const PORT_TRIES = 10;

/** What `startDht` needs. */
export type DhtServiceOptions = {
	identity: Identity;
	/** Network key, `netKey(appKey)`. */
	kNet: Uint8Array;
	/** IPs to listen on (`dhtListenIps`); empty: every address, IPv6 only if there is any. */
	ips: string[];
	/** UDP port, the same on every IP; 0: any. */
	port: number;
	/** Take any port if `port` is not available (`"port": null`); otherwise that is an error. */
	orAnyPort?: boolean;
	/** Whether the node is a server now (DH2); asked every time it matters. */
	server: () => boolean;
	/** Own TCP port for `ping`; null: none. */
	tcpPort: number | null;
	/** `public`, or `lan` to take private addresses too. */
	scope: "public" | "lan";
	/** Public contacts per /24 or /48 and bucket; 0: no limit. */
	perSubnet: number;
	/** Separate paths of every search, 1 to 4 (`dht-search.ts`); missing: 1. */
	paths?: number;
	/** `"verify"`: take only contacts that have shown a token (`dht-verify.ts`). */
	verify?: DhtVerifyOptions;
	/** Requests per IP and second, `store` per IP and minute, entries in total. */
	limits?: { requestsPerIp?: number; storesPerIp?: number; entries?: number };
	/** Tests: Unix time in ms. */
	now?: () => number;
	/** Tests: clock in ms that is never set back. */
	clock?: () => number;
	/** Tests: another deadline than `DHT_TIMEOUT_MS`. */
	timeoutMs?: number;
};

/** An open request: where it went and what must come back. */
type Open = { ip: Uint8Array; port: number; kind: DhtQuery["kind"]; request: Uint8Array; peerId?: PeerId; done: (r: Outcome) => void };
/** A socket on one address. */
type Bound = { socket: Socket; ip: Uint8Array };

/** Why a request got no answer: its deadline is over, the answer is not valid, the node is closed or has no socket for the address. */
export type DhtAskError = "dht-timeout" | "dht-answer" | "dht-closed" | "dht-address";
type Outcome = DhtAnswer | DhtAskError;

/** The running service of a node; `closeDht` stops it. */
export type DhtService = {
	options: DhtServiceOptions;
	/** UDP port. */
	port: number;
	/** The wanted port that was not available, if `port` is another one. */
	portTaken?: number;
	table: DhtTable;
	/** Entries for others; a client loses them after `DHT_KEEP_STORE_MS`. */
	store: DhtStore;
	/** Since when the node is client (clock), while it still has entries. */
	clientSince?: number;
	guard: DhtGuard;
	kDht: Uint8Array;
	sockets: Bound[];
	/** The services on these sockets, one per network key (2.6); the last one closes them. */
	sharing: Set<DhtService>;
	open: Map<string, Open>;
	/** Nodes with an open `ping`. */
	pings: Set<string>;
	/** Nodes whose `ping` the limit has put off, for `dhtPingLater`. */
	later: Map<string, DhtNode>;
	/** Addresses the node has asked, with the time (clock). */
	asked: Map<string, number>;
	/** Unsolicited requests per minute of the clock, of the last hour. */
	inbound: Map<number, number>;
	/** Own searches: running and waiting ones, and the time of the last one per bucket (clock); see `dht-lookup.ts`. */
	searches: { running: number; waiting: (() => void)[]; buckets: Map<number, number> };
	/** Contacts (ID as hex) that did not answer since somebody who counts last did. */
	silent: Set<string>;
	/** Who has shown a token, only with `verify`. */
	verify?: DhtVerify;
	sweep?: NodeJS.Timeout;
	closed: boolean;
	now: () => number;
	clock: () => number;
};

/** Where a request goes. Without `peerId` the first valid answer counts, whoever signed it. */
export type DhtAddress = { ip: Uint8Array; port: number; peerId?: PeerId };

/** An IP as text, IPv6 without brackets. */
export const ipText = (ip: Uint8Array) => (ip.length === 4 ? ip.join(".") : ip6Text(ip));
const random = (n: number) => crypto.getRandomValues(new Uint8Array(n));
const isAny = (ip: Uint8Array) => ip.every((b) => b === 0);

/**
 * The IPs for the DHT out of those the node listens on over TCP: each once (`::ffff:a.b.c.d` as
 * IPv4), and without those that `0.0.0.0` or `::` covers already.
 */
export function dhtListenIps(ips: string[]): string[] {
	const list = [...new Set(ips.map((ip) => ipText(dhtCanonicalIp(ipBytes(ip)!))))];
	const any = (ip: string) => (ip.includes(":") ? "::" : "0.0.0.0");
	return list.filter((ip) => ip === any(ip) || !list.includes(any(ip)));
}

function bind(ip: string, port: number): Promise<Socket> {
	return new Promise((resolve, reject) => {
		const v6 = ip.includes(":");
		const s = createSocket({ type: v6 ? "udp6" : "udp4", ipv6Only: v6 });
		s.once("error", (e) => {
			s.close();
			reject(e);
		});
		s.bind({ address: ip, port, exclusive: true }, () => {
			s.removeAllListeners("error");
			// an error while reading or sending concerns one packet, never the service
			s.on("error", () => {});
			resolve(s);
		});
	});
}

/** Every address, IPv6 only if this machine has it. */
async function everyIp(): Promise<string[]> {
	try {
		(await bind("::", 0)).close();
		return ["0.0.0.0", "::"];
	} catch {
		return ["0.0.0.0"];
	}
}

/** One socket per IP, all with the same port; with 0 the first one gets any. */
async function bindAll(ips: string[], port: number): Promise<Bound[]> {
	const out: Bound[] = [];
	try {
		for (const ip of ips) {
			const at = port === 0 && out[0] ? out[0].socket.address().port : port;
			out.push({ socket: await bind(ip, at), ip: ipBytes(ip)! });
		}
	} catch (e) {
		for (const b of out) b.socket.close();
		throw e;
	}
	return out;
}

/** Opens the sockets and starts the service. */
export async function startDht(o: DhtServiceOptions): Promise<DhtService> {
	const { sockets, port } = await openSockets(o);
	const sharing = new Set<DhtService>();
	for (const b of sockets) {
		b.socket.on("message", (packet: Buffer, from: RemoteInfo) => {
			try {
				for (const s of sharing) if (receive(s, b, new Uint8Array(packet), from)) break;
			} catch {
				// never let a packet end the node
			}
		});
	}
	return createDhtService(o, { sockets, port, sharing, ...(o.port !== 0 && port !== o.port ? { portTaken: o.port } : {}) });
}

/** A second service on the sockets of a running one, for another network key; everything else is as there. */
export function startDhtBeside(s: DhtService, kNet: Uint8Array): DhtService {
	if (s.closed) throw askError("dht-closed");
	const { sockets, port, sharing, portTaken } = s;
	return createDhtService({ ...s.options, kNet }, { sockets, port, sharing, ...(portTaken !== undefined ? { portTaken } : {}) });
}

async function openSockets(o: DhtServiceOptions): Promise<{ sockets: Bound[]; port: number }> {
	const any = o.port === 0 || o.orAnyPort === true;
	const ips = o.ips.length > 0 ? o.ips : await everyIp();
	let sockets: Bound[] | undefined;
	for (let i = 0; !sockets; i++) {
		try {
			sockets = await bindAll(ips, i === 0 ? o.port : 0);
		} catch (e) {
			if (!any || i >= PORT_TRIES) throw alligatorError("dht", `DHT: UDP port ${o.port} is not available: ${(e as Error).message}`);
		}
	}
	return { sockets, port: sockets[0]!.socket.address().port };
}

function createDhtService(o: DhtServiceOptions, at: Pick<DhtService, "sockets" | "port" | "portTaken" | "sharing">): DhtService {
	const s: DhtService = {
		options: o,
		...at,
		table: createDhtTable(dhtNodeId(o.kNet, o.identity.peerId), {
			perSubnet: o.perSubnet,
			lan: o.scope === "lan",
			loopback: at.sockets.every((b) => ipScope(b.ip) === "loopback"),
		}),
		store: emptyStore(o),
		guard: createDhtGuard({ ...(o.limits?.requestsPerIp !== undefined ? { requestsPerIp: o.limits.requestsPerIp } : {}), ...(o.limits?.storesPerIp !== undefined ? { storesPerIp: o.limits.storesPerIp } : {}) }),
		kDht: dhtPacketKey(o.kNet),
		open: new Map(),
		pings: new Set(),
		later: new Map(),
		asked: new Map(),
		inbound: new Map(),
		searches: { running: 0, waiting: [], buckets: new Map() },
		silent: new Set(),
		...(o.verify ? { verify: createDhtVerify(o.verify) } : {}),
		closed: false,
		now: o.now ?? Date.now,
		clock: o.clock ?? monotonicNow,
	};
	s.sharing.add(s);
	s.sweep = setInterval(() => sweep(s), DHT_SWEEP_MS);
	s.sweep.unref();
	return s;
}

/** Ends the service, and closes the sockets if no other one uses them; open requests end with `dht-closed`. */
export async function closeDht(s: DhtService): Promise<void> {
	if (s.closed) return;
	s.closed = true;
	clearInterval(s.sweep);
	if (s.verify) closeDhtVerify(s.verify);
	for (const o of [...s.open.values()]) o.done("dht-closed");
	s.sharing.delete(s);
	if (s.sharing.size > 0) return;
	await Promise.all(s.sockets.map((b) => new Promise<void>((r) => b.socket.close(() => r()))));
}

const emptyStore = (o: DhtServiceOptions) => createDhtStore(o.limits?.entries ?? DHT_MAX_STORED, DHT_MAX_STORED_PER_IP);

/** The role now. A client gives nothing out; what it had stored as server is gone after a while. */
export function dhtIsServer(s: DhtService): boolean {
	const on = s.options.server();
	if (on || s.store.entries.size === 0) delete s.clientSince;
	else if (s.clock() - (s.clientSince ??= s.clock()) >= DHT_KEEP_STORE_MS) s.store = emptyStore(s.options);
	return on;
}

function sweep(s: DhtService): void {
	dhtIsServer(s);
	dhtStoreSweep(s.store, s.now());
	dhtGuardSweep(s.guard, s.clock());
	for (const [key, at] of s.asked) if (s.clock() - at >= DHT_SOLICITED_MS) s.asked.delete(key);
	dropOldInbound(s);
}

const minuteOf = (s: DhtService) => Math.floor(s.clock() / MINUTE_MS);

function dropOldInbound(s: DhtService): void {
	for (const m of s.inbound.keys()) if (minuteOf(s) - m >= HOUR_MS / MINUTE_MS) s.inbound.delete(m);
}

/** Contacts in the table. */
export const dhtContactCount = (s: DhtService): number => s.table.buckets.reduce((n, b) => n + b.contacts.length, 0);

/**
 * What the service is doing: role, UDP port, contacts in the table, how many of them are verified
 * (null without `verify`), entries for others, and the unsolicited requests of the last hour. With
 * a server that number stays 0 if a firewall keeps UDP out.
 */
export function dhtStatus(s: DhtService): { server: boolean; port: number; contacts: number; verified: number | null; stored: number; inbound: number } {
	const server = dhtIsServer(s);
	dropOldInbound(s);
	const verified = dhtVerifiedCount(s);
	return { server, port: s.port, contacts: dhtContactCount(s), verified, stored: s.store.entries.size, inbound: [...s.inbound.values()].reduce((a, b) => a + b, 0) };
}

/** The socket that reaches `ip`: same family, and loopback only from loopback. */
function socketFor(s: DhtService, ip: Uint8Array): Socket | undefined {
	const loopback = ipScope(ip) === "loopback";
	return s.sockets.find((b) => b.ip.length === ip.length && (isAny(b.ip) || (ipScope(b.ip) === "loopback") === loopback))?.socket;
}

/** The node under an address; its ID follows from its peer ID. */
export const dhtNodeAt = (s: DhtService, peerId: PeerId, ip: Uint8Array, port: number, tcpPort: number | null): DhtNode => ({
	id: dhtNodeId(s.options.kNet, peerId),
	peerId,
	ip,
	port,
	tcpPort,
});

const addressKey = (ip: Uint8Array, port: number) => `${toHex(ip)} ${port}`;

/**
 * Sends a request and waits for its answer or the deadline; the table does not learn of it. An
 * answer that `valid` refuses counts as not valid.
 */
function send(s: DhtService, to: DhtAddress, query: DhtQuery, valid?: (r: DhtReply) => boolean): Promise<Outcome> {
	const ip = dhtCanonicalIp(to.ip);
	const socket = socketFor(s, ip);
	if (s.closed) return Promise.resolve("dht-closed");
	if (!socket) return Promise.resolve("dht-address");
	const txid = random(8);
	const o = s.options;
	const sender = dhtIsServer(s) ? { peerId: o.identity.peerId, tcpPort: o.tcpPort } : null;
	const request = encodeDhtRequest({ txid, t: Math.floor(s.now() / 1000), query, sender });
	const packet = sealDhtPacket(s.kDht, request, dhtPacketNonce(random(12)));
	return new Promise((resolve) => {
		const key = toHex(txid);
		const done = (r: Outcome) => {
			clearTimeout(timer);
			s.open.delete(key);
			resolve(typeof r === "string" || !valid || valid(r.reply) ? r : "dht-answer");
		};
		const timer = setTimeout(() => done("dht-timeout"), o.timeoutMs ?? DHT_TIMEOUT_MS);
		s.open.set(key, { ip, port: to.port, kind: query.kind, request, ...(to.peerId ? { peerId: to.peerId } : {}), done });
		s.asked.set(addressKey(ip, to.port), s.clock());
		socket.send(packet, to.port, ipText(ip), () => {}); // not sent counts like no answer
	});
}

/** Tells the table how a request ended and asks whom it names next. */
function settle(s: DhtService, to: DhtAddress, r: Outcome): void {
	if (typeof r === "string") {
		if (to.peerId && (r === "dht-timeout" || r === "dht-answer")) {
			const node = dhtNodeAt(s, to.peerId, to.ip, to.port, null);
			if (r === "dht-timeout" && dhtIsContact(s.table, node)) s.silent.add(toHex(node.id));
			dhtPing(s, dhtFailed(s.table, node));
		}
		return;
	}
	const node = dhtNodeAt(s, r.peerId, to.ip, to.port, r.reply.kind === "ping" ? r.reply.tcpPort : null); // null keeps the known one
	if (!dhtVerified(s, r.peerId)) {
		// it does not count, nor does whom it names; if the table has use for it, it is checked
		if (r.reply.kind === "ping" && dhtCandidate(s.table, node)) void dhtCheck(s, node, { urgent: false });
		return;
	}
	s.silent.clear();
	dhtPing(s, dhtAnswered(s.table, node, s.now()));
	if ("contacts" in r.reply) for (const c of r.reply.contacts) dhtHint(s, c);
}

/** So many nodes wait at most for a `ping` that the limit has put off; beyond, it is left out. */
export const DHT_PINGS_LATER = 64;

/** Asks a node that the table wants to know about, if it has no open `ping`; above the limit it waits for `dhtPingLater`. */
export function dhtPing(s: DhtService, node: DhtNode | undefined): void {
	if (!node || s.closed || !socketFor(s, node.ip) || dhtPaused(s, node)) return;
	const key = `${toHex(node.id)} ${addressKey(node.ip, node.port)}`;
	if (s.pings.has(key)) return;
	if (!dhtAdmitPing(s.guard, s.clock())) {
		if (s.later.size < DHT_PINGS_LATER) s.later.set(key, node);
		return;
	}
	s.later.delete(key);
	s.pings.add(key);
	void send(s, node, { kind: "ping" }).then((r) => {
		s.pings.delete(key); // before the table, which may ask the same node again
		settle(s, node, r);
	});
}

/**
 * From the loop: asks the nodes whose `ping` the limit has put off. In a quiet network nobody may
 * name them again before the next search of their bucket, an hour later.
 */
export function dhtPingLater(s: DhtService): void {
	const nodes = [...s.later.values()];
	s.later.clear();
	for (const node of nodes) dhtPing(s, node);
}

/**
 * Someone has named a server. That is only a hint: it gets a `ping` if the table has use for it,
 * and only its signed answer brings it into the table.
 */
export function dhtHint(s: DhtService, c: DhtContact): void {
	dhtPing(s, dhtCandidate(s.table, dhtNodeAt(s, c.peerId, c.ip, c.port, null)));
}

/**
 * Asks a node that someone waits for (a start contact, a server that a search has heard of) with
 * `ping` and, with `verify`, checks it. The peer ID if it may be a contact.
 */
export async function dhtReach(s: DhtService, to: DhtAddress): Promise<PeerId | undefined> {
	if (to.peerId && dhtPaused(s, dhtNodeAt(s, to.peerId, dhtCanonicalIp(to.ip), to.port, null))) return undefined;
	const a = await dhtAsk(s, to, { kind: "ping" }).catch(() => undefined);
	if (a?.reply.kind !== "ping") return undefined;
	const node = dhtNodeAt(s, a.peerId, to.ip, to.port, a.reply.tcpPort);
	return (await dhtCheck(s, node, { urgent: true })) ? a.peerId : undefined;
}

/**
 * Asks the node at an address and returns its signed answer. The table learns from it: who
 * answers comes in, who does not counts as failed, whom the answer names gets a `ping`.
 * An answer that `valid` refuses (an entry that is not what it should be) counts as failed too.
 * Fails with the code `dht-timeout`, `dht-answer`, `dht-closed` or `dht-address`.
 */
export async function dhtAsk(s: DhtService, to: DhtAddress, query: DhtQuery, valid?: (r: DhtReply) => boolean): Promise<DhtAnswer> {
	const r = await send(s, to, query, valid);
	settle(s, to, r);
	if (typeof r === "string") throw askError(r);
	return r;
}

/** Removes the contact with this peer ID from the table, and what `verify` keeps about it (13.4); true if there was any of it. */
export function dhtForget(s: DhtService, peerId: PeerId): boolean {
	const id = dhtNodeId(s.options.kNet, peerId);
	const known = s.table.buckets.some((b) => [...b.contacts, ...b.replacements].some((c) => equalBytes(c.node.id, id)));
	const checked = dhtVerifyForget(s, peerId);
	s.silent.delete(toHex(id));
	for (const [key, node] of s.later) if (equalBytes(node.id, id)) s.later.delete(key);
	dhtPing(s, dhtRemove(s.table, id));
	return known || checked;
}

function askError(code: DhtAskError): AlligatorError {
	const text = { "dht-timeout": "no answer in time", "dht-answer": "the answer is not valid", "dht-closed": "the node is closed", "dht-address": "no socket for this address" };
	return alligatorError(code, `DHT: ${text[code]}`);
}

/** Reads a packet; false if it is not for this service, so that another one on the socket may look at it. */
function receive(s: DhtService, at: Bound, packet: Uint8Array, from: RemoteInfo): boolean {
	const server = dhtIsServer(s);
	if (s.closed || (!server && s.open.size === 0)) return false; // a client without a question: nothing to read
	const ip = ipBytes(from.address.replace(/%.*$/, ""));
	if (!ip || from.port === 0) return false;
	let m: DhtMessage;
	let raw: Uint8Array;
	try {
		m = decodeDhtMessage((raw = openDhtPacket(s.kDht, packet)));
	} catch {
		return false;
	}
	receiveMessage(s, at, packet, raw, m, dhtCanonicalIp(ip), from, server);
	return true;
}

function receiveMessage(s: DhtService, at: Bound, packet: Uint8Array, raw: Uint8Array, m: DhtMessage, ip: Uint8Array, from: RemoteInfo, server: boolean): void {
	if ("answer" in m) return receiveAnswer(s, m.answer, ip, from.port);
	const r = m.request;
	const source = ipKey(ipText(ip));
	if (!server || dhtAdmit(s.guard, source, dhtNet(ip), toHex(packet.subarray(0, 12)), r.t, Math.floor(s.now() / 1000), s.clock()) !== "ok") return;
	if (s.clock() - (s.asked.get(addressKey(ip, from.port)) ?? -Infinity) >= DHT_SOLICITED_MS) s.inbound.set(minuteOf(s), (s.inbound.get(minuteOf(s)) ?? 0) + 1);
	const answer = encodeDhtAnswer(createDhtAnswer(s.options.identity, raw, r.txid, replyTo(s, r, ip, from.port, source)));
	at.socket.send(sealDhtPacket(s.kDht, answer, dhtPacketNonce(random(12))), from.port, from.address, () => {});
	if (r.sender) dhtPing(s, dhtCandidate(s.table, dhtNodeAt(s, r.sender.peerId, ip, from.port, r.sender.tcpPort)));
}

/**
 * An answer counts only for an own open request, from the address that was asked. The first one
 * decides, so that each request costs at most one check of a signature.
 */
function receiveAnswer(s: DhtService, a: DhtAnswer, ip: Uint8Array, port: number): void {
	const o = s.open.get(toHex(a.txid));
	if (!o || o.port !== port || !equalBytes(o.ip, ip)) return;
	const valid = a.reply.kind === o.kind && (!o.peerId || equalBytes(o.peerId, a.peerId)) && verifyDhtAnswer(o.request, a);
	o.done(valid ? a : "dht-answer");
}

/** What a server says to an accepted request. */
function replyTo(s: DhtService, r: DhtRequest, ip: Uint8Array, port: number, source: string): DhtReply {
	const q = r.query;
	if (q.kind === "ping") return { kind: "ping", observed: { ip, port }, tcpPort: s.options.tcpPort };
	if (q.kind === "store") {
		if (!dhtAdmitStore(s.guard, source, s.clock())) return { kind: "store", result: "full" };
		return { kind: "store", result: dhtKeep(s, q.entry, ip) };
	}
	const entry = q.kind === "find_value" ? dhtKept(s, q.target) : undefined;
	if (entry) return { kind: "find_value", entry };
	dhtPrune(s);
	const contacts = dhtNearest(s.table, q.target, DHT_MAX_CONTACTS).map((n) => ({ peerId: n.peerId, ip: n.ip, port: n.port }));
	return { kind: q.kind, contacts };
}

/** Puts an entry into the own store; `ip` is where it came from. */
export function dhtKeep(s: DhtService, entry: DhtEntry, ip: Uint8Array): DhtStoreResult {
	const target = dhtTarget(entry.blindKey);
	const put = { target, seq: entry.seq, exp: entry.exp, entry: encodeDhtEntry(entry), ip, closer: dhtCloserCount(s.table, target) };
	return dhtStorePut(s.store, put, () => verifyDhtEntry(entry), s.now());
}

/** The entry of a target in the own store; undefined as client. */
export function dhtKept(s: DhtService, target: Uint8Array): DhtEntry | undefined {
	const entry = dhtIsServer(s) ? dhtStoreGet(s.store, target, s.now()) : undefined;
	return entry && decodeDhtEntry(entry);
}
