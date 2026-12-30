//! Node from `node.json` (PLANUNG 3b.0, SPEC 11.4): a verified configuration yields
//! identity, handshake, limits and the parts of the call layer (access,
//! revocations, audit log). The stores live next to `node.json`: `tokens/`, `revocations/`,
//! `audit/`. Same as `nodeFromConfig` in js/src/node.ts and `NodeFromConfig` in Go.

use crate::access::{
    Access, DEFAULT_TOKEN_STORE_SIZE, bundle_from_value, bundle_value, create_access,
    create_token_store,
};
use crate::audit::{AuditLog, AuditOptions, create_audit_log, start_audit_timer};
use crate::authorizer::{
    AuthorizerLimits, RevokedBy, TokenBundle, add_own_root, add_root, new_authorizer, revoke_by,
    root_pq_key, set_admin_remote, set_root_pq_key, token_ref,
};
use crate::cbor::{decode_value, encode_value};
use crate::config::{AccessFact, LoadedNode, RootScope, limit, listen_host_port};
use crate::discover::Clock;
use crate::identity::{Identity, PeerId, Profile, create_identity};
use crate::key_todo::{KeyTodo, load_key_todo};
use crate::limits::Limits;
use crate::manifest::{ManifestCache, create_manifest_cache};
use crate::node_keys::{NodeKeys, create_node_keys, network_keys};
use crate::noise::HandshakeConfig;
use crate::revocations::{
    REVOCATION_POLL, RevocationRootConfig, RevocationStore, all_revocations,
    create_revocation_store, load_root_pq_keys,
};
use crate::rpc::{CallError, RpcConfig, RpcConn};
use std::path::{Path, PathBuf};
use std::sync::{Arc, Mutex, OnceLock};
use std::time::Duration;

/// Everything `serve_listener` needs for a node from `node.json`.
pub struct NodeSetup {
    pub identity: Identity,
    pub handshake: HandshakeConfig<'static>,
    /// The keys of the network and the clock they go by (2.6); the handshake uses the same.
    pub keys: NodeKeys,
    /// Limits for the listener (9.2).
    pub limits: Limits,
    pub access: Arc<Access>,
    pub revocations: Arc<Mutex<RevocationStore>>,
    pub audit: Arc<Mutex<AuditLog>>,
    /// Limits per connection: open calls, byte budget, idle (`None` = never).
    pub max_inbound: usize,
    pub max_buffered_bytes: usize,
    pub idle_timeout: Option<Duration>,
    /// Maximum duration of handlers and blocked sends (SPEC 4; `None` = never).
    pub handler_timeout: Option<Duration>,
    /// TCP addresses from `listen` as `host:port`.
    pub listen: Vec<String>,
    /// WebSocket addresses from `listen` (SPEC 3.1).
    pub ws_listen: Vec<crate::multiaddr::WsTarget>,
    /// QUIC addresses from `listen` as `host:port` (SPEC 3.2).
    pub quic_listen: Vec<String>,
    /// Manifests of the other nodes, for all connections (7).
    pub manifests: Arc<Mutex<ManifestCache>>,
    /// `proxy` from node.json for the node's own dials (3.1).
    pub proxy: crate::proxy::ProxySetting,
    /// Own record and record store for `$lookup` (SPEC 2, 7.1).
    pub lookup: Arc<crate::lookup::Lookup>,
    /// Root IDs from `roots` and the own root (8.1; hybrid in profile `pq`).
    pub roots: Vec<Vec<u8>>,
    /// Path of `node.json` (for the admin API, 11.1).
    pub path: PathBuf,
    /// What the admin API changes at runtime.
    pub admin: Arc<Mutex<NodeAdmin>>,
    /// `invite` from node.json and the invitation root (EL2, EL4); both `None` without invite.
    pub invite: Option<crate::config::InviteConfig>,
    pub invite_root: Option<crate::issue::Root>,
    /// `renewals.todo`: is this node a guest in the network, and whom it excludes (2.6). Not to be
    /// locked under `invite_lock`.
    pub key_todo: Arc<Mutex<KeyTodo>>,
    /// What a running node does about its network key (2.6).
    pub(crate) key_hooks: Arc<OnceLock<KeyHooks>>,
    /// Answers `$invite` (EL9); `Some` only with `invite`.
    pub invite_hook: Option<crate::rpc::InviteHook>,
    /// Records in `invites/` change under this lock (redeeming, revoking, deleting).
    pub invite_lock: Arc<Mutex<()>>,
    /// One renewal of the own tokens at a time (`renew_held`).
    pub(crate) renewing: Arc<tokio::sync::Mutex<()>>,
    /// Redemptions waiting for confirmation (EL14); the hook and the admin API share them.
    pub invite_waiting: Arc<crate::invites::InviteWaiting>,
    /// Brake of `$invite` (EL11); a running node removes from it what is over (13.3).
    pub(crate) invite_brake: Arc<Mutex<crate::invite_redeem::InviteBrake>>,
}

