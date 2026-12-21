import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createInterface } from "node:readline";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { makeIo, stopNode } from "./testkit.ts";

const MODULE = `export const methods = [
	{
		name: "hello",
		id: 8,
		describe: { desc: "greets", args: { t: "tuple", elems: [{ t: "str" }] }, result: { t: "str" } },
		handler: (c) => "hi " + c.args[0],
	},
];
`;

test("alligator run: node.json with a module, managed with alligator node …", async (t) => {
	const dir = mkdtempSync(join(tmpdir(), "alligator-run-"));
	const { cmd, ok, nodes } = makeIo(dir);
	t.after(async () => {
		for (const n of nodes) await n.close();
		rmSync(dir, { recursive: true, force: true });
	});
	writeFileSync(join(dir, "service.ts"), MODULE);
	writeFileSync(join(dir, "empty.ts"), "export const other = 1;\n");
	await ok("node", "init", "--app-key", "test", "--profile", "classic", "--listen", "/ip4/127.0.0.1/tcp/0", "--dir", "n");

	const bad = await cmd("run", "n/node.json", "--module", "empty.ts");
	assert.equal(bad.code, 1);
	assert.match(bad.err, /empty\.ts exportiert keine Liste „methods“/);
	assert.equal(nodes.length, 0);

	const started = await ok("run", "n/node.json", "--module", "service.ts");
	assert.equal(nodes.length, 1);
	assert.match(started, new RegExp(`^Knoten läuft: ${nodes[0]!.peer}\\n  lauscht auf  127\\.0\\.0\\.1:\\d+\\n  lokal        `));
	const target = ["--node", "n/node.json"];
	assert.match(await ok("node", "status", ...target), new RegExp(`peer-id\\s+${nodes[0]!.peer}`));
	assert.match(await ok("node", "methods", ...target), /^hello\s+call\s+greets$/m);
	assert.equal(await ok("node", "call", ...target, "hello", "Anna"), '"hi Anna"');
	const wrong = await cmd("node", "call", ...target, "hello", "1");
	assert.equal(wrong.code, 1, "argument against the schema of the module");
	assert.match(wrong.err, /400/);
});

test("alligator run as a program: starts, answers, stops", async (t) => {
	const dir = mkdtempSync(join(tmpdir(), "alligator-run-exe-"));
	const { ok } = makeIo(dir);
	await ok("node", "init", "--app-key", "test", "--profile", "classic", "--listen", "/ip4/127.0.0.1/tcp/0", "--dir", "n");
	const main = fileURLToPath(new URL("./main.ts", import.meta.url));
	const child = spawn(process.execPath, [main, "run", join(dir, "n", "node.json"), "--lang", "en"], { stdio: ["ignore", "pipe", "pipe"] });
	t.after(async () => {
		await stopNode(child);
		rmSync(dir, { recursive: true, force: true });
	});
	const first = await new Promise<string>((res, rej) => {
		createInterface({ input: child.stdout! }).once("line", res);
		child.once("exit", (code) => rej(new Error(`exited with ${code}`)));
	});
	assert.match(first, /^node running: [a-z2-7]+$/);
	assert.match(await ok("node", "status", "--node", "n/node.json"), /profile\s+classic/);
});
