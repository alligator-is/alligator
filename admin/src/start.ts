/**
 * `alligator run [node.json] [--module file]…` (PLANUNG 10.7): starts a node from its
 * configuration with the admin API, plus the functions and streams of the given modules.
 * A module exports `methods`, a list of `ServiceMethod` (`@alligator/core`); IDs from 8,
 * unique over all modules (SPEC 7.1).
 */
import { resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { type RunningNode, runNode, type ServiceMethod } from "@alligator/core";
import { type Args, many } from "./args.ts";
import type { Io } from "./cli.ts";
import { fail, msg } from "./i18n.ts";

async function loadMethods(file: string): Promise<ServiceMethod[]> {
	const mod = (await import(pathToFileURL(file).href)) as { methods?: unknown };
	if (!Array.isArray(mod.methods)) fail("moduleNoMethods", { file });
	return mod.methods as ServiceMethod[];
}

export async function runCmd(a: Args, io: Io): Promise<RunningNode> {
	const path = resolve(io.cwd, a.positional[0] ?? "node.json");
	const methods: ServiceMethod[] = [];
	for (const m of many(a, "module")) methods.push(...(await loadMethods(resolve(io.cwd, m))));
	const n = await runNode(path, {
		methods,
		onHandlerError: (method, e) => io.err(msg(io.lang, "handlerError", { method, text: (e as Error).message ?? String(e) })),
	});
	io.out(msg(io.lang, "running", { peer: n.peer }));
	for (const addr of n.addresses) io.out(msg(io.lang, "runListen", { addr }));
	if (n.local) io.out(msg(io.lang, "runLocal", { path: n.local }));
	for (const d of n.discovery) io.out(msg(io.lang, "runDiscovery", { what: d }));
	io.err(msg(io.lang, "runMethods", { n: methods.length }));
	io.started?.(n);
	return n;
}
