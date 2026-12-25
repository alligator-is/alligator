/**
 * A UDP socket with connections: the handshake of the library in parts, and which packet belongs
 * to which connection. Only the caller repeats something; the other side only answers, at most
 * three times as much as it got, until the first encrypted packet proves the address.
 */
import { createHmac, randomBytes, timingSafeEqual } from "node:crypto";
import { createSocket, type RemoteInfo, type Socket as Udp } from "node:dgram";
import { once } from "node:events";
import { byteSocket } from "../../../../js/src/bytesocket.ts";
import type { Profile } from "../../../../js/src/identity.ts";
import type { SecureConn } from "../../../../js/src/secure.ts";
import { initiate, respond, type Call, type Link } from "../link.ts";
import { ask, closeConnection, createConnection, endConnection, openCall, pumpSoon, receive, type Conn, type Setting } from "./connection.ts";
import { knowRtt } from "./loss.ts";
import { packetKeys } from "./seal.ts";
import { BASE_SIZE, CID, DATA, HAVE, INIT, PROVE, QUESTION_SIZE, REPLY } from "./wire.ts";

/** INIT: kind ‖ number of the caller ‖ proof ‖ parts it has ‖ count ‖ index ‖ length (2) ‖ part, filled up. */
const PROOF = 16;
const INIT_HEAD = 1 + CID + PROOF + 3 + 2;
/** REPLY: kind ‖ both numbers ‖ count ‖ index ‖ length (2) ‖ part. */
const REPLY_HEAD = 1 + 2 * CID + 2 + 2;
const PART = BASE_SIZE - INIT_HEAD;
const MAX_PARTS = 8;

/** Connections without a proven address: from so many on a proof comes first, and no more than so many. */
export const [PROVE_FROM, MAX_HALF] = [64, 512];
const HALF_MS = 10_000;
const PROOF_MS = 10_000;
const FIRST_WAIT_MS = 300;

const bit = (i: number) => 1 << i;
const full = (count: number) => (1 << count) - 1;
const cut = (m: Buffer) => Array.from({ length: Math.ceil(m.length / PART) }, (_, i) => m.subarray(i * PART, (i + 1) * PART));

/** The parts of a message that have arrived. */
type Parts = { count: number; have: number; at: Buffer[] };
const noParts = (): Parts => ({ count: 0, have: 0, at: [] });

function addPart(p: Parts, count: number, index: number, data: Buffer): void {
	if (!count || count > MAX_PARTS || index >= count || (p.count && p.count !== count) || p.have & bit(index)) return;
	p.count = count;
	p.have |= bit(index);
	p.at[index] = Buffer.from(data);
}
const whole = (p: Parts) => p.count > 0 && p.have === full(p.count);

/** The handshake of the library writes into this socket; `message` gives its message when it is whole. */
function handshakeSocket(message: (m: Buffer) => void) {
	const parts: Uint8Array[] = [];
	const nothing = () => {};
	return byteSocket({
		write: (b) => {
			parts.push(Uint8Array.from(b));
			const all = Buffer.concat(parts);
			if (all.length < 2 || all.length < 2 + all.readUInt16BE(0)) return;
			parts.length = 0;
			message(all);
		},
		end: nothing,
		destroy: nothing,
	});
}

const keysOf = (s: SecureConn) => ({ out: packetKeys(s.transport.send.k!), in: packetKeys(s.transport.recv.k!) });
/** Without asking the system for a name that is an address already. */
const lookup = (host: string, _o: unknown, done: (e: null, address: string, family: number) => void) => done(null, host, 4);
const udp = (): Udp => createSocket({ type: "udp4", recvBufferSize: 4 << 20, sendBufferSize: 4 << 20, lookup: lookup as never });

// ---- the caller

/** A connection, and what only the trial needs of it. */
export type OwnLink = Link & { conn: Conn; move: (local: string) => Promise<void> };

