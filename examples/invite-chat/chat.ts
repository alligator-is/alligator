/**
 * Chat by mutual invitation: two nodes that never heard of each other become contacts with one
 * text, no server and no administrator (SPEC 2).
 *
 *   node chat.ts <folder> [<port>]
 *
 * The first start creates the folder: key, node.json, access.datalog. Then on stdin:
 *
 *   /invite          prints an invitation: one use, 24 hours, mutual
 *   /accept <text>   redeems one and gives the other side a token in return
 *   /quit            stops the node
 *   anything else    goes to all contacts
 */
import { randomBytes } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { createInterface } from "node:readline";
import { acceptInvite, closeRpc, connectHello, inviteSasText, invokeName, multiaddrText, nodeCall, nodeConnect, parseInvite, parseMultiaddr, parsePeerIdText, peerIdText, runNode, serveRpc, tokenRefsOf } from "alligator";

const APP = "invite-chat";
const dir = resolve(process.argv[2] ?? "me");
const say = (line: string) => console.log(line);

if (!existsSync(join(dir, "node.json"))) {
	mkdirSync(dir, { recursive: true });
	const config = {
		v: 1,
		seed: "node.seed", // created by the first start
		appKey: APP,
		listen: [`/ip4/127.0.0.1/tcp/${process.argv[3] ?? 0}`],
		access: "access.datalog",
		invite: { groups: ["chat"] },
	};
	writeFileSync(join(dir, "node.json"), `${JSON.stringify(config, null, 2)}\n`);
	// what a contact may do here: write to me, nothing else
	writeFileSync(join(dir, "access.datalog"), 'group_right("chat", "chat.send");\n');
}

/** Contacts: peer ID and the addresses from the invitation (none for who redeemed mine). */
const file = join(dir, "contacts.json");
const contacts: Record<string, string[]> = existsSync(file) ? JSON.parse(readFileSync(file, "utf8")) : {};
function remember(peer: string, addrs: string[] = contacts[peer] ?? []): void {
	contacts[peer] = addrs;
	writeFileSync(file, `${JSON.stringify(contacts, null, 2)}\n`);
}
const short = (peer: string) => peer.slice(-6);
const hints = (peer: string) => ({ addrs: contacts[peer]!.map(parseMultiaddr) });

const node = await runNode(join(dir, "node.json"), {
	methods: [
		{
			name: "chat.send",
			id: 8,
			// only contacts get here: the node has checked their token before
			handler: (c) => {
				const [text] = c.args;
				const from = peerIdText(c.peer!);
				if (!(from in contacts)) remember(from);
				say(`${short(from)}: ${String(text)}`);
				return null;
			},
		},
	],
});
say(`I am ${short(node.peer)}, listening on ${node.addresses.join(", ")}`);

/** Creates an invitation with the admin API of the own node, over the local transport. */
async function invite(): Promise<string> {
	const { profile } = JSON.parse(readFileSync(join(dir, "node.json"), "utf8")) as { profile?: "pq" | "classic" };
	const me = { profile: profile ?? "pq", appKey: APP, seed: randomBytes(32), remote: node.peerId };
	const admin = serveRpc(await connectHello({ path: node.local! }, me, { features: 0n, tokenRefs: tokenRefsOf([]) }), undefined);
	try {
		const made = (await invokeName(admin, "admin.invites.create", [{ groups: ["chat"], mutual: true }])) as { text: string };
		return made.text;
	} finally {
		closeRpc(admin);
	}
}

async function accept(text: string): Promise<void> {
	const { addrs } = parseInvite(text);
	const a = await acceptInvite(node, text, { backGroups: ["chat"] });
	const peer = peerIdText(a.peer);
	remember(peer, addrs.map(multiaddrText));
	say(`${short(peer)} is a contact now (comparison number ${inviteSasText(a.sas)})`);
	await send(peer, "accepted your invitation");
}

async function send(peer: string, text: string): Promise<void> {
	try {
		await nodeCall(node, parsePeerIdText(peer), "chat.send", [text], hints(peer));
	} catch (e) {
		say(`${short(peer)} did not get it: ${(e as Error).message}`);
	}
}

// contacts whose address I know: connect again, so that they can write to me as well
for (const peer of Object.keys(contacts)) if (contacts[peer]!.length > 0) nodeConnect(node, parsePeerIdText(peer), hints(peer)).catch(() => say(`${short(peer)} is not there`));

for await (const line of createInterface({ input: process.stdin })) {
	const [word, arg = ""] = line.trim().split(/\s+/, 2);
	try {
		if (word === "/quit") break;
		else if (word === "/invite") say(await invite());
		else if (word === "/accept") await accept(arg);
		else if (line.trim()) await Promise.all(Object.keys(contacts).map((p) => send(p, line.trim())));
	} catch (e) {
		say(`failed: ${(e as Error).message}`);
	}
}
await node.close();
process.exit(0);
