import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { parseTicket, peerIdProfile } from "@alligator/wire";
import { makeIo } from "./testkit.ts";

for (const profile of ["classic", "pq"] as const) {
	test(`ticket create und show (${profile})`, async (t) => {
		const dir = mkdtempSync(join(tmpdir(), "alligator-ticket-"));
		t.after(() => rmSync(dir, { recursive: true, force: true }));
		const { cmd, ok } = makeIo(dir);
		await ok("node", "init", "--app-key", "test", "--profile", profile, "--dir", ".");
		// Standard-Listen 0.0.0.0 taugt nicht für andere
		let r = await cmd("ticket", "create");
		assert.equal(r.code, 1);
		assert.match(r.err, /unspezifisch/);
		await ok("ticket", "create", "--addr", "/ip4/203.0.113.7/tcp/4100", "--addr", "/dns/knoten.example.org/tcp/443", "--out", "t.txt");
		const text = readFileSync(join(dir, "t.txt"), "utf8").trim();
		const tk = parseTicket(text);
		assert.equal(peerIdProfile(tk.peerId), profile);
		assert.equal(tk.addrs.length, 2);
		assert.equal(tk.staticEk, undefined);
		const shown = (await ok("ticket", "show", "t.txt")).split("\n");
		assert.match(shown[0]!, new RegExp(`^ticket ok: profil=${profile} adressen=2 static-ek=nein`));
		assert.deepEqual(shown.slice(2), ["adresse  /ip4/203.0.113.7/tcp/4100", "adresse  /dns/knoten.example.org/tcp/443"]);
		// Großbuchstaben (wie aus einem QR-Code) und QR-Ausgabe
		r = await cmd("ticket", "show", text.toUpperCase(), "--qr");
		assert.equal(r.code, 0, r.err);
		const m = /Version (\d+) \((\d+)×/.exec(r.err);
		assert.ok(m, r.err);
		const size = Number(m[2]);
		const qrLines = r.out.split("\n").slice(4);
		assert.equal(qrLines.length, Math.ceil((size + 8) / 2));
		assert.ok(qrLines.every((l: string) => [...l].length === size + 8 && /^[ █▀▄]+$/.test(l)));
		// static-ek
		r = await cmd("ticket", "create", "--addr", "/ip6/2001:db8::7/tcp/4100", "--static-ek");
		if (profile === "classic") {
			assert.equal(r.code, 1);
			assert.match(r.err, /nur im Profil pq/);
		} else {
			assert.equal(r.code, 0, r.err);
			assert.ok(parseTicket(r.out).staticEk);
		}
		// ungültig
		r = await cmd("ticket", "show", text.slice(0, -3));
		assert.equal(r.code, 1);
		assert.match(r.err, /Ticket ungültig/);
	});
}
