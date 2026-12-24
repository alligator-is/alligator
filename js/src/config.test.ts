import assert from "node:assert/strict";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { readFileSync } from "node:fs";
import { accessCode, checkNodeConfig, type ConfigError, loadNodeConfig, parseAccess } from "./config.ts";

type Vectors = {
	node: Array<{ name: string; input?: unknown; json?: string; config?: unknown; issues?: [string, string][] }>;
	access: Array<{ name: string; input: string; facts?: [string, string, string][]; code?: string; error_line?: number }>;
};
const v = JSON.parse(readFileSync(new URL("../../spec/vectors/config.json", import.meta.url), "utf8")) as Vectors;

test("node.json per the vectors", () => {
	for (const c of v.node) {
		const r = checkNodeConfig(c.json === undefined ? c.input : JSON.parse(c.json));
		if (c.issues) assert.deepEqual(r.issues.map((x) => [x.path, x.code]), c.issues, c.name);
		else assert.deepEqual(r.config, c.config, c.name);
	}
});

test("access.datalog per the vectors", () => {
	for (const c of v.access) {
		if (c.error_line !== undefined) assert.throws(() => parseAccess(c.input), (e) => (e as { line: number }).line === c.error_line, c.name);
		else {
			const facts = parseAccess(c.input);
			assert.deepEqual(facts.map((f) => [f.kind, f.group, f.value]), c.facts, c.name);
			assert.equal(accessCode(facts), c.code, c.name);
		}
	}
});

test("loading from the file system: paths relative to the file, all errors at once", async (t) => {
	const dir = mkdtempSync(join(tmpdir(), "alligator-config-"));
	t.after(() => rmSync(dir, { recursive: true, force: true }));
	const w = (name: string, s: string) => writeFileSync(join(dir, name), s);
	w("node.seed", "07".repeat(32) + "\n");
	w("access.datalog", 'group_prefix("admins", "contacts.");');
	w("node.json", JSON.stringify({ v: 1, seed: "node.seed", appKey: "network", access: "access.datalog", listen: ["/ip4/127.0.0.1/tcp/0"] }));
	const n = await loadNodeConfig(join(dir, "node.json"));
	assert.equal(n.seed[0], 7);
	assert.deepEqual(n.access, [{ kind: "group_prefix", group: "admins", value: "contacts." }]);
	assert.equal(n.config.limits.datalogTimeMs, 5);
	w("node.seed", "too short");
	w("access.datalog", 'right("x");');
	await assert.rejects(loadNodeConfig(join(dir, "node.json")), (e) => {
		const issues = (e as ConfigError).issues;
		return issues.length === 2 && issues[0]!.path === "seed" && issues[1]!.path === "access" && /line 1/.test(issues[1]!.message);
	});
	w("node.json", '{"v": 1} {}');
	await assert.rejects(loadNodeConfig(join(dir, "node.json")), (e) => (e as ConfigError).issues[0]!.code === "format");
});
