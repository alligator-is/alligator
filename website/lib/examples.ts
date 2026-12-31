import { readFileSync } from "node:fs"
import { join } from "node:path"
import { INSTALL_CLI, VERSION } from "./install.ts"
import { type Measurements, NEXT_TO_HTTPS, OVER_QUIC } from "./measurements.ts"

/**
 * The tutorials: what each step runs or writes and what it prints. Their texts, in every language,
 * are in `lib/i18n` (`examples.items`), one entry per step in the same order. Code stays English in
 * every language. Every step was run against the code of the repository; the longer files are in
 * `content/examples/` (`<slug>.<file>.txt`). Peer IDs, tickets and tokens are placeholders.
 */
export type Code = {
	/** Commands for this terminal (1, 2, …); without it and without `file` the label is "Shell". */
	terminal?: number
	/** Only for this shell, when PowerShell and bash need different commands. */
	shell?: "PowerShell" | "bash"
	/** A file to write, relative to the folder of the step. */
	file?: string
	text: string
}

export type Step = { code?: Code[]; output?: string }

/** What a tutorial needs installed. */
export type Need = "cli" | "ts" | "go" | "rust"

/** Where a tutorial stands on the overview, in this order. */
export const GROUPS = ["start", "languages", "more", "run"] as const
export type Group = (typeof GROUPS)[number]

/** Words a tutorial explains where they first come up; their texts are in `lib/i18n` (`examples.terms`). */
export const TERMS = [
	"node",
	"method",
	"root",
	"token",
	"appKey",
	"peerId",
	"ticket",
	"multiaddr",
	"group",
	"invitation",
	"relay",
	"service",
	"network",
	"stream",
	"schema",
	"errorCode",
] as const
export type Term = (typeof TERMS)[number]

/**
 * One arrow of a tutorial's sketch: from side, to side, label (a frame or a name, the same in every
 * language), "both" for a connection both ways; or a break. The sides and the note of each line are
 * in `lib/i18n` (`sides`, `notes`).
 */
export type Line = [from: number, to: number, label: string, both?: "both"] | "break"

export type Example = {
	slug: string
	needs: Need[]
	group: Group
	/** Further tools the tutorial needs, shown on the overview. */
	tools?: string[]
	/** Per place the terms it explains: `intro`, `step-<n>` or `test-<n>`. */
	terms: Record<string, Term[]>
	/** Measurements, shown before everything else; their words are `charts` in `lib/i18n`, `panels` there says what to choose. */
	measured?: Measurements
	sketch: Line[]
	steps: Step[]
	/** Steps that show it works. */
	test: Step[]
	/** Sections of the specification, by number. */
	spec: string[]
	/** Files in the repository to look at. */
	files: string[]
}

/** A file of a tutorial from `content/examples/`. */
export function exampleFile(slug: string, name: string): string {
	return readFileSync(join(process.cwd(), "content", "examples", `${slug}.${name}.txt`), "utf8")
}

const lines = (...l: string[]) => l.join("\n")

/** How to get what a tutorial needs, where that takes a command. */
export const GET: Partial<Record<Need, string>> = { cli: INSTALL_CLI }

/** What a tutorial folder must never check in: keys, tokens and what a node keeps next to node.json. */
export const GITIGNORE = lines("*.seed", "*.root", "*.key", "*.token", "renewals.todo", "audit/", "held/", "revocations/", "roots/", "tokens/", "node_modules/", "target/")

const ROOT_AND_NODE = lines(
	"alligator root init --file my-net.root",
	"alligator node init --listen /ip4/127.0.0.1/tcp/4100 --root my-net.root.id",
)
const ROOT_AND_NODE_OUT = lines(
	"root created (profile pq): …/my-net.root",
	"bq…",
	"node created in … (never check in node.seed and app.key)",
	"This made a new network, its appKey is in …/app.key. …",
	"config ok: profile=pq mode=closed roots=1 facts=0 listen=/ip4/127.0.0.1/tcp/4100",
)
/** A TypeScript service on its own; its settings are in `node/`. */
const TS_SERVICE = (name: string) => `alligator new service ${name} --lang ts`
const TS_SERVICE_OUT = (name: string) =>
	lines(`Service ${name} created (TypeScript): ${name}`, `settings: ${name}/node`, "", "Build and start, again after each change:", `  alligator dev ${name}`, "…")
/** The lines of the program from `alligator new service`. */
const NODE_RUNS = ["New key created, this node has a new peer ID.", "Node <peer-id> is running. Stop it with Ctrl+C."]
const ADDER_CALLS: Step = {
	code: [{ terminal: 2, text: lines("alligator node call add 2 3", "alligator node call div 7 2") }],
	output: lines("5", "3"),
}
const ADDER_ERRORS: Step = {
	code: [
		{
			terminal: 2,
			text: lines(
				"alligator node call div 1 0",
				"alligator node call add 2 x",
				"alligator node call mul 2 3",
			),
		},
	],
	output: lines("error: div: 1000 division by zero", "error: add: 400 args[1]: type", "error: mul: 404 mul – the node does not offer this method (list with “node methods”)"),
}
const ADDER_RENAMED_CALLS = lines("alligator node methods --own", "alligator node call add 2 3")
const ADDER_RENAMED_OUT = lines(
	"add  call    [old, now sum] adds two numbers",
	"div  call    divides a by b",
	"sum  call    adds two numbers",
	"3 functions and streams (whether you may call them is decided by the node)",
	"5",
	"add is old: use sum instead.",
)
/** The sketch of the two methods in Go and Rust. */
const ADDER_SKETCH: Line[] = [
	[0, 1, "CALL add [2, 3]"],
	[1, 0, "DONE 5"],
	[0, 1, "CALL div [1, 0]"],
	[1, 0, "ERROR 1000"],
	[0, 1, 'CALL add [2, "x"]'],
	[1, 0, "ERROR 400"],
]
const BALANCE = "alligator node call work --balance --node a/node.json --node b/node.json --node c/node.json"

