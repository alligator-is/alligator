/// <reference lib="dom" />
/**
 * Entry for web pages (SPEC 3.1, PLANUNG WS19–WS21): a client that dials a node over
 * WebSocket (`/ws`, `/tls/ws`, also through a relay), with its own peer key and tokens it
 * got from outside. Nothing from Node in the import graph, no Biscuit (tokens are passed on
 * as bytes), no listening, no mDNS, no pkarr. Shipped as `.js` by stripping the types
 * (`npm run build:browser`).
 */
import { dropBytes, newByteQueue, peekBytes, pushBytes, queuedBytes } from "./bytes.ts";
import { byteSocket } from "./bytesocket.ts";
import { alligatorError } from "./errors.ts";
import { lateRefusal, openRelayed, watchRelaying, type Relaying } from "./guests.ts";
import type { Hello } from "./hello.ts";
import { createIdentity, parsePeerIdText, peerIdProfile, peerIdText, type PeerId, type Profile } from "./identity.ts";
import { isWebSocket, parseMultiaddr, relayBase, webSocketTarget, HAPPY_EYEBALLS_MS } from "./multiaddr.ts";
import type { HandshakeConfig } from "./noise.ts";
import { createKeyCache, storeStaticKey } from "./pq.ts";
import { closeRpc, openStreamName, serveRpc, streamCancel, streamCloseSend, streamRecv, streamSend, type RpcConfig, type RpcConn, type Service, type Stream } from "./rpc.ts";
import { connectHelloVia, connectOpener, MAX_NOISE_MESSAGE, raceAttempts, type Attempt, type Opener, type SecureConn } from "./secure.ts";
import { parseTicket, type Ticket } from "./ticket.ts";
import { parseTokenText, tokenRefsOf, type TokenBundle } from "./token.ts";

export { alligatorError, isAlligatorError, type AlligatorError } from "./errors.ts";
export { parsePeerIdText, peerIdProfile, peerIdText, type PeerId, type Profile } from "./identity.ts";
export { multiaddrText, parseMultiaddr } from "./multiaddr.ts";
export { parseTicket, ticketText, type Ticket } from "./ticket.ts";
export { parseTokenText, tokenText, type TokenBundle } from "./token.ts";
export type { Value } from "./cbor.ts";
export {
	CODE,
	callError,
	closeRpc,
	closeRpcGracefully,
	createService,
	describe,
	describeIn,
	invokeName,
	isCallError,
	items,
	notifyName,
	openStreamName,
	remoteDescription,
	renamedFrom,
	remoteManifest,
	streamCancel,
	streamCloseSend,
	streamLine,
	streamPace,
	streamRecv,
	streamResult,
	streamSend,
	type LineState,
	type RpcConn,
	type Service,
	type Stream,
} from "./rpc.ts";

// ---------------------------------------------------------------------------
// Identity (WS20)

/** The browser's own key: 32 bytes seed; the peer ID follows from it and the profile. */
export type BrowserIdentity = { seed: Uint8Array };

/** New identity only in memory, gone with the page (default, WS20). */
export function throwawayIdentity(): BrowserIdentity {
	return { seed: crypto.getRandomValues(new Uint8Array(32)) };
}

/** Peer ID of an identity in a profile, as text (for `alligator token issue`). */
export function identityPeerId(id: BrowserIdentity, profile: Profile = "pq"): string {
	return peerIdText(createIdentity(id.seed, profile).peerId);
}

const DB_NAME = "alligator";
const DB_STORE = "identity";

function idb<T>(run: (s: IDBObjectStore) => IDBRequest<T>, mode: IDBTransactionMode): Promise<T> {
	return new Promise((resolve, reject) => {
		const open = indexedDB.open(DB_NAME, 1);
		open.onupgradeneeded = () => open.result.createObjectStore(DB_STORE);
		open.onerror = () => reject(open.error);
		open.onsuccess = () => {
			const db = open.result;
			const tx = db.transaction(DB_STORE, mode);
			const r = run(tx.objectStore(DB_STORE));
			tx.oncomplete = () => {
				db.close();
				resolve(r.result);
			};
			tx.onerror = tx.onabort = () => {
				db.close();
				reject(tx.error);
			};
		};
	});
}

