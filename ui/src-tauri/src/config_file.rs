//! Changes in the `node.json` of a node on this computer (PLANUNG OF6, OF7): how it is reached
//! (`listen`, `ws`, `proxy`) and which peers it keeps connected (`connect.keep`). `admin.config.set`
//! leaves out all of these but `listen` on purpose (SPEC 11.4), and an address with `/tls/ws` needs
//! `ws.tls`, so the app changes them together in the file, checked like at the start of the node;
//! everything else in it stays. The node uses the new values after its next start.

use std::path::Path;

use alligator::admin_write::update_node_json;
use alligator::config::{check_node_config, keep_peer, load_node_config};
use alligator::identity::{PeerId, Profile, create_identity, parse_peer_id_text, peer_id_text};
use alligator::multiaddr::parse_multiaddr;
use alligator::nat::socket_multiaddr;
use alligator::ticket::{Ticket, ticket_text};
use alligator::websocket::ws_tls_server;
use serde_json::{Map, Value as J, json};

use crate::admin::{AppError, app_error};
use crate::runner::config_read;

/// What [`config_change`] may change.
const KEYS: [&str; 3] = ["listen", "ws", "proxy"];

fn read(path: &str) -> Result<Map<String, J>, AppError> {
    let invalid = |text: &str| app_error("nodeConfig", &[("text", text)]);
    match serde_json::from_str(&config_read(path)?) {
        Ok(J::Object(m)) => Ok(m),
        Ok(_) => Err(invalid("not an object")),
        Err(e) => Err(invalid(&e.to_string())),
    }
}

fn write(path: &str, f: impl FnOnce(&mut Map<String, J>)) -> Result<(), AppError> {
    update_node_json(Path::new(path.trim()), f)
        .map(|_| ())
        .map_err(|e| {
            let text = e.message.unwrap_or_default();
            app_error("nodeConfig", &[("text", &text)])
        })
}

/// A file inside the folder of the node relative to it, so that a copy of the folder still works.
fn relative(dir: &Path, file: &str) -> String {
    match Path::new(file).strip_prefix(dir) {
        Ok(p) if !p.as_os_str().is_empty() => p.to_string_lossy().replace('\\', "/"),
        _ => file.to_string(),
    }
}

/// Changes `listen`, `ws` and `proxy`; `null` takes a key out (its default). Returns the findings
/// `[{path, code, message}]`: with one the file stays as it is. Certificate and key are loaded as at
/// the start of the node.
pub fn config_change(path: &str, changes: Map<String, J>) -> Result<String, AppError> {
    if let Some(k) = changes.keys().find(|k| !KEYS.contains(&k.as_str())) {
        return Err(app_error("nodeConfig", &[("text", k)]));
    }
    let dir = Path::new(path.trim()).parent().unwrap_or(Path::new(""));
    let mut next = read(path)?;
    let mut changes = changes;
    if let Some(J::Object(tls)) = changes.get_mut("ws").and_then(|w| w.get_mut("tls")) {
        for v in tls.values_mut() {
            if let J::String(s) = v {
                *s = relative(dir, s.trim());
            }
        }
    }
    let apply = |m: &mut Map<String, J>| {
        for (k, v) in &changes {
            if v.is_null() {
                m.remove(k);
            } else {
                m.insert(k.clone(), v.clone());
            }
        }
    };
    apply(&mut next);
    let mut issues: Vec<J> = Vec::new();
    match check_node_config(&J::Object(next)) {
        Err(list) => issues.extend(
            list.iter()
                .map(|i| json!({"path": i.path, "code": i.code, "message": i.message})),
        ),
        Ok(c) => {
            if let Some(f) = c.ws.tls.filter(|_| changes.contains_key("ws"))
                && let Err(e) = ws_tls_server(dir.join(&f.cert), dir.join(&f.key))
            {
                issues.push(json!({"path": "ws.tls", "code": "format", "message": e}));
            }
        }
    }
    if issues.is_empty() {
        write(path, apply)?;
    }
    Ok(J::Array(issues).to_string())
}

/// The peers in `connect.keep` as peer IDs, tickets too: `{off, peers}`; `off`: the node dials
/// nobody by itself (`"connect": false`), so it cannot keep a peer.
pub fn kept_peers(path: &str) -> Result<String, AppError> {
    let m = read(path)?;
    let connect = m.get("connect");
    let list = connect.and_then(|c| c.get("keep")).and_then(J::as_array);
    let peers: Vec<String> = list
        .into_iter()
        .flatten()
        .filter_map(|e| keep_peer(e.as_str()?))
        .map(|p| peer_id_text(&p))
        .collect();
    Ok(json!({"off": connect == Some(&J::Bool(false)), "peers": peers}).to_string())
}

