/**
 * pkarr relays (SPEC 2, PLANUNG 4.7, GS16): a node hands its entry to its own relays over HTTP and
 * finds that of others there. The entry is built like that in the Mainline DHT
 * (`mainline-entry.ts`): under a key that changes every day and that only who knows `appKey` and
 * peer ID can compute, so nobody else sees that or when a node publishes.
 *
 * To the relay goes `signature ‖ uint64be(µs) ‖ packet` via `PUT /<z32>`, back via `GET /<z32>`. Same
 * as go/pkarr_relay.go and rust/src/pkarr_relay.rs, checked with vectors/pkarr.json.
 */
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { concatBytes, equalBytes } from "./bytes.ts";
import { blindPublicKey, pkarrBlindFactor } from "./dht-blind.ts";
import { httpFetch } from "./http.ts";
import { peerIdEd25519, verifyEd25519, type Identity, type PeerId } from "./identity.ts";
import { createBlindedEntry, openMainlineEntry, type MainlineEntryError } from "./mainline-entry.ts";
import { PKARR_MAX_PACKET, PKARR_REPUBLISH_MS, pkarrSignable, z32Decode, z32Encode } from "./pkarr.ts";
import type { ProxySetting } from "./proxy.ts";

const DAY_MS = 86_400_000;
/** In the first hour of a day an entry may still be under the key of the day before (as in 2.5). */
const OVERLAP_MS = 3_600_000;

/** The key of a peer at the relays on this day, for whoever knows the network key. */
export const pkarrDayKey = (kNet: Uint8Array, peer: PeerId, day: number): Uint8Array => blindPublicKey(peerIdEd25519(peer), pkarrBlindFactor(kNet, peer, day));

/** Name of a peer at the relays on this day: z-base32 of `pkarrDayKey`. */
export const pkarrName = (kNet: Uint8Array, peer: PeerId, day: number): string => z32Encode(pkarrDayKey(kNet, peer, day));

/** The days under which a peer may be found now: today, in the first hour also yesterday. */
export function pkarrDays(nowMs: number): number[] {
	const day = Math.floor(nowMs / DAY_MS);
	return nowMs % DAY_MS < OVERLAP_MS ? [day, day - 1] : [day];
}

function u64be(n: number): Uint8Array {
	const b = new Uint8Array(8);
	new DataView(b.buffer).setBigUint64(0, BigInt(n));
	return b;
}

/**
 * What a node hands to its relays: the name of the day of `timestampUs` and the payload with the
 * ticket from peer ID and `addrs` (the caller picks only public addresses, SPEC 2). Fails with the
 * code `mainline` if they do not fit (`mainlineFits`).
 */
export function createPkarr(id: Identity, kNet: Uint8Array, addrs: Uint8Array[], timestampUs: number, nonce: Uint8Array): { name: string; payload: Uint8Array } {
	const day = Math.floor(timestampUs / 1000 / DAY_MS);
	const e = createBlindedEntry(id, kNet, pkarrBlindFactor(kNet, id.peerId, day), addrs, timestampUs, nonce);
	return { name: z32Encode(e.k), payload: concatBytes(e.sig, u64be(e.seq), e.v) };
}

/**
 * Why `openPkarr` rejects a payload, by the check that failed: size, signature, timestamp in
 * the `future`, DNS packet, TXT record, decryption or ticket.
 */
export type PkarrError = "size" | Exclude<MainlineEntryError, "key">;
/** Result of `openPkarr`: the addresses with the timestamp (µs), or the reason for rejection. */
export type PkarrResult = { addrs: Uint8Array[]; timestampUs: number } | { error: PkarrError };

/** Checks size and signature of the payload (the relay does this too); returns timestamp and packet. */
export function verifyPkarr(payload: Uint8Array, edKey: Uint8Array): { timestampUs: number; packet: Uint8Array } | { error: "size" | "signature" } {
	if (payload.length < 72 + 12 || payload.length > 72 + PKARR_MAX_PACKET) return { error: "size" };
	const ts = Number(new DataView(payload.buffer, payload.byteOffset + 64, 8).getBigUint64(0));
	const packet = payload.subarray(72);
	if (!Number.isSafeInteger(ts) || !verifyEd25519(payload.subarray(0, 64), pkarrSignable(ts, packet), edKey)) return { error: "signature" };
	return { timestampUs: ts, packet };
}

