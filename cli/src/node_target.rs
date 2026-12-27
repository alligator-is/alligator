//! Target of `alligator node …` (local or over the network), remembered in
//! `admin.target.json`, and the connection to it with the own identity (`admin.seed`).

use std::path::PathBuf;

use alligator::admin_client::{
    AdminAddr, AdminTarget, ConnectError, connect_admin_with, not_running_text, parse_network_addr,
};
use alligator::authorizer::TokenBundle;
use alligator::config::{LoadedNode, load_node_config};
use alligator::identity::{
    PeerId, Profile, create_identity, parse_peer_id_text, peer_id_profile, peer_id_text,
};
use alligator::invite::{INVITE_LINK_PREFIX, INVITE_PREFIX};
use alligator::invites::held_for_in;
use alligator::key_share::learn_keys;
use alligator::local::{config_local_path, socket_path_too_long};
use alligator::multiaddr::{multiaddr_text, parse_multiaddr};
use alligator::node::{held_dir, load_held, write_private};
use alligator::renewals::{KeyRing, create_key_ring, decode_key_ring, encode_key_ring, ring_at};
use alligator::roots::parse_token_text;
use alligator::rpc::RpcConn;
use alligator::text::{lower_text, trim_text};
use alligator::ticket::{TICKET_PREFIX, parse_ticket};
use alligator::transport::TransportError;
use serde_json::Value as J;

use crate::app_key::app_key_arg;
use crate::args::{Args, many, one};
use crate::i18n::{Fail, R, fail, msg, text};
use crate::known_keys::{has_key, load_key, save_key};
use crate::p;
use crate::ticket::{profile_name, profile_of};
use crate::{Io, from_hex, to_hex};

const DEFAULT_IDENTITY: &str = "admin.seed";
pub(crate) const DEFAULT_TARGET: &str = "admin.target.json";
/// The node in the working directory: the target when no other is given (PLANUNG BA2).
pub(crate) const DEFAULT_NODE: &str = "node.json";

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
        /// Static key from a ticket made with `--static-ek`; `admin.keys.json` remembers it.
        static_ek: Option<Vec<u8>>,
        /// What this node has said about its network key (2.6): `app_key` with the renewals.
        renewals: Option<String>,
        /// The file this target is remembered in.
        file: Option<PathBuf>,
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
            renewals,
            ..
        } => {
            let mut v = vec![
                ("kind", s("network")),
                ("peer", s(peer)),
                ("addr", s(addr)),
                ("tokens", J::Array(tokens.iter().map(|x| s(x)).collect())),
                ("appKey", s(app_key)),
                ("profile", s(profile_name(*profile))),
            ];
            v.extend(renewals.iter().map(|x| ("renewals", s(x))));
            v
        }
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
            static_ek: None,
            renewals: g("renewals"),
            file: None,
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
    network_target(a, io)
}

/// What `--peer` names; addresses (as multiaddrs) and static key only from a ticket.
pub(crate) struct PeerArg {
    pub id: PeerId,
    pub addrs: Vec<String>,
    pub static_ek: Option<Vec<u8>>,
}

/// A peer as text (`b…`), as a ticket (`alg1…`) or a file with one of them (PLANUNG BA2).
pub(crate) fn peer_arg(s: &str, io: &Io) -> R<PeerArg> {
    let p = io.path(s);
    let v = if !s.is_empty() && p.is_file() {
        trim_text(&std::fs::read_to_string(&p).map_err(text)?).to_string()
    } else {
        trim_text(s).to_string()
    };
    if lower_text(&v).starts_with(TICKET_PREFIX) {
        let t = parse_ticket(&v).map_err(|_| fail("ticketInvalid", p!()))?;
        let addrs = t
            .addrs
            .iter()
            .map(|m| multiaddr_text(m).map_err(text))
            .collect::<R<_>>()?;
        return Ok(PeerArg {
            id: t.peer_id,
            addrs,
            static_ek: t.static_ek,
        });
    }
    parse_peer_id_text(&v)
        .map(|id| PeerArg {
            id,
            addrs: Vec::new(),
            static_ek: None,
        })
        .map_err(|_| {
            if meant_as_peer_id(&v) {
                peer_invalid(&v)
            } else {
                fail("peerUnreadable", p!("s" => s))
            }
        })
}

/// Whether a text that is no peer ID was meant as one: `b` and only letters and digits, too
/// long for a name.
fn meant_as_peer_id(s: &str) -> bool {
    s.len() >= 20 && s.starts_with(['b', 'B']) && s.bytes().all(|b| b.is_ascii_alphanumeric())
}

/// Error for a peer ID that cannot be read; only its beginning is shown.
pub(crate) fn peer_invalid(s: &str) -> Fail {
    let head: String = s.chars().take(16).collect();
    fail("peerInvalid", p!("s" => format!("{head}…")))
}

