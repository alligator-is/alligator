/**
 * The Mainline DHT of a running node (SPEC 2.5, 11.4, PLANUNG DH21, DH24): what `"mainline"` in
 * node.json means for the client in `mainline-service.ts` and the loop in `mainline-run.ts`. Part of
 * `run.ts`. Same rules as go/mainline_node.go and rust/src/mainline_node.rs.
 */
import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { checkNodeConfig } from "./config-check.ts";
import { isWeakAppKey, MAINLINE_BOOTSTRAP } from "./config-mainline.ts";
import type { NodeConfigFile } from "./config.ts";
import { alligatorError } from "./errors.ts";
import type { Identity } from "./identity.ts";
import { addrScope } from "./lookup.ts";
import { type MainlineRun, type MainlineRunOptions, mainlineRunStatus, type MainlineRunStatus, startMainlineRun } from "./mainline-run.ts";
import { type MainlineServiceOptions, startMainline } from "./mainline-service.ts";
import { netKey } from "./mdns.ts";

/** Name of the file with the last contacts, next to node.json. */
export const MAINLINE_CACHE_FILE = "mainline.cache";

/** Tests of Mainline in a node: other times, another clock for its waiting times. */
export type MainlineTest = Pick<MainlineRunOptions, "tickMs"> & Pick<MainlineServiceOptions, "timeoutMs" | "clock">;

/** Mainline in a node with what it shows about the settings. */
export type NodeMainline = { run: MainlineRun; weakKey: () => boolean };

/** State for `admin.status` and `nodeMainlineStatus`; `weakKey`: `appKey` is short enough to guess. */
export type MainlineStatus = MainlineRunStatus & { weakKey: boolean };

export const mainlineStatus = (m: NodeMainline): MainlineStatus => ({ ...mainlineRunStatus(m.run), weakKey: m.weakKey() });

/**
 * Starts Mainline for the node: `ips` are those of all its listeners, also of WebSocket, `announce`
 * the addresses of its record; only public ones go out. `kNets` are the network keys under which it publishes,
 * first the one that applies, `weakKey` says whether that is short enough to guess. Undefined with
 * `"mainline": false`: then there is no UDP socket and no name is looked up.
 */
export async function startNodeMainline(c: NodeConfigFile, identity: Identity, ips: string[], o: { path: string; announce: () => Uint8Array[]; kNets: () => Uint8Array[]; weakKey: () => boolean; now?: () => number; random?: () => number } & MainlineTest): Promise<NodeMainline | undefined> {
	const m = c.mainline;
	if (!m.on) return undefined;
	const service = await startMainline({ ips, port: m.port, ...(o.now ? { now: o.now } : {}), ...(o.timeoutMs ? { timeoutMs: o.timeoutMs } : {}), ...(o.clock ? { clock: o.clock } : {}) });
	const run = startMainlineRun(service, {
		identity,
		kNets: o.kNets,
		addrs: () => mainlineOwnAddrs(o.announce(), service.loopback),
		bootstrap: m.bootstrap,
		cache: join(dirname(o.path), MAINLINE_CACHE_FILE),
		...(o.random ? { random: o.random } : {}),
		...(o.tickMs ? { tickMs: o.tickMs } : {}),
	});
	return { run, weakKey: o.weakKey };
}

/** What goes out of the own record: public addresses, also through a relay; on loopback all of them. */
export const mainlineOwnAddrs = (announce: Uint8Array[], loopback: boolean): Uint8Array[] => (loopback ? announce : announce.filter((a) => addrScope(a) === "public"));

/**
 * For the drivers of the tests, before they start the node.json at `path`: fails if `"mainline"` is on
 * with one of the public start contacts, so that no test ever sends a packet to the real network.
 * It reads only the settings, as the seed may not exist yet; whatever else is wrong the start says.
 */
export function mainlineTestOnly(path: string): void {
	const c = checkNodeConfig(JSON.parse(readFileSync(path, "utf8"))).config;
	if (c?.mainline.on && c.mainline.bootstrap.some((b) => MAINLINE_BOOTSTRAP.includes(b))) throw alligatorError("config", 'tests with "mainline" need their own "bootstrap"');
}
