/**
 * Acceptance of the own DHT in Kubernetes (PLANUNG 69 step 4d.7, 10): 21 servers and 6 clients in
 * TS, Go and Rust, one pod each, that know nothing but the name of a headless Service. No multicast,
 * nothing reachable from outside.
 *
 *   node interop/k8s-dht.ts [only <text>]       the scenarios below; several texts with |
 *   node interop/k8s-dht.ts idle [<minutes>]    bytes per search, then of each node by itself, 60 minutes
 *                                               (k8s-measure.ts)
 *   node interop/k8s-dht.ts only rollout --real
 *                                               puts no clock forward: the real time until all are found
 *   node interop/k8s-dht.ts [only <text>] --debug
 *                                               leaves the namespace there for steps by hand
 *
 *   1 start      all pods start at once: each finds and calls each other one only with its peer ID
 *   2 appKey     nodes with another `appKey` get no answer and find nobody; without one no node starts
 *   3 replace    three pods are deleted and come back with a new IP; then all servers, one after the
 *                other: the entries of the clients are gone with them, and each notices that by itself
 *   4 readiness  which settings of the Service and the readiness probe let a network start, and which block it
 *   5 verify     the network of 1 with `"verify"`: until everybody has checked everybody, and again after 3
 *   6 parts      two networks of 9 servers with one `appKey` that know nothing of each other become one,
 *                once the name of a Service leads to both
 *
 * Needs Docker Desktop with its Kubernetes (context `docker-desktop`, or KUBE_CONTEXT) and the image
 * node:24-alpine there. Everything is in the namespace `alligator-dht`, which is made and removed
 * again, also if something hangs. About 1.8 GB of memory.
 */
import { createRoot } from "../js/src/roots.ts";
import { address, ask, closeCluster, closeWorld, complete, create, eachOf, everyone, kube, LANGS, later, locate, NAMESPACE, openCluster, openWorld, podsOf, PORT, reached, serviceOf, setOf, short, sleep, statusOf, timesOf, type Cluster, type Found, type Node, type World } from "./k8s-world.ts";

/** Servers and clients per language. */
const PER_LANG = 7;
const CLIENTS = 2;

let failed = 0;
let rows = 0;
function report(ok: boolean, name: string, result: unknown): void {
	rows++;
	if (!ok) failed++;
	console.log(`${ok ? "ok  " : "FAIL"} ${name}  ${JSON.stringify(result)}`);
}
const servers = (w: World) => w.nodes.filter((n) => !n.client);
const clients = (w: World) => w.nodes.filter((n) => n.client);
const s1 = (n: number) => +n.toFixed(1);
/** Smallest, median and largest. */
const spread = (list: number[]) => {
	const n = [...list].sort((a, b) => a - b);
	return `${s1(n[0]!)}–${s1(n.at(-1)!)}, median ${s1(n[n.length >> 1]!)}`;
};
const contactsOf = async (w: World, list: Node[]) => (await Promise.all(list.map((n) => statusOf(w, n)))).map((s) => s.contacts);

// --- 1 start -------------------------------------------------------------------------------------

/** Makes the Service and all pods at once; returns the uptime just before. */
async function startAll(w: World, withClients: boolean): Promise<number> {
	const objects = [serviceOf(w)];
	for (const lang of LANGS) {
		objects.push(...(await setOf(w, `${w.service}-${lang}`, { lang, replicas: PER_LANG })));
		if (withClients) objects.push(...(await setOf(w, `${w.service}-${lang}-client`, { lang, replicas: CLIENTS, client: true })));
	}
	const t0 = await w.cluster.uptime();
	await create(objects);
	await locate(w, w.nodes);
	return t0;
}

/** Looks again until everybody finds everybody. */
async function untilAllFound(w: World, from: Node[], to: Node[], ms = 90_000) {
	const t0 = Date.now();
	for (let n = 1; ; n++) {
		const f = await everyone(w, from, to);
		if (complete(f) || Date.now() - t0 > ms) return { f, rounds: n, ms: Date.now() - t0 };
		await sleep(1000);
	}
}

