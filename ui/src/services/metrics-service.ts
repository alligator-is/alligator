import { defineService, type IDisposable } from "../core/service-container.ts"
import { createStore } from "../core/store.ts"
import { MetricsServiceIdentity, NetworkServiceIdentity, type IMetricsService, type INetworkService, type MetricSample } from "../core/identities.ts"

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

/** Checks the connected nodes regularly (`admin.status`, quietly) and keeps their numbers for live charts. */
export function createMetricsService(network: INetworkService, now: () => number = Date.now, everyMs = SAMPLE_MS): IMetricsService & IDisposable {
	const samples = createStore<Record<number, MetricSample[]>>({})
	let running = false
	const sample = async () => {
		if (running) return
		running = true
		try {
			const ids = network.nodes.get().map((n) => n.id)
			const next: Record<number, MetricSample | undefined> = {}
			await Promise.all(ids.map(async (id) => {
				try {
					await network.refresh(id, true)
					const node = network.nodes.get().find((n) => n.id === id)
					const c = Number(node?.status.connections)
					next[id] = { t: now(), connections: Number.isFinite(c) ? c : 0 }
				} catch { /* noted in the node's `problem` */ }
			}))
			samples.set(addSamples(samples.get(), next, network.nodes.get().map((n) => n.id)))
		} finally {
			running = false
		}
	}
	const timer = everyMs > 0 ? setInterval(() => void sample(), everyMs) : undefined
	return {
		samples,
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
