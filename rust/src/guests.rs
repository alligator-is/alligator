//! Guests at a relay (SPEC 12.3, PLANUNG 68.9, RF1–RF8): with `"relay": {"serve": true, "guests":
//! true}` also peers without a right may call `node.relay.connect` for a short time, so that who
//! has nothing but an invitation reaches the inviting node. The relay says so in its HELLO; then
//! the caller uses the fixed IDs and needs no manifest, which a node in closed mode shows only
//! to admitted peers (8.10).
//!
//! Here: what a caller does with it, the reason why a relay did not connect, and the limits the
//! relay counts for guests.

use crate::cbor::Value;
use crate::hello::FEATURE_GUESTS;
use crate::identity::PeerId;
use crate::manifest::KIND_DUPLEX;
use crate::nat::NAT_OBSERVED_ID;
use crate::relay::RELAY_CONNECT_ID;
use crate::rpc::{
    CODE_CONNECTION_LOST, CODE_FORBIDDEN, CODE_TOO_MANY, CODE_UNREACHABLE, CallError, RpcConn,
    Stream, invoke, invoke_name, open_stream, open_stream_name,
};
use crate::transport::TransportError;
use std::collections::HashMap;
use std::sync::Arc;
use std::time::{Duration, Instant};
use tokio::sync::Notify;

/// Text of 503 at `node.relay.connect`: the target holds no reservation.
pub(crate) const NO_RESERVATION: &str = "no reservation";
/// Text of 503 at `node.relay.connect`: the target did not take the wish.
pub(crate) const NOT_ACCEPTED: &str = "not accepted";

/// Does the other side say that it is a relay with guests ([`FEATURE_GUESTS`])?
pub fn takes_guests(c: &RpcConn) -> bool {
    c.remote_hello
        .as_ref()
        .is_some_and(|h| h.features & FEATURE_GUESTS != 0)
}

/// Opens `node.relay.connect`; at a relay with guests by its fixed ID (RF2).
pub(crate) async fn open_relayed(relay: &RpcConn, target: &PeerId) -> Result<Stream, CallError> {
    let args = vec![Value::Bytes(target.0.clone())];
    if takes_guests(relay) {
        return open_stream(relay, RELAY_CONNECT_ID, KIND_DUPLEX, args).await;
    }
    open_stream_name(relay, "node.relay.connect", args).await
}

/// Asks `node.nat.observed`; at a relay with guests by its fixed ID, so also as a guest (RF2).
pub async fn ask_observed(c: &RpcConn) -> Result<Value, CallError> {
    if takes_guests(c) {
        return invoke(c, NAT_OBSERVED_ID, vec![]).await;
    }
    invoke_name(c, "node.nat.observed", vec![]).await
}

/// Why a relay did not connect (RF6), the same texts in TS, Go and Rust.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum RelayRefusal {
    /// no right there, and it lets no guests through
    Guests,
    /// one of its limits is reached (429)
    Busy,
    /// the peer holds no reservation there, or did not take the wish
    Absent,
}

impl std::fmt::Display for RelayRefusal {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.write_str(match self {
            RelayRefusal::Guests => "relay lets no guests through",
            RelayRefusal::Busy => "relay busy",
            RelayRefusal::Absent => "peer not at the relay",
        })
    }
}

/// The reason of a relay in this text of a failed connection (RF6), `None` if none was in the way.
pub(crate) fn relay_reason(text: &str) -> Option<RelayRefusal> {
    [
        RelayRefusal::Guests,
        RelayRefusal::Busy,
        RelayRefusal::Absent,
    ]
    .into_iter()
    .find(|r| r.to_string() == text)
}

/// How long a caller whose handshake failed waits for the end of its `node.relay.connect`, which
/// says why (RF6). The relay gives the target as long as a handshake may take, so `not accepted`
/// comes just after the own deadline. Not once something came from the target: then the relay did
/// connect.
pub(crate) const RELAY_REASON_WAIT: Duration = Duration::from_millis(500);

/// What a caller knows about its `node.relay.connect` when the setup failed.
pub(crate) enum Relaying {
    /// not open yet
    Opening,
    /// open, or ended without an error
    Open,
    Failed(CallError),
}

/// The reason a relay gave for not connecting (RF6), `None` if it is not to blame. In closed
/// mode a relay without guests says nothing: it holds the calls back and closes after the
/// admission deadline (8.10).
pub(crate) fn relay_refusal(relay: &RpcConn, r: &Relaying) -> Option<RelayRefusal> {
    let silent = match r {
        Relaying::Opening => true,
        Relaying::Open => false,
        Relaying::Failed(e) => match e.code {
            CODE_TOO_MANY => return Some(RelayRefusal::Busy),
            CODE_FORBIDDEN => return Some(RelayRefusal::Guests),
            CODE_UNREACHABLE => {
                let absent = matches!(e.message.as_deref(), Some(NO_RESERVATION | NOT_ACCEPTED));
                return absent.then_some(RelayRefusal::Absent);
            }
            code => code == CODE_CONNECTION_LOST,
        },
    };
    (silent && !takes_guests(relay)).then_some(RelayRefusal::Guests)
}

