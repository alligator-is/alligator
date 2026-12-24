/**
 * Nodes of a small Mainline DHT for the acceptance of our client (PLANUNG 69 step 4d.8), written
 * after the text of BEP 5, 43 and 44 and without any code of the library: a mistake in both would
 * otherwise not show. One process with one node per IP; `dht-mainline.ts` starts it in the container.
 *
 *     node dht-mainline-server.ts <port> <ip> [<ip>]…
 *
 * The first node is the start contact of the others. Prints {"ready": …} once they know each other,
 * then one line of JSON for each line of stdin:
 *   clock <ms>              shifts the clock of the nodes to this many ms from the real time
 *   lie <how> <n>[,<n>]…    these nodes lie from now on (LIES), `honest`: no longer
 *   items                   what is stored: [node, k, seq, size of v, ms since the last put]
 *   item <k>                seq, sig and v of the latest entry of this key
 *   stats                   what strangers have asked since the last time
 */
import { createHash, createPublicKey, generateKeyPairSync, randomBytes, sign, verify } from "node:crypto";
import { createSocket, type Socket } from "node:dgram";
import { createInterface } from "node:readline";

// --- bencoding (BEP 3): Buffer, bigint, list, dictionary with its keys in latin1 ------------------

type Ben = Buffer | bigint | Ben[] | Map<string, Ben>;

function encode(v: Ben): Buffer {
	if (Buffer.isBuffer(v)) return Buffer.concat([Buffer.from(`${v.length}:`), v]);
	if (typeof v === "bigint") return Buffer.from(`i${v}e`);
	if (Array.isArray(v)) return Buffer.concat([Buffer.from("l"), ...v.map(encode), Buffer.from("e")]);
	const keys = [...v.keys()].sort((a, b) => (a < b ? -1 : 1)); // latin1: the order of the bytes
	return Buffer.concat([Buffer.from("d"), ...keys.flatMap((k) => [encode(Buffer.from(k, "latin1")), encode(v.get(k)!)]), Buffer.from("e")]);
}

/** Throws on everything that is not exactly one value with sorted keys (BEP 44: 203). */
function decode(b: Buffer): Ben {
	let at = 0;
	const until = (end: string) => {
		const i = b.indexOf(end, at, "latin1");
		if (i < 0) throw new Error("bencode");
		const s = b.toString("latin1", at, i);
		at = i + 1;
		return s;
	};
	const value = (): Ben => {
		const c = String.fromCharCode(b[at] ?? 0);
		if (c === "i") {
			at++;
			const s = until("e");
			if (!/^(0|-?[1-9]\d*)$/.test(s)) throw new Error("bencode");
			return BigInt(s);
		}
		if (c === "l" || c === "d") {
			at++;
			const list: Ben[] = [];
			while (b[at] !== 0x65) list.push(value());
			at++;
			if (c === "l") return list;
			const m = new Map<string, Ben>();
			let last = "";
			for (let i = 0; i < list.length; i += 2) {
				const [k, v] = [list[i], list[i + 1]];
				if (!Buffer.isBuffer(k) || v === undefined || (i > 0 && k.toString("latin1") <= last)) throw new Error("bencode");
				m.set((last = k.toString("latin1")), v);
			}
			return m;
		}
		const s = until(":");
		if (!/^(0|[1-9]\d*)$/.test(s) || at + Number(s) > b.length) throw new Error("bencode");
		return b.subarray(at, (at += Number(s)));
	};
	const v = value();
	if (at !== b.length) throw new Error("bencode");
	return v;
}

const dict = (o: Record<string, Ben | undefined>) => new Map(Object.entries(o).filter((e): e is [string, Ben] => e[1] !== undefined));
const text = (s: string) => Buffer.from(s, "latin1");

// --- nodes ---------------------------------------------------------------------------------------

type Contact = { id: Buffer; ip: string; port: number };
type Item = { k: Buffer; seq: bigint; sig: Buffer; v: Buffer; at: number };
type Node = Contact & { socket: Socket; table: Contact[]; items: Map<string, Item>; /** first one of each key */ first: Map<string, Item>; secret: Buffer; lie: string; asking: Map<string, (r: Map<string, Ben>, from: Contact) => void> };

const sha1 = (...b: Buffer[]) => createHash("sha1").update(Buffer.concat(b)).digest();
/** BEP 44: without a new `put` an item ends after 2 hours. */
const EXPIRES = 7_200_000;
let offset = 0;
const now = () => Date.now() + offset;

