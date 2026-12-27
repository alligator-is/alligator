/**
 * Nodes of the own DHT in Kubernetes (PLANUNG 69 step 4d.7), for k8s-dht.ts: a namespace of its own,
 * in it a control pod (k8s-control.ts, also gives the other pods their programs) and StatefulSets
 * of nodes that run the drivers `dhttest`.
 *
 * Every Service and StatefulSet is made of the file that the website shows
 * (`website/content/examples/kubernetes.peers.yaml.txt`); `setOf` and `serviceOf` say what differs.
 * Nothing is reachable from outside: only headless Services, no NodePort, no hostNetwork. Seeds, tokens
 * and the `appKey` are made for each run, are only in Secrets of the namespace and go with it.
 */
import { spawn, type ChildProcess } from "node:child_process";
import { cpSync, mkdirSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createInterface } from "node:readline";
import { bundleValue } from "../js/src/access.ts";
import { tokenRef } from "../js/src/authorizer.ts";
import { toHex } from "../js/src/bytes.ts";
import { encodeValue } from "../js/src/cbor.ts";
import { createIdentity, peerIdText } from "../js/src/identity.ts";
import { issueToken, rootIdText, type Root } from "../js/src/roots.ts";
import { buildDrivers, copyLibrary, root } from "./docker-drivers.ts";

export const CONTEXT = process.env.KUBE_CONTEXT ?? "docker-desktop";
export const NAMESPACE = "alligator-dht";
/** Only a namespace with this label is one of ours. */
const LABEL = { "alligator.is/made-by": "interop-k8s-dht" };
const IMAGE = "node:26-alpine";
export const PORT = 4100;
const DAY = 86_400_000;

export type Lang = "ts" | "go" | "rust";
export const LANGS: Lang[] = ["ts", "go", "rust"];
type Json = Record<string, any>;
export const sleep = (ms: number) => new Promise<void>((r) => setTimeout(r, ms));
const random = (n: number) => crypto.getRandomValues(new Uint8Array(n));

// --- kubectl -------------------------------------------------------------------------------------

/** Runs kubectl in the namespace; an error names the command, never what was given to stdin. */
export function kube(args: string[], input = "", cwd?: string): Promise<string> {
	return new Promise((resolve, reject) => {
		const p = spawn("kubectl", ["--context", CONTEXT, "--namespace", NAMESPACE, ...args], { stdio: ["pipe", "pipe", "pipe"], ...(cwd ? { cwd } : {}) });
		let [out, err] = ["", ""];
		p.stdout.on("data", (d) => (out += d));
		p.stderr.on("data", (d) => (err += d));
		p.stdin.on("error", () => {});
		p.stdin.end(input);
		p.once("error", reject);
		p.once("close", (code) => (code === 0 ? resolve(out) : reject(new Error(`kubectl ${args.slice(0, 6).join(" ")}: ${(err || out).trim()}`))));
	});
}
export const create = (objects: Json[]) => kube(["create", "-f", "-"], JSON.stringify({ apiVersion: "v1", kind: "List", items: objects }));

/** Removes the namespace with everything in it, but only one that a run of this has made. */
export async function removeNamespace(): Promise<void> {
	const found = await kube(["get", "namespace", NAMESPACE, "--ignore-not-found", "-o", "json"]);
	if (found === "") return;
	const labels = (JSON.parse(found) as Json).metadata.labels ?? {};
	if (Object.entries(LABEL).some(([k, v]) => labels[k] !== v)) throw new Error(`the namespace ${NAMESPACE} belongs to somebody else: not touched`);
	await kube(["delete", "namespace", NAMESPACE, "--wait=true", "--timeout=180s"]);
}

// --- the cluster ---------------------------------------------------------------------------------

type Answer = { id: number; ms: number; value?: unknown; error?: string };
export type Cluster = {
	/** Asks the control pod (k8s-control.ts). */
	send: (r: Json, ms?: number) => Promise<{ value: unknown; ms: number }>;
	/** Uptime of the machine in s: the clock of all pods. */
	uptime: () => Promise<number>;
	/** The objects of the website, by kind. */
	guide: { Service: Json; StatefulSet: Json };
	controlIp: string;
	exec: ChildProcess;
};

