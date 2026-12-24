/**
 * Messages between a node and the Mainline DHT (SPEC 2.5, PLANUNG DH23), after BEP 5 (`ping`,
 * `find_node`), BEP 44 (`get`, `put`) and BEP 43 (`ro`): the node only asks, says so in every
 * request and reads nothing but answers. Same in Go (`mainline_message.go`) and Rust
 * (`mainline_message.rs`), checked with vectors/mainline.json.
 */
import { type Bencode, byteText, decodeBencode, encodeBencode } from "./bencode.ts";
import { mainlineTarget } from "./mainline-entry.ts";

/** Length of an ID and of a target in Mainline. */
export const MAINLINE_ID_LENGTH = 20;
/** Longest `v` of an entry that is read: with its length in front these are 1000 bytes, the most that BEP 44 allows. */
export const MAINLINE_MAX_VALUE = 996;
/** Nodes in one answer that count. */
export const MAINLINE_MAX_NODES = 8;
/** Longest token for `put` that counts. */
export const MAINLINE_MAX_TOKEN = 128;

/** An entry as BEP 44 has it, without `salt`: key, number, signature and value. */
export type MainlineEntry = { k: Uint8Array; seq: number; sig: Uint8Array; v: Uint8Array };

/** What the node asks. `put` needs the token from the answer of the same node to `get`. */
export type MainlineQuery = { kind: "ping" } | { kind: "find_node" | "get"; target: Uint8Array } | { kind: "put"; token: Uint8Array; entry: MainlineEntry };

/** A node that an answer names. */
export type MainlineContact = { id: Uint8Array; ip: Uint8Array; port: number };

/** The content of an answer; `entry` is not checked yet (`openMainlineEntry`). */
export type MainlineAnswer = { txid: Uint8Array; id: Uint8Array; nodes: MainlineContact[]; token?: Uint8Array; entry?: MainlineEntry };

const utf8 = new TextEncoder();
const dict = (o: Record<string, Bencode>) => new Map(Object.entries(o));

/**
 * A request: `id` is the ID of the node, `txid` comes back in the answer. `put` also names the
 * target, which follows from the key: BEP 44 does not have it there, but the library `mainline`,
 * which many nodes use, drops a `put` without it. The others ignore it.
 */
export function encodeMainlineQuery(txid: Uint8Array, id: Uint8Array, q: MainlineQuery): Uint8Array {
	const a = dict({ id, ...("target" in q ? { target: q.target } : {}), ...(q.kind === "put" ? { target: mainlineTarget(q.entry.k), token: q.token, ...q.entry } : {}) });
	return encodeBencode(dict({ a, q: utf8.encode(q.kind), ro: 1, t: txid, y: utf8.encode("q") }));
}

const bytes = (v: Bencode | undefined, length?: number): Uint8Array | undefined => (v instanceof Uint8Array && (length === undefined || v.length === length) ? v : undefined);

/**
 * Reads a packet. Undefined: it is no answer (or none that can be read), nothing happens.
 * `refused`: the other side reports an error, or its answer is not what it should be; the
 * question is over.
 */
export function decodeMainlineAnswer(packet: Uint8Array): MainlineAnswer | { txid: Uint8Array; refused: true } | undefined {
	let m: Bencode;
	try {
		m = decodeBencode(packet);
	} catch {
		return undefined;
	}
	if (!(m instanceof Map)) return undefined;
	const txid = bytes(m.get("t"));
	const y = bytes(m.get("y"), 1);
	const kind = y && byteText(y);
	if (!txid || (kind !== "r" && kind !== "e")) return undefined;
	const refused = { txid, refused: true } as const;
	const r = m.get("r");
	if (kind === "e" || !(r instanceof Map)) return refused;
	const id = bytes(r.get("id"), MAINLINE_ID_LENGTH);
	const list = r.has("nodes") ? bytes(r.get("nodes")) : new Uint8Array(0);
	if (!id || !list || list.length % 26 !== 0) return refused;
	const nodes: MainlineContact[] = [];
	for (let i = 0; i < list.length && nodes.length < MAINLINE_MAX_NODES; i += 26) nodes.push({ id: list.slice(i, i + 20), ip: list.slice(i + 20, i + 24), port: (list[i + 24]! << 8) | list[i + 25]! });
	const token = bytes(r.get("token"));
	const answer: MainlineAnswer = { txid, id, nodes, ...(token && token.length > 0 && token.length <= MAINLINE_MAX_TOKEN ? { token } : {}) };
	if (!r.has("v")) return answer;
	const [k, seq, sig, v] = [bytes(r.get("k"), 32), r.get("seq"), bytes(r.get("sig"), 64), bytes(r.get("v"))];
	if (!k || typeof seq !== "number" || seq < 0 || !sig || !v || v.length > MAINLINE_MAX_VALUE) return refused;
	return { ...answer, entry: { k, seq, sig, v } };
}
