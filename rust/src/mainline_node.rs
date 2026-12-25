//! The Mainline DHT of a running node (SPEC 2.5, 11.4, PLANUNG DH21, DH24): what `"mainline"` in
//! node.json means for the client in `mainline_service` and the loop in `mainline_run`. Part of
//! `run`. Same rules as `js/src/mainline-node.ts` and `go/mainline_node.go`.

use std::net::IpAddr;
use std::path::Path;
use std::sync::Arc;
use std::time::Duration;

use crate::config::{NodeConfigFile, check_node_config};
use crate::config_mainline::MAINLINE_BOOTSTRAP;
use crate::dial_limits::Random;
use crate::discover::Clock;
use crate::identity::{Identity, PeerId, create_identity};
use crate::lookup::{SCOPE_PUBLIC, addr_scope};
use crate::mainline_lookup::mainline_lookup;
use crate::mainline_run::{
    MainlineRun, MainlineRunOptions, MainlineRunStatus, mainline_run_status, start_mainline_run,
};
use crate::mainline_service::{MainlineServiceOptions, start_mainline};
use crate::mdns::NetKeys;
use crate::run::RunningNode;

/// Name of the file with the last contacts, next to node.json.
pub const MAINLINE_CACHE_FILE: &str = "mainline.cache";

/// Tests of Mainline in a node: other times than `DHT_TICK` and `MAINLINE_TIMEOUT`, another clock
/// for its waiting times (ms, never set back).
#[derive(Clone, Default)]
pub struct MainlineTest {
    pub tick: Option<Duration>,
    pub timeout: Option<Duration>,
    pub clock: Option<Clock>,
}

/// State for `admin.status` and `node_mainline_status`.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub struct MainlineStatus {
    pub run: MainlineRunStatus,
    /// `appKey` is short enough to guess (`is_weak_app_key`).
    pub weak_key: bool,
}

/// Is the `appKey` that applies short enough to guess (`is_weak_app_key`)?
pub type WeakKey = Arc<dyn Fn() -> bool + Send + Sync>;

/// Mainline in a node with what it shows about the settings.
pub struct NodeMainline {
    pub run: Arc<MainlineRun>,
    pub weak_key: WeakKey,
}

pub(crate) fn mainline_status(m: &NodeMainline) -> MainlineStatus {
    MainlineStatus {
        run: mainline_run_status(&m.run),
        weak_key: (m.weak_key)(),
    }
}

/// What `start_node_mainline` needs from the node besides its configuration.
pub(crate) struct NodeMainlineOptions<'a> {
    /// Path of node.json.
    pub path: &'a Path,
    /// The addresses of the own record.
    pub announce: Arc<dyn Fn() -> Vec<Vec<u8>> + Send + Sync>,
    /// The network keys under which it publishes, first the one that applies.
    pub k_nets: NetKeys,
    pub weak_key: WeakKey,
    pub now: Option<Clock>,
    pub random: Random,
    pub test: MainlineTest,
}

/// Starts Mainline for the node: `ips` are those of all its listeners, also of WebSocket,
/// `announce` the addresses of its record; only public ones go out. `None` with
/// `"mainline": false`: then there is no UDP socket and no name is looked up.
pub(crate) fn start_node_mainline(
    c: &NodeConfigFile,
    identity: &Identity,
    ips: &[IpAddr],
    o: NodeMainlineOptions,
) -> Result<Option<Arc<NodeMainline>>, String> {
    let m = &c.mainline;
    if !m.on {
        return Ok(None);
    }
    let own = create_identity(&identity.seed, identity.profile).map_err(|e| e.to_string())?;
    let service = start_mainline(MainlineServiceOptions {
        ips: ips.to_vec(),
        port: m.port.unwrap_or(0),
        now: o.now,
        clock: o.test.clock,
        timeout: o.test.timeout,
    })?;
    let (announce, loopback) = (o.announce, service.loopback);
    let options = MainlineRunOptions {
        identity: own,
        k_nets: o.k_nets,
        addrs: Arc::new(move || own_addrs(announce(), loopback)),
        bootstrap: m.bootstrap.clone(),
        cache: Some(o.path.with_file_name(MAINLINE_CACHE_FILE)),
        tick: o.test.tick,
        random: o.random,
    };
    Ok(Some(Arc::new(NodeMainline {
        run: start_mainline_run(service, options),
        weak_key: o.weak_key,
    })))
}

/// What goes out of the own record: public addresses, also through a relay; on loopback all of
/// them.
fn own_addrs(mut announce: Vec<Vec<u8>>, loopback: bool) -> Vec<Vec<u8>> {
    announce.retain(|a| loopback || addr_scope(a) == SCOPE_PUBLIC);
    announce
}

/// For the drivers of the tests, before they start the node.json at `path`: an error if
/// `"mainline"` is on with one of the public start contacts, so that no test ever sends a packet
/// to the real network. It reads only the settings, as the seed may not exist yet; whatever else
/// is wrong the start says.
pub fn mainline_test_only(path: &Path) -> Result<(), String> {
    let text = std::fs::read_to_string(path).map_err(|e| e.to_string())?;
    let raw = serde_json::from_str(&text).map_err(|e| e.to_string())?;
    let Ok(c) = check_node_config(&raw) else {
        return Ok(());
    };
    let public = |b: &String| MAINLINE_BOOTSTRAP.contains(&b.as_str());
    if c.mainline.on && c.mainline.bootstrap.iter().any(public) {
        return Err("tests with \"mainline\" need their own \"bootstrap\"".into());
    }
    Ok(())
}

/// Looks for the addresses of `peer` in the Mainline DHT (2.5) and nowhere else, at most 15 s;
/// `None`: not found. They come from others: whoever uses them drops those that do not belong into
/// a public network. Fails if `"mainline"` is off in node.json. To connect you do not need it:
/// `node_connect` asks there by itself.
pub async fn node_mainline_lookup(
    n: &RunningNode,
    peer: &PeerId,
) -> Result<Option<Vec<Vec<u8>>>, String> {
    let m = (n.mainline.as_ref()).ok_or("\"mainline\" is off in node.json")?;
    let k_nets = (m.run.options.k_nets)(); // the first applies
    let k_net = k_nets.first().ok_or("no network key")?;
    Ok(mainline_lookup(&m.run.service, k_net, peer, None).await)
}

/// State of the Mainline DHT as in `admin.status` (2.5); `None`: `"mainline"` is off in node.json.
pub fn node_mainline_status(n: &RunningNode) -> Option<MainlineStatus> {
    n.mainline.as_deref().map(mainline_status)
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::multiaddr::{multiaddr_text, parse_multiaddr};

    #[test]
    fn only_public_addresses_go_out() {
        let all = [
            "/ip4/203.0.113.5/tcp/4100",
            "/ip4/192.168.1.5/tcp/4100",
            "/ip6/2001:db8::5/tcp/4100",
            "/ip4/127.0.0.1/tcp/1",
        ];
        let of = |loopback| -> Vec<String> {
            let own = all.map(|a| parse_multiaddr(a).unwrap()).to_vec();
            let own = own_addrs(own, loopback);
            own.iter().map(|a| multiaddr_text(a).unwrap()).collect()
        };
        assert_eq!(of(false), [all[0], all[2]]);
        assert_eq!(of(true), all);
    }
}