type StoredIdentity = { key: CryptoKey; iv: Uint8Array; sealed: ArrayBuffer };

/**
 * Identity that stays across visits (WS20, F6): the seed lies in IndexedDB, encrypted with an
 * AES-GCM key of WebCrypto that cannot be exported; created on the first call. `name`
 * separates several identities of one origin.
 */
export async function storedIdentity(name = "default"): Promise<BrowserIdentity> {
	const s = await idb<StoredIdentity | undefined>((st) => st.get(name) as IDBRequest<StoredIdentity | undefined>, "readonly");
	if (s) {
		const seed = new Uint8Array(await crypto.subtle.decrypt({ name: "AES-GCM", iv: s.iv as Uint8Array<ArrayBuffer> }, s.key, s.sealed));
		return { seed };
	}
	const id = throwawayIdentity();
	const key = await crypto.subtle.generateKey({ name: "AES-GCM", length: 256 }, false, ["encrypt", "decrypt"]);
	const iv = crypto.getRandomValues(new Uint8Array(12));
	const sealed = await crypto.subtle.encrypt({ name: "AES-GCM", iv }, key, id.seed as Uint8Array<ArrayBuffer>);
	await idb((st) => st.put({ key, iv, sealed } satisfies StoredIdentity, name), "readwrite");
	return id;
}

/** Deletes a stored identity; the next `storedIdentity` makes a new one (new peer ID). */
export async function forgetIdentity(name = "default"): Promise<void> {
	await idb((st) => st.delete(name), "readwrite");
}

// ---------------------------------------------------------------------------
// Addresses (WS19)

const LOOPBACK = /^(127\.\d+\.\d+\.\d+|::1|localhost)$/i;

/**
 * The addresses a page may dial, in their order, relayed ones after the direct ones: only
 * `/ws` and `/tls/ws` (also as base of a relay address); from a secure page (`https://`)
 * `/ws` only to loopback, because the browser blocks it as Mixed Content.
 */
export function browserAddrs(addrs: Uint8Array[], securePage: boolean): Uint8Array[] {
	const direct: Uint8Array[] = [];
	const relayed: Uint8Array[] = [];
	for (const a of addrs) {
		const r = relayBase(a);
		const base = r ? r.base : a;
		if (!isWebSocket(base)) continue;
		let t;
		try {
			t = webSocketTarget(base);
		} catch {
			continue;
		}
		if (securePage && !t.tls && !LOOPBACK.test(t.address.host)) continue;
		(r ? relayed : direct).push(a);
	}
	return [...direct, ...relayed];
}

/** Whether the page runs in a secure context (`https://` or loopback). */
function securePage(): boolean {
	return typeof location !== "undefined" && location.protocol === "https:";
}

// ---------------------------------------------------------------------------
// Byte streams

const EMPTY = new Uint8Array(0);

function linkError(): Error {
	return alligatorError("connection", "connection error");
}

/** Above this many bytes in `bufferedAmount` the browser holds its messages back (3.1, 6.5). */
export const WS_SEND_HIGH = 256 * 1024;

/**
 * A WebSocket of the browser as a byte stream for the handshake (3.1): every Noise message is
 * one binary message, towards the transport it gets its 2-byte length again (as `messageSocket`).
 * The browser sends no own ping; it answers the node's pings itself. While `bufferedAmount` is
 * above 256 KB, messages wait here and go out as the buffer drains; the own end follows them.
 */
