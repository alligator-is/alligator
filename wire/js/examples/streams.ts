/**
 * Beispiel: alle Aufrufarten zwischen zwei Knoten im selben Prozess.
 *
 *   node examples/streams.ts
 *
 * Die Schlüssel sind feste Testwerte; echte Knoten erzeugen ihren Seed einmal und
 * speichern ihn außerhalb des Repos (*.seed steht in .gitignore).
 */
import type { AddressInfo } from "node:net";
import {
	call,
	callError,
	closeRpc,
	connectHello,
	createIdentity,
	createService,
	duplex,
	KIND,
	notify,
	serveNode,
	serveRpc,
	sink,
	source,
	type RpcConn,
} from "../src/main.ts";

const seed = (b: number) => new Uint8Array(32).fill(b);

// Anbieter: eine Methode pro kind.
const service = createService([
	{ name: "add", id: 8, handler: (c) => (c.args[0] as number) + (c.args[1] as number) },
	{ name: "log", id: 9, kind: KIND.notify, handler: (c) => (console.log("  log:", c.args[0]), null) },
	{
		name: "count",
		id: 10,
		kind: KIND.output,
		stream: async (c, input, output) => {
			const n = c.args[0] as number;
			for (let i = 1; i <= n; i++) await output(i);
			return `${n} gezählt`;
		},
	},
	{
		name: "sum",
		id: 11,
		kind: KIND.input,
		stream: async (_c, input, output) => {
			let sum = 0;
			for await (const v of input) sum += v as number;
			return sum;
		},
	},
	{
		name: "upper",
		id: 12,
		kind: KIND.duplex,
		stream: async (_c, input, output) => {
			let n = 0;
			for await (const v of input) {
				if (typeof v !== "string") throw callError(1000, "nur Text");
				await output(v.toUpperCase());
				n++;
			}
			return n;
		},
	},
]);

const conns: RpcConn[] = [];
const server = serveNode(service, {
	accept: { handshake: { profile: "pq", appKey: "beispiel", seed: seed(2) } },
	rpc: { onHandlerError: (m, e) => console.error(`Handler ${m}:`, e) },
	onConn: (c) => conns.push(c),
});
await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
const port = (server.address() as AddressInfo).port;

// Aufrufer: kennt die Peer-ID des Anbieters.
const remote = createIdentity(seed(2), "pq").peerId;
const sc = await connectHello({ host: "127.0.0.1", port }, { profile: "pq", appKey: "beispiel", seed: seed(1), remote }, { features: 0n, tokenRefs: [] } /* ohne Angebot: Hash des leeren Manifests (SPEC 7) */);
const conn = serveRpc(sc, undefined);

console.log("call add(2, 3) =", await call(conn, "add", [2, 3]));

await notify(conn, "log", ["Hallo ohne Antwort"]);

const counted = source(conn, "count", [5]);
const seen: number[] = [];
for await (const v of counted) seen.push(v as number);
console.log("source count(5):", seen.join(" "), "→", await counted.result);

console.log("sink sum(1..100) =", await sink(conn, "sum", [], Array.from({ length: 100 }, (_, i) => i + 1)));

const up = duplex(conn, "upper");
const writer = (async () => {
	for (const w of ["alligator", "wire", "v2"]) await up.send(w);
	await up.close();
})();
for await (const v of up) console.log("duplex upper:", v);
await writer;
console.log("duplex Ergebnis:", await up.result);

// Abbruch: break in for await sendet ERROR 499; die Verbindung bleibt nutzbar.
for await (const v of source(conn, "count", [1_000_000])) if (v === 3) break;
console.log("nach Abbruch: add(1, 1) =", await call(conn, "add", [1, 1]));

// Falsches kind über den Namen: lokal abgelehnt, nichts gesendet.
await call(conn, "count", [1]).catch((e: Error) => console.log("falsches kind:", e.message));

closeRpc(conn);
for (const c of conns) closeRpc(c);
server.close();
