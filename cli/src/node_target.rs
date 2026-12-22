//! Target of `alligator node …` (local or over the network), remembered in
//! `admin.target.json`, and the connection to it with the own identity (`admin.seed`).

use alligator::admin_client::{
    AdminAddr, AdminTarget, ConnectError, connect_admin_with, parse_network_addr,
};
use alligator::authorizer::TokenBundle;
use alligator::config::load_node_config;
use alligator::identity::{Profile, create_identity, parse_peer_id_text, peer_id_text};
use alligator::local::config_local_path;
use alligator::multiaddr::parse_multiaddr;
use alligator::roots::parse_token_text;
use alligator::rpc::RpcConn;
use serde_json::Value as J;

use crate::args::{Args, many, one};
use crate::i18n::{R, fail, msg, text};
use crate::p;
use crate::ticket::{profile_name, profile_of};
use crate::{Io, from_hex, to_hex};

const DEFAULT_IDENTITY: &str = "admin.seed";
pub(crate) const DEFAULT_TARGET: &str = "admin.target.json";

/// Remembered target (admin.target.json). Paths relative to the working directory as given.
#[derive(Clone, Debug)]
pub enum Target {
    Local {
        node: String,
        path: String,
        peer: String,
        app_key: String,
        profile: Profile,
    },
    Network {
        peer: String,
        addr: String,
        tokens: Vec<String>,
        app_key: String,
        profile: Profile,
    },
}

pub(crate) fn target_json(t: &Target) -> String {
    let s = |x: &str| J::String(x.to_string());
    let fields: Vec<(&str, J)> = match t {
        Target::Local {
            node,
            path,
            peer,
            app_key,
            profile,
        } => vec![
            ("kind", s("local")),
            ("node", s(node)),
            ("path", s(path)),
            ("peer", s(peer)),
            ("appKey", s(app_key)),
            ("profile", s(profile_name(*profile))),
        ],
        Target::Network {
            peer,
            addr,
            tokens,
            app_key,
            profile,
        } => vec![
            ("kind", s("network")),
            ("peer", s(peer)),
            ("addr", s(addr)),
            ("tokens", J::Array(tokens.iter().map(|x| s(x)).collect())),
            ("appKey", s(app_key)),
            ("profile", s(profile_name(*profile))),
        ],
    };
    let body: Vec<String> = fields
        .iter()
        .map(|(k, v)| {
            let v = match v {
                J::Array(a) if !a.is_empty() => format!(
                    "[\n{}\n\t]",
                    a.iter()
                        .map(|x| format!("\t\t{x}"))
                        .collect::<Vec<_>>()
                        .join(",\n")
                ),
                _ => v.to_string(),
            };
            format!("\t\"{k}\": {v}")
        })
        .collect();
    format!("{{\n{}\n}}\n", body.join(",\n"))
}

pub(crate) fn target_from_json(s: &str) -> Option<Target> {
    let j: J = serde_json::from_str(s).ok()?;
    let g = |k: &str| j.get(k).and_then(|v| v.as_str()).map(str::to_string);
    let profile = profile_of(&g("profile")?);
    match g("kind")?.as_str() {
        "local" => Some(Target::Local {
            node: g("node")?,
            path: g("path")?,
            peer: g("peer")?,
            app_key: g("appKey")?,
            profile,
        }),
        "network" => Some(Target::Network {
            peer: g("peer")?,
            addr: g("addr")?,
            tokens: j
                .get("tokens")?
                .as_array()?
                .iter()
                .map(|v| v.as_str().map(str::to_string))
                .collect::<Option<_>>()?,
            app_key: g("appKey")?,
            profile,
        }),
        _ => None,
    }
}

/// The admin's own identity (seed in `admin.seed`, 0600); `create` creates it.
pub(crate) fn identity_seed(a: &Args, io: &mut Io, create: bool) -> R<[u8; 32]> {
    let path = io.path(&one(a, "identity")?.unwrap_or(DEFAULT_IDENTITY.into()));
    if !path.exists() {
        if !create {
            return Err(fail("identityMissing", p!("path" => path.display())));
        }
        crate::write_new(
            &path,
            format!("{}\n", to_hex(&io.random(32))).as_bytes(),
            true,
        )?;
        io.err(&msg(
            io.lang,
            "identityCreated",
            &p!("path" => path.display()),
        ));
    }
    let s = std::fs::read_to_string(&path).map_err(text)?;
    from_hex(s.trim())
        .and_then(|b| <[u8; 32]>::try_from(b).ok())
        .ok_or_else(|| fail("noSeed", p!("path" => path.display())))
}

/// Target from the options; `None` if none are given.
pub(crate) fn target_from_args(a: &Args, io: &Io) -> R<Option<Target>> {
    if let Some(node) = one(a, "node")? {
        return local_target(node, a, io).map(Some);
    }
    network_target(a)
}

