/**
 * Trial for QUIC as a second transport (PLANUNG QU4): checks and measures the programs in go/ and
 * rust/ in a container of its own without a network.
 *
 *   node interop/quic-spike/run.ts [udx|own] [check|loss|speed|wlan|full]      without a part: all
 *
 *   check  both languages with each other, somebody in the middle, a wrong group, the port shared
 *          with the DHT, a new local port, bytes and time of a new connection
 *   loss   answer times, data and items at 20 ms round trip and 0, 1 and 5 % loss each way
 *   speed  without delay and loss: one after another, uses the processor fully
 *
 * With `udx`: the trial for UDX in Rust and Node.js, next to TCP and QUIC (udx-world.ts), with raw
 * bytes also against go-udx, and forged packets from somebody else.
 *
 * With `own`: the trial for a protocol of our own in Node.js (PLANUNG QU5, own-world.ts), next to TCP
 * and UDX in Node.js and TCP and QUIC in Rust. Loss also in bursts, and packets that overtake; and
 *
 *   wlan   delays that change, losses in bursts and short gaps, a little like a wireless network
 *   full   a line of 50 Mbit/s with a small and a large buffer: alone, next to TCP, and two of a kind
 *
 * Client and server are in two network namespaces with a router between them. The first link takes
 * packets of the network apart one by one (no offloads), only then `tc netem` delays and drops them:
 * otherwise a lost "packet" would be up to 64 KB of TCP at once.
 */