/** Makes the namespace and the control pod; `closeCluster` removes both. `step` hears what comes next. */
export async function openCluster(step: (what: string) => void): Promise<Cluster> {
	step("Drivers for Linux");
	const removed = removeNamespace(); // of a run that could not
	const stage = mkdtempSync(join(tmpdir(), "alligator-k8s-"));
	try {
		const srv = join(stage, "srv");
		mkdirSync(srv);
		await Promise.all([buildDrivers(srv, ["dhttest"], "dynamic"), removed]);
		copyLibrary(srv);
		for (const f of ["k8s-pod.sh", "k8s-control.ts", "package.json"]) cpSync(join(root, "interop", f), join(srv, "interop", f));
		step(`Namespace ${NAMESPACE} and control pod`);
		await kube(["create", "-f", "-"], JSON.stringify({ apiVersion: "v1", kind: "Namespace", metadata: { name: NAMESPACE, labels: LABEL } }));
		const give = "until [ -f /srv/ready ]; do sleep 0.2; done; exec nc -lk -p 8080 -e sh /srv/interop/k8s-pod.sh give";
		await create([
			{
				apiVersion: "v1",
				kind: "Pod",
				metadata: { name: "control" },
				spec: {
					automountServiceAccountToken: false,
					securityContext: { runAsUser: 1000, runAsGroup: 1000, fsGroup: 1000 },
					containers: [{ name: "control", image: IMAGE, imagePullPolicy: "Never", command: ["sh", "-c", give], volumeMounts: [{ name: "srv", mountPath: "/srv" }] }],
					volumes: [{ name: "srv", emptyDir: {} }],
				},
			},
		]);
		await kube(["wait", "--for=condition=Ready", "pod/control", "--timeout=90s"]);
		// a relative path: a drive letter would look like the name of a pod
		await kube(["cp", "srv", `${NAMESPACE}/control:/`], "", stage);
		const tar = (lang: Lang) => `tar cf ${lang}.tar interop/k8s-pod.sh ${lang === "ts" ? "js" : `dhttest-${lang}`}`;
		await kube(["exec", "control", "--", "sh", "-ec", `cd /srv; chmod 755 dhttest-*; ${LANGS.map(tar).join("; ")}; touch ready`]);
	} finally {
		rmSync(stage, { recursive: true, force: true });
	}
	step("Nodes");
	const yaml = readFileSync(join(root, "website/content/examples/kubernetes.peers.yaml.txt"), "utf8");
	// one JSON object after the other
	const objects = (await kube(["create", "--dry-run=client", "-o", "json", "-f", "-"], yaml)).trim().split(/(?<=^\})\n(?=\{)/m).map((t) => JSON.parse(t) as Json);
	const kind = (k: string) => objects.find((o) => o.kind === k)!;
	const controlIp = (await kube(["get", "pod", "control", "-o", "jsonpath={.status.podIP}"])).trim();
	return { ...control(), guide: { Service: kind("Service"), StatefulSet: kind("StatefulSet") }, controlIp };
}

/** The program in the control pod; its answers come in any order. */
function control(): Pick<Cluster, "send" | "uptime" | "exec"> {
	const exec = spawn("kubectl", ["--context", CONTEXT, "--namespace", NAMESPACE, "exec", "-i", "control", "--", "node", "/srv/interop/k8s-control.ts"], { stdio: ["pipe", "pipe", "inherit"] });
	const waiting = new Map<number, (a: Answer) => void>();
	let id = 0;
	createInterface({ input: exec.stdout }).on("line", (line) => {
		const a = JSON.parse(line) as Answer;
		waiting.get(a.id)?.(a);
	});
	exec.stdin.on("error", () => {});
	exec.once("close", () => waiting.forEach((done, id) => done({ id, ms: 0, error: "the control pod is gone" })));
	const send: Cluster["send"] = (r, ms = 30_000) =>
		new Promise((resolve, reject) => {
			const mine = ++id;
			const done = (a: Answer) => {
				clearTimeout(timer);
				waiting.delete(mine);
				if (a.error !== undefined) reject(new Error(a.error));
				else resolve({ value: a.value, ms: a.ms });
			};
			const timer = setTimeout(() => done({ id: mine, ms, error: `no answer to ${r.op} ${String(r.line ?? "").split(" ")[0]} of ${r.ip ?? ""} within ${ms / 1000} s` }), ms);
			waiting.set(mine, done);
			exec.stdin.write(`${JSON.stringify({ ...r, id: mine })}\n`);
		});
	return { exec, send, uptime: async () => (await send({ op: "uptime" })).value as number };
}

export async function closeCluster(c: Cluster | undefined): Promise<void> {
	c?.exec.kill();
	await removeNamespace();
}

