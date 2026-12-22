import { readFileSync } from "node:fs"
import { join } from "node:path"
import { findExample } from "./examples"

/**
 * The first project of each library on the page "Get started": how to set it up, its one file
 * (`content/start/`), how to run it and what it prints. The files are the stream examples of the
 * repository (`js/examples/streams.ts`, `go/examples/streams/main.go`, `rust/examples/streams.rs`)
 * cut down to a method `hello` and a stream `count`; they were run against the code of the
 * repository. Code stays English in every language.
 */
export type Project = {
	id: "ts" | "go" | "rust"
	name: string
	setup: string
	file: string
	code: string
	run: string
	output: string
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
			setup: ["mkdir hello && cd hello", "npm init -y", "npm pkg set type=module", "npm install alligator"].join("\n"),
			file: "hello.ts",
			code: read("hello.ts.txt"),
			run: "node hello.ts",
			output: ["Hello, world!", "1", "2", "3", "3 counted"].join("\n"),
			example: "methods-typescript",
			streams: "js/examples/streams.ts",
		},
		{
			id: "go",
			name: "Go",
			setup: ["mkdir hello && cd hello", "go mod init example.com/hello", "go get alligator.is/go"].join("\n"),
			file: "main.go",
			code: read("main.go.txt"),
			run: "go run .",
			output: ["Hello, world!", "1", "2", "3", "3 counted"].join("\n"),
			example: "methods-go",
			streams: "go/examples/streams/main.go",
		},
		{
			id: "rust",
			name: "Rust",
			setup: ["cargo new hello && cd hello", "cargo add alligator-is", "cargo add tokio --features macros,rt-multi-thread,net"].join("\n"),
			file: "src/main.rs",
			code: read("main.rs.txt"),
			run: "cargo run",
			output: RUST_OUTPUT,
			example: "methods-rust",
			streams: "rust/examples/streams.rs",
		},
	]
}

const RUST_OUTPUT = ['Text("Hello, world!")', "Int(1)", "Int(2)", "Int(3)", 'Text("3 counted")'].join("\n")

/** A node run by the command: a module with a method, the commands to start it, the call from a second terminal. */
export const CLI = {
	module: findExample("methods-typescript")?.code?.text ?? "",
	start: [
		"alligator root init --file my-net.root",
		"alligator node init --app-key my-net --listen /ip4/127.0.0.1/tcp/4100 --root my-net.root.id",
		"npm install alligator",
		"alligator run node.json --module methods.ts",
	].join("\n"),
	call: "alligator node call echo hello --node node.json",
}
