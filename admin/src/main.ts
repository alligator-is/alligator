#!/usr/bin/env node
/** Entry point of the `alligator-admin` command line. */
import { randomBytes } from "node:crypto";
import { run } from "./cli.ts";
import { promptHidden } from "./passphrase.ts";

async function passphrase(prompt: string, confirm = false): Promise<string> {
	const env = process.env.ALLIGATOR_PASSPHRASE;
	if (env !== undefined) return env;
	const p = await promptHidden(prompt);
	if (confirm && (await promptHidden("Noch einmal: ")) !== p) throw new Error("Passphrasen stimmen nicht überein");
	return p;
}

process.exitCode = await run(process.argv.slice(2), {
	cwd: process.cwd(),
	out: (s) => process.stdout.write(s + "\n"),
	err: (s) => process.stderr.write(s + "\n"),
	passphrase,
	now: () => new Date(),
	random: (n) => new Uint8Array(randomBytes(n)),
});