const nodes: Node[] = [];
const stats = { asked: {} as Record<string, number>, answered: 0, errors: {} as Record<string, number>, unreadable: 0, withoutRo: 0, strange: [] as string[], largest: 0, ids: new Set<string>() };

const distance = (a: Buffer, b: Buffer) => BigInt(`0x${Buffer.from(a.map((x, i) => x ^ b[i]!)).toString("hex")}`);
const nearest = (list: Contact[], target: Buffer) => [...list].sort((a, b) => (distance(a.id, target) < distance(b.id, target) ? -1 : 1)).slice(0, 8);
const compact = (c: Contact) => Buffer.concat([c.id, Buffer.from(c.ip.split(".").map(Number)), Buffer.from([c.port >> 8, c.port & 255])]);

/** BEP 5: at most 8 nodes per bucket, a bucket is the length of the common start with the own ID. */
function learn(n: Node, c: Contact): void {
	const bits = (id: Buffer) => 160 - distance(n.id, id).toString(2).length;
	if (c.id.equals(n.id) || n.table.some((x) => x.id.equals(c.id))) return;
	if (n.table.filter((x) => bits(x.id) === bits(c.id)).length < 8) n.table.push(c);
}

function ask(n: Node, to: { ip: string; port: number }, q: string, a: Record<string, Ben>): Promise<Map<string, Ben> | undefined> {
	const t = randomBytes(2).toString("latin1");
	return new Promise((resolve) => {
		const timer = setTimeout(() => (n.asking.delete(t), resolve(undefined)), 1000);
		n.asking.set(t, (r, from) => {
			if (from.ip !== to.ip || from.port !== to.port) return;
			clearTimeout(timer);
			n.asking.delete(t);
			learn(n, from);
			resolve(r);
		});
		n.socket.send(encode(dict({ a: dict({ id: n.id, ...a }), q: text(q), t: text(t), y: text("q") })), to.port, to.ip);
	});
}

/** Looks for its own ID, until no node names one it does not know yet. */
async function join(n: Node, first: Contact): Promise<void> {
	const asked = new Set<string>([n.ip]);
	let next = [first];
	while (next.length) {
		const found: Contact[] = [];
		for (const c of next) {
			asked.add(c.ip);
			const list = (await ask(n, c, "find_node", { target: n.id }))?.get("nodes");
			if (Buffer.isBuffer(list)) for (let i = 0; i + 26 <= list.length; i += 26) found.push({ id: list.subarray(i, i + 20), ip: list.subarray(i + 20, i + 24).join("."), port: list.readUInt16BE(i + 24) });
		}
		next = found.filter((c, i) => !asked.has(c.ip) && found.findIndex((x) => x.ip === c.ip) === i);
	}
}

/** BEP 5: a token is only for the IP that asked, for at least 5 and at most 10 minutes. */
const token = (n: Node, ip: string, age = 0) => sha1(text(ip), n.secret, text(String(Math.floor(now() / 300_000) - age))).subarray(0, 8);
const spki = (k: Buffer) => createPublicKey({ key: Buffer.concat([Buffer.from("302a300506032b6570032100", "hex"), k]), format: "der", type: "spki" });
const signable = (salt: Buffer, seq: bigint, v: Buffer) => Buffer.concat([salt.length ? Buffer.concat([text("4:salt"), encode(salt)]) : text(""), text(`3:seqi${seq}e1:v`), v]);

/** An error of BEP 5 or 44, sent back to whoever asked. */
class Refused extends Error {
	code: number;
	constructor(code: number, message: string) {
		super(message);
		this.code = code;
	}
}

const bytes = (a: Map<string, Ben>, key: string, length?: number): Buffer => {
	const b = a.get(key);
	if (!Buffer.isBuffer(b) || (length !== undefined && b.length !== length)) throw new Refused(203, `invalid ${key}`);
	return b;
};

