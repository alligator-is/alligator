//! The own DHT of a node while its network key changes (SPEC 2.4, 2.6): one `DhtRun` per key, all on
//! the same UDP port. Before a switch the one of the new key starts with the servers of the old one
//! as start contacts; shortly after it the old one ends. Same behaviour as js/src/dht-switch.ts and
//! go/dht_switch.go.

use std::path::PathBuf;
use std::sync::{Arc, Mutex, OnceLock};
use std::time::Duration;

use tokio::task::AbortHandle;

use crate::dht_cache::DhtCached;
use crate::dht_run::{
    DhtRun, DhtRunOptions, close_dht_run, dht_contacts, dht_forget_peer, dht_known_peer,
    dht_run_cache, start_dht_run,
};
use crate::dht_service::{DhtService, dht_ended, lock, start_dht_beside};
use crate::dht_verify::{DhtVerifyKnown, dht_verify_known};
use crate::identity::PeerId;
use crate::mdns::NetKeys;

/// Takes a run that has just started for another network key.
pub type DhtStarted = Box<dyn Fn(&Arc<DhtRun>) + Send + Sync>;

/// The DHT of a running node; `close_node_dht` ends it.
pub struct NodeDht {
    /// One per network key, first the one of the key that applies; never empty.
    runs: Mutex<Vec<Arc<DhtRun>>>,
    /// The network keys under which the node takes part now, first the one that applies.
    k_nets: NetKeys,
    /// Path of `dht.cache`: only the first run writes it.
    cache: Option<PathBuf>,
    /// Starts where another key has none yet: the servers among the connected peers.
    pub started: OnceLock<DhtStarted>,
    timer: OnceLock<AbortHandle>,
}

/// The runs of the moment, first the one of the key that applies.
pub fn dht_runs(d: &NodeDht) -> Vec<Arc<DhtRun>> {
    d.runs.lock().unwrap().clone()
}

/// The run of the key that applies: for searches and for what the node says about itself.
pub fn active_dht(d: &NodeDht) -> Arc<DhtRun> {
    d.runs.lock().unwrap()[0].clone()
}

fn is_open(s: &Arc<DhtService>) -> bool {
    !lock(s).closed
}

/// The running services, for what counts under every key.
pub fn dht_services(d: &NodeDht) -> Vec<Arc<DhtService>> {
    let services = dht_runs(d).into_iter().map(|r| r.service.clone());
    services.filter(is_open).collect()
}

/// Starts the loop of a service whose key is the first of `k_nets`, and looks for a switch after
/// each `tick`. Inside a tokio runtime.
pub fn start_node_dht_runs(
    service: Arc<DhtService>,
    options: DhtRunOptions,
    k_nets: NetKeys,
    tick: Duration,
) -> Arc<NodeDht> {
    let d = Arc::new(NodeDht {
        cache: options.cache.clone(),
        runs: Mutex::new(vec![start_dht_run(service, options)]),
        k_nets,
        started: OnceLock::new(),
        timer: OnceLock::new(),
    });
    switch_dht(&d);
    let of = d.clone();
    let timer = tokio::spawn(async move {
        loop {
            tokio::time::sleep(tick).await;
            switch_dht(&of);
        }
    });
    let _ = d.timer.set(timer.abort_handle());
    d
}

/// Starts and ends runs so that there is one for each network key of now. Inside a tokio runtime.
pub fn switch_dht(d: &NodeDht) {
    let mut fresh = Vec::new();
    {
        let mut runs = d.runs.lock().unwrap();
        let active = runs[0].clone();
        if !is_open(&active.service) {
            return; // it stays closed: closing takes the lock too
        }
        let mut run_of = |k_net: Vec<u8>| {
            if let Some(r) = runs.iter().find(|r| r.service.options.k_net == k_net) {
                return Some(r.clone());
            }
            let service = start_dht_beside(&active.service, k_net).ok()?;
            let options = DhtRunOptions {
                cache: None,
                contacts: Some(dht_contacts(&active)),
                ..active.options.clone()
            };
            let r = start_dht_run(service, options);
            fresh.push(r.clone());
            Some(r)
        };
        let all: Vec<_> = (d.k_nets)().into_iter().filter_map(&mut run_of).collect();
        if all.is_empty() {
            return;
        }
        for r in runs
            .iter()
            .filter(|r| !all.iter().any(|x| Arc::ptr_eq(x, r)))
        {
            dht_run_cache(r, None);
            close_dht_run(r);
        }
        for (i, r) in all.iter().enumerate() {
            dht_run_cache(r, d.cache.clone().filter(|_| i == 0));
        }
        *runs = all;
    }
    if let Some(started) = d.started.get() {
        fresh.iter().for_each(started);
    }
}

/// Ends the DHT under every key. Calling it more than once does nothing.
pub fn close_node_dht(d: &NodeDht) {
    if let Some(timer) = d.timer.get() {
        timer.abort();
    }
    // under the lock: a switch that runs now ends first, and none starts anything later
    d.runs.lock().unwrap().iter().for_each(|r| close_dht_run(r));
}

/// Is the port free after `close_node_dht`?
pub(crate) fn node_dht_ended(d: &NodeDht) -> bool {
    dht_runs(d).iter().all(|r| dht_ended(&r.service))
}

/// Where a peer is kept as a server, and its checks, under whatever key (13.4).
pub fn node_dht_peer(d: &NodeDht, peer: &PeerId) -> (Option<DhtCached>, Option<DhtVerifyKnown>) {
    let runs = dht_runs(d);
    let contact = runs.iter().find_map(|r| dht_known_peer(r, peer));
    let checks = runs.iter().find_map(|r| dht_verify_known(&r.service, peer));
    (contact, checks)
}

/// Forgets a peer under every key (13.4); true if there was any of it.
pub fn node_dht_forget(d: &NodeDht, peer: &PeerId) -> bool {
    let runs = dht_runs(d);
    let gone = runs.iter().map(|r| dht_forget_peer(r, peer));
    gone.fold(false, |any, one| any | one)
}