async function start(w: World): Promise<void> {
	const t0 = await startAll(w, w.root === undefined);
	const [times, checked] = await Promise.all([timesOf(w, w.nodes), w.root ? untilChecked(w, w.nodes) : undefined]);
	const last = Math.max(...times.map((t) => t.running));
	const perLang = Object.fromEntries(LANGS.map((lang) => [lang, spread(times.filter((_, i) => w.nodes[i]!.lang === lang).map((t) => t.ready - t.running))]));
	const what = w.root ? "5 verify" : "1 start";
	if (checked) reportChecked(what, checked, times.map((t) => t.running));
	const once = await everyone(w, w.nodes, w.nodes);
	const again = complete(once) ? undefined : await untilAllFound(w, w.nodes, w.nodes);
	report(again === undefined || complete(again.f), `${what}: ${w.nodes.length} pods start at once and find each other`, {
		sinceCreation: { firstRunsS: s1(Math.min(...times.map((t) => t.running)) - t0), lastRunsS: s1(last - t0), allReadyS: s1(Math.max(...times.map((t) => t.ready)) - t0) },
		readyAfterOwnStartS: perLang,
		allReadyAfterLastStartS: s1(Math.max(...times.map((t) => t.ready)) - last),
		atOnce: short(once),
		...(again ? { again: { ...short(again.f), afterMs: again.ms } } : {}),
		contacts: spread(await contactsOf(w, w.nodes)),
	});
	const calls = await everyone(w, w.nodes, w.nodes, "call");
	report(complete(calls), `${what}: and call each other only with the peer ID`, short(calls));
}

type Checked = { all: number; at: Array<{ most: number | undefined; all: number | undefined }> };
/** Watches from now on when each of `nodes` has checked all other servers but one, and all. */
async function untilChecked(w: World, nodes: Node[]): Promise<Checked> {
	const all = servers(w).length - 1;
	const at: Checked["at"] = nodes.map(() => ({ most: undefined, all: undefined }));
	await reached("everybody has checked everybody", 150_000, async () => {
		// a new pod answers only when its driver runs
		const n = await Promise.all(nodes.map(async (x, i) => (at[i]!.all === undefined ? ((await statusOf(w, x).catch(() => undefined))?.verified ?? 0) : all)));
		const now = await w.cluster.uptime();
		n.forEach((count, i) => {
			if (count >= all - 1) at[i]!.most ??= now;
			if (count >= all) at[i]!.all ??= now;
		});
		return at.every((x) => x.all !== undefined);
	}, 100).catch(() => {});
	return { all, at };
}
/** `began`: uptime at which each node ran. */
function reportChecked(what: string, c: Checked, began: number[]): void {
	const after = (which: "most" | "all") => {
		const s = c.at.flatMap((x, i) => (x[which] === undefined ? [] : [x[which] - began[i]!]));
		return { nodes: `${s.length}/${c.at.length}`, ...(s.length ? { sinceOwnStartS: spread(s) } : {}) };
	};
	report(c.at.every((x) => x.all !== undefined), `${what}: everybody has checked all other ${c.all} servers`, { [`verified ${c.all - 1}`]: after("most"), [`verified ${c.all}`]: after("all") });
}

// --- 2 appKey ------------------------------------------------------------------------------------

async function strangers(w: World): Promise<void> {
	const ips = w.nodes.map((n) => n.ip);
	const ping = async (appKey: string) => (await w.cluster.send({ op: "ping", appKey, ips })).value as number;
	const answers = { right: await ping(w.appKey), other: await ping(`${w.appKey}x`), empty: await ping("") };
	report(answers.right === servers(w).length && answers.other === 0 && answers.empty === 0, "2 appKey: servers answer only with their own, clients never", { asked: ips.length, answers });

	// they know the addresses of servers: no DNS, so every packet they get would be one of the DHT
	const x: World = { ...openWorld(w.cluster, "strangers") };
	const dht = { scope: "lan", bootstrap: servers(w).slice(0, 3).map((n) => `/ip4/${n.ip}/udp/${PORT}`) };
	await create((await Promise.all(LANGS.map((lang) => setOf(x, `strangers-${lang}`, { lang, replicas: 1, dht, probe: "none" })))).flat());
	await locate(x, x.nodes);
	await reached("the strangers give up", 60_000, async () => (await Promise.all(x.nodes.map((n) => statusOf(x, n).catch(() => undefined)))).every((s) => s?.state === "alone"));
	const theirs = await Promise.all(x.nodes.map((n) => ask(x, n, `lookup ${servers(w)[0]!.peer}`)));
	const ours = await Promise.all(x.nodes.map((n) => ask(w, w.nodes[1]!, `lookup ${n.peer}`)));
	const udp = await eachOf(x.nodes, 3, async (n) => kube(["exec", n.pod, "--", "awk", "/^Udp: [0-9]/ { print $2, $5 }", "/proc/net/snmp"]));
	const [received, sent] = [0, 1].map((i) => udp.map((t) => Number(t.trim().split(" ")[i])).reduce((a, b) => a + b));
	const contacts = await contactsOf(x, x.nodes);
	report(sent! > 0 && received === 0 && [...theirs, ...ours].every((r) => r.answer === "none") && contacts.every((n) => n === 0), "2 appKey: nodes with another one get no packet back and find nobody", { sent, received, theySearch: theirs.map((r) => r.answer), searchedByUs: ours.map((r) => r.answer), contacts });
	await closeWorld(x);

	const none = await eachOf(LANGS, 3, async (lang) => {
		const n = servers(w).find((y) => y.lang === lang)!;
		const program = lang === "ts" ? "node /work/js/src/bin/dhttest.ts" : `/work/dhttest-${lang}`;
		const config = JSON.stringify({ v: 1, seed: "node.seed", mode: "open", listen: ["/ip4/127.0.0.1/tcp/4101"], mdns: false, local: false, dht: dht });
		return kube(["exec", n.pod, "-c", "greeter", "--", "sh", "-c", `mkdir -p /tmp/none; echo '${config}' >/tmp/none/node.json; ${program} serve /tmp/none/node.json </dev/null 2>&1; echo "exit $?"`]);
	});
	report(none.every((t) => t.includes("appKey") && !t.includes("exit 0") && !t.includes('"peer"')), "2 appKey: without one no node starts", { exits: none.map((t) => t.trim().split("\n").at(-1)) });
}

