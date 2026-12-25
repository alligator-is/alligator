//! What changes with the keys of a running node (SPEC 2.6): somebody has put a newer `renewals.key`
//! next to node.json, the time of a switch comes near, or a peer is excluded. Same behaviour as
//! js/src/key-watch.ts and go/key_watch.go.

use std::path::PathBuf;
use std::sync::{Arc, Mutex, OnceLock};
use std::time::Duration;

use tokio::task::AbortHandle;

use crate::node_keys::{NodeKeys, SWITCH_AHEAD_MS, announce_keys};
use crate::renewals::{
    KeyRing, TakeResult, decode_key_ring, encode_key_ring, save_key_ring, take_renewal,
};

/// How often a node looks at `renewals.key` and at the time.
pub const KEY_WATCH: Duration = Duration::from_secs(10);

/// What `start_key_watch` needs.
pub struct KeyWatchOptions {
    pub keys: NodeKeys,
    /// Path of `renewals.key`.
    pub file: PathBuf,
    /// The ring says something new: whoever is excluded now has to go.
    pub changed: Box<dyn Fn() + Send + Sync>,
    /// The network keys under which the node publishes are others than before.
    pub names: Box<dyn Fn() + Send + Sync>,
    /// Tests: another time than `KEY_WATCH`.
    pub tick: Option<Duration>,
}

/// The watch of a running node; `stop_key_watch` ends it.
pub struct KeyWatch {
    pub options: KeyWatchOptions,
    /// Not locked while `changed` and `names` run.
    state: Mutex<WatchState>,
    timer: OnceLock<AbortHandle>,
}

struct WatchState {
    /// The file when it was read or written last: it is small, and its time and size alone could
    /// miss a change.
    seen: Option<Vec<u8>>,
    /// What `names` was called for last.
    published: Vec<Vec<u8>>,
}

fn published_of(k: &NodeKeys) -> Vec<Vec<u8>> {
    announce_keys(k, 0, SWITCH_AHEAD_MS)
}

/// Starts to look; the ring of `keys` was read from the file a moment ago. The first look reads it
/// again: it may have changed since. Inside a tokio runtime.
pub fn start_key_watch(options: KeyWatchOptions) -> Arc<KeyWatch> {
    let tick = options.tick.unwrap_or(KEY_WATCH);
    let state = WatchState {
        seen: None,
        published: published_of(&options.keys),
    };
    let w = Arc::new(KeyWatch {
        options,
        state: Mutex::new(state),
        timer: OnceLock::new(),
    });
    let of = w.clone();
    let timer = tokio::spawn(async move {
        loop {
            tokio::time::sleep(tick).await;
            key_watch_tick(&of);
        }
    });
    let _ = w.timer.set(timer.abort_handle());
    w
}

/// Ends the watch. Calling it more than once does nothing.
pub fn stop_key_watch(w: &KeyWatch) {
    if let Some(timer) = w.timer.get() {
        timer.abort();
    }
}

/// Is a look that ran during `stop_key_watch` over?
pub(crate) fn key_watch_ended(w: &KeyWatch) -> bool {
    w.timer.get().is_none_or(|t| t.is_finished())
}

/// Looks now: reads the file if it is another one, and tells what has changed.
pub fn key_watch_tick(w: &KeyWatch) {
    let news = {
        let mut st = w.state.lock().unwrap();
        // missing, or not readable right now, e.g. while somebody replaces it: next time
        let file = std::fs::read(&w.options.file).ok();
        let other = file != st.seen;
        st.seen = file.clone();
        file.is_some_and(|f| other && read_newer(w, &mut st, &f))
    };
    if news {
        (w.options.changed)();
    }
    let names = published_of(&w.options.keys);
    let other = {
        let mut st = w.state.lock().unwrap();
        let other = names != st.published;
        st.published = names;
        other
    };
    if other {
        (w.options.names)();
    }
}

/// The ring has something new from elsewhere than the file: it is written, and what follows from it
/// is done.
pub fn keys_changed(w: &KeyWatch) {
    write_ring(w, &mut w.state.lock().unwrap());
    (w.options.changed)();
    key_watch_tick(w);
}

/// Takes over what the file says beyond the ring; true if there was something new. A broken file is
/// no reason to stop a running node; at the next start it would be. An older one gets back what it
/// does not know.
fn read_newer(w: &KeyWatch, st: &mut WatchState, file: &[u8]) -> bool {
    let keys = &w.options.keys;
    let start = keys.ring.lock().unwrap().start.clone();
    let Ok(from) = decode_key_ring(file, &start) else {
        return false;
    };
    let now = (keys.now)();
    let (news, known) = {
        let mut ring = keys.ring.lock().unwrap();
        let news = merge_key_ring(&mut ring, &from, now);
        (news, encode_key_ring(&ring).ok())
    };
    if known.is_some() && known != encode_key_ring(&from).ok() {
        write_ring(w, st);
    }
    news
}

/// Adds the renewals of another ring of the same network; true if there was something new. Whoever
/// may write the file is trusted, as at the start.
pub fn merge_key_ring(ring: &mut KeyRing, from: &KeyRing, now: u64) -> bool {
    let raw: Vec<String> = [&from.start]
        .into_iter()
        .chain(from.keys.values())
        .cloned()
        .collect();
    let mut news = false;
    for x in &from.renewals {
        news |= take_renewal(ring, &x.entry, &raw, now, |_, _| true) == TakeResult::Ok;
    }
    news
}

/// Not writable, e.g. a secret of Kubernetes: the ring stays in memory until the end.
fn write_ring(w: &KeyWatch, st: &mut WatchState) {
    let ring = w.options.keys.ring.lock().unwrap().clone();
    if save_key_ring(&w.options.file, &ring).is_ok() {
        st.seen = encode_key_ring(&ring).ok();
    }
}
