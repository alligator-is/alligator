import { readFileSync } from "node:fs"
import { join } from "node:path"

/**
 * The page "Get started" in five steps: install, create a network and a node, start it from a
 * project in TypeScript, Go or Rust, try it with the command `alligator` or the app, add a second
 * node. Every command and output here was run against the code of the repository. Code stays
 * English in every language.
 */
export type Project = {
	id: "ts" | "go" | "rust"
	name: string
	/** Commands in the folder hello that make it a project of this language. */
	setup: string
	/** The one file of the project (`content/start/`). */
	file: string
	code: string
	run: string
	/** The same program for the second node of step 5. */
	runSecond: string
	/** The tutorial of this language in the examples. */
	example: string
	/** The full example with all five call kinds, in the repository. */
	streams: string
}

const read = (name: string) => readFileSync(join(process.cwd(), "content", "start", name), "utf8")

export function projects(): Project[] {
	return [
		{
			id: "ts",
			name: "TypeScript",
			setup: ["npm init -y", "npm pkg set type=module", "npm install alligator"].join("\n"),
			file: "main.ts",
			code: read("main.ts.txt"),
			run: "node main.ts",
			runSecond: "node main.ts second/node.json",
			example: "methods-typescript",
			streams: "js/examples/streams.ts",
		},
		{
			id: "go",
			name: "Go",
			setup: ["go mod init example.com/hello", "go get alligator.is/go"].join("\n"),
			file: "main.go",
			code: read("main.go.txt"),
			run: "go run .",
			runSecond: "go run . second/node.json",
			example: "methods-go",
			streams: "go/examples/streams/main.go",
		},
		{
			id: "rust",
			name: "Rust",
			setup: ["cargo init", "cargo add alligator-is serde_json", "cargo add tokio --features macros,rt-multi-thread,signal"].join("\n"),
			file: "src/main.rs",
			code: read("main.rs.txt"),
			run: "cargo run",
			runSecond: "cargo run -- second/node.json",
			example: "methods-rust",
			streams: "rust/examples/streams.rs",
		},
	]
}

/** Commands and outputs of the steps that are the same in every language. */
export const STEPS = {
	cli: "cargo install alligator-is-cli",
	init: [
		"mkdir hello && cd hello",
		"alligator root init --file my-net.root",
		"alligator node init --app-key my-net --listen /ip4/127.0.0.1/tcp/4100 --root my-net.root.id",
	].join("\n"),
	started: "Node bqgamaa… is running. Stop it with Ctrl+C.",
	methods: "alligator node methods --node node.json",
	methodsOutput: ["…", "count                  source  counts from 1 to n", "hello                  call    greets", "…"].join("\n"),
	call: ["alligator node call hello world --node node.json", "alligator node call count 3 --node node.json"].join("\n"),
	callOutput: ['"Hello, world!"', "1", "2", "3", '"3 counted"'].join("\n"),
	second: "alligator node init --dir second --app-key my-net --listen /ip4/127.0.0.1/tcp/4101 --root my-net.root.id",
	balance: [
		"alligator node call hello world --balance --node node.json --node second/node.json",
		"alligator node call hello world --balance --node node.json --node second/node.json --candidates",
	].join("\n"),
}
