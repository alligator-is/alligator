/**
 * Worlds of the NAT test environment (PLANUNG 4b.6, 4f.8): every scenario gets its own network
 * namespaces, bridge, node folders and drivers under its own prefix, so that scenarios run at
 * the same time without disturbing each other. All worlds use the same addresses:
 *
 *   public net 203.0.113.0/24 (2001:db8::/64): relay R .10, helpers H1 .11, H2 .12, NAT1 .1,
 *   NAT2 .2; private net 10.0.1.0/24 (2001:db8:1::/64) with A .10 behind NAT1 and 10.0.2.0/24
 *   (2001:db8:2::/64) with B .10 behind NAT2; with `lan` B is .11 next to A behind NAT1.
 */
import { spawn, type ChildProcess } from "node:child_process";
import { cpSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { createInterface } from "node:readline";

export const work = process.argv[2] ?? "/work";
/** Node folders of `nattest init` and one copy per world; not on the mounted folder. */
export const TMP = "/tmp/alligator-nat";
export const NODES = `${TMP}/nodes`;
export const RELAY_IP = "203.0.113.10";

export type Json = Record<string, unknown>;
/** What a router does with the port 4100 of a node: `eim` keeps it, `shift` makes it 5100, the same for
 * every target, `sym` gives each target another one. */
export type Kind = "eim" | "sym" | "shift";
/** IPv6 behind the routers (J8): fw lets in only what belongs to an existing connection,
 * open also new connections to port 4100 of B (forwarded by hand), udp those over UDP only, drop
 * nothing at all. */
export type V6 = "fw" | "open" | "udp" | "drop";
export type WorldOptions = {
	kind: Kind;
	/** NAT2, when it is another one */
	kind2?: Kind;
	/** The routers answer to what they do not know (RST, ICMP) instead of dropping it. */
	reject?: boolean;
	/** NAT1 lets no UDP through. */
	noUdp?: boolean;
	/** First three bytes of the public net, otherwise 203.0.113. */
	net?: string;
	/** ms from every node of the public net to every other */
	delay?: number;
	upnp?: boolean;
	v6?: V6;
	lan?: boolean;
};

export type Engine = "go" | "rust" | "ts";
/** The drivers: nattest for dialing and the connection manager, invitetest for invitations (4c.9), dhttest for the own DHT (4d.6). */
export type DriverName = "nattest" | "invitetest" | "dhttest";
export const program = (driver: DriverName, engine: Engine) => (engine === "ts" ? ["node", `${work}/js/src/bin/${driver}.ts`] : [`${work}/${driver}-${engine}`]);

/** A network of its own with its drivers. */
export type World = WorldOptions & { id: string; dir: string; namespaces: string[]; procs: ChildProcess[]; drivers: Driver[] };

export const sleep = (ms: number) => new Promise<void>((r) => setTimeout(r, ms));

/** Runs a script with `sh -e`; several run at the same time. */
export function sh(script: string): Promise<string> {
	return new Promise((resolve, reject) => {
		const p = spawn("sh", ["-ec", script], { stdio: ["ignore", "pipe", "pipe"] });
		let [out, err] = ["", ""];
		p.stdout.on("data", (d) => (out += d));
		p.stderr.on("data", (d) => (err += d));
		p.once("close", (code) => (code === 0 ? resolve(out) : reject(new Error(`${script.slice(0, 200)}: ${err || out}`))));
	});
}

/** The namespace of `name` (r, h1, h2, nat1, nat2, a, b) in this world. */
export const ns = (w: World, name: string) => `${w.id}-${name}`;
/** `sh` in a namespace. */
export const nsh = (w: World, name: string, cmd: string) => sh(`ip netns exec ${ns(w, name)} ${cmd}`);

let count = 0;
let pairs = 0;

/** A veth pair: end a in namespace nsA ("" = here), end b in nsB; created under temporary
 * names, because the container itself already has an eth0. */
export function veth(a: string, nsA: string, b: string, nsB: string): string {
	const n = ++pairs;
	return `ip link add tmpa${n} type veth peer name tmpb${n}
${nsA ? `ip link set tmpa${n} netns ${nsA}; ip -n ${nsA} link set tmpa${n} name ${a}` : `ip link set tmpa${n} name ${a}`}
ip link set tmpb${n} netns ${nsB}; ip -n ${nsB} link set tmpb${n} name ${b}
`;
}

/** A new namespace with IPv6 switched on (R, H1 and H2 always listen on :: too, J8). */
export const netns = (n: string) => `ip netns add ${n}
ip netns exec ${n} sysctl -qw net.ipv6.conf.all.disable_ipv6=0 net.ipv6.conf.default.disable_ipv6=0
ip -n ${n} link set lo up
`;

/** Once for the container: the bridges are plain switches, without netfilter (Docker Desktop
 * turns it on); what a stopped run left is removed. */
export async function prepare(): Promise<void> {
	rmSync(TMP, { recursive: true, force: true });
	mkdirSync(TMP, { recursive: true });
	await sh(`sysctl -qw net.bridge.bridge-nf-call-iptables=0 net.bridge.bridge-nf-call-ip6tables=0 || true
sysctl -qw net.ipv6.conf.all.disable_ipv6=0 net.ipv6.conf.default.disable_ipv6=0 || true
ip netns add first; ip netns del first
for n in $(ip netns list | grep -oE '^w[0-9]+-[a-z0-9]+'); do ip netns del $n; done
for l in $(ip -o link | grep -oE ' (vw|brw|tmp)[a-z0-9]+' | sort -u); do ip link del $l 2>/dev/null || true; done`);
}

/** Builds the namespaces and NATs (D2); with v6 also IPv6 behind a firewall (J8). */
export async function openWorld(o: WorldOptions): Promise<World> {
	const id = `w${++count}`;
	const pub: Array<[string, string]> = [["r", "10"], ["h1", "11"], ["h2", "12"], ["nat1", "1"], ...(o.lan ? [] : [["nat2", "2"] as [string, string]])];
	const w: World = { ...o, id, dir: `${TMP}/${id}`, namespaces: [...pub.map(([n]) => n), "a", "b"], procs: [], drivers: [] };
	cpSync(NODES, w.dir, { recursive: true });
	const publicNet = o.net ?? "203.0.113";
	let s = `ip link add br${id} type bridge; ip link set br${id} up\n`;
	for (const [name, host] of pub) {
		const n = ns(w, name);
		s += netns(n) + veth(`v${id}${name}`, "", "eth0", n);
		s += `ip link set v${id}${name} master br${id} up
ip -n ${n} addr add ${publicNet}.${host}/24 dev eth0; ip -n ${n} link set eth0 up\n`;
		if (o.v6) {
			// nodad: the address is usable at once (no duplicate detection on this test net)
			s += `ip -n ${n} addr add 2001:db8::${host}/64 dev eth0 nodad\n`;
			for (const net of ["1", "2"]) if (name !== `nat${net}`) s += `ip -n ${n} -6 route add 2001:db8:${net}::/64 via 2001:db8::${net}\n`;
		}
		if (o.delay) s += `ip netns exec ${n} tc qdisc add dev eth0 root netem delay ${o.delay}ms\n`;
	}
	const routers: Array<[string, string, string[]]> = o.lan ? [["nat1", "1", ["a", "b"]]] : [["nat1", "1", ["a"]], ["nat2", "2", ["b"]]];
	for (const [name, net, hosts] of routers) {
		const nat = ns(w, name);
		// the private net is a switch in the router; mcast_snooping off: multicast reaches everyone
		s += `ip netns exec ${nat} sysctl -qw net.bridge.bridge-nf-call-iptables=0 net.bridge.bridge-nf-call-ip6tables=0 2>/dev/null || true
ip -n ${nat} link add lan0 type bridge mcast_snooping 0
ip -n ${nat} addr add 10.0.${net}.1/24 dev lan0; ip -n ${nat} link set lan0 up\n`;
		hosts.forEach((h, i) => {
			const host = ns(w, h);
			s += netns(host) + veth(`p${h}`, nat, "eth0", host);
			s += `ip -n ${nat} link set p${h} master lan0 up
ip -n ${host} addr add 10.0.${net}.${10 + i}/24 dev eth0; ip -n ${host} link set eth0 up; ip -n ${host} route add default via 10.0.${net}.1\n`;
		});
		const kind = (name === "nat2" && o.kind2) || o.kind;
		s += `ip netns exec ${nat} sysctl -qw net.ipv4.ip_forward=1\n`;
		if (kind === "shift") for (const p of ["tcp", "udp"]) s += `ip netns exec ${nat} iptables -t nat -A POSTROUTING -o eth0 -p ${p} --sport 4100 -j SNAT --to-source ${publicNet}.${net}:5100\n`;
		s += `ip netns exec ${nat} iptables -t nat -A POSTROUTING -o eth0 -j MASQUERADE${kind === "sym" ? " --random-fully" : ""}\n`;
		// what is new to the NAT itself is dropped, as by home routers (D2), or refused, as by OpenWrt
		for (const [p, refuse] of [["tcp", "REJECT --reject-with tcp-reset"], ["udp", "REJECT"]]) s += `ip netns exec ${nat} iptables -A INPUT -i eth0 -p ${p} -m conntrack --ctstate NEW -j ${o.reject ? refuse : "DROP"}\n`;
		if (o.noUdp && name === "nat1") for (const t of ["iptables", "ip6tables"]) s += `ip netns exec ${nat} ${t} -A FORWARD -p udp -j DROP\n`;
		if (o.v6) {
			// IPv6 without NAT: the router forwards, its firewall decides what comes in (J4, J8)
			const [host] = hosts;
			const ipt = `ip netns exec ${nat} ip6tables`;
			s += `ip -n ${nat} addr add 2001:db8:${net}::1/64 dev lan0 nodad
ip -n ${ns(w, host!)} addr add 2001:db8:${net}::10/64 dev eth0 nodad; ip -n ${ns(w, host!)} -6 route add default via 2001:db8:${net}::1
ip netns exec ${nat} sysctl -qw net.ipv6.conf.all.forwarding=1
${ipt} -A INPUT -i eth0 -p tcp -m conntrack --ctstate NEW -j DROP
${ipt} -A INPUT -i eth0 -p udp -m conntrack --ctstate NEW -j DROP\n`;
			if (o.v6 !== "drop") s += `${ipt} -A FORWARD -i eth0 -o lan0 -m conntrack --ctstate ESTABLISHED,RELATED -j ACCEPT\n`;
			const opened = host !== "b" ? [] : o.v6 === "open" ? ["tcp", "udp"] : o.v6 === "udp" ? ["udp"] : [];
			for (const p of opened) s += `${ipt} -A FORWARD -i eth0 -o lan0 -p ${p} -d 2001:db8:2::10 --dport 4100 -j ACCEPT\n`;
			s += `${ipt} -A FORWARD -i eth0 -o lan0 -j DROP\n`;
		}
	}
	try {
		await sh(s);
		if (o.upnp) await startUpnp(w);
	} catch (e) {
		await closeWorld(w);
		throw e;
	}
	return w;
}

/** miniupnpd in NAT2 (D7): forwards on request of the private net; Alpine's miniupnpd writes to
 * the legacy tables, so its chains are created there. */
async function startUpnp(w: World): Promise<void> {
	const ipt = `ip netns exec ${ns(w, "nat2")} iptables-legacy -w`;
	const conf = `${w.dir}/miniupnpd.conf`;
	writeFileSync(
		conf,
		"ext_ifname=eth0\nlistening_ip=lan0\nenable_upnp=yes\nenable_natpmp=yes\nsecure_mode=yes\nsystem_uptime=yes\next_allow_private_ipv4=yes\nallow 1024-65535 10.0.2.0/24 1024-65535\ndeny 0-65535 0.0.0.0/0 0-65535\n",
	);
	await sh(`${ipt} -t nat -N MINIUPNPD; ${ipt} -t nat -I PREROUTING -i eth0 -j MINIUPNPD
${ipt} -N MINIUPNPD; ${ipt} -I FORWARD -i eth0 -o lan0 -j MINIUPNPD
${ipt} -t nat -N MINIUPNPD-POSTROUTING; ${ipt} -t nat -I POSTROUTING -o eth0 -j MINIUPNPD-POSTROUTING
ip -n ${ns(w, "nat2")} route add 239.0.0.0/8 dev lan0; ip -n ${ns(w, "b")} route add 239.0.0.0/8 dev eth0`); // multicast for SSDP on the private net
	w.procs.push(spawn("ip", ["netns", "exec", ns(w, "nat2"), "miniupnpd", "-d", "-f", conf, "-P", `${w.dir}/miniupnpd.pid`], { stdio: "ignore" }));
	// a node that asks before it listens tries again only after 5 minutes (12.2)
	await sh(`for i in $(seq 100); do ip netns exec ${ns(w, "nat2")} ss -uln | grep -q ':1900 ' && exit 0; sleep 0.1; done; echo "miniupnpd does not listen" >&2; exit 1`);
}

/** Ends a process and waits for its end. */
export function kill(p: ChildProcess, how: "SIGKILL" | "clean" = "SIGKILL"): Promise<void> {
	return new Promise((r) => {
		if (p.exitCode !== null || p.signalCode !== null) return r();
		p.once("exit", () => r());
		// the end of stdin stops a serving driver cleanly
		if (how === "clean") p.stdin?.end();
		else p.kill("SIGKILL");
	});
}

export async function closeWorld(w: World): Promise<void> {
	await Promise.all(w.procs.splice(0).map((p) => kill(p)));
	await sh(w.namespaces.map((n) => `ip netns del ${ns(w, n)} 2>/dev/null || true`).join("\n") + `\nip link del br${w.id} 2>/dev/null || true`);
	rmSync(w.dir, { recursive: true, force: true });
}

/** A state of a peer as `watch` prints it. */
export type StateLine = { state: string; peer: string; at: number };
/** A running driver: its states and its other JSON lines, in order. */
export type Driver = { name: string; proc: ChildProcess; states: StateLine[]; lines: Json[]; ended: boolean; wake: Set<() => void> };

/** Starts a driver in a namespace with the node folder `dir` of the world. */
export function start(w: World, name: string, engine: Engine, dir: string, extra: string[] = [], driver: DriverName = "nattest"): Driver {
	const [cmd, ...pre] = program(driver, engine);
	const proc = spawn("ip", ["netns", "exec", ns(w, name), cmd!, ...pre, "run", `${w.dir}/${dir}/node.json`, ...extra], { stdio: ["pipe", "pipe", "pipe"] });
	w.procs.push(proc);
	proc.stdin!.on("error", () => {}); // the driver ended
	const d: Driver = { name: `${name} (${engine})`, proc, states: [], lines: [], ended: false, wake: new Set() };
	w.drivers.push(d);
	const wake = () => [...d.wake].forEach((f) => f());
	createInterface({ input: proc.stderr! }).on("line", (l) => console.error(`     ${w.id} ${d.name}: ${l}`));
	const out = createInterface({ input: proc.stdout! });
	out.on("line", (l) => {
		let v: Json;
		try {
			v = JSON.parse(l);
		} catch {
			return; // not a JSON line
		}
		if ("state" in v) d.states.push(v as StateLine);
		else d.lines.push(v);
		wake();
	});
	out.on("close", () => {
		d.ended = true;
		wake();
	});
	return d;
}

/** Waits until `get` returns something; checked after every line of the driver. */
export async function until<T>(d: Driver, what: string, ms: number, get: () => T | undefined): Promise<T> {
	const end = Date.now() + ms;
	for (;;) {
		const v = get();
		if (v !== undefined) return v;
		if (d.ended) throw new Error(`${d.name} ended, waiting for ${what}`);
		const left = end - Date.now();
		if (left <= 0) throw new Error(`${d.name}: no ${what} within ${ms / 1000} s; states ${d.states.map((s) => `${s.peer.slice(0, 9)} ${s.state}`).join(", ")}`);
		await new Promise<void>((r) => {
			const f = () => (clearTimeout(t), d.wake.delete(f), r());
			const t = setTimeout(f, left);
			d.wake.add(f);
		});
	}
}

/** The next JSON line that is not a state. */
export const first = (d: Driver, ms = 60_000) => until(d, "line", ms, () => d.lines.shift());

/** Sends a command to a driver in `watch` and waits for its answer. */
export function command(d: Driver, line: string, ms = 30_000): Promise<Json> {
	d.proc.stdin!.write(`${line}\n`);
	return first(d, ms);
}

/** Changes `node.json` of a node folder of this world. */
export function config(w: World, dir: string, change: (c: Json) => void): void {
	const p = `${w.dir}/${dir}/node.json`;
	const c = JSON.parse(readFileSync(p, "utf8")) as Json;
	change(c);
	writeFileSync(p, JSON.stringify(c));
}

/** Public side: R (Go), H1 (Rust), H2 (TS), all with "nat" (12.2). */
export async function publicSide(w: World): Promise<Record<"r" | "h1" | "h2", Driver>> {
	const p = { r: start(w, "r", "go", "r"), h1: start(w, "h1", "rust", "h1"), h2: start(w, "h2", "ts", "h2") };
	await Promise.all([first(p.r), first(p.h1), first(p.h2)]);
	return p;
}

/** Byte counters in A's namespace (4b.7): everything A sends and receives on the wire (IP and
 * TCP headers included), split into relay R, peer B (its NAT or its IPv6 net) and the rest. */
const COUNTED: Array<[tool: string, relay: string, peer: string]> = [
	["iptables", RELAY_IP, "203.0.113.2"],
	["ip6tables", "2001:db8::10", "2001:db8:2::/64"],
];
export async function acctSetup(w: World): Promise<void> {
	for (const [tool, relay, peer] of COUNTED) {
		const ipt = `ip netns exec ${ns(w, "a")} ${tool}`;
		await sh(`${ipt} -N ACCTO; ${ipt} -I OUTPUT 1 -j ACCTO; ${ipt} -A ACCTO -d ${relay}; ${ipt} -A ACCTO -d ${peer}; ${ipt} -A ACCTO ! -o lo
${ipt} -N ACCTI; ${ipt} -I INPUT 1 -j ACCTI; ${ipt} -A ACCTI -s ${relay}; ${ipt} -A ACCTI -s ${peer}; ${ipt} -A ACCTI ! -i lo`);
	}
}
export type Bytes = { relay: number; peer: number; other: number };
/** Packets and bytes of the rules of a chain. */
export function rules(list: string): Array<{ packets: number; bytes: number }> {
	return list
		.trim()
		.split("\n")
		.slice(2)
		.map((l) => {
			const [packets, bytes] = l.trim().split(/\s+/).map(Number);
			return { packets: packets!, bytes: bytes! };
		});
}
/** Reads and zeroes the counters. */
export async function acctTake(w: World): Promise<Bytes> {
	const sum = [0, 0, 0];
	for (const [tool] of COUNTED)
		for (const chain of ["ACCTO", "ACCTI"]) {
			const list = await nsh(w, "a", `${tool} -nvxL ${chain}`);
			await nsh(w, "a", `${tool} -Z ${chain}`);
			rules(list).forEach((r, i) => (sum[i]! += r.bytes));
		}
	return { relay: sum[0]!, peer: sum[1]!, other: sum[2]! - sum[0]! - sum[1]! };
}

/** The result of a scenario; `ms` and `bytes` go into the table. */
export type Result = { ok: boolean; result: Json };
export type Scenario = { name: string; alone?: boolean; world: WorldOptions; run: (w: World) => Promise<Result> };
export type Row = Result & { scenario: string };

/** The states each driver reported, with ms since the first one, for a failed scenario. */
async function history(w: World, peers: Record<string, string>): Promise<string> {
	const name = (id: string) => Object.entries(peers).find(([, p]) => p === id)?.[0] ?? id.slice(0, 8);
	const t0 = Math.min(...w.drivers.flatMap((d) => d.states.map((s) => s.at)));
	const out: string[] = [];
	for (const d of w.drivers) {
		if (!d.states.length) continue;
		out.push(`     ${w.id} ${d.name}: ${d.states.map((s) => `${name(s.peer)} ${s.state} +${s.at - t0}`).join(", ")}`);
		if (d.ended) continue;
		for (const id of new Set(d.states.map((s) => s.peer).filter((p) => p !== "net"))) {
			const c = await command(d, `conns ${id}`, 5_000).catch((e) => ({ conns: String(e) }));
			out.push(`     ${w.id} ${d.name}: ${name(id)} ${JSON.stringify(c.conns)}`);
		}
	}
	return out.join("\n");
}

/**
 * Runs the scenarios, each in its own world: first those marked `alone` one after the other (a
 * race of a few milliseconds decides them, load would shift it), then the others, `jobs` at the
 * same time. The rows keep the order.
 */
export async function runScenarios(list: Scenario[], jobs: number, peers: Record<string, string>): Promise<Row[]> {
	const rows: Row[] = [];
	const alone = [...list.keys()].filter((i) => list[i]!.alone);
	const rest = [...list.keys()].filter((i) => !list[i]!.alone);
	const worker = async (queue: number[]) => {
		for (let i = queue.shift(); i !== undefined; i = queue.shift()) {
			const s = list[i]!;
			const t0 = Date.now();
			let w: World | undefined;
			let r: Result;
			try {
				w = await openWorld(s.world);
				r = await s.run(w);
			} catch (e) {
				r = { ok: false, result: { error: String(e) } };
			}
			if (w) {
				if (!r.ok) console.error(await history(w, peers).catch(String));
				await closeWorld(w);
			}
			rows[i] = { scenario: s.name, ...r };
			console.error(`${r.ok ? "ok  " : "FAIL"} ${s.name}  (${Math.round((Date.now() - t0) / 1000)} s)${r.ok ? "" : `  ${JSON.stringify(r.result)}`}`);
		}
	};
	await worker(alone);
	await Promise.all(Array.from({ length: Math.min(jobs, rest.length) }, () => worker(rest)));
	return rows;
}
