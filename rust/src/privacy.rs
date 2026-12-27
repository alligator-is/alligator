//! Access request and erasure (SPEC 13.4, PLANUNG 3b.6, RF26): `admin.privacy.export`,
//! `admin.privacy.log` and `admin.privacy.delete`. A node stores for a peer ID: tokens in the store
//! `tokens/` (and the same ones in the authorizer), entries in the audit log (as pseudonym, 13.3),
//! the static ML-KEM key in the cache, open connections, redemptions of invitations, its address
//! record, failed setups and, with the DHT on, its address as contact there (2.4). The operator's
//! own settings name peers too: own devices (`invites/devices`), the inviting node of own tokens
//! (`held/<ref>.from`), the renewals of the `appKey` (`renewals.key`, `renewals.todo`) and
//! node.json. The deletion keeps those and counts them. A new store belongs into export and delete
//! (`tests/privacy_stores.rs` reminds of it).
//!
//! Same in JS (`privacy.ts`) and Go (`privacy.go`).

use crate::access::{Access, bundle_value, store_entries, store_remove};
use crate::addrrecord::{forget_address_record, get_address_record};
use crate::admin::{AdminState, addr_texts, address_text, peer_value, send_entries};
use crate::admin_write::read_config;
use crate::audit::{
    AuditEntry, AuditLog, audit_days, audit_entries, audit_entry_value, audit_in_memory,
    audit_pseudonym, now_ms, read_audit_day,
};
use crate::authorizer::{TokenBundle, remove_peer};
use crate::biscuit::token_revocation_ids;
use crate::cbor::{Value, encode_value};
use crate::config::keep_peer;
use crate::config_dht::dht_bootstrap_target;
use crate::connmgr::{Manager, manager_attempts, manager_forget};
use crate::dht_switch::{node_dht_forget, node_dht_peer};
use crate::identity::{PeerId, parse_peer_id, peer_id_ed25519};
use crate::invite_devices::{DEVICE_OP_LOST, OwnDevice, load_invite_devices};
use crate::key_todo::KeyTodoState;
use crate::lookup::Lookup;
use crate::manifest::KIND_OUTPUT;
use crate::multiaddr::{parse_multiaddr, relay_base};
use crate::node::{NodeSetup, held_dir, load_held_from};
use crate::pq::{KeyCache, forget_static_key, key_cache_of, peek_static_key};
use crate::renewals::{renewal_mark, ring_marks};
use crate::revocations::{RevocationStore, revoked_ids};
use crate::roots::{parse_root_id_text, root_id_ed25519};
use crate::rpc::{
    CODE_BAD_REQUEST, Call, CallError, Input, Output, ServiceMethod, call_error, handler,
    stream_handler,
};
use std::collections::{BTreeSet, HashSet, VecDeque};
use std::sync::{Arc, Mutex, Weak};

/// IDs of `admin.privacy.export`, `.delete` and `.log`.
#[derive(Clone, Copy)]
pub struct AdminPrivacyIds {
    pub export: u64,
    pub delete: u64,
    pub log: u64,
}

/// IDs if the caller picks no others.
pub const ADMIN_PRIVACY_IDS: AdminPrivacyIds = AdminPrivacyIds {
    export: 55,
    delete: 56,
    log: 85,
};
/// `admin.privacy.export` names the latest entries of the log as long as the answer has at most
/// this many bytes; one message takes 65519 (5).
pub const PRIVACY_EXPORT_BYTES: usize = 60_000;

/// What the methods need from the node.
pub struct PrivacyCtx {
    pub access: Arc<Access>,
    pub revocations: Arc<Mutex<RevocationStore>>,
    pub audit: Arc<Mutex<AuditLog>>,
    pub keys: &'static KeyCache,
    pub admin: Arc<AdminState>,
    /// Address records of other peers (2).
    pub lookup: Arc<Lookup>,
    /// Records of invitations (EL19), folder and node.json of the node.
    pub invites: crate::invites::InviteShared,
}

fn text(s: &str) -> Value {
    Value::Text(s.into())
}

fn int(n: i64) -> Value {
    Value::Int(n as i128)
}

/// Tokens in the store whose holder is the peer, ascending by token-ref.
fn tokens_of(x: &PrivacyCtx, peer: &[u8]) -> Vec<(Vec<u8>, TokenBundle)> {
    let mut out: Vec<(Vec<u8>, TokenBundle)> = store_entries(&x.access.store.lock().unwrap())
        .into_iter()
        .filter(|(_, b)| crate::node::is_holder(b, peer))
        .collect();
    out.sort_by(|a, b| a.0.cmp(&b.0));
    out
}

