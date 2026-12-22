/**
 * The tutorials, for now as skeletons: a first snippet and where to read on. Their texts, in every
 * language, are in `lib/i18n` (`examples.items`).
 * Snippets follow the examples in the repository (`examples/`, `js|go|rust/examples/streams`).
 */
export type Example = {
	slug: string
	code?: { label: string; text: string }
	/** Sections of the specification, by number. */
	spec: string[]
	/** Files in the repository to look at meanwhile. */
	files: string[]
}

export const EXAMPLES: Example[] = [
	{
		slug: "first-node",
		code: {
			label: "Shell",
			text: [
				"alligator root init --file my-net.root",
				"alligator node init --app-key my-net --listen /ip4/127.0.0.1/tcp/4100 --root my-net.root.id",
				"alligator run node.json",
			].join("\n"),
		},
		spec: ["11.3", "11.4", "8.10"],
		files: ["examples/node/node.json", "examples/node/README.md"],
	},
	{
		slug: "methods-typescript",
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
		spec: ["6", "6.3", "6.6"],
		files: ["js/examples/streams.ts", "go/examples/streams/main.go", "rust/examples/streams.rs"],
	},
	{
		slug: "invitations",
		code: {
			label: "Shell",
			text: ["alligator invite create node.json --group read", "alligator invite accept ali1… node.json"].join("\n"),
		},
		spec: ["2"],
		files: [],
	},
	{
		slug: "load-balancing",
		spec: ["13.5"],
		files: [],
	},
	{
		slug: "browser",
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
