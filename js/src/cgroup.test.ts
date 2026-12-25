import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { test } from "node:test";
import { freeCpuShare, readCgroup } from "./cgroup.ts";

type Limits = Array<[number, number]>;
type Vectors = {
	read: Array<{ name: string; self: string; files: Record<string, string>; cpu: Limits; ram: number | null }>;
	cpu: Array<{ name: string; idle: number; cores: number; secs: number; before: Limits; after: Limits; free: number }>;
};
const v = JSON.parse(readFileSync(new URL("../../spec/vectors/cgroup.json", import.meta.url), "utf8")) as Vectors;
const limits = (l: Limits) => l.map(([cores, usage]) => ({ cores, usage }));

test("limits of a container per the vectors (PLANUNG KP2)", () => {
	for (const c of v.read) {
		const root = mkdtempSync(join(tmpdir(), "alligator-cgroup-"));
		try {
			for (const [name, text] of Object.entries(c.files)) {
				mkdirSync(dirname(join(root, name)), { recursive: true });
				writeFileSync(join(root, name), text);
			}
			const got = readCgroup(root, c.self);
			assert.deepEqual({ cpu: got.cpu, ram: got.ram ?? null }, { cpu: limits(c.cpu), ram: c.ram }, c.name);
		} finally {
			rmSync(root, { recursive: true, force: true });
		}
	}
});

test("free CPU with limits per the vectors (PLANUNG KP2)", () => {
	for (const c of v.cpu) assert.equal(freeCpuShare(c.idle, c.cores, limits(c.before), limits(c.after), c.secs), c.free, c.name);
});
