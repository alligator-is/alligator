/** Gemeinsame Helfer der Tests gegen laufende Knoten: Peers aus dem Interop starten, Io. */
import assert from "node:assert/strict";
import { spawn, type ChildProcess } from "node:child_process";
import { randomBytes } from "node:crypto";
import { join, resolve } from "node:path";
import { createInterface } from "node:readline";
import { fileURLToPath } from "node:url";
import { type Io, run } from "./cli.ts";

const WIRE = resolve(fileURLToPath(new URL("../../wire/", import.meta.url)));
const exe = process.platform === "win32" ? ".exe" : "";
export const PEERS: Record<string, [string, string[]]> = {
	ts: [process.execPath, [join(WIRE, "js/src/bin/peer.ts")]],
	go: [join(WIRE, `go/bin/peer${exe}`), []],
	rust: [join(WIRE, `rust/target/debug/peer${exe}`), []],
};

export function makeIo(cwd: string) {
	const out: string[] = [];
	const err: string[] = [];
	const io: Io = {
		cwd,
		out: (s) => out.push(s),
		err: (s) => err.push(s),
		passphrase: async () => "richtig-lange-passphrase",
		now: () => new Date(),
		random: (len) => new Uint8Array(randomBytes(len)),
	};
	const cmd = async (...argv: string[]): Promise<{ code: number; out: string; err: string }> => {
		out.length = 0;
		err.length = 0;
		const code = await run(argv, io);
		return { code, out: out.join("\n"), err: err.join("\n") };
	};
	const ok = async (...argv: string[]): Promise<string> => {
		const r = await cmd(...argv);
		assert.equal(r.code, 0, `${argv.join(" ")}: ${r.err}`);
		return r.out;
	};
	return { cmd, ok };
}

export async function startNode(lang: string, config: string, local: string): Promise<{ child: ChildProcess; addr: string; peer: string }> {
	const [bin, base] = PEERS[lang]!;
	const child = spawn(bin, [...base, "--config", config, "--local", local, "--listen", "127.0.0.1:0", "--tokens", "0", "--level", "0"], { stdio: ["ignore", "pipe", "inherit"] });
	const line = await new Promise<string>((res, rej) => {
		createInterface({ input: child.stdout! }).once("line", res);
		child.once("exit", () => rej(new Error(`${lang}-Knoten beendet`)));
	});
	const [, addr, peer] = line.split(" ");
	return { child, addr: addr!, peer: peer! };
}

export function stopNode(child: ChildProcess): Promise<void> {
	return new Promise((r) => {
		if (child.exitCode !== null || child.signalCode !== null) return r();
		child.once("exit", () => r());
		child.kill();
	});
}
