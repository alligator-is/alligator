/**
 * The own DHT of a node while its network key changes (SPEC 2.4, 2.6): one `DhtRun` per key, all on
 * the same UDP port. Before a switch the one of the new key starts with the servers of the old one
 * as start contacts; shortly after it the old one ends. Same behaviour as go/dht_switch.go and
 * rust/src/dht_switch.rs.
 */
import { equalBytes } from "./bytes.ts";
import { closeDhtRun, dhtContacts, dhtForgetPeer, dhtKnownPeer, startDhtRun, type DhtRun, type DhtRunOptions } from "./dht-run.ts";
import { startDhtBeside, type DhtService } from "./dht-service.ts";
import { dhtVerifyKnown } from "./dht-verify.ts";
import type { PeerId } from "./identity.ts";

/** The DHT of a running node; `closeNodeDht` ends it. */
export type NodeDht = {
	/** One per network key, first the one of the key that applies. */
	runs: DhtRun[];
	/** The network keys under which the node takes part now, first the one that applies. */
	kNets: () => Uint8Array[];
	/** Path of `dht.cache`: only the first run writes it. */
	cache: string;
	/** Starts where another key has none yet: the servers among the connected peers. */
	started?: (r: DhtRun) => void;
	timer?: NodeJS.Timeout;
};

/** The run of the key that applies: for searches and for what the node says about itself. */
export const activeDht = (d: NodeDht): DhtRun => d.runs[0]!;

/** The running services, for what counts under every key. */
export const dhtServices = (d: NodeDht | undefined): DhtService[] => (d?.runs ?? []).map((r) => r.service).filter((s) => !s.closed);

/** Starts the loop of a service whose key is the first of `kNets`, and looks for a switch every `tickMs`. */
export function startNodeDhtRuns(service: DhtService, options: DhtRunOptions & { cache: string }, kNets: () => Uint8Array[], tickMs: number): NodeDht {
	const d: NodeDht = { runs: [startDhtRun(service, options)], kNets, cache: options.cache };
	void switchDht(d);
	d.timer = setInterval(() => void switchDht(d), tickMs);
	d.timer.unref();
	return d;
}

/** Starts and ends runs so that there is one for each network key of now. */
export async function switchDht(d: NodeDht): Promise<void> {
	const before = d.runs;
	const { service, options } = activeDht(d);
	if (service.closed) return;
	const fresh: DhtRun[] = [];
	const runOf = (kNet: Uint8Array): DhtRun => {
		const known = before.find((r) => equalBytes(r.service.options.kNet, kNet));
		if (known) return known;
		const { cache: _, ...rest } = options;
		const r = startDhtRun(startDhtBeside(service, kNet), { ...rest, contacts: dhtContacts(activeDht(d)) });
		fresh.push(r);
		return r;
	};
	d.runs = d.kNets().map(runOf);
	d.runs.forEach((r, i) => {
		if (i === 0) r.options.cache = d.cache;
		else delete r.options.cache;
	});
	const over = before.filter((r) => !d.runs.includes(r));
	for (const r of over) delete r.options.cache;
	for (const r of fresh) d.started?.(r);
	await Promise.all(over.map(closeDhtRun));
}

export async function closeNodeDht(d: NodeDht): Promise<void> {
	clearInterval(d.timer);
	await Promise.all(d.runs.map(closeDhtRun));
}

/** Where a peer is kept as a server, under whatever key (13.4). */
export function nodeDhtPeer(d: NodeDht, peer: PeerId): { contact: ReturnType<typeof dhtKnownPeer>; checks: ReturnType<typeof dhtVerifyKnown> } {
	const first = <T>(of: (r: DhtRun) => T | undefined): T | undefined => {
		for (const r of d.runs) {
			const v = of(r);
			if (v !== undefined) return v;
		}
		return undefined;
	};
	return { contact: first((r) => dhtKnownPeer(r, peer)), checks: first((r) => dhtVerifyKnown(r.service, peer)) };
}

/** Forgets a peer under every key (13.4); true if there was any of it. */
export const nodeDhtForget = (d: NodeDht, peer: PeerId): boolean => d.runs.map((r) => dhtForgetPeer(r, peer)).includes(true);
