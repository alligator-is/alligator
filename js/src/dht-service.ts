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
 *   only with its signed answer.
 *
 * Search, publishing and start contacts are not here (step 4d.4). Same behaviour as
 * go/dht_service.go and rust/src/dht_service.rs.
 */
import { createSocket, type RemoteInfo, type Socket } from "node:dgram";
import { equalBytes, toHex } from "./bytes.ts";
import { monotonicNow } from "./clock.ts";
import { createDhtGuard, dhtAdmit, dhtAdmitPing, dhtAdmitStore, type DhtGuard } from "./dht-guard.ts";
import { decodeDhtEntry, dhtNodeId, dhtPacketKey, dhtTarget, encodeDhtEntry, verifyDhtEntry } from "./dht-entry.ts";
import { createDhtAnswer, decodeDhtMessage, DHT_MAX_CONTACTS, encodeDhtAnswer, encodeDhtRequest, openDhtPacket, sealDhtPacket, verifyDhtAnswer, type DhtAnswer, type DhtContact, type DhtMessage, type DhtQuery, type DhtReply, type DhtRequest } from "./dht-message.ts";
import { createDhtStore, DHT_MAX_STORED, DHT_MAX_STORED_PER_IP, dhtStoreGet, dhtStorePut, dhtStoreSweep, type DhtStore } from "./dht-store.ts";
import { createDhtTable, dhtAnswered, dhtCandidate, dhtCanonicalIp, dhtCloserCount, dhtFailed, dhtNearest, type DhtNode, type DhtTable } from "./dht-table.ts";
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
type Open = { ip: Uint8Array; port: number; kind: DhtQuery["kind"]; peerId?: PeerId; done: (r: Outcome) => void };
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
	/** Entries for others; empty as client. */
	store: DhtStore;
	guard: DhtGuard;
	kDht: Uint8Array;
	sockets: Bound[];
	open: Map<string, Open>;
	/** Nodes with an open `ping`. */
	pings: Set<string>;
	sweep?: NodeJS.Timeout;
	closed: boolean;
	now: () => number;
	clock: () => number;
};

/** Where a request goes. Without `peerId` the first valid answer counts, whoever signed it. */
export type DhtAddress = { ip: Uint8Array; port: number; peerId?: PeerId };

const ipText = (ip: Uint8Array) => (ip.length === 4 ? ip.join(".") : ip6Text(ip));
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
	const port = sockets[0]!.socket.address().port;
	const s: DhtService = {
		options: o,
		port,
		...(o.port !== 0 && port !== o.port ? { portTaken: o.port } : {}),
		table: createDhtTable(dhtNodeId(o.kNet, o.identity.peerId), {
			perSubnet: o.perSubnet,
			lan: o.scope === "lan",
			loopback: sockets.every((b) => ipScope(b.ip) === "loopback"),
		}),
		store: emptyStore(o),
		guard: createDhtGuard({ ...(o.limits?.requestsPerIp !== undefined ? { requestsPerIp: o.limits.requestsPerIp } : {}), ...(o.limits?.storesPerIp !== undefined ? { storesPerIp: o.limits.storesPerIp } : {}) }),
		kDht: dhtPacketKey(o.kNet),
		sockets,
		open: new Map(),
		pings: new Set(),
		closed: false,
		now: o.now ?? Date.now,
		clock: o.clock ?? monotonicNow,
	};
	for (const b of sockets) {
		b.socket.on("message", (packet: Buffer, from: RemoteInfo) => {
			try {
				receive(s, b, new Uint8Array(packet), from);
			} catch {
				// never let a packet end the node
			}
		});
	}
	s.sweep = setInterval(() => void (isServer(s) && dhtStoreSweep(s.store, s.now())), DHT_SWEEP_MS);
	s.sweep.unref();
	return s;
}

/** Closes the sockets; open requests end with `dht-closed`. */
export async function closeDht(s: DhtService): Promise<void> {
	if (s.closed) return;
	s.closed = true;
	clearInterval(s.sweep);
	for (const o of [...s.open.values()]) o.done("dht-closed");
	await Promise.all(s.sockets.map((b) => new Promise<void>((r) => b.socket.close(() => r()))));
}

