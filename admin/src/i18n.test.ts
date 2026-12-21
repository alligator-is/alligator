import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { type Io, run } from "./cli.ts";
import { detectLang, errorText, fail, langOf, MESSAGES, msg } from "./i18n.ts";

test("language from the system: de* is German, everything else English", () => {
	for (const s of ["de", "de-CH", "de_CH.UTF-8", "de_DE@euro", "German_Switzerland.1252", "DE-de"]) assert.equal(langOf(s), "de", s);
	for (const s of ["en", "en-US", "fr-CH", "it_CH.UTF-8", "", "dex", "C"]) assert.equal(langOf(s), "en", s);
	assert.equal(detectLang({}, "de-CH"), "de");
	assert.equal(detectLang({ LANG: "C.UTF-8" }, "de-CH"), "de", "C means: not set");
	assert.equal(detectLang({ LANG: "en_US.UTF-8" }, "de-CH"), "en");
	assert.equal(detectLang({ LC_ALL: "de_AT.UTF-8", LANG: "en_US.UTF-8" }, "en-US"), "de");
	assert.equal(detectLang({ ALLIGATOR_LANG: "en", LC_ALL: "de_CH.UTF-8" }, "de-CH"), "en");
});

test("every message in both languages with the same placeholders", () => {
	const names = (s: string) => [...s.matchAll(/\{(\w+)\}/g)].map((m) => m[1]).sort().join(",");
	for (const [key, m] of Object.entries(MESSAGES)) {
		assert.ok(m.de.length > 0 && m.en.length > 0, key);
		assert.equal(names(m.de), names(m.en), key);
	}
});

test("errors are translated only on output", () => {
	let e: unknown;
	try {
		fail("blockMissing", { n: 3 });
	} catch (x) {
		e = x;
	}
	assert.equal(errorText("de", e), "Block 3 gibt es nicht");
	assert.equal(errorText("en", e), "block 3 does not exist");
	assert.equal(errorText("de", new Error("from the library")), "from the library");
	assert.equal(msg("en", "entries", { n: 2 }), "2 entries");
});

test("command line in English and German, --lang overrides", async (t) => {
	const dir = mkdtempSync(join(tmpdir(), "alligator-admin-lang-"));
	t.after(() => rmSync(dir, { recursive: true, force: true }));
	const out: string[] = [];
	const err: string[] = [];
	const io: Io = {
		cwd: dir,
		out: (s) => out.push(s),
		err: (s) => err.push(s),
		passphrase: async () => "a-long-enough-passphrase",
		now: () => new Date("2026-12-21T12:00:00Z"),
		random: (n) => new Uint8Array(n).fill(7),
		lang: "en",
	};
	assert.equal(await run(["--help"], io), 0);
	assert.match(out.join("\n"), /^alligator-admin – roots, tokens, tickets and nodes/);
	assert.match(out.join("\n"), /--until date/);
	assert.equal(await run(["token", "show"], io), 1);
	assert.equal(err.at(-1), "error: token file missing");
	assert.equal(await run(["token", "show", "--lang", "de"], io), 1);
	assert.equal(err.at(-1), "Fehler: Token-Datei fehlt");
	assert.equal(await run(["token", "show", "--lang", "fr"], io), 1);
	assert.equal(err.at(-1), "error: --lang de or en");
	out.length = 0;
	assert.equal(await run(["root", "init", "--classic"], io), 0);
	assert.match(err.at(-1)!, /^root created \(profile classic\)/);
	assert.equal(await run(["root", "show"], io), 0);
	assert.match(out.join("\n"), /^profile classic\nroot-id /m);
	assert.equal(await run(["token", "revoke", "00".repeat(64), "--bis", "1d"], io), 1, "German option is gone");
	assert.equal(await run(["token", "revoke", "00".repeat(64), "--until", "1d"], io), 0);
	assert.match(err.at(-1)!, /^revocation 1 signed \(\d+ bytes, valid until 2026-12-22T12:00:00Z\)/);
});