export const EXAMPLES: Example[] = [
	{
		slug: "first-node",
		needs: ["cli"],
		group: "start",
		terms: { intro: ["node", "method", "root", "token"], "step-3": ["multiaddr"], "step-6": ["peerId"], "step-8": ["ticket"], "test-2": ["errorCode"] },
		sketch: [
			[0, 1, "my-net.root.id"],
			[0, 2, "my-net.token"],
			[2, 1, "CALL admin.status"],
			[1, 2, "DONE …"],
			[2, 1, "CALL admin.config.get"],
			[1, 2, "ERROR 403"],
		],
		steps: [
			{
				code: [{ terminal: 1, text: lines("mkdir first-node", "cd first-node", "alligator root init --file my-net.root") }],
				output: lines("root created (profile pq): …/first-node/my-net.root", "bq…"),
			},
			{
				code: [{ terminal: 1, text: "alligator node init --listen /ip4/127.0.0.1/tcp/4100 --root my-net.root.id" }],
				output: lines(
					"node created in …/first-node (never check in node.seed and app.key)",
					"This made a new network, its appKey is in …/first-node/app.key. …",
					"config ok: profile=pq mode=closed roots=1 facts=0 listen=/ip4/127.0.0.1/tcp/4100",
				),
			},
			{
				code: [
					{
						file: "node.json",
						text: lines(
							"{",
							'  "v": 1,',
							'  "seed": "node.seed",',
							'  "appKeyFile": "app.key",',
							'  "profile": "pq",',
							'  "listen": ["/ip4/127.0.0.1/tcp/4100"],',
							'  "roots": ["bq…"],',
							'  "mode": "closed",',
							'  "access": "access.datalog"',
							"}",
						),
					},
					{ terminal: 1, text: "alligator node check" },
				],
				output: "config ok: profile=pq mode=closed roots=1 facts=0 listen=/ip4/127.0.0.1/tcp/4100",
			},
			{
				code: [{ terminal: 1, text: "alligator run node.json" }],
				output: lines("node running: <peer-id>", "  listening    127.0.0.1:4100", "  local        \\\\.\\pipe\\alligator-<peer-id>", "stop with Ctrl+C"),
			},
			{
				code: [{ terminal: 2, text: lines("cd first-node", "alligator node status", "alligator node methods") }],
				output: lines(
					"connections     1",
					"peer-id         <peer-id>",
					"profile         pq",
					"uptime-s        7",
					"…",
					"admin.status           call    node state",
					"…",
					"36 functions and streams (whether you may call them is decided by the node)",
				),
			},
			{
				code: [{ terminal: 3, text: lines("mkdir device-b", "cd device-b", "alligator node whoami") }],
				output: lines("identity created: …/device-b/admin.seed (never check it in)", "<device-peer-id>"),
			},
			{
				code: [
					{
						terminal: 2,
						text: "alligator token issue <device-peer-id> --right admin.status --expires 7d --file my-net.root --out ../device-b/my-net.token",
					},
				],
				output: lines("token for <device-peer-id>, valid until …, 335 bytes + seal", "written: ../device-b/my-net.token"),
			},
			{
				code: [
					{ terminal: 2, text: "alligator ticket create node.json" },
					{ terminal: 3, text: "alligator ticket show alg1…" },
				],
				output: lines("ticket ok: profile=pq addresses=1 static-ek=no chars=134", "peer-id  <peer-id>", "address  /ip4/127.0.0.1/tcp/4100"),
			},
		],
		test: [
			{
				code: [{ terminal: 3, text: "alligator node status --peer <peer-id> --addr 127.0.0.1:4100 --token my-net.token --app-key-file ../first-node/app.key" }],
				output: lines("connections     1", "peer-id         <peer-id>", "…"),
			},
			{
				code: [
					{ terminal: 3, text: "alligator node call admin.config.get --peer <peer-id> --addr 127.0.0.1:4100 --token my-net.token --app-key-file ../first-node/app.key" },
					{ terminal: 2, text: "alligator node log --since 1h" },
				],
				output: lines("error: admin.config.get: 403 – not allowed: none of your tokens grants this method", "", "…Z forbidden peer=1b24… admin.config.get", "1 entries"),
			},
		],
		spec: ["11.3", "11.4", "8.10"],
		files: [],
	},
	{
		slug: "methods-rust",
		needs: ["cli", "rust"],
		group: "languages",
		terms: { intro: ["node", "method"], "step-2": ["root"], "step-3": ["schema"], "step-6": ["errorCode"] },
		sketch: ADDER_SKETCH,
		steps: [
			{
				code: [
					{
						terminal: 1,
						text: lines(
							"cargo new adder",
							"cd adder",
							`cargo add alligator-is@${VERSION}`,
							"cargo add tokio --features macros,rt-multi-thread,signal",
							"cargo add serde_json",
						),
					},
				],
			},
			{ code: [{ terminal: 1, text: ROOT_AND_NODE }], output: ROOT_AND_NODE_OUT },
			{
				code: [{ file: "src/main.rs", text: exampleFile("methods-rust", "main.rs") }],
			},
			{ code: [{ terminal: 1, text: "cargo run" }], output: lines("     Running `target/debug/adder`", "peer <peer-id>", "listening on 127.0.0.1:4100") },
			ADDER_CALLS,
			ADDER_ERRORS,
			{
				code: [
					{
						file: "src/main.rs",
						text: lines(
							"use alligator::{Call, ServiceMethod, Value, call_error, handler, renamed_from};",
							"",
							"fn methods() -> Vec<ServiceMethod> {",
							"    let mut all = vec![",
							'        // sum, once add: name "sum", id 10',
							"        // div as before",
							"    ];",
							'    all.push(renamed_from(&all[0], "add", 8));',
							"    all",
							"}",
						),
					},
					{ terminal: 2, text: ADDER_RENAMED_CALLS },
				],
				output: ADDER_RENAMED_OUT,
			},
		],
		test: [
			{
				code: [
					{ file: "src/tests.rs", text: exampleFile("methods-rust", "tests.rs") },
					{ terminal: 2, text: "cargo test -- --nocapture" },
				],
				output: lines(
					"running 2 tests",
					"div: call ended with 1000: division by zero",
					"test tests::add ... ok",
					"add: call ended with 400: args[1]: type",
					"add: call ended with 400: args[1]: missing",
					"mul: call ended with 404: mul",
					"test tests::errors ... ok",
					"test result: ok. 2 passed; 0 failed; …",
				),
			},
		],
		spec: ["6", "6.4", "7.3"],
		files: ["rust/examples/streams.rs"],
	},
	{
		slug: "methods-go",
		needs: ["cli", "go"],
		group: "languages",
		terms: { intro: ["node", "method"], "step-2": ["root"], "step-3": ["schema"], "step-6": ["errorCode"] },
		sketch: ADDER_SKETCH,
		steps: [
			{
				code: [{ terminal: 1, text: lines("mkdir adder", "cd adder", "go mod init example.com/adder", "go get alligator.is/go") }],
				output: lines("go: creating new go.mod: module example.com/adder", "go: added alligator.is/go v0.0.0-…", "…"),
			},
			{ code: [{ terminal: 1, text: ROOT_AND_NODE }], output: ROOT_AND_NODE_OUT },
			{ code: [{ file: "main.go", text: exampleFile("methods-go", "main.go") }] },
			{ code: [{ terminal: 1, text: lines("go mod tidy", "go run .") }], output: lines("peer <peer-id>", "listening on 127.0.0.1:4100") },
			ADDER_CALLS,
			ADDER_ERRORS,
			{
				code: [
					{
						file: "main.go",
						text: lines(
							"func methods() []alligator.ServiceMethod {",
							"\tall := []alligator.ServiceMethod{",
							'\t\t// sum, once add: Name "sum", ID 10',
							"\t\t// div as before",
							"\t}",
							'\treturn append(all, alligator.RenamedFrom(all[0], "add", 8))',
							"}",
						),
					},
					{ terminal: 2, text: ADDER_RENAMED_CALLS },
				],
				output: ADDER_RENAMED_OUT,
			},
		],
		test: [
			{
				code: [
					{ file: "main_test.go", text: exampleFile("methods-go", "main_test.go") },
					{ terminal: 2, text: "go test -v" },
				],
				output: lines(
					"=== RUN   TestAdd",
					"--- PASS: TestAdd (0.02s)",
					"=== RUN   TestErrors",
					"    main_test.go:77: div[1 0]: alligator: call ended with 1000: division by zero",
					"    main_test.go:77: add[2 x]: alligator: call ended with 400: args[1]: type",
					"    main_test.go:77: add[2]: alligator: call ended with 400: args[1]: missing",
					"    main_test.go:77: mul[2 3]: alligator: call ended with 404: mul",
					"--- PASS: TestErrors (0.01s)",
					"PASS",
					"ok  	example.com/adder	2.085s",
				),
			},
		],
		spec: ["6", "6.2", "7.3"],
		files: ["go/examples/streams/main.go", "go/cmd/alligator-node/main.go"],
	},
	{
		slug: "methods-typescript",
		needs: ["cli", "ts"],
		group: "languages",
		terms: { intro: ["method", "schema"], "step-1": ["service", "node"], "step-2": ["stream"], "test-1": ["errorCode"] },
		sketch: [
			[0, 1, 'CALL echo ["hello"]'],
			[1, 0, 'DONE "hello"'],
			[0, 1, "CALL count [5]"],
			[1, 0, "ITEM 1 … ITEM 5"],
			[1, 0, 'DONE "5 counted"'],
			[0, 1, "CALL echo [42]"],
			[1, 0, "ERROR 400"],
		],
		steps: [
			{ code: [{ terminal: 1, text: TS_SERVICE("my-node") }], output: TS_SERVICE_OUT("my-node") },
			{ code: [{ file: "my-node/methods.ts", text: exampleFile("methods-typescript", "methods.ts") }] },
			{
				code: [{ terminal: 1, text: lines("cd my-node", "alligator dev") }],
				output: lines(
					"1 service(s): building and starting, again after each change. Stop with Ctrl+C.",
					...["building (TypeScript) …", "npm install …", ...NODE_RUNS, "Listening on 0.0.0.0:4100"].map((l) => `my-node | ${l}`),
				),
			},
			{
				code: [{ terminal: 2, text: lines("cd my-node", "alligator node connect node", "alligator node methods") }],
				output: lines(
					"connected (local), target saved: …/my-node/admin.target.json",
					"…",
					"count                  source  counts from 1 to n, one item every 200 ms",
					"echo                   call    returns the text it gets",
					"…",
					"40 functions and streams (whether you may call them is decided by the node)",
				),
			},
			{
				code: [{ terminal: 2, text: lines("alligator node call echo hello", "alligator node call count 5") }],
				output: lines('"hello"', "1", "2", "3", "4", "5", '"5 counted"'),
			},
			{
				code: [
					{
						file: "my-node/methods.ts",
						text: lines(
							'import { KIND, renamedFrom, type ServiceMethod } from "alligator"',
							"",
							"export const methods: ServiceMethod[] = [",
							'\t// say, once echo: name "say", id 10',
							"\t// count as before",
							"]",
							'methods.push(renamedFrom(methods[0]!, "echo", 8))',
						),
					},
					{ terminal: 2, text: lines("alligator node methods --own", "alligator node call echo hello") },
				],
				output: lines(
					"count  source  counts from 1 to n, one item every 200 ms",
					"echo   call    [old, now say] returns the text it gets",
					"say    call    returns the text it gets",
					"3 functions and streams (whether you may call them is decided by the node)",
					'"hello"',
					"echo is old: use say instead.",
				),
			},
		],
		test: [
			{
				code: [{ terminal: 2, text: lines("alligator node call echo 42", "alligator node call count 1000") }],
				output: lines("error: echo: 400 args[0]: type", "error: count: 400 args[0]: max"),
			},
			{
				code: [
					{ file: "my-node/methods.test.ts", text: exampleFile("methods-typescript", "methods.test.ts") },
					{ terminal: 2, text: "npm test" },
				],
				output: lines(
					"✔ echo returns its argument",
					"✔ count sends 1 to n, then its result",
					"✔ the schema refuses a number for echo",
					"ℹ tests 3",
					"ℹ pass 3",
					"ℹ fail 0",
				),
			},
		],
		spec: ["6", "7.2", "7.3"],
		files: ["cli/templates/ts/main.ts", "js/examples/streams.ts"],
	},
	{
		slug: "streams",
		needs: ["cli", "ts"],
		group: "more",
		terms: { intro: ["stream"], "step-2": ["service"], "step-9": ["errorCode"] },
		sketch: [
			[0, 1, 'NOTIFY log ["hello without reply"]'],
			[0, 1, "CALL count [5]"],
			[1, 0, "ITEM 1 … ITEM 5"],
			[1, 0, 'DONE "5 counted"'],
			[0, 1, "CALL sum"],
			[0, 1, "ITEM 1 … ITEM 100"],
			[1, 0, "DONE 5050"],
			[0, 1, "CALL upper"],
			[0, 1, 'ITEM "core"'],
			[1, 0, 'ITEM "CORE"'],
			[0, 1, "ERROR 499"],
		],
		steps: [
			{
				code: [{ terminal: 1, text: lines("git clone https://github.com/alligator-is/alligator.git", "cd alligator/js", "npm ci", "node examples/streams.ts") }],
				output: lines(
					"call add(2, 3) = 5",
					"  log: Hello without reply",
					"source count(5): 1 2 3 4 5 → 5 counted",
					"sink sum(1..100) = 5050",
					"duplex upper: ALLIGATOR",
					"duplex upper: CORE",
					"duplex upper: V2",
					"duplex result: 3",
					"after cancel: add(1, 1) = 2",
					"wrong kind: call ended with 400: count is source, not call",
				),
			},
			{ code: [{ terminal: 1, text: TS_SERVICE("streams") }], output: TS_SERVICE_OUT("streams") },
			{ code: [{ file: "streams/methods.ts", text: exampleFile("streams", "methods.ts") }] },
			{ code: [{ terminal: 1, text: lines("cd streams", "alligator run") }], output: lines("building streams (TypeScript) …", "npm install …", ...NODE_RUNS, "Listening on 0.0.0.0:4100") },
			{
				code: [{ terminal: 2, text: lines("cd streams", "alligator node connect node", "alligator node call add 2 3", 'alligator node call log "hello without reply"') }],
				output: lines("connected (local), target saved: …/streams/admin.target.json", "…", "5"),
			},
			{ code: [{ terminal: 2, text: "alligator node call count 5" }], output: lines("1", "2", "3", "4", "5", '"5 counted"') },
			{
				code: [
					{ terminal: 2, shell: "PowerShell", text: "1..100 | alligator node call sum" },
					{ terminal: 2, shell: "bash", text: "seq 1 100 | alligator node call sum" },
				],
				output: "5050",
			},
			{
				code: [
					{ terminal: 2, shell: "PowerShell", text: '"alligator", "core", "v2" | alligator node call upper' },
					{ terminal: 2, shell: "bash", text: "printf 'alligator\\ncore\\nv2\\n' | alligator node call upper" },
				],
				output: lines('"ALLIGATOR"', '"CORE"', '"V2"', "3"),
			},
			{ code: [{ terminal: 2, text: "alligator node call count 100 500" }], output: lines("1", "2", "3", "^C", "error: count: canceled with Ctrl+C (CANCEL 499 sent)") },
			{
				code: [{ terminal: 2, text: lines("alligator node call slow 500", "alligator node call slow 5000") }],
				output: lines('"done"', "error: slow: 504 – no answer in time (timeout)"),
			},
			{
				code: [
					{ file: "streams/credits.ts", text: exampleFile("streams", "credits.ts") },
					{ terminal: 2, text: "node credits.ts" },
				],
				output: lines(
					"read 1, provider has sent 16",
					"…",
					"read 8, provider has sent 16",
					"read 9, provider has sent 24",
					"…",
					"read 17, provider has sent 32",
					"…",
					"read 40, provider has sent 40",
					"40 counted",
				),
			},
		],
		test: [
			{
				code: [
					{
						terminal: 2,
						text: lines(
							"alligator node call add 2 x",
							"alligator node call count",
							"alligator node call nope",
						),
					},
				],
				output: lines("error: add: 400 args[1]: type", "error: count: 400 args[0]: missing", "error: nope: 404 nope – the node does not offer this method (list with “node methods”)"),
			},
		],
		spec: ["6", "6.3", "6.6"],
		files: ["js/examples/streams.ts", "go/examples/streams/main.go", "rust/examples/streams.rs"],
	},
	{
		slug: "invitations",
		needs: ["cli"],
		group: "more",
		terms: { intro: ["invitation"], "step-1": ["group", "service", "root"], "step-4": ["appKey"], "step-6": ["relay"] },
		sketch: [
			[0, 1, "invite create"],
			[0, 2, "ali1…"],
			[2, 1, "node init --invite"],
			[1, 2, "DONE token"],
			[2, 1, 'CALL greeter.hello ["Anna"]'],
			[1, 2, 'DONE "Hello, Anna!"'],
		],
		steps: [
			{
				code: [
					{ file: "networks/dev/greeter/node.json", text: lines("{", "  …", '  "invite": { "groups": ["users"] }', "}") },
					{ file: "networks/dev/greeter/access.datalog", text: lines("…", 'group_prefix("users", "greeter.");') },
				],
			},
			{
				code: [{ terminal: 1, text: lines("cd my-stack", "alligator run greeter") }],
				output: lines("building greeter (Go) …", NODE_RUNS[1]!, "Listening on 127.0.0.1:4100", "Listening on 127.0.0.1:4100 (QUIC)"),
			},
			{
				code: [
					{
						terminal: 2,
						text: lines("cd my-stack", "alligator node connect networks/dev/greeter", "alligator invite create --group users --net --label laptop"),
					},
				],
				output: lines(
					"connected (local), target saved: …/my-stack/admin.target.json",
					"…",
					"ali1…",
					"alligator://invite/ali1…",
					"invitation 8dc2…, redeemable until …; the code is only in this text, it cannot be fetched again",
					"Pass it on as a QR code from the screen (--qr) or over a messenger with end-to-end encryption, …",
				),
			},
			{
				code: [{ terminal: 3, text: "alligator node init --invite ali1… --dir laptop" }],
				output: lines(
					"node created in …/laptop (never check in node.seed and app.key)",
					"…",
					"invitation accepted; the token is in held/",
					"from            <peer-id>",
					"groups          users",
				),
			},
			{
				code: [
					{ terminal: 2, text: "alligator invite create --device --group users --label phone" },
					{ terminal: 3, text: "alligator node init --invite ali1… --device --group users --listen /ip4/127.0.0.1/tcp/4101 --dir phone" },
				],
				output: lines("…", "counter-token sent to the inviting node: it may call your own groups here", "now an own device of the inviting node: the invitation roots are exchanged"),
			},
			{
				code: [
					{ terminal: 3, text: "alligator node init --app-key-file my-stack/networks/dev/app.key --listen /ip4/0.0.0.0/tcp/4200 --root $HOME/.alligator/my-stack-dev.root.id --dir relay" },
					{ file: "relay/node.json", text: lines("{", "  …", '  "relay": { "serve": true, "guests": true }', "}") },
					{ terminal: 3, text: "alligator run relay/node.json" },
				],
				output: "node running: <relay-peer-id>",
			},
			{
				code: [
					{
						terminal: 2,
						text: lines(
							"alligator token issue <peer-id> --prefix node.relay. --file $HOME/.alligator/my-stack-dev.root --out relay.token",
							"alligator node tokens put relay.token",
						),
					},
					{ file: "networks/dev/greeter/node.json", text: lines("{", "  …", '  "relay": { "use": ["/ip4/<public-ip>/tcp/4200/alg-relay/<relay-peer-id>"] }', "}") },
				],
			},
			{
				code: [
					{ terminal: 2, text: "alligator invite create --group users --net --label tablet" },
					{ terminal: 3, text: "alligator node init --invite ali1… --dir tablet" },
				],
				output: lines("…", "invitation accepted; the token is in held/"),
			},
		],
		test: [
			{
				code: [{ terminal: 2, text: "alligator invite ls" }],
				output: lines(
					"…",
					"8dc2…  groups=users left=0 until=… valid=90d flags=- anywhere=no label=laptop",
					"  redeemed by <laptop-peer-id> at …, token until …",
					"2 entries",
				),
			},
			{ code: [{ terminal: 3, text: "alligator node call greeter.hello Anna --peer <peer-id> --addr 127.0.0.1:4100 --as laptop" }], output: '"Hello, Anna!"' },
			{
				code: [
					{ file: "networks/dev/greeter/node.json", text: lines("{", "  …", '  "invite": { "groups": ["users", "readers"] }', "}") },
					{ file: "networks/dev/greeter/access.datalog", text: lines("…", 'group_prefix("users", "greeter.");', 'group_right("readers", "greeter.hello");') },
					{ terminal: 2, text: "alligator invite regroup 8dc2… <laptop-peer-id> --group readers" },
				],
				output: "invitation 8dc2…: <laptop-peer-id> has the groups readers now; 1 revocation entries, effective at once",
			},
			{
				code: [
					{ terminal: 2, text: lines("alligator invite revoke 8dc2…", "alligator invite ls") },
					{ terminal: 3, text: "alligator node call greeter.hello Anna --peer <peer-id> --addr 127.0.0.1:4100 --as laptop" },
				],
				output: lines(
					"invitation 8dc2…: 1 revocation entries, effective at once",
					"…",
					"error: greeter.hello: 502 – connection lost; at the first call usually: not admitted (no valid token for your peer ID, token expired or revoked, root unknown to the node, or a limit of the node)",
				),
			},
		],
		spec: ["2", "8.12"],
		files: [],
	},
	{
		slug: "several-services",
		needs: ["cli", "rust"],
		group: "more",
		terms: { intro: ["service"], "step-2": ["network", "token"], "step-3": ["peerId"] },
		sketch: [
			[0, 1, "allow guests greeter"],
			[0, 1, 'CALL guests.welcome ["Anna"]'],
			[1, 2, 'CALL greeter.hello ["Anna"]'],
			[2, 1, 'DONE "Hello, Anna!"'],
			[1, 0, 'DONE "Hello, Anna! Come in."'],
			[2, 1, 'CALL guests.hello ["Ben"]'],
			[1, 2, "ERROR 403"],
		],
		steps: [
			{
				code: [{ terminal: 1, text: lines("cd my-stack", "alligator new service guests --lang rust") }],
				output: lines("Service guests created (Rust): services/guests", "settings: networks/dev/guests"),
			},
			{
				code: [{ terminal: 1, text: "alligator allow guests greeter" }],
				output: lines(
					"guests may now call all methods of greeter (network dev).",
					"token valid until …: networks/dev/guests/held",
					"peer ID and address of greeter: under “peers” in networks/dev/guests/node.json",
				),
			},
			{ code: [{ file: "networks/dev/guests/node.json", text: lines("{", "  …", '  "peers": {', '    "greeter": "alg1…"', "  }", "}") }] },
			{
				code: [{ file: "services/guests/src/methods.rs", text: exampleFile("several-services", "methods.rs") }],
			},
			{
				code: [{ terminal: 1, text: "alligator dev" }],
				output: lines(
					"greeter | Node <peer-id> is running. Stop it with Ctrl+C.",
					"greeter | Listening on 127.0.0.1:4100",
					"greeter | Listening on 127.0.0.1:4100 (QUIC)",
					"guests  | Node <peer-id> is running. Stop it with Ctrl+C.",
					"guests  | Listening on 127.0.0.1:4101",
					"guests  | Listening on 127.0.0.1:4101 (QUIC)",
				),
			},
			{
				code: [
					{ file: "services/guests/methods.go", text: exampleFile("several-services", "methods.go") },
					{ file: "services/guests/methods.ts", text: exampleFile("several-services", "methods.ts") },
				],
			},
			{
				code: [{ terminal: 2, text: "alligator allow guests greeter" }],
				output: lines("guests may keep calling greeter (network dev).", "new token valid until …: networks/dev/guests/held"),
			},
			{
				code: [{ terminal: 2, text: "alligator allow ls" }],
				output: lines(
					"network dev",
					"  guests → greeter   all methods   until 2027-03-23",
					"  rights of the groups (access.datalog):",
					"    greeter   users: greeter.*",
					"    guests    users: guests.*",
				),
			},
			{
				code: [{ terminal: 1, text: lines("git clone …/my-stack", "cd my-stack", "alligator new network dev") }],
				output: lines("Network dev created: networks/dev", "services in it: greeter, guests", "", "allowed according to project.json, tokens valid until …:", "  guests → greeter"),
			},
			{
				code: [
					{
						terminal: 2,
						text: lines(
							"alligator new network prod",
							"alligator network add guests <peer-id>",
							"alligator network add greeter <peer-id> --addr /ip4/203.0.113.7/tcp/4100",
							"alligator allow guests greeter --network prod",
						),
					},
				],
			},
			{
				code: [
					{
						terminal: 2,
						text: lines("alligator network add greeter <peer-id> --addr /ip4/203.0.113.8/tcp/4100 --also", "alligator allow guests greeter --network prod"),
					},
				],
			},
		],
		test: [
			{ code: [{ terminal: 2, text: "alligator node call guests.welcome Anna --node networks/dev/guests" }], output: '"Hello, Anna! Come in."' },
			{
				code: [
					{
						terminal: 2,
						text: lines(
							"alligator node call greeter.hello Ben --as networks/dev/guests --peer <peer-id> --addr 127.0.0.1:4100",
							"alligator node call admin.status --as networks/dev/guests --peer <peer-id> --addr 127.0.0.1:4100",
						),
					},
				],
				output: lines('"Hello, Ben!"', "error: admin.status: 403 – not allowed: none of your tokens grants this method"),
			},
			{
				code: [{ terminal: 2, text: "alligator node call guests.hello Ben --as networks/dev/greeter --peer <peer-id> --addr 127.0.0.1:4101" }],
				output: "error: guests.hello: 403 – not allowed: none of your tokens grants this method",
			},
			{
				code: [
					{
						terminal: 2,
						text: lines("alligator deny guests greeter", "alligator node call guests.welcome Anna --node networks/dev/guests"),
					},
				],
				output: lines(
					"guests may no longer call greeter (network dev).",
					"revoked tokens: 2. Copies of them no longer count either.",
					"greeter is running and already knows the revocation.",
					"…",
					"error: guests.welcome: 403 – not allowed: none of your tokens grants this method",
				),
			},
		],
		spec: ["11", "11.4", "12.1"],
		files: ["interop/new-allow.ts"],
	},
	{
		slug: "docker",
		needs: ["cli"],
		group: "run",
		tools: ["Docker"],
		terms: { intro: ["service"], "step-1": ["network", "root"], "step-3": ["peerId"], "step-5": ["token"] },
		sketch: [
			[0, 1, "greeter.token"],
			[1, 2, 'CALL greeter.hello ["Anna"]'],
			[2, 1, 'DONE "Hello, Anna!"'],
			[1, 2, "CALL admin.status"],
			[2, 1, "ERROR 403"],
		],
		steps: [
			{
				code: [{ terminal: 1, text: lines("cd my-stack", "alligator new network prod") }],
				output: lines(
					"root created (profile pq): …/.alligator/my-stack-prod.root",
					"Network prod created: networks/prod",
					"services in it: greeter",
					"",
					"Please back up both together, they are not in Git:",
					"  networks/prod/app.key   the appKey: without it no new node finds the others",
					"  …/.alligator/my-stack-prod.root   the root: without it nobody can grant rights any more",
				),
			},
			{ code: [{ terminal: 1, text: "docker build -t greeter services/greeter" }] },
			{
				code: [
					{
						terminal: 1,
						text: lines("docker run -d --name greeter -p 4100:4100 -p 4100:4100/udp -v ./networks/prod/greeter:/node greeter", "docker logs greeter"),
					},
				],
				output: lines("New key created, this node has a new peer ID.", "Node <peer-id> is running. Stop it with Ctrl+C.", "Listening on 0.0.0.0:4100", "Listening on 0.0.0.0:4100 (QUIC)"),
			},
			{
				code: [{ terminal: 2, text: lines("mkdir caller", "cd caller", "alligator node whoami") }],
				output: lines("identity created: …/caller/admin.seed (never check it in)", "<caller-peer-id>"),
			},
			{
				code: [
					{
						terminal: 1,
						text: "alligator token issue <caller-peer-id> --prefix greeter. --file $HOME/.alligator/my-stack-prod.root --out greeter.token",
					},
				],
				output: lines("token for <caller-peer-id>, valid until …, 316 bytes + seal", "written: greeter.token"),
			},
			{
				code: [
					{
						terminal: 2,
						text: "alligator node connect <peer-id> --addr 127.0.0.1:4100 --token greeter.token --app-key-file app.key",
					},
				],
				output: lines(
					"connected (network), target saved: …/caller/admin.target.json",
					"You may not read the state of the node (admin.status). “node methods” shows its methods, “node call” calls them.",
				),
			},
			{
				code: [
					{
						file: "compose.yaml",
						text: lines(
							"services:",
							"  greeter:",
							"    build: services/greeter",
							'    ports: ["4100:4100", "4100:4100/udp"]',
							'    volumes: ["./networks/prod/greeter:/node"]',
							"    restart: unless-stopped",
						),
					},
					{ terminal: 1, text: lines("docker rm -f greeter", "docker compose up -d --build") },
				],
			},
			{},
		],
		test: [
			{ code: [{ terminal: 2, text: lines("alligator node call greeter.hello Anna", "alligator node call admin.status") }], output: lines('"Hello, Anna!"', "error: admin.status: 403 – not allowed: none of your tokens grants this method") },
			{
				code: [{ terminal: 1, text: lines("docker compose restart", "docker compose logs --tail 3") }],
				output: lines("greeter-1  | Node <peer-id> is running. Stop it with Ctrl+C.", "greeter-1  | Listening on 0.0.0.0:4100", "greeter-1  | Listening on 0.0.0.0:4100 (QUIC)"),
			},
			{ code: [{ terminal: 1, text: "docker compose down" }] },
		],
		spec: ["8.10", "11.4"],
		files: ["cli/templates/go/Dockerfile", "cli/templates/rust/Dockerfile"],
	},
	{
		slug: "kubernetes",
		needs: ["cli"],
		group: "run",
		tools: ["Docker", "Kubernetes"],
		terms: { intro: ["node", "peerId"] },
		sketch: [
			[0, 2, 'CALL greeter.hello ["Anna"]'],
			[2, 0, 'DONE "Hello, Anna!"'],
			"break",
			[0, 3, 'CALL greeter.hello ["Ben"]'],
			[3, 0, 'DONE "Hello, Ben!"'],
		],
		steps: [
			{
				code: [
					{
						file: "networks/prod/greeter/node.json",
						text: lines("{", "  …", '  "access": "access.datalog",', '  "limits": { "connectionsPerIp": 1024, "keyFetchesPerIp": 1000, "handshakeRate": 200, "closeWaitS": 30 },', "  …", "}"),
					},
				],
			},
			{ code: [{ terminal: 1, text: lines("cd my-stack", "docker build -t greeter:1 services/greeter") }] },
			{
				code: [{ terminal: 1, text: lines("kubectl create secret generic greeter --from-file=networks/prod/greeter", "kubectl create secret generic greeter-revocations") }],
				output: lines("secret/greeter created", "secret/greeter-revocations created"),
			},
			{ code: [{ file: "greeter.yaml", text: exampleFile("kubernetes", "greeter.yaml") }] },
			{
				code: [{ terminal: 1, text: lines("kubectl apply -f greeter.yaml", "kubectl rollout status deployment/greeter", "kubectl get service greeter") }],
				output: lines(
					"deployment.apps/greeter created",
					"service/greeter created",
					'deployment "greeter" successfully rolled out',
					"NAME      TYPE           CLUSTER-IP     EXTERNAL-IP   PORT(S)          AGE",
					"greeter   LoadBalancer   10.96.254.76   203.0.113.7   4100:30550/TCP   4s",
				),
			},
			{
				code: [
					{ file: "autoscale.yaml", text: exampleFile("kubernetes", "autoscale.yaml") },
					{ terminal: 1, text: "kubectl apply -f autoscale.yaml" },
				],
				output: "horizontalpodautoscaler.autoscaling/greeter created",
			},
			{
				code: [
					{
						terminal: 1,
						text: lines("docker build -t greeter:2 services/greeter", "kubectl set image deployment/greeter greeter=greeter:2 settings=greeter:2"),
					},
				],
				output: "deployment.apps/greeter image updated",
			},
			{
				code: [
					{
						terminal: 1,
						text: lines(
							"alligator token revoke lost.token --file $HOME/.alligator/my-stack-prod.root --node networks/prod/greeter",
							"kubectl create secret generic greeter-revocations --from-file=networks/prod/greeter/revocations --dry-run=client -o yaml | kubectl replace -f -",
							"kubectl rollout restart deployment/greeter",
						),
					},
				],
				output: lines(
					"revocations written to …/networks/prod/greeter/revocations. The node reads them when it starts next; if it is running now, start it again.",
					"<revocation-id>",
					"secret/greeter-revocations replaced",
					"deployment.apps/greeter restarted",
				),
			},
			{
				code: [
					{
						file: "networks/prod/greeter/node.json",
						text: lines("{", "  …", '  "access": "access.datalog",', '  "dht": { "scope": "lan", "bootstrap": ["/dns/greeter-peers/udp/4100"] },', "  …", "}"),
					},
					{ file: "peers.yaml", text: exampleFile("kubernetes", "peers.yaml") },
				],
			},
			{
				code: [
					{
						terminal: 1,
						text: lines(
							"kubectl create secret generic greeter-peers --from-file=networks/prod/greeter/node.json --from-file=networks/prod/greeter/app.key --from-file=networks/prod/greeter/access.datalog",
							"kubectl apply -f peers.yaml",
							"kubectl rollout status statefulset/greeter-peers",
							"kubectl logs greeter-peers-0",
						),
					},
				],
				output: lines(
					"secret/greeter-peers created",
					"service/greeter-peers created",
					"statefulset.apps/greeter-peers created",
					"partitioned roll out complete: 3 new pods have been updated...",
					"New key created, this node has a new peer ID.",
					"Node <peer-id> is running. Stop it with Ctrl+C.",
					"Listening on 0.0.0.0:4100",
					"Listening on 0.0.0.0:4100 (QUIC)",
				),
			},
			{},
		],
		test: [
			{
				code: [
					{
						terminal: 2,
						text: lines(
							"cd caller",
							"alligator node connect <peer-id> --addr 203.0.113.7:4100 --token greeter.token --app-key-file app.key",
							"alligator node call greeter.hello Anna",
						),
					},
				],
				output: '"Hello, Anna!"',
			},
			{
				code: [{ terminal: 1, text: lines("kubectl scale deployment greeter --replicas 4", "kubectl get pods") }],
				output: lines(
					"NAME                       READY   STATUS    RESTARTS   AGE",
					"greeter-5ffc5697cc-9vss2   1/1     Running   0          9s",
					"greeter-5ffc5697cc-jjrl5   1/1     Running   0          2m",
					"greeter-5ffc5697cc-sxzwd   1/1     Running   0          9s",
					"greeter-5ffc5697cc-tqvw5   1/1     Running   0          2m",
				),
			},
			{ code: [{ terminal: 1, text: lines("kubectl delete -f autoscale.yaml -f greeter.yaml", "kubectl delete secret greeter greeter-revocations --ignore-not-found") }] },
			{ code: [{ terminal: 1, text: lines("kubectl delete -f peers.yaml", "kubectl delete secret greeter-peers greeter-revocations --ignore-not-found", "kubectl delete pvc -l app=greeter-peers") }] },
		],
		spec: ["2", "9.2", "11.4", "12.5"],
		files: ["cli/templates/go/Dockerfile", "interop/k8s-dht.ts"],
	},
	{
		slug: "privacy",
		needs: ["cli"],
		group: "run",
		terms: { intro: ["node", "peerId"], "test-1": ["token", "errorCode"] },
		sketch: [
			[0, 1, "CALL admin.config.set"],
			[0, 1, "CALL admin.privacy.export"],
			[1, 0, "DONE …"],
			[0, 1, "CALL admin.privacy.delete"],
			"break",
			[2, 1, "CALL admin.config.set"],
			[1, 2, "ERROR 403"],
		],
		steps: [
			{
				code: [{ terminal: 2, text: lines("cd first-node", "alligator node log --since 30d") }],
				output: lines("…Z forbidden peer=8756… admin.config.get", "1 entries"),
			},
			{
				code: [
					{ terminal: 2, text: "alligator node config set log.keepDays=90 log.ipDays=7" },
					{ terminal: 1, text: "alligator run node.json" },
				],
				output: "saved; takes effect after the node restarts",
			},
			{
				code: [{ terminal: 2, text: "alligator node privacy export <device-peer-id>" }],
				output: '{"log":[[1798161516287,"forbidden","hex:8756…",null,"admin.config.get"]],"from":[],"keys":["hex:2578…"],…,"tokens":[["hex:128a…",…]],…,"peer-id":"<device-peer-id>",…,"log-total":1,…}',
			},
			{
				code: [{ terminal: 2, text: "alligator node privacy delete <device-peer-id>" }],
				output: '{"deleted":{"keys":1,"tokens":1,…},"retained":{"log":1,…,"log-until":1805937516287,…,"revocations":0}}',
			},
			{
				code: [
					{ terminal: 2, text: "alligator node config set log.access=true" },
					{ terminal: 1, text: "alligator run node.json" },
					{ terminal: 3, text: "alligator node status --peer <peer-id> --addr 127.0.0.1:4100 --token my-net.token --app-key-file ../first-node/app.key" },
					{ terminal: 2, text: "alligator node log --since 1h" },
				],
				output: lines("…", "…Z open peer=8756… ip=127.0.0.1 in", "…Z call peer=8756… admin.status", "…Z open peer=fe25… local", "…Z call peer=fe25… admin.log"),
			},
			{
				code: [{ terminal: 2, text: "alligator privacy report" }],
				output: lines(
					"Personal data on the nodes (1): basis for the records of processing activities",
					"…",
					"Only you know this, please fill in:",
					"  …",
					"  Purpose, what the nodes are for: …",
					"  …",
					"",
					"node.json",
					"  closed: only peers with a valid token; profile pq",
					"",
					"  Which data",
					"    …",
					"    accesses in the audit log: who connected when and who called which method when, …",
					"      where: audit/access/",
					"      how long: 90 days; whole IP addresses: 7 days, then truncated",
					"    …",
					"",
					"  To whom",
					"    connected peers: see the peer ID and IP address of this node and what your methods answer",
					"    …",
				),
			},
		],
		test: [
			{
				code: [
					{
						terminal: 2,
						text: lines(
							"alligator node config set adminRemote=true",
							"alligator token issue <device-peer-id> --right admin.config.set --expires 1h --file my-net.root --out ../device-b/admin.token",
						),
					},
					{ terminal: 1, text: "alligator run node.json" },
					{
						terminal: 3,
						text: lines("cd device-b", "alligator node config set log.keepDays=1 --peer <peer-id> --addr 127.0.0.1:4100 --token admin.token --app-key-file ../first-node/app.key"),
					},
				],
				output: 'error: admin.config.set: 403 "log" can only be changed at the node itself: run this on the computer of the node, with --node <node.json>',
			},
			{
				code: [{ terminal: 2, text: lines("alligator node log --since 1h", "alligator node config set adminRemote=false") }],
				output: lines("…", "…Z forbidden peer=8756… admin.config.set", "… entries", "saved; takes effect after the node restarts"),
			},
		],
		spec: ["9.3", "13"],
		files: [],
	},
	{
		slug: "performance",
		needs: ["ts"],
		group: "run",
		terms: { intro: ["node", "stream"] },
		measured: NEXT_TO_HTTPS,
		sketch: [[0, 1, "CALL echo"], [1, 0, "DONE …"], "break", [0, 2, "POST /echo"], [2, 0, "200 …"]],
		steps: [
			{ code: [{ terminal: 1, text: lines("git clone https://github.com/alligator-is/alligator.git", "cd alligator", "npm ci --prefix js", "node interop/load.ts --only rust,go,ts,https") }] },
			{ code: [{ terminal: 1, text: "node interop/load.ts --only go,https --what many" }] },
		],
		test: [{ code: [{ terminal: 1, text: "node interop/load.ts --only rust,go,ts,https --quick" }] }],
		spec: ["5"],
		files: ["interop/load.ts"],
	},
	{
		slug: "load-balancing",
		needs: ["cli", "ts"],
		group: "more",
		terms: { intro: ["node", "group"], "step-1": ["service", "root"], "step-2": ["appKey"], "step-9": ["token"] },
		sketch: [
			[0, 1, "CALL work"],
			[1, 0, 'DONE "answered by a"'],
			[0, 3, "CALL work"],
			[3, 0, 'DONE "answered by c"'],
			"break",
			[0, 2, "CALL work"],
			[2, 0, 'DONE "answered by b"'],
		],
		steps: [
			{ code: [{ terminal: 1, text: lines(TS_SERVICE("lb"), "cd lb", "npm install", "alligator root init --file my-net.root") }] },
			{
				code: [
					{
						terminal: 1,
						text: lines(
							"alligator node init --listen /ip4/127.0.0.1/tcp/4101 --root my-net.root.id --dir a",
							"alligator node init --app-key-file a/app.key --listen /ip4/127.0.0.1/tcp/4102 --root my-net.root.id --dir b",
							"alligator node init --app-key-file a/app.key --listen /ip4/127.0.0.1/tcp/4103 --root my-net.root.id --dir c",
						),
					},
				],
			},
			{ code: [{ file: "a/node.json", text: lines("{", "  …", '  "access": "access.datalog",', '  "load": true', "}") }] },
			{ code: [{ file: "methods.ts", text: exampleFile("load-balancing", "methods.ts") }] },
			{
				code: [
					{ terminal: 1, text: "node main.ts a/node.json" },
					{ terminal: 2, text: lines("cd lb", "node main.ts b/node.json") },
					{ terminal: 3, text: lines("cd lb", "node main.ts c/node.json") },
				],
				output: lines(...NODE_RUNS, "Listening on 127.0.0.1:4101"),
			},
			{
				code: [{ terminal: 4, text: lines("cd lb", `${BALANCE} --candidates`) }],
				output: lines(
					"peer           tier  cost  f     open/max  cpu  ram   net  groups",
					"<peer-a>       0     89    0.60  0/64      60   3136  –    –",
					"<peer-b>       0     91    0.60  0/64      60   3136  –    –",
					"<peer-c>       0     93    0.60  0/64      60   3136  –    –",
				),
			},
			{
				code: [
					{
						terminal: 4,
						text: lines(`${BALANCE} --repeat 6`, `${BALANCE} --mode roundRobin --repeat 3`, `${BALANCE} --mode key --key customer-17 --repeat 3`),
					},
				],
				output: lines(
					...["a", "b", "a", "b", "b", "a"].map((n) => `"answered by ${n}"`),
					"",
					...["b", "c", "a"].map((n) => `"answered by ${n}"`),
					"",
					...["b", "b", "b"].map((n) => `"answered by ${n}"`),
				),
			},
			{
				code: [{ terminal: 4, text: `${BALANCE} --needs '{"must":{"gpu":{"vram":8192}}}'` }],
				output: "error: work: 503 no provider for work fits",
			},
			{
				code: [
					{
						terminal: 4,
						text: lines(
							"alligator node status --node a/node.json",
							"alligator token issue <peer-a> --group zone:ch --file my-net.root --out a-zone.token",
							"alligator token issue <peer-b> --group zone:ch --file my-net.root --out b-zone.token",
							"alligator token issue <peer-c> --group zone:de --file my-net.root --out c-zone.token",
							"alligator node tokens put a-zone.token --node a/node.json",
							"alligator node tokens put b-zone.token --node b/node.json",
							"alligator node tokens put c-zone.token --node c/node.json",
							`${BALANCE} --group zone:de --repeat 3`,
						),
					},
				],
				output: lines('"answered by c"', '"answered by c"', '"answered by c"'),
			},
		],
		test: [
			{
				code: [{ terminal: 4, text: `${BALANCE} --repeat 4` }],
				output: lines(
					"a/node.json: not reachable, left out (…)",
					'"answered by c"',
					'"answered by b"',
					"…",
				),
			},
		],
		spec: ["12.5", "11.4", "8.4"],
		files: [],
	},
	{
		slug: "port-forwarding",
		needs: ["cli"],
		group: "more",
		terms: { intro: ["node", "token"], "step-1": ["root"] },
		sketch: [
			[0, 1, "ssh -p 2222", "both"],
			[1, 2, 'CALL node.forward.open ["ssh"]'],
			[2, 3, "127.0.0.1:22", "both"],
			[1, 2, "ITEM …", "both"],
			"break",
			[1, 2, 'CALL node.forward.open ["web"]'],
			[2, 1, "ERROR 403"],
		],
		steps: [
			{
				code: [
					{ file: "first-node/node.json", text: lines("{", "  …", '  "forward": { "ssh": "127.0.0.1:22" },', "  …", "}") },
					{ terminal: 1, text: lines("alligator node check", "alligator run node.json") },
				],
				output: lines(
					"config ok: profile=pq mode=closed roots=1 facts=0 listen=/ip4/127.0.0.1/tcp/4100",
					"note: port forwarding to ssh. The target sees only this node, often as 127.0.0.1. If it asks for no login from there, only the token protects it.",
					"node running: <peer-id>",
					"…",
				),
			},
			{
				code: [
					{
						terminal: 2,
						text: lines("cd first-node", "alligator token issue <device-peer-id> --forward ssh --expires 30d --file my-net.root --out ../device-b/ssh.token"),
					},
				],
				output: lines("token for <device-peer-id>, valid until …, 360 bytes + seal", "written: ../device-b/ssh.token"),
			},
			{
				code: [
					{
						terminal: 3,
						text: lines("cd device-b", "alligator node connect <peer-id> --addr 127.0.0.1:4100 --token ssh.token --app-key-file ../first-node/app.key"),
					},
				],
				output: lines(
					"connected (network), target saved: …/device-b/admin.target.json",
					"You may not read the state of the node (admin.status). “node methods” shows its methods, “node call” calls them.",
				),
			},
			{
				code: [
					{ terminal: 3, text: "alligator node forward ssh --listen 2222" },
					{ terminal: 4, text: "ssh -p 2222 <user>@127.0.0.1" },
				],
				output: "127.0.0.1:2222 now leads to “ssh”. Stop it with Ctrl+C.",
			},
			{
				code: [
					{ file: "~/.ssh/config", text: lines("Host home", "  User <user>", "  ProxyCommand alligator node forward ssh --stdio --dir <path>/device-b") },
					{ terminal: 4, text: "ssh home" },
				],
			},
		],
		test: [
			{
				code: [{ terminal: 4, text: lines("cd device-b", "alligator node forward web --stdio") }],
				output: "error: node.forward.open: 403 – not allowed: none of your tokens grants this method",
			},
			{
				code: [{ terminal: 2, text: lines("alligator token revoke ../device-b/ssh.token --file my-net.root --out ssh.rev", "alligator node revocations put ssh.rev") }],
				output: lines("revocation 1 signed (3540 bytes, valid until …): ssh.rev", "…", "revocation added"),
			},
		],
		spec: ["12.6", "8.6"],
		files: [],
	},
	{
		slug: "quic",
		needs: ["cli"],
		group: "more",
		terms: { intro: ["node"], "step-1": ["multiaddr"], "step-2": ["ticket"] },
		measured: OVER_QUIC,
		sketch: [
			[0, 1, "UDP 4100, QUIC", "both"],
			[0, 1, "CALL admin.status"],
			[1, 0, "DONE …"],
			"break",
			[0, 1, "UDP 4199"],
			[0, 1, "TCP 4100", "both"],
			[0, 1, "CALL admin.status"],
			[1, 0, "DONE …"],
		],
		steps: [
			{
				code: [
					{ file: "first-node/node.json", text: lines("{", "  …", '  "listen": ["/ip4/127.0.0.1/tcp/4100", "/ip4/127.0.0.1/udp/4100/quic-v1"],', "  …", "}") },
					{ terminal: 1, text: lines("alligator node check", "alligator run node.json") },
				],
				output: lines(
					"config ok: profile=pq mode=closed roots=1 facts=0 listen=/ip4/127.0.0.1/tcp/4100,/ip4/127.0.0.1/udp/4100/quic-v1",
					"node running: <peer-id>",
					"  listening    127.0.0.1:4100",
					"  listening    127.0.0.1:4100 (QUIC)",
					"…",
				),
			},
			{
				code: [
					{ terminal: 2, text: lines("cd first-node", "alligator ticket create node.json") },
					{ terminal: 3, text: lines("cd device-b", "alligator ticket show alg1…") },
				],
				output: lines("ticket ok: profile=pq addresses=2 static-ek=no chars=153", "peer-id  <peer-id>", "address  /ip4/127.0.0.1/tcp/4100", "address  /ip4/127.0.0.1/udp/4100/quic-v1"),
			},
			{
				code: [{ terminal: 2, text: "alligator node peers --live" }],
				output: "<peer-id> in local since=…Z open=1 over=local",
			},
			{
				code: [{ terminal: 3, text: "alligator node status --peer alg1… --token my-net.token --app-key-file ../first-node/app.key" }],
				output: lines("connections     2", "peer-id         <peer-id>", "…", "", "<device-peer-id> in 127.0.0.1:60399 since=…Z open=0 over=quic", "<device-peer-id> in 127.0.0.1:60399 since=…Z open=0 over=quic end=…Z"),
			},
			{
				code: [
					{ file: "first-node/node.json", text: lines("{", "  …", '  "listen": ["/ip4/0.0.0.0/tcp/4100", "/ip4/0.0.0.0/udp/4100/quic-v1"],', "  …", "}") },
					{ terminal: 1, text: "alligator node check" },
				],
				output: "config ok: profile=pq mode=closed roots=1 facts=0 listen=/ip4/0.0.0.0/tcp/4100,/ip4/0.0.0.0/udp/4100/quic-v1",
			},
			{
				code: [
					{ file: "main.rs", text: 'describe: Some(json_to_value(&json!({ "desc": "where the players are", "delivery": "fast" }))),' },
					{ file: "main.go", text: 'Describe: map[string]any{"desc": "where the players are", "delivery": "fast"},' },
					{ file: "methods.ts", text: 'describe: { desc: "where the players are", delivery: "fast" },' },
					{ terminal: 2, text: "alligator node methods --own" },
				],
				output: "positions  source fast  where the players are",
			},
			{
				code: [
					{ file: "main.rs", text: 'describe: Some(json_to_value(&json!({ "desc": "a picture in pieces", "delivery": "fast", "queue": 32, "ordered": false }))),' },
					{ file: "main.go", text: 'Describe: map[string]any{"desc": "a picture in pieces", "delivery": "fast", "queue": 32, "ordered": false},' },
					{ file: "methods.ts", text: 'describe: { desc: "a picture in pieces", delivery: "fast", queue: 32, ordered: false },' },
					{ terminal: 2, text: "alligator node methods --own" },
				],
				output: "picture  source fast queue 32 unordered  a picture in pieces",
			},
			{
				code: [
					{ file: "main.rs", text: lines("output_pace(&output, Duration::from_millis(50)); // stream_pace for a caller", "…", "if output_line(&output).slow { /* send less */ }") },
					{ file: "main.go", text: lines("alligator.StreamPace(call.Stream, 50*time.Millisecond)", "…", "if alligator.StreamLine(call.Stream).Slow { /* send less */ }") },
					{ file: "methods.ts", text: lines("streamPace(call.stream!, 50);", "…", "if (streamLine(call.stream!).slow) { /* send less */ }") },
				],
			},
		],
		test: [
			{
				code: [
					{
						terminal: 3,
						text: "alligator node status --peer <peer-id> --addr /ip4/127.0.0.1/tcp/4100,/ip4/127.0.0.1/udp/4199/quic-v1 --token my-net.token --app-key-file ../first-node/app.key",
					},
				],
				output: lines("connections     2", "peer-id         <peer-id>", "…", "", "<device-peer-id> in 127.0.0.1:54810 since=…Z open=0 over=tcp"),
			},
		],
		spec: ["3.2", "5.6", "5.7", "12.1"],
		files: ["interop/load-net.ts"],
	},
	{
		slug: "network-key",
		needs: ["cli"],
		group: "more",
		terms: { intro: ["appKey", "token"], "step-3": ["peerId"], "step-5": ["root"] },
		sketch: [
			[0, 1, "network renew"],
			[2, 1, "CALL node.key.sync"],
			[1, 2, "ITEM …"],
			"break",
			[0, 1, "network renew --exclude guests"],
			[2, 1, "…"],
		],
		steps: [
			{
				code: [{ terminal: 2, text: lines("cd my-stack", "alligator node key --node networks/dev/greeter") }],
				output: lines("network key: still the first one", "  whoever has the right to renews it, e.g. in the project with “alligator network renew”."),
			},
			{
				code: [{ terminal: 2, text: "alligator network renew" }],
				output: lines(
					"new appKey for the network dev, it applies from 2027-01-01T18:16:12Z. Until then everything goes on with the present one.",
					"After that the present one still opens connections for 90 days, so that those who were off for long come back.",
					"key: networks/dev/renewals.key, with a copy for: greeter, guests. It belongs in the backup, not in Git.",
					"",
					"running services notice it by themselves within 10 seconds, no new start is needed.",
				),
			},
			{
				code: [{ terminal: 2, text: "alligator network renew --exclude guests" }],
				output: lines(
					"new appKey for the network dev, it applies from 2027-01-01T18:16:25Z. Until then everything goes on with the present one.",
					"After that the present one still opens connections for 90 days, so that those who were off for long come back.",
					"key: networks/dev/renewals.key, with a copy for: greeter. It belongs in the backup, not in Git.",
					"excluded: <peer-id>",
					"No node that knows of it accepts connections from there any more. The peer can still find the nodes until the switch.",
					"excluded and therefore without a copy: guests",
					"",
					"running services notice it by themselves within 10 seconds, no new start is needed.",
				),
			},
			{
				code: [{ terminal: 2, text: lines("alligator network renew --network prod --exclude <peer-id>", "scp networks/prod/greeter/renewals.key <user>@203.0.113.7:greeter/") }],
				output: lines(
					"new appKey for the network prod, it applies from 2027-01-01T18:18:47Z. Until then everything goes on with the present one.",
					"After that the present one still opens connections for 90 days, so that those who were off for long come back.",
					"key: networks/prod/renewals.key, with a copy for: greeter, guests. It belongs in the backup, not in Git.",
					"excluded: <peer-id>",
					"No node that knows of it accepts connections from there any more. The peer can still find the nodes until the switch.",
					"",
					"copy to one server that is connected to the others: renewals.key from the folder of the service in networks/prod, there next to node.json. A running node notices it by itself within 10 seconds and passes the new key on to the others.",
					"Whoever was not connected to any of them by 2027-01-01T18:18:47Z needs the file, too.",
				),
			},
			{
				code: [
					{
						terminal: 2,
						text: lines("alligator node key --exclude <peer-id> --node <path>/my-node", "alligator invite lost <peer-id> --node <path>/my-node"),
					},
				],
				output: lines(
					"new network key, it applies from 2027-01-01T18:17:38Z. It goes by itself to everybody who may have it.",
					"network key: still the first one",
					"  the new one applies from 2027-01-01T18:17:38Z",
					"  this node can renew it: alligator node key --renew, --exclude <peer-id>, --readmit <peer-id>",
					"  excluded since 2026-12-25T18:17:38Z: <peer-id>",
					"",
					"<peer-id> reported lost: 1 revocation entries",
					"  the network gets a new key that applies in one hour. After that the device no longer finds anybody.",
				),
			},
		],
		test: [
			{
				code: [{ terminal: 2, text: "alligator node call greeter.hello Ben --as networks/dev/guests --peer <peer-id> --addr 127.0.0.1:4100" }],
				output: "error: connection to 127.0.0.1:4100 failed: Handshake. Check: peer ID, app key and profile",
			},
			{
				code: [{ terminal: 2, text: lines("alligator network renew --readmit guests", "alligator node key --node networks/dev/greeter") }],
				output: lines(
					"new appKey for the network dev, it applies from 2027-01-01T18:16:41Z. Until then everything goes on with the present one.",
					"After that the present one still opens connections for 90 days, so that those who were off for long come back.",
					"key: networks/dev/renewals.key, with a copy for: greeter, guests. It belongs in the backup, not in Git.",
					"readmitted: <peer-id>",
					"",
					"running services notice it by themselves within 10 seconds, no new start is needed.",
					"network key: still the first one",
					"  the new one applies from 2027-01-01T18:16:12Z",
					"  whoever has the right to renews it, e.g. in the project with “alligator network renew”.",
				),
			},
		],
		spec: ["2.6", "11.4"],
		files: ["interop/keys.ts"],
	},
	{
		slug: "browser",
		needs: ["cli", "ts"],
		group: "more",
		terms: { intro: ["ticket", "token"], "step-3": ["root", "multiaddr"] },
		sketch: [
			[0, 1, "index.html, app.js"],
			[1, 2, "WebSocket", "both"],
			[1, 2, 'CALL echo ["hello"]'],
			[2, 1, 'DONE "hello"'],
			[1, 2, "CALL count [20]"],
			[2, 1, "ITEM 1 … ITEM 3"],
			[1, 2, "ERROR 499"],
		],
		steps: [
			{
				code: [
					{
						terminal: 1,
						text: lines(
							"mkdir browser-demo",
							"cd browser-demo",
							"git clone https://github.com/alligator-is/alligator.git",
							"cd alligator/js",
							"npm ci",
							"npm run build",
							"npm run build:browser -- --out ../../page/lib",
							"cd ../..",
							"cp alligator/examples/browser/index.html page/",
							"cp alligator/examples/browser/app.js page/",
						),
					},
				],
				output: "…/browser-demo/page/lib: 27 modules, 24 files from @noble",
			},
			{
				code: [
					{
						terminal: 1,
						text: lines(
							"alligator new service web-node --lang ts --lib alligator --app-key my-net",
							"cp alligator/examples/browser/methods.ts web-node/",
							"cd web-node",
							"alligator root init --file my-net.root",
						),
					},
				],
				output: lines("…", "root created (profile pq): …/browser-demo/web-node/my-net.root", "bq…"),
			},
			{
				code: [
					{
						file: "web-node/node/node.json",
						text: lines(
							"{",
							"  …",
							'  "listen": ["/ip4/127.0.0.1/tcp/4100", "/ip4/127.0.0.1/tcp/4101/ws"],',
							'  "ws": { "origins": ["http://localhost:8080"] },',
							'  "roots": ["bq…"],',
							"  …",
							"}",
						),
					},
				],
			},
			{ code: [{ terminal: 1, text: "alligator run" }], output: lines("building web-node (TypeScript) …", "npm install …", ...NODE_RUNS, "Listening on 127.0.0.1:4100") },
			{
				code: [{ terminal: 2, text: lines("cd browser-demo/page", "python -m http.server 8080 --bind 127.0.0.1") }],
				output: "Serving HTTP on 127.0.0.1 port 8080 (http://127.0.0.1:8080/) ...",
			},
			{ code: [{ terminal: 3, text: lines("cd browser-demo/web-node", "alligator ticket create node/node.json --addr /ip4/127.0.0.1/tcp/4101/ws") }], output: "alg1…" },
			{
				code: [{ terminal: 3, text: "alligator token issue <page-peer-id> --right echo --right count --expires 1d --file my-net.root" }],
				output: lines("alt1…", "token for <page-peer-id>, valid until …, 315 bytes + seal"),
			},
		],
		test: [{ output: lines("connected to <peer-id>", "…", 'echo → "hello"') }, { output: lines("  item 1", "  item 2", "  item 3", "count: cancelled") }],
		spec: ["3.1"],
		files: ["examples/browser/README.md", "examples/browser/app.js", "js/src/browser.ts"],
	},
]

export function findExample(slug: string): Example | undefined {
	return EXAMPLES.find((e) => e.slug === slug)
}

/** The tutorials in the order of the overview, group by group; "previous" and "next" follow it. */
export function inOrder(): Example[] {
	return GROUPS.flatMap((g) => EXAMPLES.filter((e) => e.group === g))
}
