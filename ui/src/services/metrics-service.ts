import { defineService, type IDisposable } from "../core/service-container.ts"
import { createStore } from "../core/store.ts"
import {
	MetricsServiceIdentity, NetworkServiceIdentity, type IMetricsService, type INetworkService, type MetricSample, type NodeLoad,
} from "../core/identities.ts"
import { loadFromAnswer } from "./load.ts"

/** How often the nodes are checked. */
export const SAMPLE_MS = 5000
/** Samples kept per node (5 minutes). */
export const SAMPLES_MAX = 60

/** Adds a sample, keeps at most `max`, and drops nodes that are no longer connected. */
export function addSamples(
	current: Record<number, MetricSample[]>, next: Record<number, MetricSample | undefined>, connected: number[], max = SAMPLES_MAX,
): Record<number, MetricSample[]> {
	const out: Record<number, MetricSample[]> = {}
	for (const id of connected) {
		const list = current[id] ?? []
		const s = next[id]
		out[id] = s ? [...list, s].slice(-max) : list
	}
	return out
}

/**
 * Checks the connected nodes regularly (`admin.status`, quietly) and keeps their numbers for live charts;
 * of nodes that offer `node.load.get` (SPEC 12.5) only the current load, no history (13.2).
 */
export function createMetricsService(network: INetworkService, now: () => number = Date.now, everyMs = SAMPLE_MS): IMetricsService & IDisposable {
	const samples = createStore<Record<number, MetricSample[]>>({})
	const loads = createStore<Record<number, NodeLoad>>({})
	let running = false
	const sample = async () => {
		if (running) return
		running = true
		try {
			const ids = network.nodes.get().map((n) => n.id)
			const next: Record<number, MetricSample | undefined> = {}
			const nextLoads: Record<number, NodeLoad> = {}
			await Promise.all(ids.map(async (id) => {
				const offers = network.nodes.get().find((n) => n.id === id)?.methods?.some((m) => m.name === "node.load.get")
				if (offers) {
					try {
						const l = loadFromAnswer(await network.call(id, "node.load.get", []))
						if (l) nextLoads[id] = l
					} catch { /* no load this time */ }
				}
				try {
					await network.refresh(id, true)
					const node = network.nodes.get().find((n) => n.id === id)
					const c = Number(node?.status.connections)
					next[id] = { t: now(), connections: Number.isFinite(c) ? c : 0 }
				} catch { /* noted in the node's `problem` */ }
			}))
			samples.set(addSamples(samples.get(), next, network.nodes.get().map((n) => n.id)))
			loads.set(nextLoads)
		} finally {
			running = false
		}
	}
	const timer = everyMs > 0 ? setInterval(() => void sample(), everyMs) : undefined
	return {
		samples,
		loads,
		sample,
		dispose() {
			if (timer) clearInterval(timer)
		},
	}
}

export const metricsServiceDefinition = (everyMs = SAMPLE_MS) => defineService({
	friendlyName: "Metrics",
	produces: [MetricsServiceIdentity],
	consumes: [NetworkServiceIdentity],
	factory: (network) => createMetricsService(network, Date.now, everyMs),
})
