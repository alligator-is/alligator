/** English texts of the site; the other languages have the same keys (type `Dict`). */
export const en = {
	nav: { start: "Get started", spec: "Specification", api: "API", examples: "Examples", app: "App", downloads: "Downloads", main: "Main", language: "Language", repo: "Source code on GitHub" },
	skip: "Skip to content",
	preview: "Preview: this site is not published yet.",
	code: { copy: "Copy", copied: "Copied" },
	home: {
		title: "Alligator – secure peer-to-peer RPC",
		description:
			"Alligator v2: secure peer-to-peer RPC. Nodes offer methods, Biscuit tokens decide who may call what; Noise and ML-KEM; native in TypeScript, Go and Rust.",
		kicker: "Alligator v2 · draft {version}",
		h1: "Secure peer-to-peer RPC",
		lead: "Nodes offer methods, and Biscuit tokens decide who may call what. Connections are encrypted with Noise and, by default, also with the post-quantum ML-KEM. Native in TypeScript, Go and Rust, without FFI, with the command {cmd} and a desktop app.",
		start: "Get started",
		readSpec: "Read the specification",
		pagesLabel: "Pages",
		pages: {
			spec: "The protocol in full, with contents and search.",
			api: "Every function and type of TypeScript, Go and Rust, from the code.",
			start: "Install, a first project in TS, Go and Rust, streams.",
			app: "Step-by-step guides for the desktop app.",
			examples: "First node, methods in TS, Go and Rust, streams, invitations.",
			downloads: "App and command: coming with the first release.",
		},
		whatTitle: "What it does",
		features: [
			["Calls", "One primitive for call, notify, source, sink and duplex streams, with credits, cancel and timeouts. Arguments are checked against the schemas from $describe."],
			["Rights", "Biscuit tokens with Datalog decide who may call what: per method or prefix, through groups, for a limited time, revocable."],
			["Encryption", "Noise IK end to end. The default profile pq adds ML-KEM-768 against quantum computers, and ML-DSA-65 seals on tokens. Little traffic: a classic handshake takes 222 bytes."],
			["Finding each other", "Signed address records and tickets, mDNS in the LAN, relays, hole punching, port mapping, IPv6, and WebSocket also from browsers."],
			["Invitations", "A link or QR code with a one-time code; both sides compare a number. Your own devices are linked."],
			["Load balancing", "Calls go to the provider with the least load that fits what the call needs, optionally within groups and zones."],
			["Privacy", "A pseudonymous audit log with short retention, export and deletion per peer (GDPR, Swiss DSG)."],
		] as [string, string][],
		command:
			"The command {cmd} starts nodes with the engine {rust}, {node} or {go}, manages them and issues roots, tokens and tickets. The desktop app does the same with a user interface; its keys stay in its Rust part.",
		getTitle: "Get it",
		getText: "The protocol is a draft (specification {version}). Nothing is published as a package yet; these commands will work with the first release.",
	},
	install: {
		npm: { label: "TypeScript (npm)", note: "Node.js 24.12 or newer; also runs in browsers over WebSocket." },
		go: { label: "Go", note: "Package name alligator." },
		rust: { label: "Rust (crates.io)", note: "In code: use alligator::*;" },
		cli: { label: "Command alligator", note: "Starts and manages nodes, issues roots, tokens and tickets." },
	},
	downloads: {
		title: "Downloads",
		description: "The Alligator desktop app, the command alligator and the libraries: coming with the first release.",
		comingTitle: "Coming with the first release",
		comingText: "Nothing is published yet. With the first release you will find here:",
		app: "the desktop app, with an installer and signed updates;",
		cmd: "the command alligator.",
		libsTitle: "Libraries and command",
		libsText: "These are the package names for the first release:",
	},
	spec: {
		title: "Specification",
		description: "The Alligator v2 protocol specification: identity, handshake, calls, rights, management, NAT traversal, privacy.",
		kicker: "Specification · draft {version}",
		license:
			"“{title}”, Alligator contributors, licensed under {cc}. Shown here unchanged, converted from Markdown to HTML. Code examples in it may also be used under MIT OR Apache-2.0; the name “Alligator” is not licensed.",
		licenseTranslated:
			"“{title}”, translated from the German original by the Alligator contributors, licensed under {cc}. Converted from Markdown to HTML. Code examples in it may also be used under MIT OR Apache-2.0; the name “Alligator” is not licensed.",
		side: "Search and contents",
		search: "Search the specification",
		searchHint: "e.g. {word}",
		none: "Nothing found.",
		one: "1 section found.",
		many: "{n} sections found.",
		more: "{n} sections found, first {shown} shown.",
		contents: "Contents",
		contentsLabel: "Contents of the specification",
		anchor: "Link to {title}",
		onlyGerman: "Only in German so far",
		onlyGermanText:
			"There is no English version of the specification yet: the text below is the German original. Search and contents work with its German words; your browser can translate the text for you.",
		original: "German original",
		translated: "Translation",
		translatedText:
			"This is a translation of the {original}. Where the two differ, the German text applies.",
		/** Only languages without a translation of their own show the English one with this note. */
		fallback: "",
		fallbackText: "",
		behind:
			"The {original} has changed since this translation of draft {from}; the newest changes are only in German so far.",
	},
	api: {
		title: "API reference",
		description: "Reference of the Alligator libraries for TypeScript, Go and Rust, generated from their code.",
		lead: "Every public function, type and constant of the three libraries, read from the code and its comments each time this site is built.",
		translated: "",
		translatedText: "",
		original: "",
		untranslated: "",
		alsoIn: "Also in",
		library: "{name} API",
		count: "{n} entries in {m} {unit}",
		modules: "modules",
		files: "files",
		moduleList: "Modules",
		fileList: "Files",
		install: "Install",
		use: "In code",
		search: "Search the {name} API",
		searchHint: "e.g. call",
		none: "Nothing found.",
		one: "1 entry found.",
		many: "{n} entries found.",
		more: "{n} entries found, first {shown} shown.",
		source: "Source",
		sourceOf: "Source of {name} on GitHub",
		contents: "Contents",
	},
	app: {
		title: "Desktop app",
		get: "The app comes with the first release: {downloads}.",
	},
	start: {
		title: "Get started",
		description: "Get started with Alligator: install it, create a network and a node, write methods in TypeScript, Go or Rust, try them with the alligator command or the app, and start a second node.",
		lead: "Your first node in five steps: install Alligator, create a network, start a node with methods of your own in TypeScript, Go or Rust, try it with the {cmd} command or the app, and add a second one.",
		notYet: "Nothing is published as a package yet: the install commands work with the first release. Until then the examples in the repository run against its code.",
		installTitle: "1. Install Alligator",
		installText: "The {cmd} command creates networks and nodes and calls methods. With the first release it will be under {downloads}; with Rust it also works like this:",
		installApp: "If you prefer clicking, take the desktop app, also under {downloads}. For your project you also need Node.js 24.12 or newer, Go or Rust.",
		netTitle: "2. Create a network and a node",
		netText: "In a new folder {folder}: {rootInit} creates the root, the master key of your network, and asks for a passphrase that encrypts it. {nodeInit} creates a node that trusts this root and listens on port 4100 of this computer.",
		netFiles: "Afterwards the folder holds {root} (the root, secret), {rootId} (its public ID), {seed} (the node's key: never share it, never commit it), {json} (the settings) and {datalog} (who may call what).",
		projectTitle: "3. Write methods and start the node",
		projectText: "Pick your language. The same folder {folder} becomes a project; its program starts the node from {json} with two methods of its own: {hello} answers once, {count} is a stream and sends numbers one after another, then a result.",
		language: "Programming language",
		setup: "Create the project",
		run: "Start",
		started: "Each of the three programs reports like this and runs until you stop it with Ctrl+C:",
		output: "Output",
		tryTitle: "4. Try it",
		tryText: "Leave the node running and open a second terminal in the folder {folder}. The command and the app reach the node through {json}, by its local access on this computer; that needs no token.",
		cliTitle: "With the alligator command",
		methodsText: "Which methods does the node offer? Yours are among the built-in ones ({admin}, {node}):",
		callText: "Then call {hello} and {count}. Arguments are JSON, otherwise text: world becomes the text \"world\", 3 the number 3.",
		appTitle: "With the app",
		appSteps: [
			"In the workspace “Nodes”, click “Connect device”.",
			"Under “Or a node on this computer (node.json)”, choose the file {json} in the folder {folder} and click “Connect”.",
			"Select the node in the list. {hello} and {count} are under “Methods”: click {hello}, enter world and click “Try it”. The answer appears below.",
			"For {count}, enter a number: the numbers arrive one after another, the result at the end.",
		],
		secondTitle: "5. A second node",
		secondText: "Every node with the same app key and root belongs to your network. Create a second one in the subfolder {second}, on port 4101:",
		secondRun: "Start the same program in another terminal, this time with its {json}:",
		balanceText: "Now two nodes offer {hello}. With {balance} the command distributes the call and calls the node with the lowest cost; {candidates} shows the ranking of both nodes instead.",
		secondApp: "In the app you connect the second node the same way. For a method both offer, “Load balancing: candidates” shows both nodes, and “Call distributed” picks one of them.",
		tokensText: "For nodes to call each other, they get rights: as a token from your root or through an invitation. More in {firstNode} and {invitations}.",
		moreTitle: "Read on",
		streamsText: "{count} is a source: the provider sends items and then a result. There are also call (like {hello}), notify (no answer), sink (the caller sends items) and duplex (both send). An example with all five kinds: {ts}, {go}, {rust}.",
		tutorial: "Tutorial",
		apiRef: "API reference",
	},
	examples: {
		title: "Examples",
		description: "Step-by-step tutorials for Alligator: first node, methods in TypeScript, Go and Rust, streams, invitations, load balancing, browser.",
		lead: "Step-by-step tutorials: what to install, which files to write, how to start it and how to test that it works. Every step was run against the current code; peer IDs, tickets and tokens differ on your computer.",
		all: "All examples",
		need: "What you need",
		needs: {
			cli: "The command `alligator`. Before the first release, build it from the repository (needs Rust; takes a few minutes):",
			ts: "Node.js 24.12 or newer and the TypeScript library. Before the first release, clone the repository once and build the library (`npm run build`, again after each `git pull`); in your project, `npm install /path/to/alligator/js` then links it (`/path/to/alligator` is the folder of the clone):",
			go: "Go 1.27 or newer. `go get alligator.is/go` already works: it takes the module from the repository.",
			rust: "Rust 1.89 or newer. Before the first release, `cargo add` takes the crate from the repository.",
		},
		terminals: "Commands run in a terminal; the label of each block says in which one (Terminal 1 runs the node, Terminal 2 talks to it). On Windows use PowerShell; in Git Bash run `export MSYS_NO_PATHCONV=1` first, otherwise it turns addresses like `/ip4/…` into file paths. `root init` asks for a passphrase that encrypts the root key; scripts can set it in `ALLIGATOR_PASSPHRASE`. The command speaks German on German systems and English everywhere else; the outputs here are English, `--lang en` or `ALLIGATOR_LANG=en` gives the same.",
		steps: "Step by step",
		test: "Test it",
		stop: "Stop and clean up",
		stopText: "Press Ctrl+C in each terminal that runs a node. The folders hold secrets: `node.seed`, `*.root`, `admin.seed` and the token files, and next to each node.json the folders the node creates (`audit/`, `held/`, `revocations/`, `roots/`, `tokens/`). Never check them in; a `.gitignore` for the project:",
		output: "Output",
		terminal: "Terminal {n}",
		readOn: "Read on",
		inRepo: "In the repository:",
		items: {
			"first-node": {
				title: "Your first node",
				summary: "Create a root, set up a node, start it, and let a second device call it.",
				intro: "A node offers methods to its peers. The root is your master key: nodes trust it, and the tokens it signs decide who may call what. Here you set up both with the command alligator, start the node, look at it, and let a second device in.",
				needs: ["The command `alligator`, nothing else: this node has only its built-in methods."],
				steps: [
					{
						title: "Create a root",
						text: "`root init` asks for a passphrase and stores the root key encrypted in `my-net.root`; next to it, `my-net.root.id` holds the public root ID (`bq…`). Keep the passphrase: you need it to issue tokens.",
					},
					{
						title: "Set up the node",
						text: "`node init` writes `node.seed` (the node's secret key), `node.json` (its settings) and `access.datalog` (rights of groups). The app key separates your network from others: only nodes with the same app key can talk to each other.",
					},
					{
						title: "Look at node.json and check it",
						text: "`mode: closed` lets in only peers with a valid token from one of the `roots`. `listen` holds the addresses as multiaddrs; 127.0.0.1 keeps the node on this computer. `node check` reports all errors at once.",
					},
					{
						title: "Start the node",
						text: "The node runs until you stop it. Besides its network address it listens on a local pipe (on Linux and macOS a socket file): commands on the same computer reach it there without a token.",
					},
					{
						title: "Look at the running node",
						text: "Open a second terminal in the folder above `first-node`. A node without own methods offers only its built-in `admin.` and `node.` methods; the tutorials on methods add your own.",
					},
					{
						title: "A second device: its peer ID",
						text: "The second device is a third terminal in the same parent folder; on a real second computer it works the same. `node whoami` creates its identity (`admin.seed`) and prints its peer ID.",
					},
					{
						title: "A token for the second device",
						text: "Back in Terminal 2: the root signs a token that lets this one peer call `admin.status` for seven days. Without `--file` the command looks for `root.root`.",
					},
					{
						title: "The node's ticket",
						text: "A ticket (`alg1…`) holds the node's peer ID and addresses, so it can be shared as text or QR code (`--qr`). The second device reads it with `ticket show`.",
					},
				],
				test: [
					{
						title: "Call the node from the second device",
						text: "Over the network, with the peer ID and address from the ticket, the token and the app key:",
					},
					{
						title: "A method without a right is refused",
						text: "The token allows only `admin.status`, so the node answers `403`. Its audit log records the refusal.",
					},
				],
			},
			"methods-typescript": {
				title: "Methods in TypeScript",
				summary: "Write methods and a stream in TypeScript, let a node offer them, call and test them.",
				intro: "Methods are plain functions with a name, a number and a description of their arguments. A node started with `--module` loads them from a TypeScript file; no build step is needed.",
				needs: ["The command `alligator`.", "Node.js 24.12 or newer and the TypeScript library."],
				steps: [
					{
						title: "Create a project",
						text: "The node loads your module with the library from this folder, so it needs a `package.json` with `type: module`.",
					},
					{ title: "Create a root and a node", text: "The same as in the first node: a root, and a node that trusts it." },
					{
						title: "Write the methods",
						text: "`echo` is a call: one answer per call. `count` is a source: it sends items, then a result. IDs 0 to 7 belong to the protocol. `describe` tells callers the arguments and results; the node checks every call against it before your handler runs.",
					},
					{ title: "Start the node with the module", text: "The node now offers two methods of its own." },
					{ title: "Look at the methods", text: "In a second terminal in the same folder. `--schema` also shows the arguments and results." },
					{
						title: "Call them",
						text: "Arguments are JSON where they can be, otherwise text. A source prints its items one per line, then its result. Other peers call the same way over the network with a token: see the first node.",
					},
				],
				test: [
					{
						title: "Wrong arguments are refused",
						text: "`42` is a number, not a text, and `count` allows at most 100: the node answers `400` before the handler runs.",
					},
					{
						title: "An automated test",
						text: "The test starts a node with your methods and a caller in one process, with fixed test keys, and calls them over 127.0.0.1.",
					},
				],
			},
			"methods-go": {
				title: "Methods in Go",
				summary: "A node in Go with your own methods and error codes, called by the command and tested with go test.",
				intro: "In Go your program is the node: it loads node.json and offers a list of methods, each a handler that takes a context and the request.",
				needs: ["The command `alligator`.", "Go 1.27 or newer."],
				steps: [
					{ title: "Create a project", text: "`go get alligator.is/go` adds the library (package `alligator`)." },
					{ title: "Create a root and a node", text: "The same as in the first node: a root, and a node that trusts it." },
					{
						title: "Write the program",
						text: "`add` and `div` take two unsigned numbers; the schema in `Describe` makes the node refuse anything else before the handler runs. `div` returns its own error with code 1000. `RunNode` starts the node from node.json with your methods.",
					},
					{ title: "Run it", text: "The program prints its peer ID and addresses and runs until Ctrl+C." },
					{ title: "Call the methods", text: "In a second terminal in the same folder, through the local pipe or socket." },
					{
						title: "Errors and their codes",
						text: "1000 and up are your own codes. 400 comes from the schema, 404 means there is no such method.",
					},
				],
				test: [
					{
						title: "An automated test",
						text: "Two nodes in one test, with fixed test keys and without node.json: a provider with your methods and a caller.",
					},
				],
			},
			"methods-rust": {
				title: "Methods in Rust",
				summary: "A node in Rust on Tokio with your own methods and error codes, called by the command and tested with cargo test.",
				intro: "In Rust your program is the node: the crate alligator-is (in code `alligator`) loads node.json and offers your methods with async handlers.",
				needs: ["The command `alligator`.", "Rust 1.89 or newer."],
				steps: [
					{
						title: "Create a project",
						text: "Besides the library: Tokio for async code and Ctrl+C, and `serde_json` to write the schema as JSON.",
					},
					{ title: "Create a root and a node", text: "The same as in the first node: a root, and a node that trusts it." },
					{
						title: "Write the program",
						text: "`add` and `div` take two unsigned numbers; the schema in `describe` makes the node refuse anything else before the handler runs. `div` returns its own error with code 1000. `run_node` starts the node from node.json with your methods.",
					},
					{ title: "Run it", text: "The first build takes a few minutes. The program prints its peer ID and addresses and runs until Ctrl+C." },
					{ title: "Call the methods", text: "In a second terminal in the same folder, through the local pipe or socket." },
					{
						title: "Errors and their codes",
						text: "1000 and up are your own codes. 400 comes from the schema, 404 means there is no such method.",
					},
				],
				test: [
					{
						title: "An automated test",
						text: "Two nodes in one test, with fixed test keys and without node.json: a provider with your methods and a caller. `main.rs` already declares the module `tests`.",
					},
				],
			},
			streams: {
				title: "Streams",
				summary: "Call, notify, source, sink and duplex: one method of each kind, called from the command line, with cancel, timeout and credits.",
				intro: "Every call has arguments and a result, and optionally a stream of items in or out, or both. Credits keep a fast sender from flooding a slow receiver; a call can be cancelled and has a timeout.",
				needs: ["The command `alligator`.", "Node.js 24.12 or newer and the TypeScript library."],
				steps: [
					{
						title: "Run the example of the repository",
						text: "One program with a provider and a caller that uses all five kinds. The same example exists in Go (`go run ./examples/streams` in `go`) and Rust (`cargo run --example streams`).",
					},
					{ title: "Create a project, a root and a node", text: "As for methods in TypeScript." },
					{
						title: "Write one method of each kind",
						text: "`kind` says what flows: a call (default), notify (no answer), source (the node sends items), sink (the caller sends items) or duplex (both). `slow` has a deadline: `timeoutS: 2`. The module writes with `console.log`, which shows in the node's terminal.",
					},
					{ title: "Start the node", text: "" },
					{
						title: "Call and notify",
						text: "A notify gets no answer; its line appears in Terminal 1: `log: hello without reply`.",
					},
					{ title: "Source", text: "The node sends the items; the command prints each on a line, then the result." },
					{
						title: "Sink",
						text: "The command sends each line of its input as an item, here the numbers 1 to 100, and prints the result.",
					},
					{ title: "Duplex", text: "Both send: each text goes in, comes back in capitals, and the result counts them." },
					{
						title: "Cancel",
						text: "Start a slow source (500 ms between items) and press Ctrl+C in Terminal 2. The command sends CANCEL (499), the node stops the handler; Terminal 1 shows `count: cancelled by the caller`.",
					},
					{
						title: "Timeout",
						text: "`slow` may take at most 2 seconds. After that the node ends the call with `504`.",
					},
					{
						title: "Credits",
						text: "Each direction of a stream starts with 16 credits; the reader grants more as it works through the items. This program reads one item every 100 ms and shows that the fast sender waits.",
					},
				],
				test: [
					{
						title: "Error cases",
						text: "A wrong argument, a missing argument and an unknown method:",
					},
				],
			},
			invitations: {
				title: "Invitations",
				summary: "Give another device rights with an invitation instead of copying tokens, confirm it with a number, and revoke it.",
				intro: "An invitation (`ali1…`, also as QR code or `alligator://invite/…` link) holds a one-time code. The device that redeems it gets the rights of the chosen groups; with `--confirm` both sides show a number to compare.",
				needs: ["The command `alligator`.", "Node.js 24.12 or newer and the TypeScript library: the group needs a method to call."],
				steps: [
					{
						title: "Set up node A",
						text: "Node A needs no root of yours: it creates its own invitation root for the tokens it gives.",
					},
					{
						title: "Switch on invitations",
						text: "Edit `node-a/node.json`: `invite.groups` lists the groups an invitation may give. The invitation carries the listen address; `announce` is needed only if others reach the node under another address. On a running node: `alligator node config set invite.groups='[\"friends\"]'`, then restart it.",
					},
					{
						title: "A method and the group's right",
						text: "Groups get rights in `access.datalog`: members of `friends` may call `echo`.",
					},
					{ title: "Start node A", text: "" },
					{
						title: "Create an invitation",
						text: "In a second terminal, inside `node-a`. `--confirm` lets you check each redemption, `--net` puts the app key into the invitation. It can be redeemed once within 24 hours; the code is only in this text.",
					},
					{ title: "Wait for the redemption", text: "`invite confirm` shows each redemption that needs your answer." },
					{
						title: "Accept it on the other device",
						text: "In a third terminal: `node init --invite` creates node B with the app key from the invitation and redeems it. It shows a comparison number.",
					},
					{
						title: "Compare the numbers",
						text: "Terminal 2 shows the same number. If it matches, answer `y`. Node B now holds a token for the group `friends` in `node-b/held/`; programs on node B use it when they call node A.",
					},
					{
						title: "Your own devices",
						text: "`--device` invites a device of your own: both nodes exchange their invitation roots and may call each other's groups.",
					},
				],
				test: [
					{ title: "List the invitations", text: "Press Ctrl+C in Terminal 2 to end `invite confirm`. The list shows who redeemed the invitation." },
					{ title: "Call node A as node B", text: "In Terminal 3: `--as node-b` calls with the identity of node B and the token in `node-b/held/`. The peer ID of node A is the one after `from` above." },
					{ title: "Revoke it", text: "The token of node B stops working at once: the same call from Terminal 3 now fails." },
				],
			},
			"load-balancing": {
				title: "Load balancing",
				summary: "Three nodes offer the same method; calls go to the one with the most room, to a group, or to a zone.",
				intro: "Nodes can report their load. A distributed call picks a provider by load and by what the call needs (must, should, important), and can be limited to groups and zones such as `zone:ch`.",
				needs: ["The command `alligator`.", "Node.js 24.12 or newer and the TypeScript library."],
				steps: [
					{ title: "Create a project and a root", text: "" },
					{ title: "Create three nodes", text: "Same root, same app key, one folder and port each." },
					{
						title: "Switch on load reports",
						text: "Add `\"load\": true` to `a/node.json`, `b/node.json` and `c/node.json`. Without it a node reports nothing.",
					},
					{ title: "Write the method", text: "The same method on every node; it answers with the name of the node's folder." },
					{ title: "Start the three nodes", text: "One terminal each, all in the folder `lb`." },
					{
						title: "See the ranking",
						text: "In a fourth terminal. `--candidates` shows the order in which the nodes would be chosen, and why: cost, free share, open calls, CPU, RAM, bandwidth, groups. Peer IDs are shortened to their first and last six characters; open calls count only running calls of the application, not this query.",
					},
					{
						title: "Spread calls",
						text: "`cost` (default) chooses by load, `roundRobin` takes turns, `key` sends the same key to the same node.",
					},
					{
						title: "Say what the call needs",
						text: "`must` filters nodes out, `should` ranks them, `important` weights what matters. No node here has a GPU, so the call is refused.",
					},
					{
						title: "Limit the choice to a zone",
						text: "A zone is a group that the node proves with a token from the root. Take each node's peer ID from `node status`, issue the tokens and put them into the nodes; then `--group` limits the choice.",
					},
				],
				test: [
					{
						title: "A node fails",
						text: "Press Ctrl+C in Terminal 1 (node a): the calls go to b and c.",
					},
				],
			},
			browser: {
				title: "In the browser over WebSocket",
				summary: "A static web page connects to a node and calls its methods, streams included.",
				intro: "The TypeScript library also runs in browsers. A page connects over WebSocket with a ticket and a token; it holds no root key. A node behind https needs `/tls/ws` or a reverse proxy with TLS.",
				needs: ["The command `alligator`.", "Node.js 24.12 or newer, git, Python (or any static web server) and a browser."],
				steps: [
					{
						title: "Build the browser library and the page",
						text: "The library becomes plain JavaScript without a bundler; the page is the example of the repository.",
					},
					{
						title: "Set up the node",
						text: "In its own folder, so that the web server never serves `node.seed` or the root. `/ws` is the WebSocket address.",
					},
					{
						title: "Allow the page's origin",
						text: "Add `ws.origins` to `node/node.json`; without it the node refuses every browser.",
					},
					{ title: "Start the node", text: "" },
					{ title: "Serve the page", text: "In a second terminal. Only on 127.0.0.1." },
					{ title: "Create a ticket", text: "In a third terminal, with the WebSocket address only." },
					{
						title: "A token for the page",
						text: "Open exactly `http://localhost:8080/` (`127.0.0.1` would be another origin). Paste the ticket; the page shows its own peer ID. Issue a token for it, paste the token (`alt1…`) and press Connect. Do not reload the page: its throwaway identity would change and the token no longer fit.",
					},
				],
				test: [
					{ title: "Call echo", text: "The page lists the node's methods. Choose `echo`, enter `[\"hello\"]` and press Call." },
					{ title: "Read a stream and cancel it", text: "Choose `count`, enter `[20]`, press Call, then Cancel." },
				],
			},
		} as Record<
			string,
			{ title: string; summary: string; intro: string; needs: string[]; steps: { title: string; text: string }[]; test: { title: string; text: string }[] }
		>,
	},
	footer: {
		licenses: "Licenses",
		code: "Code: {mit} or {apache}, at your option (MIT OR Apache-2.0).",
		texts: "Specification, documentation and the texts of this site: {cc}, Alligator contributors.",
		name: "The name “Alligator” is not licensed.",
		contactTitle: "Contact:",
		contact: "{repo}; for questions and errors the {issues}.",
		repo: "alligator-is/alligator on GitHub",
		issues: "issues",
	},
	notFound: { title: "Not found", text: "This page does not exist. Go to the {home}.", home: "start page" },
}

export type Dict = typeof en
