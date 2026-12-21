#!/usr/bin/env node
/** Entry point of the `alligator` command line. */
import { randomBytes } from "node:crypto";
import { run } from "./cli.ts";
import { detectLang, fail, msg } from "./i18n.ts";
import { promptHidden } from "./passphrase.ts";

const argv = process.argv.slice(2);
// --lang also for the prompts outside run(); run() checks the value
const given = argv.flatMap((x, i) => (x === "--lang" ? [argv[i + 1]] : x.startsWith("--lang=") ? [x.slice(7)] : []))[0];
const lang = given === "de" || given === "en" ? given : detectLang(process.env, Intl.DateTimeFormat().resolvedOptions().locale);

async function passphrase(prompt: string, confirm = false): Promise<string> {
	const env = process.env.ALLIGATOR_PASSPHRASE;
	if (env !== undefined) return env;
	const p = await promptHidden(prompt);
	if (confirm && (await promptHidden(msg(lang, "again"))) !== p) fail("passphraseMismatch");
	return p;
}

process.exitCode = await run(argv, {
	cwd: process.cwd(),
	out: (s) => process.stdout.write(s + "\n"),
	err: (s) => process.stderr.write(s + "\n"),
	passphrase,
	now: () => new Date(),
	random: (n) => new Uint8Array(randomBytes(n)),
	lang,
	// alligator run: keep running until Ctrl+C or SIGTERM, then close cleanly
	started: (n) => {
		const stop = () => {
			void n.close().then(() => {
				process.stderr.write(msg(lang, "stopped") + "\n");
				process.exit(0);
			});
		};
		process.once("SIGINT", stop);
		process.once("SIGTERM", stop);
	},
});