import { spawn, spawnSync } from "node:child_process";
import { cpSync, mkdirSync, mkdtempSync, rmSync, statSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { copyLibrary, root, sh } from "../docker-drivers.ts";

const args = process.argv.slice(2);
const own = args[0] === "own";
/** Both trials with Node.js need the same image. */
const udx = args[0] === "udx" || own;
if (udx) args.shift();
const PARTS = ["check", "loss", "speed", ...(own ? ["wlan", "full"] : [])];
const parts = args.length ? args : PARTS;
if (parts.some((p) => !PARTS.includes(p))) {
	console.error("usage: node interop/quic-spike/run.ts [udx|own] [check|loss|speed|wlan|full]");
	process.exit(2);
}

const IMAGE = udx ? "alligator-udx" : "alligator-quic";
const TARGET = "alligator-quic-target"; // a volume of its own: other checkouts build in theirs
const here = join(root, "interop", "quic-spike");
const stage = mkdtempSync(join(tmpdir(), "alg-quic-"));
const names: string[] = [];

const ALPINE = `FROM node:24-alpine
RUN apk add --no-cache iproute2 libgcc mimalloc setpriv && ln -s $(ls /usr/lib/libmimalloc.so.* | head -n 1) /usr/lib/libmimalloc.so
ENV MIMALLOC=/usr/lib/libmimalloc.so
`;
/** udx-native has no program for Alpine: Debian for Node.js, with what the program in Rust needs. */
const DEBIAN = `FROM node:24-alpine AS musl
RUN apk add --no-cache libgcc mimalloc && mkdir /musl && cp /lib/ld-musl-x86_64.so.1 /usr/lib/libgcc_s.so.1 /musl/ && cp -L $(ls /usr/lib/libmimalloc.so.* | head -n 1) /musl/libmimalloc.so
FROM node:24-slim
RUN apt-get update -qq && apt-get install -y -qq --no-install-recommends iproute2 procps && rm -rf /var/lib/apt/lists/*
COPY --from=musl /musl /musl
RUN ln -s /musl/ld-musl-x86_64.so.1 /lib/ld-musl-x86_64.so.1 && echo /musl > /etc/ld-musl-x86_64.path
ENV MIMALLOC=/musl/libmimalloc.so
`;

const goBuild = (folder: string, name: string) => sh("go", ["build", "-ldflags=-s -w", "-o", join(stage, name), "."], { cwd: join(here, folder), env: { ...process.env, GOOS: "linux", GOARCH: "amd64", CGO_ENABLED: "0" } });

/** The program for Node.js with its package, installed without running any script. */
async function nodeProgram(): Promise<void> {
	copyLibrary(stage);
	const node = join(stage, "interop", "quic-spike", "node");
	mkdirSync(node, { recursive: true });
	cpSync(join(here, "node"), node, { recursive: true, filter: (f) => !f.includes("node_modules") });
	await sh(`npm ci --ignore-scripts --no-audit --no-fund`, [], { cwd: node, shell: true });
}

/** Where the native part of udx-native loads, and what happens elsewhere. */
async function platforms(): Promise<void> {
	const modules = join(stage, "interop", "quic-spike", "node", "node_modules");
	const test = `try { require("/m/node_modules/udx-native"); console.log("loads"); } catch (e) { console.log(e.code + ": " + e.message.split("\\n")[0]); }`;
	for (const [name, image, before] of [["Debian", "node:24-slim", ""], ["Alpine", "node:24-alpine", ""], ["no program for this system", "node:24-slim", "rm -r /m/node_modules/udx-native/prebuilds;"]]) {
		const r = spawnSync("docker", ["run", "--rm", "--network", "none", "-v", `${modules}:/from:ro`, image, "sh", "-c", `mkdir /m; cp -r /from /m/node_modules; ${before} node -e '${test}'`], { encoding: "utf8" });
		console.log(`     udx-native, ${name}: ${(r.stdout + r.stderr).trim()}`);
	}
}

/** The crates come from the local Cargo cache (`cargo fetch` before), the build itself is offline. */
async function buildRust(): Promise<void> {
	await sh("cargo", ["fetch", "--quiet", "--locked", "--manifest-path", join(here, "rust", "Cargo.toml")]);
	const cache = join(process.env.CARGO_HOME ?? join(process.env.USERPROFILE ?? process.env.HOME ?? "", ".cargo"), "registry");
	const script = `mkdir -p /usr/local/cargo/registry
cp -r /host-cargo/cache /host-cargo/index /usr/local/cargo/registry/
cd /src/interop/quic-spike/rust
cargo build --quiet --offline --locked --release --target-dir /target
strip -o /out/spike-rust /target/release/quic-spike`;
	await sh("docker", ["run", "--rm", "-e", "CARGO_BUILD_JOBS=2", "-e", "RUSTFLAGS=-C target-feature=-crt-static", "-v", `${root.replace(/[\\/]$/, "")}:/src:ro`, "-v", `${cache}:/host-cargo:ro`, "-v", `${TARGET}:/target`, "-v", `${stage}:/out`, "rust:1-alpine", "sh", "-ec", script]);
}

const inContainer = (part: string, args: string[]) =>
	new Promise<number>((resolve, reject) => {
		const name = `alligator-quic-${process.pid}-${[part, ...args].join("-")}`;
		names.push(name);
		sh("docker", ["create", "--name", name, "--network", "none", "--privileged", "--init", IMAGE, "node", "--no-warnings", `/work/interop/quic-spike/${own ? "own-world" : udx ? "udx-world" : "world"}.ts`, part, ...args])
			.then(() => sh("docker", ["cp", `${stage}/.`, `${name}:/work`]))
			.then(() => spawn("docker", ["start", "-a", name], { stdio: ["ignore", "inherit", "inherit"] }).once("close", (c) => resolve(c ?? 1)), reject);
	});

try {
	await Promise.all([
		own ? undefined : udx ? goBuild("go-udx", "spike-go-udx") : goBuild("go", "spike-go"),
		udx ? nodeProgram() : undefined,
		buildRust(),
		sh("docker", ["build", "-q", "-t", IMAGE, "-"], { input: udx ? DEBIAN : ALPINE }),
	]);
	const inside = join(stage, "interop", "quic-spike");
	mkdirSync(inside, { recursive: true });
	for (const f of ["net.ts", "world.ts", "udx-world.ts", "own-world.ts"]) cpSync(join(here, f), join(inside, f));
	for (const l of own ? ["rust"] : [udx ? "go-udx" : "go", "rust"]) console.log(`spike-${l}: ${(statSync(join(stage, `spike-${l}`)).size / 1e6).toFixed(1)} MB`);
	let bad = 0;
	if (udx && !own && parts.includes("check")) await platforms();
	if (parts.includes("check")) bad += await inContainer("check", []);
	if (parts.includes("loss") && own) for (const l of ["0", "1", "5", "bursts", "overtaking"]) bad += await inContainer("loss", [l]);
	else if (parts.includes("loss")) bad += (await Promise.all(["0", "1", "5"].map((l) => inContainer("loss", [l])))).reduce((a, b) => a + b);
	// every kind of connection has a line of its own
	const kinds = ["tcp", "own", "ownc", "owne", "ownk0", "ownk1", "udx"].map((t) => `node-${t}`).concat("rust-tcp", "rust-quic2", "rust-quicb");
	const alone = async (part: string, what: string) => void (bad += (await Promise.all(kinds.map((job) => inContainer(part, [what, job])))).reduce((a, b) => a + b));
	if (parts.includes("wlan")) await alone("wlan", "all");
	for (const buffer of parts.includes("full") ? ["small", "large", "long"] : []) await alone("full", buffer);
	if (parts.includes("speed")) bad += await inContainer("speed", []);
	process.exitCode = bad ? 1 : 0;
} finally {
	for (const n of names) spawnSync("docker", ["rm", "-f", n]);
	rmSync(stage, { recursive: true, force: true });
}