/// Where the audit log may name this peer: its pseudonyms with every existing log-key and the
/// days, to read them one after the other with `peer_day`. `None` as a day is the memory of a log
/// without a folder.
struct PeerLog {
    names: Vec<Vec<u8>>,
    days: Vec<Option<String>>,
}

fn peer_log(x: &PrivacyCtx, peer: &[u8]) -> PeerLog {
    let l = x.audit.lock().unwrap();
    let names = l.keys.iter().map(|(_, k)| audit_pseudonym(k, peer));
    PeerLog {
        names: names.collect(),
        days: if audit_in_memory(&l) {
            vec![None]
        } else {
            audit_days(&l, 0).into_iter().map(Some).collect()
        },
    }
}

/// The entries of one day for this peer; the log is locked only for this day.
fn peer_day(x: &PrivacyCtx, p: &PeerLog, day: Option<&str>) -> Vec<AuditEntry> {
    let mut entries = {
        let l = x.audit.lock().unwrap();
        day.map_or_else(|| audit_entries(&l, 0), |d| read_audit_day(&l, d, 0))
    };
    entries.retain(|e| e.peer.as_ref().is_some_and(|n| p.names.contains(n)));
    entries
}

/// The latest entries of this peer that fit into `room` bytes, oldest first, and how many there
/// are.
fn latest_log(x: &PrivacyCtx, peer: &[u8], room: usize) -> (Vec<Value>, usize) {
    let mut latest: VecDeque<(Value, usize)> = VecDeque::new();
    let (mut bytes, mut total) = (0, 0);
    let p = peer_log(x, peer);
    for day in &p.days {
        for e in peer_day(x, &p, day.as_deref()) {
            let value = audit_entry_value(&e);
            let size = encode_value(&value).map_or(0, |b| b.len());
            latest.push_back((value, size));
            (bytes, total) = (bytes + size, total + 1);
            while bytes > room
                && let Some((_, size)) = latest.pop_front()
            {
                bytes -= size;
            }
        }
    }
    (latest.into_iter().map(|(v, _)| v).collect(), total)
}

fn conns_of(x: &PrivacyCtx, peer: &[u8]) -> Vec<Value> {
    let g = x.admin.conns.lock().unwrap();
    g.conns
        .iter()
        .filter(|r| r.peer == peer)
        .map(|r| peer_value(r, None))
        .collect()
}

/// Known revocations of blocks of these tokens.
fn revocations_of(x: &PrivacyCtx, tokens: &[(Vec<u8>, TokenBundle)]) -> usize {
    let revoked: HashSet<Vec<u8>> = revoked_ids(&x.revocations.lock().unwrap())
        .into_iter()
        .collect();
    let of = |b: &TokenBundle| {
        token_revocation_ids(&b.token)
            .map(|ids| ids.iter().filter(|id| revoked.contains(*id)).count())
            .unwrap_or(0)
    };
    tokens.iter().map(|(_, b)| of(b)).sum()
}

/// Where the operator's own files name the peer, each as in the export.
struct Settings {
    devices: Vec<Value>,
    reports: Vec<Value>,
    from: Vec<Value>,
    config: Vec<Value>,
}

/// Reads `invites/devices`, `held/*.from` and node.json.
fn settings_of(x: &PrivacyCtx, peer: &[u8]) -> Result<Settings, CallError> {
    let _g = x.invites.lock.lock().unwrap();
    let (device, reports) = devices_of(x, peer);
    let root = |d: &OwnDevice| {
        Value::Map(vec![
            (text("root"), Value::Bytes(d.root_id.clone())),
            (text("lost"), Value::Bool(d.lost)),
        ])
    };
    Ok(Settings {
        devices: device.iter().map(root).collect(),
        reports,
        from: from_of(x, peer),
        config: config_of(x, peer, device.as_ref())?,
    })
}