/// The peer with the address (`ip:port`, or a multiaddr) of a connection this node dialed, as a ticket;
/// without an address the peer ID, and the node has to find the peer (mDNS, records, other nodes).
fn keep_entry(peer: &PeerId, address: Option<&str>) -> String {
    let addr = address.and_then(|a| match a.parse::<std::net::SocketAddr>() {
        Ok(a) => Some(socket_multiaddr(&a)),
        Err(_) => parse_multiaddr(a).ok(),
    });
    addr.and_then(|a| {
        ticket_text(&Ticket {
            peer_id: peer.clone(),
            addrs: vec![a],
            static_ek: None,
        })
        .ok()
    })
    .unwrap_or_else(|| peer_id_text(peer))
}

/// Puts a peer into `connect.keep` or takes it out; returns the list like [`kept_peers`].
pub fn keep_set(
    path: &str,
    peer: &str,
    on: bool,
    address: Option<&str>,
) -> Result<String, AppError> {
    let id = parse_peer_id_text(peer.trim())
        .map_err(|_| app_error("nodeConfig", &[("text", "peer ID")]))?;
    if on {
        let own = load_node_config(Path::new(path.trim()))
            .map_err(|e| app_error("nodeConfig", &[("text", &e.to_string())]))?;
        let profile = match own.config.profile.as_str() {
            "classic" => Profile::Classic,
            _ => Profile::Pq,
        };
        if create_identity(&own.seed, profile).is_ok_and(|i| i.peer_id == id) {
            return Err(app_error("keepSelf", &[]));
        }
        if own.config.connect.is_none() {
            return Err(app_error("keepOff", &[]));
        }
    }
    write(path, |m| {
        // true or missing: everything on, like an object without entries
        let mut connect = match m.remove("connect") {
            Some(J::Object(c)) => c,
            Some(off @ J::Bool(false)) => {
                m.insert("connect".into(), off);
                return;
            }
            _ => Map::new(),
        };
        let mut keep = match connect.remove("keep") {
            Some(J::Array(l)) => l,
            _ => Vec::new(),
        };
        let is_it = |e: &J| e.as_str().and_then(keep_peer).as_ref() == Some(&id);
        if !on {
            keep.retain(|e| !is_it(e));
        } else if !keep.iter().any(is_it) {
            keep.push(keep_entry(&id, address).into());
        }
        if !keep.is_empty() {
            connect.insert("keep".into(), keep.into());
        }
        if !connect.is_empty() {
            m.insert("connect".into(), connect.into());
        }
    })?;
    kept_peers(path)
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::path::PathBuf;

    fn id(n: u8) -> String {
        let i = create_identity(&[n; 32], Profile::Classic).unwrap();
        peer_id_text(&i.peer_id)
    }

    /// A folder with a node (seed `11…`) and the given settings.
    fn node(name: &str, more: J) -> (PathBuf, String) {
        let dir = std::env::temp_dir().join(format!("alligator-ui-{name}-{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&dir);
        std::fs::create_dir_all(&dir).unwrap();
        std::fs::write(dir.join("node.seed"), "11".repeat(32)).unwrap();
        let mut c = json!({"v": 1, "seed": "node.seed", "appKey": "test", "profile": "classic", "mdns": false});
        for (k, v) in more.as_object().unwrap() {
            c[k] = v.clone();
        }
        let file = dir.join("node.json");
        std::fs::write(&file, c.to_string()).unwrap();
        (dir, file.display().to_string())
    }

    fn parsed(s: &str) -> J {
        serde_json::from_str(s).unwrap()
    }

    fn file(path: &str) -> J {
        parsed(&std::fs::read_to_string(path).unwrap())
    }

    #[test]
    fn reach_is_changed_and_checked_like_at_the_start() {
        let (dir, path) = node("reach", json!({"mode": "open"}));
        let change = |c: J| config_change(&path, c.as_object().unwrap().clone());
        let ws = json!({"origins": ["https://example.org"], "trustedProxies": ["127.0.0.1"], "tls": null});
        let ok =
            change(json!({"ws": ws, "proxy": false, "listen": ["/ip4/127.0.0.1/tcp/4101/ws"]}));
        assert_eq!(ok.unwrap(), "[]");
        let now = file(&path);
        assert_eq!(now["ws"], ws);
        assert_eq!(
            (&now["proxy"], &now["mode"]),
            (&json!(false), &json!("open"))
        );

        // a finding: nothing is written, also not the good part
        let bad = change(json!({"proxy": "http://proxy:3128", "ws": {"origins": ["example.org"]}}));
        assert_eq!(parsed(&bad.unwrap())[0]["path"], "ws.origins[0]");
        assert_eq!(file(&path), now);

        // a certificate that does not load, named in the finding
        let cert = dir.join("tls").join("cert.pem").display().to_string();
        let tls = json!({"ws": {"tls": {"cert": cert, "key": "key.pem"}}});
        let bad = parsed(&change(tls.clone()).unwrap());
        assert_eq!(bad[0]["path"], "ws.tls");
        assert!(bad[0]["message"].as_str().unwrap().contains("cert.pem"));
        // null: back to the default; only these keys
        assert_eq!(change(json!({"ws": null, "proxy": null})).unwrap(), "[]");
        let now = file(&path);
        assert!(now.get("ws").is_none() && now.get("proxy").is_none());
        assert_eq!(
            change(json!({"mode": "closed"})).unwrap_err().code,
            "nodeConfig"
        );
        let _ = std::fs::remove_dir_all(dir);
    }

    #[test]
    fn files_in_the_folder_of_the_node_stay_relative() {
        let dir = std::env::temp_dir().join("node");
        let inside = dir.join("tls").join("cert.pem").display().to_string();
        assert_eq!(relative(&dir, &inside), "tls/cert.pem");
        assert_eq!(relative(&dir, "tls/cert.pem"), "tls/cert.pem");
        let outside = std::env::temp_dir().join("cert.pem").display().to_string();
        assert_eq!(relative(&dir, &outside), outside);
    }

    #[test]
    fn peers_are_kept_and_let_go() {
        let (dir, path) = node("keep", json!({"connect": true}));
        let (a, b) = (id(0x22), id(0x33));
        let list = |s: String| parsed(&s)["peers"].clone();
        assert_eq!(
            parsed(&kept_peers(&path).unwrap()),
            json!({"off": false, "peers": []})
        );
        // with the address the node dialed: a ticket; shown as peer ID all the same
        let on = keep_set(&path, &a, true, Some("192.0.2.7:4100")).unwrap();
        assert_eq!(list(on), json!([a]));
        let entry = file(&path)["connect"]["keep"][0]
            .as_str()
            .unwrap()
            .to_string();
        assert!(entry.starts_with("alg1"));
        assert_eq!(alligator::config::keep_hints(&entry).len(), 1);
        // a multiaddr, as of a connection over QUIC
        let quic = "/ip4/192.0.2.7/udp/4100/quic-v1";
        let entry = keep_entry(&parse_peer_id_text(&a).unwrap(), Some(quic));
        assert_eq!(
            alligator::config::keep_hints(&entry),
            [parse_multiaddr(quic).unwrap()]
        );
        // twice is once; without a usable address the peer ID
        keep_set(&path, &a, true, None).unwrap();
        assert_eq!(
            list(keep_set(&path, &b, true, Some("relay")).unwrap()),
            json!([a, b])
        );
        assert_eq!(file(&path)["connect"]["keep"][1], json!(b));
        // the last one gone: no "connect" left, like before
        keep_set(&path, &a, false, None).unwrap();
        assert_eq!(list(keep_set(&path, &b, false, None).unwrap()), json!([]));
        assert!(file(&path).get("connect").is_none());
        // not the node itself, and not where it dials nobody
        assert_eq!(
            keep_set(&path, &id(0x11), true, None).unwrap_err().code,
            "keepSelf"
        );
        let (dir2, path2) = node("keep-off", json!({"connect": false}));
        assert_eq!(parsed(&kept_peers(&path2).unwrap())["off"], json!(true));
        assert_eq!(
            keep_set(&path2, &a, true, None).unwrap_err().code,
            "keepOff"
        );
        assert_eq!(file(&path2)["connect"], json!(false));
        // other parts of "connect" stay
        let (dir3, path3) = node("keep-part", json!({"connect": {"pkarr": false}}));
        keep_set(&path3, &a, true, None).unwrap();
        keep_set(&path3, &a, false, None).unwrap();
        assert_eq!(file(&path3)["connect"], json!({"pkarr": false}));
        for d in [dir, dir2, dir3] {
            let _ = std::fs::remove_dir_all(d);
        }
    }
}
