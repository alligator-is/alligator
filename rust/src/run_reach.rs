//! What a running node does in the background for its own record (SPEC 2, 12.2, 12.3,
//! PLANUNG E1–E5, U1–U6): checks its reachability, holds reservations at relays while it is
//! not directly reachable and publishes its record at pkarr relays. A network change (VM14)
//! makes the check due at once and wakes the relays. Part of `run.rs`.

use std::sync::{Arc, Mutex};
use std::time::Duration;

use tokio::sync::{Notify, watch};
use tokio::task::JoinHandle;

use crate::connmgr::{Manager, manager_add, manager_relay};
use crate::identity::PeerId;
use crate::key_share::{KeyShare, meet_keys};
use crate::multiaddr::relay_base;
use crate::netchange::NetHook;
use crate::node_keys::{SWITCH_AHEAD_MS, announce_keys};
use crate::pkarr_relay::{PKARR_RETRY, create_pkarr, hand_to_relays, start_pkarr_loop};
use crate::reach::ReachHeard;
use crate::rpc::{RpcConn, rpc_away};

/// What goes into the own record (E4, U6): the direct addresses after the last check, then
/// the relays with a reservation. With `announce` in node.json the record stays.
pub(crate) struct Record {
    pub(crate) admin: Arc<crate::admin::AdminState>,
    pub(crate) setup: Arc<crate::NodeSetup>,
    pub(crate) base: Vec<Vec<u8>>,
    pub(crate) direct: Mutex<Vec<Vec<u8>>>,
    pub(crate) fixed: bool,
    /// the relay addresses from `"relay": {"use"}`, binary
    pub(crate) relays: Vec<Vec<u8>>,
    /// with `"portMapping"` (D7)
    pub(crate) mapper: Option<Arc<crate::portmap::PortMapper>>,
    /// random numbers for the ±20 % of the waiting times (VM8, VM20)
    pub(crate) random: crate::dial_limits::Random,
}

/// Sets the own record and `admin.status` anew.
fn publish_record(r: &Record) {
    let rec = if r.fixed {
        r.base.clone()
    } else {
        let mut rec = r.direct.lock().unwrap().clone();
        let reserved: Vec<bool> = r.admin.relays.lock().unwrap().iter().map(|x| x.1).collect();
        for (a, on) in r.relays.iter().zip(reserved) {
            if on && !rec.contains(a) && rec.len() < crate::relay::RECORD_MAX_ADDRS {
                rec.push(a.clone());
            }
        }
        crate::lookup::set_announce(&r.setup.lookup, rec.clone());
        rec
    };
    r.admin.reach.lock().unwrap().1 = rec;
}

/// The reservation counts for every address of the relay.
fn set_reserved(r: &Record, u: &RelayUse, on: bool) {
    let mut changed = false;
    {
        let mut g = r.admin.relays.lock().unwrap();
        for i in &u.index {
            changed |= g[*i].1 != on;
            g[*i].1 = on;
        }
    }
    if changed {
        publish_record(r);
    }
}

/// A relay from `"relay": {"use"}` with all its addresses there, e.g. one for QUIC and one for TCP: it
/// holds one reservation, because a second one would replace it.
struct RelayUse {
    relay: PeerId,
    addrs: Vec<Vec<u8>>,
    /// in `Record::relays`
    index: Vec<usize>,
}

/// Groups the addresses by their relay.
fn relay_uses(addrs: &[Vec<u8>]) -> Vec<RelayUse> {
    let mut out: Vec<RelayUse> = Vec::new();
    for (i, a) in addrs.iter().enumerate() {
        let Some((base, relay)) = relay_base(a) else {
            continue;
        };
        match out.iter_mut().find(|u| u.relay == relay) {
            Some(u) => {
                u.addrs.push(base);
                u.index.push(i);
            }
            None => out.push(RelayUse {
                relay,
                addrs: vec![base],
                index: vec![i],
            }),
        }
    }
    out
}

fn is_public(r: &Record) -> bool {
    r.admin.reach.lock().unwrap().0 == crate::reach::REACH_PUBLIC
}

/// Sleeps `d`, or less when `wake` comes meanwhile (a network change, VM14) or has come since the
/// loop looked last: it was busy then (NW4).
async fn sleep_or_wake(d: Duration, wake: &mut watch::Receiver<u64>) {
    let sleep = tokio::time::sleep(d);
    tokio::pin!(sleep);
    tokio::select! {
        _ = &mut sleep => {}
        r = wake.changed() => {
            if r.is_err() {
                sleep.await; // nobody wakes any more
            }
        }
    }
}