// --- 3 replace -----------------------------------------------------------------------------------

/** One server of each language is deleted; the StatefulSet makes a new pod with another IP. */
async function replace(w: World): Promise<void> {
	const what = w.root ? "5 verify" : "3 replace";
	const gone = LANGS.map((lang) => servers(w).filter((n) => n.lang === lang)[2]!);
	const others = w.nodes.filter((n) => !gone.includes(n));
	const old = gone.map((n) => n.ip);
	const t0 = await w.cluster.uptime();
	const since = async () => s1((await w.cluster.uptime()) - t0);
	await kube(["delete", "pod", ...gone.map((n) => n.pod), "--wait=false"]);
	await locate(w, gone);
	const checked = w.root ? untilChecked(w, gone) : undefined;
	// until everybody finds the new address; before that the old one is still in the DHT
	const answers = { old: 0, none: 0, new: 0 };
	let foundS = 0;
	await reached("everybody finds the new addresses", 90_000, async () => {
		const f = await everyone(w, others, gone);
		const wrongOld = f.wrong.filter((x) => old.some((ip) => x.includes(`/${ip}/`))).length;
		answers.old += wrongOld;
		answers.none += f.wrong.length - wrongOld;
		answers.new += f.found;
		foundS = await since();
		return complete(f);
	});
	const times = await timesOf(w, gone);
	const calls = [await everyone(w, others, gone, "call"), await everyone(w, gone, w.nodes, "call")];
	// how long servers still name the old address to others, as the place of the peer in their tables
	const ips = servers(w).filter((n) => !gone.includes(n)).map((n) => n.ip);
	let naming: number[] = [];
	const namedS = await reached("nobody names an old address", 240_000, async () => {
		const named = await Promise.all(gone.map(async (n) => (await w.cluster.send({ op: "named", appKey: w.appKey, ips, peer: n.peer })).value as Array<string | null>));
		naming = named.map((list, i) => list.filter((ip) => ip === old[i]).length);
		return naming.every((n) => n === 0);
	}, 1000).then(since, () => undefined);
	const all = await everyone(w, w.nodes, w.nodes);
	report(calls.every(complete) && complete(all) && namedS !== undefined && gone.every((n, i) => n.ip !== old[i]), `${what}: three pods deleted, back with a new IP`, {
		newPodsRunS: times.map((t) => s1(t.running - t0)),
		readyAfterOwnStartS: times.map((t) => s1(t.ready - t.running)),
		everybodyFindsThemS: foundS,
		answersUntilThen: answers,
		oldAddressNamedUntilS: namedS ?? { stillNamedBy: naming },
		calls: calls.map(short),
		everybody: short(all),
	});
	if (checked) reportChecked(`${what}, the three new pods`, await checked, times.map((t) => t.running));
}

/** No node is lost for longer: looks are 4 to 6 min apart, and publishing takes its time. */
const FOUND_AGAIN_MIN = 8;

