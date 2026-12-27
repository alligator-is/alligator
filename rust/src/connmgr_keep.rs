//! Kept peers of the connection manager (SPEC 12.1, PLANUNG VM9, VM10, VM18; step 4f.5): set
//! up at once, held with `node.conn.hold` and set up again after a loss: after 1 s ±20 %, at once
//! when the other node ends, after a failure when the waiting time is over. Part of `connmgr.rs`.
//!
//! Same in TS (connmgr.ts) and Go (connmgr.go).

use std::sync::atomic::Ordering;
use std::sync::{Arc, Mutex};
use std::time::{Duration, Instant};

use crate::connmgr::{
    ConnectOptions, Manager, PEER_BACKOFF, connect_with, dial_how, failed, peer_state, waiting,
};
use crate::dial_limits::{BACKOFF_MIN, with_jitter};
use crate::hold::{Hold, hold_end, open_hold};
use crate::identity::PeerId;
use crate::pool::{pool_peek, pool_replace_after};
use crate::rpc::{
    GOAWAY_DIRECT, GOAWAY_DUPLICATE, GOAWAY_END, GOAWAY_LIMIT, RpcConn, goaway_reason, going_away,
    rpc_closed,
};

/// A kept peer (VM9): its hints (from tickets), the hold on its preferred connection (VM10)
/// and a pending new setup after a loss.
pub struct Kept {
    pub peer: PeerId,
    pub hints: Vec<Vec<u8>>,
    pub(crate) state: Mutex<KeptState>,
}

#[derive(Default)]
pub(crate) struct KeptState {
    pub(crate) hold: Option<Hold>,
    /// the next setup after a loss (1 s ±20 %)
    pub(crate) retry: Option<tokio::task::AbortHandle>,
    /// lost without `$goaway`, or a failure without waiting time: wait 1 s first
    pub(crate) lost: bool,
    /// an own setup for the kept peer runs
    connecting: bool,
    /// when the connection was set up that ended here last without `$goaway`. The other side may
    /// not know yet and refuse a new one as a duplicate (NW5)
    gone: Option<Instant>,
    pub(crate) refused: bool,
}

/// The connection `c` of a kept peer has ended or goes away. If the other side refuses `c` as a
/// duplicate while there is none here, it still counts on the one that ended here without `$goaway`,
/// e.g. from an address that is gone (NW5).
pub(crate) fn keep_ended(m: &Arc<Manager>, k: &Kept, g: &mut KeptState, c: &RpcConn) {
    let reason = goaway_reason(c);
    if reason == Some(GOAWAY_LIMIT) {
        return failed(m, &k.peer, &k.hints, None);
    }
    g.lost = reason != Some(GOAWAY_END);
    g.refused = matches!(reason, Some(GOAWAY_DUPLICATE | GOAWAY_DIRECT));
    if reason.is_none() {
        g.gone = Some(c.opened);
    }
}

/// How long a kept peer waits before the next setup after a loss: `usual`, but after a refusal until
/// the other side gives the connection set up at `gone` up for one newer by `after` (5.2): trying again
/// earlier is of no use (NW5).
fn retry_delay(usual: Duration, refused: bool, gone: Option<Instant>, after: Duration) -> Duration {
    let given_up = gone.filter(|_| refused).map(|t| t + after + BACKOFF_MIN);
    let left = given_up.map(|t| t.saturating_duration_since(Instant::now()));
    usual.max(left.unwrap_or_default())
}

/// State of a kept peer for `admin.status` (VM18): one of the `PEER_*` and, while waiting
/// after a failure, the seconds until the next try.
#[derive(Clone, Debug)]
pub struct KeptStatus {
    pub peer: PeerId,
    pub state: &'static str,
    pub retry_in_s: Option<u64>,
}

/// Keeps `peer` connected (VM9): sets it up now and holds it; after a loss again, without
/// anyone asking. Its hints are the addresses of its tickets (`manager_tickets`). Needs a Tokio
/// runtime.
pub(crate) fn manager_keep(m: &Arc<Manager>, peer: PeerId) {
    let k = {
        let mut g = m.keep.lock().unwrap();
        if g.iter().any(|k| k.peer == peer) {
            return;
        }
        let k = Arc::new(Kept {
            hints: crate::peers::with_tickets(m, &peer, &[]),
            peer,
            state: Mutex::default(),
        });
        g.push(k.clone());
        k
    };
    keep_tick(m, &k);
}

/// Keeps the peers of `connect.keep` (VM9), each a peer ID or a ticket.
pub(crate) fn manager_keep_all(m: &Arc<Manager>, keep: &[String]) {
    for k in keep {
        if let Some(peer) = crate::config::keep_peer(k) {
            manager_keep(m, peer);
        }
    }
}

/// Shows the kept peers in the admin API (VM18): `keep` in admin.peers, with `status` also
/// their state in admin.status.
pub(crate) fn keep_admin(admin: &crate::admin::AdminState, m: &Arc<Manager>, status: bool) {
    let w = Arc::downgrade(m);
    *admin.kept.lock().unwrap() = Some(Arc::new(move |peer: &PeerId| {
        w.upgrade().is_some_and(|m| manager_kept(&m, peer))
    }));
    if status {
        let w = Arc::downgrade(m);
        *admin.keep.lock().unwrap() = Some(Arc::new(move || {
            w.upgrade()
                .map(|m| manager_keep_status(&m))
                .unwrap_or_default()
        }));
    }
}