/// Holds a reservation at a relay while the node is not directly reachable (U3, U4) and
/// serves the accepted wishes through `relayed` (U5). The connection to the relay comes from
/// the connection manager (PLANUNG 4f.5): an open one of the pool or a new one at the relay's
/// address; when it goes away (e.g. a duplicate after 5.2) it reserves again at once. `wake`
/// ends every waiting at once, with the shortest wait again (VM14); a living reservation stays.
async fn relay_loop(
    r: Arc<Record>,
    u: Arc<RelayUse>,
    relayed: crate::limits::NodeShared,
    mgr: Arc<Manager>,
    mut wake: watch::Receiver<u64>,
) {
    use crate::relay::{RELAY_RETRY_MAX, RELAY_RETRY_MIN, relay_listen};
    let mut wait = RELAY_RETRY_MIN;
    let mut seen = *wake.borrow();
    loop {
        let woken = *wake.borrow_and_update();
        if woken != seen {
            seen = woken;
            wait = RELAY_RETRY_MIN; // a network change: waiting times back (VM14)
        }
        if is_public(&r) {
            sleep_or_wake(crate::reach::REACH_TICK, &mut wake).await;
            continue;
        }
        let mut renew = false;
        if let Ok((conn, release)) = manager_relay(&mgr, u.relay.clone(), u.addrs.clone()).await {
            let (r2, u2) = (r.clone(), u.clone());
            let from = std::time::Instant::now();
            let mut listen = relay_listen(
                conn.clone(),
                relayed.clone(),
                Some(Box::new(move || set_reserved(&r2, &u2, true))),
            );
            // the connection goes away: reserve again on the preferred one at once, new
            // wishes over the old one would get 421
            let mut moved = false;
            let ended = loop {
                tokio::select! {
                    x = &mut listen => break Some(x),
                    _ = rpc_away(&conn) => {
                        moved = true;
                        listen.abort();
                        break None;
                    }
                    _ = tokio::time::sleep(crate::reach::REACH_TICK) => {
                        if is_public(&r) {
                            listen.abort();
                            break None;
                        }
                    }
                }
            };
            let reserved = r.admin.relays.lock().unwrap()[u.index[0]].1;
            // a relay that ends it at once again and again is not asked without a pause (RL4)
            let held = matches!(ended, Some(Ok(Ok(())))) && from.elapsed() >= RELAY_RETRY_MIN;
            renew = reserved && (moved || held);
            set_reserved(&r, &u, false);
            // gently, and only one opened for it: connections dialed over it may still run
            // (VM6c)
            release();
        }
        if renew {
            wait = RELAY_RETRY_MIN;
            continue;
        }
        // 10 s to 5 min, ±20 % (VM8)
        let d = crate::dial_limits::with_jitter(wait, r.random.as_ref());
        sleep_or_wake(d, &mut wake).await;
        wait = (wait * 2).min(RELAY_RETRY_MAX);
    }
}

/// Starts the reservations at the relays of `"relay": {"use"}` (U1–U6) with their own listener
/// for relayed connections (`cfg` of the node); returns the tasks and what wakes them (VM14).
pub(crate) fn start_relays(
    r: &Arc<Record>,
    svc: Arc<crate::rpc::Service>,
    mut cfg: crate::limits::NodeConfig,
    mgr: &Arc<Manager>,
    share: &Arc<KeyShare>,
) -> (Vec<JoinHandle<()>>, NetHook) {
    let (admin, m, keys) = (r.admin.clone(), mgr.clone(), r.setup.keys.clone());
    let share = share.clone();
    cfg.on_conn = Some(Arc::new(move |conn: RpcConn| {
        crate::rpc::mark_relayed(&conn);
        crate::admin::track_conn_as(&admin, &conn, "in", Some("relay"));
        crate::run_keys::close_excluded(&keys, &conn);
        manager_add(&m, &conn);
        meet_keys(&share, &conn);
    }));
    // who comes over a relay has not reached a listener of this node (12.2)
    let rpc = cfg.rpc.clone();
    cfg.rpc = Arc::new(move || crate::rpc::RpcConfig {
        heard: None,
        ..rpc()
    });
    let relayed = crate::limits::start_node(svc, cfg);
    let (tx, _) = watch::channel(0u64);
    let tasks = relay_uses(&r.relays)
        .into_iter()
        .map(|u| {
            let (r, relayed, mgr) = (r.clone(), relayed.clone(), mgr.clone());
            tokio::spawn(relay_loop(r, Arc::new(u), relayed, mgr, tx.subscribe()))
        })
        .collect();
    (tasks, Arc::new(move || tx.send_modify(|n| *n += 1)))
}

