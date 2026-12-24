/**
 * UDP side of the Mainline DHT (SPEC 2.5, PLANUNG DH23, DH24): sends the requests of the node,
 * matches the answers and keeps a table of its own (`dht-table.ts` with IDs of 20 bytes). The node
 * is only a client: it answers nothing and stores nothing for others.
 *
 * - An answer counts only from the address that was asked, with the ID of the request. Everything
 *   else is dropped. A node comes into the table only with its answer.
 * - IPv4 only. All requests together: at most `MAINLINE_RATE` per second, more wait.
 * - Every search shows another random ID, so that nobody follows the node by its ID.
 *
 * Searches are in `mainline-lookup.ts`, publishing and start contacts in `mainline-run.ts`. Same
 * behaviour as go/mainline_service.go and rust/src/mainline_service.rs.
 */
import { createSocket, type RemoteInfo, type Socket } from "node:dgram";
import { equalBytes, toHex } from "./bytes.ts";
import { monotonicNow } from "./clock.ts";
import type { SearchPlaces } from "./dht-lookup.ts";
import { dhtListenIps, ipText } from "./dht-service.ts";
import { createDhtTable, DHT_PER_SUBNET, dhtAnswered, dhtFailed, type DhtNode, type DhtTable, dhtUsable } from "./dht-table.ts";
import { alligatorError } from "./errors.ts";
import { ipScope } from "./lookup.ts";
import { decodeMainlineAnswer, encodeMainlineQuery, MAINLINE_ID_LENGTH, type MainlineAnswer, type MainlineQuery } from "./mainline-message.ts";
import { ipBytes } from "./mdns.ts";

/** How long a request waits for its answer. */
export const MAINLINE_TIMEOUT_MS = 1500;
/** Requests per second at most, all searches together. */
export const MAINLINE_RATE = 20;

/** What `startMainline` needs. */
export type MainlineServiceOptions = {
	/** The IPs the node listens on over TCP and WebSocket; they decide where the socket is (`mainlineIp`). */
	ips: string[];
	/** UDP port; null: any. */
	port: number | null;
	/** Tests: Unix time in ms. */
	now?: () => number;
	/** Tests: clock in ms that is never set back. */
	clock?: () => number;
	/** Tests: another deadline than `MAINLINE_TIMEOUT_MS`. */
	timeoutMs?: number;
};

/** Where a request goes; with `id` only an answer with this ID counts. */
export type MainlineAddress = { ip: Uint8Array; port: number; id?: Uint8Array };

/** An open request: where it went and who waits. */
type Open = { ip: string; port: number; done: (a: MainlineAnswer | undefined) => void };

/** The running client of a node; `closeMainline` stops it. */
export type MainlineService = {
	options: MainlineServiceOptions;
	/** UDP port. */
	port: number;
	/** The socket is on 127.0.0.1: no packet leaves the machine, and no name is looked up. */
	loopback: boolean;
	table: DhtTable;
	socket: Socket;
	open: Map<string, Open>;
	/** Times of the last requests (clock). */
	sent: number[];
	searches: SearchPlaces;
	/** When a search last began (clock). */
	searched: number;
	/** The last search has reached nobody: the contacts in the table are worth nothing. */
	silent: boolean;
	closed: boolean;
	now: () => number;
	clock: () => number;
};

const random = (n: number) => crypto.getRandomValues(new Uint8Array(n));

/** A random ID to show to others, or a random target. */
export const mainlineRandomId = (): Uint8Array => random(MAINLINE_ID_LENGTH);

/**
 * Where the socket is, from the IPs the node listens on: its first IPv4 address, first those that
 * are not loopback. Without one 0.0.0.0, but a node that listens on nothing but loopback stays there.
 */
export function mainlineIp(ips: string[]): string {
	const list = dhtListenIps(ips);
	const loopback = (ip: string) => ipScope(ipBytes(ip)!) === "loopback";
	if (list.length > 0 && list.every(loopback)) return list.find((ip) => !ip.includes(":")) ?? "127.0.0.1";
	return list.find((ip) => !ip.includes(":") && !loopback(ip)) ?? "0.0.0.0";
}

/** Contacts per /24 as in the own DHT; loopback only for a socket on loopback. */
export const mainlineTable = (loopback: boolean): DhtTable => createDhtTable(mainlineRandomId(), { perSubnet: DHT_PER_SUBNET, lan: false, loopback });

