/**
 * NAT test environment inside the container (PLANUNG 67 step 4b.6, D1–D9); started by
 * interop/docker-nat.ts. Builds network namespaces: a public net 203.0.113.0/24 with relay R
 * and helpers H1, H2, and two private nets behind NAT1 (A) and NAT2 (B), runs the drivers
 * (nattest in Go, Rust and TS) and checks the scenarios.
 *
 *   node nat-net.ts <work>      (as root, with NET_ADMIN)
 */
import { spawn, spawnSync, type ChildProcess } from "node:child_process";
import { createInterface } from "node:readline";

const work = process.argv[2] ?? "/work";
const RELAY_IP = "203.0.113.10";

function sh(cmd: string): string {
	const r = spawnSync("sh", ["-c", cmd], { encoding: "utf8" });
	if (r.status !== 0) throw new Error(`${cmd}: ${r.stderr || r.stdout}`);
	return r.stdout;
}

type Kind = "eim" | "sym";

/** A veth pair: end a in namespace nsA ("" = here), end b in nsB; created under temporary
 * names, because the container itself already has an eth0. */
let pairs = 0;
function veth(a: string, nsA: string, b: string, nsB: string): void {
	const n = ++pairs;
	sh(`ip link add tmpa${n} type veth peer name tmpb${n}`);
	if (nsA) sh(`ip link set tmpa${n} netns ${nsA} && ip -n ${nsA} link set tmpa${n} name ${a}`);
	else sh(`ip link set tmpa${n} name ${a}`);
	sh(`ip link set tmpb${n} netns ${nsB} && ip -n ${nsB} link set tmpb${n} name ${b}`);
}

/** Namespaces and NATs (D2). */
async function setup(kind: Kind, upnp: boolean): Promise<void> {
	await teardown();
	// the public net is a plain switch: no netfilter on the bridge (Docker Desktop turns it on)
	spawnSync("sh", ["-c", "sysctl -qw net.bridge.bridge-nf-call-iptables=0 net.bridge.bridge-nf-call-ip6tables=0"]);
	sh("ip link add br0 type bridge && ip link set br0 up");
	const pub: Array<[string, string]> = [["r", "10"], ["h1", "11"], ["h2", "12"], ["nat1", "1"], ["nat2", "2"]];
	for (const [ns, host] of pub) {
		sh(`ip netns add ${ns}`);
		veth(`v-${ns}`, "", "eth0", ns);
		sh(`ip link set v-${ns} master br0 up`);
		sh(`ip -n ${ns} addr add 203.0.113.${host}/24 dev eth0 && ip -n ${ns} link set eth0 up && ip -n ${ns} link set lo up`);
	}
	for (const [nat, host, net] of [["nat1", "a", "1"], ["nat2", "b", "2"]] as const) {
		sh(`ip netns add ${host}`);
		veth("lan0", nat, "eth0", host);
		sh(`ip -n ${nat} addr add 10.0.${net}.1/24 dev lan0 && ip -n ${nat} link set lan0 up`);
		sh(`ip -n ${host} addr add 10.0.${net}.10/24 dev eth0 && ip -n ${host} link set eth0 up && ip -n ${host} link set lo up && ip -n ${host} route add default via 10.0.${net}.1`);
		sh(`ip netns exec ${nat} sysctl -qw net.ipv4.ip_forward=1`);
		sh(`ip netns exec ${nat} iptables -t nat -A POSTROUTING -o eth0 -j MASQUERADE${kind === "sym" ? " --random-fully" : ""}`);
		// new TCP connections to the NAT itself are dropped, as by home routers (D2)
		sh(`ip netns exec ${nat} iptables -A INPUT -i eth0 -p tcp -m conntrack --ctstate NEW -j DROP`);
	}
	if (upnp) {
		// miniupnpd in NAT2 (D7): forwards on request of the private net; Alpine's miniupnpd
		// writes to the legacy tables, so its chains are created there
		const ipt = "ip netns exec nat2 iptables-legacy";
		sh(`${ipt} -t nat -N MINIUPNPD && ${ipt} -t nat -I PREROUTING -i eth0 -j MINIUPNPD`);
		sh(`${ipt} -N MINIUPNPD && ${ipt} -I FORWARD -i eth0 -o lan0 -j MINIUPNPD`);
		sh(`${ipt} -t nat -N MINIUPNPD-POSTROUTING && ${ipt} -t nat -I POSTROUTING -o eth0 -j MINIUPNPD-POSTROUTING`);
		sh(`printf 'ext_ifname=eth0\\nlistening_ip=lan0\\nenable_upnp=yes\\nenable_natpmp=yes\\nsecure_mode=yes\\nsystem_uptime=yes\\next_allow_private_ipv4=yes\\nallow 1024-65535 10.0.2.0/24 1024-65535\\ndeny 0-65535 0.0.0.0/0 0-65535\\n' > /tmp/miniupnpd.conf`);
		procs.push(spawn("ip", ["netns", "exec", "nat2", "miniupnpd", "-d", "-f", "/tmp/miniupnpd.conf"], { stdio: "ignore" }));
		// multicast for SSDP on the private net
		sh(`ip -n nat2 route add 239.0.0.0/8 dev lan0 && ip -n b route add 239.0.0.0/8 dev eth0`);
	}
}