// --- nodes ---------------------------------------------------------------------------------------

/** `ip` and `uid` are those of the pod that runs now (`locate`). */
export type Node = { pod: string; set: string; lang: Lang; client: boolean; peer: string; ip: string; uid: string };
export type World = { cluster: Cluster; service: string; appKey: string; root?: Root; nodes: Node[] };
export const openWorld = (cluster: Cluster, service: string, root?: Root): World => ({ cluster, service, appKey: toHex(random(16)), nodes: [], ...(root ? { root } : {}) });

export type SetOptions = {
	lang: Lang;
	replicas: number;
	client?: boolean;
	/** `tcp` as in the guide; `dht`: ready only with contacts in the DHT; `none`: no traffic of probes. */
	probe?: "tcp" | "dht" | "none";
	/** false: one pod after the other, the default of Kubernetes. */
	parallel?: boolean;
	/** Another `dht` in node.json, another `appKey`. */
	dht?: Json | false;
	appKey?: string;
	/** More labels of the pods, for another Service. */
	labels?: Record<string, string>;
};

/** The Service of the guide with this name for the pods of a world. */
export const serviceOf = (w: World, publishNotReadyAddresses = true): Json => {
	const { spec } = w.cluster.guide.Service;
	return { apiVersion: "v1", kind: "Service", metadata: { name: w.service }, spec: { ...spec, selector: { app: w.service }, publishNotReadyAddresses } };
};

/** What the first container does besides copying the settings: fetch the programs, one Secret for all pods. */
const PREPARE = `mkdir -p /node/held
cp /settings/$HOSTNAME.json /node/node.json
cp /settings/$HOSTNAME.seed /node/node.seed
for f in /settings/$HOSTNAME.held.*; do if [ -f "$f" ]; then cp "$f" /node/held/\${f##*.}; fi; done
chmod 600 /node/node.seed`;

/**
 * The StatefulSet of the guide with another name and size, the driver instead of the image of the
 * service, and an `emptyDir` instead of the volume: a new pod has no `dht.cache`, only the Service.
 * With it the Secret of its settings. Its nodes are in `w.nodes` afterwards.
 */
export async function setOf(w: World, name: string, o: SetOptions): Promise<Json[]> {
	const s = structuredClone(w.cluster.guide.StatefulSet);
	const labels = { app: w.service, set: name };
	s.metadata = { name };
	delete s.status;
	delete s.spec.volumeClaimTemplates;
	Object.assign(s.spec, { serviceName: w.service, replicas: o.replicas, selector: { matchLabels: labels } });
	if (o.parallel === false) delete s.spec.podManagementPolicy;
	s.spec.template.metadata = { labels: { ...labels, ...o.labels } };
	const pod = s.spec.template.spec as Json;
	const [first, main] = [pod.initContainers[0], pod.containers[0]] as [Json, Json];
	const work = { name: "work", mountPath: "/work" };
	Object.assign(first, { image: IMAGE, imagePullPolicy: "Never", command: ["sh", "-ec", `wget -qO- http://${w.cluster.controlIp}:8080/${o.lang}.tar | tar x -C /work\n${PREPARE}`] });
	first.volumeMounts.push(work);
	const program = o.lang === "ts" ? ["node", "/work/js/src/bin/dhttest.ts"] : [`/work/dhttest-${o.lang}`];
	Object.assign(main, { image: IMAGE, imagePullPolicy: "Never", command: ["sh", "/work/interop/k8s-pod.sh", "serve", ...program, "serve", "/node/node.json"] });
	main.volumeMounts.push({ ...work, readOnly: true });
	if (o.probe === "dht") main.readinessProbe = { exec: { command: ["sh", "/work/interop/k8s-pod.sh", "ready"] }, periodSeconds: main.readinessProbe.periodSeconds };
	if (o.probe === "none") delete main.readinessProbe;
	pod.volumes = [{ name: "settings", secret: { secretName: name } }, ...["work", "node"].map((v) => ({ name: v, emptyDir: {} }))];
	const files: Record<string, string> = {};
	for (let i = 0; i < o.replicas; i++) w.nodes.push(await settingsOf(w, name, `${name}-${i}`, o, files));
	return [{ apiVersion: "v1", kind: "Secret", metadata: { name }, data: files }, s];
}

