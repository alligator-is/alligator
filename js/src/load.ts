/**
 * Load reports of a provider (SPEC 12.5, PLANUNG 65 step 4e.2): `node.load.get` and `node.load.watch`,
 * only with `"load": true` in node.json (13.2), otherwise they are not in the manifest (404).
 * Measures the free CPU and RAM of the system, in a container with limits of what those leave
 * (`cgroup.ts`, KP2), and the free bandwidth from `hw.net.up` minus
 * what this process sent (PLANUNG L12); what cannot be measured is left out (L11).
 *
 * Same in Go (`load.go`) and Rust (`load.rs`).
 */
import { cpus, freemem } from "node:os";
import { type Hw, type Load, loadValue } from "./balance.ts";
import { CODE } from "./callstate.ts";
import type { Value } from "./cbor.ts";
import { type Cgroup, cgroupNow, freeCpuShare } from "./cgroup.ts";
import { KIND } from "./manifest.ts";
import { callError, type RpcConn, type ServiceMethod } from "./rpc.ts";
import { bytesSent } from "./transport.ts";

/** Default IDs (PLANUNG L9); the caller takes them from the manifest. */
export const LOAD_IDS = { get: 57, watch: 58 } as const;
/** `node.load.watch` checks this often … */
export const WATCH_CHECK_MS = 1000;
/** … and sends at most this often (12.5). */
export const WATCH_GAP_MS = 5000;

const LOAD_DESCRIBE: Record<string, { [k: string]: Value }> = {
	"node.load.get": { desc: "free resources and equipment (12.5)", args: { t: "tuple", elems: [] }, result: { t: "map" } },
	"node.load.watch": { desc: "free resources whenever they change noticeably, at most every 5 s (12.5)", args: { t: "tuple", elems: [] }, item: { t: "map" }, result: { t: "null" } },
};

/** Names of the load methods: they have their own right rule (PLANUNG L10). */
export function isLoadMethod(name: string): boolean {
	return name === "node.load.get" || name === "node.load.watch";
}

type Snap = { at: number; idle: number; total: number; cores: number; sent: number; group: Cgroup };

/**
 * Measures the free resources of the own node for `node.load.*` (12.5): equipment, the limit
 * and count of open calls, and the last CPU and bandwidth sample as the base for the next
 * measurement.
 */
export type LoadMeter = {
	hw?: Hw;
	/** `limits.inboundCalls` (6.5). */
	max: number;
	/** Open incoming calls over all connections. */
	open: () => number;
	now: () => number;
	base: Snap;
	cpu?: number;
	/** Connections with a running `node.load.watch` (at most one each, 9.2). */
	watching: WeakSet<RpcConn>;
};

function snap(now: number): Snap {
	let idle = 0;
	let total = 0;
	const all = cpus();
	for (const c of all) {
		const t = c.times;
		idle += t.idle;
		total += t.user + t.nice + t.sys + t.idle + t.irq;
	}
	return { at: now, idle, total, cores: all.length, sent: bytesSent(), group: cgroupNow() };
}

/**
 * Creates a meter and takes the first sample as the base. `max` is `limits.inboundCalls`,
 * `open` counts the open incoming calls.
 */
export function createLoadMeter(o: { hw?: Hw; max: number; open: () => number; now?: () => number }): LoadMeter {
	const now = o.now ?? Date.now;
	return { hw: o.hw, max: o.max, open: o.open, now, base: snap(now()), watching: new WeakSet() };
}

/** Measures now (PLANUNG L12): CPU and bandwidth since the last base, at least 1 s apart. */
export function measureLoad(m: LoadMeter): Load {
	const s = snap(m.now());
	const dt = s.total - m.base.total;
	const secs = (s.at - m.base.at) / 1000;
	if (dt > 0) m.cpu = freeCpuShare((s.idle - m.base.idle) / dt, s.cores, m.base.group.cpu, s.group.cpu, secs);
	const l: Load = { open: m.open(), max: m.max };
	if (m.cpu !== undefined) l.cpu = m.cpu;
	const ram = Math.min(freemem() || Infinity, s.group.ram ?? Infinity);
	if (ram < Infinity) l.ram = Math.floor(ram / (1 << 20) / 64) * 64;
	const up = m.hw?.net?.up;
	if (up !== undefined) {
		const rate = secs > 0 ? (s.sent - m.base.sent) / 1024 / secs : 0;
		const step = Math.max(1, Math.floor(up / 10));
		l.net = Math.max(0, Math.floor(Math.max(0, up - rate) / step) * step);
	}
	if (s.at - m.base.at >= WATCH_CHECK_MS) m.base = s;
	return l;
}

/** Has the report changed enough for a new item of `node.load.watch` (PLANUNG L13)? */
export function loadChanged(a: Load, b: Load): boolean {
	const rel = (x?: number, y?: number) => (x === undefined) !== (y === undefined) || (x !== undefined && y !== undefined && Math.abs(x - y) >= Math.max(1, x * 0.1));
	const pts = (x?: number, y?: number) => (x === undefined) !== (y === undefined) || (x !== undefined && y !== undefined && Math.abs(x - y) >= 10);
	return pts(a.cpu, b.cpu) || pts(a.gpu, b.gpu) || rel(a.ram, b.ram) || rel(a.net, b.net) || rel(a.vram, b.vram) || a.max !== b.max || Math.abs(a.open - b.open) >= Math.max(1, Math.ceil(a.max * 0.1));
}

function sleep(ms: number, signal: AbortSignal): Promise<void> {
	return new Promise((resolve) => {
		const t = setTimeout(resolve, ms);
		signal.addEventListener("abort", () => (clearTimeout(t), resolve()), { once: true });
	});
}

/** `node.load.get` and `node.load.watch` (12.5) for a node with `"load": true`. */
export function loadMethods(m: LoadMeter, ids: { get: number; watch: number } = LOAD_IDS): ServiceMethod[] {
	return [
		{
			name: "node.load.get",
			id: ids.get,
			describe: LOAD_DESCRIBE["node.load.get"],
			handler: (c) => {
				if (c.args.length !== 0) throw callError(CODE.badRequest, "no arguments");
				return loadValue(measureLoad(m), m.hw);
			},
		},
		{
			name: "node.load.watch",
			id: ids.watch,
			kind: KIND.output,
			describe: LOAD_DESCRIBE["node.load.watch"],
			stream: async (c, _in, out, signal) => {
				if (c.args.length !== 0) throw callError(CODE.badRequest, "no arguments");
				if (m.watching.has(c.conn)) throw callError(CODE.tooMany, "one node.load.watch per connection");
				m.watching.add(c.conn);
				try {
					let last = measureLoad(m);
					let lastAt = m.now();
					await out(loadValue(last, m.hw));
					for (;;) {
						await sleep(WATCH_CHECK_MS, signal);
						if (signal.aborted) throw callError(CODE.canceled);
						const l = measureLoad(m);
						if (m.now() - lastAt >= WATCH_GAP_MS && loadChanged(last, l)) {
							await out(loadValue(l));
							last = l;
							lastAt = m.now();
						}
					}
				} finally {
					m.watching.delete(c.conn);
				}
			},
		},
	];
}
