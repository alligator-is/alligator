/**
 * Fast data (SPEC 5.7) in the test peer. The same methods and the same flow in go/cmd/peer/fast.go and
 * rust/src/bin/peer/fast.rs.
 *
 * | ID | Name   | kind         | does |
 * |----|--------|--------------|------|
 * | 20 | places | source, fast | items 0, 1, 2 …, one per ms, until cancel |
 * | 21 | moves  | duplex, fast | returns every item, result = how many came |
 * | 22 | mark   | notify, fast | remembers its argument |
 * | 23 | marks  | call         | [last argument of mark, how many came] |
 * | 24 | pieces | duplex, fast, queue 32 | returns every item; with an argument it sends them with `streamPace` of so many ms |
 * | 25 | scraps | the same, ordered: false | returns every item |
 *
 * The client reads or sends until number 100 is through. What arrives grows; some may be missing. To `pieces` it
 * sends bursts and says how many of one came back: 24 items in datagrams, more than wait without "queue", and 56
 * where there are none, more than the 16 credits of the start and the 32 that wait. From `scraps` they may come
 * back in any order, but none twice; it says how many were overtaken. At last both sides of `pieces` send with
 * `streamPace`, never more than may wait: none of the 200 is missing, also over QUIC with a bad line, because they
 * go over the stream there.
 */
import { call, duplex, notify, source } from "../api.ts";
import { KIND } from "../manifest.ts";
import { hasDatagrams, openStreamName, streamCloseSend, streamPace, streamRecv, streamSend, type RpcConn, type ServiceMethod } from "../rpc.ts";

const describe = { delivery: "fast" };
const marks = [0, 0];
const sleep = (ms: number) => new Promise<void>((r) => setTimeout(r, ms));
const LAST = 100;
const LAST_SCRAP = 500;
const PACED = 200;
const AHEAD_MS = 50;

export function fastMethods(): ServiceMethod[] {
	const back: ServiceMethod["stream"] = async (c, input, out) => {
		if (typeof c.args[0] === "number") streamPace(c.stream!, c.args[0]);
		for await (const v of input) await out(v);
		return null;
	};
	return [
		{
			name: "places",
			id: 20,
			kind: KIND.output,
			describe,
			stream: async (_c, _in, out, signal) => {
				for (let i = 0; !signal.aborted; i++) {
					await out(i);
					await sleep(1);
				}
				return null;
			},
		},
		{
			name: "moves",
			id: 21,
			kind: KIND.duplex,
			describe,
			stream: async (_c, input, out) => {
				let n = 0;
				for await (const v of input) {
					await out(v);
					n++;
				}
				return n;
			},
		},
		{ name: "mark", id: 22, kind: KIND.notify, describe, handler: (c) => ((marks[0] = c.args[0] as number), marks[1]!++, null) },
		{ name: "marks", id: 23, handler: () => [...marks] },
		{ name: "pieces", id: 24, kind: KIND.duplex, describe: { ...describe, queue: 32 }, stream: back },
		{ name: "scraps", id: 25, kind: KIND.duplex, describe: { ...describe, queue: 32, ordered: false }, stream: back },
	];
}