/**
 * Checks and opens what a relay returned for the name of `peer` on this day: size, then as with an
 * entry of the Mainline DHT (`openMainlineEntry`). The caller filters the addresses like foreign
 * ones (SPEC 2).
 */
export function openPkarr(payload: Uint8Array, peer: PeerId, kNet: Uint8Array, nowUs: number, day: number): PkarrResult {
	const k = pkarrDayKey(kNet, peer, day);
	const v = verifyPkarr(payload, k);
	if ("error" in v) return v;
	const r = openMainlineEntry({ k, seq: v.timestampUs, sig: payload.subarray(0, 64), v: v.packet }, k, peer, kNet, nowUs / 1000);
	return "error" in r ? { error: r.error as PkarrError } : { ...r, timestampUs: v.timestampUs };
}

/**
 * Addresses of a peer from a relay; of several days the latest entry counts. `kNets` are tried one
 * after the other until one brings an entry. `proxy` as in node.json; default: from the environment.
 */
export async function findPkarr(relay: string, peer: PeerId, kNets: Uint8Array[], nowMs: number, signal?: AbortSignal, proxy?: ProxySetting): Promise<Uint8Array[]> {
	for (const kNet of kNets) {
		const one = async (day: number) => {
			const payload = await fetchPkarr(relay, pkarrName(kNet, peer, day), signal, proxy);
			const r = payload && openPkarr(payload, peer, kNet, nowMs * 1000, day);
			return r && "addrs" in r ? r : undefined;
		};
		const got = (await Promise.all(pkarrDays(nowMs).map(one))).filter((r) => r !== undefined);
		if (got.length > 0) return got.reduce((a, b) => (b.timestampUs > a.timestampUs ? b : a)).addrs;
	}
	return [];
}

/** Deadline of a request to a relay. */
export const PKARR_HTTP_MS = 10_000;

/** One request to a relay, `PKARR_HTTP_MS`: it reads no more than an entry can have, and follows to no other URL. */
function ask(method: string, relay: string, name: string, body: Uint8Array | undefined, signal: AbortSignal | undefined, proxy: ProxySetting) {
	const end = AbortSignal.any([AbortSignal.timeout(PKARR_HTTP_MS), ...(signal ? [signal] : [])]);
	return httpFetch(method, `${relay.replace(/\/+$/, "")}/${name}`, { max: 72 + PKARR_MAX_PACKET, signal: end, proxy, ...(body ? { body } : {}) });
}

/**
 * Payload to a relay (`PUT /<z32>`); throws on any response other than 2xx (409: older than known).
 * `proxy` as in node.json; default: from the environment.
 */
export async function publishPkarr(relay: string, name: string, payload: Uint8Array, signal?: AbortSignal, proxy?: ProxySetting): Promise<void> {
	const { status } = await ask("PUT", relay, name, payload, signal, proxy);
	if (status < 200 || status > 299) throw new Error(`pkarr relay ${relay}: ${status}`);
}

/**
 * Hands the entries to every relay, all at the same time: one that does not answer keeps nobody waiting. Throws
 * afterwards if one of them did not take them, with what each of these said.
 */
export async function handToRelays(relays: string[], entries: Array<{ name: string; payload: Uint8Array }>, proxy?: ProxySetting): Promise<void> {
	const all = await Promise.allSettled(relays.map(async (r) => { for (const e of entries) await publishPkarr(r, e.name, e.payload, undefined, proxy); }));
	const failed = all.flatMap((r, i) => (r.status === "rejected" ? [pkarrFault(relays[i]!, r.reason)] : []));
	if (failed.length > 0) throw new Error(failed.join("; "));
}

/** One line that names the relay. */
function pkarrFault(relay: string, e: unknown): string {
	const text = e instanceof Error ? e.message : String(e);
	return text.startsWith("pkarr relay ") ? text : `pkarr relay ${relay}: ${text}`;
}