async function connectUdp(host: string, port: number, local?: string): Promise<Udp> {
	const socket = udp();
	socket.on("error", () => {}); // "nobody listens": the caller tries again until it gives up
	if (local) {
		const bound = once(socket, "listening"); // before the call: it may answer at once
		socket.bind(0, local);
		await bound;
	}
	const ready = once(socket, "connect");
	socket.connect(port, host);
	await ready;
	return socket;
}

export async function dialOwn(host: string, port: number, profile: Profile, setting: Setting): Promise<OwnLink> {
	let socket = await connectUdp(host, port);
	const own = randomBytes(CID);
	let last: Buffer = Buffer.alloc(0);
	const transmit = (p: Buffer) => {
		if (p[0] === DATA) last = p;
		socket.send(p);
	};
	let c: Conn | undefined;
	let timer: NodeJS.Timeout | undefined;
	const h = { mine: [] as Buffer[], known: 0, reply: noParts(), proof: Buffer.alloc(PROOF), cid: Buffer.alloc(0), wait: FIRST_WAIT_MS, sentAt: 0, sentOnce: true, rtt: undefined as number | undefined };

	/** Sends the parts that the other side does not have, or a reminder. */
	const begin = (first = false) => {
		if (!first) h.sentOnce = false;
		h.sentAt = performance.now();
		const missing = h.mine.map((_, i) => i).filter((i) => !(h.known & bit(i)));
		for (const i of missing.length ? missing : [0]) {
			const p = Buffer.alloc(BASE_SIZE);
			p[0] = INIT;
			p.set(own, 1);
			p.set(h.proof, 1 + CID);
			p.set([h.reply.have, h.mine.length, i], 1 + CID + PROOF);
			p.writeUInt16BE(h.mine[i].length, INIT_HEAD - 2);
			p.set(h.mine[i], INIT_HEAD);
			transmit(p);
		}
		again(h.wait);
		h.wait *= 2;
	};
	const again = (ms: number) => {
		clearTimeout(timer);
		timer = setTimeout(begin, ms);
	};
	const answered = () => {
		if (h.rtt === undefined && h.sentOnce) h.rtt = performance.now() - h.sentAt;
		if (h.rtt !== undefined) h.wait = Math.max(20, 2 * h.rtt);
	};
	const b = handshakeSocket((m) => {
		h.mine = cut(m);
		begin(true);
	});
	const onMessage = (m: Buffer) => {
		if (m.length < 1 + CID || own.compare(m, 1, 1 + CID)) return;
		if (m[0] === DATA) return void (c && receive(c, m));
		if (c || whole(h.reply)) return;
		if (m[0] === PROVE && m.length === 1 + CID + PROOF) {
			h.proof = Buffer.from(m.subarray(1 + CID));
			h.known = 0;
			begin();
		} else if (m[0] === HAVE && m.length === 2 + CID) {
			answered();
			h.known |= m[1 + CID];
			again(h.wait);
		} else if (m[0] === REPLY && m.length > REPLY_HEAD) {
			answered();
			h.known = full(h.mine.length);
			h.cid = Buffer.from(m.subarray(1 + CID, 1 + 2 * CID));
			addPart(h.reply, m[1 + 2 * CID], m[2 + 2 * CID], m.subarray(REPLY_HEAD, REPLY_HEAD + m.readUInt16BE(REPLY_HEAD - 2)));
			if (whole(h.reply)) b.push(Buffer.concat(h.reply.at));
			else again(10); // the others were on the way at the same time
		}
	};
	socket.on("message", onMessage);
	const close = () => {
		clearTimeout(timer);
		socket.close();
	};
	const s = await initiate(() => b.socket, profile).catch((e) => {
		close();
		throw e;
	});
	clearTimeout(timer);
	const conn = (c = createConnection({ ...keysOf(s), cid: h.cid, transmit, onClosed: () => setImmediate(close), setting, rtt: h.rtt, caller: true }));
	conn.ping = true; // the first packet proves the address, also without a call
	pumpSoon(conn);
	return {
		open: () => openCall(conn),
		close: () => closeConnection(conn),
		onFast: (f) => void (conn.onFast = f),
		conn,
		get numbers() {
			return { cid: h.cid.toString("hex"), packet: last.toString("hex") };
		},
		move: async (local) => {
			const next = await connectUdp(host, port, local);
			next.on("message", onMessage);
			socket.close();
			socket = next;
		},
	};
}

