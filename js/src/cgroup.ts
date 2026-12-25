/**
 * Limits of a container for `node.load.*` (SPEC 12.5, PLANUNG KP2): Docker, Kubernetes and systemd
 * limit CPU and RAM with a control group (cgroup v2, Linux). What `node:os` measures knows nothing
 * of them, it describes the whole machine.
 *
 * Same in Go (`cgroup.go`) and Rust (`cgroup.rs`); `vectors/cgroup.json`.
 */
import { readFileSync, statSync } from "node:fs";
import { join, posix } from "node:path";

/** A CPU limit: how many cores and the time used so far in µs. */
export type CgroupCpu = { cores: number; usage: number };
/** The CPU limits, and the RAM in bytes that the tightest limit still leaves; both missing without a limit. */
export type Cgroup = { cpu: CgroupCpu[]; ram?: number };

function read(file: string): string {
	try {
		return readFileSync(file, "utf8");
	} catch {
		return "";
	}
}

function isDir(path: string): boolean {
	try {
		return statSync(path).isDirectory();
	} catch {
		return false;
	}
}

function number(s: string | undefined): number | undefined {
	const n = s !== undefined && /^[0-9]+$/.test(s) ? Number(s) : NaN;
	return Number.isSafeInteger(n) ? n : undefined;
}

/** A value from lines like `usage_usec 1234`. */
function stat(s: string, key: string): number | undefined {
	return number(s.split("\n").find((l) => l.startsWith(`${key} `))?.slice(key.length + 1).trim());
}

/** Reads the limits of this process; nothing without a limit. */
export function cgroupNow(): Cgroup {
	return process.platform === "linux" ? readCgroup("/sys/fs/cgroup", read("/proc/self/cgroup")) : { cpu: [] };
}

/**
 * Reads the limits that hold for a process: its own group and those above it. `self` is the
 * content of /proc/self/cgroup. In a container the path in it may be one of the machine that is not
 * visible here: then its group is `root` itself.
 */
export function readCgroup(root: string, self: string): Cgroup {
	const out: Cgroup = { cpu: [] };
	let own = self.split("\n").filter((l) => l.startsWith("0::")).at(-1)?.slice(3);
	if (own === undefined) return out; // cgroup v1
	if (!own.startsWith("/") || `${own}/`.includes("/../") || !isDir(join(root, own))) own = "/";
	for (let p = posix.join(own, "/", ".").replace(/(.)\/$/, "$1"); ; p = posix.dirname(p)) {
		const get = (file: string) => read(join(root, p, file));
		const [quota, period, more] = get("cpu.max").trim().split(/\s+/).map(number); // "max": no limit
		const usage = quota && period && more === undefined ? stat(get("cpu.stat"), "usage_usec") : undefined;
		if (quota && period && usage !== undefined) out.cpu.push({ cores: quota / period, usage });
		const limit = number(get("memory.max").trim());
		const used = number(get("memory.current").trim());
		if (limit !== undefined && used !== undefined) {
			// file cache that nobody has used for a while: the system frees it when it needs room
			const cache = stat(get("memory.stat"), "inactive_file") ?? 0;
			out.ram = Math.min(out.ram ?? Infinity, Math.max(0, limit - Math.max(0, used - cache)));
		}
		if (p === "/") return out;
	}
}

/**
 * Free CPU in percent, rounded down to 10. `idle` is the idle share of all `cores` of the machine
 * (0 to 1) within the last `secs` seconds. With limits the percentage is of what the tightest one
 * allows, and only as much is free as the machine really has left.
 */
export function freeCpuShare(idle: number, cores: number, before: CgroupCpu[], after: CgroupCpu[], secs: number): number {
	let share = idle;
	if (after.length > 0 && after.length === before.length && secs > 0 && cores > 0) {
		let free = idle * cores;
		let all = cores;
		after.forEach((l, i) => {
			const used = (l.usage - before[i]!.usage) / 1e6 / secs;
			free = Math.min(free, l.cores - used);
			all = Math.min(all, l.cores);
		});
		share = free / all + 1e-9;
	}
	return Math.floor((100 * Math.min(1, Math.max(0, share))) / 10) * 10;
}
