/**
 * What docker-nat.ts, docker-ws.ts, k8s-mdns.ts and k8s-dht.ts share: the drivers in Go and Rust,
 * built for Linux, and the TypeScript library to copy next to them.
 */
import { spawn, type SpawnOptions } from "node:child_process";
import { cpSync } from "node:fs";
import { homedir } from "node:os";
import { join, sep } from "node:path";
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
 * Copies js/ into the folder `out`, without the packages only needed for checking. In a worktree
 * js/node_modules may be a link to the main checkout.
 */
export function copyLibrary(out: string): void {
	const unused = ["typescript", "@typescript", "@types"].map((p) => join(root, "js", "node_modules", p) + sep);
	for (const p of ["src", "node_modules", "package.json"])
		cpSync(join(root, "js", p), join(out, "js", p), { recursive: true, dereference: true, filter: (f) => !unused.some((u) => (f + sep).startsWith(u)) });
}

/**
 * How the Rust drivers are built: `debug` static, without optimization. The others are for measuring
 * times: `dynamic`, so that mimalloc can take the place of the allocator of musl as in the Dockerfile of
 * `alligator new`; `static` and `static-mimalloc` as the ready-made programs (PLANUNG FP4), the second
 * one with Alpine's static library of mimalloc linked in before the C library.
 */
export type RustKind = "debug" | "dynamic" | "static" | "static-mimalloc";

/**
 * Builds the drivers `names` as `<name>-go` and `<name>-rust` into the folder `out`: Go here,
 * Rust in `rust:1-alpine` (musl; crates from the local Cargo cache, offline). Under Linux the Rust drivers
 * belong to root, so nothing here may change them; they are executable already.
 */
export async function buildDrivers(out: string, names: string[], rust: RustKind = "debug"): Promise<void> {
	const go = { cwd: root + "go", env: { ...process.env, GOOS: "linux", GOARCH: "amd64", CGO_ENABLED: "0" } };
	await Promise.all([...names.map((n) => sh("go", ["build", "-o", join(out, `${n}-go`), `./cmd/${n}`], go)), rustBuild(out, rustScript(names, rust))]);
}

/** Runs a script that builds something in the Rust image; its result goes to /out. */
const rustBuild = (out: string, script: string) =>
	sh("docker", ["run", "--rm", "-e", "CARGO_BUILD_JOBS=2", "-v", `${root.replace(/[\\/]$/, "")}:/src:ro`, "-v", `${join(homedir(), ".cargo", "registry")}:/host-cargo:ro`, "-v", "alligator-rust-target:/target", "-v", `${out}:/out`, "rust:1-alpine", "sh", "-ec", script]);

/**
 * Builds interop/mainline-peer into the folder `out`: a program of its own with the library
 * `mainline`, which only this test uses. Its crates come from crates.io, as Cargo.lock names them.
 */
export async function buildMainlinePeer(out: string): Promise<void> {
	await sh("cargo", ["fetch", "--quiet", "--locked", "--manifest-path", join(root, "interop", "mainline-peer", "Cargo.toml")]);
	await rustBuild(
		out,
		`mkdir -p /usr/local/cargo/registry
cp -r /host-cargo/cache /host-cargo/index /usr/local/cargo/registry/
exec 9>/target/drivers.lock
flock 9
cd /src/interop/mainline-peer
cargo build --quiet --offline --locked --target-dir /target/mainline-peer-build
strip -o /out/mainline-peer /target/mainline-peer-build/debug/mainline-peer`,
	);
}

/**
 * The target volume is shared by all checkouts, always mounted as /src: Cargo compares only the
 * times of the files there and could take the build of another checkout for fresh. So each
 * driver is kept by the hash of the sources (/target/<name>/<hash>-<kind>, the newest 5), a new one is
 * built anew, and only one checkout builds at a time: otherwise its Cargo could still find what
 * another one has built since the fingerprints were removed.
 *
 * `rust:1-alpine` gets a new Rust some days after its release, so it may be older than `rust-version`
 * in Cargo.toml (PLANUNG AV2). For these checks that does not matter.
 */
function rustScript(names: string[], rust: RustKind): string {
	const release = rust !== "debug";
	const kind = release ? "release" : "debug";
	const all = names.join(" ");
	const how = { debug: "", static: "", dynamic: `export RUSTFLAGS="-C target-feature=-crt-static"\n  `, "static-mimalloc": "apk add -q mimalloc2-dev\n  " }[rust];
	return `mkdir -p /usr/local/cargo/registry
cp -r /host-cargo/cache /host-cargo/index /usr/local/cargo/registry/
exec 9>/target/drivers.lock
flock 9
cd /src
h=$( (cat Cargo.toml Cargo.lock; find rust -path rust/tests -prune -o -type f \\( -name '*.rs' -o -name '*.toml' \\) -print | sort | xargs cat) | sha256sum | cut -c1-32)-${release ? `release-${rust}` : kind}
build=
for d in ${all}; do [ -f /target/$d/$h ] || build=1; done
if [ -n "$build" ]; then
  rm -rf /target/${kind}/.fingerprint/alligator-is-*
  ${how}for d in ${all}; do
    cargo rustc --quiet --offline --locked --ignore-rust-version -p alligator-is --bin $d --target-dir /target${release ? " --release" : ""}${rust === "static-mimalloc" ? " -- -C linker=/src/.github/mimalloc-cc.sh" : ""}
  done
  for d in ${all}; do
    mkdir -p /target/$d
    strip -o /target/$d.new /target/${kind}/$d
    mv /target/$d.new /target/$d/$h
    ls -t /target/$d | tail -n +6 | while read f; do rm /target/$d/$f; done
  done
fi
for d in ${all}; do cp /target/$d/$h /out/$d-rust; done`;
}
