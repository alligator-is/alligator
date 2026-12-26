//! What changes with the keys of a running node (SPEC 2.6): somebody has put a newer `renewals.key`
//! next to node.json, the time of a switch comes near, or a peer is excluded. Same behaviour as
//! js/src/key-watch.ts and go/key_watch.go.

use std::io::ErrorKind;
use std::path::PathBuf;
use std::sync::{Arc, Mutex, OnceLock};
use std::time::Duration;

use tokio::task::AbortHandle;

use crate::node_keys::{NodeKeys, SWITCH_AHEAD_MS, announce_keys};
use crate::renewals::{
    create_key_ring, decode_key_ring, encode_key_ring, merge_key_ring, save_key_ring,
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
    /// The same, and it came from the file: the connected peers do not know it yet. After
    /// `changed`.
    pub read: Option<Box<dyn Fn() + Send + Sync>>,
    /// Whose renewals stay whatever others say, see [`firm_ids`](crate::key_trust::firm_ids).
    pub firm: Option<Box<dyn Fn() -> Vec<Vec<u8>> + Send + Sync>>,
    /// With every look by itself: what else may be due.
    pub duty: Option<Box<dyn Fn() + Send + Sync>>,
    /// The network keys under which the node publishes are others than before.
    pub names: Box<dyn Fn() + Send + Sync>,
    /// Tests: another time than `KEY_WATCH`.
    pub tick: Option<Duration>,
}

/// The watch of a running node; `stop_key_watch` ends it.
pub struct KeyWatch {
    pub options: KeyWatchOptions,
    /// Not locked while the functions of the options run.
    state: Mutex<WatchState>,
    timer: OnceLock<AbortHandle>,
}

struct WatchState {
    /// The file when it was read or written last: it is small, and its time and size alone could
    /// miss a change.
    seen: Option<Vec<u8>>,
    /// Not looked at yet.
    first: bool,
    /// The ring has something the file lacks. If it cannot be written now, e.g. because another
    /// program has the file open: with every look again.
    unwritten: bool,
    /// The file as in `seen` could not be decoded.
    broken: bool,
    /// What `names` was called for last.
    published: Vec<Vec<u8>>,
}

fn published_of(k: &NodeKeys) -> Vec<Vec<u8>> {
    announce_keys(k, 0, SWITCH_AHEAD_MS)
}

/// Starts to look. The first look compares ring and file in any case: the file may be another one
/// than when the node loaded it, and the ring may have heard of something since. Inside a tokio
/// runtime.
pub fn start_key_watch(options: KeyWatchOptions) -> Arc<KeyWatch> {
    let tick = options.tick.unwrap_or(KEY_WATCH);
    let state = WatchState {
        seen: None,
        first: true,
        unwritten: false,
        broken: false,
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
            of.options.duty.iter().for_each(|due| due());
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
        let read = read_newer(w, &mut st);
        // never over a file that says something this node has not read
        if st.unwritten && read.is_some() {
            write_ring(w, &mut st);
        }
        read
    };
    if news == Some(true) {
        (w.options.changed)();
        w.options.read.iter().for_each(|read| read());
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
    w.state.lock().unwrap().unwritten = true;
    (w.options.changed)();
    key_watch_tick(w);
}

/// Takes over what the file says beyond the ring, if it is another one than at the last look; true
/// if there was something new, `None` if it could not be read. A broken file is no reason to stop a
/// running node; at the next start it would be. Perhaps somebody is just copying it: it is only
/// replaced if it has not changed by the next look. An older one gets back what it does not know.
fn read_newer(w: &KeyWatch, st: &mut WatchState) -> Option<bool> {
    let keys = &w.options.keys;
    let (start, renewed) = {
        let ring = keys.ring.lock().unwrap();
        (ring.start.clone(), !ring.renewals.is_empty())
    };
    let from = match std::fs::read(&w.options.file) {
        Ok(file) if st.seen.as_ref() == Some(&file) => {
            // broken, and nobody is just copying it: with it the node would not start any more
            st.unwritten |= st.broken && renewed;
            return Some(false);
        }
        Ok(file) => {
            st.first = false;
            let from = decode_key_ring(&file, &start).ok();
            (st.seen, st.broken) = (Some(file), from.is_none());
            from?
        }
        // missing: the ring may know more than it came with, and without the file the node would know
        // nothing of a renewal at its next start
        Err(e) if e.kind() == ErrorKind::NotFound => {
            (st.seen, st.broken) = (None, false);
            if !std::mem::take(&mut st.first) {
                st.unwritten |= renewed;
                return Some(false);
            }
            create_key_ring(&start)
        }
        // not to be read at this moment, e.g. while somebody replaces it: next time
        Err(_) => {
            st.seen = None;
            return None;
        }
    };
    let now = (keys.now)();
    let firm = w.options.firm.as_ref().map(|firm| firm());
    let mut ring = keys.ring.lock().unwrap();
    let news = merge_key_ring(&mut ring, &from, now, &firm.unwrap_or_default());
    st.unwritten |= encode_key_ring(&ring).ok() != encode_key_ring(&from).ok();
    Some(news)
}

/// If it fails, with the next look; a secret of Kubernetes is never writable: then the ring stays in
/// memory until the end.
fn write_ring(w: &KeyWatch, st: &mut WatchState) {
    let ring = w.options.keys.ring.lock().unwrap().clone();
    st.unwritten = save_key_ring(&w.options.file, &ring).is_err();
    if !st.unwritten {
        (st.seen, st.broken) = (encode_key_ring(&ring).ok(), false);
    }
}