/// The peer in `invites/devices`: its entry as own device, and the waiting messages to it or
/// about it.
fn devices_of(x: &PrivacyCtx, peer: &[u8]) -> (Option<OwnDevice>, Vec<Value>) {
    let d = load_invite_devices(&x.invites.dir);
    let todo = d.devices.iter().flat_map(|d| {
        d.todo.iter().map(|(op, about)| {
            let kind = if *op == DEVICE_OP_LOST {
                "lost"
            } else {
                "revoke"
            };
            (&d.peer, about, kind)
        })
    });
    let gone = d.gone.iter().map(|(to, about)| (to, about, "gone"));
    let reports = todo
        .chain(gone)
        .filter(|(to, about, _)| *to == peer || *about == peer)
        .map(|(to, about, kind)| {
            Value::Map(vec![
                (text("to"), Value::Bytes(to.clone())),
                (text("about"), Value::Bytes(about.clone())),
                (text("kind"), text(kind)),
            ])
        })
        .collect();
    (d.devices.into_iter().find(|d| d.peer == peer), reports)
}

/// Every `held/<ref>.from` that names the peer, ascending by token-ref.
fn from_of(x: &PrivacyCtx, peer: &[u8]) -> Vec<Value> {
    let files = std::fs::read_dir(held_dir(&x.invites.path)).into_iter(); // none = no own tokens
    let mut refs: Vec<Vec<u8>> = files
        .flatten()
        .flatten()
        .filter_map(|e| from_ref(e.file_name().to_str()?))
        .collect();
    refs.sort();
    let ids =
        |list: &[PeerId]| Value::Array(list.iter().map(|p| Value::Bytes(p.0.clone())).collect());
    refs.into_iter()
        .filter_map(|r| Some((load_held_from(&x.invites.path, &r)?, r)))
        .filter(|(f, _)| {
            let all = [&f.peer].into_iter().chain(&f.devices).chain(&f.lost);
            all.chain(&f.inviter).any(|p| p.0 == peer)
        })
        .map(|(f, r)| {
            let mut m = vec![
                (text("ref"), Value::Bytes(r)),
                (text("peer"), Value::Bytes(f.peer.0.clone())),
                (text("time"), int(f.at as i64)),
                (text("devices"), ids(&f.devices)),
                (text("lost"), ids(&f.lost)),
                (text("key"), Value::Bool(f.key)),
            ];
            m.extend(f.inviter.map(|p| (text("inviter"), Value::Bytes(p.0))));
            m.extend(f.back.map(|id| (text("back"), Value::Text(id))));
            Value::Map(m)
        })
        .collect()
}

/// The token-ref in the name of a file `<32 hex digits>.from`.
fn from_ref(name: &str) -> Option<Vec<u8>> {
    let hex = name.strip_suffix(".from")?;
    let digits = hex.len() == 32 && hex.bytes().all(|b| matches!(b, b'0'..=b'9' | b'a'..=b'f'));
    let byte = |i: usize| u8::from_str_radix(&hex[i..i + 2], 16).ok();
    digits.then(|| (0..32).step_by(2).filter_map(byte).collect())
}

/// The entries of node.json that name the peer, with their path as in 11.4: names and tickets,
/// kept peers, relays, start contacts, and roots with its key or the invitation root of its
/// entry as own device.
fn config_of(
    x: &PrivacyCtx,
    peer: &[u8],
    device: Option<&OwnDevice>,
) -> Result<Vec<Value>, CallError> {
    let c = read_config(&x.invites.path)?;
    let me = PeerId(peer.to_vec());
    let mut out = Vec::new();
    let mut add = |path: String, value: &str, found: bool| {
        if found {
            out.push(Value::Map(vec![
                (text("path"), Value::Text(path)),
                (text("value"), text(value)),
            ]));
        }
    };
    let root = |s: &str| {
        parse_root_id_text(s).is_some_and(|id| {
            root_id_ed25519(&id) == peer_id_ed25519(&me) || device.is_some_and(|d| d.root_id == id)
        })
    };
    let named = |s: &str| keep_peer(s).as_ref() == Some(&me);
    let addr = |s: &str| parse_multiaddr(s).unwrap_or_default();
    for (i, r) in c.roots.iter().enumerate() {
        add(format!("roots[{i}]"), &r.id, root(&r.id));
    }
    for (i, r) in c.trust_groups_from.iter().flatten().enumerate() {
        add(format!("trustGroupsFrom[{i}]"), r, root(r));
    }
    for (name, list) in &c.peers {
        for (i, s) in list.iter().enumerate() {
            let at = if list.len() > 1 {
                format!("[{i}]")
            } else {
                String::new()
            };
            add(format!("peers.{name}{at}"), s, named(s));
        }
    }
    for (i, s) in c.connect.iter().flat_map(|k| &k.keep).enumerate() {
        add(format!("connect.keep[{i}]"), s, named(s));
    }
    for (i, s) in c.relay_use.iter().enumerate() {
        let relay = relay_base(&addr(s)).map(|(_, p)| p);
        add(format!("relay.use[{i}]"), s, relay.as_ref() == Some(&me));
    }
    for (i, s) in c.dht.bootstrap.iter().enumerate() {
        let at = dht_bootstrap_target(&addr(s)).ok().and_then(|t| t.peer_id);
        add(format!("dht.bootstrap[{i}]"), s, at.as_ref() == Some(&me));
    }
    Ok(out)
}