/// Is `peer` a kept peer (VM18, `keep` in `admin.peers`)?
pub(crate) fn manager_kept(m: &Manager, peer: &PeerId) -> bool {
    m.keep.lock().unwrap().iter().any(|k| &k.peer == peer)
}

/// State of the kept peers for `admin.status` (VM18): peer, state, seconds until the next try.
pub(crate) fn manager_keep_status(m: &Manager) -> Vec<KeptStatus> {
    let list = m.keep.lock().unwrap().clone();
    list.iter()
        .map(|k| {
            let state = peer_state(m, &k.peer);
            let retry_in_s = (state == PEER_BACKOFF)
                .then(|| waiting(m, &k.peer))
                .flatten()
                .map(|d| d.as_millis().div_ceil(1000) as u64);
            KeptStatus {
                peer: k.peer.clone(),
                state,
                retry_in_s,
            }
        })
        .collect()
}

/// What a kept peer needs now: a hold on its preferred connection, or a new setup. After a
/// loss without `$goaway` or an idle close it waits 1 s ±20 % (state table), after a failure
/// or a `$goaway` for a limit until the waiting time is over (the timer of `failed` reports
/// then).
pub(crate) fn keep_tick(m: &Arc<Manager>, k: &Arc<Kept>) {
    if m.pool.state.lock().unwrap().closed
        || m.ending.load(Ordering::SeqCst)
        || !m.keep.lock().unwrap().iter().any(|x| Arc::ptr_eq(x, k))
    {
        return;
    }
    let best = pool_peek(&m.pool, &k.peer);
    let mut g = k.state.lock().unwrap();
    if let Some(best) = best {
        if g.hold.as_ref().is_none_or(|h| !Arc::ptr_eq(&h.conn, &best)) {
            if let Some(h) = g.hold.take() {
                hold_end(&h);
            }
            g.hold = Some(open_hold(&best));
        }
        return;
    }
    // The held connection ended and no other one is there. Again after 1 s ±20 %, also when the
    // other side takes it for a duplicate of one that is gone here (4f.8), but at once when the
    // other node ends. A limit of the other side counts as a failure with a waiting time, else a
    // peer that closes at once would be dialed without pause.
    let ended = g
        .hold
        .as_ref()
        .filter(|h| rpc_closed(&h.conn) || going_away(&h.conn))
        .map(|h| h.conn.clone());
    if let Some(c) = ended {
        keep_ended(m, k, &mut g, &c);
        if let Some(h) = g.hold.take() {
            hold_end(&h);
        }
    }
    let dialing = m.pool.state.lock().unwrap().dialing.contains_key(&k.peer);
    if dialing || g.retry.is_some() || g.connecting || waiting(m, &k.peer).is_some() {
        return;
    }
    if g.lost {
        let usual = with_jitter(BACKOFF_MIN, m.random.as_ref());
        let delay = retry_delay(usual, g.refused, g.gone, pool_replace_after(&m.pool));
        (g.lost, g.refused) = (false, false);
        let (w, k2) = (Arc::downgrade(m), k.clone());
        g.retry = Some(
            tokio::spawn(async move {
                tokio::time::sleep(delay).await;
                k2.state.lock().unwrap().retry = None;
                if let Some(m) = w.upgrade() {
                    keep_tick(&m, &k2);
                }
            })
            .abort_handle(),
        );
        return;
    }
    g.connecting = true;
    let (m, k) = (m.clone(), k.clone());
    tokio::spawn(async move {
        let o = ConnectOptions {
            addrs: k.hints.clone(),
            timeout: None,
        };
        let r = connect_with(&m, &k.peer, &o, dial_how(&m)).await;
        {
            let mut g = k.state.lock().unwrap();
            g.connecting = false;
            if let Ok(c) = &r
                && g.hold.is_none()
                && pool_peek(&m.pool, &k.peer).is_none()
            {
                keep_ended(&m, &k, &mut g, c); // refused before it was held
            }
            // no waiting time from this failure (e.g. Limit): again in 1 s ±20 %
            if r.is_err() && waiting(&m, &k.peer).is_none() {
                g.lost = true;
            }
        }
        keep_tick(&m, &k);
    });
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn after_a_refusal_it_waits_until_the_old_connection_is_given_up() {
        let (s, after) = (Duration::from_secs(1), Duration::from_secs(20));
        let gone = Instant::now().checked_sub(Duration::from_secs(5));
        // a loss: the usual second, whatever was there before
        assert_eq!(retry_delay(s, false, gone, after), s);
        // refused: 20 s after the setup of the one that is gone, and 1 s more
        let d = retry_delay(s, true, gone, after);
        assert!(d > 15 * s && d <= 16 * s, "{d:?}");
        // given up already, or none was there: the usual second
        let long_ago = Instant::now().checked_sub(Duration::from_secs(40));
        assert_eq!(retry_delay(s, true, long_ago, after), s);
        assert_eq!(retry_delay(s, true, None, after), s);
    }
}