/// Publishes the own record at the pkarr relays of node.json (2), with a new nonce each time;
/// before a switch of the network key also under the new one, so that the node is found there at
/// once (2.6).
async fn publish_own_pkarr(setup: &crate::NodeSetup, relays: &[String]) -> Result<(), String> {
    let now_us = (setup.keys.now)() * 1000;
    let addrs = crate::lookup::announce(&setup.lookup);
    let mut entries = Vec::new();
    for k_net in announce_keys(&setup.keys, 0, SWITCH_AHEAD_MS) {
        let mut nonce = [0u8; 12];
        getrandom::fill(&mut nonce).map_err(|e| e.to_string())?;
        entries.push(create_pkarr(
            &setup.identity,
            &k_net,
            &addrs,
            now_us,
            &nonce,
        )?);
    }
    hand_to_relays(relays, &entries, &setup.proxy).await
}

/// Publishes the own record at the pkarr relays now and again every `PKARR_REPUBLISH`; returns the
/// task, what publishes it again at once in the background (VM14) and what went wrong at first: a
/// relay that does not answer is no reason not to start, the others have the entry, and the node
/// tries again.
pub(crate) async fn start_pkarr(
    setup: Arc<crate::NodeSetup>,
    relays: Vec<String>,
) -> (JoinHandle<()>, NetHook, Option<String>) {
    let own = Arc::new((setup, relays));
    let o = own.clone();
    let publish = move || {
        let o = o.clone();
        async move { publish_own_pkarr(&o.0, &o.1).await }
    };
    let (task, error) = start_pkarr_loop(publish, PKARR_RETRY).await;
    let again: NetHook = Arc::new(move || {
        let o = own.clone();
        tokio::spawn(async move {
            let _ = publish_own_pkarr(&o.0, &o.1).await;
        });
    });
    (task, again, error)
}

/// Checks the reachability when it is due (E1) and keeps the own record and
/// `admin.status` up to date (E4, E5). `recheck` makes it due at once and runs it now
/// (network change, VM14); one during a check runs right after it.
pub(crate) async fn reach_loop(
    r: Arc<Record>,
    base: Vec<Vec<u8>>,
    listen: Vec<std::net::SocketAddr>,
    quic: Vec<std::net::SocketAddr>,
    heard: Arc<ReachHeard>,
    recheck: Arc<Notify>,
) {
    use crate::reach::*;
    let admin = r.admin.clone();
    let mut last: Option<(std::time::Instant, &'static str)> = None;
    loop {
        tokio::select! {
            _ = tokio::time::sleep(REACH_TICK) => {}
            // due at once and on every tick until a check has run (deadline back, E1)
            _ = recheck.notified() => last = None,
        }
        let due = last.is_none_or(|(t, s)| {
            t.elapsed()
                >= if s == REACH_UNKNOWN {
                    REACH_RETRY
                } else {
                    REACH_EVERY
                }
        });
        let conns: Vec<RpcConn> = admin
            .conns
            .lock()
            .unwrap()
            .conns
            .iter()
            .map(|r| r.conn.clone())
            .collect();
        if !due || conns.len() < REACH_HELPERS {
            continue;
        }
        let helpers = nat_helpers(&conns).await;
        if helpers.len() < REACH_HELPERS {
            continue;
        }
        // every helper, so that each candidate finds those that see its IP (J5)
        let helpers = &helpers[..helpers.len().min(REACH_MAX_CANDIDATES)];
        let observed = observed_addrs(helpers).await;
        // forwarded addresses are candidates too (D7)
        let mut cands = base.clone();
        if let Some(m) = &r.mapper {
            cands.extend(m.mapped());
        }
        let x = check_reach(
            helpers,
            &observed,
            &reach_candidates(&cands, &observed, &listen, &quic),
            &heard,
        )
        .await;
        *r.direct.lock().unwrap() = reach_record(&base, &x);
        admin.reach.lock().unwrap().0 = x.state;
        publish_record(&r);
        last = Some((std::time::Instant::now(), x.state));
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    /// A wake counts also when it comes while the loop is busy (NW4).
    #[tokio::test]
    async fn a_wake_before_the_sleep_ends_it() {
        let (tx, mut wake) = watch::channel(0u64);
        let _ = *wake.borrow_and_update(); // the loop looks
        tx.send_modify(|n| *n += 1); // and is busy now
        let sleep = sleep_or_wake(Duration::from_secs(5), &mut wake);
        let r = tokio::time::timeout(Duration::from_secs(1), sleep).await;
        assert!(r.is_ok(), "slept through the wake");
    }
}