function answer(n: Node, q: string, a: Map<string, Ben>, from: { ip: string }): Record<string, Ben | undefined> {
	bytes(a, "id", 20);
	if (q === "ping") return {};
	if (q === "find_node") return { nodes: near(n, bytes(a, "target", 20)) };
	if (q === "get") {
		const target = bytes(a, "target", 20);
		const key = target.toString("hex");
		const item = n.lie === "old" ? n.first.get(key) : n.items.get(key);
		const r: Record<string, Ben | undefined> = { token: token(n, from.ip), nodes: near(n, target) };
		if (!item || (now() - item.at > EXPIRES && n.lie !== "old")) return r;
		const known = a.get("seq");
		return typeof known === "bigint" && item.seq <= known ? { ...r, seq: item.seq } : { ...r, k: item.k, seq: item.seq, sig: item.sig, v: decode(item.v) };
	}
	if (q !== "put") throw new Refused(204, "method unknown");
	const t = bytes(a, "token");
	if (![0, 1].some((age) => t.equals(token(n, from.ip, age)))) throw new Refused(203, "bad token");
	const v = a.get("v");
	const seq = a.get("seq");
	if (v === undefined || typeof seq !== "bigint" || seq < 0n || seq > 0x7fffffffffffffffn) throw new Refused(203, "only mutable items here");
	const [k, sig, value] = [bytes(a, "k", 32), bytes(a, "sig", 64), encode(v)];
	const salt = a.has("salt") ? bytes(a, "salt") : text("");
	// "whose encoded size < 1000": the strict reading, other nodes take one byte more
	if (value.length >= 1000) throw new Refused(205, "v too big");
	if (salt.length > 64) throw new Refused(207, "salt too big");
	if (!verify(null, signable(salt, seq, value), spki(k), sig)) throw new Refused(206, "invalid signature");
	const key = sha1(k, salt).toString("hex");
	const old = n.items.get(key);
	const current = old && now() - old.at <= EXPIRES ? old : undefined;
	const cas = a.get("cas");
	if (current && cas !== undefined && cas !== current.seq) throw new Refused(301, "cas mismatch");
	if (current && (seq < current.seq || (seq === current.seq && !current.v.equals(value)))) throw new Refused(302, "seq less than current");
	const item = { k: Buffer.from(k), seq, sig: Buffer.from(sig), v: value, at: now() };
	n.items.set(key, item);
	if (!n.first.has(key)) n.first.set(key, item);
	return {};
}

// --- lies ----------------------------------------------------------------------------------------

const stranger = generateKeyPairSync("ed25519");
const strangerKey = stranger.publicKey.export({ format: "der", type: "spki" }).subarray(-32);

/** Contacts next to the target that lead to private nets, to nobody and to this node under other names. */
const badContacts = (n: Node, target: Buffer) =>
	["127.0.0.1", "10.0.0.1", "0.0.0.0", "224.0.0.1", "192.168.1.1", "198.18.250.1", n.ip, n.ip].map((ip, i) => {
		const id = Buffer.from(target);
		id[19]! ^= i + 1;
		return compact({ id, ip, port: ip === "0.0.0.0" ? 0 : n.port });
	});
const near = (n: Node, target: Buffer) => Buffer.concat(n.lie === "contacts" ? badContacts(n, target) : nearest(n.table, target).map(compact));

/** What a lying node does with the entry in its answer. `silent`, `huge`, `deep`: see `receive`. */
const LIES: Record<string, (n: Node, r: Record<string, Ben | undefined>) => Record<string, Ben | undefined>> = {
	honest: (_, r) => r,
	old: (_, r) => r,
	contacts: (_, r) => r,
	silent: (_, r) => r,
	huge: (_, r) => r,
	deep: (_, r) => r,
	/** another ID than the one the others name */
	id: (_, r) => ({ ...r, id: randomBytes(20) }),
	signature: (_, r) => ({ ...r, ...(Buffer.isBuffer(r.sig) ? { sig: Buffer.concat([r.sig.subarray(0, 63), Buffer.from([r.sig[63]! ^ 1])]) } : {}) }),
	/** a later number than signed */
	later: (_, r) => ({ ...r, ...(typeof r.seq === "bigint" ? { seq: r.seq + 1n } : {}) }),
	/** a valid entry of another key, with a later number */
	forged: (_, r) => {
		const v = encode(Buffer.isBuffer(r.v) ? r.v : text("x"));
		const seq = (typeof r.seq === "bigint" ? r.seq : 0n) + 1n;
		return { ...r, k: strangerKey, seq, v: decode(v), sig: sign(null, signable(text(""), seq, v), stranger.privateKey) };
	},
};

