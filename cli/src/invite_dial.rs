//! How a stopped node reaches the node that invited it (PLANUNG 68.6, 4c.7): over the addresses of the
//! invitation, and in the local network if they lead nowhere.

use std::net::SocketAddr;
use std::sync::Arc;

use alligator::access::token_refs_of;
use alligator::discover::MDNS_ASK_TIMEOUT;
use alligator::hello::Hello;
use alligator::identity::PeerId;
use alligator::invites::InviteDial;
use alligator::mdns::{MdnsFindOptions, find_mdns, net_key};
use alligator::multiaddr::{DialOptions, connect_addrs_with};
use alligator::node::{NodeSetup, node_rpc_config};
use alligator::quic_node::own_quic_dialing;
use alligator::rpc::serve_rpc;

/// The search in the local network for a stopped node: the network key, and for tests where to ask
/// instead of the group.
#[derive(Clone)]
pub struct LanSearch {
    pub app_key: String,
    pub to: Option<SocketAddr>,
}

/// The addresses that answer in the local network for `peer`; empty if nobody does.
async fn search_lan(l: &LanSearch, peer: &PeerId) -> Vec<Vec<u8>> {
    let found = find_mdns(MdnsFindOptions {
        k_net: net_key(&l.app_key),
        peer: peer.clone(),
        to: l.to,
        timeout: MDNS_ASK_TIMEOUT,
        now_ms: None,
        found: None,
    });
    found.await.unwrap_or_default()
}

/// The node's own dialing for a stopped node: its identity, its tokens from `held/`, the
/// `proxy` from node.json and `quic`, whether it dials over QUIC (like a running node, PLANUNG
/// D4), serving nothing. If no address of the invitation leads to the inviting node, it searches in
/// the local network, but only with `lan` (PLANUNG 4c.7).
pub fn dialer(s: Arc<NodeSetup>, quic: bool, lan: Option<LanSearch>) -> InviteDial {
    Arc::new(move |peer: PeerId, addrs: Vec<Vec<u8>>| {
        let (s, lan) = (s.clone(), lan.clone());
        Box::pin(async move {
            let held = s.admin.lock().unwrap().held.clone();
            let hello = Hello {
                token_refs: token_refs_of(&held),
                ..Hello::default()
            };
            let cfg = alligator::HandshakeConfig {
                remote: Some(&peer),
                ..s.handshake
            };
            let opts = DialOptions {
                tokens: held,
                proxy: s.proxy.clone(),
                quic: quic.then(|| own_quic_dialing(s.handshake.seed)),
                ..DialOptions::default()
            };
            // the text and not `{:?}`: the library tells by it why a relay did not connect (12.3)
            let dial = async |addrs: &[Vec<u8>]| {
                let sc = connect_addrs_with(addrs, &cfg, &hello, &opts).await;
                sc.map_err(|e| e.to_string())
            };
            let sc = match (dial(&addrs).await, &lan) {
                (Err(e), Some(l)) => match search_lan(l, &peer).await {
                    near if near.is_empty() => Err(e),
                    // why the invitation led nowhere says more than why this address did
                    near => dial(&near).await.map_err(|_| e),
                },
                (r, _) => r,
            }?;
            Ok(serve_rpc(sc, None, node_rpc_config(&s)))
        })
    })
}

#[cfg(test)]
mod tests {
    use super::*;
    use alligator::config::load_node_config;
    use alligator::multiaddr::parse_multiaddr;
    use alligator::node::node_from_config;
    use alligator::run::{MdnsTest, RunOptions, RunningNode, run_node, stop_node};
    use std::path::{Path, PathBuf};

    /// The files of a node on 127.0.0.1 in the network `test`.
    fn files(dir: &Path, name: &str, seed: u8, mdns: bool) -> PathBuf {
        let dir = dir.join(name);
        std::fs::create_dir_all(&dir).unwrap();
        std::fs::write(dir.join("node.seed"), format!("{seed:02x}").repeat(32)).unwrap();
        let config = serde_json::json!({
            "v": 1, "seed": "node.seed", "appKey": "test", "profile": "classic", "local": false,
            "listen": ["/ip4/127.0.0.1/tcp/0"], "mdns": mdns,
        });
        std::fs::write(dir.join("node.json"), config.to_string()).unwrap();
        dir.join("node.json")
    }

    async fn running(node_json: &Path) -> RunningNode {
        let mdns_test = Some(MdnsTest {
            bind: Some("127.0.0.1:0".parse().unwrap()),
            ..Default::default()
        });
        let opts = RunOptions {
            mdns_test,
            ..Default::default()
        };
        run_node(node_json, opts).await.unwrap()
    }

    /// The inviting node has got another address since: only the search in the local network finds
    /// it, and only if the node may search (PLANUNG 4c.7).
    #[tokio::test]
    async fn finds_the_inviting_node_in_the_local_network() {
        let dir = std::env::temp_dir().join(format!("alligator-invite-lan-{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&dir);
        let n = running(&files(&dir, "host", 1, true)).await;
        let own = load_node_config(&files(&dir, "guest", 2, false)).unwrap();
        let setup = Arc::new(node_from_config(&own, 0).unwrap());
        // nobody listens there, the listener is only bound
        let old = std::net::UdpSocket::bind("127.0.0.1:0").unwrap();
        let old = format!("/ip4/127.0.0.1/tcp/{}", old.local_addr().unwrap().port());
        let old = vec![parse_multiaddr(&old).unwrap()];
        let search = |app_key: &str| {
            Some(LanSearch {
                app_key: app_key.into(),
                to: Some(([127, 0, 0, 1], n.mdns_port.unwrap()).into()),
            })
        };
        let dial = async |lan, addrs: &[Vec<u8>]| {
            let r = dialer(setup.clone(), false, lan)(n.peer_id.clone(), addrs.to_vec()).await;
            r.map(|c| c.peer.clone().unwrap())
        };
        assert_eq!(dial(search("test"), &old).await.unwrap(), n.peer_id);
        // an invitation without any address
        assert_eq!(dial(search("test"), &[]).await.unwrap(), n.peer_id);
        let without = dial(None, &old).await.unwrap_err();
        // in another network nobody answers: the reason stays the one of the old address
        assert_eq!(dial(search("other"), &old).await.unwrap_err(), without);
        stop_node(&n).await;
        let _ = std::fs::remove_dir_all(&dir);
    }
}
