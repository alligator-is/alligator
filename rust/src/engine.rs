//! Engines that run a node (PLANUNG 10.7, `alligator run node.json --engine`), shared by the command
//! and the desktop app: where the Node.js engine is, and the JSON line every engine prints
//! when it runs (`{"peer","addresses","local","discovery","methods"}`, with `"newKey": true`
//! after creating a missing seed file, `"seedReadable": true` if other users may read it, with the
//! own DHT `"dhtPort"` and, if it could not have the port it should have, `"dhtPortTaken"`, and
//! `"pkarrError"` if a pkarr relay did not take its entry).

use std::path::{Path, PathBuf};
use std::process::{Command, Stdio};

use serde_json::Value as J;

/// What a running node reports in its first line.
#[derive(Debug, Clone, PartialEq, Eq, Default)]
pub struct Started {
    pub peer: String,
    pub addresses: Vec<String>,
    /// URLs of the WebSocket listeners (3.1); empty for engines that do not report them.
    pub web_sockets: Vec<String>,
    /// UDP addresses the node takes QUIC at (3.2), `host:port`; empty for engines without QUIC.
    pub quic: Vec<String>,
    pub local: Option<String>,
    pub discovery: Vec<String>,
    pub methods: usize,
    /// The node has just created its key (SPEC 11.4).
    pub new_key: bool,
    /// Other users may read the seed file (SPEC 11.4).
    pub seed_readable: bool,
    /// UDP port of the own DHT, if on (2.3).
    pub dht_port: Option<u16>,
    /// The UDP port the DHT should have had, if it was not available.
    pub dht_port_taken: Option<u16>,
    /// What went wrong when the node handed its entry to the pkarr relays at the start.
    pub pkarr_error: Option<String>,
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
    let port = |k: &str| j.get(k).and_then(J::as_u64).and_then(|p| p.try_into().ok());
    Some(Started {
        peer,
        addresses: list("addresses"),
        web_sockets: list("webSockets"),
        quic: list("quic"),
        local: j.get("local").and_then(J::as_str).map(str::to_string),
        discovery: list("discovery"),
        methods: j.get("methods").and_then(J::as_u64).unwrap_or(0) as usize,
        new_key: j.get("newKey").and_then(J::as_bool).unwrap_or(false),
        seed_readable: (j.get("seedReadable").and_then(J::as_bool)).unwrap_or(false),
        dht_port: port("dhtPort"),
        dht_port_taken: port("dhtPortTaken"),
        pkarr_error: j.get("pkarrError").and_then(J::as_str).map(str::to_string),
    })
}