export function browserWsOpener(url: string): Opener {
	return {
		open: () => {
			const ws = new WebSocket(url);
			ws.binaryType = "arraybuffer";
			const pending = newByteQueue();
			const queue: Array<{ msg: Uint8Array<ArrayBuffer>; written?: () => void }> = [];
			let endWanted = false;
			let timer: ReturnType<typeof setTimeout> | undefined;
			const pump = () => {
				timer = undefined;
				if (ws.readyState !== WebSocket.OPEN) return;
				while (queue.length && ws.bufferedAmount <= WS_SEND_HIGH) {
					const q = queue.shift()!;
					ws.send(q.msg);
					if (q.written) queueMicrotask(q.written);
				}
				// a WebSocket cannot half-close: the own end closes it (3.1)
				if (queue.length) timer = setTimeout(pump, 10);
				else if (endWanted) ws.close(1000);
			};
			const b = byteSocket({
				write(chunk, written) {
					pushBytes(pending, chunk);
					while (queuedBytes(pending) >= 2) {
						const p = peekBytes(pending);
						const n = (p[0]! << 8) | p[1]!;
						if (p.length < 2 + n) break;
						queue.push({ msg: new Uint8Array(p.subarray(2, 2 + n)) });
						dropBytes(pending, 2 + n);
					}
					const last = queue.at(-1);
					if (last) last.written = written;
					else queueMicrotask(written);
					if (!timer) pump();
				},
				end() {
					endWanted = true;
					if (!timer) pump();
				},
				destroy() {
					clearTimeout(timer);
					queue.length = 0;
					ws.close(1000);
				},
			});
			ws.onopen = pump;
			ws.onmessage = (e: MessageEvent) => {
				if (!(e.data instanceof ArrayBuffer) || e.data.byteLength === 0 || e.data.byteLength > MAX_NOISE_MESSAGE) {
					ws.close(); // scripts may not send 1002; the node sees the end
					return b.fail(linkError());
				}
				const msg = new Uint8Array(e.data);
				const framed = new Uint8Array(2 + msg.length);
				framed[0] = msg.length >>> 8;
				framed[1] = msg.length & 0xff;
				framed.set(msg, 2);
				b.push(framed);
			};
			ws.onerror = () => b.fail(linkError());
			ws.onclose = () => {
				clearTimeout(timer);
				b.pushEnd();
			};
			return b.socket;
		},
	};
}

/** Largest item of a relayed stream (as relay.ts, 12.3). */
const RELAY_CHUNK = 16 * 1024;

/** Bytes over the items of an own duplex call through a relay (R7), as `relaySocket` with `setup` without Node. */
function streamSocket(opened: Promise<Stream>, onEnd: () => void) {
	let sent = false;
	let got = false;
	let heard = false;
	let chain = Promise.resolve();
	let paused = false;
	let more: (() => void) | undefined;
	let ended = false;
	const done = () => {
		if (!ended) (ended = true), onEnd();
	};
	const finish = async () => {
		if (sent && got) {
			try {
				streamCloseSend(await opened);
			} catch {
				// the call has ended already
			}
			done();
		}
	};
	const b = byteSocket({
		write(chunk, written) {
			const c = chunk.slice();
			chain = chain.then(async () => {
				const s = await opened;
				for (let i = 0; i < c.length; i += RELAY_CHUNK) await streamSend(s, c.subarray(i, i + RELAY_CHUNK));
				written();
			});
			chain.catch((e: unknown) => b.fail(e instanceof Error ? e : linkError()));
		},
		end() {
			chain = chain.then(async () => {
				await streamSend(await opened, EMPTY);
				sent = true;
				await finish();
			});
			chain.catch(() => {});
		},
		destroy() {
			if (!(sent && got) && heard) opened.then(streamCancel, () => {}); // otherwise `lateRefusal` does
			done();
		},
		pause() {
			paused = true;
		},
		resume() {
			paused = false;
			more?.();
			more = undefined;
		},
	});
	(async () => {
		const s = await opened;
		for (;;) {
			const r = await streamRecv(s);
			if (r.done) break;
			heard = true;
			if (!(r.value instanceof Uint8Array)) break;
			if (r.value.length === 0) {
				got = true;
				await finish();
				break;
			}
			b.push(r.value);
			while (paused) await new Promise<void>((resolve) => (more = resolve));
		}
		b.pushEnd();
	})().catch((e: unknown) => {
		b.fail(e instanceof Error ? e : linkError());
		done();
	});
	return b.socket;
}

// ---------------------------------------------------------------------------
// Connecting

