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
 * | 24 | pieces | duplex, fast, queue 32 | returns every item |
 *
 * The client reads or sends until number 100 is through. What arrives grows; some may be missing. To `pieces` it
 * sends bursts of 24, more than the 16 credits at the start, and says how many of one came back.
 */
import { call, duplex, notify, source } from "../api.ts";
import { KIND } from "../manifest.ts";
import { hasDatagrams, type RpcConn, type ServiceMethod } from "../rpc.ts";

const describe = { delivery: "fast" };
const marks = [0, 0];
const sleep = (ms: number) => new Promise<void>((r) => setTimeout(r, ms));
const LAST = 100;
const PIECES = 24;

export function fastMethods(): ServiceMethod[] {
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
		{
			name: "pieces",
			id: 24,
			kind: KIND.duplex,
			describe: { ...describe, queue: 32 },
			stream: async (_c, input, out) => {
				for await (const v of input) await out(v);
				return null;
			},
		},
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
	return `datagrams=${hasDatagrams(c)} missing=${missing} pieces=${await pieces(c)}`;
}

/**
 * Sends bursts until the last item of one is back, and says how many of that burst came. The first burst does
 * not count: datagrams may overtake the call.
 */
async function pieces(c: RpcConn): Promise<number> {
	const d = duplex(c, "pieces");
	let last = -1;
	let count = 0;
	let whole = 0;
	const end = Date.now() + 20_000;
	const sending = (async () => {
		for (let n = 0; !whole && Date.now() < end; ) {
			for (let i = 0; i < PIECES; i++) await d.send(n++);
			// if its last item is lost, the next burst follows after 500 ms
			for (const next = Date.now() + 500; !whole && last !== n - 1 && Date.now() < next; ) await sleep(1);
		}
		await d.close();
	})();
	for await (const v of d) {
		if (typeof v !== "number" || v <= last) throw new Error(`pieces: ${v} after ${last}`);
		if (Math.floor(v / PIECES) !== Math.floor(Math.max(last, 0) / PIECES)) count = 0;
		last = v;
		count++;
		if (v % PIECES === PIECES - 1 && v > PIECES && !whole) whole = count;
	}
	await sending;
	return whole;
}
