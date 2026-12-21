/**
 * Phase 2 part of the test peer (interop 2.8, acceptance PLANUNG 4.3). The same methods and
 * the same flow in go/cmd/peer/phase2.go and rust/src/bin/peer/phase2.rs.
 *
 * Methods of the server (counters apply to the whole process):
 *
 * | ID | Name  | kind   | does |
 * |----|-------|--------|------|
 * | 10 | count | source | items 0 … n−1, result n |
 * | 11 | sum   | sink   | sum of the items |
 * | 12 | pipe  | duplex | returns every item, result = count |
 * | 13 | note  | notify | notes + 1 |
 * | 14 | ticks | source | items 0, 1, … until cancel; then cancelled + 1 |
 * | 15 | stats | call   | [produced, cancelled, open calls of this connection, notes] |
 * | 16 | slow  | source | items 0 … n−1, produced + 1 after each sent item |
 * | 17 | hold  | call   | waits ms, result ms |
 * | 18 | his   | source | n × "hi", result n (byte count) |
 * | 19 | stuck | sink   | never reads, waits up to 2 s or cancel, result 0 (credit violation) |
 */
import { call, duplex, notify, sink, source } from "../api.ts";
import type { Value } from "../cbor.ts";
import { KIND } from "../manifest.ts";
import { CODE, isCallError, openCalls, type RpcConn, type ServiceMethod } from "../rpc.ts";

const state = { produced: 0, cancelled: 0, notes: 0 };
const sleep = (ms: number, signal?: AbortSignal) =>
	new Promise<void>((resolve) => {
		const t = setTimeout(resolve, ms);
		signal?.addEventListener("abort", () => (clearTimeout(t), resolve()), { once: true });
	});

export function phase2Methods(): ServiceMethod[] {
	return [
		{
			name: "count",
			id: 10,
			kind: KIND.output,
			stream: async (c, _in, out) => {
				const n = c.args[0] as number;
				for (let i = 0; i < n; i++) await out(i);
				return n;
			},
		},
		{
			name: "sum",
			id: 11,
			kind: KIND.input,
			stream: async (_c, input) => {
				let s = 0;
				for await (const v of input) s += v as number;
				return s;
			},
		},
		{
			name: "pipe",
			id: 12,
			kind: KIND.duplex,
			stream: async (_c, input, out) => {
				let n = 0;
				for await (const v of input) {
					await out(v);
					n++;
				}
				return n;
			},
		},
		{ name: "note", id: 13, kind: KIND.notify, handler: () => (state.notes++, null) },
		{
			name: "ticks",
			id: 14,
			kind: KIND.output,
			stream: async (_c, _in, out, signal) => {
				try {
					for (let i = 0; i < 1_000_000; i++) await out(i);
				} finally {
					if (signal.aborted) state.cancelled++;
				}
				return null;
			},
		},
		{ name: "stats", id: 15, handler: (c) => [state.produced, state.cancelled, openCalls(c.conn), state.notes] },
		{
			name: "slow",
			id: 16,
			kind: KIND.output,
			stream: async (c, _in, out) => {
				const n = c.args[0] as number;
				for (let i = 0; i < n; i++) {
					await out(i);
					state.produced++;
				}
				return n;
			},
		},
		{ name: "hold", id: 17, handler: async (c, signal) => (await sleep(c.args[0] as number, signal), c.args[0]!) },
		{
			name: "his",
			id: 18,
			kind: KIND.output,
			stream: async (c, _in, out) => {
				const n = c.args[0] as number;
				for (let i = 0; i < n; i++) await out("hi");
				return n;
			},
		},
		{ name: "stuck", id: 19, kind: KIND.input, stream: async (_c, _in, _out, signal) => (await sleep(2000, signal), 0) },
	];
}

/** Flow of the client; throws at the first deviation. */
export async function phase2Client(c: RpcConn): Promise<void> {
	const check = (what: string, ok: boolean) => {
		if (!ok) throw new Error(what);
	};
	const stats = async () => (await call(c, "stats")) as number[];
	const waitStats = async (what: string, cond: (s: number[]) => boolean) => {
		const end = Date.now() + 3000;
		for (;;) {
			const s = await stats();
			if (cond(s)) return s;
			if (Date.now() > end) throw new Error(`${what}: ${JSON.stringify(s)}`);
			await sleep(20);
		}
	};
	const s0 = await stats();

	// Source, sink and duplex with 10 000 or 1000 items each and result
	let i = 0;
	const cnt = source(c, "count", [10_000]);
	for await (const v of cnt) check(`count item ${i}`, v === i++);
	check("count number", i === 10_000);
	check("count result", (await cnt.result) === 10_000);
	check("sum", (await sink(c, "sum", [], Array.from({ length: 10_000 }, (_, k) => k + 1))) === 50_005_000);
	const d = duplex(c, "pipe");
	const sending = (async () => {
		for (let k = 0; k < 1000; k++) await d.send(k);
		await d.close();
	})();
	let j = 0;
	for await (const v of d) check(`pipe item ${j}`, v === j++);
	await sending;
	check("pipe", j === 1000 && (await d.result) === 1000);

	// NOTIFY
	for (let k = 0; k < 5; k++) await notify(c, "note");
	await waitStats("notify", (s) => s[3]! === s0[3]! + 5);

	// Cancel in the middle of the burst, after that the next stream runs cleanly
	const t = source(c, "ticks");
	let got = 0;
	for await (const v of t) {
		check("ticks item", v === got++);
		if (got === 50) break; // break cancels (ERROR 499)
	}
	await waitStats("cancel", (s) => s[1]! >= s0[1]! + 1);
	const after = source(c, "count", [100]);
	let k2 = 0;
	for await (const v of after) check("count after cancel", v === k2++);
	check("count after cancel", k2 === 100 && (await after.result) === 100);

	// Cancel storm: open 100 streams and cancel after one item, 20 at a time
	for (let b = 0; b < 5; b++) {
		await Promise.all(
			Array.from({ length: 20 }, async () => {
				const s = source(c, "ticks");
				for await (const _ of s) break;
			}),
		);
	}
	await waitStats("cancel storm", (s) => s[1]! >= s0[1]! + 101 && s[2] === 1);
	check("sum after storm", (await sink(c, "sum", [], [1, 2, 3])) === 6);

	// Slow reader: the sender stops at the credit window.
	const p0 = (await stats())[0]!;
	const slow = source(c, "slow", [1000]);
	const it = slow[Symbol.asyncIterator]();
	await sleep(300);
	let s = await stats();
	check(`slow reader: ${s[0]! - p0} instead of 16 sent`, s[0]! - p0 === 16);
	for (let k = 0; k < 8; k++) check("slow item", (await it.next()).value === k);
	await sleep(300);
	s = await stats();
	check(`after 8 read: ${s[0]! - p0} instead of 24`, s[0]! - p0 === 24);
	let rest = 8;
	for (let r = await it.next(); !r.done; r = await it.next()) check("slow rest", r.value === rest++);
	check("slow result", rest === 1000 && (await slow.result) === 1000);

	// 65 concurrent calls: exactly one gets 429.
	const res = await Promise.all(Array.from({ length: 65 }, () => call(c, "hold", [1000]).then((v): Value => v, (e) => (isCallError(e) ? e.callCode : String(e)))));
	const tooMany = res.filter((r) => r === CODE.tooMany).length;
	const ok = res.filter((r) => r === 1000).length;
	check(`65 concurrent: ${ok} ok, ${tooMany} × 429`, ok === 64 && tooMany === 1);
}
