//! Engines that run a node (PLANUNG 10.7, `alligator run --engine`), shared by the command
//! and the desktop app: where the Node.js engine is, and the JSON line every engine prints
//! when it runs (`{"peer","addresses","local","discovery","methods"}`).

use std::path::{Path, PathBuf};
use std::process::{Command, Stdio};

use serde_json::Value as J;

/// What a running node reports in its first line.
#[derive(Debug, Clone, PartialEq, Eq, Default)]
pub struct Started {
    pub peer: String,
    pub addresses: Vec<String>,
    pub local: Option<String>,
    pub discovery: Vec<String>,
    pub methods: usize,
}

/// Reads the first line of an engine; `None` if it is not that JSON line.
pub fn parse_started(line: &str) -> Option<Started> {
    let j: J = serde_json::from_str(line.trim()).ok()?;
    let peer = j.get("peer")?.as_str()?.to_string();
    let list = |k: &str| -> Vec<String> {
        j.get(k)
            .and_then(J::as_array)
            .map(|a| {
                a.iter()
                    .filter_map(|x| x.as_str().map(str::to_string))
                    .collect()
            })
            .unwrap_or_default()
    };
    Some(Started {
        peer,
        addresses: list("addresses"),
        local: j.get("local").and_then(J::as_str).map(str::to_string),
        discovery: list("discovery"),
        methods: j.get("methods").and_then(J::as_u64).unwrap_or(0) as usize,
    })
}

/// Path of the Node.js engine of `@alligator/core` (`bin/node`), resolved by Node.js from
/// `dir`, as `import` would. `None` if Node.js is missing or the package is not reachable.
pub fn resolve_node_engine(dir: &Path) -> Option<PathBuf> {
    let script = "import { fileURLToPath } from 'node:url'; \
        process.stdout.write(fileURLToPath(import.meta.resolve('@alligator/core/bin/node')))";
    let mut cmd = Command::new("node");
    cmd.args(["--input-type=module", "-e", script])
        .current_dir(dir)
        .stdin(Stdio::null())
        .stderr(Stdio::null());
    no_console_window(&mut cmd);
    let out = cmd.output().ok()?;
    if !out.status.success() || out.stdout.is_empty() {
        return None;
    }
    Some(PathBuf::from(String::from_utf8_lossy(&out.stdout).trim()))
}

/// On Windows a program without console (the desktop app) would open a console window for
/// every console program it starts; this stops that. Elsewhere nothing happens.
pub fn no_console_window(cmd: &mut Command) {
    #[cfg(windows)]
    {
        use std::os::windows::process::CommandExt;
        const CREATE_NO_WINDOW: u32 = 0x0800_0000;
        cmd.creation_flags(CREATE_NO_WINDOW);
    }
    #[cfg(not(windows))]
    let _ = cmd;
}