/// An own device is lost, reported here or by another one; true if there is a new network key now.
pub(crate) type OnLost = Box<dyn Fn(&PeerId, bool) -> Result<bool, CallError> + Send + Sync>;

/// What a running node does about its network key when something happens to its invitations. Not to
/// be called under `invite_lock`.
pub(crate) struct KeyHooks {
    pub lost: OnLost,
    /// This node has just accepted an invitation over this connection.
    pub accepted: Box<dyn Fn(&RpcConn) + Send + Sync>,
}

/// Local group rights and own tokens as holder (`held/`); the tokens go via
/// `node_rpc_config` into every new connection.
pub struct NodeAdmin {
    pub access: Vec<AccessFact>,
    pub held: Vec<TokenBundle>,
    pub roots: Vec<Vec<u8>>,
    /// Open connections of a running node: a new own token is presented on them with
    /// `$present` (PLANUNG 4e.6). `None` = none.
    pub conns: Option<ConnsOf>,
}

/// The open connections of a running node.
pub type ConnsOf = Arc<dyn Fn() -> Vec<crate::rpc::RpcConn> + Send + Sync>;

/// Directory of own tokens next to `node.json`.
pub fn held_dir(path: &Path) -> PathBuf {
    path.parent().unwrap_or(Path::new(".")).join("held")
}

pub(crate) fn hex(b: &[u8]) -> String {
    b.iter().map(|x| format!("{x:02x}")).collect()
}

/// Reads `held/`: one file per token, name = token-ref (hex), content as in `tokens/`.
pub fn load_held(dir: &Path) -> std::io::Result<Vec<TokenBundle>> {
    std::fs::create_dir_all(dir)?;
    Ok(held_names(dir)?
        .iter()
        .filter_map(|n| read_held(dir, n))
        .collect())
}

/// The names of the tokens in `held/` in their order: their token-refs (hex).
pub(crate) fn held_names(dir: &Path) -> std::io::Result<Vec<String>> {
    let mut names: Vec<String> = std::fs::read_dir(dir)?
        .filter_map(|e| e.ok()?.file_name().into_string().ok())
        .filter(|n| {
            n.len() == 32
                && n.bytes()
                    .all(|c| c.is_ascii_digit() || (b'a'..=b'f').contains(&c))
        })
        .collect();
    names.sort();
    Ok(names)
}

/// One token of `held/`; `None` if the file is broken or not the token of its name.
pub(crate) fn read_held(dir: &Path, name: &str) -> Option<TokenBundle> {
    let raw = std::fs::read(dir.join(name)).ok()?;
    let b = bundle_from_value(&decode_value(&raw).ok()?)?;
    (hex(&token_ref(&b.token)) == name).then_some(b)
}

/// Is `peer` the holder of the token? The instances of a service get the same folder `held/` with a
/// token for each of them (PLANUNG SA5): a node takes only its own.
pub fn is_holder(b: &TokenBundle, peer: &[u8]) -> bool {
    crate::biscuit::token_holders(&b.token).is_ok_and(|l| l.iter().any(|h| h == peer))
}

/// Stores an own token in `held/`.
pub fn save_held(dir: &Path, b: &TokenBundle) -> std::io::Result<()> {
    let raw = encode_value(&bundle_value(b)).map_err(|_| std::io::Error::other("CBOR"))?;
    write_atomic(&dir.join(hex(&token_ref(&b.token))), &raw)
}