async function teardown(): Promise<void> {
	await Promise.all(
		procs.splice(0).map(
			(p) =>
				new Promise<void>((r) => {
					if (p.exitCode !== null || p.signalCode !== null) return r();
					p.once("exit", () => r());
					p.kill("SIGKILL");
				}),
		),
	);
	for (const ns of ["r", "h1", "h2", "nat1", "nat2"]) spawnSync("ip", ["link", "del", `v-${ns}`]);
	for (const ns of ["r", "h1", "h2", "nat1", "nat2", "a", "b"]) spawnSync("ip", ["netns", "del", ns]);
	spawnSync("ip", ["link", "del", "br0"]);
}

const procs: ChildProcess[] = [];
const ENGINES = {
	go: [`${work}/nattest-go`],
	rust: [`${work}/nattest-rust`],
	ts: ["node", `${work}/js/src/bin/nattest.ts`],
} as const;
type Engine = keyof typeof ENGINES;

/** Starts a driver in a namespace; resolves with its JSON lines. */
function start(ns: string, engine: Engine, dir: string, extra: string[] = []): { lines: AsyncIterator<Record<string, unknown>>; proc: ChildProcess } {
	const [cmd, ...pre] = ENGINES[engine];
	// stdin stays open: its end stops a serving driver cleanly
	const proc = spawn("ip", ["netns", "exec", ns, cmd!, ...pre, "run", `${work}/nodes/${dir}/node.json`, ...extra], { stdio: ["pipe", "pipe", "inherit"] });
	procs.push(proc);
	const rl = createInterface({ input: proc.stdout! });
	const it = rl[Symbol.asyncIterator]();
	const lines: AsyncIterator<Record<string, unknown>> = {
		next: async () => {
			for (;;) {
				const r = await it.next();
				if (r.done) return { done: true, value: undefined };
				try {
					return { done: false, value: JSON.parse(r.value) };
				} catch {
					// not a JSON line
				}
			}
		},
	};
	return { lines, proc };
}

async function first(x: { lines: AsyncIterator<Record<string, unknown>> }, ms = 60_000): Promise<Record<string, unknown>> {
	const t = new Promise<never>((_, rej) => setTimeout(() => rej(new Error("timeout")), ms).unref());
	const r = await Promise.race([x.lines.next(), t]);
	if (r.done) throw new Error("driver ended");
	return r.value;
}

const init = JSON.parse(sh(`${work}/nattest-rust init ${work}/nodes`)) as { peers: Record<string, string>; relay: string };
const P = init.peers;
const helper = (name: string, host: string) => ["connect", P[name]!, `/ip4/${host}/tcp/4100`];

type Row = { scenario: string; ok: boolean; result: Record<string, unknown> };
const rows: Row[] = [];

/** Public side: R (Go), H1 (Rust), H2 (TS), all with "nat" (13.2). */
async function publicSide(): Promise<void> {
	await first(start("r", "go", "r"));
	await first(start("h1", "rust", "h1"));
	await first(start("h2", "ts", "h2"));
}

