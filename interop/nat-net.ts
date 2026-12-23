/**
 * NAT test environment inside the container (PLANUNG 67 step 4b.6, D1–D9); started by
 * interop/docker-nat.ts. Every scenario runs in its own network (nat-world.ts), several at the
 * same time. The scenarios here dial and punch by hand: over the relay, with IPv6 behind a
 * firewall (step 4b.6c, J8), port mapping and reachability. Step 4b.7 measures bytes and time
 * until the relayed and until the direct connection: iptables counters in A's namespace, read
 * while the driver waits (measure). The scenarios of the connection manager (step 4f.8) are in
 * nat-find.ts.
 *
 *   node nat-net.ts <work> [only <text>] [jobs <n>]
 *   node nat-net.ts <work> idle [<minutes>]                 bytes while idle, 10 minutes
 *   node nat-net.ts <work> setup [eim|sym] [upnp|fw|open|drop|lan]
 *
 * As root, with NET_ADMIN. only: the scenarios whose name contains the text (several with |);
 * jobs: how many at the same time (default 8, 1 for times without load); setup: only the network
 * and the public side, for single steps (docker-nat.ts --debug).
 */
import { readdirSync, readFileSync, writeFileSync } from "node:fs";
import { spawnSync } from "node:child_process";
import { acctSetup, acctTake, first, kill, NODES, nsh, openWorld, prepare, publicSide, runScenarios, sh, sleep, start, work, type Engine, type Json, type Kind, type Row, type Scenario, type V6, type World } from "./nat-world.ts";
import { findScenarios, idleScenarios, type Init } from "./nat-find.ts";

const args = process.argv.slice(3);
const option = (name: string) => (args.includes(name) ? args[args.indexOf(name) + 1] : undefined);

await prepare();
const init = JSON.parse(await sh(`${work}/nattest-rust init ${NODES}`)) as Init;
// the default of 5 ms wall-clock time for the rights is too little under load: a wrong 403 (A.5)
for (const h of readdirSync(NODES)) {
	const p = `${NODES}/${h}/node.json`;
	const c = JSON.parse(readFileSync(p, "utf8")) as Json;
	writeFileSync(p, JSON.stringify({ ...c, limits: { ...(c.limits as Json | undefined), datalogTimeMs: 1000 } }));
}
const P = init.peers;

/** A dials B over R, echo, then hole punching by hand and echo. */
function scenario(name: string, kind: Kind, a: Engine, b: Engine, check: (r: Json) => boolean, v6?: V6): Scenario {
	return {
		name,
		world: { kind, ...(v6 ? { v6 } : {}) },
		run: async (w) => {
			await publicSide(w);
			// with IPv6, A and B listen on both families (a6, b6: same peers as a, b)
			const suffix = v6 ? "6" : "";
			await first(start(w, "b", b, `b${suffix}`));
			await acctSetup(w);
			const d = start(w, "a", a, `a${suffix}`, ["dial", P.b!, init.relay, "punch", "measure"]);
			await first(d); // {"peer"}
			await first(d); // {"phase": "ready"}
			// A holds its reservation at R and B its own, as in normal operation; then from zero
			await sleep(3000);
			await acctTake(w);
			d.proc.stdin!.write("\n");
			let r = await first(d, 120_000); // {"phase": "relay"}: relayed connection and one echo
			const relayed = await acctTake(w);
			if (r.phase === "relay") {
				d.proc.stdin!.write("\n");
				r = await first(d, 120_000); // hole punching and one echo, direct or over the relay
			}
			return { ok: check(r), result: { ...r, bytes: { relay: relayed, punch: await acctTake(w) } } };
		},
	};
}

/** Forwardings of miniupnpd in NAT2 to port 4100 (D7). */
const forwarded = async (w: World) => (await nsh(w, "nat2", "iptables-legacy -w -t nat -S MINIUPNPD")).includes("--dport 4100");

/** Scenario 4 (D6, D7): B behind NAT2 asks miniupnpd for a forwarding; A dials it directly, without relay. */
function portMapScenario(b: Engine): Scenario {
	return {
		name: `upnp: B ${b} mit portMapping, A Go direkt`,
		world: { kind: "eim", upnp: true },
		run: async (w) => {
			await publicSide(w);
			const pb = start(w, "b", b, "b-pm");
			await first(pb);
			const d = start(w, "a", "go", "a", ["dial", P["b-pm"]!, "/ip4/203.0.113.2/tcp/4100"]);
			await first(d);
			const r = await first(d, 120_000);
			const mapped = await forwarded(w);
			await kill(pb.proc, "clean");
			const result = { ...r, mapped, deleted: !(await forwarded(w)) };
			return { ok: r.connected === true && r.echo === true && mapped && result.deleted, result };
		},
	};
}

/** Scenario (c) and (d) of J8: B with H1 and H2 over IPv6 and R over IPv4 checks its
 * reachability; with port 4100 forwarded by hand A then dials B directly over IPv6. */