const emptyStore = (o: DhtServiceOptions) => createDhtStore(o.limits?.entries ?? DHT_MAX_STORED, DHT_MAX_STORED_PER_IP);

/** The role now. A client keeps nothing for others: what it had stored as server is gone. */
function isServer(s: DhtService): boolean {
	const on = s.options.server();
	if (!on && s.store.entries.size > 0) s.store = emptyStore(s.options);
	return on;
}

/** What the service is doing: role, UDP port, contacts in the table, entries for others. */
export function dhtStatus(s: DhtService): { server: boolean; port: number; contacts: number; stored: number } {
	const server = isServer(s);
	return { server, port: s.port, contacts: s.table.buckets.reduce((n, b) => n + b.contacts.length, 0), stored: s.store.entries.size };
}

/** The socket that reaches `ip`: same family, and loopback only from loopback. */
function socketFor(s: DhtService, ip: Uint8Array): Socket | undefined {
	const loopback = ipScope(ip) === "loopback";
	return s.sockets.find((b) => b.ip.length === ip.length && (isAny(b.ip) || (ipScope(b.ip) === "loopback") === loopback))?.socket;
}

const nodeOf = (s: DhtService, peerId: PeerId, ip: Uint8Array, port: number, tcpPort: number | null): DhtNode => ({
	id: dhtNodeId(s.options.kNet, peerId),
	peerId,
	ip,
	port,
	tcpPort,
});

/** Sends a request and waits for its answer or the deadline; the table does not learn of it. */
function send(s: DhtService, to: DhtAddress, query: DhtQuery): Promise<Outcome> {
	const ip = dhtCanonicalIp(to.ip);
	const socket = socketFor(s, ip);
	if (s.closed) return Promise.resolve("dht-closed");
	if (!socket) return Promise.resolve("dht-address");
	const txid = random(8);
	const o = s.options;
	const sender = isServer(s) ? { peerId: o.identity.peerId, tcpPort: o.tcpPort } : null;
	const packet = sealDhtPacket(s.kDht, encodeDhtRequest({ txid, t: Math.floor(s.now() / 1000), query, sender }), random(12));
	return new Promise((resolve) => {
		const key = toHex(txid);
		const done = (r: Outcome) => {
			clearTimeout(timer);
			s.open.delete(key);
			resolve(r);
		};
		const timer = setTimeout(() => done("dht-timeout"), o.timeoutMs ?? DHT_TIMEOUT_MS);
		s.open.set(key, { ip, port: to.port, kind: query.kind, ...(to.peerId ? { peerId: to.peerId } : {}), done });
		socket.send(packet, to.port, ipText(ip), () => {}); // not sent counts like no answer
	});
}

/** Tells the table how a request ended and asks whom it names next. */
function settle(s: DhtService, to: DhtAddress, r: Outcome): void {
	if (typeof r === "string") {
		if (to.peerId && (r === "dht-timeout" || r === "dht-answer")) ping(s, dhtFailed(s.table, nodeOf(s, to.peerId, to.ip, to.port, null)));
		return;
	}
	const tcpPort = r.reply.kind === "ping" ? r.reply.tcpPort : null; // null keeps the known one
	ping(s, dhtAnswered(s.table, nodeOf(s, r.peerId, to.ip, to.port, tcpPort), s.now()));
	if ("contacts" in r.reply) for (const c of r.reply.contacts) dhtHint(s, c);
}

/** Asks a node that the table wants to know about, if it has no open `ping` and the limit allows it. */
function ping(s: DhtService, node: DhtNode | undefined): void {
	if (!node || s.closed || !socketFor(s, node.ip)) return;
	const key = `${toHex(node.id)} ${toHex(node.ip)} ${node.port}`;
	if (s.pings.has(key) || !dhtAdmitPing(s.guard, s.clock())) return;
	s.pings.add(key);
	void send(s, node, { kind: "ping" }).then((r) => {
		s.pings.delete(key); // before the table, which may ask the same node again
		settle(s, node, r);
	});
}

/**
 * Someone has named a server. That is only a hint: it gets a `ping` if the table has use for it,
 * and only its signed answer brings it into the table.
 */