/// Local target from a node.json (named pipe or Unix socket, without token).
pub(crate) fn local_target(node: String, a: &Args, io: &Io) -> R<Target> {
    {
        let file = io.path(&node);
        let n = load_node_config(&file).map_err(text)?;
        let profile = profile_of(&n.config.profile);
        let peer = create_identity(&n.seed, profile).map_err(text)?.peer_id;
        let dir = file.parent().map(|d| d.to_path_buf()).unwrap_or_default();
        let path = match one(a, "local")? {
            Some(p) => p,
            None => config_local_path(&n.config.local, &peer, &dir)
                .map_err(text)?
                .ok_or_else(|| fail("localOff", p!("node" => node)))?,
        };
        Ok(Target::Local {
            node,
            path,
            peer: peer_id_text(&peer),
            app_key: n.config.app_key.clone(),
            profile,
        })
    }
}

/// Network target from `--peer`, `--addr`, `--token` and `--app-key`; `None` without `--peer`.
pub(crate) fn network_target(a: &Args) -> R<Option<Target>> {
    let Some(peer) = one(a, "peer")? else {
        return Ok(None);
    };
    let addr = one(a, "addr")?;
    let tokens = many(a, "token");
    let Some(addr) = addr.filter(|_| !tokens.is_empty()) else {
        return Err(fail("networkArgs", p!()));
    };
    if addr.starts_with('/') {
        // report early
        for m in addr.split(',') {
            parse_multiaddr(m).map_err(text)?;
        }
    }
    let app_key = one(a, "app-key")?.ok_or_else(|| fail("appKeyMissing", p!()))?;
    let profile = match one(a, "profile")?.as_deref() {
        None | Some("pq") => Profile::Pq,
        Some("classic") => Profile::Classic,
        Some(_) => return Err(fail("profileArg", p!())),
    };
    parse_peer_id_text(&peer).map_err(text)?;
    Ok(Some(Target::Network {
        peer,
        addr,
        tokens,
        app_key,
        profile,
    }))
}

pub(crate) fn target(a: &Args, io: &Io) -> R<Target> {
    if let Some(t) = target_from_args(a, io)? {
        return Ok(t);
    }
    let path = io.path(&one(a, "target")?.unwrap_or(DEFAULT_TARGET.into()));
    let s = std::fs::read_to_string(&path).map_err(|_| fail("noTarget", p!()))?;
    target_from_json(&s).ok_or_else(|| fail("noTarget", p!()))
}

fn host_port(s: &str) -> R<(String, u16)> {
    alligator::admin_client::host_port(s).ok_or_else(|| fail("addressUnreadable", p!("s" => s)))
}

/// Connection to the target with the own identity (`admin.seed`), so that the audit log
/// recognizes the admin (SPEC 11). Locally it also works without: then with a throwaway
/// identity.
pub(crate) async fn open(t: &Target, a: &Args, io: &mut Io) -> R<RpcConn> {
    open_with(t, a, io, None).await
}

/// Like `open`, with `access` (roots of the caller) for the connection (PLANUNG GZ12).
pub(crate) async fn open_with(
    t: &Target,
    a: &Args,
    io: &mut Io,
    access: Option<std::sync::Arc<alligator::access::Access>>,
) -> R<RpcConn> {
    let (seed, tokens): ([u8; 32], Vec<TokenBundle>) = match t {
        Target::Local { .. } => {
            let own = io.path(&one(a, "identity")?.unwrap_or(DEFAULT_IDENTITY.into()));
            let seed = if own.exists() {
                identity_seed(a, io, false)?
            } else {
                io.random(32).try_into().expect("32 bytes")
            };
            (seed, vec![])
        }
        Target::Network { tokens, .. } => {
            let seed = identity_seed(a, io, false)?;
            let mut out = Vec::new();
            for f in tokens {
                let s = std::fs::read_to_string(io.path(f)).map_err(text)?;
                out.push(parse_token_text(&s).ok_or_else(|| text("invalid token file"))?);
            }
            (seed, out)
        }
    };
    let (target, to) = match t {
        Target::Local {
            path,
            peer,
            app_key,
            profile,
            ..
        } => (
            AdminTarget {
                addr: AdminAddr::Local(path.clone()),
                peer: peer.clone(),
                app_key: app_key.clone(),
                profile: *profile,
            },
            path.clone(),
        ),
        Target::Network {
            peer,
            addr,
            app_key,
            profile,
            ..
        } => {
            let a = if addr.starts_with('/') {
                parse_network_addr(addr).map_err(|e| match e {
                    ConnectError::Address(x) | ConnectError::Failed(x) => text(x),
                })?
            } else {
                let (h, p) = host_port(addr)?;
                AdminAddr::HostPort(h, p)
            };
            (
                AdminTarget {
                    addr: a,
                    peer: peer.clone(),
                    app_key: app_key.clone(),
                    profile: *profile,
                },
                addr.clone(),
            )
        }
    };
    connect_admin_with(&target, &seed, tokens, access)
        .await
        .map_err(|e| match e {
            ConnectError::Address(x) => text(x),
            ConnectError::Failed(x) => fail("connectFailed", p!("to" => to, "text" => x)),
        })
}
