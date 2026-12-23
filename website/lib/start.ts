import { readFileSync } from "node:fs"
import { join } from "node:path"
import { BEFORE_RELEASE } from "./examples"

/**
 * The page "Get started": install, create a project with one service, run it, call it, add a method,
 * test it. The code is what `alligator new service` writes (`cli/templates/`), so page and command
 * cannot differ; the added method is in `content/start/`. Every command and output here was run
 * against the code of the repository. Code stays English in every language.
 */
export type ServiceCode = {
	id: "ts" | "go" | "rust"
	name: string
	create: string
	/** The file with the methods, relative to the project, and its text. */
	file: string
	code: string
	/** The method to add, for the end of the list in that file. */
	add: string
	test: string
	/** The full example with all five call kinds, in the repository. */
	streams: string
}

const SERVICE = "greeter"

const template = (path: string) => readFileSync(join(process.cwd(), "..", "cli", "templates", path), "utf8").replaceAll("my-service", SERVICE)
const added = (name: string) => readFileSync(join(process.cwd(), "content", "start", name), "utf8")

export function services(): ServiceCode[] {
	const of = (id: ServiceCode["id"], name: string, file: string, add: string, test: string, streams: string): ServiceCode => ({
		id,
		name,
		create: `alligator new service ${SERVICE} --lang ${id}`,
		file: `services/${SERVICE}/${file}`,
		code: template(`${id}/${file}`),
		add: added(add),
		test: [`cd services/${SERVICE}`, test].join("\n"),
		streams,
	})
	return [
		of("ts", "TypeScript", "methods.ts", "add.ts.txt", "npm test", "js/examples/streams.ts"),
		of("go", "Go", "methods.go", "add.go.txt", "go test", "go/examples/streams/main.go"),
		of("rust", "Rust", "src/methods.rs", "add.rs.txt", "cargo test", "rust/examples/streams.rs"),
	]
}

/** TypeScript before the first release: the library from the repository (PLANUNG PN1, `RELEASED`). */
export const TS_BEFORE_RELEASE = [BEFORE_RELEASE.ts, "", "# then, in the project:", `alligator new service ${SERVICE} --lang ts --lib /path/to/alligator`].join("\n")

/** Commands and outputs of the steps that are the same in every language. */
export const STEPS = {
	cli: "cargo install alligator-is-cli",
	cliBefore: BEFORE_RELEASE.cli!,
	project: ["alligator new project my-stack", "cd my-stack"].join("\n"),
	tree: [
		"my-stack/",
		"  services/",
		"    greeter/              your code, tests and a Dockerfile",
		"  networks/",
		"    dev/                  the network on this computer",
		"      greeter/",
		"        node.json         settings of the service, e.g. its port",
		"        access.datalog    who may call what",
	].join("\n"),
	run: "alligator dev",
	running: [
		"greeter | building …",
		"greeter | New key created, this node has a new peer ID.",
		"greeter | Node bqgamaa… is running. Stop it with Ctrl+C.",
		"greeter | Listening on 127.0.0.1:4100",
	].join("\n"),
	call: ["alligator node call greeter.hello Anna --node networks/dev/greeter", "alligator node call greeter.count 3 --node networks/dev/greeter"].join("\n"),
	callOutput: ['"Hello, Anna!"', "1", "2", "3", '"3 counted"'].join("\n"),
	connect: ["alligator node connect networks/dev/greeter", "alligator node call greeter.count 3"].join("\n"),
	wrong: "alligator node call greeter.count x --node networks/dev/greeter",
	wrongOutput: "error: greeter.count: 400 args[0]: type",
	restarted: ["greeter | changed, building again …", "greeter | Node bqgamaa… is running. Stop it with Ctrl+C."].join("\n"),
	callAdded: "alligator node call greeter.add 2 3 --node networks/dev/greeter",
	callAddedOutput: "5",
}
