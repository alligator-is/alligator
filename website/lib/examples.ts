/**
 * The tutorials, for now as skeletons: what each will show, a first snippet and where to read on.
 * Snippets follow the examples in the repository (`examples/`, `js|go|rust/examples/streams`).
 */
export type Example = {
	slug: string
	title: string
	summary: string
	intro: string
	/** What the full tutorial will walk through. */
	outline: string[]
	code?: { label: string; text: string }
	/** Sections of the specification, by number. */
	spec: string[]
	/** Files in the repository to look at meanwhile. */
	files: string[]
}

export const EXAMPLES: Example[] = [
	{
		slug: "first-node",
		title: "Your first node",
		summary: "Create a root, set up a node and start it with the command alligator.",
		intro: "A node offers methods to its peers. The root is your master key: nodes trust it, and the tokens it signs decide who may call what. The command alligator sets up both and runs the node with the engine of your choice (rust, node or go).",
		outline: [
			"Install the command alligator.",
			"Create a root and keep its passphrase safe.",
			"Set up a node: app key, addresses to listen on, the trusted root.",
			"Start the node and look at its methods with $describe.",
			"Issue a token and a ticket so that a second device may connect.",
		],
		code: {
			label: "Shell",
			text: [
				"alligator root init --file root.root",
				"alligator node init --app-key my-net --listen /ip4/127.0.0.1/tcp/4100 --root root.root.id",
				"alligator run node.json",
			].join("\n"),
		},
		spec: ["11.3", "11.4", "8.10"],
		files: ["examples/node/node.json", "examples/node/README.md"],
	},
	{
		slug: "methods-typescript",
		title: "Methods in TypeScript",
		summary: "Offer your own methods from a module that the node loads.",
		intro: "Methods are plain functions with a name, a number and a description of their arguments. A node started with --module loads them from a TypeScript file; no build step is needed.",
		outline: [
			"Write a module that exports a list methods.",
			"Describe arguments and results so callers can check them ($describe).",
			"Start the node with alligator run node.json --module methods.ts.",
			"Call the method from another node and grant the right to it.",
		],
		code: {
			label: "methods.ts",
			text: [
				"export const methods = [",
				"\t{",
				'\t\tname: "echo",',
				"\t\tid: 8,",
				'\t\tdescribe: { desc: "returns the argument", args: { t: "tuple", elems: [{ t: "str" }] }, result: { t: "str" } },',
				"\t\thandler: (c: { args: unknown[] }) => c.args[0],",
				"\t},",
				"]",
			].join("\n"),
		},
		spec: ["6", "7.2"],
		files: ["examples/browser/methods.ts", "js/examples/streams.ts"],
	},
	{
		slug: "methods-go",
		title: "Methods in Go",
		summary: "A service with methods in Go, served by your own program.",
		intro: "In Go a service is a list of methods with handlers that take a context and the request. Your program serves it on a listener with the configuration of the node.",
		outline: [
			"Add the module alligator.is/go.",
			"Create a service with alligator.NewService.",
			"Serve it on a TCP listener with the node configuration.",
			"Call it from TypeScript or Rust: the three languages talk to each other.",
		],
		code: {
			label: "main.go",
			text: [
				"svc, err := alligator.NewService([]alligator.ServiceMethod{",
				'\t{Name: "add", ID: 8, Handler: func(_ context.Context, r alligator.Request) (any, error) {',
				"\t\treturn r.Args[0].(uint64) + r.Args[1].(uint64), nil",
				"\t}},",
				"})",
			].join("\n"),
		},
		spec: ["6", "6.2"],
		files: ["go/examples/streams/main.go"],
	},
	{
		slug: "methods-rust",
		title: "Methods in Rust",
		summary: "A service with async handlers in Rust on Tokio.",
		intro: "In Rust the crate alligator-is (in code alligator) builds a service from methods with async handlers and serves it on a Tokio listener.",
		outline: [
			"Add the crate alligator-is.",
			"Create a service with create_service and async handlers.",
			"Serve it on a TcpListener.",
			"Return errors with codes the caller understands.",
		],
		code: {
			label: "main.rs",
			text: [
				"create_service(vec![m(",
				'\t"add",',
				"\t8,",
				"\thandler(|c: Call| async move { Ok(int(as_u64(&c.args[0]) + as_u64(&c.args[1]))) }),",
				")])",
			].join("\n"),
		},
		spec: ["6", "6.4"],
		files: ["rust/examples/streams.rs"],
	},
	{
		slug: "streams",
		title: "Streams",
		summary: "One primitive for call, notify, source, sink and duplex streams.",
		intro: "Every call has arguments, a result and optionally a stream in or out, or both. Credits keep a fast sender from flooding a slow receiver; a call can be cancelled and has a timeout.",
		outline: [
			"A plain call and a notify without answer.",
			"A source: the provider sends items, the caller reads them with credits.",
			"A sink: the caller sends items, the provider returns a result.",
			"A duplex stream, and how cancel and timeouts end it.",
		],
		spec: ["6", "6.3", "6.6"],
		files: ["js/examples/streams.ts", "go/examples/streams/main.go", "rust/examples/streams.rs"],
	},
	{
		slug: "invitations",
		title: "Invitations",
		summary: "Give another device rights with a link or QR code instead of copying tokens.",
		intro: "An invitation (ali1…, also as QR code or alligator://invite/… link) holds a one-time code. The device that redeems it gets the rights of the chosen groups; both sides can confirm with a number shown on each.",
		outline: [
			"Switch invitations on at the node and choose the groups they may give.",
			"Create an invitation and pass it on.",
			"Accept it on the other device and compare the numbers.",
			"Link your own devices, and revoke an invitation again.",
		],
		code: {
			label: "Shell",
			text: ["alligator invite create node.json --group read", "alligator invite accept ali1… node.json"].join("\n"),
		},
		spec: ["2"],
		files: [],
	},
	{
		slug: "load-balancing",
		title: "Load balancing",
		summary: "Spread calls across the nodes that offer the same method.",
		intro: "Nodes can report their load (CPU, GPU, memory, bandwidth). A distributed call picks a provider by load and by what the call needs (must, should, important), and can be limited to groups and zones such as zone:ch.",
		outline: [
			"Switch on load reports with \"load\": true in node.json.",
			"Offer the same method on several nodes.",
			"Call it distributed and state what the call needs.",
			"Limit the choice to a group or a zone.",
		],
		spec: ["13.5"],
		files: [],
	},
	{
		slug: "browser",
		title: "In the browser over WebSocket",
		summary: "A static web page connects to a node and calls its methods, streams included.",
		intro: "The TypeScript library also runs in browsers. A page connects over WebSocket with a ticket and a token; it holds no root key. A node behind https needs /tls/ws or a reverse proxy with TLS.",
		outline: [
			"Let the node listen on /ws and allow the page's origin (ws.origins).",
			"Build the browser library and serve the page.",
			"Issue a ticket and a token for the page's peer ID.",
			"Connect, call echo and read the stream count.",
		],
		code: {
			label: "app.js",
			text: [
				'import { connectBrowser, invokeName, throwawayIdentity } from "./lib/alligator/browser.js"',
				'const conn = await connectBrowser({ appKey: "my-net", ticket: "alg1…", tokens: ["alt1…"], identity: throwawayIdentity() })',
				'console.log(await invokeName(conn, "echo", ["hello"]))',
			].join("\n"),
		},
		spec: ["3.1"],
		files: ["examples/browser/README.md", "examples/browser/app.js"],
	},
]

export function findExample(slug: string): Example | undefined {
	return EXAMPLES.find((e) => e.slug === slug)
}
