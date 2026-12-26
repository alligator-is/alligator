import { test } from "node:test"
import assert from "node:assert/strict"
import type { ConfigIssue } from "../core/identities.ts"
import { TEXTS } from "../texts.ts"
import { dialedAddress, issueField, issuesOf, keptRows, keptStates, keptWaits, onlyQuic, peerWay, reachChanges, reachCount, reachForm, reachUnused, transportName } from "./reach-form.ts"

test("connections: the way from via and address", () => {
	const way = (address: string, via?: "direct" | "relay") => peerWay({ address, via })
	assert.equal(way("relay", "relay"), "relay")
	for (const a of ["local", "127.0.0.1:4100", "[::1]:4100", "::1"]) assert.equal(way(a, "direct"), "here", a)
	for (const a of ["192.168.1.7:4100", "10.0.0.3:1", "172.16.0.1:1", "172.31.9.9:1", "169.254.1.1:1", "[fe80::1]:4100", "[fd12::1]:1", "fd12::1", "192.168.1.7"]) assert.equal(way(a, "direct"), "lan", a)
	for (const a of ["192.0.2.7:4100", "172.32.0.1:1", "100.10.1.1:1", "[2001:db8::fe80]:4100", "2001:db8::1"]) assert.equal(way(a, "direct"), "direct", a)
	assert.equal(way("192.0.2.7:4100"), undefined, "an older node does not say it")
})

test("connections: the address of a kept peer", () => {
	const of = (address: string, transport?: string, more: object = {}) => dialedAddress({ address, transport, via: "direct", direction: "out", ...more })
	assert.equal(of("192.0.2.7:4100", "tcp"), "192.0.2.7:4100")
	assert.equal(of("192.0.2.7:4100"), "192.0.2.7:4100", "an older node has only TCP and WebSocket")
	assert.equal(of("192.0.2.7:4100", "quic"), "/ip4/192.0.2.7/udp/4100/quic-v1")
	assert.equal(of("[2001:db8::1]:4100", "quic"), "/ip6/2001:db8::1/udp/4100/quic-v1")
	for (const none of [of("192.0.2.7:443", "ws"), of("relay", "relay", { via: "relay" }), of("192.0.2.7:4100", "quic", { direction: "in" })]) assert.equal(none, undefined)
})

test("connections: what a direct one runs over", () => {
	assert.deepEqual(["tcp", "ws", "quic", "local", "relay", "new", undefined].map((transport) => transportName({ transport })), ["TCP", "WebSocket", "QUIC", undefined, undefined, undefined, undefined])
})

test("settings: a hint when all addresses are for QUIC", () => {
	const only = (listen: string) => onlyQuic({ ...reachForm({ listen: [], ws: {}, proxy: null })!, listen })
	assert.equal(only("/ip4/0.0.0.0/udp/4100/quic-v1\n\n/ip6/::/udp/4100/quic-v1"), true)
	for (const l of ["", "/ip4/0.0.0.0/tcp/4100", "/ip4/0.0.0.0/udp/4100/quic-v1\n/ip4/0.0.0.0/tcp/4100"]) assert.equal(only(l), false, l)
})

test("connections: kept peers of the file and of the running node", () => {
	const status = { keep: [{ peer: "a", state: "direct" }, { peer: "b", state: "backoff", retryInS: 8 }, { peer: 1 }, null] }
	const running = keptStates(status)
	assert.deepEqual(running, [{ peer: "a", state: "direct" }, { peer: "b", state: "backoff", retryInS: 8 }])
	for (const none of [undefined, {}, { keep: null }]) assert.deepEqual(keptStates(none), [])
	// over the network there is no file: only what the node reports
	assert.deepEqual(keptRows(undefined, running), running)
	assert.equal(keptWaits(keptRows(["b", "a"], running)), false)
	const rows = keptRows(["c", "a"], running)
	assert.deepEqual(rows.map((r) => [r.peer, r.state]), [["c", "next"], ["a", "direct"], ["b", "last"]])
	assert.equal(keptWaits(rows), true)
	for (const [lang, texts] of Object.entries(TEXTS) as [string, Record<string, string>][]) {
		for (const s of ["idle", "connecting", "direct", "relayed", "punching", "backoff", "closing", "retry", "next", "last"]) assert.ok(texts[`peers.state.${s}`], `${lang} ${s}`)
	}
})

