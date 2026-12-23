/**
 * What docker-nat.ts, docker-ws.ts and k8s-mdns.ts share: the drivers in Go and Rust, built for
 * Linux.
 */
import { spawn, type SpawnOptions } from "node:child_process";
import { chmodSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

export const root = fileURLToPath(new URL("..", import.meta.url));

/** Runs a command to its end; its output is only shown in the error. */
export function sh(cmd: string, args: string[], opts: SpawnOptions & { input?: string } = {}): Promise<void> {
	return new Promise((resolve, reject) => {
		const p = spawn(cmd, args, { ...opts, stdio: ["pipe", "pipe", "pipe"] });
		let out = "";
		p.stdout!.on("data", (d) => (out += d));
		p.stderr!.on("data", (d) => (out += d));
		p.stdin!.end(opts.input ?? "");
		p.once("error", reject);
		p.once("close", (code) => (code === 0 ? resolve() : reject(new Error(`${cmd} ${args.join(" ")}: ${out}`))));
	});
}

/**
 * Builds the drivers `names` as `<name>-go` and `<name>-rust` into the folder `out`: Go here,
 * Rust in `rust:1-alpine` (musl, static; crates from the local Cargo cache, offline). With
 * `release` Rust is built with optimization: for measuring times.
 */
export async function buildDrivers(out: string, names: string[], release = false): Promise<void> {
	const go = { cwd: root + "go", env: { ...process.env, GOOS: "linux", GOARCH: "amd64", CGO_ENABLED: "0" } };
	await Promise.all([
		...names.map((n) => sh("go", ["build", "-o", join(out, `${n}-go`), `./cmd/${n}`], go)),
		sh("docker", ["run", "--rm", "-e", "CARGO_BUILD_JOBS=2", "-v", `${root.replace(/[\\/]$/, "")}:/src:ro`, "-v", `${join(homedir(), ".cargo", "registry")}:/host-cargo:ro`, "-v", "alligator-rust-target:/target", "-v", `${out}:/out`, "rust:1-alpine", "sh", "-ec", rustScript(names, release)]),
	]);
	for (const n of names) for (const l of ["go", "rust"]) chmodSync(join(out, `${n}-${l}`), 0o755);
}

/**
 * The target volume is shared by all checkouts, always mounted as /src: Cargo compares only the
 * times of the files there and could take the build of another checkout for fresh. So each
 * driver is kept by the hash of the sources (/target/<name>/<hash>-<kind>, the newest 5), a new one is
 * built anew, and only one checkout builds at a time: otherwise its Cargo could still find what
 * another one has built since the fingerprints were removed.
 */
function rustScript(names: string[], release: boolean): string {
	const kind = release ? "release" : "debug";
	const all = names.join(" ");
	return `mkdir -p /usr/local/cargo/registry
cp -r /host-cargo/cache /host-cargo/index /usr/local/cargo/registry/
exec 9>/target/drivers.lock
flock 9
cd /src
h=$( (cat Cargo.toml Cargo.lock; find rust -path rust/tests -prune -o -type f \\( -name '*.rs' -o -name '*.toml' \\) -print | sort | xargs cat) | sha256sum | cut -c1-32)-${kind}
build=
for d in ${all}; do [ -f /target/$d/$h ] || build=1; done
if [ -n "$build" ]; then
  rm -rf /target/${kind}/.fingerprint/alligator-is-*
  cargo build --quiet --offline --locked -p alligator-is ${names.map((n) => `--bin ${n}`).join(" ")} --target-dir /target${release ? " --release" : ""}
  for d in ${all}; do
    mkdir -p /target/$d
    strip -o /target/$d.new /target/${kind}/$d
    mv /target/$d.new /target/$d/$h
    ls -t /target/$d | tail -n +6 | while read f; do rm /target/$d/$f; done
  done
fi
for d in ${all}; do cp /target/$d/$h /out/$d-rust; done`;
}
