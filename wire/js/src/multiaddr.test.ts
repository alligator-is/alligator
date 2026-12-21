import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { createServer, type AddressInfo, type Socket } from "node:net";
import { test } from "node:test";
import { fromHex, toHex } from "./bytes.ts";
import { isWireError } from "./errors.ts";
import { createIdentity } from "./identity.ts";
import { serveNode } from "./limits.ts";
import { connectAddrs, dialTarget, HAPPY_EYEBALLS_MS, multiaddrText, parseMultiaddr } from "./multiaddr.ts";
import type { HandshakeConfig } from "./noise.ts";
import { closeRpc, createService, type RpcConn } from "./rpc.ts";
import { close } from "./transport.ts";

type Vectors = {
	valid: Array<{ text: string; hex: string; dial: string }>;
	aliases: Array<{ text: string; canonical: string }>;
	invalid_texts: Array<{ text: string; reason: string }>;
	invalid_bytes: Array<{ hex: string; reason: string }>;
};
const v = JSON.parse(readFileSync(new URL("../../vectors/multiaddr.json", import.meta.url), "utf8")) as Vectors;

/** Schreibweise der Vektoren: Netz und Adresse wie Go net.JoinHostPort. */
function dialText(b: Uint8Array): string {
	try {
		const t = dialTarget(b);
		const a = t.address;
		if ("path" in a) return `unix ${a.path}`;
		return `${t.network} ${a.host.includes(":") ? `[${a.host}]` : a.host}:${a.port}`;
	} catch {
		return "";
	}
}

test("Multiaddr: Vektoren", () => {
	for (const x of v.valid) {
		const b = parseMultiaddr(x.text);
		assert.equal(toHex(b), x.hex, x.text);
		assert.equal(multiaddrText(b), x.text);
		assert.equal(dialText(b), x.dial, x.text);
	}
	for (const x of v.aliases) assert.equal(multiaddrText(parseMultiaddr(x.text)), x.canonical, x.text);
	for (const x of v.invalid_texts) assert.throws(() => parseMultiaddr(x.text), (e) => isWireError(e, "multiaddr"), `${JSON.stringify(x.text)}: ${x.reason}`);
	for (const x of v.invalid_bytes) assert.throws(() => multiaddrText(fromHex(x.hex)), (e) => isWireError(e, "multiaddr"), `${x.hex}: ${x.reason}`);
});

const seed = (b: number) => new Uint8Array(32).fill(b);
const cfg: HandshakeConfig = { profile: "classic", appKey: "test", seed: seed(1), remote: createIdentity(seed(2), "classic").peerId };
const ma = (port: number) => parseMultiaddr(`/ip4/127.0.0.1/tcp/${port}`);
type T = { after: (f: () => void) => void };

async function listen(t: T, s: ReturnType<typeof createServer>): Promise<number> {
	await new Promise<void>((r) => s.listen(0, "127.0.0.1", r));
	t.after(() => s.close());
	return (s.address() as AddressInfo).port;
}

test("connectAddrs: Happy Eyeballs mit 250 ms Versatz", async (t) => {
	const service = createService([{ name: "echo", id: 8, handler: (c) => c.args[0] ?? null }]);
	const conns: RpcConn[] = [];
	const node = serveNode(service, { accept: { handshake: { profile: "classic", appKey: "test", seed: seed(2) }, failureDelayMs: 0 }, onConn: (c) => conns.push(c) });
	const port = await listen(t, node);
	t.after(() => conns.forEach(closeRpc));
	// nimmt an und antwortet nie
	const held: Socket[] = [];
	const silent = await listen(
		t,
		createServer((s) => {
			held.push(s);
			s.resume(); // liest und verwirft: so meldet der Socket das Schließen der Gegenseite
		}),
	);
	t.after(() => held.forEach((s) => s.destroy()));
	// nimmt an und schließt sofort (ein abgelehnter Aufbau dauert unter Windows je nach Laufzeit bis zu 2 s)
	const refused = await listen(t, createServer((s) => s.destroy()));
	const local = { features: 0n, manifestHash: service.manifestHash, tokenRefs: [] };

	// Der erste Versuch hängt: der zweite beginnt nach 250 ms und gewinnt.
	let t0 = performance.now();
	let sc = await connectAddrs([ma(silent), ma(port)], cfg, local);
	let d = performance.now() - t0;
	assert.ok(d >= HAPPY_EYEBALLS_MS - 5 && d < 5000, `Dauer ${d}`);
	close(sc);
	// Der hängende Versuch wird nach dem Gewinn sofort abgebrochen, nicht erst nach der Handshake-Frist.
	await Promise.race([
		new Promise((r) => (held[0]!.closed ? r(null) : held[0]!.once("close", r))),
		new Promise((_, rej) => setTimeout(() => rej(new Error("übriger Versuch nicht abgebrochen")), 2000)),
	]);
	held.forEach((s) => s.destroy());

	// Abbruch von außen: alle Versuche enden sofort
	const ac = new AbortController();
	const p = connectAddrs([ma(silent)], cfg, local, undefined, ac.signal);
	setTimeout(() => ac.abort(), 50);
	t0 = performance.now();
	await assert.rejects(p, (e) => isWireError(e, "handshake"));
	assert.ok(performance.now() - t0 < 1000);
	await assert.rejects(connectAddrs([ma(port)], cfg, local, undefined, AbortSignal.abort()), (e) => isWireError(e, "handshake"));
	held.forEach((s) => s.destroy());

	// Nicht wählbar und sofort geschlossen: der nächste Versuch beginnt sofort.
	t0 = performance.now();
	sc = await connectAddrs([parseMultiaddr("/tcp/1"), ma(refused), ma(port)], cfg, local, 2000);
	d = performance.now() - t0;
	assert.ok(d < 1500, `Dauer ${d}, nach einem Fehler soll der nächste Versuch sofort beginnen (Versatz hier 2 s)`);
	close(sc);

	// Falscher Knoten an der Adresse, nicht wählbar, leer
	const other = { ...cfg, remote: createIdentity(seed(9), "classic").peerId };
	await assert.rejects(connectAddrs([ma(port)], other, local));
	await assert.rejects(connectAddrs([parseMultiaddr("/ip4/1.2.3.4")], cfg, local), (e) => isWireError(e, "multiaddr"));
	await assert.rejects(connectAddrs([], cfg, local), (e) => isWireError(e, "multiaddr"));
});
