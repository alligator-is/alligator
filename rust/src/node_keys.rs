//! The keys of a running node (SPEC 2.6): which `appKey` it uses at the moment to dial, to announce
//! itself and to search, from the ring in `renewals.key`. Same behaviour as js/src/node-keys.ts and
//! go/node_keys.go.

use std::sync::{Arc, Mutex};

use crate::discover::Clock;
use crate::hello::FEATURE_RENEWED;
use crate::identity::PeerId;
use crate::mdns::net_key;
use crate::noise::NetworkKeys;
use crate::renewals::{KeyRing, KeysNow, is_excluded, ring_at};

/// A node announces itself under both keys so long before and after a switch in the LAN (ms):
/// clocks differ.
pub const SWITCH_CLOCK_MS: u64 = 5 * 60_000;
/// So long before the switch it also publishes under the new key (ms), so that it is found there at
/// once.
pub const SWITCH_AHEAD_MS: u64 = 3_600_000;

/// The ring of a node and its clock (Unix time in ms); all copies share the ring.
#[derive(Clone)]
pub struct NodeKeys {
    pub ring: Arc<Mutex<KeyRing>>,
    pub now: Clock,
}

/// The keys of a node with this ring and clock.
pub fn create_node_keys(ring: KeyRing, now: Clock) -> NodeKeys {
    NodeKeys {
        ring: Arc::new(Mutex::new(ring)),
        now,
    }
}

/// What the handshake needs of it.
pub fn network_keys(k: &NodeKeys) -> NetworkKeys {
    let (now, ring, known) = (k.clone(), k.ring.clone(), k.ring.clone());
    NetworkKeys {
        now: Arc::new(move || keys_now(&now)),
        excluded: Arc::new(move |peer: &PeerId| is_excluded(&ring.lock().unwrap(), &peer.0)),
        features: Arc::new(move || match known.lock().unwrap().renewals.is_empty() {
            true => 0,
            false => FEATURE_RENEWED,
        }),
    }
}

/// The keys that apply at the moment.
pub fn keys_now(k: &NodeKeys) -> KeysNow {
    let now = (k.now)();
    ring_at(&k.ring.lock().unwrap(), now)
}

/// The `appKey` that applies now: for dialing, searching and new invitations.
pub fn active_key(k: &NodeKeys) -> String {
    keys_now(k).active
}

/// Network keys (`k_net`) under which a node announces itself: the active one, for `keep_ms` after a
/// switch also the one before, and from `ahead_ms` before a switch also the next.
pub fn announce_keys(k: &NodeKeys, keep_ms: u64, ahead_ms: u64) -> Vec<Vec<u8>> {
    let now = (k.now)();
    let ring = k.ring.lock().unwrap();
    let mut keys: Vec<String> = Vec::new();
    for t in [
        now,
        now.saturating_add(ahead_ms),
        now.saturating_sub(keep_ms),
    ] {
        let key = ring_at(&ring, t).active;
        if !keys.contains(&key) {
            keys.push(key);
        }
    }
    keys.iter().map(|k| net_key(k)).collect()
}

/// Network keys under which a node looks for others where a question tells nobody anything: the
/// active one, then up to `older` older ones for peers that have not heard of the new one yet.
pub fn search_keys(k: &NodeKeys, older: usize) -> Vec<Vec<u8>> {
    let now = keys_now(k);
    keys_to_try(&now, older).map(net_key).collect()
}

/// The active key, then at most `older` older ones that still count, newest first.
pub(crate) fn keys_to_try(k: &KeysNow, older: usize) -> impl Iterator<Item = &str> {
    let skip = k.accept.iter().position(|x| *x == k.active).unwrap_or(0);
    k.accept.iter().skip(skip).take(1 + older).map(|x| &**x)
}
