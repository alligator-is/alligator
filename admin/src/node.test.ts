import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import { existsSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { LOCAL_PIPE_PREFIX } from "@alligator/core";
import { configArgs, parseValue } from "./node.ts";
import { makeIo, PEERS, startNode, stopNode } from "./testkit.ts";

test("arguments: parseValue and configArgs", () => {
	assert.deepEqual(parseValue("hex:0a0b"), new Uint8Array([10, 11]));
	assert.equal(parseValue('"hi"'), "hi");
	assert.equal(parseValue("hi"), "hi");
	assert.equal(parseValue("5"), 5);
	assert.deepEqual(configArgs(["mode=open", "limits.admissionS=3", "listen=[\"/ip4/0.0.0.0/tcp/1\"]"]), { mode: "open", limits: { admissionS: 3 }, listen: ["/ip4/0.0.0.0/tcp/1"] });
	assert.throws(() => configArgs(["=1"]));
});

/** Lines that must be the same in all languages. */
const same: Record<string, string[]> = {};

for (const lang of Object.keys(PEERS)) {
	test(`node … against the node in ${lang}: local and over the network`, async (t) => {
		if (!existsSync(PEERS[lang]![0])) return t.skip(`${PEERS[lang]![0]} missing (build first, e.g. node interop/run.ts)`);
		const dir = mkdtempSync(join(tmpdir(), `alligator-admin-node-${lang}-`));
		const { cmd, ok } = makeIo(dir);
		// Root, own identity and admin token (right_prefix("admin."))
		const rootId = await ok("root", "init", "--classic");
		const me = await ok("node", "whoami", "--profile", "classic");
		await ok("token", "issue", me, "--prefix", "admin.", "--expires", "1d", "--out", "admin.token");
		// fresh node with this root (closed, adminRemote false)
		await ok("node", "init", "--app-key", "test", "--profile", "classic", "--listen", "/ip4/127.0.0.1/tcp/0", "--root", "root.root.id", "--dir", "knoten");
		const local = process.platform === "win32" ? `${LOCAL_PIPE_PREFIX}admin-test-${randomBytes(6).toString("hex")}` : join(dir, "knoten", "node.sock");
		const n = await startNode(lang, join(dir, "knoten", "node.json"), local);
		t.after(async () => {
			await stopNode(n.child);
			rmSync(dir, { recursive: true, force: true });
		});
		const lines: string[] = [];

		// local: everything without a token
		const status = await ok("node", "connect", "--node", "knoten/node.json", "--local", local);
		assert.match(status, /profile\s+classic/);
		assert.match(status, new RegExp(`peer-id\\s+${n.peer}`));
		assert.deepEqual(JSON.parse(readFileSync(join(dir, "admin.target.json"), "utf8")).kind, "local");
		assert.equal(await ok("node", "roots", "ls"), rootId);
		await ok("node", "groups", "set", "ops", "--right", "echo", "--prefix", "kontakte.");
		lines.push(await ok("node", "groups", "ls"));
		await ok("node", "config", "set", "limits.admissionS=3", "mode=closed");
		const cfg = await ok("node", "config", "get");
		assert.match(cfg, /limits\s+\{.*"admissionS":3/);
		lines.push(cfg.split("\n").filter((l) => !l.startsWith("seed")).join("\n"));
		lines.push(await ok("node", "call", "echo", "hi"));
		const methods = await ok("node", "methods");
		assert.match(methods, /^admin\.status\s+call\s+node state$/m);
		assert.match(methods, /^admin\.log\s+source\b/m);
		assert.match(methods, /^echo\s+call\b/m);
		const schemas = await ok("node", "methods", "--schema");
		assert.match(schemas, /^admin\.config\.set\s+call\b.*\n    args\s+\{"t":"tuple"/m);
		lines.push(await ok("node", "call", "echo", '{"a":[1,"hex:ff"]}'));
		const bad = await cmd("node", "config", "set", "seed=x");
		assert.equal(bad.code, 1);
		lines.push(bad.err);
		// token for the node as holder, store it; revoke a second one
		await ok("token", "issue", n.peer, "--right", "echo", "--expires", "1d", "--out", "knoten.token");
		const ref = await ok("node", "tokens", "put", "knoten.token");
		assert.equal(await ok("node", "tokens", "ls"), ref);
		await ok("token", "issue", n.peer, "--right", "lb.addrs", "--expires", "1d", "--out", "weg.token");
		await ok("token", "revoke", "weg.token", "--out", "weg.rev");
		await ok("node", "revocations", "put", "weg.rev");

		// over the network with token right_prefix("admin.")
		const net = ["--peer", n.peer, "--addr", n.addr, "--token", "admin.token", "--app-key", "test", "--profile", "classic"];
		await ok("node", "connect", ...net);
		assert.deepEqual(JSON.parse(readFileSync(join(dir, "admin.target.json"), "utf8")).kind, "network");
		const peers = await ok("node", "peers");
		// local with the same identity as over the network (admin.seed)
		const localPeers = await ok("node", "peers", "--node", "knoten/node.json", "--local", local);
		assert.match(localPeers, new RegExp(`^${me} in local `, "m"));
		assert.match(peers, new RegExp(`${me} in 127\\.0\\.0\\.1:\\d+ seit=\\d+ offen=1`));
		await ok("node", "log", "--since", "1h");
		const takeover = await cmd("node", "roots", "add", rootId);
		assert.equal(takeover.code, 1);
		lines.push(takeover.err); // takeover protection: over the network 403
		lines.push(await ok("node", "groups", "ls"));
		lines.push(await ok("node", "tokens", "ls"));
		// export and deletion for the own peer ID (14.4): the admin's token, log, connection
		const ex = JSON.parse(await ok("node", "privacy", "export", me));
		assert.equal(ex["peer-id"], me);
		assert.ok(ex.log.some((e: unknown[]) => e[1] === "forbidden" && e[4] === "admin.roots.add"));
		lines.push(`export tokens=${ex.tokens.length} connections=${ex.connections.length} keys=${ex.keys.length}`);
		const del = JSON.parse(await ok("node", "privacy", "delete", me));
		assert.equal(del.retained.log >= ex.log.length, true);
		lines.push(`delete ${JSON.stringify(del.deleted)} revocations=${del.retained.revocations} connections=${del.retained.connections}`);
		// Deletion is not a revocation: whoever has the token presents it again on the next
		// connection, and the node stores it anew.
		await ok("node", "status");
		lines.push(`after tokens=${JSON.parse(await ok("node", "privacy", "export", me)).tokens.length}`);
		// --addr also as multiaddrs (SPEC 2): a wrong one first, then the right one
		const port = n.addr.slice(n.addr.lastIndexOf(":") + 1);
		const ma = ["--peer", n.peer, "--addr", `/ip4/127.0.0.1/tcp/1,/ip4/127.0.0.1/tcp/${port}`, "--token", "admin.token", "--app-key", "test", "--profile", "classic"];
		assert.match(await ok("node", "status", ...ma), /./);
		assert.match((await cmd("node", "status", ...ma.slice(0, 3), "/ip4/127.0.0.1/tcpx/1", ...ma.slice(4))).err, /Multiaddr|multiaddr|tcpx/);
		// without token file or wrong node: clear errors
		const wrong = await cmd("node", "status", "--peer", me, "--addr", n.addr, "--token", "admin.token", "--app-key", "test", "--profile", "classic");
		assert.equal(wrong.code, 1);
		assert.match(wrong.err, /Verbindung zu .* gescheitert/);

		same[lang] = lines;
		const first = Object.values(same)[0]!;
		// root ID and token ref are new in every test
		const mask = (l: string) => l.replace(/\bb5[a-z2-7]{40,}/g, "<root>").replace(/\b[0-9a-f]{32}\b/g, "<ref>");
		assert.deepEqual(lines.map(mask), first.map(mask), `${lang} differs`);
	});
}