/// Keeps an own token of a foreign root in `held/` with the companion file
/// `held/<token-ref>.root` (root ID in text form, PLANUNG EL16), written first: a node that reads the
/// folder meanwhile shows the token to nobody else (SA2); returns its ref.
pub fn keep_foreign_token(
    path: &Path,
    n: &mut NodeAdmin,
    root_id: &[u8],
    b: &TokenBundle,
) -> std::io::Result<Vec<u8>> {
    let r = token_ref(&b.token);
    let dir = held_dir(path);
    let text = crate::roots::root_id_text(root_id) + "\n";
    write_atomic(&dir.join(format!("{}.root", hex(&r))), text.as_bytes())?;
    if !n.held.iter().any(|h| token_ref(&h.token) == r) {
        save_held(&dir, b)?;
        n.held.push(b.clone());
    }
    Ok(r)
}

/// `held/<token-ref>.from` (PLANUNG IR5, IG3): the node that issued the token through an
/// invitation, when it came, its other own devices and those of them reported lost.
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct HeldFrom {
    pub peer: PeerId,
    pub at: u64,
    pub devices: Vec<PeerId>,
    pub lost: Vec<PeerId>,
    /// This node follows that one when the `appKey` is renewed (2.6).
    pub key: bool,
    /// It came into the network as a guest through that node (2.6).
    pub guest: bool,
    /// What this node is for the key is written down since this file was written (2.6); a file
    /// without it is from before 0.163.
    pub settled: bool,
    /// Who invited, if another of its devices has renewed the token since.
    pub inviter: Option<PeerId>,
    /// A counter-token, given by `peer` for the own invitation with this ID (PLANUNG IW3); then
    /// `peer` is no inviting node.
    pub back: Option<String>,
}

/// Writes `held/<token-ref>.from`: `<peer-id> <unix-s>`, then `devices …`, `lost …`, `key`, `guest`,
/// `settled`, `inviter …` and `back <id>`.
pub fn save_held_from(path: &Path, r: &[u8], f: &HeldFrom) -> std::io::Result<()> {
    use crate::identity::peer_id_text;
    let mut text = format!("{} {}\n", peer_id_text(&f.peer), f.at);
    for (k, ps) in [("devices", &f.devices), ("lost", &f.lost)] {
        if !ps.is_empty() {
            let list: Vec<String> = ps.iter().map(peer_id_text).collect();
            text += &format!("{k} {}\n", list.join(" "));
        }
    }
    for (k, on) in [("key", f.key), ("guest", f.guest), ("settled", f.settled)] {
        if on {
            text += &format!("{k}\n");
        }
    }
    if let Some(p) = &f.inviter {
        text += &format!("inviter {}\n", peer_id_text(p));
    }
    if let Some(id) = &f.back {
        text += &format!("back {id}\n");
    }
    write_atomic(
        &held_dir(path).join(format!("{}.from", hex(r))),
        text.as_bytes(),
    )
}

/// Reads `held/<token-ref>.from` (EL17, EL23).
pub fn load_held_from(path: &Path, r: &[u8]) -> Option<HeldFrom> {
    use crate::identity::parse_peer_id_text;
    let text = std::fs::read_to_string(held_dir(path).join(format!("{}.from", hex(r)))).ok()?;
    let mut lines = text.split('\n').filter(|l| !l.is_empty());
    let (p, at) = lines.next()?.split_once(' ')?;
    let mut f = HeldFrom {
        peer: parse_peer_id_text(p).ok()?,
        at: at.parse().ok()?,
        devices: Vec::new(),
        lost: Vec::new(),
        key: false,
        guest: false,
        settled: false,
        inviter: None,
        back: None,
    };
    for l in lines {
        let (k, rest) = l.split_once(' ').unwrap_or((l, ""));
        let peers = || {
            rest.split(' ')
                .map(|t| parse_peer_id_text(t).ok())
                .collect::<Option<Vec<_>>>()
        };
        match k {
            "devices" => f.devices = peers()?,
            "lost" => f.lost = peers()?,
            "key" => f.key = true,
            "guest" => f.guest = true,
            "settled" => f.settled = true,
            "inviter" => f.inviter = peers()?.into_iter().next(),
            "back" => f.back = (!rest.is_empty()).then(|| rest.to_string()),
            _ => {}
        }
    }
    Some(f)
}