function reachScenario(b: Engine, v6: "fw" | "open"): Scenario {
	return {
		name: v6 === "fw" ? `ip6 fw: B ${b} mit Helfern über IPv6 meldet private` : `ip6 Port freigegeben: B ${b} public, A Go direkt über IPv6`,
		world: { kind: "sym", v6 },
		run: async (w) => {
			await publicSide(w);
			const pb = start(w, "b", b, "b6", ["connect", P.h1!, "/ip6/2001:db8::11/tcp/4100", "connect", P.h2!, "/ip6/2001:db8::12/tcp/4100", "reach"]);
			await first(pb);
			const r = await first(pb, 150_000);
			if (v6 === "fw") return { ok: r.reach === "private", result: r };
			const d = start(w, "a", "go", "a6", ["dial", P.b!, "/ip6/2001:db8:2::10/tcp/4100"]);
			await first(d);
			const x = await first(d, 120_000);
			return { ok: r.reach === "public" && x.connected === true && x.echo === true && x.relayed === false, result: { ...r, ...x } };
		},
	};
}

const direct = (r: Json) => r.echo === true && r.relayed === true && r.direct === true && r.directEcho === true;
/** direct over IPv6: the IPv4 NAT is symmetric, so only IPv6 can work (J8). */
const direct6 = (r: Json) => direct(r) && String(r.directAddr).includes("2001:db8:");
const relayOnly = (r: Json) => r.echo === true && r.relayed === true && r.direct === false && r.relayEcho !== false;

/** Dialing and punching by hand (4b.6, 4b.6b, 4b.6c), the long ones first. */
const byHand: Scenario[] = [
	// checks of the reachability wait for the tick of 30 s
	...(["go", "rust", "ts"] as const).map((b) => reachScenario(b, "fw")),
	reachScenario("rust", "open"),
	scenario("sym: A Go → B Rust, bleibt beim Relay", "sym", "go", "rust", relayOnly),
	scenario("sym: A TS → B Go, bleibt beim Relay", "sym", "ts", "go", relayOnly),
	scenario("ip6 verwirft alles: A Go → B Rust, bleibt beim Relay", "sym", "go", "rust", relayOnly, "drop"),
	scenario("eim: A Go → B Rust, direkt", "eim", "go", "rust", direct),
	scenario("eim: A Rust → B Go, direkt", "eim", "rust", "go", direct),
	scenario("eim: A TS → B Go, direkt", "eim", "ts", "go", direct),
	scenario("eim: A Go → B TS, direkt", "eim", "go", "ts", direct),
	scenario("eim: A TS → B Rust, direkt", "eim", "ts", "rust", direct),
	scenario("eim: A TS → B TS, direkt", "eim", "ts", "ts", direct),
	...(["rust", "go", "ts"] as const).map(portMapScenario),
	// IPv6 behind a router firewall without NAT (4b.6c, J8)
	scenario("ip6 fw: A Go → B Rust, direkt über IPv6", "sym", "go", "rust", direct6, "fw"),
	scenario("ip6 fw: A Rust → B Go, direkt über IPv6", "sym", "rust", "go", direct6, "fw"),
	scenario("ip6 fw: A TS → B Go, direkt über IPv6", "sym", "ts", "go", direct6, "fw"),
	scenario("ip6 fw: A Go → B TS, direkt über IPv6", "sym", "go", "ts", direct6, "fw"),
	scenario("ip6 fw: A Rust → B TS, direkt über IPv6", "sym", "rust", "ts", direct6, "fw"),
];

if (args[0] === "setup") {
	const opt = args[2];
	const v6 = opt === "fw" || opt === "open" || opt === "drop" ? opt : undefined;
	const w = await openWorld({ kind: (args[1] as Kind) ?? "eim", upnp: opt === "upnp", lan: opt === "lan", ...(v6 ? { v6 } : {}) });
	await publicSide(w);
	console.log(JSON.stringify({ ...init, namespaces: w.namespaces.map((n) => `${w.id}-${n}`), nodes: w.dir }));
	await new Promise(() => {});
}

const only = option("only");
const idle = args[0] === "idle";
const all = idle ? idleScenarios(init, Number(args[1] ?? 10)) : [...findScenarios(init), ...byHand];
const list = all.filter((s) => only === undefined || only.split("|").some((t) => s.name.includes(t)));
const t0 = Date.now();
const rows: Row[] = await runScenarios(list, Number(option("jobs") ?? 8), P);

let failed = 0;
for (const r of rows) {
	if (!r.ok) failed++;
	console.log(`${r.ok ? "ok  " : "FAIL"} ${r.scenario}  ${JSON.stringify(r.result)}`);
}
console.log(`${failed ? `${failed} von ${rows.length} fehlgeschlagen` : `alle ${rows.length} ok`} in ${Math.round((Date.now() - t0) / 1000)} s`);
spawnSync("ip", ["-all", "netns", "del"]);
process.exit(failed || rows.length === 0 ? 1 : 0);