/** Opens the socket. Fails with the code `mainline` if `port` is not available. */
export async function startMainline(o: MainlineServiceOptions): Promise<MainlineService> {
	const ip = mainlineIp(o.ips);
	const loopback = ipScope(ipBytes(ip)!) === "loopback";
	const socket = createSocket("udp4");
	await new Promise<void>((resolve, reject) => {
		socket.once("error", (e) => {
			socket.close();
			reject(alligatorError("mainline", `Mainline DHT: UDP port ${o.port ?? 0} is not available: ${e.message}`));
		});
		socket.bind({ address: ip, port: o.port ?? 0, exclusive: true }, resolve);
	});
	socket.removeAllListeners("error");
	socket.on("error", () => {}); // concerns one packet, never the client
	const clock = o.clock ?? monotonicNow;
	const s: MainlineService = {
		options: o,
		port: socket.address().port,
		loopback,
		table: mainlineTable(loopback),
		socket,
		open: new Map(),
		sent: [],
		searches: { running: 0, waiting: [] },
		searched: -Infinity,
		silent: false,
		closed: false,
		now: o.now ?? Date.now,
		clock,
	};
	socket.on("message", (packet: Buffer, from: RemoteInfo) => {
		const a = decodeMainlineAnswer(new Uint8Array(packet));
		const open = a && s.open.get(toHex(a.txid));
		if (open && open.ip === from.address && open.port === from.port) open.done("refused" in a ? undefined : a);
	});
	return s;
}

/** Closes the socket; open requests end without an answer. */
export async function closeMainline(s: MainlineService): Promise<void> {
	if (s.closed) return;
	s.closed = true;
	for (const o of [...s.open.values()]) o.done(undefined);
	await new Promise<void>((r) => s.socket.close(() => r()));
}

/** Contacts in the table. */
export const mainlineContactCount = (s: MainlineService): number => s.table.buckets.reduce((n, b) => n + b.contacts.length, 0);

/**
 * How long the next request has to wait at `at` (clock) so that no second has more than
 * `MAINLINE_RATE`; 0: it goes out now and is in `sent` from here on.
 */
export function mainlineWait(sent: number[], at: number): number {
	while (sent.length > 0 && at - sent[0]! >= 1000) sent.shift();
	if (sent.length >= MAINLINE_RATE) return sent[0]! + 1000 - at;
	sent.push(at);
	return 0;
}

/** Waits until a request may go out. False: `signal` or the end came first. */
async function turn(s: MainlineService, signal?: AbortSignal): Promise<boolean> {
	for (;;) {
		if (s.closed || signal?.aborted) return false;
		const wait = mainlineWait(s.sent, s.clock());
		if (wait === 0) return true;
		await new Promise<void>((resolve) => {
			const go = () => {
				clearTimeout(timer);
				signal?.removeEventListener("abort", go);
				resolve();
			};
			const timer = setTimeout(go, wait);
			signal?.addEventListener("abort", go, { once: true });
		});
	}
}

/**
 * May a request go to this address? The last check before the socket, wherever the address comes
 * from: a node on loopback asks only loopback, every other one only public addresses.
 */
export const mainlineMayAsk = (loopback: boolean, ip: Uint8Array): boolean => ipScope(ip) === (loopback ? "loopback" : "public");

/** The node that an answer names, or the table has, in the form of `dht-table.ts`. */
export const mainlineNode = (id: Uint8Array, ip: Uint8Array, port: number): DhtNode => ({ id, peerId: new Uint8Array(0), ip, port, tcpPort: null });

/**
 * Sends a request showing the ID `id` and waits for the answer; undefined: none in time, an error,
 * or not from the node that was meant. The table learns how it ended.
 */
export async function mainlineAsk(s: MainlineService, to: MainlineAddress, id: Uint8Array, query: MainlineQuery, signal?: AbortSignal): Promise<MainlineAnswer | undefined> {
	if (!mainlineMayAsk(s.loopback, to.ip)) return undefined;
	if (!(await turn(s, signal)) || s.closed) return undefined; // closed while `turn` returned
	const txid = random(4);
	const key = toHex(txid);
	const ip = ipText(to.ip);
	const a = await new Promise<MainlineAnswer | undefined>((resolve) => {
		const done = (r: MainlineAnswer | undefined) => {
			clearTimeout(timer);
			s.open.delete(key);
			resolve(r);
		};
		const timer = setTimeout(() => done(undefined), s.options.timeoutMs ?? MAINLINE_TIMEOUT_MS);
		s.open.set(key, { ip, port: to.port, done });
		s.socket.send(encodeMainlineQuery(txid, id, query), to.port, ip, () => {}); // not sent counts like no answer
	});
	if (s.closed) return undefined;
	if (a && (!to.id || equalBytes(a.id, to.id))) {
		ping(s, dhtAnswered(s.table, mainlineNode(a.id, to.ip, to.port), s.now()));
		return a;
	}
	if (to.id) ping(s, dhtFailed(s.table, mainlineNode(to.id, to.ip, to.port)));
	return undefined;
}

/** Asks a contact that the table wants to know about. */
function ping(s: MainlineService, node: DhtNode | undefined): void {
	if (node && dhtUsable(s.table, node)) void mainlineAsk(s, node, mainlineRandomId(), { kind: "ping" });
}
