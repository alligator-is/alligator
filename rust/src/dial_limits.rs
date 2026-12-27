//! Limits for the node's own dialing (SPEC 9.2, 12.1, PLANUNG VM8, VM17; step 4f.4): waiting
//! time per peer after a failed setup, concurrent attempts (`limits.dials`) and attempts per
//! target IP and minute (`limits.dialsPerIp`).
//!
//! Same in TS (`dial-limits.ts`) and Go (`dial_limits.go`).

use std::collections::{HashMap, VecDeque};
use std::sync::{Arc, Mutex};
use std::time::Duration;

use tokio::sync::{oneshot, watch};

use crate::discover::Clock;
use crate::limits::ip_key;
use crate::multiaddr::{MA_DNS, MA_DNS4, MA_DNS6, MA_IP4, MA_IP6, multiaddr_components};

/// First waiting time after a failed setup (VM8).
pub const BACKOFF_MIN: Duration = Duration::from_secs(1);
/// Longest waiting time, before the random part (VM8).
pub const BACKOFF_MAX: Duration = Duration::from_secs(300);
/// Random part of each waiting time: ±20 %, uniformly distributed (12.1).
pub const BACKOFF_JITTER: f64 = 0.2;
/// Window of `limits.dialsPerIp`.
pub const DIALS_PER_IP_WINDOW: Duration = Duration::from_secs(60);

/// Random numbers in [0, 1) (PLANUNG VM20).
pub type Random = Arc<dyn Fn() -> f64 + Send + Sync>;

/// A random number in [0, 1) from the system's random source.
pub fn system_random() -> f64 {
    let mut b = [0u8; 8];
    if getrandom::fill(&mut b).is_err() {
        return 0.5;
    }
    (u64::from_le_bytes(b) >> 11) as f64 / (1u64 << 53) as f64
}

/// Pause before the second repetition of a call after `421`; the first one goes out at once (12.1).
pub const REPEAT_MIN: Duration = Duration::from_millis(250);
/// Longest pause between two repetitions, before the random part.
pub const REPEAT_MAX: Duration = Duration::from_secs(2);

/// Pause before the n-th repetition of a call after `421` (n ≥ 1): 0, 0.25, 0.5, 1, 2, 2 … s,
/// ±20 % (12.1).
pub fn repeat_pause(n: u32, random: &dyn Fn() -> f64) -> Duration {
    if n <= 1 {
        return Duration::ZERO;
    }
    let base = (REPEAT_MIN * (1u32 << (n - 2).min(20))).min(REPEAT_MAX);
    with_jitter(base, random)
}

/// `base` ±20 %; `random` in [0, 1); rounded to milliseconds.
pub fn with_jitter(base: Duration, random: &dyn Fn() -> f64) -> Duration {
    let ms = base.as_millis() as f64 * (1.0 - BACKOFF_JITTER + 2.0 * BACKOFF_JITTER * random());
    Duration::from_millis(ms.round().max(0.0) as u64)
}

/// Waiting time after the n-th failed setup in a row (n ≥ 1): 1, 2, 4 … 300 s, ±20 %.
pub fn backoff_delay(failures: u32, random: &dyn Fn() -> f64) -> Duration {
    let n = failures.clamp(1, 31) - 1;
    let base = (BACKOFF_MIN * (1u32 << n)).min(BACKOFF_MAX);
    with_jitter(base, random)
}

/// Concurrent attempts and attempts per target IP of a node (VM17).
pub struct DialLimits {
    pub dials: usize,
    pub dials_per_ip: usize,
    pub now: Clock,
    pub state: Mutex<DialState>,
}

/// Counters of [`DialLimits`]: running attempts, waiting ones and the starts per target IP.
#[derive(Default)]
pub struct DialState {
    pub running: usize,
    /// waiting attempts in the order of their start
    pub waiting: VecDeque<(u64, oneshot::Sender<()>)>,
    pub next_id: u64,
    /// start times (ms of the clock) per IPv4 address, IPv6 /64 or DNS name, within the
    /// last minute
    pub per_ip: HashMap<Vec<u8>, Vec<u64>>,
}

/// Creates the counters for `limits.dials` concurrent attempts and `limits.dialsPerIp`
/// attempts per target IP and minute.
pub fn create_dial_limits(dials: usize, dials_per_ip: usize, now: Clock) -> Arc<DialLimits> {
    Arc::new(DialLimits {
        dials,
        dials_per_ip,
        now,
        state: Mutex::default(),
    })
}

/// A place among the concurrent attempts; dropping it frees it for the next waiting one.
pub struct DialSlot(Arc<DialLimits>);

