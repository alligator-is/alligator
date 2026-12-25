//! Load reports of a provider (SPEC 12.5, PLANUNG 65 step 4e.2): `node.load.get` and `node.load.watch`,
//! only with `"load": true` in node.json (13.2), otherwise they are not in the manifest (404).
//! Measures the free CPU and RAM of the system and the free bandwidth from `hw.net.up` minus
//! what this process sent (PLANUNG L12); what cannot be measured is left out (L11). Same as
//! js/src/load.ts and go/load.go.

use crate::balance::{Hw, Load, load_value};
use crate::cbor::Value;
use crate::cgroup::{Cgroup, cgroup_now, free_cpu_share, machine_cores};
use crate::manifest::KIND_OUTPUT;
use crate::rpc::{CODE_BAD_REQUEST, CODE_TOO_MANY};
use crate::rpc::{
    Call, CallError, Input, Output, RpcConn, ServiceMethod, call_error, handler, output_send,
    stream_handler,
};
use std::collections::HashSet;
use std::sync::atomic::{AtomicU64, Ordering};
use std::sync::{Arc, Mutex};
use std::time::Duration;

/// Default IDs (PLANUNG L9); the caller takes them from the manifest.
pub const LOAD_GET_ID: u64 = 57;
/// Default ID of `node.load.watch` (12.5).
pub const LOAD_WATCH_ID: u64 = 58;
/// `node.load.watch` checks this often …
pub const WATCH_CHECK_MS: f64 = 1000.0;
/// … and sends at most this often (12.5).
pub const WATCH_GAP_MS: f64 = 5000.0;

static BYTES_SENT: AtomicU64 = AtomicU64::new(0);

/// Counts bytes sent by this process (called by the transport).
pub fn count_sent(n: usize) {
    BYTES_SENT.fetch_add(n as u64, Ordering::Relaxed);
}

/// Bytes this process has sent over all connections (for `node.load.*`, PLANUNG L12).
pub fn bytes_sent() -> u64 {
    BYTES_SENT.load(Ordering::Relaxed)
}

/// Does an incoming call count as `open` in a load report (12.5, PLANUNG BA7)? Only calls of
/// the application: not the protocol methods (`$…`) and not the node's own (`admin.…`,
/// `node.…`, among them `node.load.watch` itself).
pub fn counts_as_load(name: &str) -> bool {
    !(name.starts_with('$') || name.starts_with("admin.") || name.starts_with("node."))
}

/// The load methods have their own right rule (PLANUNG L10).
pub fn is_load_method(name: &str) -> bool {
    name == "node.load.get" || name == "node.load.watch"
}

/// One measurement point: time in ms, idle and total CPU time of all cores (if the
/// system provides them) and the bytes this process had sent.
#[derive(Clone, Debug)]
pub struct Snap {
    pub at_ms: f64,
    pub cpu: Option<(u64, u64)>,
    pub sent: u64,
    /// limits of the container (KP2)
    pub group: Cgroup,
}

/// What the meter keeps between measurements.
pub struct MeterState {
    pub base: Snap,
    pub cpu: Option<u64>,
    watching: HashSet<usize>,
}

/// Measures the load of the node.
pub struct LoadMeter {
    pub hw: Option<Hw>,
    pub max: u64,
    open: Box<dyn Fn() -> u64 + Send + Sync>,
    now: Box<dyn Fn() -> f64 + Send + Sync>,
    pub state: Mutex<MeterState>,
}

fn now_ms() -> f64 {
    std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .map_or(0.0, |d| d.as_secs_f64() * 1000.0)
}

fn snap(at_ms: f64) -> Snap {
    Snap {
        at_ms,
        cpu: sys::cpu_times(),
        sent: bytes_sent(),
        group: cgroup_now(),
    }
}

impl LoadMeter {
    /// Starts measuring now.
    pub fn new(hw: Option<Hw>, max: u64, open: impl Fn() -> u64 + Send + Sync + 'static) -> Self {
        Self::with_clock(hw, max, open, now_ms)
    }

    /// With an own clock in ms (for tests).
    pub fn with_clock(
        hw: Option<Hw>,
        max: u64,
        open: impl Fn() -> u64 + Send + Sync + 'static,
        now: impl Fn() -> f64 + Send + Sync + 'static,
    ) -> Self {
        let base = snap(now());
        LoadMeter {
            hw,
            max,
            open: Box::new(open),
            now: Box::new(now),
            state: Mutex::new(MeterState {
                base,
                cpu: None,
                watching: HashSet::new(),
            }),
        }
    }
}

