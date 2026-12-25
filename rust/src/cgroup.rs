//! Limits of a container for `node.load.*` (SPEC 12.5, PLANUNG KP2): Docker, Kubernetes and systemd
//! limit CPU and RAM with a control group (cgroup v2, Linux). `/proc/stat` and `/proc/meminfo`
//! know nothing of them, they describe the whole machine.
//!
//! Same in TS (`cgroup.ts`) and Go (`cgroup.go`); `vectors/cgroup.json`.

use std::path::Path;

/// A CPU limit: how many cores and the time used so far in µs.
#[derive(Clone, Copy, Debug, PartialEq)]
pub struct CgroupCpu {
    pub cores: f64,
    pub usage: u64,
}

/// The CPU limits, and the RAM in bytes that the tightest limit still leaves.
#[derive(Clone, Debug, Default, PartialEq)]
pub struct Cgroup {
    pub cpu: Vec<CgroupCpu>,
    pub ram: Option<u64>,
}

fn number(s: &str) -> Option<u64> {
    let digits = !s.is_empty() && s.bytes().all(|b| b.is_ascii_digit());
    digits
        .then(|| s.parse().ok())
        .flatten()
        .filter(|n| *n < 1 << 53)
}

/// A value from lines like `usage_usec 1234`.
fn stat(s: &str, key: &str) -> Option<u64> {
    s.lines()
        .find_map(|l| l.strip_prefix(key)?.strip_prefix(' '))
        .and_then(|v| number(v.trim()))
}

/// Reads the limits of this process; nothing without a limit.
pub fn cgroup_now() -> Cgroup {
    if !cfg!(target_os = "linux") {
        return Cgroup::default();
    }
    match std::fs::read_to_string("/proc/self/cgroup") {
        Ok(own) => read_cgroup(Path::new("/sys/fs/cgroup"), &own),
        Err(_) => Cgroup::default(),
    }
}

/// Reads the limits that hold for a process: its own group and those above it. `own` is the
/// content of /proc/self/cgroup. In a container the path in it may be one of the machine that is
/// not visible here: then its group is `root` itself.
pub fn read_cgroup(root: &Path, own: &str) -> Cgroup {
    let mut out = Cgroup::default();
    let Some(path) = own.lines().rev().find_map(|l| l.strip_prefix("0::")) else {
        return out; // cgroup v1
    };
    let mut parts: Vec<&str> = path.split('/').filter(|p| !p.is_empty()).collect();
    let dir = |parts: &[&str]| parts.iter().fold(root.to_path_buf(), |d, p| d.join(p));
    if !path.starts_with('/') || parts.contains(&"..") || !dir(&parts).is_dir() {
        parts.clear();
    }
    loop {
        let at = dir(&parts);
        let read = |file: &str| std::fs::read_to_string(at.join(file)).unwrap_or_default();
        let max = read("cpu.max");
        let max: Vec<Option<u64>> = max.split_whitespace().map(number).collect();
        // "max": no limit
        if let [Some(quota @ 1..), Some(period @ 1..)] = max[..]
            && let Some(usage) = stat(&read("cpu.stat"), "usage_usec")
        {
            out.cpu.push(CgroupCpu {
                cores: quota as f64 / period as f64,
                usage,
            });
        }
        let (limit, used) = (read("memory.max"), read("memory.current"));
        if let (Some(limit), Some(used)) = (number(limit.trim()), number(used.trim())) {
            // file cache that nobody has used for a while: the system frees it when it needs room
            let cache = stat(&read("memory.stat"), "inactive_file").unwrap_or(0);
            let free = limit.saturating_sub(used.saturating_sub(cache));
            out.ram = Some(out.ram.map_or(free, |r| r.min(free)));
        }
        if parts.pop().is_none() {
            return out;
        }
    }
}

/// Counts the cores `/proc/stat` adds up; only needed with a CPU limit.
pub fn machine_cores() -> usize {
    std::fs::read_to_string("/proc/stat").map_or(0, |s| {
        s.lines()
            .filter_map(|l| l.strip_prefix("cpu"))
            .filter(|r| r.starts_with(|c: char| c.is_ascii_digit()))
            .count()
    })
}

/// Free CPU in percent, rounded down to 10. `idle` is the idle share of all `cores` of the machine
/// (0 to 1) within the last `secs` seconds. With limits the percentage is of what the tightest one
/// allows, and only as much is free as the machine really has left.
pub fn free_cpu_share(
    idle: f64,
    cores: usize,
    before: &[CgroupCpu],
    after: &[CgroupCpu],
    secs: f64,
) -> u64 {
    let mut share = idle;
    if !after.is_empty() && after.len() == before.len() && secs > 0.0 && cores > 0 {
        let (mut free, mut all) = (idle * cores as f64, cores as f64);
        for (l, b) in after.iter().zip(before) {
            let used = (l.usage as f64 - b.usage as f64) / 1e6 / secs;
            free = free.min(l.cores - used);
            all = all.min(l.cores);
        }
        share = free / all + 1e-9;
    }
    (100.0 * share.clamp(0.0, 1.0) / 10.0).floor() as u64 * 10
}