/// A target without an option (`node connect x`, `types x`) as the option it stands for: a
/// node.json or folder is `--node`, a ticket or peer ID `--peer`.
pub(crate) fn take_target(a: &Args, io: &Io) -> R<Args> {
    let mut a = a.clone();
    let x = match a.positional.as_slice() {
        [] => return Ok(a),
        [x] => x.clone(),
        _ => return Err(fail("targetMissing", p!())),
    };
    if one(&a, "node")?.is_some() || one(&a, "peer")?.is_some() {
        return Err(fail("targetTwice", p!("x" => x)));
    }
    if [INVITE_PREFIX, INVITE_LINK_PREFIX]
        .iter()
        .any(|p| x.starts_with(p))
    {
        return Err(fail("targetInvite", p!()));
    }
    let local = x.ends_with(".json") || io.path(&x).is_dir();
    let name = if local { "node" } else { "peer" };
    a.positional.clear();
    a.options.push((name.into(), x));
    Ok(a)
}

/// Local target from a node.json (named pipe or Unix socket, without token); a folder means
/// its node.json.
pub(crate) fn local_target(node: String, a: &Args, io: &Io) -> R<Target> {
    {
        let node = if io.path(&node).is_dir() {
            format!("{}/{DEFAULT_NODE}", node.trim_end_matches(['/', '\\']))
        } else {
            node
        };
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
            app_key: active_key(&n, io),
            profile,
        })
    }
}

/// Network target from `--peer` (peer ID or ticket), `--addr` (not needed with a ticket that
/// has addresses), `--token` and `--app-key`; `None` without `--peer`. The profile follows
/// from the peer ID unless `--profile` is given.
pub(crate) fn network_target(a: &Args, io: &Io) -> R<Option<Target>> {
    let Some(given) = one(a, "peer")? else {
        return Ok(None);
    };
    let PeerArg {
        id,
        addrs: from_ticket,
        static_ek,
    } = peer_arg(&given, io)?;
    let addr = one(a, "addr")?.or_else(|| (!from_ticket.is_empty()).then(|| from_ticket.join(",")));
    let tokens = many(a, "token");
    let node = as_node(a, io)?;
    // with --as the node's held tokens count instead of --token (PLANUNG BA8)
    let Some(addr) = addr.filter(|_| !tokens.is_empty() || node.is_some()) else {
        return Err(fail("networkArgs", p!()));
    };
    if addr.starts_with('/') {
        // report early
        for m in addr.split(',') {
            parse_multiaddr(m).map_err(text)?;
        }
    }
    let app_key = match (app_key_arg(a, io)?, &node) {
        (Some(k), _) => k,
        (None, Some(n)) => active_key(n, io),
        (None, None) => return Err(fail("appKeyMissing", p!())),
    };
    let profile = match one(a, "profile")?.as_deref() {
        None => peer_id_profile(&id),
        Some("pq") => Profile::Pq,
        Some("classic") => Profile::Classic,
        Some(_) => return Err(fail("profileArg", p!())),
    };
    Ok(Some(Target::Network {
        peer: peer_id_text(&id),
        addr,
        tokens,
        app_key,
        profile,
        static_ek,
        renewals: None,
        file: None,
    }))
}

/// The network key that applies at the moment: `appKey`, or what `renewals.key` makes of it (2.6).
fn active_key(n: &LoadedNode, io: &Io) -> String {
    ring_at(&n.ring, io.now_ms().max(0) as u64).active
}

/// The node of `--as <node.json|folder>` (PLANUNG BA8): over the network the command calls
/// with its identity and its held tokens (`held/`, those for the target first, like the node
/// itself), e.g. as an invited node; `None` without `--as`.
fn as_node(a: &Args, io: &Io) -> R<Option<LoadedNode>> {
    let Some(given) = one(a, "as")? else {
        return Ok(None);
    };
    let file = if io.path(&given).is_dir() {
        io.path(&given).join(DEFAULT_NODE)
    } else {
        io.path(&given)
    };
    load_node_config(&file).map(Some).map_err(text)
}

/// The target from the options, else the remembered one (`--target`, `admin.target.json`);
/// `None` if neither is given.
pub(crate) fn given_target(a: &Args, io: &Io) -> R<Option<Target>> {
    if let Some(t) = target_from_args(a, io)? {
        return Ok(Some(t));
    }
    let given = one(a, "target")?;
    let path = io.path(given.as_deref().unwrap_or(DEFAULT_TARGET));
    match std::fs::read_to_string(&path) {
        Ok(s) => {
            let mut t = target_from_json(&s)
                .ok_or_else(|| fail("targetUnreadable", p!("path" => path.display())))?;
            match &mut t {
                // the node on this computer may have another key by now
                Target::Local { node, app_key, .. } => {
                    if let Ok(n) = load_node_config(&io.path(node)) {
                        *app_key = active_key(&n, io);
                    }
                }
                Target::Network { file, .. } => *file = Some(path),
            }
            Ok(Some(t))
        }
        Err(_) if given.is_none() => Ok(None),
        Err(_) => Err(fail("noTarget", p!())),
    }
}

/// The target: the given or remembered one, else the node.json in the working directory
/// (PLANUNG BA2).
pub(crate) fn target(a: &Args, io: &Io) -> R<Target> {
    match given_target(a, io)? {
        Some(t) => Ok(t),
        None if io.path(DEFAULT_NODE).is_file() => local_target(DEFAULT_NODE.into(), a, io),
        None => Err(fail("noTarget", p!())),
    }
}