async function scenario(name: string, kind: Kind, a: Engine, b: Engine, check: (r: Record<string, unknown>) => boolean): Promise<void> {
	await setup(kind, false);
	try {
		await publicSide();
		await first(start("b", b, "b"));
		const d = start("a", a, "a", ["dial", P.b!, init.relay, "punch"]);
		await first(d); // {"peer"}
		const r = await first(d, 120_000);
		rows.push({ scenario: name, ok: check(r), result: r });
	} catch (e) {
		rows.push({ scenario: name, ok: false, result: { error: String(e) } });
	} finally {
		await teardown();
	}
	const r = rows.at(-1)!;
	console.error(`${r.ok ? "ok  " : "FAIL"} ${r.scenario}`);
}

/** Forwardings of miniupnpd in NAT2 to port 4100 (D7). */
const forwarded = () => (spawnSync("ip", ["netns", "exec", "nat2", "iptables-legacy", "-t", "nat", "-S", "MINIUPNPD"], { encoding: "utf8" }).stdout ?? "").includes("--dport 4100");

/** Scenario 4 (D6, D7): B behind NAT2 asks miniupnpd for a forwarding; A dials it directly, without relay. */
async function portMapScenario(b: Engine): Promise<void> {
	const name = `upnp: B ${b} mit portMapping, A Go direkt`;
	await setup("eim", true);
	try {
		await publicSide();
		const pb = start("b", b, "b-pm");
		await first(pb);
		const d = start("a", "go", "a", ["dial", P["b-pm"]!, "/ip4/203.0.113.2/tcp/4100"]);
		await first(d);
		const r = await first(d, 120_000);
		const mapped = forwarded();
		pb.proc.stdin!.end();
		await new Promise<void>((res) => (pb.proc.exitCode !== null ? res() : pb.proc.once("exit", () => res())));
		const result = { ...r, mapped, deleted: !forwarded() };
		rows.push({ scenario: name, ok: r.connected === true && r.echo === true && mapped && result.deleted, result });
	} catch (e) {
		rows.push({ scenario: name, ok: false, result: { error: String(e) } });
	} finally {
		await teardown();
	}
	const r = rows.at(-1)!;
	console.error(`${r.ok ? "ok  " : "FAIL"} ${r.scenario}`);
}

const direct = (r: Record<string, unknown>) => r.echo === true && r.relayed === true && r.direct === true && r.directEcho === true;
const relayOnly = (r: Record<string, unknown>) => r.echo === true && r.relayed === true && r.direct === false && r.relayEcho !== false;

if (process.argv[3] === "setup") {
	// only the network and the public side, for single steps (--debug)
	await setup((process.argv[4] as Kind) ?? "eim", process.argv[5] === "upnp");
	await publicSide();
	console.log(JSON.stringify(init));
	await new Promise(() => {});
}
await scenario("eim: A Go → B Rust, direkt", "eim", "go", "rust", direct);
await scenario("eim: A Rust → B Go, direkt", "eim", "rust", "go", direct);
await scenario("sym: A Go → B Rust, bleibt beim Relay", "sym", "go", "rust", relayOnly);
await scenario("eim: A TS → B Go, direkt", "eim", "ts", "go", direct);
await scenario("eim: A Go → B TS, direkt", "eim", "go", "ts", direct);
await scenario("eim: A TS → B Rust, direkt", "eim", "ts", "rust", direct);
await scenario("eim: A TS → B TS, direkt", "eim", "ts", "ts", direct);
await scenario("sym: A TS → B Go, bleibt beim Relay", "sym", "ts", "go", relayOnly);
for (const b of ["rust", "go", "ts"] as const) await portMapScenario(b);

let failed = 0;
for (const r of rows) {
	if (!r.ok) failed++;
	console.log(`${r.ok ? "ok  " : "FAIL"} ${r.scenario}  ${JSON.stringify(r.result)}`);
}
console.log(failed ? `${failed} von ${rows.length} fehlgeschlagen` : `alle ${rows.length} ok`);
process.exit(failed ? 1 : 0);
void helper;
void RELAY_IP;