/// Reads the root ID from `held/<token-ref>.root`.
pub fn load_held_root(path: &Path, r: &[u8]) -> Option<Vec<u8>> {
    let text = std::fs::read_to_string(held_dir(path).join(format!("{}.root", hex(r)))).ok()?;
    crate::roots::parse_root_id_text(text.trim())
}

/// Removes an own token with `.root` and `.from`.
pub fn remove_held(path: &Path, n: &mut NodeAdmin, r: &[u8]) {
    n.held.retain(|h| token_ref(&h.token) != r);
    let dir = held_dir(path);
    for ext in ["", ".root", ".from"] {
        let _ = std::fs::remove_file(dir.join(format!("{}{ext}", hex(r))));
    }
}

/// Writes via a temporary file and rename, readable only for the user (tokens, invitations,
/// settings; PLANUNG RA11); creates the folder.
pub fn write_atomic(file: &Path, data: &[u8]) -> std::io::Result<()> {
    if let Some(d) = file.parent() {
        std::fs::create_dir_all(d)?;
    }
    write_private(file, data)
}

/// Like [`write_atomic`] into an existing folder, readable only for the user, also while it is
/// being written, and on the disk before it takes the place of the old one.
pub fn write_private(file: &Path, data: &[u8]) -> std::io::Result<()> {
    // a name of its own: the node, the command and the app may write at the same time
    let mut b = [0u8; 4];
    getrandom::fill(&mut b).map_err(std::io::Error::other)?;
    let mut tmp = file.as_os_str().to_owned();
    tmp.push(format!(".{}.tmp", hex(&b)));
    let done = write_new(Path::new(&tmp), data).and_then(|()| std::fs::rename(&tmp, file));
    if done.is_err() {
        let _ = std::fs::remove_file(&tmp);
    }
    done
}

/// Writes a file that must not exist yet, readable only for the user.
fn write_new(file: &Path, data: &[u8]) -> std::io::Result<()> {
    let mut o = std::fs::OpenOptions::new();
    o.write(true).create_new(true);
    #[cfg(unix)]
    {
        use std::os::unix::fs::OpenOptionsExt;
        o.mode(0o600);
    }
    let mut f = o.open(file)?;
    std::io::Write::write_all(&mut f, data)?;
    f.sync_all()
}

/// Builds a node from `node.json`. The seed is kept for the lifetime of the process
/// (the handshake needs it `'static`). Known revocations from
/// `revocations/` go into the authorizer before the first call.
pub fn node_from_config(n: &LoadedNode, now_ms: i64) -> Result<NodeSetup, String> {
    let clock = || crate::audit::now_ms().max(0) as u64;
    node_from_config_with(n, now_ms, Arc::new(clock))
}

