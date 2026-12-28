/**
 * TS driver for the acceptance of invitations behind NATs (PLANUNG 68 step 4c.9):
 * `node invitetest.ts run <node.json>` runs the node with two methods, `chat.send` (ID 8, gives its
 * argument back) and `chat.secret` (ID 9), and prints `{"peer": …}`. The inviting node only
 * serves; the invitations are created over its local transport. The invited one gets one
 * command per line on stdin and answers each with one JSON line; the end of stdin stops the node:
 *
 *     accept <text>          redeems the invitation and calls chat.send at once:
 *                            {"ok", "acceptMs", "ms", "via", "peer", "ref"}; `ms` runs from
 *                            reading the text to the answer of the first call
 *     direct <peer>          waits (at most 20 s) for a direct connection and calls chat.send:
 *                            {"ok", "ms", "via"}; `ms` runs since the last accept
 *     call <peer> <method> [bytes]
 *                            {"ok", "ms", "via"}; with so many bytes as argument; if a new
 *                            connection is needed, over the addresses of the last accept
 *
 * A failed call is `{"ok": false, "code", "message", "ms"}`. The text of an invitation is a
 * secret and never printed. Same driver in Go (`go/cmd/invitetest`) and Rust
 * (`rust/src/bin/invitetest.rs`), environment in `interop/nat-invite.ts`.
 */
import { createInterface } from "node:readline";
import { toHex } from "../bytes.ts";
import { parsePeerIdText, peerIdText, type PeerId } from "../identity.ts";
import { INVITE_DEVICE, parseInvite } from "../invite.ts";
import { mainlineTestOnly } from "../mainline-node.ts";
import { relayedConn } from "../pool.ts";
import { isCallError } from "../rpc.ts";
import { acceptDevice, acceptInvite, nodeCall, nodeConns, runNode, type RunningNode } from "../run.ts";

const emit = (v: unknown) => process.stdout.write(`${JSON.stringify(v)}\n`);
const via = (n: RunningNode, peer: PeerId) => (nodeConns(n, peer).some((c) => !relayedConn(c)) ? "direct" : "relay");

/** chat.send at the peer over the preferred connection. */
async function send(n: RunningNode, peer: PeerId): Promise<void> {
	if ((await nodeCall(n, peer, "chat.send", ["hello"])) !== "hello") throw new Error("wrong answer");
}

let accepted = 0;
let addrs: Uint8Array[] = [];
async function command(n: RunningNode, line: string): Promise<Record<string, unknown>> {
	const [cmd, arg = "", method = "", bytes] = line.split(" ");
	const t0 = performance.now();
	const since = (t: number) => Math.round((performance.now() - t) * 10) / 10;
	try {
		if (cmd === "accept") {
			accepted = t0;
			const inv = parseInvite(arg);
			addrs = inv.addrs;
			const a = await (inv.flags & INVITE_DEVICE ? acceptDevice : acceptInvite)(n, arg);
			const acceptMs = since(t0);
			await send(n, a.peer);
			return { ok: true, acceptMs, ms: since(t0), via: via(n, a.peer), peer: peerIdText(a.peer), ref: toHex(a.ref) };
		}
		const peer = parsePeerIdText(arg);
		if (cmd === "direct") {
			while (via(n, peer) !== "direct") {
				if (since(t0) > 20_000) return { ok: false, message: "no direct connection", ms: since(accepted) };
				await new Promise((r) => setTimeout(r, 2));
			}
			await send(n, peer);
			return { ok: true, ms: since(accepted), via: via(n, peer) };
		}
		if (cmd === "call") {
			await nodeCall(n, peer, method, [bytes ? new Uint8Array(Number(bytes)) : "x"], { addrs });
			return { ok: true, ms: since(t0), via: via(n, peer) };
		}
		return { ok: false, message: "unknown command" };
	} catch (e) {
		return isCallError(e) ? { ok: false, code: e.callCode, message: e.callMessage ?? "", ms: since(t0) } : { ok: false, message: (e as Error).message, ms: since(t0) };
	}
}

if (process.argv.length !== 4 || process.argv[2] !== "run") {
	process.stderr.write("usage: invitetest run <node.json>\n");
	process.exit(2);
}
mainlineTestOnly(process.argv[3]!);
const n = await runNode(process.argv[3]!, {
	methods: [
		{ name: "chat.send", id: 8, handler: (c) => c.args[0] ?? null },
		{ name: "chat.secret", id: 9, handler: () => null },
	],
});
emit({ peer: n.peer });
for await (const line of createInterface({ input: process.stdin })) if (line.trim()) emit(await command(n, line.trim()));
await n.close();
process.exit(0);