/// Does the later error `e` explain a failed setup at least as well as `before`? A wrong peer ID
/// explains most, then what a relay said (RF6), then an address that did not answer.
pub(crate) fn tells_more(before: &TransportError, e: &TransportError) -> bool {
    let says = |e: &TransportError| match e {
        TransportError::StaticKeyHash => 2,
        TransportError::Relay(_) => 1,
        _ => 0,
    };
    says(e) >= says(before)
}

/// Limits for the guests of a relay (SPEC 9.2, RF3, RF4). Fixed; tests set lower ones.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub struct GuestLimits {
    /// bytes of a connection, both directions together
    pub bytes: usize,
    /// how long a connection lasts from the moment the target took it
    pub time: Duration,
    /// attempts per minute and source (IPv4 address, IPv6 /64)
    pub per_minute: u32,
    /// connections at the same time per source …
    pub per_source: usize,
    /// … per target …
    pub per_target: usize,
    /// … of one source to one target …
    pub per_pair: usize,
    /// … and at the relay
    pub total: usize,
}

/// The [`GuestLimits`] of a relay.
pub const GUEST_LIMITS: GuestLimits = GuestLimits {
    bytes: 256 * 1024,
    time: Duration::from_secs(180),
    per_minute: 10,
    per_source: 4,
    per_target: 8,
    per_pair: 4,
    total: 32,
};

/// What one peer with the right may do at a relay (SPEC 9.2, PLANUNG RL3): far more than a guest, but not
/// take all places of the relay or of one target. `per_target` with that of the guests is
/// [`RELAY_ACCEPTS`](crate::relay::RELAY_ACCEPTS).
pub(crate) const RELAY_PEER_LIMITS: GuestLimits = GuestLimits {
    bytes: usize::MAX,
    time: Duration::MAX,
    per_minute: 120,
    per_source: 32,
    per_target: 48,
    per_pair: 4,
    total: crate::relay::RELAY_MAX_CONNECTIONS,
};

/// What a relay counts for its guests, and in a second one for the peers with the right; nothing of it is
/// stored (13.3).
pub(crate) struct GuestBook {
    pub(crate) limits: GuestLimits,
    minute: Option<Instant>,
    tries: HashMap<String, u32>,
    from: HashMap<String, usize>,
    to: HashMap<PeerId, usize>,
    pairs: HashMap<(String, PeerId), usize>,
    total: usize,
    /// a place became free
    pub(crate) left: Arc<Notify>,
}

pub(crate) fn guest_book(limits: GuestLimits) -> GuestBook {
    GuestBook {
        limits,
        minute: None,
        tries: HashMap::new(),
        from: HashMap::new(),
        to: HashMap::new(),
        pairs: HashMap::new(),
        total: 0,
        left: Arc::default(),
    }
}

/// Counts an attempt of `source`, also one that fails (RF8); false: too many in this minute.
pub(crate) fn guest_attempt(b: &mut GuestBook, source: &str, now: Instant) -> bool {
    if b.minute
        .is_none_or(|m| now.duration_since(m) >= Duration::from_secs(60))
    {
        b.minute = Some(now);
        b.tries.clear();
    }
    let n = b.tries.entry(source.to_string()).or_default();
    if *n >= b.limits.per_minute {
        return false;
    }
    *n += 1;
    true
}

/// Removes the attempts of the guests once their minute is over (13.3). Whoever is limited now
/// stays limited.
pub(crate) fn sweep_guests(b: &mut GuestBook, now: Instant) {
    if b.minute
        .is_some_and(|m| now.duration_since(m) >= Duration::from_secs(60))
    {
        b.tries.clear();
    }
}

/// Takes a place for a connection of `source` to `target`; false without a free one. Given back
/// with [`guest_leave`].
pub(crate) fn guest_enter(b: &mut GuestBook, source: &str, target: &PeerId) -> bool {
    let pair = (source.to_string(), target.clone());
    if b.total >= b.limits.total
        || b.pairs.get(&pair).copied().unwrap_or(0) >= b.limits.per_pair
        || b.from.get(source).copied().unwrap_or(0) >= b.limits.per_source
        || b.to.get(target).copied().unwrap_or(0) >= b.limits.per_target
    {
        return false;
    }
    b.total += 1;
    *b.from.entry(source.to_string()).or_default() += 1;
    *b.to.entry(target.clone()).or_default() += 1;
    *b.pairs.entry(pair).or_default() += 1;
    true
}

/// The connection of `source` to `target` is over.
pub(crate) fn guest_leave(b: &mut GuestBook, source: &str, target: &PeerId) {
    b.total -= 1;
    less(&mut b.from, source.to_string());
    less(&mut b.to, target.clone());
    less(&mut b.pairs, (source.to_string(), target.clone()));
    b.left.notify_waiters();
}