/// [`node_from_config`] whose network keys (2.6) go by `clock` instead of the system clock.
pub fn node_from_config_with(
    n: &LoadedNode,
    now_ms: i64,
    clock: Clock,
) -> Result<NodeSetup, String> {
    let c = &n.config;
    let l = |name: &str| limit(&c.limits, name);
    let dir = n.path.parent().map(|p| p.to_path_buf()).unwrap_or_default();
    let profile = if c.profile == "classic" {
        Profile::Classic
    } else {
        Profile::Pq
    };
    let seed: &'static [u8; 32] = Box::leak(Box::new(n.seed));
    let identity = create_identity(seed, profile).map_err(|e| e.to_string())?;
    // not the own peer ID in connect.keep (PLANUNG VM9); the checker alone does not know it
    if let Some(k) = &c.connect
        && let Some(i) = k
            .keep
            .iter()
            .position(|x| crate::config::keep_peer(x).as_ref() == Some(&identity.peer_id))
    {
        return Err(format!("connect.keep[{i}]: the own peer ID (format)"));
    }
    crate::peers::check_own(&c.peers, &identity.peer_id)?;
    let limits = AuthorizerLimits {
        facts: l("datalogFacts") as u64,
        iterations: l("datalogIterations") as u64,
        time_ms: l("datalogTimeMs") as u64,
        token_size: l("tokenSize") as usize,
        token_blocks: l("tokenBlocks") as usize,
        tokens_per_peer: l("tokensPerPeer") as usize,
    };
    let mut az = new_authorizer(
        profile,
        &identity.peer_id.0,
        &n.roots,
        &n.access,
        limits,
        &[],
    )
    .map_err(|e| e.0)?;
    set_admin_remote(&mut az, c.admin_remote);
    let mut roots = n.roots.clone();
    let own = add_own_root(&mut az, seed);
    // Scopes of restricted roots (PLANUNG BR1); the own key stays unrestricted (BR7).
    for (id, s) in &n.scopes {
        if own.as_ref() != Some(id) {
            crate::authorizer::set_root_scope(&mut az, id, Some(s));
        }
    }
    roots.extend(own);
    // Invitation root (EL2): implicitly trusted, but only with rights over the groups of
    // invite.groups, no direct rights (PLANUNG ZB1, SPEC 8.12).
    let invite_root = match &c.invite {
        None => None,
        Some(ic) => {
            let r = crate::invites::load_invite_root(&dir, profile)?;
            let scope = RootScope {
                prefixes: vec![],
                groups: ic.groups.clone(),
                max_days: None,
            };
            if !add_root(&mut az, &r.root_id)
                || !r
                    .mldsa
                    .as_ref()
                    .is_none_or(|m| set_root_pq_key(&mut az, &r.root_id, &m.public_key))
                || !crate::authorizer::set_root_scope(&mut az, &r.root_id, Some(&scope))
            {
                return Err("invitation root does not match the profile".into());
            }
            roots.push(r.root_id.clone());
            Some(r)
        }
    };
    // ML-DSA keys from roots/<root-id>.pq (11.4), before the store checks the revocations:
    // otherwise stored pq revocations would be dropped at startup.
    let keys_dir = dir.join("roots");
    for (id, k) in load_root_pq_keys(&keys_dir, &n.roots) {
        set_root_pq_key(&mut az, &id, &k);
    }
    // The store only loads files of known roots, hence only after the own root.
    let cfgs = roots
        .iter()
        .map(|r| RevocationRootConfig {
            root_id: r.clone(),
            root_pq_key: root_pq_key(&az, r),
        })
        .collect();
    let mut revs = create_revocation_store(
        cfgs,
        Some(dir.join("revocations")),
        REVOCATION_POLL,
        now_ms / 1000,
    )
    .map_err(|e| e.to_string())?;
    revs.keys_dir = Some(keys_dir);
    let revoked: Vec<_> = all_revocations(&revs).map(RevokedBy::from).collect();
    revoke_by(&mut az, &revoked);
    let store = create_token_store(Some(dir.join("tokens")), DEFAULT_TOKEN_STORE_SIZE)
        .map_err(|e| e.to_string())?;
    let audit = create_audit_log(
        AuditOptions {
            dir: Some(dir.join("audit")),
            log: Some(c.log),
            ..Default::default()
        },
        now_ms,
    )
    .map_err(|e| e.to_string())?;
    let access = create_access(
        az,
        c.mode == "open",
        store,
        Duration::from_secs(l("admissionS") as u64),
    );
    // PLANUNG GZ6: roots whose tokens may confirm groups (None = all).
    crate::access::set_trust_groups_from(
        &access,
        c.trust_groups_from.as_ref().map(|t| {
            t.iter()
                .filter_map(|x| crate::roots::parse_root_id_text(x))
                .collect()
        }),
    );
    let mut held = load_held(&held_dir(&n.path)).map_err(|e| e.to_string())?;
    held.retain(|b| is_holder(b, &identity.peer_id.0));
    let keys = create_node_keys(n.ring.clone(), clock);
    let idle = l("idleTimeoutS");
    let handler = l("handlerTimeoutS");
    let mut setup = NodeSetup {
        invite_hook: None,
        key_todo: Arc::new(Mutex::new(load_key_todo(&dir).map_err(|e| e.to_string())?)),
        key_hooks: Arc::default(),
        invite_lock: Arc::new(Mutex::new(())),
        renewing: Arc::default(),
        invite_waiting: Arc::default(),
        invite_brake: Arc::default(),
        invite: c.invite.clone(),
        invite_root,
        identity,
        handshake: HandshakeConfig {
            profile,
            app_key: Box::leak(c.app_key.clone().into_boxed_str()),
            net: Some(Box::leak(Box::new(network_keys(&keys)))),
            seed,
            remote: None,
            ephemeral: None,
            keys: None,
            kem_random: None,
        },
        keys,
        limits: Limits {
            total: l("connections") as usize,
            per_peer: l("connectionsPerPeer") as usize,
            per_ip: l("connectionsPerIp") as usize,
            handshakes: l("handshakes") as usize,
            handshake_rate: l("handshakeRate") as usize,
            key_fetches_per_ip: l("keyFetchesPerIp") as usize,
        },
        access,
        revocations: Arc::new(Mutex::new(revs)),
        audit: {
            let a = Arc::new(Mutex::new(audit));
            start_audit_timer(&a); // retention periods daily even without new entries (13.3)
            a
        },
        max_inbound: l("inboundCalls") as usize,
        max_buffered_bytes: l("bufferedBytes") as usize,
        idle_timeout: (idle > 0).then(|| Duration::from_secs(idle as u64)),
        handler_timeout: (handler > 0).then(|| Duration::from_secs(handler as u64)),
        listen: c
            .listen
            .iter()
            .filter(|m| !crate::config::is_ws_listen(m) && !crate::config::is_quic_listen(m))
            .filter_map(|m| listen_host_port(m))
            .collect(),
        quic_listen: c
            .listen
            .iter()
            .filter(|m| crate::config::is_quic_listen(m))
            .filter_map(|m| listen_host_port(m.strip_suffix("/quic-v1")?))
            .collect(),
        ws_listen: c
            .listen
            .iter()
            .filter_map(|m| crate::multiaddr::parse_multiaddr(m).ok())
            .filter_map(|b| crate::multiaddr::web_socket_target(&b).ok())
            .collect(),
        manifests: Arc::new(Mutex::new(create_manifest_cache(0))),
        proxy: c.proxy.clone(),
        lookup: {
            // Own record: addresses from announce, otherwise the public ones from listen (11.4)
            let parse = |v: &[String]| -> Vec<Vec<u8>> {
                v.iter()
                    .filter_map(|m| crate::multiaddr::parse_multiaddr(m).ok())
                    .collect()
            };
            let announce = match &c.announce {
                Some(a) => parse(a),
                None => crate::lookup::publishable_addrs(&parse(&c.listen)),
            };
            let id = create_identity(seed, profile).map_err(|e| e.to_string())?;
            crate::lookup::create_lookup(id, crate::addrrecord::create_address_book(0), announce, 0)
        },
        roots: roots.clone(),
        path: n.path.clone(),
        admin: Arc::new(Mutex::new(NodeAdmin {
            access: n.access.clone(),
            held,
            roots,
            conns: None,
        })),
    };
    // $invite only on nodes with invite (PLANUNG EL9)
    if setup.invite.is_some() && setup.invite_root.is_some() {
        setup.invite_hook = Some(crate::invites::create_invite_hook(&setup));
    }
    let invites = crate::invites::invite_shared(&setup);
    crate::invites::refresh_known_peers(&invites);
    crate::invites::refresh_changed(&invites);
    Ok(setup)
}

/// Settings of a connection for `NodeConfig::rpc`.
pub fn node_rpc_config(n: &NodeSetup) -> RpcConfig {
    RpcConfig {
        access: Some(n.access.clone()),
        revocations: Some(n.revocations.clone()),
        audit: Some(n.audit.clone()),
        lookup: Some(n.lookup.clone()),
        max_inbound: n.max_inbound,
        max_buffered_bytes: n.max_buffered_bytes,
        idle_timeout: n.idle_timeout,
        handler_timeout: n.handler_timeout,
        tokens: n.admin.lock().unwrap().held.clone(),
        // per connection only the own tokens that may apply there, at most 8 (8.7, PLANUNG EL26)
        tokens_for: Some(crate::invites::held_for_fn(n)),
        invite: n.invite_hook.clone(),
        cache: Some(n.manifests.clone()),
        ..RpcConfig::default()
    }
}
