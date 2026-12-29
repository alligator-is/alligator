/**
 * Short guides for the command `alligator`, one task each, like the guides of the app. Here is what
 * each step runs and what it prints; the texts, in every language, are in `lib/i18n` (`cli.items`),
 * one per step in the same order. Code and output stay English in every language. Every command was
 * run against the code of the repository; peer IDs, tickets, invitations and long lines are cut
 * with "…", paths start at the folder of the step.
 */
export type CliCode = {
	/** Commands for this terminal (1, 2, …); without it and without `file` the label is "Shell". */
	terminal?: number
	/** A file the step writes or shows, relative to the folder of the step. */
	file?: string
	text: string
}

export type CliStep = { code?: CliCode[]; output?: string }

export type CliGuide = {
	id: string
	steps: CliStep[]
	/** Other guides of the command, by id. */
	related: string[]
	/** The page that explains it in detail, below `/<lang>/`: `start/` or `examples/<slug>/`. */
	more: string
}

const lines = (...l: string[]) => l.join("\n")

export const CLI_GUIDES: CliGuide[] = [
	{
		id: "project",
		steps: [
			{
				code: [{ text: lines("alligator new project my-stack", "cd my-stack") }],
				output: lines(
					"The network “dev” gets a root: it decides later who may call what. Please choose a passphrase for it (at least 12 characters) and keep it safe.",
					"root created (profile pq): …/.alligator/my-stack-dev.root",
					"Project my-stack created, with the network dev for this computer.",
				),
			},
			{
				code: [{ text: "alligator new service greeter --lang go     # or rust, ts" }],
				output: lines("Service greeter created (Go): services/greeter", "settings: networks/dev/greeter", "…"),
			},
			{
				code: [{ terminal: 1, text: "alligator dev" }],
				output: lines(
					"1 service(s): building and starting, again after each change. Stop with Ctrl+C.",
					"greeter | building (Go) …",
					"greeter | go mod tidy …",
					"greeter | New key created, this node has a new peer ID.",
					"greeter | Node bqgamaa… is running. Stop it with Ctrl+C.",
					"greeter | Listening on 127.0.0.1:4100",
					"greeter | Listening on 127.0.0.1:4100 (QUIC)",
				),
			},
			{
				code: [{ terminal: 2, text: "alligator node call greeter.hello Anna --node networks/dev/greeter" }],
				output: '"Hello, Anna!"',
			},
		],
		related: ["allow", "types", "key"],
		more: "start/",
	},
	{
		id: "node",
		steps: [
			{
				code: [{ text: "alligator root init --file my-net.root" }],
				output: lines("root created (profile pq): …/my-net.root", "bqkamaa…"),
			},
			{
				code: [{ text: "alligator node init --listen /ip4/127.0.0.1/tcp/4100 --root my-net.root.id" }],
				output: lines(
					"node created in … (never check in node.seed and app.key)",
					"This made a new network, its appKey is in …/app.key. More nodes join it with the same file (--app-key-file). …",
					"config ok: profile=pq mode=closed roots=1 facts=0 listen=/ip4/127.0.0.1/tcp/4100",
				),
			},
			{
				code: [{ terminal: 1, text: "alligator run node.json" }],
				output: lines("node running: bqgamaa…", "  listening    127.0.0.1:4100", "  local        …", "stop with Ctrl+C"),
			},
			{
				code: [{ terminal: 2, text: "alligator node methods --node node.json" }],
				output: lines(
					"admin.config.get       call    settings from node.json with defaults",
					"admin.config.set       call    change settings; takes effect after restart",
					"admin.groups.ls        call    groups with methods and prefixes",
					"…",
					"admin.status           call    node state",
				),
			},
		],
		related: ["manage", "token", "ticket"],
		more: "examples/first-node/",
	},
	{
		id: "manage",
		steps: [
			{
				code: [{ terminal: 2, text: "alligator node connect node.json" }],
				output: lines(
					"connected (local), target saved: …/admin.target.json",
					"addresses       – (no public one; only LAN or 127.0.0.1)",
					"connections     1",
					"groups          []",
					"metadata-level  1",
					"peer-id         bqgamaa…",
					"profile         pq",
					"reach           unknown",
					"uptime-s        4",
					"version         alligator/2",
				),
			},
			{
				code: [{ terminal: 2, text: lines("alligator node status", "alligator node peers --live", "alligator node log --since 1h") }],
			},
			{
				code: [{ terminal: 2, text: lines("alligator node groups set chat --right hello", "alligator node groups ls") }],
				output: lines("group chat set", "chat: hello"),
			},
			{
				code: [{ terminal: 2, text: lines("alligator node config get", "alligator node config set log.keepDays=90") }],
				output: lines(
					"access           access.datalog",
					"adminRemote      false",
					"…",
					"log              {\"access\":false,\"ipDays\":7,\"keepDays\":30}",
					"…",
					"saved; takes effect after the node restarts",
				),
			},
		],
		related: ["node", "token", "privacy"],
		more: "examples/first-node/",
	},
	{
		id: "token",
		steps: [
			{
				code: [{ terminal: 2, text: "alligator node whoami" }],
				output: lines("identity created: …/admin.seed (never check it in)", "bqgamaa…"),
			},
			{
				code: [{ terminal: 1, text: "alligator token issue <peer-id> --right admin.status --expires 30d --file my-net.root --out anna.token" }],
				output: lines("token for bqgamaa…, valid until 2027-01-26T11:55:15Z, 305 bytes + seal", "written: anna.token"),
			},
			{
				code: [{ terminal: 1, text: "alligator token show anna.token --root my-net.root.id" }],
				output: lines(
					"root     bqkamaa…",
					"size     305 bytes, 1 block(s)",
					"expiry   2027-01-26T11:55:15Z",
					"seal     valid",
					"",
					"block 0 (authority, version 3, revocation-id a32bf3…)",
					"  holder(hex:8180c0…);",
					'  right("admin.status");',
					"  check if time($t), $t < 2027-01-26T11:55:15Z;",
				),
			},
			{
				code: [{ terminal: 2, text: "alligator node status --peer alg1… --token anna.token --app-key-file app.key" }],
				output: lines("addresses       – (no public one; only LAN or 127.0.0.1)", "connections     1", "…", "version         alligator/2"),
			},
			{
				code: [{ terminal: 1, text: lines("alligator token revoke anna.token --file my-net.root --out anna.rev", "alligator node revocations put anna.rev") }],
				output: lines("revocation 1 signed (3540 bytes, valid until 2027-01-26T11:55:15Z): anna.rev", "a32bf3…", "revocation added"),
			},
		],
		related: ["ticket", "invite", "allow", "partner"],
		more: "examples/first-node/",
	},
	{
		id: "partner",
		steps: [
			{
				code: [{ terminal: 2, text: "alligator root init --file partner.root" }],
				output: lines("root created (profile pq): …/partner.root", "bqkamaaj…"),
			},
			{
				code: [{ terminal: 1, text: "alligator partner allow bqkamaaj… --prefix shop. --days 90 --file my-net.root" }],
				output: lines(
					"mandate for bqkamaaj…",
					"  methods: shop.",
					"  valid until 2027-03-29T15:26:59Z, each token of the partner for at most 30 days",
					"  written: partner-2027-03-29.mandate",
				),
			},
			{
				code: [{ terminal: 2, text: "alligator token issue <peer-id> --prefix shop. --mandate partner-2027-03-29.mandate --file partner.root --out anna.token" }],
				output: lines(
					"token for bqgamaao…, valid until 2027-01-28T15:27:00Z, 407 bytes + seal",
					"it counts only at nodes of the issuer of the mandate, not at your own",
					"written: anna.token",
				),
			},
			{
				code: [{ terminal: 3, text: "alligator node call shop.list --peer alg1… --token anna.token --app-key-file app.key" }],
				output: '["apples","pears"]',
			},
			{
				code: [{ terminal: 1, text: "alligator partner ls --file my-net.root" }],
				output: lines("bqkamaaj…", "  methods: shop.", "  valid until 2027-03-29T15:26:59Z"),
			},
			{
				code: [{ terminal: 1, text: lines("alligator partner revoke bqkamaaj… --file my-net.root", "alligator node revocations put revocation-1.rev") }],
				output: lines(
					"revocation 1 signed (3540 bytes, valid until 2027-12-30T15:26:59Z): revocation-1.rev",
					"bqkamaaj… may no longer issue anything. No mandate for it counts any more, not even one that is not in the list (in the list: 1). Its tokens end as soon as a node knows the revocation.",
					"This stays so: for a new start the partner needs a new root",
					"revocation added",
				),
			},
		],
		related: ["token", "ticket"],
		more: "examples/first-node/",
	},
	{
		id: "ticket",
		steps: [
			{
				code: [{ terminal: 1, text: "alligator ticket create node.json --addr /ip4/203.0.113.7/tcp/4100" }],
				output: "alg1…",
			},
			{
				code: [{ terminal: 1, text: "alligator ticket create node.json --qr" }],
			},
			{
				code: [{ terminal: 2, text: "alligator ticket show alg1…" }],
				output: lines("ticket ok: profile=pq addresses=1 static-ek=no chars=134", "peer-id  bqgamaa…", "address  /ip4/203.0.113.7/tcp/4100"),
			},
			{
				code: [{ terminal: 2, text: "alligator node status --peer alg1… --token anna.token --app-key-file app.key" }],
			},
		],
		related: ["token", "invite", "node"],
		more: "examples/first-node/",
	},
	{
		id: "invite",
		steps: [
			{
				code: [{ terminal: 2, text: lines("alligator node groups set chat --right hello", "alligator node config set 'invite.groups=[\"chat\"]'") }],
				output: lines("group chat set", "saved; takes effect after the node restarts"),
			},
			{
				code: [{ terminal: 2, text: "alligator invite create --group chat --net --label laptop" }],
				output: lines(
					"ali1…",
					"alligator://invite/ali1…",
					"invitation 8491f18c921beecc, redeemable until 2026-12-28T11:56:19Z, 217 characters; the code is only in this text, it cannot be fetched again",
					"Pass it on as a QR code from the screen (--qr) or over a messenger with end-to-end encryption, to a server over SSH; not by e-mail or SMS. …",
				),
			},
			{
				code: [{ terminal: 3, text: "alligator node init --invite ali1… --listen /ip4/127.0.0.1/tcp/4101 --dir laptop" }],
				output: lines(
					"node created in …/laptop (never check in node.seed and app.key)",
					"config ok: profile=pq mode=closed roots=0 facts=0 listen=/ip4/127.0.0.1/tcp/4101",
					"node not running: accepting the invitation with the identity from …/laptop/node.json",
					"Connecting to the inviting node bqgamaa… …",
					"invitation accepted; the token is in held/",
					"from            bqgamaa…",
					"groups          chat",
					"expiry          2027-03-27T11:56:20Z",
					"token-ref       d9eb8601d633fdab4811b0b7785a0cbe",
				),
			},
			{
				code: [{ terminal: 2, text: "alligator invite ls" }],
				output: lines(
					"8491f18c921beecc  groups=chat left=0 until=2026-12-28T11:56:19Z valid=90d flags=- anywhere=no label=laptop",
					"  redeemed by bqgamaa… at 2026-12-27T11:56:20Z, token until 2027-03-27T11:56:20Z",
					"1 entries",
				),
			},
		],
		related: ["token", "ticket", "manage"],
		more: "examples/invitations/",
	},
	{
		id: "allow",
		steps: [
			{
				code: [{ terminal: 2, text: "alligator allow guests greeter" }],
				output: lines(
					"guests may now call all methods of greeter (network dev).",
					"token valid until 2027-03-27T11:57:26Z: networks/dev/guests/held",
					"peer ID and address of greeter: under “peers” in networks/dev/guests/node.json",
					"…",
					"to renew: the same command again before it ends, then it is valid for 90 days again.",
					"to take it back: alligator deny guests greeter",
				),
			},
			{
				code: [{ terminal: 2, text: "alligator allow ls" }],
				output: lines(
					"network dev",
					"  guests → greeter   all methods   until 2027-03-27",
					"  rights of the groups (access.datalog):",
					"    greeter   users: greeter.*",
					"    guests    users: guests.*",
				),
			},
			{
				code: [{ terminal: 2, text: "alligator deny guests greeter" }],
				output: lines(
					"guests may no longer call greeter (network dev).",
					"revoked tokens: 1. Copies of them no longer count either.",
					"greeter is running and already knows the revocation.",
					"…",
				),
			},
		],
		related: ["project", "key", "token"],
		more: "examples/several-services/",
	},
	{
		id: "types",
		steps: [
			{
				code: [{ terminal: 1, text: "alligator dev" }],
			},
			{
				code: [
					{ terminal: 2, text: "alligator types networks/dev/greeter --lang ts --prefix greeter. --out web/greeter.ts" },
					{
						file: "web/greeter.ts",
						text: lines(
							"// Code generated by alligator types; DO NOT EDIT.",
							"// Node bqgama…6nyjws, manifest 8eb2d7ec5efffb1ba30604bd312fed04.",
							"// Service greeter, --lang ts --prefix greeter. (alligator dev keeps this file up to date)",
							'import * as alligator from "alligator"',
							"",
							"/** greets */",
							"export async function hello(node: alligator.RunningNode, peer: Peer, arg1: string, options?: Options): Promise<string> {",
							'\treturn $read<string>(await $call(node, peer, "greeter.hello", $args(arg1), options), { t: "str" }, "result")',
							"}",
							"…",
						),
					},
				],
				output: "written: …/web/greeter.ts",
			},
			{
				code: [{ terminal: 2, text: "alligator types networks/dev/greeter --lang ts --prefix greeter. --out web/greeter.ts --check" }],
				output: "up to date: …/web/greeter.ts",
			},
		],
		related: ["project", "allow"],
		more: "examples/methods-typescript/",
	},
	{
		id: "key",
		steps: [
			{
				code: [{ terminal: 2, text: "alligator node key --node networks/dev/greeter" }],
				output: lines("network key: still the first one", "  whoever has the right to renews it, e.g. in the project with “alligator network renew”."),
			},
			{
				code: [{ terminal: 2, text: "alligator network renew" }],
				output: lines(
					"new appKey for the network dev, it applies from 2027-01-03T11:57:27Z. Until then everything goes on with the present one.",
					"After that the present one still opens connections for 90 days, so that those who were off for long come back.",
					"key: networks/dev/renewals.key, with a copy for: greeter, guests. It belongs in the backup, not in Git.",
					"",
					"running services notice it by themselves within 10 seconds, no new start is needed.",
				),
			},
			{
				code: [{ terminal: 2, text: "alligator network renew --exclude guests" }],
				output: lines(
					"new appKey for the network dev, it applies from 2027-01-03T11:58:27Z. …",
					"…",
					"key: networks/dev/renewals.key, with a copy for: greeter. It belongs in the backup, not in Git.",
					"excluded: bqgamaa…",
					"No node that knows of it accepts connections from there any more. The peer can still find the nodes until the switch.",
					"excluded and therefore without a copy: guests",
					"…",
				),
			},
		],
		related: ["allow", "invite", "project"],
		more: "examples/network-key/",
	},
	{
		id: "privacy",
		steps: [
			{
				code: [{ terminal: 2, text: "alligator privacy report" }],
				output: lines(
					"Personal data on the nodes (1): basis for the records of processing activities",
					"(Art. 30 GDPR, Art. 12 Swiss DSG). Not a finished document and not legal advice.",
					"…",
					"node.json",
					"  closed: only peers with a valid token; profile pq",
					"",
					"  Which data",
					"    connections: peer ID and IP address of every peer connected right now",
					"      where: memory",
					"      how long: as long as the connection is open",
					"…",
				),
			},
			{
				code: [{ terminal: 2, text: "alligator node privacy export <peer-id>" }],
				output: '{"log":[[1798372580220,"invite","hex:56c8…",null,"ok 8491f18c921beecc"]],…,"invites":[{"id":"8491f18c921beecc","time":1798372580,"label":"laptop",…}],"peer-id":"bqgamaa…",…}',
			},
			{
				code: [{ terminal: 2, text: "alligator node privacy delete <peer-id>" }],
				output:
					'{"deleted":{"keys":1,"tokens":1,"invites":1,"records":0,"attempts":0},"retained":{"log":1,"from":0,"config":0,"devices":0,"reports":0,"renewals":0,"log-until":1800964580220,"connections":0,"revocations":1}}',
			},
		],
		related: ["manage", "invite"],
		more: "examples/privacy/",
	},
]

export function findCliGuide(id: string): CliGuide | undefined {
	return CLI_GUIDES.find((g) => g.id === id)
}
