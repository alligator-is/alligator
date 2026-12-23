//! Own programs as engines (PLANUNG PN14): a service from `alligator new`, or any program that
//! calls `run_node`, does not print the start line of an engine. Whether it runs, its node says
//! itself over the local transport (SPEC 11.1).

use std::path::Path;
use std::time::Duration;

use alligator::admin_client::{AdminAddr, connect_admin, local_target};
use alligator::config::load_node_config;
use alligator::engine::Started;
use alligator::rpc::{close_rpc, remote_manifest};

/// Prefixes of the methods every node brings along (SPEC 7.1).
const BUILT_IN: [&str; 3] = ["$", "admin.", "node."];

/// `/ip4/127.0.0.1/tcp/4100` as `127.0.0.1:4100`; `None` for other transports and for port 0,
/// which only the node knows.
fn host_port(listen: &str) -> Option<String> {
    let parts: Vec<&str> = listen.split('/').collect();
    match parts.as_slice() {
        ["", "ip4", host, "tcp", port] if *port != "0" => Some(format!("{host}:{port}")),
        ["", "ip6", host, "tcp", port] if *port != "0" => Some(format!("[{host}]:{port}")),
        _ => None,
    }
}

/// What the node of this `node.json` says about itself, if it answers within `max`.
pub async fn answering_node(node_json: &Path, max: Duration) -> Option<Started> {
    let target = local_target(node_json).ok()??;
    let AdminAddr::Local(local) = target.addr.clone() else {
        return None;
    };
    let ask = async {
        let mut seed = [0u8; 32];
        getrandom::fill(&mut seed).ok()?;
        let conn = connect_admin(&target, &seed, vec![]).await.ok()?;
        let methods = remote_manifest(&conn).await.ok();
        close_rpc(&conn);
        Some(methods?.iter().filter(|m| !built_in(&m.name)).count())
    };
    let methods = tokio::time::timeout(max, ask).await.ok()??;
    let config = load_node_config(node_json).ok()?.config;
    Some(Started {
        peer: target.peer,
        addresses: config.listen.iter().filter_map(|l| host_port(l)).collect(),
        local: Some(local),
        methods,
        ..Started::default()
    })
}

fn built_in(name: &str) -> bool {
    BUILT_IN.iter().any(|p| name.starts_with(p))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn listen_addresses_as_host_and_port() {
        for (l, want) in [
            ("/ip4/127.0.0.1/tcp/4100", Some("127.0.0.1:4100")),
            ("/ip6/::1/tcp/4100", Some("[::1]:4100")),
            ("/ip4/127.0.0.1/tcp/0", None),
            ("/ip4/127.0.0.1/tcp/4101/ws", None),
        ] {
            assert_eq!(host_port(l).as_deref(), want, "{l}");
        }
    }
}