/** node.json, key and token of one pod, into the files of its Secret. */
async function settingsOf(w: World, set: string, pod: string, o: SetOptions, files: Record<string, string>): Promise<Node> {
	const id = createIdentity(random(32), "pq");
	const put = (name: string, content: string | Uint8Array) => (files[`${pod}.${name}`] = Buffer.from(content).toString("base64"));
	const verify = w.root !== undefined;
	const dht = o.dht ?? { scope: "lan", bootstrap: [`/dns/${w.service}/udp/${PORT}`], ...(o.client ? { mode: "client" } : {}), ...(verify ? { verify: true } : {}) };
	const config = {
		v: 1,
		seed: "node.seed",
		appKey: o.appKey ?? w.appKey,
		listen: [`/ip4/0.0.0.0/tcp/${PORT}`],
		mdns: false,
		local: false,
		connect: { lookup: false }, // only the DHT is left to find somebody
		...(w.root ? { roots: [rootIdText(w.root.rootId)] } : { mode: "open" }),
		dht,
	};
	put("json", JSON.stringify(config));
	put("seed", `${toHex(id.seed)}\n`);
	if (w.root) {
		// as in the folder held/ (`saveHeld`), but without a file on this machine
		const t = await issueToken(w.root, { holder: id.peerId, prefixes: ["node.dht."], expires: new Date(Date.now() + 30 * DAY) });
		put(`held.${toHex(tokenRef(t.token))}`, encodeValue(bundleValue(t)));
	}
	return { pod, set, lang: o.lang, client: o.client === true, peer: peerIdText(id.peerId), ip: "", uid: "" };
}

/** The pods as Kubernetes sees them. */
export type PodState = { name: string; uid: string; ip: string; ready: boolean; restarts: number; hostNetwork: boolean };
export async function podsOf(w: World): Promise<PodState[]> {
	const list = JSON.parse(await kube(["get", "pods", "-l", `app=${w.service}`, "-o", "json"])) as { items: Json[] };
	return list.items
		.filter((p) => !p.metadata.deletionTimestamp)
		.map((p) => ({
			name: p.metadata.name,
			uid: p.metadata.uid,
			ip: p.status.podIP ?? "",
			ready: (p.status.conditions ?? []).some((c: Json) => c.type === "Ready" && c.status === "True"),
			restarts: (p.status.containerStatuses ?? []).reduce((n: number, c: Json) => n + c.restartCount, 0),
			hostNetwork: p.spec.hostNetwork === true,
		}));
}

/** Waits until every node has a pod with an IP, not the one with this `uid`; notes both. */
export async function locate(w: World, nodes: Node[], ms = 120_000): Promise<void> {
	const before = new Map(nodes.map((n) => [n.pod, n.uid]));
	await reached("every pod has an address", ms, async () => {
		for (const p of await podsOf(w)) {
			const n = nodes.find((x) => x.pod === p.name);
			if (n && p.ip && p.uid !== before.get(p.name)) [n.uid, n.ip] = [p.uid, p.ip];
		}
		return nodes.every((n) => n.ip && n.uid !== before.get(n.pod));
	});
}

/** Polls until `ok` says so, at most `ms`; returns how long that took. */
export async function reached(what: string, ms: number, ok: () => Promise<boolean>, every = 200): Promise<number> {
	const t0 = Date.now();
	while (!(await ok())) {
		if (Date.now() - t0 > ms) throw new Error(`not within ${ms / 1000} s: ${what}`);
		await sleep(every);
	}
	return Date.now() - t0;
}

/** A command for the driver of a node. */
export const ask = (w: World, n: Node, line: string) => w.cluster.send({ op: "ask", ip: n.ip, line }, 60_000).then((a) => ({ answer: String(a.value), ms: a.ms }));

export type Status = { state: string; contacts: number; stored: number; published: number; verified?: number };
export async function statusOf(w: World, n: Node): Promise<Status> {
	const [state, ...rest] = (await ask(w, n, "status")).answer.split(" ");
	return { state, ...Object.fromEntries(rest.map((x) => [x.split("=")[0], Number(x.split("=")[1])])) } as Status;
}