/** First waiting time after a failure of `startPkarrLoop`; it doubles each time. */
export const PKARR_RETRY_MS = 60_000;

/**
 * Runs `publish` now and then every `PKARR_REPUBLISH_MS`, after a failure sooner: after 1, 2, 4 … min.
 * `first` says what went wrong the first time (undefined: nothing).
 */
export function startPkarrLoop(publish: () => Promise<void>, retryMs = PKARR_RETRY_MS): { first: Promise<string | undefined>; stop: () => void } {
	let timer: NodeJS.Timeout | undefined;
	let stopped = false;
	let fails = 0;
	const run = async (): Promise<string | undefined> => {
		const fault = await publish().then(() => undefined, (e: Error) => e.message);
		fails = fault === undefined ? 0 : fails + 1;
		if (!stopped) {
			timer = setTimeout(() => void run(), fails === 0 ? PKARR_REPUBLISH_MS : Math.min(retryMs * 2 ** Math.min(fails - 1, 10), PKARR_REPUBLISH_MS));
			timer.unref();
		}
		return fault;
	};
	return {
		first: run(),
		stop: () => {
			stopped = true;
			clearTimeout(timer);
		},
	};
}

/** Payload from the relay (`GET /<z32>`), `undefined` on 404. `proxy` as in node.json; default: from the environment. */
export async function fetchPkarr(relay: string, name: string, signal?: AbortSignal, proxy?: ProxySetting): Promise<Uint8Array | undefined> {
	const r = await ask("GET", relay, name, undefined, signal, proxy);
	if (r.status === 404) return undefined;
	if (r.status !== 200 || !r.body) throw new Error(`pkarr relay ${relay}: ${r.status === 200 ? "too long" : r.status}`);
	return r.body;
}

/** The test relay holds at most this many entries; then the oldest gives way. */
export const PKARR_RELAY_MAX = 10_000;

/**
 * Small in-memory pkarr relay, without DHT: for tests and for an own network without
 * Mainline DHT. `PUT /<z32>` checks size and signature (400, 413), rejects an older
 * timestamp (409) and answers 204; `GET /<z32>` returns the payload (200) or 404.
 */
export function servePkarrRelay(o: { host: string; port: number }): Promise<{ port: number; close: () => Promise<void> }> {
	const store = new Map<string, { ts: number; payload: Uint8Array }>();
	const server = createServer((req, res) => {
		const key = (req.url ?? "").replace(/^http:\/\/[^/]*/i, "").slice(1); // a server takes the whole URL too (RFC 9112, 3.2.2)
		const ed = z32Decode(key);
		const end = (code: number, body?: Uint8Array) => {
			res.writeHead(code, body ? { "content-type": "application/pkarr.org/relays#payload", "content-length": body.length } : { "content-length": 0 });
			res.end(body);
		};
		if (!ed) return end(400);
		if (req.method === "GET") {
			const e = store.get(key);
			return e ? end(200, e.payload) : end(404);
		}
		if (req.method !== "PUT") return end(405);
		const chunks: Buffer[] = [];
		let size = 0;
		req.on("data", (c: Buffer) => {
			size += c.length;
			if (size <= 72 + PKARR_MAX_PACKET) chunks.push(c);
		});
		req.on("end", () => {
			if (size > 72 + PKARR_MAX_PACKET) return end(413);
			const payload = new Uint8Array(Buffer.concat(chunks));
			const v = verifyPkarr(payload, ed);
			if ("error" in v) return end(400);
			const old = store.get(key);
			if (old && (old.ts > v.timestampUs || (old.ts === v.timestampUs && !equalBytes(old.payload, payload)))) return end(409);
			store.delete(key);
			store.set(key, { ts: v.timestampUs, payload });
			if (store.size > PKARR_RELAY_MAX) store.delete(store.keys().next().value!);
			end(204);
		});
	});
	return new Promise((resolve, reject) => {
		server.once("error", reject);
		server.listen(o.port, o.host, () => {
			const port = (server.address() as AddressInfo).port;
			resolve({ port, close: () => new Promise<void>((r) => server.close(() => r())) });
		});
	});
}