/// The renewals of the network key that this target has told; none for a node on this computer,
/// whose key was just read.
fn ring_of(t: &Target) -> KeyRing {
    let (Target::Local { app_key, .. } | Target::Network { app_key, .. }) = t;
    let known = match t {
        Target::Network { renewals, .. } => renewals.as_deref().and_then(from_hex),
        Target::Local { .. } => None,
    };
    known
        .and_then(|b| decode_key_ring(&b, app_key).ok())
        .unwrap_or_else(|| create_key_ring(app_key))
}

/// The network key with which to call this target now (2.6).
pub(crate) fn key_now(t: &Target, io: &Io) -> String {
    ring_at(&ring_of(t), io.now_ms().max(0) as u64).active
}

/// Takes over what a node over the network says about its key: it applies only to this target.
/// If that fails, the call itself still works, and the next command asks again.
pub(crate) async fn learn(t: &mut Target, c: &RpcConn, io: &Io) -> bool {
    let mut ring = ring_of(t);
    let Target::Network { renewals, .. } = t else {
        return false;
    };
    let now = io.now_ms().max(0) as u64;
    if !matches!(learn_keys(c, &mut ring, now).await, Ok(true)) {
        return false;
    }
    *renewals = encode_key_ring(&ring).ok().map(|b| to_hex(&b));
    renewals.is_some()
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
        Target::Local { .. } if one(a, "as")?.is_some() => return Err(fail("asNetworkOnly", p!())),
        Target::Local { .. } => {
            let own = io.path(&one(a, "identity")?.unwrap_or(DEFAULT_IDENTITY.into()));
            let seed = if own.exists() {
                identity_seed(a, io, false)?
            } else {
                io.random(32).try_into().expect("32 bytes")
            };
            (seed, vec![])
        }
        Target::Network { tokens, peer, .. } => {
            let mut out = Vec::new();
            for f in tokens {
                let s = std::fs::read_to_string(io.path(f)).map_err(text)?;
                out.push(parse_token_text(&s).ok_or_else(|| text("invalid token file"))?);
            }
            let seed = match as_node(a, io)? {
                Some(n) => {
                    let to = parse_peer_id_text(peer).map_err(|_| peer_invalid(peer))?;
                    let held = load_held(&held_dir(&n.path)).map_err(text)?;
                    out.extend(held_for_in(&n.path, &held, &to));
                    n.seed
                }
                None => identity_seed(a, io, false)?,
            };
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
            profile,
            ..
        } => {
            let a = if addr.starts_with('/') {
                parse_network_addr(addr).map_err(|e| match e {
                    ConnectError::Address(x) | ConnectError::Failed(x) => text(x),
                    ConnectError::PeerId | ConnectError::PeerMismatch => peer_invalid(peer),
                })?
            } else {
                let (h, p) = host_port(addr)?;
                AdminAddr::HostPort(h, p)
            };
            (
                AdminTarget {
                    addr: a,
                    peer: peer.clone(),
                    app_key: key_now(t, io),
                    profile: *profile,
                },
                addr.clone(),
            )
        }
    };
    let local = matches!(t, Target::Local { .. });
    if let AdminAddr::Local(path) = &target.addr
        && let Some(TransportError::LocalPathLong { length, max }) = socket_path_too_long(path)
    {
        return Err(fail(
            "localPathLong",
            p!("to" => to, "length" => length, "max" => max),
        ));
    }
    // over the network: with the static key remembered from before (PLANUNG PN8)
    let remote = match t {
        Target::Network {
            peer, static_ek, ..
        } => {
            let id = parse_peer_id_text(peer).map_err(|_| peer_invalid(peer))?;
            load_key(io, &id, static_ek.as_deref());
            Some(id)
        }
        Target::Local { .. } => None,
    };
    let opened = connect_admin_with(&target, &seed, tokens, access).await;
    if let Some(id) = &remote {
        save_key(io, id);
    }
    if let (Ok(c), Target::Network { file: Some(f), .. }) = (&opened, t) {
        let mut t = t.clone();
        if learn(&mut t, c, io).await {
            // not writable: the next command asks again
            let _ = write_private(f, target_json(&t).as_bytes());
        }
    }
    opened.map_err(|e| match e {
        ConnectError::Address(x) => text(x),
        ConnectError::PeerId => peer_invalid(&target.peer),
        ConnectError::PeerMismatch => fail("peerMismatch", p!("to" => to)),
        // nothing listens there: name it plainly (PLANUNG BA3)
        ConnectError::Failed(x) if x == not_running_text() => fail(
            if local {
                "notRunningLocal"
            } else {
                "notRunningNetwork"
            },
            p!("to" => to),
        ),
        // not even the static key came: the caller cannot see why, but name the causes
        ConnectError::Failed(_) if remote.as_ref().is_some_and(|id| !has_key(id)) => {
            fail("connectNoKey", p!("to" => to))
        }
        ConnectError::Failed(x) => fail("connectFailed", p!("to" => to, "text" => x)),
    })
}