/// The connection manager, only in a running node.
fn manager_of(x: &PrivacyCtx) -> Option<Arc<Manager>> {
    x.admin.manager.get().and_then(Weak::upgrade)
}

/// The peer in the renewals of the `appKey` (2.6): excluded or taken back since when, since when it
/// waits to be excluded (`renewals.todo`), and the times of those it signed and of those that count
/// on its word.
fn renewals_of(x: &PrivacyCtx, peer: &[u8]) -> Vec<Value> {
    let todo = {
        let todo = x.invites.key_todo.lock().unwrap();
        todo.peers.iter().find(|p| p.peer.0 == peer).cloned()
    };
    let ring = x.invites.keys.ring.lock().unwrap();
    let who = renewal_mark(peer);
    let mark = ring_marks(&ring).into_iter().find(|m| m.who == who);

    let times = |all: Vec<u64>| -> Vec<Value> { all.iter().map(|at| int(*at as i64)).collect() };
    let rs = || ring.renewals.iter();
    let signed = rs().filter(|r| r.renewal.signer == peer);
    let signed = times(signed.map(|r| r.renewal.at).collect());
    // also the times of the exclusions of which nothing else is left
    let left = ring.left.iter().filter(|l| l.by == who);
    let left = left.flat_map(|l| l.marks.iter().map(|m| m.at));
    let passed = rs().filter(|r| r.by.contains(&who));
    let passed: BTreeSet<u64> = passed.map(|r| r.renewal.at).chain(left).collect();
    let passed = times(passed.into_iter().rev().collect());
    if mark.is_none() && todo.is_none() && signed.is_empty() && passed.is_empty() {
        return vec![];
    }
    let waiting = todo.filter(|p| p.state != KeyTodoState::Done);
    let waiting = waiting.map_or(Value::Null, |p| int(p.since as i64));
    let out = mark.map_or(Value::Null, |m| Value::Bool(m.out));
    let time = mark.map_or(Value::Null, |m| int(m.at as i64));
    vec![Value::Map(vec![
        (text("out"), out),
        (text("time"), time),
        (text("waiting"), waiting),
        (text("signed"), Value::Array(signed)),
        (text("passed"), Value::Array(passed)),
    ])]
}