impl Drop for DialSlot {
    fn drop(&mut self) {
        release_dial(&self.0);
    }
}

/// Hands the place to the next waiting attempt or frees it.
fn release_dial(d: &DialLimits) {
    let mut st = d.state.lock().unwrap();
    while let Some((_, tx)) = st.waiting.pop_front() {
        if tx.send(()).is_ok() {
            return;
        }
    }
    st.running -= 1;
}

/// A waiting attempt; dropped before it got its place, it leaves the queue (or passes on
/// the place it got meanwhile).
struct Waiter {
    d: Arc<DialLimits>,
    id: u64,
    done: bool,
}

impl Drop for Waiter {
    fn drop(&mut self) {
        if self.done {
            return;
        }
        let queued = {
            let mut st = self.d.state.lock().unwrap();
            let i = st.waiting.iter().position(|(id, _)| *id == self.id);
            if let Some(i) = i {
                st.waiting.remove(i);
            }
            i.is_some()
        };
        if !queued {
            release_dial(&self.d);
        }
    }
}

/// Waits for a free place among the concurrent attempts (`limits.dials`, in the order of the
/// calls). Dropping the future while it waits removes it from the queue.
pub async fn acquire_dial(d: &Arc<DialLimits>) -> DialSlot {
    let (id, rx) = {
        let mut st = d.state.lock().unwrap();
        if st.running < d.dials && st.waiting.is_empty() {
            st.running += 1;
            return DialSlot(d.clone());
        }
        let (tx, rx) = oneshot::channel();
        st.next_id += 1;
        let id = st.next_id;
        st.waiting.push_back((id, tx));
        (id, rx)
    };
    let mut w = Waiter {
        d: d.clone(),
        id,
        done: false,
    };
    let _ = rx.await;
    w.done = true;
    DialSlot(d.clone())
}

/// `acquire_dial`, but once `waive` is true no place is needed (any more): `None`.
pub(crate) async fn acquire_dial_unless(
    d: &Arc<DialLimits>,
    waive: Option<watch::Receiver<bool>>,
) -> Option<DialSlot> {
    let waived = async {
        if let Some(mut w) = waive
            && w.wait_for(|x| *x).await.is_ok()
        {
            return;
        }
        std::future::pending().await
    };
    tokio::select! {
        biased;
        _ = waived => None,
        s = acquire_dial(d) => Some(s),
    }
}

/// The key of `limits.dialsPerIp` for an address: IPv4, IPv6 /64 or DNS name of its first
/// part (also before `/ws`); none for local paths.
pub fn dial_ip_key(addr: &[u8]) -> Option<Vec<u8>> {
    let parts = multiaddr_components(addr).ok()?;
    let first = parts.first()?;
    match first.code {
        MA_IP4 => {
            let b: [u8; 4] = first.value.try_into().ok()?;
            Some(ip_key(std::net::IpAddr::from(b)))
        }
        MA_IP6 => {
            let b: [u8; 16] = first.value.try_into().ok()?;
            Some(ip_key(std::net::IpAddr::from(b)))
        }
        MA_DNS | MA_DNS4 | MA_DNS6 => {
            let mut k = b"dns:".to_vec();
            k.extend_from_slice(first.value);
            Some(k)
        }
        _ => None,
    }
}

/// Removes the counters per target IP that limit nothing any more, because their last attempt is
/// over a minute old (13.3). Whoever is limited now stays limited.
pub fn sweep_dial_limits(d: &DialLimits) {
    sweep_state(&mut d.state.lock().unwrap(), (d.now)());
}

fn sweep_state(st: &mut DialState, now: u64) {
    st.per_ip.retain(|_, ts| ts.iter().any(|t| fresh(*t, now)));
}

/// Does an attempt at `t` still count for `limits.dialsPerIp`?
fn fresh(t: u64, now: u64) -> bool {
    now.saturating_sub(t) < DIALS_PER_IP_WINDOW.as_millis() as u64
}

/// Counts an attempt at the target IP of `addr`; false when there were already
/// `limits.dialsPerIp` in the last minute (the address is skipped, VM17).
pub fn take_dial_ip(d: &DialLimits, addr: &[u8]) -> bool {
    let Some(k) = dial_ip_key(addr) else {
        return true;
    };
    let now = (d.now)();
    let mut st = d.state.lock().unwrap();
    let recent = st.per_ip.entry(k).or_default();
    recent.retain(|t| fresh(*t, now));
    if recent.len() >= d.dials_per_ip {
        return false;
    }
    recent.push(now);
    if st.per_ip.len() > 10_000 {
        sweep_state(&mut st, now);
    }
    true
}
