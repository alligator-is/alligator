/**
 * Runs the example `examples/invite-chat` for real (PLANUNG 68 step 4c.9): two processes with
 * fresh folders, a mutual invitation, messages both ways; a third one that finds the invitation
 * used; both again after a restart without a new invitation. The example runs as a copy with the
 * npm package from js/ (`npm run build` there), as after `npm install`. Listens on 127.0.0.1 only.
 *
 *   node interop/invite-chat.ts [--no-build]
 *
 * The text of the invitation goes from one process to the other and is never printed.
 */
import assert from "node:assert/strict";
import { spawn, spawnSync, type ChildProcess } from "node:child_process";
import { cpSync, existsSync, mkdirSync, mkdtempSync, readdirSync, rmSync, symlinkSync } from "node:fs";
import { createServer } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createInterface } from "node:readline";
import { fileURLToPath } from "node:url";

const root = fileURLToPath(new URL("..", import.meta.url));
const js = join(root, "js");
if (!process.argv.includes("--no-build") || !existsSync(join(js, "dist", "main.js"))) {
	const npm: [string, string[]] = process.platform === "win32" ? ["cmd", ["/c", "npm", "run", "build", "--silent"]] : ["npm", ["run", "build", "--silent"]];
	assert.equal(spawnSync(npm[0], npm[1], { cwd: js, stdio: "inherit" }).status, 0, "npm run build in js/");
}

type Chat = { child: ChildProcess; lines: string[]; wake: Set<() => void>; me: string };
const running = new Set<ChildProcess>();
process.on("exit", () => {
	for (const c of running) c.kill();
});

/** Waits for a line that matches and takes it out. */
async function line(c: Chat, what: RegExp, ms = 20_000): Promise<RegExpExecArray> {
	const end = Date.now() + ms;
	for (;;) {
		for (const [i, l] of c.lines.entries()) {
			const m = what.exec(l);
			if (m) return c.lines.splice(i, 1), m;
		}
		const left = end - Date.now();
		// lines with an invitation stay out of the message
		if (left <= 0) throw new Error(`no line ${what}; got ${JSON.stringify(c.lines.map((l) => l.replace(/ali1\S+/g, "ali1…")))}`);
		await new Promise<void>((r) => {
			const f = () => (clearTimeout(t), c.wake.delete(f), r());
			const t = setTimeout(f, left);
			c.wake.add(f);
		});
	}
}

const type = (c: Chat, text: string) => c.child.stdin!.write(`${text}\n`);

async function chat(cwd: string, folder: string, port: number): Promise<Chat> {
	const child = spawn(process.execPath, ["chat.ts", folder, String(port)], { cwd, stdio: ["pipe", "pipe", "inherit"] });
	running.add(child);
	const c: Chat = { child, lines: [], wake: new Set(), me: "" };
	createInterface({ input: child.stdout! }).on("line", (l) => {
		c.lines.push(l);
		[...c.wake].forEach((f) => f());
	});
	child.once("exit", () => running.delete(child));
	c.me = (await line(c, /^I am (\S+), listening on 127\.0\.0\.1:\d+$/))[1]!;
	return c;
}

async function quit(c: Chat): Promise<void> {
	const ended = new Promise<number | null>((r) => c.child.once("exit", r));
	type(c, "/quit");
	assert.equal(await ended, 0, "exit code");
}

/** A free port on 127.0.0.1. */
const free = () =>
	new Promise<number>((r) => {
		const s = createServer().listen(0, "127.0.0.1", () => {
			const { port } = s.address() as { port: number };
			s.close(() => r(port));
		});
	});

const tmp = mkdtempSync(join(tmpdir(), "alligator-invite-chat-"));
try {
	const example = join(root, "examples", "invite-chat");
	for (const f of ["chat.ts", "package.json"]) cpSync(join(example, f), join(tmp, f));
	mkdirSync(join(tmp, "node_modules"));
	symlinkSync(js, join(tmp, "node_modules", "alligator"), "junction");
	const [pa, pb, pc] = [await free(), await free(), await free()];

	let anna = await chat(tmp, "anna", pa);
	let ben = await chat(tmp, "ben", pb);
	type(anna, "/invite");
	const [text] = await line(anna, /^ali1[a-z2-7]+$/);
	assert.ok(text.length <= 300, `invitation of ${text.length} characters`);
	type(ben, `/accept ${text}`);
	await line(ben, new RegExp(`^${anna.me} is a contact now \\(comparison number \\d{3} \\d{3}\\)$`));
	await line(anna, new RegExp(`^${ben.me}: accepted your invitation$`));
	type(anna, "hello Ben");
	await line(ben, new RegExp(`^${anna.me}: hello Ben$`));
	type(ben, "hello Anna");
	await line(anna, new RegExp(`^${ben.me}: hello Anna$`));
	console.log("invite-chat: one invitation, messages both ways");

	const cora = await chat(tmp, "cora", pc);
	type(cora, `/accept ${text}`);
	await line(cora, /^failed: .*403.*invite/);
	await quit(cora);
	console.log("invite-chat: a third node finds it used (403)");

	await quit(ben);
	await quit(anna);
	anna = await chat(tmp, "anna", pa);
	ben = await chat(tmp, "ben", pb);
	type(ben, "back again");
	await line(anna, new RegExp(`^${ben.me}: back again$`));
	type(anna, "me too");
	await line(ben, new RegExp(`^${anna.me}: me too$`));
	await quit(anna);
	await quit(ben);
	console.log("invite-chat: after a restart both still talk, without a new invitation");
	assert.ok(readdirSync(join(tmp, "anna", "held")).length > 0, "anna keeps ben's token");
} finally {
	for (const c of running) c.kill();
	rmSync(tmp, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 });
}
console.log("invite-chat: ok");
process.exit(0);