/// Access request: `{peer-id, tokens: [* token-bundle], log: [* audit-entry], log-total,
/// connections: [* peer-info], keys: [* bstr], invites: [* {id, label, time, until}],
/// devices: [? {root, lost}], reports: [* {to, about, kind}], from: [* {ref, peer, time,
/// devices, lost, key}], config: [* {path, value}], records: [? {addresses, time, until}],
/// attempts: [? {dial, punch, addresses}], renewals: [? {out, time, waiting, signed, passed}],
/// revocations, ? dht: [? {address, seen}], ? dht-verify: [? {until, failed}]}`
/// (Appendix C, `privacy-export`; invites since PLANUNG EL19, devices to revocations since RF26).
/// `log` holds the latest entries that fit (`PRIVACY_EXPORT_BYTES`), `log-total` their number in
/// the log; `admin.privacy.log` sends them all.
pub fn privacy_export(x: &PrivacyCtx, peer: &[u8]) -> Result<Value, CallError> {
    let settings = settings_of(x, peer)?;
    let me = PeerId(peer.to_vec());
    let held = tokens_of(x, peer);
    let tokens = held.iter().map(|(_, b)| bundle_value(b)).collect();
    let keys = peek_static_key(x.keys, &me)
        .map(|k| vec![Value::Bytes(k)])
        .unwrap_or_default();
    // the contact in the DHT: none or one, only with the DHT on
    let dht = x.admin.dht.get().map(|d| {
        let (known, checks) = node_dht_peer(d, &me);
        let contact = known.map(|c| {
            let at = std::net::SocketAddr::new(c.ip, c.port);
            Value::Map(vec![
                (text("address"), Value::Text(address_text(&at))),
                (text("seen"), int(c.seen as i64)),
            ])
        });
        let checks = checks.map(|k| {
            let mut failed: Vec<String> = k.failed.iter().map(address_text).collect();
            failed.sort();
            let failed = failed.into_iter().map(Value::Text).collect();
            let until = k.until.map_or(Value::Null, |t| int(t as i64));
            Value::Map(vec![
                (text("until"), until),
                (text("failed"), Value::Array(failed)),
            ])
        });
        [
            (text("dht"), Value::Array(contact.into_iter().collect())),
            (
                text("dht-verify"),
                Value::Array(checks.into_iter().collect()),
            ),
        ]
    });
    let book = &x.lookup.book;
    let record = get_address_record(&mut book.lock().unwrap(), &me, now_ms() as u64);
    let record = record.map(|(_, r)| {
        Value::Map(vec![
            (text("addresses"), addr_texts(&r.addrs)),
            (text("time"), int(r.seq as i64)),
            (text("until"), int((r.seq + r.ttl * 1000) as i64)),
        ])
    });
    let tried = manager_of(x).and_then(|m| manager_attempts(&m, &me));
    let tried = tried.map(|a| {
        let mut v = vec![
            (text("dial"), int(a.dial.into())),
            (text("punch"), int(a.punch.into())),
            (text("addresses"), addr_texts(&a.addrs)),
        ];
        v.extend((a.tcp_until).map(|t| (text("tcp-until"), int(t as i64))));
        Value::Map(v)
    });
    let mut out = vec![
        (text("peer-id"), Value::Bytes(peer.to_vec())),
        (text("tokens"), Value::Array(tokens)),
        (text("log"), Value::Array(Vec::new())),
        (text("log-total"), int(0)),
        (text("connections"), Value::Array(conns_of(x, peer))),
        (text("keys"), Value::Array(keys)),
        (
            text("invites"),
            crate::invites::invite_redemptions_of(&x.invites, peer),
        ),
        (text("devices"), Value::Array(settings.devices)),
        (text("reports"), Value::Array(settings.reports)),
        (text("from"), Value::Array(settings.from)),
        (text("config"), Value::Array(settings.config)),
        (text("records"), Value::Array(record.into_iter().collect())),
        (text("attempts"), Value::Array(tried.into_iter().collect())),
        (text("renewals"), Value::Array(renewals_of(x, peer))),
        (text("revocations"), int(revocations_of(x, &held) as i64)),
    ];
    out.extend(dht.into_iter().flatten());
    let size = encode_value(&Value::Map(out.clone())).map_or(0, |b| b.len());
    // the length of the list and the number take up to 12 bytes more than now
    let room = PRIVACY_EXPORT_BYTES.saturating_sub(size + 12);
    let (log, total) = latest_log(x, peer, room);
    let (log, total) = (Value::Array(log), int(total as i64));
    out.retain(|(k, _)| *k != text("log") && *k != text("log-total"));
    out.extend([(text("log"), log), (text("log-total"), total)]);
    Ok(Value::Map(out))
}