/**
 * `kubectl rollout restart` of all servers. Half of the clients go on searching, the others are
 * silent: they notice only by their own question now and then that their entry is gone.
 */
async function rollout(w: World): Promise<void> {
	const sets = [...new Set(servers(w).map((n) => n.set))].map((s) => `statefulset/${s}`);
	const old = new Map(servers(w).map((n) => [n.pod, n.uid]));
	const silent = clients(w).filter((n) => n.pod.endsWith("-1"));
	const others = w.nodes.filter((n) => !silent.includes(n));
	const t0 = Date.now();
	await kube(["rollout", "restart", ...sets]);
	let over = false;
	const done = Promise.all(sets.map((s) => kube(["rollout", "status", s, "--timeout=300s"]))).finally(() => (over = true));
	const watch = (async () => {
		while (!over) await Promise.all([update(w), sleep(500)]);
	})();
	// `right`: the address the pod has now
	const answers = { right: 0, before: 0, none: 0 };
	const ms: number[] = [];
	await Promise.all(
		clients(w).filter((n) => !silent.includes(n)).map(async (c) => {
			for (let i = 0; !over; i++) {
				const n = servers(w)[i % servers(w).length]!;
				const r = await ask(w, c, `lookup ${n.peer}`);
				answers[r.answer === address(n) ? "right" : r.answer === "none" ? "none" : "before"]++;
				ms.push(r.ms);
				await sleep(200);
			}
		}),
	);
	await Promise.all([done, watch]);
	await update(w);
	const end = Date.now();
	const times = await timesOf(w, servers(w));

	// who is found by the others, and since when; the silent ones search only when all are
	const minutes = new Map<Node, number>();
	const began = Date.now();
	let ahead = 0;
	const passed = () => (Date.now() - end + ahead) / 60_000;
	const { once, f } = await (async () => {
		let first: Found | undefined;
		for (;;) {
			const at = passed();
			const f = await everyone(w, others, w.nodes);
			first ??= f;
			const wrong = new Set(f.wrong.map((x) => x.split(" → ")[1]!.split(":")[0]!));
			for (const n of w.nodes)
				if (wrong.has(n.pod)) minutes.delete(n);
				else if (!minutes.has(n)) minutes.set(n, at);
			if (complete(f) || at > FOUND_AGAIN_MIN) return { once: first, f };
			await sleep(1000);
			if (!real) await later(w, (ahead += 15_000));
		}
	})();
	const all = await everyone(w, w.nodes, w.nodes);
	const calls = await everyone(w, w.nodes, w.nodes, "call");
	const after = (list: Node[]) => list.map((n) => (minutes.has(n) ? s1(minutes.get(n)!) : "never"));
	report([f, all, calls].every(complete) && servers(w).every((n) => n.uid !== old.get(n.pod)), "3 replace: all servers, one after the other (rollout restart)", {
		tookS: s1((end - t0) / 1000),
		searchingMeanwhile: { ...answers, medianMs: ms.sort((a, b) => a - b)[ms.length >> 1], maxMs: ms.at(-1) },
		readyAfterOwnStartS: spread(times.map((t) => t.ready - t.running)),
		atOnce: short(once),
		foundAfterMin: { servers: Math.max(...servers(w).map((n) => minutes.get(n) ?? Number.POSITIVE_INFINITY)).toFixed(1), searching: after(clients(w).filter((n) => !silent.includes(n))), silent: after(silent) },
		clock: real ? "real" : `real time ${Math.round((Date.now() - began) / 1000)} s`,
		thenEverybody: short(all),
		calls: short(calls),
		contacts: spread(await contactsOf(w, w.nodes)),
	});
}
/** The pods that run now. */
async function update(w: World): Promise<void> {
	for (const p of await podsOf(w)) {
		const n = w.nodes.find((x) => x.pod === p.name);
		if (n && p.ip) [n.uid, n.ip] = [p.uid, p.ip];
	}
}

// --- 4 readiness ---------------------------------------------------------------------------------

/** What the name in `bootstrap` leads to depends on readiness, and with the probe `dht` readiness on contacts. */
const READINESS = [
	{ name: "guide", probe: "tcp", publish: true, parallel: true, works: true },
	{ name: "only-ready", probe: "tcp", publish: false, parallel: true, works: true },
	{ name: "in-order", probe: "tcp", publish: true, parallel: false, works: true },
	{ name: "dht", probe: "dht", publish: true, parallel: true, works: true },
	{ name: "dht-only-ready", probe: "dht", publish: false, parallel: true, works: false },
	{ name: "dht-in-order", probe: "dht", publish: true, parallel: false, works: false },
] as const;
/** So long nothing may happen where a network blocks itself. */
const BLOCKED_MS = 45_000;

