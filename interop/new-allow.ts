/**
 * `alligator allow` with services from `alligator new` (PLANUNG PN1 step 4), called by `new.ts`:
 * every service gets a method `ask` that passes its argument on to `hello` of the next one, under
 * its name from `peers` in node.json. Without `allow` the call fails; with it the services call
 * each other over TCP, across the languages; without the token the other side refuses.
 */
import { spawn, type ChildProcess } from "node:child_process";
import { readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { createInterface } from "node:readline";

export type Service = { name: string; lang: "rust" | "ts" | "go"; dir: string; settings: string };
export type Run = (...args: string[]) => Promise<string>;

function edit(file: string, ...changes: [string, string][]): void {
	let t = readFileSync(file, "utf8");
	for (const [from, to] of changes) {
		if (t.split(from).length !== 2) throw new Error(`${file}: not exactly once: ${from}`);
		t = t.replace(from, () => to);
	}
	writeFileSync(file, t);
}

/** Adds the method `<name>.ask`, as in the tutorial "several services in one project". */
function addAsk(s: Service, other: string): void {
	const describe = `"desc": "asks another service", "args": one("str"), "result": `;
	if (s.lang === "ts") {
		edit(
			join(s.dir, "methods.ts"),
			[`import { KIND, type ServiceMethod } from "alligator"\n`, `import { KIND, namedPeer, nodeCall, type RunningNode, type ServiceMethod } from "alligator"\n\nlet node: RunningNode\nexport const setNode = (n: RunningNode) => void (node = n)\n`],
			[
				"export const methods: ServiceMethod[] = [\n",
				`export const methods: ServiceMethod[] = [\n\t{\n\t\tname: "${s.name}.ask",\n\t\tid: 10,\n\t\tdescribe: { desc: "asks another service", args: { t: "tuple", elems: [{ t: "str" }] }, result: { t: "str" } },\n\t\thandler: (c) => nodeCall(node, namedPeer(node, "${other}"), "${other}.hello", c.args),\n\t},\n`,
			],
		);
		edit(join(s.dir, "main.ts"), [`import { methods } from "./methods.ts"\n`, `import { methods, setNode } from "./methods.ts"\n`], ["if (node.newKey)", "setNode(node)\nif (node.newKey)"]);
	} else if (s.lang === "go") {
		edit(
			join(s.dir, "methods.go"),
			["type object = map[string]any\n", "type object = map[string]any\n\nvar node *alligator.RunningNode\n"],
			["	return []alligator.ServiceMethod{\n", `	return []alligator.ServiceMethod{\n		{Name: "${s.name}.ask", ID: 10, Describe: object{${describe}object{"t": "str"}}, Handler: ask},\n`],
			["func hello(", `func ask(ctx context.Context, r alligator.Request) (any, error) {\n	other, err := alligator.NamedPeer(node, "${other}")\n	if err != nil {\n		return nil, err\n	}\n	return alligator.NodeCall(ctx, node, other, "${other}.hello", r.Args, alligator.ConnectOptions{})\n}\n\nfunc hello(`],
		);
		edit(join(s.dir, "main.go"), ["	node, err := alligator.RunNode(", "	var err error\n	node, err = alligator.RunNode("]);
	} else {
		edit(
			join(s.dir, "src/methods.rs"),
			["use alligator::*;\n", "use alligator::run::{RunningNode, node_call};\nuse alligator::*;\n"],
			["use serde_json::json;\n", "use serde_json::json;\nuse std::sync::OnceLock;\n\npub static NODE: OnceLock<RunningNode> = OnceLock::new();\n"],
			["    vec![\n", `    vec![\n        ServiceMethod {\n            name: "${s.name}.ask".into(),\n            id: 10,\n            describe: Some(json_to_value(&json!({${describe}{"t": "str"}}))),\n            handler: handler(ask),\n        },\n`],
			["async fn count(", `async fn ask(c: Call) -> Result<Value, CallError> {\n    let node = NODE.get().ok_or(call_error(CODE_UNREACHABLE, None))?;\n    let other = named_peer(node, "${other}")?;\n    node_call(node, &other, "${other}.hello", c.args, &Default::default()).await\n}\n\nasync fn count(`],
		);
		edit(join(s.dir, "src/main.rs"), ["    stop_signal().await;\n    stop_node(&node).await;\n", "    let node = methods::NODE.get_or_init(|| node);\n    stop_signal().await;\n    stop_node(node).await;\n"]);
	}
}

/** Runs `alligator dev` with all services while they get permission for each other, in a ring. */
export async function checkAllow(services: Service[], alligator: Run, dev: () => ChildProcess): Promise<string> {
	const t0 = Date.now();
	const next = (s: Service) => services[(services.indexOf(s) + 1) % services.length]!;
	for (const s of services) addAsk(s, next(s).name);
	const child = dev();
	const lines: string[] = [];
	createInterface({ input: child.stdout! }).on("line", (l) => lines.push(l));
	const until = async (what: string, ready: () => boolean | Promise<boolean>) => {
		for (const end = Date.now() + 90_000; !(await ready()); await new Promise((r) => setTimeout(r, 100))) if (Date.now() > end) throw new Error(`allow: ${what}\n${lines.slice(-30).join("\n")}`);
	};
	const started = (s: Service, from: number) => until(`${s.name} does not start`, () => lines.slice(from).some((l) => l.startsWith(s.name) && l.includes("Listening on")));
	/** The answer of `ask`, or "refused …" with the message. */
	const ask = (s: Service) => alligator("node", "call", `${s.name}.ask`, "Anna", "--node", s.settings).then((o) => o.trim(), (e: Error) => `refused: ${e.message}`);
	const answers = (s: Service) => until(`${s.name} gets no answer from ${next(s).name}`, async () => (await ask(s)).endsWith(', Anna!"'));
	const refused = async (s: Service, when: string) => {
		const got = await ask(s);
		if (!got.startsWith("refused")) throw new Error(`allow: ${s.name} ${when}: ${got}`);
	};

	await Promise.all(services.map((s) => started(s, 0)));
	await Promise.all(services.map((s) => refused(s, "without allow")));
	// one after the other: each looks for a free port. dev starts the changed services again
	for (const s of services) await alligator("allow", s.name, next(s).name);
	await Promise.all(services.map(answers));

	// the name alone gives no right: without the token the other service refuses
	const s = services[0]!;
	const file = join(s.settings, "node.json");
	const restart = async () => {
		const from = lines.length;
		writeFileSync(file, `${readFileSync(file, "utf8")}\n`);
		await started(s, from);
	};
	rmSync(join(s.settings, "held"), { recursive: true });
	await restart();
	await refused(s, "without a token");
	const out = await alligator("allow", s.name, next(s).name);
	if (!out.includes("valid until")) throw new Error(`allow: ${out}`);
	await restart();
	await answers(s);
	child.kill();
	await new Promise((r) => child.once("exit", r));
	return `allow ok   ${services.map((x) => `${x.lang} → ${next(x).lang}`).join(", ")}; refused without it; in ${((Date.now() - t0) / 1000).toFixed(0)} s`;
}
