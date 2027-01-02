/** English texts of the site; the other languages have the same keys (type `Dict`). */
export const en = {
	nav: { start: "Get started", spec: "Specification", api: "API", examples: "Guides", app: "App", cli: "Command", downloads: "Downloads", main: "Main", language: "Language", repo: "Source code on GitHub" },
	skip: "Skip to content",
	preview: "Preview: this site is not published yet.",
	code: { copy: "Copy", copied: "Copied" },
	home: {
		title: "Alligator – encrypted peer-to-peer RPC",
		description:
			"Alligator v2: encrypted peer-to-peer RPC. Nodes offer methods, Biscuit tokens decide who may call what; Noise and ML-KEM; native in Rust, Go and TypeScript.",
		kicker: "Alligator v2 · draft {version}",
		h1: "Encrypted peer-to-peer RPC",
		lead: "Nodes offer methods, and Biscuit tokens decide who may call what. Connections are encrypted with Noise and, by default, also with the post-quantum ML-KEM. Native in Rust, Go and TypeScript, without FFI, with the command {cmd} and a desktop app.",
		start: "Get started",
		readSpec: "Read the specification",
		pagesLabel: "Pages",
		pages: {
			spec: "The protocol in full, with contents and search.",
			api: "Every function and type of Rust, Go and TypeScript, from the code.",
			start: "Install, a first project in Rust, Go and TS, streams.",
			app: "Step-by-step guides for the desktop app.",
			cli: "Short guides for the command alligator and an overview of all its commands.",
			examples: "First node, methods in Rust, Go and TS, streams, invitations.",
			downloads: "The app for Windows and Linux, the command, and the libraries for Rust, Go and npm.",
		},
		whatTitle: "What it does",
		features: [
			["Calls", "One primitive for call, notify, source, sink and duplex streams, with credits, cancel and timeouts. Arguments are checked against the schemas from $describe."],
			["Rights", "Biscuit tokens with Datalog decide who may call what: per method or prefix, through groups, for a limited time, revocable."],
			["Encryption", "Noise IK end to end. The default profile pq adds ML-KEM-768 against quantum computers, and ML-DSA-65 seals on tokens. Little traffic: a classic handshake takes 222 bytes."],
			["Finding each other", "Signed address records and tickets, mDNS in the LAN, relays, hole punching, port mapping, IPv6, QUIC next to TCP, and WebSocket also from browsers."],
			["Invitations", "A link or QR code with a one-time code; you copy no files. Your own devices are linked."],
			["Load balancing", "Calls go to the provider with the least load that fits what the call needs, optionally within groups and zones."],
			["Privacy", "A pseudonymous audit log with short retention, export and deletion per peer (GDPR, Swiss DSG)."],
		] as [string, string][],
		command:
			"The command {cmd} starts nodes with the engine {rust}, {go} or {node}, manages them and issues roots, tokens and tickets. The desktop app does the same with a user interface; its keys stay in its Rust part.",
		getTitle: "Get it",
		getText: "The protocol is still a draft (specification {version}), and the packages are an alpha: format and API may still change.",
	},
	install: {
		npm: { label: "TypeScript (npm)", note: "Node.js 26 or newer; also runs in browsers over WebSocket." },
		go: { label: "Go", note: "Package name alligator." },
		rust: { label: "Rust (crates.io)", note: "In code: use alligator::*;" },
		cli: { label: "Command alligator", note: "Starts and manages nodes, issues roots, tokens and tickets." },
	},
	downloads: {
		title: "Downloads",
		description: "The desktop app for Windows and Linux, the command alligator and the libraries for Rust, Go and npm.",
		programsTitle: "Programs to download",
		programsText: "The desktop app, version {version}, is an alpha: still in development, so there may be bugs. The command {cmd} is in every installer and also there as a single file.",
		system: "System",
		file: "File",
		files: {
			windows: "Windows 10 or 11",
			deb: "Debian 12, Ubuntu 22.04 or newer",
			rpm: "Fedora",
			cmdWindows: "Only the command, Windows",
			cmdLinux: "Only the command, Linux",
			cmdLinuxX64: "Only the command, any Linux (x86_64)",
			cmdLinuxArm64: "Only the command, any Linux (ARM64)",
		},
		more: "Checksums, licenses and how to install each file: {release}.",
		release: "release on GitHub",
		notesTitle: "Good to know",
		notes: [
			"Windows warns before the start, because the installer has no paid signature. Compare the checksum first; then “More info” and “Run anyway” starts it.",
			"Rename the single file to `alligator` (Windows: `alligator.exe`) and put it into a folder of your `PATH`. Under Linux, make it executable first with `chmod +x`.",
			"The app does not look for new versions yet.",
			"There is no app for macOS yet. The command can be built there with Rust, see below.",
		],
		libsTitle: "Libraries and command",
		libsText: "This is how you get them:",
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
		description: "Reference of the Alligator libraries for Rust, Go and TypeScript, generated from their code.",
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
		get: "The app is there as an alpha for Windows and Linux: {downloads}.",
	},
	cli: {
		title: "The command alligator",
		description: "Short guides for the command alligator: create a project, start and manage a node, give rights, invite, and an overview of all commands with their options.",
		lead: "Short guides for the command alligator, one task each. Every command was run; what it prints is below it.",
		get: "The command is in every installer of the app and also comes as a single file: {downloads}.",
		guides: "Guides",
		search: "Search the guides",
		none: "No guide found.",
		allGuides: "All guides",
		tip: "Good to know",
		related: "Related guides",
		more: "In detail",
		options: "All options: {list}",
		overview: {
			title: "All commands",
			text: "What alligator prints without arguments, sorted by command, with all options.",
			description: "All commands of alligator with their options, from the help of the command itself.",
			lead: "The help of alligator {version}, as it prints it without arguments, sorted by command.",
			untranslated: "{n} of these texts are not translated yet and are shown in English.",
			toc: "Commands",
		},
		items: {
			project: {
				title: "Create a project and start it",
				intro: "A project holds your services and the networks they run in. The command creates it, builds the services and starts them again after each change.",
				steps: [
					"Create the project and go into it. It gets the network `dev` for this computer, with a root of its own; the command asks for a passphrase for it.",
					"Add a service in Go, Rust or TypeScript: code with example methods, tests and a Dockerfile, plus its settings in each network.",
					"Build and start all services. After each change in the code, `alligator dev` builds and starts them again.",
					"Call a method from a second terminal in the project folder.",
				],
				tip: "With `alligator node connect networks/dev/greeter` you leave out `--node` from then on. The root of `dev` is in `.alligator` in your user folder; keep its passphrase safe.",
			},
			node: {
				title: "Start a node without code of your own",
				intro: "A node from the command alone: with a root of your own, the built-in admin methods and no programming.",
				steps: [
					"Create a root key. The file is encrypted with a passphrase; next to it, `my-net.root.id` holds the public root ID.",
					"Create the node in this folder: `node.seed`, `node.json` and `access.datalog`. Without an appKey this makes a new network.",
					"Start the node. It runs until you stop it with Ctrl+C.",
					"In a second terminal, list what the node offers.",
				],
				tip: "In Git Bash on Windows, put `MSYS_NO_PATHCONV=1` in front of commands with `/ip4/…`, otherwise Git Bash turns the address into a path. Never check in `*.root`, `node.seed` or `app.key`.",
			},
			manage: {
				title: "Manage a running node",
				intro: "State, connections, log, groups and settings of a node that runs, from a second terminal.",
				steps: [
					"Choose the node once. The command remembers it in `admin.target.json`, so the next commands need no `--node`.",
					"Look at its state, its connections (with `--live` new ones follow) and the log of the last hour.",
					"Set a group: a name for methods that are allowed together, here `hello` in the group `chat`.",
					"Read the settings and change one. Changed settings take effect when the node starts next.",
				],
				tip: "Over the network instead of on this computer: `--peer` with a ticket or peer ID, plus `--token` and `--app-key-file`. With `--as node.json` the command talks as that node.",
			},
			token: {
				title: "Give a device rights with a token",
				intro: "A token says which methods a device may call, signed with your root. Here another device may read the state of your node.",
				steps: [
					"On the other device: create its identity and show its peer ID.",
					"On your side: issue a token for that peer ID, with the right `admin.status`, valid for 30 days. Give the file to the other device.",
					"Check the token: root, expiry, seal and what it allows.",
					"On the other device: call the node with the token. It finds the node through the ticket and needs the appKey of the network.",
					"Take the right back: sign a revocation and give it to the running node. From then on it refuses the token, copies included.",
				],
				tip: "A token lasts at most 90 days; issue a new one to extend it. `--group` gives the rights of a group instead of single methods, and `token attenuate` makes a restricted copy without the root key.",
			},
			partner: {
				title: "Let a partner issue its own tokens",
				intro: "Another company should give its own people access, but only to what you allow. For that your root signs a mandate. Your nodes need no new entry.",
				steps: [
					"The partner creates its own root and sends you the root ID. It is not secret. It is best to use a root of its own for this, not the one of its own network.",
					"On your side: issue the mandate, here for methods that begin with `shop.` and for 90 days. Give the file to the partner.",
					"At the partner: issue a token for the peer ID of a person and name the mandate. Without `--expires` it lasts as long as the mandate allows. It counts only at your nodes, not at those of the partner.",
					"At that person: call the node. It knows only your root and takes the token because of the mandate. The person also needs the appKey of your network.",
					"On your side: see who has a mandate and until when. 30 days before the end it says there that it is time for a new one.",
					"Take everything back from the partner: revoke the partner and give the revocation to a running node. No mandate for it counts any more, and all its tokens end. This stays so: for a new start it needs a new root.",
				],
				tip: "A partner never gets the administration (`admin.`) and never all methods, and it cannot pass the mandate on. Each of its tokens ends after at most 30 days, even if a node does not hear of a revocation. The partner revokes its own tokens with `token revoke`.",
			},
			ticket: {
				title: "Share a node's address with a ticket",
				intro: "A ticket says who a node is and where it can be reached, as text or QR code. It holds no secret and no rights.",
				steps: [
					"Create the ticket and give the public address with `--addr`; without it, the ticket holds the listen addresses.",
					"Or show it as a QR code in the terminal, to scan with a phone (`--light` for light terminals).",
					"On the other side: check the ticket and see what it holds.",
					"Use it as the target of a command, in place of peer ID and address.",
				],
				tip: "Whoever has the ticket finds the node, but can call it only with a token and the appKey of the network.",
			},
			invite: {
				title: "Invite someone",
				intro: "An invitation brings a new device into your network: a text or link with a one-time code, without copying files.",
				steps: [
					"On your node: set the group the invitation gives, and allow invitations for it. Then start the node again.",
					"Create the invitation. `--net` puts the appKey of the network into it, `--label` names it for you.",
					"On the new device: create a node from the invitation. It takes appKey and profile from it and redeems it right away.",
					"See who redeemed which invitation.",
				],
				tip: "Pass the invitation on as a QR code from the screen (`--qr`) or over a messenger with end-to-end encryption. With `--confirm` you confirm each redemption with a comparison number (`alligator invite confirm`). Someone who has a node already accepts with `alligator invite accept ali1… node.json`.",
			},
			allow: {
				title: "Let one service call another",
				intro: "In a project: one service may call the methods of another, with a token, and finds it by its name.",
				steps: [
					"Let `guests` call `greeter`. The command issues the token, gives it to `guests` and notes where `greeter` is.",
					"See who may call whom and until when, and the rights of the groups.",
					"Take it back. All tokens of the permission are revoked, copies included.",
				],
				tip: "A permission lasts 90 days; the same command again extends it. Note services on a server with `alligator network add` first and use `--network prod`.",
			},
			types: {
				title: "Create types for calling a node",
				intro: "The command asks a running node for its methods and writes a source file with typed functions to call them.",
				steps: [
					"Start the service, here with `alligator dev` in the project.",
					"Write the types for TypeScript. `--prefix` takes only these methods, and the functions are named without it. Whom to call you say with the name of the service, as `alligator allow` has entered it, or with a peer ID.",
					"Check whether the file is still up to date, e.g. in CI: the exit code is 1 when it is outdated.",
				],
				tip: "`--lang go` or `--lang rust` for the other languages; `--all` also takes the built-in `admin.*` and `node.*`. The target can be a folder, a `node.json` or a ticket. If the file is in the project of the service, `alligator dev` writes it again by itself as soon as its methods change.",
			},
			key: {
				title: "Renew the network key",
				intro: "All nodes of a network share an appKey. A new one shuts out whoever should no longer find your nodes.",
				steps: [
					"See since when the key applies and who may renew it.",
					"Renew it in the project. The new key applies in 7 days; running services get it by themselves.",
					"Renew it and exclude a service or device: it gets no copy and is refused from then on.",
				],
				tip: "After a theft, `--fast` makes the new key apply within one hour. A server outside the project needs the file `renewals.key`; `--readmit` lets an excluded one back in.",
			},
			privacy: {
				title: "See which personal data a node keeps",
				intro: "Which data about people a node stores, where and for how long, and everything it holds about one peer ID.",
				steps: [
					"Make the overview from `node.json`, without starting the node; in a project for all nodes.",
					"Export what the running node stores about one peer ID.",
					"Delete it. The answer says what was deleted and what stays until the end of its period.",
				],
				tip: "The overview is a basis for the records of processing (Art. 30 GDPR, Art. 12 Swiss DSG), not legal advice. How long the log keeps entries: `log.keepDays` and `log.ipDays` in the settings.",
			},
		},
	},
	start: {
		title: "Get started",
		description: "Get started with Alligator: install it, create a project and a service in Rust, Go or TypeScript, start it, call it, add a method of your own and test it.",
		lead: "Your first service in a few minutes: create it, start it, call it and add a method of your own. You choose the language: Rust, Go or TypeScript.",
		words: [
			"A **service** is a program that offers methods others can call.",
			"A **network** is all services and devices that can talk to each other. For development there is the network `dev`, which runs only on your computer.",
			"The **root** is the master key of a network. It decides who may call what.",
		],
		installTitle: "1. Install Alligator",
		installText: "You need the {cmd} command. You install it with Rust, which compiles it; that takes a few minutes:",
		installBinstall: "It is faster with {tool}, which fetches the ready-made command for Windows and Linux and compiles only on other systems:",
		installReady: "For Windows and Linux there is also a ready-made command, without Rust: {downloads}.",
		alpha: "Alligator is still in development, so there may be bugs. This is an alpha: format and API may still change. So use the same version for all nodes.",
		tools: "You also need the tool of your language: Rust 1.101, Go 1.27 or Node.js 26, or newer. If it is missing, the command tells you where to get it.",
		projectTitle: "2. Create a project",
		projectText: "A project is a folder for all your services. The command creates it and asks for a passphrase:",
		projectRoot: "The passphrase protects the root of your network `dev`. The root is not in the project but in the folder `.alligator` in your user folder, so it never ends up in Git.",
		serviceTitle: "3. Create a service",
		serviceText: "Our service is called `greeter`. Pick your language:",
		language: "Programming language",
		codeText: "The service can already do three things: `greeter.hello` gives one answer, `greeter.count` sends several numbers one after another (a stream), and `greeter.play` reports movements as in a game, where only the newest one counts. All of it is in one file:",
		treeText: "Your code and the settings are kept apart. That way the same code can later run in another network too, for example on your server:",
		files: "Folders",
		runTitle: "4. Start it",
		runText: "This command builds and starts all services of the project. It keeps running until you press Ctrl+C:",
		output: "Output",
		runKey: "At its first start the service creates its own key (`node.seed`). Its peer ID, its name in the network, comes from that key. The key is secret; the project's `.gitignore` keeps it out of Git. The first build with Rust takes a few minutes, after that it is quick. In Rust and Go the service can also be reached over QUIC, on the UDP port with the same number; Node.js cannot do that, so the last line is missing there.",
		callTitle: "5. Call it",
		callText: "Open a second terminal in the folder `my-stack`. `--node` says which service you mean:",
		connectText: "You need not type `--node` every time: `node connect` remembers the service for this folder, in the file `admin.target.json`. It is always just one; for another service keep giving `--node` or connect again.",
		wrongText: "If an argument does not fit, the service refuses the call before your code runs. Here `x` is not a number:",
		appTitle: "Or with the desktop app",
		appNote: "The app is there for Windows and Linux: {downloads}. This is how it works there:",
		appSteps: [
			"In the workspace “Nodes”, click “Connect device”.",
			"Under “Or a node on this computer (node.json)”, choose the file `networks/dev/greeter/node.json` and click “Connect”.",
			"Select the node in the list, click `greeter.hello` under “Methods”, enter a name and click “Try it”.",
		],
		addTitle: "6. Add a method of your own",
		addText: "Insert this entry at the end of the list, after `greeter.play`:",
		addSaved: "Saving is enough: `alligator dev` builds the service again and restarts it. If it does not build, you see the error and the previous version keeps running.",
		idText: "Every method has a name and a number (`id`). Only the short number goes over the wire, which saves data. Both may appear only once in a service, and your numbers start at 8; 0 to 7 belong to Alligator itself, for example for presenting rights and for invitations. Never give an old number to another method. In another service you may use the same numbers again.",
		testTitle: "7. Test it",
		testText: "The service comes with tests. They start it with test keys in the same process and call its methods, without a network:",
		nextTitle: "What next?",
		next: {
			"several-services": "let one service call another.",
			docker: "build the service as a container and run it on a server.",
			kubernetes: "several instances behind one address.",
			invitations: "allow someone else to call your service.",
			"load-balancing": "spread calls over several nodes.",
		},
		streams: "An example with all five kinds of methods, also with streams in both directions: {rust}, {go}, {ts}.",
		apiRef: "API reference",
	},
	examples: {
		title: "Guides",
		description: "Step-by-step tutorials for Alligator: first node, methods in Rust, Go and TypeScript, streams, invitations, several services, Docker, Kubernetes, privacy, load balancing, QUIC, browser.",
		lead: "Step-by-step tutorials: what to install, which files to write, how to start it and how to test that it works. Every step was run against the current code; peer IDs, tickets and tokens differ on your computer.",
		all: "All guides",
		need: "What you need",
		needs: {
			cli: "The command `alligator`. You install it with Rust, which takes a few minutes:",
			ts: "Node.js 26 or newer.",
			go: "Go 1.27 or newer.",
			rust: "Rust 1.101 or newer.",
		},
		groups: {
			start: { title: "Getting started", text: "No code, just the command `alligator`: this is where you meet nodes, roots and tokens. Start here." },
			languages: { title: "Your own methods", text: "The same two methods in three languages. Pick the one you know; one is enough." },
			more: { title: "Doing more", text: "Streams, invitations, several services, load balancing, SSH through a node, QUIC and the browser. Each tutorial says at the top what it builds on." },
			run: { title: "Running it", text: "Bring a service to a server: first with Docker, then many times over with Kubernetes. And know which data about others it keeps and how much it manages." },
		},
		stepCount: "{n} steps",
		goal: "At the end you have",
		sketchTitle: "Who talks to whom",
		sketchText: "What happens in this tutorial, from top to bottom. Words in capitals are messages of the protocol: CALL calls a method, NOTIFY does too but gets no answer, ITEM is one part of a stream, DONE the result, ERROR an error with its code. Everything else is not a protocol message: files, texts and commands that you pass on or type in, a page from the web server, or the connection itself.",
		tipsTitle: "Good to know",
		tips: [
			"Each block says which terminal it runs in: Terminal 1 usually runs the node, Terminal 2 talks to it. Blocks labelled “Output” show what should appear; you don't type them.",
			"Where it says `<peer-id>` or `…`, use your own values: peer IDs, tickets and tokens differ on your computer.",
			"On Windows use PowerShell. In Git Bash run `export MSYS_NO_PATHCONV=1` first, otherwise it turns addresses like `/ip4/…` into file paths.",
			"`root init` asks for a passphrase that encrypts the root key; scripts can set it in `ALLIGATOR_PASSPHRASE`.",
			"The command speaks German on German systems and English everywhere else; the outputs here are English, `--lang en` or `ALLIGATOR_LANG=en` gives the same.",
		],
		termsLabel: "Terms: {terms}",
		terms: {
			node: { name: "Node", text: "A program that offers methods and takes calls: on your computer, a server or another device. Every node has its own secret key (`node.seed`)." },
			method: { name: "Method", text: "A function a node offers over the network, with a name such as `admin.status` or `greeter.hello`. Tokens decide who may call it." },
			root: { name: "Root", text: "Your master key, encrypted with a passphrase. It signs tokens, and nodes that trust it accept them. It stays with you and never has to go onto a server." },
			token: { name: "Token", text: "A permission signed by the root: which peer ID may call which methods, and for how long. Kept as a file by whoever calls, or as text `alt1…`." },
			appKey: { name: "App key", text: "Keeps your network apart from others: only nodes with the same app key talk to each other; a token alone is not enough. It is random and in `app.key`." },
			peerId: { name: "Peer ID", text: "The identifier of a node or device, computed from its secret key. Rights always belong to a peer ID; a new key is a new peer ID." },
			ticket: { name: "Ticket", text: "A text `alg1…` or QR code with the peer ID and addresses of a node: who it is and where to reach it. It holds no rights." },
			multiaddr: { name: "Multiaddr", text: "An address written as a path: `/ip4/127.0.0.1/tcp/4100` is the IP address 127.0.0.1 with TCP port 4100. A `/ws` at the end means WebSocket, and `/udp/4100/quic-v1` means QUIC on UDP port 4100." },
			group: { name: "Group", text: "A name for several rights, such as `users`. A token only names the group; what it allows is written at the node, in `access.datalog`." },
			invitation: { name: "Invitation", text: "A text `ali1…`, QR code or link with a one-time code. Whoever redeems it gets a token for the invitation's groups, without you copying any files." },
			relay: { name: "Relay", text: "A node with a public address through which two devices connect that cannot reach each other directly, for example behind routers. The relay can read nothing: the connection stays end-to-end encrypted." },
			service: { name: "Service", text: "Your program, created with `alligator new service`: it starts a node with your methods. Its settings are in a folder of their own." },
			network: { name: "Network", text: "The nodes that trust the same root and share the same app key. `alligator new` creates the network `dev` for your computer; for servers you create your own, such as `prod`." },
			stream: { name: "Stream", text: "A call in which items flow between request and result: from the node to you (source), from you to the node (sink) or both ways (duplex)." },
			schema: { name: "Schema", text: "The description of a method's arguments and result. The node checks every call against it and refuses wrong ones with 400 before your code runs." },
			errorCode: { name: "Error code", text: "A number as in HTTP: 400 wrong arguments, 403 not allowed, 404 unknown method, 499 cancelled, 504 no answer in time. From 1000 on they are your own." },
		},
		prev: "Previous tutorial",
		next: "Next tutorial",
		pagerLabel: "More tutorials",
		charts: "Measurements",
		system: "Operating system",
		steps: "Step by step",
		test: "Test it",
		stop: "Stop and clean up",
		stopText: "Press Ctrl+C in each terminal that runs a node. The folders hold secrets: `node.seed`, `app.key`, `*.root`, `admin.seed` and the token files, and next to each node.json the folders the node creates (`audit/`, `held/`, `revocations/`, `roots/`, `tokens/`). Never check them in; a `.gitignore` for the project:",
		output: "Output",
		terminal: "Terminal {n}",
		readOn: "Read on",
		inRepo: "In the repository:",
		items: {
			"first-node": {
				title: "Your first node",
				summary: "Create a root, set up a node, start it, and let a second device call it.",
				goal: "A running node that only lets in peers with a token from your root, and a second device that may call exactly one method.",
				sides: ["Root", "Node", "Second device"],
				notes: ["in node.json: the node trusts it", "may call admin.status for 7 days", "with token and app key", "allowed", "", "not in the token: refused"],
				intro: "A node offers methods to its peers. The root is your master key: nodes trust it, and the tokens it signs decide who may call what. Here you set up both with the command alligator, start the node, look at it, and let a second device in.",
				needs: ["The command `alligator`, nothing else: this node has only its built-in methods."],
				steps: [
					{
						title: "Create a root",
						text: "`root init` asks for a passphrase and stores the root key encrypted in `my-net.root`; next to it, `my-net.root.id` holds the public root ID (`bq…`) and `my-net.root.revocations` the list of what it has revoked, empty for now. All three belong in the backup. Keep the passphrase: you need it to issue tokens.",
					},
					{
						title: "Set up the node",
						text: "`node init` writes `node.seed` (the node's secret key), `node.json` (its settings), `access.datalog` (rights of groups) and `app.key`. That file holds a random app key. It separates your network from others: only nodes with the same app key can talk to each other. Keep it secret, and give it to further nodes of your network with `--app-key-file`.",
					},
					{
						title: "Look at node.json and check it",
						text: "`mode: closed` lets in only peers with a valid token from one of the `roots`. `listen` says where the node listens; 127.0.0.1 means: only for this computer. `node check` reports all errors at once.",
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
						text: "Over the network, with the peer ID and address from the ticket, the token and the app key. On a real second computer you copy `app.key` there for this.",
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
				goal: "A TypeScript service with a method and a stream that you call from the command line and check with an automated test.",
				sides: ["Command alligator", "Your service"],
				notes: ["", "one call, one answer", "", "a source: items …", "… then the result", "", "does not fit the schema: your code does not even run"],
				intro: "Methods are plain functions with a name, a number and a description of their arguments. `alligator new service` writes a program that starts a node with your methods; Node.js runs the TypeScript files as they are, no build step is needed.",
				needs: ["The command `alligator`.", "Node.js 26 or newer and the TypeScript library."],
				steps: [
					{
						title: "Create a service",
						text: "The folder `my-node` now holds the program (`main.ts`), its methods (`methods.ts`), a test, and in `node/` the settings of the node: port and rights.",
					},
					{
						title: "Write the methods",
						text: "Replace the content of `methods.ts`. `echo` is a call: one answer per call. `count` is a source: it sends items, then a result. IDs 0 to 7 belong to the protocol. `describe` tells callers the arguments and results; the node checks every call against it before your handler runs. `desc` is one text, or one per language: whoever looks at the methods gets the one in their language, otherwise the English one.",
					},
					{
						title: "Start the service",
						text: "`alligator dev` fetches the packages, starts the service and starts it again after each change. The node now offers two methods of its own.",
					},
					{
						title: "Look at the methods",
						text: "In a second terminal in the same folder. `node connect` remembers the node for this folder. `--schema` also shows the arguments and results.",
					},
					{
						title: "Call them",
						text: "Arguments are JSON where they can be, otherwise text. A source prints its items one per line, then its result. Other peers call the same way over the network with a token: see the first node.",
					},
					{
						title: "Rename a method",
						text: "Callers find a method by its name. If `echo` is to be called `say` from now on, it gets the new name and a new ID, and `renamedFrom` offers it for a while under the old name and the old ID as well. Whoever still calls the old name notices nothing; the command, the app and the files of `alligator types` say what the method is called now. Nothing switches by itself: a right for the old name does not count for the new one, so allow both.",
					},
				],
				test: [
					{
						title: "Wrong arguments are refused",
						text: "`42` is a number, not a text, and `count` allows at most 100: the node answers `400` before the handler runs.",
					},
					{
						title: "An automated test",
						text: "Replace the content of `methods.test.ts` too. The test starts a node with your methods and a caller in one process, with fixed test keys, and calls them over 127.0.0.1.",
					},
				],
			},
			"methods-go": {
				title: "Methods in Go",
				summary: "A node in Go with your own methods and error codes, called by the command and tested with go test.",
				goal: "A Go program that offers two methods with an error code of its own as a node, called from the command line and tested with `go test`.",
				sides: ["Command alligator", "Your Go program"],
				notes: ["", "", "", "your own error code", "", "from the schema, before your handler runs"],
				intro: "In Go your program is the node: it loads node.json and offers a list of methods, each a handler that takes a context and the request.",
				needs: ["The command `alligator`.", "Go 1.27 or newer."],
				steps: [
					{ title: "Create a project", text: "`go get alligator.is/go` adds the library (package `alligator`)." },
					{ title: "Create a root and a node", text: "The same as in the first node: a root, and a node that trusts it." },
					{
						title: "Write the program",
						text: "`add` and `div` take two unsigned numbers; the schema in `Describe` makes the node refuse anything else before the handler runs. `div` returns its own error with code 1000. `RunNode` starts the node from node.json with your methods. `desc` is one text, or one per language: whoever looks at the methods gets the one in their language, otherwise the English one.",
					},
					{ title: "Run it", text: "The program prints its peer ID and addresses and runs until Ctrl+C." },
					{ title: "Call the methods", text: "In a second terminal in the same folder, through the local pipe or socket." },
					{
						title: "Errors and their codes",
						text: "1000 and up are your own codes. 400 comes from the schema, 404 means there is no such method.",
					},
					{
						title: "Rename a method",
						text: "Callers find a method by its name. If `add` is to be called `sum` from now on, it gets the new name and a new ID, and `RenamedFrom` offers it for a while under the old name and the old ID as well. Whoever still calls the old name notices nothing; the command, the app and the files of `alligator types` say what the method is called now. Nothing switches by itself: a right for the old name does not count for the new one, so allow both.",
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
				goal: "A Rust program that offers two methods with an error code of its own as a node, called from the command line and tested with `cargo test`.",
				sides: ["Command alligator", "Your Rust program"],
				notes: ["", "", "", "your own error code", "", "from the schema, before your handler runs"],
				intro: "In Rust your program is the node: the crate alligator-is (in code `alligator`) loads node.json and offers your methods with async handlers.",
				needs: ["The command `alligator`.", "Rust 1.101 or newer."],
				steps: [
					{
						title: "Create a project",
						text: "Besides the library: Tokio for async code and Ctrl+C, and `serde_json` to write the schema as JSON.",
					},
					{ title: "Create a root and a node", text: "The same as in the first node: a root, and a node that trusts it." },
					{
						title: "Write the program",
						text: "`add` and `div` take two unsigned numbers; the schema in `describe` makes the node refuse anything else before the handler runs. `div` returns its own error with code 1000. `run_node` starts the node from node.json with your methods. `desc` is one text, or one per language: whoever looks at the methods gets the one in their language, otherwise the English one.",
					},
					{ title: "Run it", text: "The first build takes a few minutes. The program prints its peer ID and addresses and runs until Ctrl+C." },
					{ title: "Call the methods", text: "In a second terminal in the same folder, through the local pipe or socket." },
					{
						title: "Errors and their codes",
						text: "1000 and up are your own codes. 400 comes from the schema, 404 means there is no such method.",
					},
					{
						title: "Rename a method",
						text: "Callers find a method by its name. If `add` is to be called `sum` from now on, it gets the new name and a new ID, and `renamed_from` offers it for a while under the old name and the old ID as well. Whoever still calls the old name notices nothing; the command, the app and the files of `alligator types` say what the method is called now. Nothing switches by itself: a right for the old name does not count for the new one, so allow both.",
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
				goal: "One method of each kind (call, notify, source, sink, duplex), and a feel for how cancelling, timeouts and credits work.",
				sides: ["Command alligator", "Your service"],
				notes: [
					"notify: no answer",
					"",
					"source: the node sends …",
					"… then the result",
					"",
					"sink: you send …",
					"… the node answers at the end",
					"",
					"duplex: both send",
					"",
					"Ctrl+C cancels the call",
				],
				intro: "Every call has arguments and a result. A stream sends items in between: from the node to you, from you to the node, or both ways. Credits keep a fast sender from flooding a slow receiver; every call can be cancelled and has a timeout.",
				needs: ["The command `alligator`.", "Node.js 26 or newer and the TypeScript library."],
				steps: [
					{
						title: "Run the example of the repository",
						text: "One program with a provider and a caller that uses all five kinds. The same example exists in Rust (`cargo run --example streams`) and Go (`go run ./examples/streams` in `go`).",
					},
					{ title: "Create a service", text: "As for methods in TypeScript." },
					{
						title: "Write one method of each kind",
						text: "Replace the content of `methods.ts`; the test in `methods.test.ts` belongs to the old methods, delete it. `kind` says what flows: a call (default), notify (no answer), source (the node sends items), sink (the caller sends items) or duplex (both). `slow` has a deadline: `timeoutS: 2`. What a method writes with `console.log` shows in the terminal of the service.",
					},
					{ title: "Start the service", text: "`alligator run` starts it once, without watching for changes." },
					{ title: "Call and notify", text: "In a second terminal. A notify gets no answer; its line appears in Terminal 1: `log: hello without reply`." },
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
				summary: "Give another device rights with an invitation instead of copying tokens, pass it on the right way, and revoke it.",
				goal: "A laptop that may call your service without you copying a file, an invitation that also works behind routers through a relay, and revoking it.",
				sides: ["You (Terminal 2)", "Service greeter", "Laptop (Terminal 3)"],
				notes: [
					"invitation with a one-time code",
					"as text, QR code or link",
					"redeems the invitation",
					"token for the group users",
					"allowed through the group users",
					"",
				],
				intro: "An invitation (`ali1…`, also as QR code or `alligator://invite/…` link) holds a one-time code. The device that redeems it gets the rights of the chosen groups.",
				needs: ["The command `alligator`.", "The project `my-stack` from “Get started” with the service `greeter`, in any of the three languages."],
				steps: [
					{
						title: "See what is prepared",
						text: "`alligator new service` has already written both: an invitation may give the group `users`, and members of `users` may call every method that starts with `greeter.`. At first nobody is in the group. The service needs no root of yours for this: it creates its own for the tokens it gives.",
					},
					{ title: "Start the service", text: "`alligator run` builds the service and starts it once; `alligator dev` works too." },
					{
						title: "Create an invitation",
						text: "In a second terminal. `node connect` remembers the service, so the next commands need no `--node`. `--net` puts the app key into the invitation. It can be redeemed once within 24 hours; the code is only in this text. Pass it on as a QR code from the screen (`--qr`) or over a messenger with end-to-end encryption, to a server over SSH, not by e-mail or text message: whoever reads it on the way can redeem it, and whoever swaps it stays unnoticed. If you want to admit each redemption yourself, add `--confirm` and answer in `alligator invite confirm`.",
					},
					{
						title: "Accept it on the other device",
						text: "In a third terminal, in the folder above `my-stack`. On a real second computer it works the same, once the service listens on an address that computer can reach instead of 127.0.0.1. `node init --invite` creates a node with the app key from the invitation and redeems it. The laptop then holds a token for the group `users` in `laptop/held/`; programs with this node use it when they call the service. Without `--listen` this node only calls others and cannot be reached itself.",
					},
					{
						title: "Your own devices",
						text: "`--device` invites a device of your own: both nodes exchange their invitation roots and may call each other's groups. So this one gets an address with `--listen`. When you accept, `--device` confirms that the invitation comes from a device of your own. Take special care when you pass on such an invitation: the device may do everything your other devices may.",
					},
					{
						title: "Behind a router: a relay",
						text: "If the other device cannot reach your service because it is behind a router, a relay helps: a node on a computer with a public address through which both connect. `serve` turns it on. The relay belongs to the same network, so it gets the file `app.key`. With `guests`, devices without a right at the relay may connect for a short time too; then the invitation is all they need. Each such connection ends after 3 minutes or 256 KiB, and the relay then also carries traffic of strangers. Without `guests` every device needs a token there, otherwise accepting says that the relay lets no guests through.",
					},
					{
						title: "Register the service",
						text: "The service needs a right at the relay, hence the token; `tokens put` puts it into its folder `held/`. After a restart it keeps a connection to the relay. After accepting, both sides look for a direct way and then no longer need the relay. This does not work behind every router: if a device is to work over the relay for good, give it a token too, with `--right node.relay.connect`.",
					},
					{
						title: "Invite over the relay",
						text: "New invitations now contain the address of the relay. Everything else stays as above: `--net` puts the app key into the invitation, and `node init --invite` redeems it, now over the relay. With `--device` it works the same way for a device of your own.",
					},
				],
				test: [
					{ title: "List the invitations", text: "The list shows who redeemed which invitation." },
					{
						title: "Call the service from the laptop",
						text: "In Terminal 3: `--as laptop` calls with the identity of the laptop and the token in `laptop/held/`. The peer ID of the service is the one after `from` above.",
					},
					{
						title: "Change what a single device may do",
						text: "`regroup` gives the laptop other groups, without a new invitation. The invitation may only give groups in `invite.groups`, so add the new one there first, give it rights in `access.datalog`, and start the service again. What is taken away ends at once, and the invitation is closed as well. The laptop fetches its new token itself.",
					},
					{ title: "Revoke it", text: "The token of the laptop stops working at once: the same call from Terminal 3 now fails." },
				],
			},
			"several-services": {
				title: "Several services in one project",
				summary: "Let one service call another: allow it with one command, call it by its name, take it back.",
				goal: "Two services of which exactly one may call the other, by name and with a token you can renew and take back.",
				sides: ["You", "guests", "greeter"],
				notes: ["token: guests may call greeter.*", "", "by name, with the token", "", "", "", "not the other way round"],
				intro: "The services of a project may not simply call each other. You allow each pair with one command. If someone breaks into a service, they reach only the services it was allowed to call. Here a new service `guests` asks the `greeter` from “Get started”.",
				needs: [
					"The command `alligator` and the project `my-stack` from “Get started” with the service `greeter`, in any language.",
					"Rust 1.101 or newer for the new service. The code for Go and TypeScript is in step 6.",
				],
				steps: [
					{
						title: "Create the second service",
						text: "`guests` gets its own folder, its own port and its own settings.",
					},
					{
						title: "Allow the call",
						text: "First the service that calls, then the one that is called. The command asks for the passphrase of the network `dev`. `guests` gets a token for all methods that start with `greeter.`, and for nothing else.",
					},
					{
						title: "What has changed",
						text: "`greeter` now stands under `peers` in the settings of `guests`, with its peer ID and address packed into one text. So the name is enough in your code. The token is in the folder `held`; it never ends up in Git.",
					},
					{
						title: "Call the other service",
						text: "`named_call` finds the service by its name, connects when needed and calls the method. For this it needs the running node; every call brings it along: `c.node`.",
					},
					{
						title: "Start both",
						text: "If `alligator dev` is still running, stop it with Ctrl+C first, so that it finds the new service.",
					},
					{
						title: "The same in Go or TypeScript",
						text: "If you created `guests` with `--lang go` or `--lang ts`, this is the code instead of step 4. There the node is `r.Node` and `c.node`.",
					},
					{
						title: "Renew the token",
						text: "A token is valid for at most 90 days. The same command replaces it with a new one. A running service notices it within ten seconds, you need not restart anything. From 14 days before the end it writes a line into its output. If the token is missing or has ended, the error of the call says so.",
					},
					{
						title: "See who may call whom",
						text: "Per network the list shows each permission and how long it lasts; from 14 days before the end on it counts the days. Below are the rights of the groups. Peers get into the group `users` by an invitation. No service has to run for this.",
					},
					{
						title: "Pass the project on to others",
						text: "The network `dev` belongs to your computer and is not in Git. Whoever gets the project creates one of their own once, with their own keys and their own passphrase; nobody needs anything from you for this. `alligator allow` has noted in `project.json` who may call whom, so the same permissions hold there right away. After that, go on with `alligator dev`.",
					},
					{
						title: "On servers",
						text: "In a network for servers every service creates its key there, so your computer does not know it. Start both services on their servers; each shows its peer ID. Enter it once, for `greeter` with the address of its server. After `allow`, copy `node.json` and the folder `held` from `networks/prod/guests` to the server of `guests` and start it again. We tried this step with both services on one computer, not with two servers.",
					},
					{
						title: "Several instances",
						text: "If `greeter` runs on several servers, each instance has a key of its own. Note every further one with `--also` and allow the call again. `named_call` then spreads the calls over all of them and takes another one if one is down; the code stays the same. If `guests` has several instances itself, all of them get the same folder: each takes only its own token from it.",
					},
				],
				test: [
					{
						title: "Call it",
						text: "In a second terminal in the folder `my-stack`: `guests` asks `greeter` and adds its own words.",
					},
					{
						title: "Everything else stays forbidden",
						text: "`--as` calls with the key and the tokens of a service. `guests` may call the methods of `greeter`, but not its administration. The peer ID is the one of `greeter` from the output of `alligator dev`.",
					},
					{
						title: "Not the other way round",
						text: "`greeter` got no right to call `guests`. The peer ID here is the one of `guests`.",
					},
					{
						title: "Take the permission back",
						text: "`deny` revokes every token this permission ever had, also renewed ones and copies of them, and removes the name from the settings of `guests`. The method `guests.welcome` now fails: at first with 403, and with 500 once `alligator dev` has started `guests` again, because it no longer knows the name. This is no lasting ban: rights from other tokens and from invitations stay. `alligator allow guests greeter` allows it again. For services on servers `deny` says which files belong where; until then their old tokens still count there.",
					},
				],
			},
			docker: {
				title: "A service in Docker",
				summary: "Build a service as a container, start it and allow another computer to call it.",
				goal: "A service as a Docker container whose key lives outside the image, and another computer that may call exactly its methods.",
				sides: ["Root prod", "Caller", "Container greeter"],
				notes: ["may call greeter.*, at most 90 days", "over port 4100", "", "", "not in the token"],
				intro: "A service needs two things to run: its program and the folder with its settings. The program goes into a Docker image, the folder is mounted from outside. That way no key is ever in the image, and you can use the same image in every network.",
				needs: [
					"The command `alligator` and Docker.",
					"The project `my-stack` from “Get started” with the service `greeter`, started at least once with `alligator dev`. That creates the file with the exact package versions the Dockerfile needs.",
				],
				steps: [
					{
						title: "Create a network for the server",
						text: "The network `dev` is only for your computer. For real use you create one of its own, with its own root and passphrase. Your service gets its settings there right away; in it, the service listens on all addresses instead of only 127.0.0.1. The app key of the network is random and in `app.key`. Git does not take this file: back it up together with the root.",
					},
					{
						title: "Build the image",
						text: "`alligator new service` has already written the `Dockerfile`. It builds in a first container and puts only the finished program into the image. So your server needs neither Rust nor Go.",
					},
					{
						title: "Start the container",
						text: "`-v` mounts the folder with the settings as `/node`. At its first start the service creates its key there. Keep this folder: without it the service would have a new peer ID at the next start. On Linux the user 1000 must be allowed to write to it; if your user number is different, first run `sudo chown -R 1000 networks/prod/greeter`. The second `-p` is for QUIC; a service in Node.js does not need it. On Windows the service says that others can read its key: a Windows folder always looks like that inside a container. There the rights count that the folder has in Windows.",
					},
					{
						title: "Give the other computer an identity",
						text: "Nobody may call the service yet. First the caller shows who it is. Here we play the caller in a second terminal, in a folder outside the project.",
					},
					{
						title: "Give it a right",
						text: "This token allows exactly this caller all methods that start with `greeter.`, and nothing else. It is valid for at most 90 days. It is signed with the root of the network `prod`; the command asks for its passphrase.",
					},
					{
						title: "Connect",
						text: "Copy `greeter.token` and `networks/prod/app.key` into the caller's folder. The peer ID is in the output of the container. `node connect` remembers all of it, after that the name of the method is enough.",
					},
					{
						title: "With Docker Compose",
						text: "Instead of the long commands you describe everything in one file next to `project.json`. More services are simply added, each with its port and its folder.",
					},
					{
						title: "On the real server",
						text: "Two things go there: the image (for example through a registry) and the folder `networks/prod/greeter`, which also holds the app key. Open port 4100 in the firewall for TCP and UDP and connect to the address of the server instead of 127.0.0.1. The root stays with you.",
					},
				],
				test: [
					{
						title: "Call it",
						text: "The allowed method answers, the service refuses any other.",
					},
					{
						title: "Restart it",
						text: "The peer ID stays the same because the key is in the folder.",
					},
					{
						title: "Stop it",
						text: "The service closes its connections and is gone in less than a second.",
					},
				],
			},
			kubernetes: {
				title: "Several instances in Kubernetes",
				summary: "Run a service several times behind one address and scale it automatically.",
				goal: "A service in several instances behind one address that grows with the load and gets a new version without downtime.",
				sides: ["Caller", "Load balancer", "Instance 1", "Instance 2"],
				notes: ["one address, one peer ID", "", "next connection", "may land at another instance", "same key, same answer"],
				intro: "All instances share one key. From outside they are therefore a single node with one peer ID and one address, and Kubernetes may start and stop instances as it likes. This suits services that store nothing themselves, for example for converting or computing.",
				needs: [
					"The tutorial “A service in Docker”: the network `prod`, the key in `networks/prod/greeter` and the caller's folder with token and app key.",
					"The command `alligator` from version `2.0.0-alpha.2` on.",
					"A Kubernetes cluster of version 1.30 or newer and `kubectl`. The cluster in Docker Desktop is enough to try it.",
				],
				steps: [
					{
						title: "Raise the limits per IP",
						text: "A node limits how much comes from a single IP address. Behind Kubernetes it often sees all callers under the same address and would shut the door after a few calls. So add `limits`; the values are a start, adapt them to your load. `closeWaitS` sets how many seconds a running call still gets when Kubernetes stops an instance; without the entry it is two.",
					},
					{
						title: "Build the image",
						text: "A real cluster takes the image from a registry: then give it a name like `registry.example.com/greeter:1`, upload it with `docker push` and use that name in `greeter.yaml`.",
					},
					{
						title: "Store the settings and the key",
						text: "The secret holds `node.json`, `access.datalog`, `app.key` and `node.seed`. If you change a file later, create it again and restart the instances with `kubectl rollout restart deployment/greeter`. The second secret is still empty: revoked tokens go in there later. Once you have renewed the network key, `renewals.key` is in the same folder and gets into the secret this way.",
					},
					{
						title: "Write the description",
						text: "Two instances with a load balancer in front. The small container that runs first copies the settings, because the node writes into its folder and a secret is read-only. `preStop` waits eight seconds before stopping so that no call is lost. `terminationGracePeriodSeconds` must be longer than these eight seconds and `closeWaitS` together, otherwise Kubernetes ends the instance in the middle of a call.",
					},
					{
						title: "Start it",
						text: "The address for your callers is under `EXTERNAL-IP`. In Docker Desktop use 127.0.0.1.",
					},
					{
						title: "Scale automatically",
						text: "Kubernetes starts more instances when the CPU is above 70% on average, here ten at most. Your cluster needs the Metrics Server for this. We had this file only checked by the cluster, not tried under load.",
					},
					{
						title: "Roll out a new version",
						text: "Kubernetes replaces the instances one after another, and the service stays reachable.",
					},
					{
						title: "Revoke a token",
						text: "For example when a computer with a token gets lost. The command writes all revocations of your root into the folder of `greeter`; from there they go into the secret, and after the restart every instance knows them, later ones too. `alligator node revocations put` is not enough here: it reaches only one instance, and the folder of that one is empty after a restart. If all you have left is the revocation ID from `alligator token show`, pass it instead of the file. A secret has room for almost 300 revocations.",
					},
					{
						title: "Each instance with its own key",
						text: "If the instances should call each other or keep data of their own, use this StatefulSet instead of `greeter.yaml`. Each instance makes its own key at its first start and keeps it in its volume. `dht` switches on the DHT, an address book the instances keep together: with it they find each other by peer ID, even when their IP changes. The name `greeter-peers` gives them their first contacts.",
					},
					{
						title: "Start the instances",
						text: "Leave `node.seed` out of this secret, otherwise all of them would have the same key. `app.key` belongs in it, because all of them are in the same network, and so does `renewals.key` once the network key was renewed. The revocations come from the same secret as above; after a change, restart with `kubectl rollout restart statefulset/greeter-peers`. Let the readiness probe check only the port, not the DHT, and keep `publishNotReadyAddresses: true` and `podManagementPolicy: Parallel`: otherwise the instances wait for each other at the first start, in the worst case forever. With a token for `admin.`, `alligator node dht lookup <peer-id>` shows you which address the DHT names.",
					},
					{
						title: "Good to know",
						text: "A connection stays with its instance; only the next one is distributed. Invitations, revocations and changes through `alligator node …` apply only in the instance that receives them: use tokens from the root here and change the files. If every instance needs its own data, use the StatefulSet above; each then has its own key and its own peer ID. The same applies if your service calls other nodes itself: two callers with the same key push each other out there, and calls fail.",
					},
				],
				test: [
					{
						title: "Call it",
						text: "With the token and the app key from the Docker tutorial. The peer ID is the same as there.",
					},
					{
						title: "Scale by hand",
						text: "All four instances answer under the same address. If the autoscaler runs, it changes the number again afterwards.",
					},
					{
						title: "Clean up",
						text: "This removes the instances, the address and the secrets. The key in `networks/prod/greeter` stays.",
					},
					{
						title: "Clean up the StatefulSet",
						text: "Only needed if you started it. You delete the volumes separately, and the keys of the instances go with them.",
					},
				],
			},
			privacy: {
				title: "Privacy: periods, access requests, deletion",
				summary: "See what a node writes down about others, set how long it stays, answer requests and delete.",
				goal: "A node whose log stays for as long as you need it, and the two commands for the day someone asks about their data.",
				sides: ["You, at the node's computer", "Node", "Second device"],
				notes: ["new periods, from the next start on", "", "everything about this peer ID", "delete what does not have to stay", "", "the same over the network", "only at the node itself"],
				intro: "A node keeps an audit log: refused calls, invalid tokens, refused connections and errors. It holds pseudonyms instead of peer IDs, sometimes an IP address, never the content of a call. Even that can be data about people. Here you see what the node writes down, how long it stays, and how you answer when someone asks for their data or wants it deleted.",
				needs: ["The tutorial “Your first node”: the node in `first-node` runs in terminal 1, and the second device has called it before."],
				steps: [
					{
						title: "See what is in the log",
						text: "Each line: time, kind, the pseudonym of the peer and what it was about. The IP address is there only for connections. The log is in `audit/` next to node.json; the node truncates the IP addresses after 7 days and deletes the entries after 30. In the app you find the same under “Log”.",
					},
					{
						title: "Set the periods",
						text: "If you need others, set them in days: `log.keepDays` (1 to 730) for the whole entry, `log.ipDays` (0 to 730, at most as much as `keepDays`) for the full IP address; 0 truncates it when it is written. Then restart the node in terminal 1. Keeping entries longer means more data about others: for more than 30 days you need a reason (GDPR, Swiss DSG). Shorter periods delete what is older at the next start; longer ones bring nothing back. In the app these are two sliders in the settings of the node.",
					},
					{
						title: "Answer a request",
						text: "If someone asks what you have about them, you need their peer ID. The command prints as JSON everything this node has stored about it: log entries, tokens, keys, invitations, addresses and open connections. Ask several nodes one by one.",
					},
					{
						title: "Delete",
						text: "`deleted` counts what is gone, `retained` what stays. The log entries stay until the end of their period, because they serve security; `log-until` says when the last one goes (milliseconds since 1970). With the token, access is gone too, until the device presents it again. If it should no longer be able to, revoke the token.",
					},
					{
						title: "Write down accesses, only if you have to",
						text: "By default the node does not write down who was connected and what was called. If you have to be able to prove that, with health data for example, switch it on with `log.access` and restart the node. `open` stands for a connection, `call` for a call with the name of the method, never its content. The two lines with `local` and `admin.log` are you yourself. This is much more data about others: tell people that you do it. These entries have the same periods, and they never push out refused calls. `log.access=false` switches it off again; in the app it is a switch below the two sliders.",
					},
					{
						title: "An overview for your records",
						text: "Many companies have to write down which data they process and what for (Art. 30 GDPR, Art. 12 Swiss DSG). `alligator privacy report` gives you the basis: per node what it stores, where, for how long and who gets it. The command only reads node.json, the node need not run; in a project it takes all nodes. The purpose, the legal basis and who is responsible only you know, so there are gaps for them at the top. Keys, tokens and peer IDs are never in it. With `--json` programs can read it.",
					},
				],
				test: [
					{
						title: "It does not work over the network",
						text: "Someone who takes over a node from afar could otherwise have their traces deleted with a short period. Try it: the node allows management from afar, the second device even has the right to it, and still the node refuses new periods. Restart it in terminal 1 in between.",
					},
					{
						title: "The attempt is in the log",
						text: "Afterwards you switch management from afar off again.",
					},
				],
			},
			performance: {
				title: "Measurements: Alligator and HTTPS",
				summary: "The same calls over Alligator and over HTTPS, measured on the same computer.",
				goal: "The measurements of Alligator and HTTPS side by side, and the program that takes them on your computer.",
				sides: ["Caller", "Node", "HTTPS server"],
				notes: ["a short text there", "… and back", "", "the same over HTTPS", ""],
				intro: "How many calls does a node manage? A program in the repository measures it and makes the same calls over HTTPS too, so that you can place the numbers. Only the call itself is compared, over a direct, encrypted connection. Finding other nodes and the way through routers or over a relay are not part of it.",
				needs: ["To measure yourself: Rust 1.101 and Go 1.27 or newer."],
				charts: [
					{ title: "One call after the other", text: "Calls per second. Each starts after the answer to the one before.", unit: "/s" },
					{ title: "64 calls at once", text: "Calls per second. Alligator and HTTP/2 use one connection for this, HTTP/1.1 opens 64.", unit: "/s" },
					{ title: "Answer time with 64 calls at once", text: "Milliseconds, less is faster. First value: half of the answers came this fast. Second: 99 of 100 came this fast.", unit: " ms" },
					{ title: "Throughput", text: "This much data goes over one connection per second, in items of 60 KiB. With Alligator this is a stream.", unit: " MB/s" },
					{ title: "New connection with one call", text: "Milliseconds, less is faster. With Alligator (profile `pq`) both sides check each other, with HTTPS only the caller checks the server.", unit: " ms" },
				],
				steps: [
					{ title: "Measure everything", text: "Get the repository. The program first builds what it needs and then measures for about 12 minutes. Every measurement runs three times, the median counts. Let nothing heavy run beside it. Your values are different: they depend on the computer." },
					{ title: "Measure only a part", text: "`--only` picks the languages, `https` in it adds HTTPS. `--what` picks the measurement: `one`, `many`, `data` or `dial`." },
				],
				test: [
					{ title: "Try it briefly", text: "With `--quick` every measurement runs only once and short. This shows that everything works; the values do not count." },
				],
			},
			"load-balancing": {
				title: "Load balancing",
				summary: "Three nodes offer the same method; calls go to the one with the most room, to a group, or to a zone.",
				goal: "Three nodes with the same method, and calls that go to the least busy one, can be limited to a zone and survive a node going down.",
				sides: ["Caller", "a", "b", "c"],
				notes: ["a has the most room", "", "with --group zone:de: only c", "", "a goes down", "b takes over", ""],
				intro: "Nodes can report how busy they are. A call that several nodes could take then goes to the one with the most room. You can say what the call needs, such as a GPU, and limit it to a group of nodes, for example a zone like `zone:ch`.",
				needs: ["The command `alligator`.", "Node.js 26 or newer and the TypeScript library."],
				steps: [
					{
						title: "Create a service and a root",
						text: "The program that `alligator new service` writes starts one node. Here it runs three times, each time with other settings; the prepared folder `node` stays unused.",
					},
					{ title: "Create three nodes", text: "Same root, one folder and port each. The first node makes a random app key; the others get it from its file `a/app.key`." },
					{
						title: "Switch on load reports",
						text: "Add `\"load\": true` to `a/node.json`, `b/node.json` and `c/node.json`. Without it a node reports nothing.",
					},
					{
						title: "Write the method",
						text: "Replace the content of `methods.ts`. The method is the same on every node; it answers with the name of the node's folder.",
					},
					{
						title: "Start the three nodes",
						text: "One terminal each, all in the folder `lb`. `alligator run` starts a service with the one folder that holds its settings. For several nodes, start the program yourself and give it the path of each `node.json`.",
					},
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
						text: "`must` names what a node must have, `should` what would be better, and `important` what counts most when comparing. No node here has a GPU, so there is no provider (503).",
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
			"port-forwarding": {
				title: "Forwarding ports: SSH and other programs",
				summary: "Reach a program that does not know Alligator through a node: SSH, a database, a web server in your home network.",
				goal: "An SSH login that runs through your node, without SSH's port being open to the network, and a token that is good for nothing else.",
				sides: ["SSH program", "Second device", "Node", "SSH server"],
				notes: ["only on this computer", "with the token for “ssh”", "the node connects", "the bytes of SSH", "", "another target", "not in the token: refused"],
				intro: "A node can lead its peers to programs that run on its computer or in its network. It names them in node.json; everything else stays closed, because the caller gives only the name, never an address. The connection is encrypted, gets through routers and over a relay, and each one needs the right to it. The example takes SSH; a database or a web server works the same way. It works with TCP only.",
				needs: ["The tutorial “Your first node”: the folder `first-node` with the node, and the second device in `device-b`.", "The command `alligator` from version `2.0.0-alpha.2` on.", "An SSH server on the computer of the node. Without one, take another program with a TCP port."],
				steps: [
					{
						title: "Name the target",
						text: "Stop the node, add `forward` to `node.json` and start it again. The name is up to you, the target is `<host>:<port>`. The note of `node check` matters: the SSH server sees only your node, not the device behind it. SSH still asks for a key or a password. Some databases do not when you come from 127.0.0.1; then only the token protects them.",
					},
					{
						title: "A token for this target only",
						text: "`--forward ssh` allows this one forwarding and nothing else, no other method of the node either. Name several targets with several `--forward`.",
					},
					{
						title: "Remember the node",
						text: "With `node connect` the second device remembers address, token and app key in its folder. The other commands there then work without them.",
					},
					{
						title: "Through a port",
						text: "The command listens on port 2222, only on this computer, and leads every connection to the target. While it runs, every program on this computer can use the port. With another address, such as `--listen 0.0.0.0:2222`, other computers can too, with your right; the command warns about it.",
					},
					{
						title: "Or without a port, for SSH only",
						text: "SSH can run its connection through a command. Then no port is open on your computer and `ssh home` is enough; `scp`, `sftp` and `git` work the same way. For `<path>` put in the full path, on Windows with `/` instead of `\\`.",
					},
				],
				test: [
					{ title: "Another target is refused", text: "The token is good for `ssh` only. The device does not learn which other targets the node has. The refusal is in the audit log of the node." },
					{
						title: "Revoking also ends what is running",
						text: "Leave an SSH session open and revoke the token. The node ends it within about two seconds. The same happens when the token expires.",
					},
				],
			},
			quic: {
				title: "QUIC next to TCP",
				summary: "Make a node reachable over QUIC as well, and see what a connection runs over.",
				goal: "A node you reach on the same port over TCP and over QUIC, and a call that takes QUIC and falls back to TCP where UDP does not get through.",
				sides: ["Second device", "Node"],
				notes: ["QUIC first", "", "", "", "nobody answers here", "TCP too after 250 ms", "", ""],
				intro: "QUIC delivers data reliably like TCP, but runs over UDP. Every call has a stream of its own in it: when a packet is lost, only the call it belongs to waits. Over TCP all of them wait. You turn QUIC on with a second address in node.json; methods, tokens and encryption stay the same. Nodes in Rust and Go, the command `alligator` and the app can do it. Node.js and browsers skip the address and take TCP or WebSocket.",
				needs: [
					"The tutorial “Your first node”: the folder `first-node` with the node, and the second device in `device-b`.",
					"The command `alligator` from version `2.0.0-alpha.3` on. Rust needs a C compiler to build it.",
				],
				panels: "Packets lost:",
				charts: [
					{ title: "One call after the other", text: "Milliseconds, less is faster. First value: half of the answers came this fast. Second: 99 of 100 did. For all measurements here two nodes run under Linux on one computer; a packet takes 20 ms there and back, and as many as chosen above are lost each way.", unit: " ms" },
					{ title: "Time to answer at 200 calls per second", text: "Milliseconds as above. Every call starts at its time, even while earlier ones wait for their answer.", unit: " ms" },
					{ title: "64 calls at once", text: "Milliseconds as above, over one connection. Without a delay, on one computer, the work of the node is what counts: there Rust manages 129,000 calls per second over TCP and 30,000 over QUIC, Go 96,000 and 31,000.", unit: " ms" },
					{ title: "Throughput", text: "This much data goes through a stream per second, in pieces of 60 KiB.", unit: " MB/s" },
					{ title: "New connection until the first answer", text: "Milliseconds; half of them were this fast. The two nodes know each other already. Without loss that is three times there and back: for the connection, for the handshake (profile `pq`) and for the call.", unit: " ms" },
					{ title: "The very first contact", text: "Milliseconds as above, but between nodes that have never met. They fetch the key, the token and the list of methods once; without loss that is seven times there and back.", unit: " ms" },
				],
				steps: [
					{ title: "Add the second address", text: "Stop the node, extend `listen` in `node.json` and start it again. `/udp/4100/quic-v1` means QUIC on UDP port 4100. The number may be the same as for TCP. Leave the TCP address in place, for those who cannot do QUIC or are in a network that blocks UDP. A service in Rust or Go that you create with `alligator new service` has both addresses from the start." },
					{ title: "Create the ticket again", text: "A ticket names the addresses the node had when it was made. The new one names both. Whoever looks for the node by its peer ID alone finds both addresses in the DHT; the search in the LAN (mDNS) names only the one for TCP." },
					{ title: "Watch who connects", text: "`node peers --live` shows every connection as it opens or closes. The end of the line says what it runs over: `over=quic`, `over=tcp` or `over=ws`. Your own command talks to the node on the same computer and is listed as `local`. Leave it running." },
					{ title: "Call the node", text: "The second device now has two addresses and starts with QUIC. If nobody answers there for 250 ms, it tries TCP as well; the connection that is ready first stays. The last two lines appear in terminal 2." },
					{ title: "On a server", text: "With `0.0.0.0` the node accepts connections from the network. The firewall then has to let port 4100 through for TCP and for UDP; with Docker you publish both: `-p 4100:4100 -p 4100:4100/udp`. If `alligator run` says that Linux gives the QUIC port little room, the node runs all the same; the message names the setting that gives it more. If a node should never connect to others over QUIC, its node.json says `\"connect\": { \"quic\": false }`." },
					{ title: "When only the newest value counts", text: "With movements in a game or with readings nobody should wait for a lost value once there is a newer one. A new service has the example `play` for this. One entry in the description of the method is enough: `delivery` with the value `fast`, for streams and notify. Over QUIC every item then goes on its own and is not sent again. It can be missing, even the last one, but never comes twice and never in the wrong order; with its frame it has at most 1024 bytes. What has to arrive belongs in the result or in another method. In a measurement with Go 5 of 100 packets were lost, and there and back they took 40 ms: 99 of 100 ordinary items were at most 119 ms old when they arrived, fast ones 21 ms. Over TCP, WebSocket and with Node.js everything still goes through the connection in order, only the sender does not wait: a new item takes the place of one that has not gone out yet." },
					{ title: "Several items that belong together", text: "Sometimes several items belong together, for example the pieces of a picture. Then the newest one is not enough. `queue` says how many items of a call may wait in each direction at most, from 1 to 256; without it, it is one. If more come, the oldest is dropped. Over QUIC items can overtake each other on the way. One that was overtaken is normally dropped; with `ordered: false` it still arrives, but after the later ones. So number the pieces, because Alligator does not supply a number: then you can sort them and tell whether all are there. Items can still be missing, and if memory gets short, fewer than `queue` wait. When the stream ends, whatever still waits is dropped; leave it open until everything has arrived. Over TCP, WebSocket and a relay, as many items as `queue` may also be on the way at the same time. There it should be at least as large as what you send during one trip there and back: at 600 items a second and 100 ms that is 60. Do not make it larger than needed, because the more items wait, the older they are when they arrive. Both exist from `2.0.0-alpha.4` on; older nodes ignore them. If the receiver has `2.0.0-alpha.4`, at most 16 items are on the way." },
					{ title: "Noticing a slow line", text: "If the line is slower than what you send, everything piles up on the way, and each item arrives later than the one before. With `streamPace` at most as much piles up there as gets through in the given time, here 50 ms. The rest waits on your side, and beyond `queue` the oldest is dropped. `streamLine` says whether the line is too slow right now and how many bytes per second it takes: then send less, for example a smaller picture, before something is missing. Too slow means: items take longer than at best, and on your side one has already waited for at least half of the given time, here 25 ms, or one has just been dropped. That the trip varies over Wi-Fi is not enough for that. If you send the same to several, decide for each receiver on its own: what `streamLine` says depends on how fast that one confirms, and otherwise one of them makes the picture smaller for all. Call `streamPace` before the first item. Over QUIC the items then go over the stream if `queue` is above 16, and what is lost on the way is sent again." },
				],
				test: [
					{ title: "Without UDP it takes TCP", text: "For QUIC the call gets a port nobody listens on, as behind a firewall that blocks UDP. It takes a quarter of a second longer, and terminal 2 shows `over=tcp`." },
				],
			},
			"network-key": {
				title: "Renewing the network key",
				summary: "Somebody has left or a device is gone: give the network a new key that spreads by itself.",
				goal: "A network with a new key in which an excluded service no longer reaches anybody, while all others go on without interruption.",
				sides: ["You", "greeter", "guests"],
				notes: ["new file next to node.json", "as soon as both are connected", "the new key: guests has a valid token", "", "guests is excluded", "no answer any more"],
				intro: "All nodes of a network have the same app key. Whoever knows it finds them and sees when they run. It does not let anybody call anything; that takes a token. When a person or a device goes, finding should end, too: you give the network a new key. It applies after 7 days, and until then it goes from node to node, to everybody with a valid token. Whoever is excluded does not get it.",
				needs: [
					"The tutorial “Several services in one project”: the project `my-stack` with `greeter` and `guests`; `alligator dev` runs in terminal 1.",
					"The command `alligator` from version `2.0.0-alpha.2` on.",
				],
				steps: [
					{
						title: "See what applies",
						text: "The running node says since when its key applies, who may renew it and who is excluded. It never shows the key itself.",
					},
					{
						title: "Make a new key",
						text: "The command asks for the passphrase of the network, because the renewal is signed with the root. For 7 days nothing changes. A device that was off for longer still gets in with the old key until 90 days after the switch and fetches the new one while doing so.",
					},
					{
						title: "Exclude somebody",
						text: "Instead of a service, a peer ID works, too. As soon as the nodes know of it, they close the connection and accept none any more. The excluded one can still find them until the new key applies. If something was stolen, add `--fast`: then it applies after one hour. Whoever is off at that time finds the others afterwards only through addresses they know. With `--readmit` you let somebody in again. An exclusion stays even if you later exclude the one who said it; so after a theft look at the list and readmit whom the thief has excluded.",
					},
					{
						title: "On servers",
						text: "A server is not on your computer, so you copy the file there. One is enough if it is connected to the others: it passes the key on, without a new start. In Kubernetes `renewals.key` goes into the secret as well. What an instance hears from others after that it forgets when it restarts, and asks for it again.",
					},
					{
						title: "Nodes of people, without a project",
						text: "Where somebody invites others with invitations, the network has no root. There the node that invites renews the key: with `node key`, or in the app under “Access”, “Advanced”, “Network key”. If you report an own device lost, it does so by itself, and the new key applies after one hour. Report it quickly and on each of your devices: until then a thief can do everything with it that you can, including excluding your other devices. If that has already happened at one of your guests, they need a new invitation and a new folder.",
					},
				],
				test: [
					{
						title: "The excluded one no longer gets in",
						text: "Its token is still valid, but the connection itself already fails. It does not learn why.",
					},
					{
						title: "Readmit",
						text: "That is a new key, too. `guests` needs a token all the same; its own is still valid.",
					},
				],
			},
			browser: {
				title: "In the browser over WebSocket",
				summary: "A static web page connects to a node and calls its methods, streams included.",
				goal: "A web page that connects to your node over WebSocket, calls its methods and cancels a stream, without ever seeing a root key.",
				sides: ["Web server", "Page in the browser", "Node"],
				notes: ["only the page, no keys", "with ticket and token", "", "", "", "", "Cancel stops it"],
				intro: "The TypeScript library also runs in browsers. A page connects over WebSocket with a ticket and a token; it never holds a root key. If the page is served over https, the node must be reachable encrypted as well: at an address with `/tls/ws` or behind a reverse proxy with TLS.",
				needs: ["The command `alligator`.", "Node.js 26 or newer, git, Python (or any static web server) and a browser."],
				steps: [
					{
						title: "Build the browser library and the page",
						text: "The library becomes plain JavaScript without a bundler; the page is the example of the repository.",
					},
					{
						title: "Create the node",
						text: "A service in its own folder, so that the web server never serves `node.seed` or the root. The methods come from the example of the repository. `my-net` is the app key already filled in on the page. The command warns that it can be guessed; to try things on your computer it is enough.",
					},
					{
						title: "Set root, addresses and origin",
						text: "In `web-node/node/node.json`: `roots` gets the ID that `root init` has just printed. `listen` gets two addresses, the one with `/ws` is for browsers. `ws.origins` allows the page; without it the node refuses every browser.",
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
			{ title: string; summary: string; intro: string; goal: string; sides: string[]; notes: string[]; needs: string[]; panels?: string; charts?: { title: string; text: string; unit: string }[]; steps: { title: string; text: string }[]; test: { title: string; text: string }[] }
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
