/** Connections after the handshake, with the calls in them: TCP as today, UDX in udx.ts. */
import { createHash } from "node:crypto";
import { once } from "node:events";
import { connect as netConnect, type Socket } from "node:net";
import { createIdentity, type Identity, type Profile } from "../../../js/src/identity.ts";
import { createKeyCache, markKeyKnown, storeStaticKey, type KeyCache } from "../../../js/src/pq.ts";
import { recv, send, type SecureConn } from "../../../js/src/secure.ts";
import { acceptHello, connectHelloOnce } from "../../../js/src/transport.ts";
import { drains } from "./udx.ts";

const APP_KEY = "quic-spike";

/** One call of the trial: messages in both directions, recv gives undefined at the end. */
export type Call = {
	send: (m: Uint8Array) => Promise<void>;
	/** A message and the end with it. */
	last: (m: Uint8Array) => Promise<void>;
	closeSend: () => Promise<void>;
	recv: () => Promise<Uint8Array | undefined>;
};

export type Link = {
	open: () => Call;
	close: () => Promise<void>;
	/** Datagrams, only over UDX. */
	onFast?: (f: (m: Uint8Array) => void) => void;
	/** For whoever attacks the connection: over UDX the numbers of the first stream, over our own
	 * protocol the number of the connection and a packet that was sent. */
	numbers?: { client: number; server: number } | { cid: string; packet: string };
};

/** What both kinds of streams have in common: `write` gives false when it is time to wait. */
type Writable = { write: (b: Uint8Array) => boolean; on: (e: string, f: () => void) => unknown; off: (e: string, f: () => void) => unknown; destroyed: boolean };

export async function writeAll(s: Writable, b: Uint8Array): Promise<void> {
	if (s.destroyed) throw new Error("closed");
	if (s.write(b)) return;
	await new Promise<void>((resolve) => {
		const go = () => {
			s.off("drain", go);
			s.off("close", go);
			resolve();
		};
		s.on("drain", go);
		s.on("close", go);
	});
}

// ---- handshake

/** The identity of a role in this trial, the same in all languages. */
const identity = (role: string, profile: Profile): Identity => createIdentity(createHash("sha256").update(`quic-spike ${role}`).digest(), profile);

/** Both sides know the static ML-KEM key of the other (the usual case of SPEC 4.1). */
function keyCache(peer: Identity): KeyCache {
	const c = createKeyCache(4);
	if (peer.mlkem) {
		storeStaticKey(c, peer.peerId, peer.mlkem.publicKey);
		markKeyKnown(c, peer.peerId);
	}
	return c;
}

const roles = new Map<string, { me: Identity; peer: Identity }>();
function role(profile: Profile, own: string, other: string) {
	const known = roles.get(profile + own) ?? { me: identity(own, profile), peer: identity(other, profile) };
	roles.set(profile + own, known);
	return known;
}

const HELLO = { features: 0n, tokenRefs: [] };

export function initiate(socket: () => Socket, profile: Profile): Promise<SecureConn> {
	const { me, peer } = role(profile, "client", "server");
	return connectHelloOnce({ open: socket }, { profile, appKey: APP_KEY, seed: me.seed, remote: peer.peerId, keys: keyCache(peer) }, HELLO);
}

export function respond(socket: Socket, profile: Profile): Promise<SecureConn> {
	const { me, peer } = role(profile, "server", "client");
	return acceptHello(socket, { handshake: { profile, appKey: APP_KEY, seed: me.seed, keys: keyCache(peer) }, failureDelayMs: 0 }, HELLO);
}

// ---- TCP: one Noise session, all calls in it; message = id (4) ‖ end (1) ‖ data

type Waiting = { got: Array<Uint8Array | undefined>; wake?: () => void };

export function tcpLink(conn: SecureConn, serve?: (c: Call) => void): Link {
	const calls = new Map<number, Waiting>();
	let next = 1;
	let closed = false;
	const write = async (id: number, end: boolean, data: Uint8Array) => {
		const m = Buffer.allocUnsafe(5 + data.length);
		m.writeUInt32BE(id);
		m[4] = end ? 1 : 0;
		m.set(data, 5);
		if (closed) throw new Error("closed");
		send(conn, m);
		if (!conn.socket.writableNeedDrain) return;
		const from = drains.get(conn.socket) ?? conn.socket;
		await writeAll({ write: () => false, on: (e, f) => from.on(e, f), off: (e, f) => from.off(e, f), destroyed: false }, m);
	};
	const call = (id: number): Call => {
		const w: Waiting = { got: [] };
		calls.set(id, w);
		return {
			send: (m) => write(id, false, m),
			last: (m) => write(id, true, m),
			closeSend: () => write(id, true, new Uint8Array()),
			recv: async () => {
				while (!w.got.length) {
					if (closed) throw new Error("closed");
					await new Promise<void>((r) => (w.wake = r));
				}
				const m = w.got.shift();
				if (m === undefined) w.got.push(undefined); // the end stays
				return m;
			},
		};
	};
	(async () => {
		for (;;) {
			const m = await recv(conn);
			const id = new DataView(m.buffer, m.byteOffset).getUint32(0);
			if (!calls.has(id)) {
				if (!serve || m.length === 5) continue;
				serve(call(id));
			}
			const w = calls.get(id)!;
			if (m.length > 5) w.got.push(m.subarray(5));
			if (m[4]) {
				w.got.push(undefined);
				calls.delete(id);
			}
			w.wake?.();
		}
	})().catch(() => {
		closed = true;
		for (const w of calls.values()) w.wake?.();
	});
	return {
		open: () => {
			const c = call(next);
			next += 2;
			return c;
		},
		close: async () => {
			conn.socket.end();
			if (!conn.socket.closed) await once(conn.socket, "close");
		},
	};
}

export async function dialTcp(host: string, port: number, profile: Profile): Promise<Link> {
	const socket = netConnect({ host, port, noDelay: true });
	await once(socket, "connect");
	return tcpLink(await initiate(() => socket, profile));
}