// ---- the other side

type At = Pick<RemoteInfo, "address" | "port">;

type Half = {
	name: string;
	/** Bytes from this address and to it, as long as it is not proven. */
	got: number;
	sent: number;
	proven: boolean;
	parts: Parts;
	started: boolean;
	reply: Buffer[];
	cid: Buffer;
	replyAt: number;
	conn?: Conn;
	/** Where the packets go, and a new address that has to answer first. */
	to: At;
	next?: At & { token: Buffer; got: number; sent: number };
	timer: NodeJS.Timeout;
};

export type Listener = { half: () => number; open: () => number; conns: () => Conn[]; close: () => void; port: number };

export async function listenOwn(host: string, port: number, profile: Profile, setting: Setting, serve: (c: Call, fast: (m: Uint8Array) => void) => void): Promise<Listener> {
	const socket = udp();
	socket.on("error", () => {});
	const ready = once(socket, "listening");
	socket.bind(port, host);
	await ready;
	const secret = randomBytes(32);
	/** By address and number of the caller, and by the number chosen here. */
	const callers = new Map<string, Half>();
	const byCid = new Map<string, Half>();
	let unproven = 0;

	const proofAt = (from: RemoteInfo, cid: Buffer, slot: number) => createHmac("sha256", secret).update(`${from.address} ${from.port} ${slot} `).update(cid).digest().subarray(0, PROOF);
	const isProof = (from: RemoteInfo, cid: Buffer, proof: Buffer) => {
		const slot = Math.floor(Date.now() / PROOF_MS);
		return timingSafeEqual(proof, proofAt(from, cid, slot)) || timingSafeEqual(proof, proofAt(from, cid, slot - 1));
	};
	const forget = (h: Half) => {
		clearTimeout(h.timer);
		callers.delete(h.name);
		byCid.delete(h.cid.toString("latin1"));
		if (!h.conn?.newestAt) unproven--;
	};
	/** Never more than three times what came from there. */
	const answer = (h: Half, from: RemoteInfo, p: Buffer) => {
		if (!h.proven && h.sent + p.length > 3 * h.got) return;
		h.sent += p.length;
		socket.send(p, from.port, from.address);
	};

	const onInit = (m: Buffer, from: RemoteInfo) => {
		if (m.length !== BASE_SIZE) return; // too small to be answered
		const cid = Buffer.from(m.subarray(1, 1 + CID));
		const proof = m.subarray(1 + CID, 1 + CID + PROOF);
		const [have, count, index] = m.subarray(1 + CID + PROOF);
		const name = `${from.address} ${from.port} ${cid.toString("latin1")}`;
		let h = callers.get(name);
		if (h?.conn?.newestAt) return; // open already
		if (!h) {
			const proven = unproven >= PROVE_FROM && isProof(from, cid, proof);
			if (unproven >= PROVE_FROM && !proven) return socket.send(Buffer.concat([Buffer.of(PROVE), cid, proofAt(from, cid, Math.floor(Date.now() / PROOF_MS))]), from.port, from.address);
			if (unproven >= MAX_HALF) return;
			const created: Half = { name, got: 0, sent: 0, proven, parts: noParts(), started: false, reply: [], cid: randomBytes(CID), replyAt: 0, to: { address: from.address, port: from.port }, timer: setTimeout(() => forget(created), HALF_MS) };
			h = created;
			callers.set(name, h);
			unproven++;
		}
		h.got += m.length;
		addPart(h.parts, count, index, m.subarray(INIT_HEAD, INIT_HEAD + Math.min(PART, m.readUInt16BE(INIT_HEAD - 2))));
		if (!whole(h.parts)) return answer(h, from, Buffer.concat([Buffer.of(HAVE), cid, Buffer.of(h.parts.have)]));
		if (!h.started) return start(h, cid, from);
		const mine = h;
		mine.reply.forEach((p, i) => have & bit(i) || answer(mine, from, p));
	};

	const start = (h: Half, cid: Buffer, from: RemoteInfo) => {
		h.started = true;
		const b = handshakeSocket((m) => {
			h.reply = cut(m).map((part, i, all) => {
				const head = Buffer.alloc(REPLY_HEAD);
				head[0] = REPLY;
				head.set(cid, 1);
				head.set(h.cid, 1 + CID);
				head.set([all.length, i], 1 + 2 * CID);
				head.writeUInt16BE(part.length, REPLY_HEAD - 2);
				return Buffer.concat([head, part]);
			});
		});
		respond(b.socket, profile).then(
			(s) => {
				if (!callers.has(h.name)) return; // too late
				byCid.set(h.cid.toString("latin1"), h);
				h.replyAt = performance.now();
				for (const p of h.reply) answer(h, from, p);
				const transmit = (p: Buffer) => socket.send(p, h.to.port, h.to.address);
				h.conn = createConnection({ ...keysOf(s), cid, transmit, onClosed: () => forget(h), serve, setting, caller: false });
				h.conn.onAnswer = (token) => moved(h, token);
			},
			() => {}, // stays until its time is over, so the same attempt costs nothing again
		);
		b.push(Buffer.concat(h.parts.at));
	};

	/** A real packet from elsewhere: ask there, but do not send there yet. */
	const elsewhere = (h: Half, from: RemoteInfo, size: number) => {
		if (h.next?.address !== from.address || h.next.port !== from.port) h.next = { address: from.address, port: from.port, token: randomBytes(QUESTION_SIZE), got: 0, sent: 0 };
		const { next } = h;
		next.got += size;
		if (next.sent + 60 > 3 * next.got) return;
		next.sent += ask(h.conn!, next.token, (p) => socket.send(p, next.port, next.address));
	};
	const moved = (h: Half, token: Uint8Array) => {
		if (!h.next || Buffer.compare(h.next.token, token)) return;
		const other = h.next.address !== h.to.address;
		h.to = { address: h.next.address, port: h.next.port };
		h.next = undefined;
		if (other) knowRtt(h.conn!.r, h.conn!.r.path.srtt, setting.control); // another way: what was known about the old one is void
	};

	const onData = (m: Buffer, from: RemoteInfo) => {
		const h = byCid.get(m.toString("latin1", 1, 1 + CID));
		if (!h?.conn) return;
		const first = !h.conn.newestAt;
		const newest = h.conn.newest;
		if (!receive(h.conn, m)) return;
		if (h.conn.newest > newest && !h.conn.closed && (from.port !== h.to.port || from.address !== h.to.address)) elsewhere(h, from, m.length);
		if (!first) return;
		// the first real packet proves the address
		knowRtt(h.conn.r, performance.now() - h.replyAt, setting.control);
		clearTimeout(h.timer);
		unproven--;
		[h.parts, h.reply] = [noParts(), []];
	};

	socket.on("message", (m, from) => {
		if (m.length < 1 + CID) return;
		if (m[0] === DATA) onData(m, from);
		else if (m[0] === INIT) onInit(m, from);
	});
	const close = () => {
		for (const h of [...callers.values()]) h.conn ? endConnection(h.conn) : forget(h);
		socket.close();
	};
	return { half: () => unproven, open: () => callers.size - unproven, conns: () => [...callers.values()].flatMap((h) => h.conn ?? []), close, port: socket.address().port };
}
