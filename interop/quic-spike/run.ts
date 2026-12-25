/**
 * Trial for QUIC as a second transport (PLANUNG QU4): checks and measures the programs in go/ and
 * rust/ in a container of its own without a network.
 *
 *   node interop/quic-spike/run.ts [check|loss|speed]      without an argument: all three
 *
 *   check  both languages with each other, somebody in the middle, a wrong group, the port shared
 *          with the DHT, a new local port, bytes and time of a new connection
 *   loss   answer times, data and items at 20 ms round trip and 0, 1 and 5 % loss each way
 *   speed  without delay and loss: one after another, uses the processor fully
 *
 * Client and server are in two network namespaces with a router between them. The first link takes
 * packets of the network apart one by one (no offloads), only then `tc netem` delays and drops them:
 * otherwise a lost "packet" would be up to 64 KB of TCP at once.
 */
import { spawn, spawnSync } from "node:child_process";
import { copyFileSync, mkdtempSync, rmSync, statSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { root, sh } from "../docker-drivers.ts";

const PARTS = ["check", "loss", "speed"];
const parts = process.argv.length > 2 ? process.argv.slice(2) : PARTS;
if (parts.some((p) => !PARTS.includes(p))) {
	console.error("usage: node interop/quic-spike/run.ts [check|loss|speed]");
	process.exit(2);
}

const IMAGE = "alligator-quic";
const TARGET = "alligator-quic-target"; // a volume of its own: other checkouts build in theirs
const here = join(root, "interop", "quic-spike");
const stage = mkdtempSync(join(tmpdir(), "alg-quic-"));
const names: string[] = [];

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
		sh("docker", ["create", "--name", name, "--network", "none", "--privileged", "--init", "-e", "LD_PRELOAD=", IMAGE, "node", "--no-warnings", "/work/world.ts", part, ...args])
			.then(() => sh("docker", ["cp", `${stage}/.`, `${name}:/work`]))
			.then(() => spawn("docker", ["start", "-a", name], { stdio: ["ignore", "inherit", "inherit"] }).once("close", (c) => resolve(c ?? 1)), reject);
	});

try {
	await Promise.all([
		sh("go", ["build", "-ldflags=-s -w", "-o", join(stage, "spike-go"), "."], { cwd: join(here, "go"), env: { ...process.env, GOOS: "linux", GOARCH: "amd64", CGO_ENABLED: "0" } }),
		buildRust(),
		sh("docker", ["build", "-q", "-t", IMAGE, "-"], { input: "FROM node:24-alpine\nRUN apk add --no-cache iproute2 libgcc mimalloc setpriv && ln -s $(ls /usr/lib/libmimalloc.so.* | head -n 1) /usr/lib/libmimalloc.so\n" }),
	]);
	copyFileSync(join(here, "world.ts"), join(stage, "world.ts"));
	for (const l of ["go", "rust"]) console.log(`spike-${l}: ${(statSync(join(stage, `spike-${l}`)).size / 1e6).toFixed(1)} MB`);
	let bad = 0;
	if (parts.includes("check")) bad += await inContainer("check", []);
	// at 20 ms round trip the processor is hardly used: the rates of loss may run at the same time
	if (parts.includes("loss")) bad += (await Promise.all(["0", "1", "5"].map((l) => inContainer("loss", [l])))).reduce((a, b) => a + b);
	if (parts.includes("speed")) bad += await inContainer("speed", []);
	process.exitCode = bad ? 1 : 0;
} finally {
	for (const n of names) spawnSync("docker", ["rm", "-f", n]);
	rmSync(stage, { recursive: true, force: true });
}
