//! What a node does on a network change (PLANUNG VM14, step 4f.7): a new own record with a
//! higher `seq`, a new check of the reachability at once (E1, its deadline back), pkarr
//! published again, the relays that wait for a reservation at once, the kept peers set up anew
//! next to their open connections (5.2 keeps the newer one), waiting times back (VM8) and hole
//! punching again (VM7). mDNS answers read the interfaces each time; peers asked by mDNS without
//! an answer are asked again at once (VM22). What is switched off stays quiet. Open connections
//! stay as long as they live; those over TCP from an address the machine no longer has end at once
//! (NW2), the keepalive would take a minute.
//!
//! Same in TS (`netchange.ts`) and Go (`netchange.go`).

use std::collections::HashMap;
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{Arc, Mutex, Weak};
use std::time::Duration;

use crate::admin::AdminState;
use crate::connmgr::Manager;
use crate::connmgr_net::manager_net_changed;
use crate::discover::Clock;
use crate::identity::PeerId;
use crate::lookup::{Lookup, renew_own_record};
use crate::netwatch::{
    NET_TICK, NetWatch, create_net_watch, interface_addrs, net_check, net_lost, net_settled,
    own_addr,
};
use crate::pool::local_conn;
use crate::rpc::{RpcConn, close_rpc, going_away, rpc_closed, rpc_done, rpc_relayed};

/// Something a part of the node does at once when the network changes.
pub type NetHook = Arc<dyn Fn() + Send + Sync>;
/// Takes each new connection of the node (for lost ones).
pub type NetConnHook = Arc<dyn Fn(&RpcConn) + Send + Sync>;

/// The parts of a node that a network change reaches; a missing one is switched off.
pub struct NetParts {
    pub mgr: Arc<Manager>,
    pub lookup: Arc<Lookup>,
    pub admin: Arc<AdminState>,
    /// clock in ms for the own record (the system clock or the one of `RunOptions`)
    pub now: Clock,
    /// makes the check of the reachability due at once and runs it (E1)
    pub reach: NetHook,
    /// publishes the own pkarr record in the background (only with `pkarr` in node.json)
    pub pkarr: Option<NetHook>,
    /// mDNS answers on (they read the interfaces with each answer)
    pub mdns: bool,
    /// the peers asked by mDNS without an answer, until when they are not asked again (VM22,
    /// only with `mdns.ask`); asked again at once after a change
    pub mdns_quiet: Option<Arc<Mutex<HashMap<PeerId, u64>>>>,
    /// wakes the reservations at relays (only with `relay.use`)
    pub relays: Option<NetHook>,
}

/// Acts on a network change; returns the parts it reached, in this order: `record`, `reach`,
/// `pkarr`, `mdns`, `relays`, then `keep` and `punch` of the connection manager. Needs a Tokio
/// runtime.
pub fn node_net_changed(p: &NetParts) -> Vec<String> {
    let mut done = vec!["record".to_string()];
    let _ = renew_own_record(&p.lookup, (p.now)());
    // public before may be private now: unknown until the new check, relays reserve meanwhile
    p.admin.reach.lock().unwrap().0 = crate::reach::REACH_UNKNOWN;
    (p.reach)();
    done.push("reach".into());
    if let Some(publish) = &p.pkarr {
        publish();
        done.push("pkarr".into());
    }
    if let Some(q) = &p.mdns_quiet {
        q.lock().unwrap().clear();
    }
    if p.mdns || p.mdns_quiet.is_some() {
        done.push("mdns".into());
    }
    // the manager before the relays: a woken relay finds its waiting time gone
    let mgr = manager_net_changed(&p.mgr);
    if let Some(wake) = &p.relays {
        wake();
        done.push("relays".into());
    }
    done.extend(mgr);
    done
}

/// Reads the addresses of the own interfaces; `None`: not readable.
type ReadFn = Arc<dyn Fn() -> Option<Vec<String>> + Send + Sync>;
/// Reports a network change the node acted on with the parts reached.
pub type OnNetChange = Arc<dyn Fn(Vec<String>) + Send + Sync>;

/// Does the machine still have this address?
pub type OwnAddrFn = Arc<dyn Fn(std::net::SocketAddr) -> bool + Send + Sync>;

/// Settings of `start_net_watch`; `interfaces`, `own_addr`, `tick` and `clock` for tests.
#[derive(Clone, Default)]
pub struct NetWatchOptions {
    /// the addresses of the own interfaces; default `interface_addrs`
    pub interfaces: Option<Arc<dyn Fn() -> Vec<String> + Send + Sync>>,
    /// default `own_addr` of `netwatch.rs` (NW2)
    pub own_addr: Option<OwnAddrFn>,
    /// how often it reads them; default `NET_TICK` (5 s)
    pub tick: Option<Duration>,
    /// clock in ms of the hold-off and of lost connections; default monotonic (CI13)
    pub clock: Option<Clock>,
    /// gets the parts reached of each change the node acted on
    pub on_change: Option<OnNetChange>,
}

