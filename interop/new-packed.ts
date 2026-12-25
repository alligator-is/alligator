/**
 * `interop/new.ts --packed`: the services take the library as after the release (PLANUNG PUB2), so
 * created without `--lib`, but nothing is published for it. TypeScript gets the package from
 * `npm pack`, Rust the one from `cargo package` as a patch for crates.io, which fits only with the
 * right version, and Go the committed module over a folder that stands in for the Go proxy. Go asks
 * no server at all here, not even for other modules: they must be in its cache.
 */
import { execFileSync } from "node:child_process";
import { appendFileSync, copyFileSync, mkdirSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { pathToFileURL } from "node:url";

type Lang = "rust" | "ts" | "go";
const GO_MODULE = "alligator.is/go";
/** The first version of the Go module, only for this check; a release is a tag. */
const GO_VERSION = "v0.1.0-alpha.1";

export type Packed = {
	/** More environment for all programs. */
	env: Record<string, string>;
	/** Lets a new service take the packed library; checks first that it asked for the right version. */
	use: (l: Lang, project: string, service: string) => void;
};

/** Packs the libraries of `langs` into `out`. */
export function pack(root: string, out: string, langs: Lang[]): Packed {
	mkdirSync(out, { recursive: true });
	const version = (JSON.parse(readFileSync(join(root, "js/package.json"), "utf8")) as { version: string }).version;
	const run = (cwd: string, cmd: string, ...args: string[]) => execFileSync(cmd, args, { cwd, encoding: "utf8", stdio: ["ignore", "pipe", "inherit"] }).trim();
	const env: Record<string, string> = {};
	const tarball = join(out, `alligator-${version}.tgz`);
	const crate = join(out, `alligator-is-${version}`);
	if (langs.includes("ts")) {
		const npm = process.platform === "win32" ? ["cmd", "/c", "npm"] : ["npm"];
		run(join(root, "js"), npm[0]!, ...npm.slice(1), "pack", "--silent", "--pack-destination", out);
	}
	if (langs.includes("rust")) {
		run(root, "cargo", "package", "--quiet", "--allow-dirty", "--no-verify", "-p", "alligator-is");
		// a relative name: the tar of Git takes C: for another computer
		copyFileSync(join(root, "target/package", `alligator-is-${version}.crate`), `${crate}.crate`);
		run(out, "tar", "-xzf", `alligator-is-${version}.crate`);
	}
	if (langs.includes("go")) {
		const at = join(out, "goproxy", GO_MODULE, "@v");
		mkdirSync(at, { recursive: true });
		run(root, "git", "archive", "--format=zip", `--prefix=${GO_MODULE}@${GO_VERSION}/`, "-o", join(at, `${GO_VERSION}.zip`), "HEAD:go");
		writeFileSync(join(at, "list"), `${GO_VERSION}\n`);
		writeFileSync(join(at, `${GO_VERSION}.info`), JSON.stringify({ Version: GO_VERSION, Time: new Date().toISOString() }));
		writeFileSync(join(at, `${GO_VERSION}.mod`), run(root, "git", "show", "HEAD:go/go.mod") + "\n");
		const cached = join(run(root, "go", "env", "GOMODCACHE"), "cache/download");
		// a cache of its own: the real version must not meet this one there
		Object.assign(env, { GOPROXY: `${pathToFileURL(join(out, "goproxy")).href},${pathToFileURL(cached).href},off`, GOSUMDB: "off", GOMODCACHE: join(out, "gomod"), GOFLAGS: "-modcacherw" });
	}
	const expect = (file: string, text: string) => {
		const all = readFileSync(file, "utf8");
		if (!all.includes(text)) throw new Error(`${file} does not ask for ${text}:\n${all}`);
		return all;
	};
	const use = (l: Lang, project: string, service: string) => {
		if (l === "ts") {
			const file = join(service, "package.json");
			writeFileSync(file, expect(file, `"alligator": "${version}"`).replace(`"alligator": "${version}"`, `"alligator": "file:${tarball.replaceAll("\\", "/")}"`));
		} else if (l === "rust") {
			expect(join(service, "Cargo.toml"), `package = "alligator-is", version = "=${version}"`);
			appendFileSync(join(project, ".cargo/config.toml"), `\n[patch.crates-io]\nalligator-is = { path = "${crate.replaceAll("\\", "/")}" }\n`);
		}
	};
	if (readdirSync(out).length === 0) throw new Error("nothing packed");
	return { env, use };
}