/// Measures now (PLANUNG L12): CPU and bandwidth since the last base, which moves on at least
/// 1 s apart.
pub fn measure_load(m: &LoadMeter) -> Load {
    let mut st = m.state.lock().unwrap();
    let s = snap((m.now)());
    if let (Some((idle, total)), Some((bi, bt))) = (s.cpu, st.base.cpu)
        && total > bt
    {
        let idle = idle.saturating_sub(bi) as f64 / (total - bt) as f64;
        let secs = (s.at_ms - st.base.at_ms) / 1000.0;
        let (before, after) = (&st.base.group.cpu, &s.group.cpu);
        st.cpu = Some(free_cpu_share(idle, machine_cores(), before, after, secs));
    }
    let mut l = Load {
        open: (m.open)(),
        max: m.max,
        cpu: st.cpu,
        ..Default::default()
    };
    if let Some(free) = sys::free_ram().into_iter().chain(s.group.ram).min() {
        l.ram = Some(free / (1 << 20) / 64 * 64);
    }
    if let Some(net) = m.hw.as_ref().and_then(|h| h.net.as_ref()) {
        let up = net.up as f64;
        let secs = (s.at_ms - st.base.at_ms) / 1000.0;
        let rate = if secs > 0.0 {
            s.sent.saturating_sub(st.base.sent) as f64 / 1024.0 / secs
        } else {
            0.0
        };
        let step = (up / 10.0).floor().max(1.0);
        l.net = Some((((up - rate).max(0.0) / step).floor() * step).max(0.0) as u64);
    }
    if s.at_ms - st.base.at_ms >= WATCH_CHECK_MS {
        st.base = s;
    }
    l
}

/// Has the report changed enough for a new item of `node.load.watch` (PLANUNG L13)?
pub fn load_changed(a: &Load, b: &Load) -> bool {
    let rel = |x: Option<u64>, y: Option<u64>| match (x, y) {
        (Some(x), Some(y)) => (x as f64 - y as f64).abs() >= (x as f64 * 0.1).max(1.0),
        (None, None) => false,
        _ => true,
    };
    let pts = |x: Option<u64>, y: Option<u64>| match (x, y) {
        (Some(x), Some(y)) => x.abs_diff(y) >= 10,
        (None, None) => false,
        _ => true,
    };
    pts(a.cpu, b.cpu)
        || pts(a.gpu, b.gpu)
        || rel(a.ram, b.ram)
        || rel(a.net, b.net)
        || rel(a.vram, b.vram)
        || a.max != b.max
        || a.open.abs_diff(b.open) as f64 >= (a.max as f64 * 0.1).ceil().max(1.0)
}

/// Removes the connection from the watchers when the handler ends, also when it is aborted.
struct Unwatch(Arc<LoadMeter>, usize);

impl Drop for Unwatch {
    fn drop(&mut self) {
        self.0.state.lock().unwrap().watching.remove(&self.1);
    }
}

fn conn_key(c: &RpcConn) -> usize {
    Arc::as_ptr(c) as usize
}

async fn watch(m: Arc<LoadMeter>, c: Call, o: Output) -> Result<Value, CallError> {
    if !c.args.is_empty() {
        return Err(call_error(CODE_BAD_REQUEST, Some("no arguments")));
    }
    let key = conn_key(&c.conn);
    if !m.state.lock().unwrap().watching.insert(key) {
        return Err(call_error(
            CODE_TOO_MANY,
            Some("one node.load.watch per connection"),
        ));
    }
    let _guard = Unwatch(m.clone(), key);
    let mut last = measure_load(&m);
    let mut last_at = (m.now)();
    output_send(&o, load_value(&last, m.hw.as_ref())).await?;
    loop {
        tokio::time::sleep(Duration::from_millis(WATCH_CHECK_MS as u64)).await;
        let l = measure_load(&m);
        if (m.now)() - last_at >= WATCH_GAP_MS && load_changed(&last, &l) {
            output_send(&o, load_value(&l, None)).await?;
            last = l;
            last_at = (m.now)();
        }
    }
}

fn describe(name: &str) -> Value {
    let d = match name {
        "node.load.get" => serde_json::json!({"desc": "free resources and equipment (12.5)",
            "args": {"t": "tuple", "elems": []}, "result": {"t": "map"}}),
        _ => {
            serde_json::json!({"desc": "free resources whenever they change noticeably, at most every 5 s (12.5)",
            "args": {"t": "tuple", "elems": []}, "item": {"t": "map"}, "result": {"t": "null"}})
        }
    };
    crate::schema::json_value(&d)
}