const CONFIG = { listen: ["/ip4/0.0.0.0/tcp/4100"], ws: { origins: [], trustedProxies: [], tls: null }, proxy: null }

test("reach: the form and only what was changed, defaults as null", () => {
	const now = reachForm(CONFIG)!
	assert.deepEqual(now, { listen: "/ip4/0.0.0.0/tcp/4100", origins: "", proxies: "", tls: false, cert: "", key: "", proxy: "system", proxyUrl: "" })
	assert.equal(reachForm({ listen: [] }), undefined, "an older node without ws")
	assert.deepEqual(reachChanges(now, { ...now, listen: " /ip4/0.0.0.0/tcp/4100 \n\n", proxyUrl: "http://a:1" }), {}, "blank lines and an unused field change nothing")
	const next = { ...now, listen: now.listen + "\n/ip4/0.0.0.0/tcp/4101/ws", origins: "https://example.org\r\n", proxy: "none" as const }
	assert.deepEqual(reachChanges(now, next), {
		listen: ["/ip4/0.0.0.0/tcp/4100", "/ip4/0.0.0.0/tcp/4101/ws"],
		ws: { origins: ["https://example.org"], trustedProxies: [], tls: null },
		proxy: false,
	})
	assert.equal(reachCount(now, next), 3)
	const full = reachForm({ listen: [], ws: { origins: ["*"], trustedProxies: ["127.0.0.1"], tls: { cert: "c.pem", key: "k.pem" } }, proxy: "http://a:1" })!
	assert.deepEqual([full.tls, full.cert, full.key, full.proxy, full.proxyUrl], [true, "c.pem", "k.pem", "own", "http://a:1"])
	assert.deepEqual(reachChanges(full, { ...full, origins: "", proxies: "", tls: false, proxy: "system" }), { ws: null, proxy: null })
	assert.equal(reachCount(full, { ...full, origins: "", proxies: "", tls: false, proxy: "system" }), 4)
	assert.equal(reachForm({ ...CONFIG, proxy: false })!.proxy, "none")
})

test("reach: findings at their field, with the line", () => {
	assert.deepEqual(issueField("ws.origins[1]"), { field: "origins", line: 2 })
	assert.deepEqual(["listen", "ws.trustedProxies[0]", "ws.tls.cert", "ws.tls", "proxy", "limits.dials", "wsx"].map((p) => issueField(p).field), ["listen", "proxies", "tls", "tls", "proxy", undefined, undefined])
	const t = (k: string, p?: Record<string, string | number>) => k === "config.reach.line" ? `${p!.n}: ${p!.text}` : k
	const issues: ConfigIssue[] = [{ path: "ws.origins[1]", code: "format", message: "no host" }, { path: "proxy", code: "format", message: "no port" }, { path: "mode", code: "type", message: "bad" }]
	assert.equal(issuesOf(issues, "origins", t), "2: no host")
	assert.equal(issuesOf(issues, "proxy", t), "no port")
	assert.equal(issuesOf(issues, undefined, t), "mode: bad")
	assert.equal(issuesOf(issues, "tls", t), undefined)
})

test("reach: entries without an address that uses them", () => {
	const f = { ...reachForm(CONFIG)!, origins: "https://example.org", tls: true }
	assert.deepEqual(reachUnused(f), { ws: true, tls: true })
	assert.deepEqual(reachUnused({ ...f, listen: "/ip4/0.0.0.0/tcp/4101/ws/http-path/alg" }), { ws: false, tls: true })
	for (const a of ["/ip4/0.0.0.0/tcp/443/tls/ws", "/ip4/0.0.0.0/tcp/443/wss"]) assert.deepEqual(reachUnused({ ...f, listen: a }), { ws: false, tls: false })
	assert.deepEqual(reachUnused(reachForm(CONFIG)!), { ws: false, tls: false })
})
