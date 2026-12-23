/**
 * Node.js engine of `alligator run` (PLANUNG 10.7): `node node.ts <node.json> [--module file.ts]…`
 * runs a node from its configuration with the admin API and the functions and streams the
 * modules export as `methods`. The first line on stdout is JSON for the caller:
 * `{"peer", "addresses", "webSockets", "local", "discovery", "methods"}`, with `"newKey": true` if the
 * seed file was missing and has just been created; errors in handlers go to stderr.
 * SIGINT/SIGTERM close connections and listeners.
 */
import { resolve } from "node:path";
import { pathToFileURL } from "node:url";
import type { ServiceMethod } from "../rpc.ts";
import { runNode } from "../run.ts";

function fail(text: string): never {
	process.stderr.write(`${text}\n`);
	process.exit(2);
}

const args = process.argv.slice(2);
const files: string[] = [];
let config: string | undefined;
for (let i = 0; i < args.length; i++) {
	if (args[i] === "--module") files.push(args[++i] ?? fail("--module needs a file"));
	else if (config === undefined) config = args[i];
	else fail(`unexpected argument: ${args[i]}`);
}

const methods: ServiceMethod[] = [];
for (const f of files) {
	const mod = (await import(pathToFileURL(resolve(f)).href).catch((e: Error) => fail(`${f}: ${e.message}`))) as { methods?: unknown };
	if (!Array.isArray(mod.methods)) fail(`${f} exports no list "methods"`);
	methods.push(...(mod.methods as ServiceMethod[]));
}

const n = await runNode(resolve(config ?? "node.json"), {
	methods,
	onHandlerError: (method, e) => process.stderr.write(`handler ${method}: ${(e as Error)?.message ?? String(e)}\n`),
}).catch((e: Error) => fail(e.message));
process.stdout.write(JSON.stringify({ peer: n.peer, addresses: n.addresses, webSockets: n.webSockets, local: n.local ?? null, discovery: n.discovery, methods: methods.length, ...(n.newKey ? { newKey: true } : {}) }) + "\n");
const stop = () => void n.close().then(() => process.exit(0));
process.once("SIGINT", stop);
process.once("SIGTERM", stop);
