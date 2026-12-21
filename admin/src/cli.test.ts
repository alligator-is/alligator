import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { createIdentity, decodeSequence, parseRootIdText, peerIdText, verifyRevocation } from "@alligator/core";
import { type Io, run } from "./cli.ts";

const holder = peerIdText(createIdentity(new Uint8Array(32).fill(1), "classic").peerId);
const NOW = new Date("2026-12-20T12:00:00Z");

function makeIo(cwd: string, pass = "richtig-lange-passphrase") {
	const out: string[] = [];
	const err: string[] = [];
	let n = 0;
	const io: Io = {
		cwd,
		out: (s) => out.push(s),
		err: (s) => err.push(s),
		passphrase: async () => pass,
		now: () => NOW,
		random: (len) => new Uint8Array(len).fill(++n),
		lang: "de",
	};
	return { io, out, err };
}

for (const profile of ["classic", "pq"] as const) {
	test(`flow with root, token, attenuation and revocation (${profile})`, async (t) => {
		const dir = mkdtempSync(join(tmpdir(), "alligator-admin-"));
		t.after(() => rmSync(dir, { recursive: true, force: true }));
		const { io, out, err } = makeIo(dir);
		const ok = async (...argv: string[]) => {
			out.length = 0;
			const code = await run(argv, io);
			assert.equal(code, 0, `${argv.join(" ")}: ${err.at(-1)}`);
			return out.join("\n");
		};

		const rootId = await ok("root", "init", `--${profile}`);
		assert.equal(parseRootIdText(rootId).length, profile === "pq" ? 68 : 34);
		assert.equal(readFileSync(join(dir, "root.root.id"), "utf8").trim(), rootId);
		assert.ok(!readFileSync(join(dir, "root.root")).includes(Buffer.from(new Uint8Array(32).fill(1))), "seed not in plain text");
		assert.match(await ok("root", "show"), new RegExp(`profil  ${profile}\\nroot-id ${rootId}`));
		assert.equal(await run(["root", "init"], io), 1, "do not overwrite");

		await ok("token", "issue", holder, "--right", "echo", "--prefix", "kontakte.", "--group", "admins", "--expires", "30d", "--out", "a.token");
		const shown = await ok("token", "show", "a.token");
		assert.match(shown, /ablauf   2027-01-19T12:00:00Z/);
		assert.match(shown, /right_prefix\("kontakte\."\)/);
		if (profile === "pq") assert.match(shown, /siegel   gültig/);

		await ok("token", "attenuate", "a.token", "--only", "kontakte.", "--expires", "1d", "--out", "b.token");
		const shownB = await ok("token", "show", "b.token", "--root", rootId);
		assert.match(shownB, /block 1 \(einschränkung, version 3/);
		assert.match(shownB, /check if method\(\$m\), \$m\.starts_with\("kontakte\."\)/);

		const rev = await ok("token", "revoke", "a.token");
		assert.match(rev, /^[0-9a-f]{128}$/);
		assert.equal(await run(["token", "revoke", "a.token"], io), 1, "already revoked");
		await ok("token", "revoke", "b.token", "--block", "1");
		const log = decodeSequence(readFileSync(join(dir, "root.root.revocations")));
		const pqKey = profile === "pq" ? (await import("@alligator/core")).decryptRootFile(readFileSync(join(dir, "root.root")), "richtig-lange-passphrase").mldsa!.publicKey : undefined;
		const entries = log.map((e) => verifyRevocation(e as Uint8Array, parseRootIdText(rootId), pqKey));
		assert.deepEqual(entries.map((e) => e.seq), [1, 2]);
		assert.equal(entries[0]!.until, Date.parse("2027-01-19T12:00:00Z") / 1000, "until = expiry of the token");
		assert.deepEqual(readFileSync(join(dir, "revocation-2.rev")), Buffer.from(log[1] as Uint8Array));
	});
}

test("error cases: passphrase, lifetime, names, help", async (t) => {
	const dir = mkdtempSync(join(tmpdir(), "alligator-admin-"));
	t.after(() => rmSync(dir, { recursive: true, force: true }));
	const { io, err } = makeIo(dir);
	assert.equal(await run(["root", "init", "--classic"], io), 0);
	assert.equal(await run(["token", "issue", holder, "--right", "echo", "--expires", "91d"], io), 1);
	assert.match(err.at(-1)!, /höchstens 90 Tage/);
	assert.equal(await run(["token", "issue", holder, "--right", 'a")'], io), 1);
	assert.match(err.at(-1)!, /name not allowed/);
	assert.equal(await run(["token", "issue", holder], io), 1, "token without right");
	assert.equal(await run(["token", "issue", "bkaputt", "--right", "echo"], io), 1);
	const wrong = makeIo(dir, "falsche-passphrase-123");
	assert.equal(await run(["root", "show"], wrong.io), 1);
	assert.match(wrong.err.at(-1)!, /wrong passphrase/);
	const short = makeIo(mkdtempSync(join(tmpdir(), "alligator-admin-")), "kurz");
	t.after(() => rmSync(short.io.cwd, { recursive: true, force: true }));
	assert.equal(await run(["root", "init"], short.io), 1);
	const help = makeIo(dir);
	assert.equal(await run([], help.io), 0);
	assert.match(help.out[0]!, /token issue/);
	assert.equal(await run(["gibt", "es-nicht"], help.io), 2);
});

test("node init and node check (PLANUNG 3.2)", async (t) => {
	const dir = mkdtempSync(join(tmpdir(), "alligator-admin-"));
	t.after(() => rmSync(dir, { recursive: true, force: true }));
	const { io, out, err } = makeIo(dir);
	assert.equal(await run(["root", "init", "--pq"], io), 0);
	out.length = 0;
	assert.equal(await run(["node", "init", "--app-key", "net", "--root", "root.root.id", "--dir", "node-dir"], io), 0, err.at(-1));
	assert.equal(out.at(-1), "config ok: profile=pq mode=closed roots=1 facts=0 listen=/ip4/0.0.0.0/tcp/4100");
	assert.match(readFileSync(join(dir, "node-dir", "node.seed"), "utf8"), /^[0-9a-f]{64}\n$/);
	assert.equal(await run(["node", "init", "--app-key", "net", "--dir", "node-dir"], io), 1, "overwrites nothing");
	assert.match(err.at(-1)!, /gibt es schon/);
	assert.equal(await run(["node", "check", join("node-dir", "node.json")], io), 0);
	writeFileSync(join(dir, "node-dir", "access.datalog"), 'group_right("a", "b")');
	assert.equal(await run(["node", "check", join("node-dir", "node.json")], io), 1);
	assert.match(err.at(-1)!, /access\.datalog, line 1: ";" expected/);
	assert.equal(await run(["node", "init", "--dir", "leer"], io), 1, "appKey missing");
	assert.match(err.at(-1)!, /appKey/);
	assert.equal(await run(["node", "init", "--app-key", "x", "--profile", "pq", "--root", rootIdOf(dir), "--dir", "k2", "--listen", "/ip4/1.2.3.4/tcp/99999"], io), 1);
	assert.match(err.at(-1)!, /listen\[0\]/);
});

function rootIdOf(dir: string): string {
	return readFileSync(join(dir, "root.root.id"), "utf8").trim();
}