/** Uptime when the program of the node began, ran, and was ready with its entry at another node. */
export type Times = { start: number; running: number; ready: number };
export async function timesOf(w: World, nodes: Node[], ms = 90_000): Promise<Times[]> {
	const all = new Map<Node, Times>();
	const missing = async () => (await Promise.all(nodes.filter((n) => !all.has(n)).map(async (n) => `${n.pod}: ${(await ask(w, n, "status").catch((e: Error) => ({ answer: e.message }))).answer}`))).join("; ");
	await reached("every node is ready", ms, async () => {
		await Promise.all(
			nodes
				.filter((n) => !all.has(n))
				.map(async (n) => {
					// a new pod answers only when its driver runs
					const t = (await ask(w, n, "times").catch(() => ({ answer: "" }))).answer.split(" ").map(Number);
					if (t.length === 3) all.set(n, { start: t[0]!, running: t[1]!, ready: t[2]! });
				}),
		);
		return all.size === nodes.length;
	}).catch(async (e: Error) => Promise.reject(new Error(`${e.message}: ${await missing()}`)));
	return nodes.map((n) => all.get(n)!);
}

export const address = (n: Node) => `/ip4/${n.ip}/tcp/${PORT}`;
export type Found = { asked: number; found: number; wrong: string[]; medianMs: number; maxMs: number };

/** Every one of `from` asks for every one of `to`, one after the other: `lookup`, or `call` with only the peer ID. */
export async function everyone(w: World, from: Node[], to: Node[], command: "lookup" | "call" = "lookup"): Promise<Found> {
	const wrong: string[] = [];
	const times: number[] = [];
	const right = (n: Node, answer: string) => (command === "lookup" ? answer === address(n) : new RegExp(`^\\[\\d+,${!n.client}\\]$`).test(answer));
	await Promise.all(
		from.map(async (a) => {
			for (const b of to) {
				if (a === b) continue;
				const r = await ask(w, a, `${command} ${b.peer}`).catch((e: Error) => ({ answer: `error ${e.message}`, ms: 0 }));
				times.push(r.ms);
				if (!right(b, r.answer)) wrong.push(`${a.pod} → ${b.pod}: ${r.answer}`);
			}
		}),
	);
	times.sort((a, b) => a - b);
	return { asked: times.length, found: times.length - wrong.length, wrong, medianMs: times[times.length >> 1] ?? 0, maxMs: times.at(-1) ?? 0 };
}
export const complete = (f: Found) => f.found === f.asked;
export const short = (f: Found) => ({ found: `${f.found}/${f.asked}`, medianMs: f.medianMs, maxMs: f.maxMs, ...(f.wrong.length ? { wrong: f.wrong.slice(0, 5) } : {}) });

/** Puts the clocks of all nodes forward, to `ms` from the real time: waiting times end so much earlier. */
export const later = (w: World, ms: number) => Promise.all(w.nodes.map((n) => ask(w, n, `later ${Math.round(ms)}`)));

/** Counters of a pod since it exists (k8s-pod.sh); reading them causes no traffic there. */
export type Bytes = { ipIn: number; ipOut: number; udpIn: number; udpOut: number; tcpIn: number; tcpOut: number; ethIn: number; ethOut: number };
export function parseBytes(text: string): Bytes {
	const [ipIn, ipOut, udpIn, udpOut, tcpIn, tcpOut, ethIn, ethOut] = text.trim().split(" ").map(Number) as [number, number, number, number, number, number, number, number];
	return { ipIn, ipOut, udpIn, udpOut, tcpIn, tcpOut, ethIn, ethOut };
}
export const since = (now: Bytes, then: Bytes): Bytes => Object.fromEntries(Object.entries(now).map(([k, v]) => [k, v - then[k as keyof Bytes]])) as Bytes;
export const podScript = (n: Node, args: string[]) => kube(["exec", n.pod, "-c", "greeter", "--", "sh", "/work/interop/k8s-pod.sh", ...args]);
export const bytesOf = async (n: Node) => parseBytes(await podScript(n, ["bytes"]));

/** Runs `task` for all, at most `width` at once: every `kubectl` needs memory here. */
export async function eachOf<T, R>(list: T[], width: number, task: (x: T) => Promise<R>): Promise<R[]> {
	const out: R[] = [];
	let next = 0;
	const worker = async () => {
		for (let i = next++; i < list.length; i = next++) out[i] = await task(list[i]!);
	};
	await Promise.all(Array.from({ length: width }, worker));
	return out;
}

/** Removes the sets of a world and waits until its pods are gone. */
export async function closeWorld(w: World): Promise<void> {
	await kube(["delete", "statefulset,service,secret", ...new Set(w.nodes.map((n) => n.set)), w.service, "--ignore-not-found", "--wait=true"]);
	await kube(["wait", "--for=delete", "pod", "-l", `app=${w.service}`, "--timeout=90s"]).catch(() => {});
}