/// How long a relay waits for a free place before it refuses (SPEC 9.2, PLANUNG CI40). In profile pq a
/// caller connects twice in a row, first only for the static key (4.1): the end of the first connection and
/// the call for the second one arrive together, and the call may be the faster one.
pub(crate) const GUEST_PLACE_WAIT: Duration = Duration::from_millis(500);

fn less<K: std::hash::Hash + Eq>(m: &mut HashMap<K, usize>, k: K) {
    if let std::collections::hash_map::Entry::Occupied(mut e) = m.entry(k) {
        *e.get_mut() -= 1;
        if *e.get() == 0 {
            e.remove();
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    // PV24: attempts go with their minute, whoever is limited stays limited.
    #[test]
    fn sweep_of_the_guests() {
        let mut b = guest_book(GuestLimits {
            per_minute: 1,
            ..GUEST_LIMITS
        });
        let start = Instant::now();
        let at = |s: u64| start + Duration::from_secs(s);
        assert!(guest_attempt(&mut b, "old", at(0)));
        assert!(guest_attempt(&mut b, "new", at(30)));
        assert!(guest_enter(&mut b, "new", &PeerId(b"target".to_vec())));
        sweep_guests(&mut b, at(59));
        assert_eq!(b.tries.len(), 2, "the minute still runs");
        assert!(!guest_attempt(&mut b, "old", at(59)), "still limited");
        sweep_guests(&mut b, at(60));
        assert!(b.tries.is_empty());
        assert_eq!((b.total, b.from.len()), (1, 1), "open ones still count");
        assert!(guest_attempt(&mut b, "old", at(60)));
    }

    // RL3: peers with the right: per peer to one target, per peer, per target and in all.
    #[test]
    fn places_for_peers() {
        let mut b = guest_book(RELAY_PEER_LIMITS);
        fn fill(b: &mut GuestBook, from: String, to: String) -> usize {
            let to = PeerId(to.into_bytes());
            (0..1000).take_while(|_| guest_enter(b, &from, &to)).count()
        }
        assert_eq!(
            fill(&mut b, "a".into(), "x".into()),
            4,
            "one peer to one target"
        );
        for _ in 0..4 {
            guest_leave(&mut b, "a", &PeerId(b"x".to_vec()));
        }
        assert_eq!(
            (b.total, b.from.len(), b.to.len(), b.pairs.len()),
            (0, 0, 0, 0)
        );
        let mut sum = |f: &dyn Fn(usize) -> (String, String), n| -> usize {
            (0..n).map(|i| fill(&mut b, f(i).0, f(i).1)).sum()
        };
        assert_eq!(sum(&|i| ("a".into(), format!("x{i}")), 20), 32, "one peer");
        assert_eq!(
            sum(&|i| (format!("b{i}"), "y".into()), 20),
            48,
            "one target"
        );
        sum(&|i| (format!("c{i}"), format!("z{i}")), 100);
        assert_eq!(b.total, 256, "the relay");
        let now = Instant::now();
        let tries = (0..1000)
            .take_while(|_| guest_attempt(&mut b, "a", now))
            .count();
        assert_eq!(tries, 120, "attempts in a minute");
        assert!(guest_attempt(&mut b, "b", now));
    }

    // RF4: attempts per minute; places per source, per target and in all.
    #[test]
    fn places_for_guests() {
        let mut b = guest_book(GuestLimits {
            per_minute: 2,
            per_source: 2,
            per_target: 3,
            total: 4,
            ..GUEST_LIMITS
        });
        let at = Instant::now();
        let tries: Vec<bool> = ["s", "s", "s", "x"]
            .iter()
            .map(|s| guest_attempt(&mut b, s, at))
            .collect();
        assert_eq!(tries, [true, true, false, true]);
        assert!(
            guest_attempt(&mut b, "s", at + Duration::from_secs(60)),
            "a new minute"
        );
        let peer = |s: &str| PeerId(s.as_bytes().to_vec());
        for (from, to, ok) in [
            ("s1", "a", true),
            ("s1", "a", true),
            ("s1", "b", false), // two per source
            ("s2", "a", true),
            ("s3", "a", false), // three per target
            ("s3", "b", true),
            ("s4", "c", false), // four in all
        ] {
            assert_eq!(guest_enter(&mut b, from, &peer(to)), ok, "{from} to {to}");
        }
        guest_leave(&mut b, "s1", &peer("a"));
        assert!(guest_enter(&mut b, "s4", &peer("a")), "a free place");
        for (from, to) in [("s1", "a"), ("s2", "a"), ("s3", "b")] {
            guest_leave(&mut b, from, &peer(to));
        }
        assert_eq!((b.total, b.from.len(), b.to.len()), (1, 1, 1));
        let l = GUEST_LIMITS;
        assert_eq!((l.bytes, l.time.as_secs()), (262_144, 180));
        assert_eq!(
            (l.per_minute, l.per_source, l.per_target, l.total),
            (10, 4, 8, 32)
        );
    }
}