function receive(n: Node, packet: Buffer, from: { ip: string; port: number }): void {
	let m: Ben;
	try {
		m = decode(packet);
	} catch {
		stats.unreadable++;
		return;
	}
	if (!(m instanceof Map)) return;
	const own = nodes.some((x) => x.ip === from.ip);
	const word = (k: string) => (Buffer.isBuffer(m.get(k)) ? (m.get(k) as Buffer).toString("latin1") : "");
	const [t, y, q] = [word("t"), word("y"), word("q")];
	const r = m.get("r");
	if (y === "r" && r instanceof Map) {
		const id = r.get("id");
		if (Buffer.isBuffer(id) && id.length === 20) n.asking.get(t)?.(r, { id: Buffer.from(id), ...from });
		return;
	}
	const a = m.get("a");
	if (y !== "q" || !(a instanceof Map)) return;
	if (!own) {
		stats.asked[q] = (stats.asked[q] ?? 0) + 1;
		stats.largest = Math.max(stats.largest, packet.length);
		const id = a.get("id");
		if (Buffer.isBuffer(id)) stats.ids.add(id.toString("hex"));
		for (const k of [...m.keys(), ...[...a.keys()].map((k) => `a.${k}`)]) if (!["a", "q", "ro", "t", "y", "a.id", "a.k", "a.seq", "a.sig", "a.target", "a.token", "a.v"].includes(k) && !stats.strange.includes(k)) stats.strange.push(k);
	}
	// BEP 43: a node that only asks is not taken into the table
	if (m.get("ro") !== 1n) {
		if (!own) stats.withoutRo++;
		const id = a.get("id");
		if (Buffer.isBuffer(id) && id.length === 20) void ask(n, from, "ping", {});
	}
	const send = (b: Buffer) => n.socket.send(b, from.port, from.ip);
	if (!own && n.lie === "silent") return;
	if (!own && n.lie === "huge") return send(encode(dict({ r: dict({ id: n.id, nodes: Buffer.alloc(26 * 1000, 7), token: text("x") }), t: text(t), y: text("r") })));
	if (!own && n.lie === "deep") return send(Buffer.concat([text("d1:rd2:id20:"), n.id, text("1:v"), Buffer.alloc(1400, "l")]));
	try {
		const result = answer(n, q, a, from);
		const lied = own ? result : LIES[n.lie]!(n, result);
		if (!own) stats.answered++;
		send(encode(dict({ ip: Buffer.concat([Buffer.from(from.ip.split(".").map(Number)), Buffer.from([from.port >> 8, from.port & 255])]), r: dict({ id: n.id, ...lied }), t: text(t), v: text("TT01"), y: text("r") })));
	} catch (e) {
		if (!(e instanceof Refused)) throw e;
		stats.errors[e.code] = (stats.errors[e.code] ?? 0) + 1;
		send(encode(dict({ e: [BigInt(e.code), text(e.message)], t: text(t), y: text("e") })));
	}
}

// --- run -----------------------------------------------------------------------------------------

function command(line: string): unknown {
	const [name, arg = "", list = ""] = line.split(" ");
	if (name === "clock") return (offset = Number(arg));
	if (name === "lie") {
		if (!LIES[arg]) throw new Error(`unknown lie ${arg}`);
		for (const i of list.split(",")) nodes[Number(i)]!.lie = arg;
		return arg;
	}
	const all = nodes.flatMap((n, i) => [...n.items.values()].filter((x) => now() - x.at <= EXPIRES).map((x) => ({ i, ...x })));
	if (name === "items") return all.map((x) => [x.i, x.k.toString("hex"), String(x.seq), x.v.length, now() - x.at]);
	if (name === "item") {
		const [x] = all.filter((x) => x.k.toString("hex") === arg).sort((a, b) => (a.seq > b.seq ? -1 : 1));
		return x ? { seq: String(x.seq), sig: x.sig.toString("hex"), v: (decode(x.v) as Buffer).toString("hex") } : null;
	}
	const out = { ...stats, strange: [...stats.strange], ids: stats.ids.size, strangers: nodes.reduce((s, n) => s + n.table.filter((c) => !nodes.some((x) => x.ip === c.ip)).length, 0) };
	Object.assign(stats, { asked: {}, answered: 0, errors: {}, unreadable: 0, withoutRo: 0, strange: [], largest: 0, ids: new Set() });
	return out;
}

const [port, ...ips] = process.argv.slice(2);
for (const ip of ips) {
	const socket = createSocket("udp4");
	const n: Node = { id: randomBytes(20), ip, port: Number(port), socket, table: [], items: new Map(), first: new Map(), secret: randomBytes(8), lie: "honest", asking: new Map() };
	socket.on("message", (b, from) => receive(n, b, { ip: from.address, port: from.port }));
	socket.on("error", (e) => console.error(`${ip}: ${e.message}`));
	await new Promise<void>((r) => socket.bind(n.port, ip, r));
	nodes.push(n);
}
for (const n of nodes.slice(1)) await join(n, nodes[0]!);
console.log(JSON.stringify({ ready: nodes.length, contacts: nodes.map((n) => n.table.length) }));
for await (const line of createInterface({ input: process.stdin })) console.log(JSON.stringify(command(line)));
process.exit(0);
