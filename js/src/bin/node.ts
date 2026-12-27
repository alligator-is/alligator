/**
 * Node.js engine of `alligator run node.json --engine node` (PLANUNG 10.7): `node node.ts
 * [node.json]` runs a node from its configuration (default node.json) with the admin API, without
 * own methods: those need an own program that calls `runNode`. The first line on stdout is JSON
 * for the caller: `{"peer", "addresses", "webSockets", "local", "discovery", "methods"}`, with
 * `"newKey": true` if the seed file was missing and has just been created, `"seedReadable": true` if other users may read it, `"dhtPort"` with the
 * own DHT on and `"dhtPortTaken"` if it could not have the port it should have, `"pkarrError"` if a
 * pkarr relay did not take its entry.
 * SIGINT/SIGTERM close connections and listeners.
 */
import { resolve } from "node:path";
import { runNode } from "../run.ts";

function fail(text: string): never {
	process.stderr.write(`${text}\n`);
	process.exit(2);
}

const [config, ...more] = process.argv.slice(2);
if (more.length) fail(`unexpected argument: ${more[0]}`);

const n = await runNode(resolve(config ?? "node.json")).catch((e: Error) => fail(e.message));
process.stdout.write(JSON.stringify({ peer: n.peer, addresses: n.addresses, webSockets: n.webSockets, local: n.local ?? null, discovery: n.discovery, methods: 0, ...(n.newKey ? { newKey: true } : {}), ...(n.seedReadable ? { seedReadable: true } : {}), dhtPort: n.dhtPort, dhtPortTaken: n.dhtPortTaken, pkarrError: n.pkarrError }) + "\n");
const stop = () => void n.close().then(() => process.exit(0));
process.once("SIGINT", stop);
process.once("SIGTERM", stop);