export function dhtHint(s: DhtService, c: DhtContact): void {
	ping(s, dhtCandidate(s.table, nodeOf(s, c.peerId, c.ip, c.port, null)));
}

/**
 * Asks the node at an address and returns its signed answer. The table learns from it: who
 * answers comes in, who does not counts as failed, whom the answer names gets a `ping`.
 * Fails with the code `dht-timeout`, `dht-answer`, `dht-closed` or `dht-address`.
 */
export async function dhtAsk(s: DhtService, to: DhtAddress, query: DhtQuery): Promise<DhtAnswer> {
	const r = await send(s, to, query);
	settle(s, to, r);
	if (typeof r === "string") throw askError(r);
	return r;
}

function askError(code: DhtAskError): AlligatorError {
	const text = { "dht-timeout": "no answer in time", "dht-answer": "the answer is not valid", "dht-closed": "the node is closed", "dht-address": "no socket for this address" };
	return alligatorError(code, `DHT: ${text[code]}`);
}

function receive(s: DhtService, at: Bound, packet: Uint8Array, from: RemoteInfo): void {
	const server = isServer(s);
	if (s.closed || (!server && s.open.size === 0)) return; // a client without a question: nothing to read
	const raw = ipBytes(from.address.replace(/%.*$/, ""));
	if (!raw || from.port === 0) return;
	const ip = dhtCanonicalIp(raw);
	let m: DhtMessage;
	try {
		m = decodeDhtMessage(openDhtPacket(s.kDht, packet));
	} catch {
		return;
	}
	if ("answer" in m) return receiveAnswer(s, m.answer, ip, from.port);
	const r = m.request;
	const source = ipKey(ipText(ip));
	if (!server || dhtAdmit(s.guard, source, toHex(packet.subarray(0, 12)), r.t, Math.floor(s.now() / 1000), s.clock()) !== "ok") return;
	const answer = encodeDhtAnswer(createDhtAnswer(s.options.identity, r.txid, replyTo(s, r, ip, from.port, source)));
	at.socket.send(sealDhtPacket(s.kDht, answer, random(12)), from.port, from.address, () => {});
	if (r.sender) ping(s, dhtCandidate(s.table, nodeOf(s, r.sender.peerId, ip, from.port, r.sender.tcpPort)));
}

/**
 * An answer counts only for an own open request, from the address that was asked. The first one
 * decides, so that each request costs at most one check of a signature.
 */
function receiveAnswer(s: DhtService, a: DhtAnswer, ip: Uint8Array, port: number): void {
	const o = s.open.get(toHex(a.txid));
	if (!o || o.port !== port || !equalBytes(o.ip, ip)) return;
	const valid = a.reply.kind === o.kind && (!o.peerId || equalBytes(o.peerId, a.peerId)) && verifyDhtAnswer(a);
	o.done(valid ? a : "dht-answer");
}

/** What a server says to an accepted request. */
function replyTo(s: DhtService, r: DhtRequest, ip: Uint8Array, port: number, source: string): DhtReply {
	const q = r.query;
	if (q.kind === "ping") return { kind: "ping", observed: { ip, port }, tcpPort: s.options.tcpPort };
	if (q.kind === "store") {
		if (!dhtAdmitStore(s.guard, source, s.clock())) return { kind: "store", result: "full" };
		const target = dhtTarget(q.entry.blindKey);
		const put = { target, seq: q.entry.seq, exp: q.entry.exp, entry: encodeDhtEntry(q.entry), ip, closer: dhtCloserCount(s.table, target) };
		return { kind: "store", result: dhtStorePut(s.store, put, () => verifyDhtEntry(q.entry), s.now()) };
	}
	const entry = q.kind === "find_value" ? dhtStoreGet(s.store, q.target, s.now()) : undefined;
	if (entry) return { kind: "find_value", entry: decodeDhtEntry(entry) };
	const contacts = dhtNearest(s.table, q.target, DHT_MAX_CONTACTS).map((n) => ({ peerId: n.peerId, ip: n.ip, port: n.port }));
	return { kind: q.kind, contacts };
}
