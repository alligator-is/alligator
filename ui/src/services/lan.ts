/**
 * The switch "reachable for other devices in the local network": in `node.json` the listen addresses
 * (loopback or all interfaces) together with `mdns`. Pure, for the panels and tests.
 */

/** Default listen address of a node without `listen` (all interfaces). */
const DEFAULT_LISTEN = "/ip4/0.0.0.0/tcp/4100"
const LOOPBACK = /^\/(ip4\/127\.\d+\.\d+\.\d+|ip6\/::1)\//

/** Whether a `node.json` listens beyond this computer (no `listen` means all interfaces). */
export function lanOf(config: { listen?: unknown }): boolean {
	const listen = Array.isArray(config.listen) ? config.listen.filter((x): x is string => typeof x === "string") : []
	if (listen.length === 0) return true
	return listen.some((a) => !LOOPBACK.test(a))
}

/** The `node.json` with the switch set: listen on all interfaces and answer mDNS, or only this computer. */
export function withLan<T extends { listen?: unknown, mdns?: unknown }>(config: T, on: boolean): T {
	const given = Array.isArray(config.listen) ? config.listen.filter((x): x is string => typeof x === "string") : []
	const listen = (given.length ? given : [DEFAULT_LISTEN]).map((a) => {
		const m = /^\/(ip4|ip6)\/([^/]+)(\/.*)$/.exec(a)
		if (!m) return a
		const host = m[1] === "ip4" ? (on ? "0.0.0.0" : "127.0.0.1") : (on ? "::" : "::1")
		return `/${m[1]}/${host}${m[3]}`
	})
	return { ...config, listen: [...new Set(listen)], mdns: on }
}
