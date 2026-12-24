/**
 * Bytes of the own DHT in Kubernetes (PLANUNG 69 step 4d.7), started by
 * `node interop/k8s-dht.ts idle [<minutes>]`: 21 servers and 3 clients in one quiet network. First
 * the bytes of a search, then what each node sends and receives by itself.
 *
 * Counted are the bytes of IP in the network of the pod (`k8s-pod.sh bytes`), with the headers of
 * IPv4 and UDP and with DNS. The pods have no readiness probe, and commands come with `kubectl exec`:
 * neither goes over that network. What a probe costs shows one more pod without the DHT.
 */
import { bytesOf, closeWorld, complete, create, eachOf, everyone, kube, LANGS, locate, openWorld, parseBytes, podScript, serviceOf, setOf, short, since, sleep, statusOf, timesOf, type Bytes, type Cluster, type Node, type World } from "./k8s-world.ts";

const print = (name: string, result: unknown) => console.log(`${name}  ${JSON.stringify(result)}`);
const kb = (n: number) => +(n / 1024).toFixed(1);
const spread = (list: number[]) => {
	const n = [...list].sort((a, b) => a - b);
	return { min: n[0], median: n[n.length >> 1], max: n.at(-1) };
};
/** Until the entries are where they belong (PLANUNG DV1). */
const SETTLE_MS = 150_000;

/** Every server looked for once by one node of each kind: requests and bytes of one search. */
async function searches(w: World): Promise<void> {
	for (const client of [true, false])
		for (const lang of LANGS) {
			const n = w.nodes.find((x) => x.lang === lang && x.client === client)!;
			const wanted = w.nodes.filter((x) => !x.client && x !== n);
			const out = (await podScript(n, ["searches", ...wanted.map((x) => x.peer)])).trim().split(" ");
			const d = since(parseBytes(out.slice(9).join(" ")), parseBytes(out.slice(1, 9).join(" ")));
			print(`search: ${client ? "client" : "server"} ${lang}`, { found: `${out[0]}/${wanted.length}`, contacts: (await statusOf(w, n)).contacts, requests: +(d.udpOut / wanted.length).toFixed(1), KB: kb((d.ipIn + d.ipOut) / wanted.length), tcp: d.tcpIn + d.tcpOut });
		}
}

/** RSS of the drivers in MB. */
async function memory(w: World): Promise<void> {
	const rss = await eachOf(w.nodes, 4, async (n) => Number(await kube(["exec", n.pod, "-c", "greeter", "--", "sh", "-c", "cat /proc/[0-9]*/status | awk '/VmRSS/ { if ($2 > m) m = $2 } END { print m }'"])) / 1024);
	print("memory of the program in MB", Object.fromEntries(LANGS.map((lang) => [lang, spread(rss.filter((_, i) => w.nodes[i]!.lang === lang).map(Math.round))])));
}

const kindOf = (n: Node) => `${n.client ? "client" : "server"} ${n.lang}`;
const KINDS = ["server", "client"].flatMap((role) => LANGS.map((lang) => `${role} ${lang}`));

export async function idle(cluster: Cluster, minutes: number): Promise<void> {
	const w = openWorld(cluster, "quiet");
	const probed = openWorld(cluster, "probed");
	const objects = [serviceOf(w), ...(await setOf(probed, "probed", { lang: "go", replicas: 1, dht: false }))];
	for (const lang of LANGS) objects.push(...(await setOf(w, `quiet-${lang}`, { lang, replicas: 7, probe: "none" })), ...(await setOf(w, `quiet-${lang}-client`, { lang, replicas: 1, client: true, probe: "none" })));
	await create(objects);
	await Promise.all([locate(w, w.nodes), locate(probed, probed.nodes)]);
	await timesOf(w, w.nodes);
	await sleep(SETTLE_MS);
	print("before: everybody finds everybody", short(await everyone(w, w.nodes, w.nodes)));
	await searches(w);
	await memory(w);

	const all = [...w.nodes, ...probed.nodes];
	const read = () => eachOf(all, 4, bytesOf);
	const first = await read();
	const began = await cluster.uptime();
	const t0 = Date.now();
	let last = first;
	const add = (b: Bytes) => b.ipIn + b.ipOut;
	for (let passed = 0; passed < minutes; ) {
		passed = Math.min(minutes, passed + 10);
		await sleep(t0 + passed * 60_000 - Date.now());
		const now = await read();
		const step = now.map((b, i) => since(b, last[i]!));
		last = now;
		print(`idle, minute ${passed}: KB of these ten minutes, median`, Object.fromEntries(KINDS.map((k) => [k, spread(w.nodes.flatMap((n, i) => (kindOf(n) === k ? [kb(add(step[i]!))] : []))).median])));
	}
	const hours = ((await cluster.uptime()) - began) / 3600;
	const total = last.map((b, i) => since(b, first[i]!));
	for (const kind of KINDS) {
		const list = w.nodes.flatMap((n, i) => (kindOf(n) === kind ? [total[i]!] : []));
		const of = (f: (b: Bytes) => number) => spread(list.map((b) => kb(f(b) / hours)));
		print(`idle: ${kind}, KB per hour`, { both: of(add), sent: of((b) => b.ipOut), received: of((b) => b.ipIn), packets: spread(list.map((b) => Math.round((b.udpIn + b.udpOut) / hours))), tcpSegments: list.reduce((n, b) => n + b.tcpIn + b.tcpOut, 0), withEthernet: of((b) => b.ethIn + b.ethOut) });
	}
	const probe = total.at(-1)!;
	print("a readiness probe tcpSocket every 5 s, without DHT, KB per hour", { both: kb(add(probe) / hours), segments: Math.round((probe.tcpIn + probe.tcpOut) / hours) });
	print("idle: minutes by the clock of the cluster", +(hours * 60).toFixed(1));
	const f = await everyone(w, w.nodes, w.nodes);
	print("afterwards: everybody finds everybody", short(f));
	if (!complete(f)) process.exitCode = 1;
	await closeWorld(w);
	await closeWorld(probed);
}