struct NetShared {
    parts: NetParts,
    read: ReadFn,
    clock: Clock,
    on_change: Option<OnNetChange>,
    own_addr: OwnAddrFn,
    /// the watch and the open direct connections over the network
    state: Mutex<(NetWatch, Vec<RpcConn>)>,
    stopped: AtomicBool,
}

/// The running watch of a node: `net_watch_conn` takes each new connection (for lost ones),
/// `stop_net_watch` ends it.
pub struct NetWatcher {
    shared: Arc<NetShared>,
    task: tokio::task::AbortHandle,
}

/// Ends the connections over TCP from addresses that are gone (NW2). They count neither as open nor
/// as lost ones: the change is known already.
fn close_gone(s: &NetShared) {
    let gone: Vec<RpcConn> = {
        let mut own: HashMap<std::net::IpAddr, bool> = HashMap::new();
        let mut is_gone =
            |a: std::net::SocketAddr| !*own.entry(a.ip()).or_insert_with(|| (s.own_addr)(a));
        let mut g = s.state.lock().unwrap();
        g.1.extract_if(.., |c| c.local_addr.is_some_and(&mut is_gone))
            .collect()
    };
    for c in &gone {
        close_rpc(c);
    }
}

/// Reads the interfaces and acts on a change (`netwatch.rs`).
fn net_tick(s: &NetShared) {
    if s.stopped.load(Ordering::SeqCst) {
        return;
    }
    let read = (s.read)();
    let (settled, act) = {
        let mut g = s.state.lock().unwrap();
        // not readable: no change
        let list = read.unwrap_or_else(|| g.0.last.clone());
        let settled = net_settled(&g.0, &list);
        (settled, net_check(&mut g.0, &list, (s.clock)()))
    };
    if settled || act {
        close_gone(s);
    }
    if act {
        let done = node_net_changed(&s.parts);
        if let Some(f) = &s.on_change {
            f(done);
        }
    }
}

/// Reads the interfaces every 5 s and acts on a change (`netwatch.rs`); `o.on_change` gets
/// the parts reached. Needs a Tokio runtime.
pub fn start_net_watch(p: NetParts, o: NetWatchOptions) -> NetWatcher {
    let read: ReadFn = match o.interfaces {
        Some(f) => Arc::new(move || Some(f())),
        None => Arc::new(|| interface_addrs().ok()),
    };
    let first = read().unwrap_or_default();
    let shared = Arc::new(NetShared {
        parts: p,
        read,
        clock: o
            .clock
            .unwrap_or_else(|| Arc::new(crate::clock::monotonic_now)),
        on_change: o.on_change,
        own_addr: o.own_addr.unwrap_or_else(|| Arc::new(own_addr)),
        state: Mutex::new((create_net_watch(&first), Vec::new())),
        stopped: AtomicBool::new(false),
    });
    let (w, tick) = (Arc::downgrade(&shared), o.tick.unwrap_or(NET_TICK));
    let task = tokio::spawn(async move {
        loop {
            tokio::time::sleep(tick).await;
            let Some(s) = w.upgrade() else {
                return;
            };
            net_tick(&s);
        }
    })
    .abort_handle();
    NetWatcher { shared, task }
}

/// A new connection of the node: a direct one over the network (not local, not relayed) that
/// ends without `$goaway` sent or received may mean a network change. A second time without effect.
/// Needs a Tokio runtime.
pub fn net_watch_conn(w: &NetWatcher, c: &RpcConn) {
    watch_conn(&Arc::downgrade(&w.shared), c);
}

fn watch_conn(w: &Weak<NetShared>, c: &RpcConn) {
    let Some(s) = w.upgrade() else {
        return;
    };
    if local_conn(c) || rpc_relayed(c) || rpc_closed(c) {
        return;
    }
    {
        let mut g = s.state.lock().unwrap();
        if g.1.iter().any(|x| Arc::ptr_eq(x, c)) {
            return;
        }
        g.1.push(c.clone());
    }
    let (w, c) = (w.clone(), c.clone());
    tokio::spawn(async move {
        rpc_done(&c).await;
        let Some(s) = w.upgrade() else {
            return;
        };
        let lost = {
            let mut g = s.state.lock().unwrap();
            let Some(i) = g.1.iter().position(|x| Arc::ptr_eq(x, &c)) else {
                return; // closed by `close_gone`
            };
            g.1.swap_remove(i);
            if s.stopped.load(Ordering::SeqCst) || going_away(&c) {
                return;
            }
            let open = g.1.len();
            net_lost(&mut g.0, (s.clock)(), open)
        };
        if lost {
            net_tick(&s);
        }
    });
}

/// `net_watch_conn` as a function that holds the watch weakly (for the connection manager,
/// which the watch holds).
pub(crate) fn net_watch_hook(w: &NetWatcher) -> NetConnHook {
    let w = Arc::downgrade(&w.shared);
    Arc::new(move |c: &RpcConn| watch_conn(&w, c))
}

/// Ends the watch: no more reads, lost connections count no more.
pub fn stop_net_watch(w: &NetWatcher) {
    w.shared.stopped.store(true, Ordering::SeqCst);
    w.task.abort();
}