async function readiness(cluster: Cluster): Promise<void> {
	await Promise.all(
		READINESS.map(async (v) => {
			const w = openWorld(cluster, v.name);
			const what = `4 readiness: probe ${v.probe}, publishNotReadyAddresses ${v.publish}, ${v.parallel ? "Parallel" : "OrderedReady"}`;
			const objects = await setOf(w, v.name, { lang: "go", replicas: 3, probe: v.probe, parallel: v.parallel });
			await create([serviceOf(w, v.publish), ...objects]);
			const states = async () => {
				const pods = await podsOf(w);
				for (const p of pods) Object.assign(w.nodes.find((n) => n.pod === p.name)!, { ip: p.ip, uid: p.uid });
				const dht = await Promise.all(w.nodes.filter((n) => n.ip).map((n) => statusOf(w, n).then((s) => s.state, () => "starting")));
				return { ready: pods.filter((p) => p.ready).length, pods: pods.length, dht };
			};
			const works = async () => {
				const s = await states();
				return s.ready === 3 && s.dht.length === 3 && s.dht.every((x) => x === "ready");
			};
			if (v.works) {
				const ms = await reached("all three pods ready", 90_000, works, 500).catch(() => undefined);
				report(ms !== undefined, `${what}: works`, { allReadyS: ms && s1(ms / 1000), ...(await states()) });
			} else {
				await sleep(BLOCKED_MS);
				const blocked = await states();
				// with the setting of the guide the same pods come up
				const fix = v.publish ? undefined : (await kube(["patch", "service", v.name, "--type=merge", "-p", '{"spec":{"publishNotReadyAddresses":true}}']), await reached("all three pods ready", 90_000, works, 500).catch(() => undefined));
				report(blocked.ready === 0 && blocked.dht.every((x) => x === "alone") && (v.publish || fix !== undefined), `${what}: blocks itself`, { afterS: BLOCKED_MS / 1000, ...blocked, ...(fix ? { withPublishNotReadyAddressesReadyAfterS: s1(fix / 1000) } : {}) });
			}
			await closeWorld(w);
		}),
	);
}

// --- 6 parts -------------------------------------------------------------------------------------

/** Each side has 8 contacts and looks for no more; only the hourly question to the start contacts is left. */
const SIDE = { ts: 1, go: 4, rust: 4 } as const;

async function parts(cluster: Cluster): Promise<void> {
	const east = openWorld(cluster, "east");
	const west: World = { ...openWorld(cluster, "west"), appKey: east.appKey };
	const both: World = { ...east, service: "both", nodes: [] };
	try {
		const objects = [];
		for (const w of [east, west]) {
			const dht = { scope: "lan", bootstrap: [w.service, "both"].map((name) => `/dns/${name}/udp/${PORT}`) };
			objects.push(serviceOf(w));
			for (const lang of LANGS) objects.push(...(await setOf(w, `${w.service}-${lang}`, { lang, replicas: SIDE[lang], dht, labels: { network: "both" } })));
		}
		await create(objects);
		await Promise.all([east, west].map((w) => locate(w, w.nodes)));
		await Promise.all([east, west].map((w) => timesOf(w, w.nodes)));
		both.nodes = [...east.nodes, ...west.nodes];
		await reached("each side knows itself", 90_000, async () => (await contactsOf(both, both.nodes)).every((n) => n === 8), 1000);
		const alone = await Promise.all([everyone(both, east.nodes, east.nodes), everyone(both, west.nodes, west.nodes), everyone(both, east.nodes, west.nodes), everyone(both, west.nodes, east.nodes)]);

		const service = serviceOf(both);
		service.spec.selector = { network: "both" };
		await create([service]);
		const began = Date.now();
		let ahead = 0;
		let f: Found;
		const passed = () => s1((Date.now() - began + ahead) / 60_000);
		do {
			await later(both, (ahead += 300_000));
			await sleep(3000);
			f = await everyone(both, both.nodes, both.nodes);
		} while (!complete(f) && passed() < 75);
		const calls = await everyone(both, both.nodes, both.nodes, "call");
		report(alone.slice(0, 2).every(complete) && alone.slice(2).every((x) => x.found === 0) && complete(f) && complete(calls) && passed() < 75, "6 parts: two networks become one once a name leads to both", {
			before: { within: alone.slice(0, 2).map((x) => `${x.found}/${x.asked}`), across: alone.slice(2).map((x) => `${x.found}/${x.asked}`) },
			oneNetworkAfterMin: passed(),
			everybody: short(f),
			calls: short(calls),
			contacts: spread(await contactsOf(both, both.nodes)),
		});
	} catch (e) {
		report(false, "6 parts", { error: e instanceof Error ? e.stack : String(e) });
	}
	if (debug) return;
	await kube(["delete", "service", "both", "--ignore-not-found"]);
	await Promise.all([east, west].map(closeWorld));
}