/// Path of the Node.js engine of the npm package `alligator` (`bin/node`), resolved by Node.js from
/// `dir`, as `import` would. `None` if Node.js is missing or the package is not reachable.
/// The package exports `dist/bin/node.js` (PLANUNG BA1); `js/src/bin/check-pack.ts` runs the
/// same script in a project that has the package installed as a copy.
pub fn resolve_node_engine(dir: &Path) -> Option<PathBuf> {
    let script = "import { fileURLToPath } from 'node:url'; \
        process.stdout.write(fileURLToPath(import.meta.resolve('alligator/bin/node')))";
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

/// Ties a started engine to this process: on Windows the child joins a job object that ends
/// all processes in it once its last handle closes, that is when this process ends, also
/// after a crash or `TerminateProcess`. Processes the child starts belong to the job too.
/// Elsewhere nothing happens yet (Linux: `PR_SET_PDEATHSIG`, macOS: kqueue, later).
pub fn end_with_this_process(child: &std::process::Child) -> std::io::Result<()> {
    #[cfg(windows)]
    {
        use std::os::windows::io::AsRawHandle;
        let job = job::kill_on_close_job()?;
        job::assign(job, child.as_raw_handle())
    }
    #[cfg(not(windows))]
    {
        let _ = child;
        Ok(())
    }
}

#[cfg(windows)]
mod job {
    use std::ffi::c_void;
    use std::sync::OnceLock;

    #[repr(C)]
    #[derive(Default)]
    struct BasicLimits {
        per_process_user_time: i64,
        per_job_user_time: i64,
        limit_flags: u32,
        min_working_set: usize,
        max_working_set: usize,
        active_process_limit: u32,
        affinity: usize,
        priority_class: u32,
        scheduling_class: u32,
    }

    #[repr(C)]
    #[derive(Default)]
    struct IoCounters {
        values: [u64; 6],
    }

    /// `JOBOBJECT_EXTENDED_LIMIT_INFORMATION`.
    #[repr(C)]
    #[derive(Default)]
    struct ExtendedLimits {
        basic: BasicLimits,
        io: IoCounters,
        process_memory_limit: usize,
        job_memory_limit: usize,
        peak_process_memory: usize,
        peak_job_memory: usize,
    }

    #[link(name = "kernel32")]
    unsafe extern "system" {
        fn CreateJobObjectW(attributes: *mut c_void, name: *const u16) -> *mut c_void;
        fn SetInformationJobObject(
            job: *mut c_void,
            class: u32,
            info: *mut c_void,
            len: u32,
        ) -> i32;
        fn AssignProcessToJobObject(job: *mut c_void, process: *mut c_void) -> i32;
    }

    const JOB_OBJECT_EXTENDED_LIMIT_INFORMATION: u32 = 9;
    const JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE: u32 = 0x2000;

    /// One job per process, created on first use; its handle stays open until the
    /// process ends (then Windows closes it and ends every process in the job).
    pub(super) fn kill_on_close_job() -> std::io::Result<usize> {
        static JOB: OnceLock<Result<usize, i32>> = OnceLock::new();
        let r = JOB.get_or_init(|| {
            // SAFETY: no attributes, no name; the limits struct is ours and has the size
            // Windows expects for class 9 (checked in the test of `engine`).
            unsafe {
                let job = CreateJobObjectW(std::ptr::null_mut(), std::ptr::null());
                if job.is_null() {
                    return Err(std::io::Error::last_os_error().raw_os_error().unwrap_or(0));
                }
                let mut limits = ExtendedLimits::default();
                limits.basic.limit_flags = JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE;
                let ok = SetInformationJobObject(
                    job,
                    JOB_OBJECT_EXTENDED_LIMIT_INFORMATION,
                    (&mut limits as *mut ExtendedLimits).cast(),
                    size_of::<ExtendedLimits>() as u32,
                );
                if ok == 0 {
                    return Err(std::io::Error::last_os_error().raw_os_error().unwrap_or(0));
                }
                Ok(job as usize)
            }
        });
        r.map_err(std::io::Error::from_raw_os_error)
    }

    pub(super) fn assign(job: usize, process: *mut c_void) -> std::io::Result<()> {
        // SAFETY: `job` is the open job handle from above, `process` the handle of a
        // child that the caller still holds.
        let ok = unsafe { AssignProcessToJobObject(job as *mut c_void, process) };
        if ok == 0 {
            return Err(std::io::Error::last_os_error());
        }
        Ok(())
    }

    #[cfg(target_pointer_width = "64")]
    const _: () = assert!(size_of::<ExtendedLimits>() == 144);
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn the_start_line_names_quic() {
        let s = parse_started(r#"{"peer":"p","addresses":[],"quic":["127.0.0.1:4100"]}"#).unwrap();
        assert_eq!(
            (s.addresses.len(), s.quic),
            (0, vec!["127.0.0.1:4100".into()])
        );
        assert!(parse_started(r#"{"peer":"p"}"#).unwrap().quic.is_empty());
    }

    #[test]
    fn the_start_line_names_the_dht_ports_and_the_error_of_the_relays() {
        let line = r#"{"peer":"p","addresses":["127.0.0.1:4100"],"discovery":["dht"],"methods":0,"dhtPort":4101,"dhtPortTaken":4100,"pkarrError":"pkarr relay x: 500"}"#;
        let s = parse_started(line).unwrap();
        assert_eq!((s.dht_port, s.dht_port_taken), (Some(4101), Some(4100)));
        assert_eq!(s.pkarr_error.as_deref(), Some("pkarr relay x: 500"));
        let s = parse_started(r#"{"peer":"p","dhtPort":65536}"#).unwrap();
        assert_eq!((s.dht_port, s.dht_port_taken), (None, None));
        assert_eq!(parse_started("listening"), None);
    }
}