/// Erasure: tokens (store and authorizer), the static key, the peer's redemptions of
/// invitations (after revoking their tokens, EL19), its address record, its failed setups and
/// its contact in the DHT go immediately. Until the end of their retention period (13.3), the
/// audit log entries and the revocations concerning the peer's tokens remain; open connections
/// remain, but without tokens. Own devices, waiting messages, `.from` of own tokens, the renewals of
/// the `appKey` and node.json stay too and are only counted: the protection against lost devices and
/// excluded peers and the operator's settings depend on them (RF26). The own address record stays as
/// well, `$lookup` answers with it.
/// `{deleted: {tokens, keys, invites, records, attempts, ? dht}, retained: {log, log-until,
/// revocations, connections, devices, reports, from, config, renewals}}`.
pub fn privacy_delete(x: &PrivacyCtx, peer: &[u8]) -> Result<Value, CallError> {
    // what stays, before anything goes: an unreadable node.json fails here
    let settings = settings_of(x, peer)?;
    let me = PeerId(peer.to_vec());
    // then the redemptions, so the revocations of their tokens count below
    let invites = crate::invites::forget_invite_redemptions(&x.invites, peer)?;
    let tokens = tokens_of(x, peer);
    let revocation_count = revocations_of(x, &tokens);
    let deleted = {
        let mut s = x.access.store.lock().unwrap();
        tokens
            .iter()
            .filter(|(r, _)| store_remove(&mut s, r))
            .count()
    };
    remove_peer(&mut x.access.authorizer.lock().unwrap(), peer);
    let key = forget_static_key(x.keys, &me);
    let record =
        me != x.invites.peer_id && forget_address_record(&mut x.lookup.book.lock().unwrap(), &me);
    let tried = manager_of(x).is_some_and(|m| manager_forget(&m, &me));
    let dht = x.admin.dht.get().map(|d| {
        let known = node_dht_forget(d, &me);
        (text("dht"), int(known.into()))
    });
    let mut gone = vec![
        (text("tokens"), int(deleted as i64)),
        (text("keys"), int(key as i64)),
        (text("invites"), int(invites as i64)),
        (text("records"), int(record.into())),
        (text("attempts"), int(tried.into())),
    ];
    gone.extend(dht);
    let p = peer_log(x, peer);
    let (mut log, mut last) = (0, None);
    for day in &p.days {
        let entries = peer_day(x, &p, day.as_deref());
        log += entries.len();
        last = last.max(entries.iter().map(|e| e.time).max());
    }
    let keep_ms = x.audit.lock().unwrap().periods.keep_ms;
    let until = last.map_or(Value::Null, |t| int(t + keep_ms));
    Ok(Value::Map(vec![
        (text("deleted"), Value::Map(gone)),
        (
            text("retained"),
            Value::Map(vec![
                (text("log"), int(log as i64)),
                (text("log-until"), until),
                (text("revocations"), int(revocation_count as i64)),
                (text("connections"), int(conns_of(x, peer).len() as i64)),
                (text("devices"), int(settings.devices.len() as i64)),
                (text("reports"), int(settings.reports.len() as i64)),
                (text("from"), int(settings.from.len() as i64)),
                (text("config"), int(settings.config.len() as i64)),
                (text("renewals"), int(renewals_of(x, peer).len() as i64)),
            ]),
        ),
    ]))
}

fn peer_arg(c: &Call) -> Result<Vec<u8>, CallError> {
    let [Value::Bytes(p)] = c.args.as_slice() else {
        return Err(call_error(CODE_BAD_REQUEST, Some("[peer-id]")));
    };
    parse_peer_id(p).map_err(|_| call_error(CODE_BAD_REQUEST, Some("not a valid peer ID")))?;
    Ok(p.clone())
}

/// What the methods need, from a node of `node.json`.
pub fn privacy_ctx(n: &NodeSetup, s: &Arc<AdminState>) -> PrivacyCtx {
    PrivacyCtx {
        access: n.access.clone(),
        revocations: n.revocations.clone(),
        audit: n.audit.clone(),
        keys: key_cache_of(&n.handshake),
        admin: s.clone(),
        lookup: n.lookup.clone(),
        invites: crate::invites::invite_shared(n),
    }
}

/// The three methods for a node from `node.json`.
pub fn admin_privacy_methods(
    n: &NodeSetup,
    s: &Arc<AdminState>,
    ids: AdminPrivacyIds,
) -> Vec<ServiceMethod> {
    let x = Arc::new(privacy_ctx(n, s));
    let method = |name: &str, id: u64, f: fn(&PrivacyCtx, &[u8]) -> Result<Value, CallError>| {
        let x = x.clone();
        ServiceMethod {
            name: name.into(),
            id,
            handler: handler(move |c: Call| {
                let x = x.clone();
                async move { f(&x, &peer_arg(&c)?) }
            }),
            describe: crate::schema::admin_describe(name),
        }
    };
    vec![
        method("admin.privacy.export", ids.export, privacy_export),
        method("admin.privacy.delete", ids.delete, privacy_delete),
        ServiceMethod {
            name: "admin.privacy.log".into(),
            id: ids.log,
            handler: stream_handler(KIND_OUTPUT, move |c: Call, _i: Input, o: Output| {
                privacy_log(x.clone(), c, o)
            }),
            describe: crate::schema::admin_describe("admin.privacy.log"),
        },
    ]
}

/// Sends all entries of the audit log for a peer, oldest first; the result is their number.
async fn privacy_log(x: Arc<PrivacyCtx>, c: Call, o: Output) -> Result<Value, CallError> {
    let p = peer_log(&x, &peer_arg(&c)?);
    let mut n = 0;
    for day in &p.days {
        let entries = peer_day(&x, &p, day.as_deref());
        n += send_entries(&o, &entries).await?;
    }
    Ok(int(n as i64))
}
