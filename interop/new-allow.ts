/**
 * `alligator allow` with services from `alligator new` (PLANUNG PN1 step 4), called by `new.ts`:
 * every service gets a method `ask` that passes its argument on to `hello` of the next one, under
 * its name from `peers` in node.json. Without `allow` the call fails; with it the services call
 * each other over TCP, across the languages; without the token the other side refuses.
 * `alligator deny` takes it back (PLANUNG SA6): refused in every language, also with a copy of a
 * token that was renewed since, whether the called service runs during `deny` or not. Then
 * `alligator network renew` excludes one of the running services and admits it again.
 */
import { spawn, type ChildProcess } from "node:child_process";
import { cpSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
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
		edit(join(s.dir, "src/main.rs"), ["    stop_signal().await;\n", "    let node = methods::NODE.get_or_init(|| node);\n    stop_signal().await;\n"], ["stop_node(&node)", "stop_node(node)"]);
	}
}

/** Runs `alligator dev` with all services while they get permission for each other, in a ring. */
export async function checkAllow(services: Service[], alligator: Run, dev: () => ChildProcess): Promise<string> {
	const t0 = Date.now();
	const next = (s: Service) => services[(services.indexOf(s) + 1) % services.length]!;
	for (const s of services) addAsk(s, next(s).name);
	const lines: string[] = [];
	const startDev = () => {
		const c = dev();
		createInterface({ input: c.stdout! }).on("line", (l) => lines.push(l));
		return c;
	};
	const end = async (c: ChildProcess) => {
		c.kill();
		await new Promise((r) => c.once("exit", r));
	};
	let child = startDev();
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

	// deny, first while all of them run
	const copies = mkdtempSync(join(tmpdir(), "alligator-allow-"));
	try {
		/** Keeps the present token and node.json of a service, then puts them back after `deny`. */
		const keep = (x: Service) => {
			const node = readFileSync(join(x.settings, "node.json"), "utf8");
			rmSync(join(copies, x.name), { recursive: true, force: true });
			cpSync(join(x.settings, "held"), join(copies, x.name), { recursive: true });
			return () => {
				cpSync(join(copies, x.name), join(x.settings, "held"), { recursive: true });
				writeFileSync(join(x.settings, "node.json"), node);
			};
		};
		/**
		 * The other service answers and refuses a call with the key and the tokens of this one: not
		 * admitted, or 403 if it calls this one itself (then it admits it, without rights, SPEC 8.10).
		 */
		const revoked = async (x: Service) => {
			const to = JSON.parse(readFileSync(join(x.settings, "node.json"), "utf8")).peers[next(x).name];
			const got = await alligator("node", "call", `${next(x).name}.hello`, "Anna", "--as", x.settings, "--peer", to).catch((e: Error) => e.message);
			if (!/not admitted|403 – not allowed/.test(got)) throw new Error(`allow: ${x.name} after deny, with a copy of its token: ${got}`);
		};
		const deny = async (x: Service, tokens: number, how: string) => {
			const got = await alligator("deny", x.name, next(x).name);
			if (!got.includes(`revoked tokens: ${tokens}.`) || !got.includes(how)) throw new Error(`deny: ${got}`);
		};
		const allStart = async (change: () => Promise<void> | void) => {
			const from = lines.length;
			await change();
			await Promise.all(services.map((x) => started(x, from)));
		};
		const back = services.map(keep);
		// renewed: the tokens kept are no longer in the project, only the list next to the root knows them
		for (const x of services) await alligator("allow", x.name, next(x).name);
		// the first service has had three, see above
		// one after the other: dev starts the denied service again, and the next deny is to find it running
		for (const x of services) {
			const from = lines.length;
			await deny(x, x === s ? 3 : 2, "already knows the revocation");
			await started(x, from);
		}
		await Promise.all(services.map((x) => refused(x, "after deny")));
		await allStart(() => back.forEach((put) => put()));
		await Promise.all(services.map(revoked));

		// allowed again; then deny while none of them runs: they read it when they start
		await allStart(async () => {
			for (const x of services) {
				await alligator("allow", x.name, next(x).name);
				writeFileSync(join(x.settings, "node.json"), `${readFileSync(join(x.settings, "node.json"), "utf8")}\n`);
			}
		});
		await Promise.all(services.map(answers));

		// a new key of the network without the first service (PLANUNG GS.4): the others go on, it reaches
		// nobody and nobody calls it; admitted again it does. None of them starts again for it
		const starts = () => lines.filter((l) => l.includes("Listening on")).length;
		const before = starts();
		const apart = services.filter((x) => x === s || next(x) === s);
		await alligator("network", "renew", "--exclude", s.name);
		await Promise.all(apart.map((x) => until(`${x.name} still reaches ${next(x).name} after the renewal`, async () => (await ask(x)).startsWith("refused"))));
		await Promise.all(services.filter((x) => !apart.includes(x)).map(answers));
		await alligator("network", "renew", "--readmit", s.name);
		await Promise.all(services.map(answers));
		if (starts() !== before) throw new Error(`allow: a service started again because of the renewal\n${lines.slice(-30).join("\n")}`);
		const again = services.map(keep);
		await end(child);
		for (const x of services) await deny(x, x === s ? 4 : 3, "reads the revocation when it starts");
		again.forEach((put) => put());
		await allStart(() => void (child = startDev()));
		await Promise.all(services.map(revoked));
	} finally {
		rmSync(copies, { recursive: true, force: true });
	}
	await end(child);
	return `allow ok   ${services.map((x) => `${x.lang} → ${next(x).lang}`).join(", ")}; refused without it, after deny and when excluded from the network; in ${((Date.now() - t0) / 1000).toFixed(0)} s`;
}