/** What `connectBrowser` needs. */
export type BrowserConnectOptions = {
	/** Name of the network (`appKey` in node.json). */
	appKey: string;
	/** Ticket of the node (`alg1…`) with peer ID and addresses; or `peer` and `addrs`. */
	ticket?: string | Ticket;
	peer?: string | PeerId;
	/** Multiaddrs as text or bytes. */
	addrs?: Array<string | Uint8Array>;
	/** Tokens as text (`alt1…`) or bundles; presented to the node and to relays. */
	tokens?: Array<string | TokenBundle>;
	/** Default: a throwaway identity (WS20). */
	identity?: BrowserIdentity;
	/** Default: the profile of the node's peer ID. */
	profile?: Profile;
	/** Metadata level in the HELLO (SPEC 9.3); default 0. */
	metadata?: number;
	/** Functions the page offers to the node (calls back); default none. */
	service?: Service;
	/** Settings of the call layer. */
	rpc?: RpcConfig;
	/** Offset between two attempts (Happy Eyeballs). */
	delayMs?: number;
	signal?: AbortSignal;
};

/**
 * Connects to a node over WebSocket (WS19) and returns the call connection. Addresses the
 * page cannot dial are skipped; if none is left, it fails with `multiaddr`.
 */
export async function connectBrowser(o: BrowserConnectOptions): Promise<RpcConn> {
	const t = typeof o.ticket === "string" ? parseTicket(o.ticket) : o.ticket;
	const peer = t?.peerId ?? (typeof o.peer === "string" ? parsePeerIdText(o.peer) : o.peer);
	if (!peer) throw alligatorError("multiaddr", "no peer: give a ticket or peer and addrs");
	const raw = [...(t?.addrs ?? []), ...(o.addrs ?? []).map((a) => (typeof a === "string" ? parseMultiaddr(a) : a))];
	const addrs = browserAddrs(raw, securePage());
	if (addrs.length === 0) throw alligatorError("multiaddr", "invalid multiaddr: no address a browser can dial");
	const tokens = (o.tokens ?? []).map((x) => (typeof x === "string" ? parseTokenText(x) : x));
	const keys = createKeyCache();
	if (t?.staticEk) storeStaticKey(keys, peer, t.staticEk);
	const cfg: HandshakeConfig = { profile: o.profile ?? peerIdProfile(peer), appKey: o.appKey, seed: (o.identity ?? throwawayIdentity()).seed, remote: peer, keys };
	const local: Omit<Hello, "peerId"> = { features: BigInt(o.metadata ?? 0), tokenRefs: tokenRefsOf(tokens), ...(o.service ? { manifestHash: o.service.manifestHash } : {}) };
	const attempts: Attempt[] = addrs.map((a) => {
		const r = relayBase(a);
		if (r) return (s) => viaRelay(r.base, r.relay, cfg, local, tokens, s);
		const opener = browserWsOpener(webSocketTarget(a).url);
		return (s) => connectHelloVia((c, h, ms, sig) => connectOpener(opener, c, h, ms, sig), cfg, local, undefined, s);
	});
	const sc = await raceAttempts(attempts, o.delayMs ?? HAPPY_EYEBALLS_MS, o.signal);
	return serveRpc(sc, o.service, { ...o.rpc, tokens });
}

/** Over a relay (12.3): own connection to it, then `node.relay.connect` and the inner handshake. */
async function viaRelay(base: Uint8Array, relay: PeerId, cfg: HandshakeConfig, local: Omit<Hello, "peerId">, tokens: TokenBundle[], signal: AbortSignal): Promise<SecureConn> {
	const target = cfg.remote!;
	const opener = browserWsOpener(webSocketTarget(base).url);
	const outer = await connectHelloVia((c, h, ms, s) => connectOpener(opener, c, h, ms, s), { ...cfg, remote: relay }, { features: local.features, tokenRefs: tokenRefsOf(tokens) }, undefined, signal);
	const rc = serveRpc(outer, undefined, { tokens });
	// the relay connection lives as long as the inner one or until it fails (PLANUNG U7)
	let active = 0;
	let finished = false;
	let last: Relaying = {};
	const release = () => {
		active--;
		if (finished && active === 0) closeRpc(rc);
	};
	try {
		const sc = await connectHelloVia(
			(c, h, ms, s) => {
				active++;
				return connectOpener({ open: () => streamSocket(watchRelaying((last = {}), openRelayed(rc, target)), release) }, c, h, ms, s);
			},
			cfg,
			local,
			undefined,
			signal,
		);
		finished = true;
		if (active === 0) closeRpc(rc);
		return sc;
	} catch (e) {
		const why = await lateRefusal(rc, last, signal);
		closeRpc(rc);
		throw why ?? e;
	}
}
