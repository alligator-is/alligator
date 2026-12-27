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
 *
 * The client reads or sends until number 100 is through. What arrives grows; some may be missing.
 */
import { call, duplex, notify, source } from "../api.ts";
import { KIND } from "../manifest.ts";
import { hasDatagrams, type RpcConn, type ServiceMethod } from "../rpc.ts";

const describe = { delivery: "fast" };
const marks = [0, 0];
const sleep = (ms: number) => new Promise<void>((r) => setTimeout(r, ms));
const LAST = 100;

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
	return `datagrams=${hasDatagrams(c)} missing=${missing}`;
}