/** Flow of the client; throws at the first deviation. Returns what it has seen. */
export async function fastClient(c: RpcConn): Promise<string> {
	const end = Date.now() + 20_000;
	const check = (what: string, ok: boolean) => {
		if (!ok) throw new Error(what);
	};
	const grows = async (what: string, items: AsyncIterable<unknown>): Promise<number> => {
		let last = -1;
		let count = 0;
		for await (const v of items) {
			check(`${what}: ${v} after ${last}`, typeof v === "number" && v > last);
			last = v as number;
			count++;
			if (last >= LAST) break;
			check(`${what}: only up to ${last}`, Date.now() < end);
		}
		return last + 1 - count;
	};
	const missing = await grows("places", source(c, "places"));

	const d = duplex(c, "moves");
	let sent = 0;
	let through = false;
	const sending = (async () => {
		for (; !through && Date.now() < end; await sleep(1)) await d.send(sent++);
		await d.close();
	})();
	let last = -1;
	for await (const v of d) {
		check(`moves: ${v} after ${last}`, typeof v === "number" && v > last);
		last = v as number;
		if (last >= LAST) through = true;
	}
	await sending;
	const came = (await d.result) as number;
	check(`moves: ${last}, ${came} of ${sent}`, last >= LAST && came > 0 && came <= sent);

	const before = ((await call(c, "marks")) as number[])[1]!;
	let k = 0;
	for (let seen = [0, 0]; seen[1] === before || seen[0]! < LAST; seen = (await call(c, "marks")) as number[]) {
		check(`mark: ${seen}`, Date.now() < end);
		await notify(c, "mark", [k++]);
		await sleep(1);
	}
	return `datagrams=${hasDatagrams(c)} missing=${missing} pieces=${await pieces(c)} late=${await scraps(c)} paced=${await paced(c)}`;
}

/**
 * Sends bursts until the last item of one is back, and says how many of that burst came. The first burst does
 * not count: datagrams may overtake the call.
 */
async function pieces(c: RpcConn): Promise<number> {
	const d = duplex(c, "pieces");
	const burst = hasDatagrams(c) ? 24 : 56;
	let last = -1;
	let count = 0;
	let whole = 0;
	const end = Date.now() + 20_000;
	const sending = (async () => {
		for (let n = 0; !whole && Date.now() < end; ) {
			for (let i = 0; i < burst; i++) await d.send(n++);
			// if its last item is lost, the next burst follows after 500 ms
			for (const next = Date.now() + 500; !whole && last !== n - 1 && Date.now() < next; ) await sleep(1);
		}
		await d.close();
	})();
	for await (const v of d) {
		if (typeof v !== "number" || v <= last) throw new Error(`pieces: ${v} after ${last}`);
		if (Math.floor(v / burst) !== Math.floor(Math.max(last, 0) / burst)) count = 0;
		last = v;
		count++;
		if (v % burst === burst - 1 && v > burst && !whole) whole = count;
	}
	await sending;
	return whole;
}

/**
 * Sends eight items at a time until number 500 is back, and says how many came after a later one. Each is a text
 * of 1000 bytes: small ones would share a packet, and then none overtakes another.
 */
async function scraps(c: RpcConn): Promise<number> {
	const d = duplex(c, "scraps");
	const seen = new Set<number>();
	let [last, late] = [-1, 0];
	const end = Date.now() + 20_000;
	const sending = (async () => {
		for (let n = 0; last < LAST_SCRAP && Date.now() < end; await sleep(1)) for (let i = 0; i < 8; i++) await d.send(String(n++).padEnd(1000));
		await d.close();
	})();
	for await (const item of d) {
		const v = typeof item === "string" ? Number(item) : NaN;
		if (!(v >= 0) || seen.has(v)) throw new Error(`scraps: ${v} again`);
		seen.add(v);
		if (v < last) late++;
		last = Math.max(last, v);
	}
	await sending;
	if (last < LAST_SCRAP) throw new Error(`scraps: only up to ${last}`);
	return late;
}

/** Sends items with `streamPace` to a side that does the same, and says how many came back. */
async function paced(c: RpcConn): Promise<number> {
	const s = await openStreamName(c, "pieces", [AHEAD_MS]);
	streamPace(s, AHEAD_MS);
	let last = -1;
	const sending = (async () => {
		for (let n = 0; n <= PACED; n++) {
			// fewer than may wait; if the last ones are lost, it goes on after 500 ms
			for (const end = Date.now() + 500; n - last > (n < PACED ? 24 : 1) && Date.now() < end; ) await sleep(1);
			if (n < PACED) await streamSend(s, n);
		}
		streamCloseSend(s);
	})();
	for (let count = 0; ; count++) {
		const r = await streamRecv(s);
		if (r.done) return sending.then(() => count);
		if (typeof r.value !== "number" || r.value <= last) throw new Error(`paced: ${r.value} after ${last}`);
		last = r.value;
	}
}
