//! What a running node does in the background for its own record (SPEC 13.2, 13.3, PLANUNG
//! E1–E5, U1–U6): checks its reachability and holds reservations at relays while it is not
//! directly reachable. Part of `run.rs`.

use std::sync::{Arc, Mutex};

use crate::connmgr::{Manager, manager_add};
use crate::hello::Hello;
use crate::rpc::{RpcConfig, RpcConn, goaway_rpc};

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

fn set_reserved(r: &Record, i: usize, on: bool) {
    let changed = {
        let mut g = r.admin.relays.lock().unwrap();
        let changed = g[i].1 != on;
        g[i].1 = on;
        changed
    };
    if changed {
        publish_record(r);
    }
}

fn is_public(r: &Record) -> bool {
    r.admin.reach.lock().unwrap().0 == crate::reach::REACH_PUBLIC
}

/// Holds a reservation at relay `i` while the node is not directly reachable (U3, U4) and
/// serves the accepted wishes through `relayed` (U5).
pub(crate) async fn relay_loop(
    r: Arc<Record>,
    i: usize,
    svc: Arc<crate::rpc::Service>,
    rpc: Arc<dyn Fn() -> RpcConfig + Send + Sync>,
    relayed: crate::limits::NodeShared,
    hello: Hello,
    mgr: Arc<Manager>,
) {
    use crate::relay::{RELAY_RETRY_MAX, RELAY_RETRY_MIN, relay_listen};
    let Some((base, relay)) = crate::multiaddr::relay_base(&r.relays[i]) else {
        return;
    };
    let relay: &'static crate::PeerId = Box::leak(Box::new(relay));
    let mut wait = RELAY_RETRY_MIN;
    loop {
        while is_public(&r) {
            tokio::time::sleep(crate::reach::REACH_TICK).await;
        }
        let cfg = crate::HandshakeConfig {
            remote: Some(relay),
            ..r.setup.handshake
        };
        // the own tokens for the relay, at most 8 (8.7, PLANUNG EL26)
        let hello = Hello {
            token_refs: crate::access::token_refs_of(&crate::invites::held_for(&r.setup, relay)),
            ..hello.clone()
        };
        let mut renew = false;
        let opts = crate::multiaddr::DialOptions {
            proxy: r.setup.proxy.clone(),
            ..Default::default()
        };
        if let Ok(sc) =
            crate::multiaddr::connect_addrs_with(std::slice::from_ref(&base), &cfg, &hello, &opts)
                .await
        {
            let conn = crate::rpc::serve_rpc(sc, Some(svc.clone()), rpc());
            crate::admin::track_conn(&r.admin, &conn, "out");
            manager_add(&mgr, &conn);
            let r2 = r.clone();
            let mut listen = relay_listen(
                conn.clone(),
                relayed.clone(),
                Some(Box::new(move || set_reserved(&r2, i, true))),
            );
            let ended = loop {
                tokio::select! {
                    x = &mut listen => break Some(x),
                    _ = tokio::time::sleep(crate::reach::REACH_TICK) => {
                        if is_public(&r) {
                            listen.abort();
                            break None;
                        }
                    }
                }
            };
            renew = r.admin.relays.lock().unwrap()[i].1 && matches!(ended, Some(Ok(Ok(()))));
            set_reserved(&r, i, false);
            goaway_rpc(
                &conn,
                crate::rpc::GOAWAY_END,
                crate::rpc::DEFAULT_DRAIN_GRACE,
                None,
            );
        }
        if renew {
            wait = RELAY_RETRY_MIN;
            continue;
        }
        // 10 s to 5 min, ±20 % (VM8)
        tokio::time::sleep(crate::dial_limits::with_jitter(wait, r.random.as_ref())).await;
        wait = (wait * 2).min(RELAY_RETRY_MAX);
    }
}

/// Checks the reachability when it is due (E1) and keeps the own record and
/// `admin.status` up to date (E4, E5).
pub(crate) async fn reach_loop(
    r: Arc<Record>,
    base: Vec<Vec<u8>>,
    listen: Vec<std::net::SocketAddr>,
) {
    use crate::reach::*;
    let admin = r.admin.clone();
    let mut last: Option<(std::time::Instant, &'static str)> = None;
    loop {
        tokio::time::sleep(REACH_TICK).await;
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
            &reach_candidates(&cands, &observed, &listen),
        )
        .await;
        *r.direct.lock().unwrap() = reach_record(&base, &x);
        admin.reach.lock().unwrap().0 = x.state;
        publish_record(&r);
        last = Some((std::time::Instant::now(), x.state));
    }
}