/// `node.load.get` and `node.load.watch` (12.5) for a node with `"load": true`.
pub fn load_methods(m: Arc<LoadMeter>) -> Vec<ServiceMethod> {
    let (a, b) = (m.clone(), m);
    vec![
        ServiceMethod {
            name: "node.load.get".into(),
            id: LOAD_GET_ID,
            describe: Some(describe("node.load.get")),
            handler: handler(move |call: Call| {
                let a = a.clone();
                async move {
                    if !call.args.is_empty() {
                        return Err(call_error(CODE_BAD_REQUEST, Some("no arguments")));
                    }
                    Ok(load_value(&measure_load(&a), a.hw.as_ref()))
                }
            }),
        },
        ServiceMethod {
            name: "node.load.watch".into(),
            id: LOAD_WATCH_ID,
            describe: Some(describe("node.load.watch")),
            handler: stream_handler(KIND_OUTPUT, move |call: Call, _i: Input, o: Output| {
                watch(b.clone(), call, o)
            }),
        },
    ]
}

#[cfg(windows)]
mod sys {
    //! Measuring on Windows (PLANUNG L12): `GetSystemTimes` and `GlobalMemoryStatusEx`.

    #[repr(C)]
    #[derive(Default, Clone, Copy)]
    struct FileTime {
        low: u32,
        high: u32,
    }

    #[repr(C)]
    #[derive(Default)]
    struct MemoryStatusEx {
        length: u32,
        memory_load: u32,
        total_phys: u64,
        avail_phys: u64,
        total_page_file: u64,
        avail_page_file: u64,
        total_virtual: u64,
        avail_virtual: u64,
        avail_extended_virtual: u64,
    }

    #[link(name = "kernel32")]
    unsafe extern "system" {
        fn GetSystemTimes(idle: *mut FileTime, kernel: *mut FileTime, user: *mut FileTime) -> i32;
        fn GlobalMemoryStatusEx(status: *mut MemoryStatusEx) -> i32;
    }

    fn ticks(f: FileTime) -> u64 {
        ((f.high as u64) << 32) | f.low as u64
    }

    /// Idle and total time of all cores (kernel time includes the idle time).
    pub fn cpu_times() -> Option<(u64, u64)> {
        let (mut i, mut k, mut u) = (
            FileTime::default(),
            FileTime::default(),
            FileTime::default(),
        );
        // SAFETY: three valid pointers to FILETIME structures, as the function expects.
        let ok = unsafe { GetSystemTimes(&mut i, &mut k, &mut u) };
        (ok != 0).then(|| (ticks(i), ticks(k) + ticks(u)))
    }

    /// Available physical memory in bytes.
    pub fn free_ram() -> Option<u64> {
        let mut s = MemoryStatusEx {
            length: std::mem::size_of::<MemoryStatusEx>() as u32,
            ..Default::default()
        };
        // SAFETY: a valid MEMORYSTATUSEX with dwLength set, as the function expects.
        let ok = unsafe { GlobalMemoryStatusEx(&mut s) };
        (ok != 0).then_some(s.avail_phys)
    }
}

#[cfg(target_os = "linux")]
mod sys {
    //! Measuring on Linux (PLANUNG L12): `/proc/stat` and `MemAvailable` from `/proc/meminfo`.

    /// Idle (with iowait) and total time of all cores from the first line of /proc/stat.
    pub fn cpu_times() -> Option<(u64, u64)> {
        let s = std::fs::read_to_string("/proc/stat").ok()?;
        let line = s.lines().next()?;
        let mut f = line.split_whitespace();
        if f.next()? != "cpu" {
            return None;
        }
        let (mut idle, mut total) = (0u64, 0u64);
        for (i, x) in f.take(8).enumerate() {
            let n: u64 = x.parse().ok()?;
            total += n;
            if i == 3 || i == 4 {
                idle += n;
            }
        }
        Some((idle, total))
    }

    /// `MemAvailable` in bytes.
    pub fn free_ram() -> Option<u64> {
        let s = std::fs::read_to_string("/proc/meminfo").ok()?;
        s.lines()
            .find_map(|l| l.strip_prefix("MemAvailable:"))
            .and_then(|r| r.split_whitespace().next()?.parse::<u64>().ok())
            .map(|kb| kb * 1024)
    }
}

#[cfg(not(any(windows, target_os = "linux")))]
mod sys {
    //! Elsewhere CPU and RAM are not measured and are left out of `load` (PLANUNG L11, L12).

    pub fn cpu_times() -> Option<(u64, u64)> {
        None
    }

    pub fn free_ram() -> Option<u64> {
        None
    }
}