// -------------------------------------------------------------------------------------------------

/** Nothing leads into the cluster, and no program has ended by itself. */
async function clean(w: World, what: string): Promise<void> {
	const services = (JSON.parse(await kube(["get", "services", "-o", "json"])) as { items: Array<{ spec: { type: string; clusterIP: string } }> }).items;
	const pods = await podsOf(w);
	const restarts = pods.filter((p) => p.restarts > 0).map((p) => p.name);
	report(services.every((s) => s.spec.type === "ClusterIP" && s.spec.clusterIP === "None") && pods.every((p) => !p.hostNetwork) && restarts.length === 0, `${what}: only headless Services, no hostNetwork, no pod restarted by itself`, { services: services.length, pods: pods.length, restarts });
}

/** For single steps by hand: the namespace stays, remove it with `kubectl delete namespace`. */
const debug = process.argv.includes("--debug");
const real = process.argv.includes("--real");
const args = process.argv.slice(2).filter((a) => !a.startsWith("--"));
const idleMinutes = args[0] === "idle" ? Number(args[1] ?? 60) : undefined;
const limit = idleMinutes === undefined ? 20 : idleMinutes + 20;
let cluster: Cluster | undefined;
let closing: Promise<void> | undefined;
const close = () => (closing ??= debug ? Promise.resolve() : closeCluster(cluster));
async function abort(why: string): Promise<void> {
	console.log(`FAIL: ${why}`);
	await close().catch((e: Error) => console.log(`the namespace ${NAMESPACE} may still be there: ${e.message}`));
	process.exit(1);
}
setTimeout(() => void abort(`not over after ${limit} minutes`), limit * 60_000).unref();
for (const signal of ["SIGINT", "SIGTERM"] as const) process.once(signal, () => void abort(signal));

const only = args[0] === "only" ? args[1]!.split("|") : undefined;
const wants = (name: string) => only === undefined || only.some((t) => name.includes(t));
type Step = [string, (w: World) => Promise<void>];
async function inWorld(w: World, steps: Step[]): Promise<void> {
	if (!steps.some(([name]) => wants(name))) return;
	try {
		for (const [i, [name, run]] of steps.entries()) if (i === 0 || wants(name)) await run(w);
		await clean(w, steps[0]![0]);
	} catch (e) {
		report(false, w.service, { error: e instanceof Error ? e.stack : String(e) });
	}
	if (!debug) await closeWorld(w);
}

const t0 = Date.now();
try {
	cluster = await openCluster((step) => console.log(`${step} …  (${Math.round((Date.now() - t0) / 1000)} s)`));
	cluster.exec.once("close", () => closing ?? void abort("the program in the control pod has ended"));
	if (idleMinutes !== undefined) {
		const { idle } = await import("./k8s-measure.ts");
		await idle(cluster, idleMinutes);
	} else {
		await inWorld(openWorld(cluster, "peers"), [["1 start", start], ["2 appKey", strangers], ["3 replace pods", replace], ["3 replace rollout", rollout]]);
		if (wants("4 readiness")) await readiness(cluster);
		await inWorld(openWorld(cluster, "verify", createRoot(crypto.getRandomValues(new Uint8Array(32)), "pq")), [["5 verify", start], ["5 verify replace", replace]]);
		if (wants("6 parts")) await parts(cluster);
		console.log(`${failed ? `${failed} of ${rows} failed` : `all ${rows} ok`} in ${Math.round((Date.now() - t0) / 1000)} s`);
		if (rows === 0) failed = 1;
	}
} catch (e) {
	failed++;
	console.log(`FAIL ${e instanceof Error ? e.stack : String(e)}`);
} finally {
	await close();
}
process.exit(failed ? 1 : process.exitCode); // measurements set it
