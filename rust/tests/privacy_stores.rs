//! Export and deletion cover every store of a node that names a peer (SPEC 13.4, PLANUNG RF26),
//! like js/src/privacy-stores.test.ts: own devices, `.from` of own tokens, node.json, address
//! records, failed setups. The last test reminds of the two methods when a new store appears.

use alligator::issue::{Grant, Root, create_root, issue_token, sign_revocation};
use alligator::run::{RunOptions, RunningNode, close_node, node_call, node_connect, run_node};
use alligator::*;
use serde_json::{Value as J, json};
use std::collections::BTreeSet;
use std::path::{Path, PathBuf};
use std::sync::Arc;

const AT: &str = "/ip4/127.0.0.1/tcp/4105";

fn peer(seed: u8) -> PeerId {
    identity(seed).peer_id
}

fn identity(seed: u8) -> Identity {
    create_identity(&[seed; 32], Profile::Classic).unwrap()
}

fn root(seed: u8) -> Root {
    create_root(&[seed; 32], Profile::Classic).unwrap()
}

fn ma(s: &str) -> Vec<u8> {
    parse_multiaddr(s).unwrap()
}

fn t(s: &str) -> Value {
    Value::Text(s.into())
}

fn b(x: &[u8]) -> Value {
    Value::Bytes(x.to_vec())
}

fn p(seed: u8) -> Value {
    b(&peer(seed).0)
}

fn n(x: u64) -> Value {
    Value::Int(x.into())
}

fn list(x: Vec<Value>) -> Value {
    Value::Array(x)
}

fn map(x: Vec<(&str, Value)>) -> Value {
    Value::Map(x.into_iter().map(|(k, v)| (t(k), v)).collect())
}

fn get(v: &Value, k: &str) -> Value {
    match v {
        Value::Map(m) => m.iter().find(|(x, _)| *x == t(k)).map(|(_, v)| v.clone()),
        _ => None,
    }
    .unwrap_or(Value::Null)
}

/// The same value, whatever the order of the keys in memory.
#[track_caller]
fn same(what: &str, got: Value, want: Value) {
    let (a, b) = (encode_value(&got).unwrap(), encode_value(&want).unwrap());
    assert!(a == b, "{what}: got {got:?}, want {want:?}");
}

struct Dir(PathBuf);

impl Drop for Dir {
    fn drop(&mut self) {
        let _ = std::fs::remove_dir_all(&self.0);
    }
}

fn folder(name: &str, seed: u8, cfg: J) -> Dir {
    let dir = std::env::temp_dir().join(format!("alligator-stores-{name}-{}", std::process::id()));
    let _ = std::fs::remove_dir_all(&dir);
    std::fs::create_dir_all(&dir).unwrap();
    std::fs::write(dir.join("node.seed"), format!("{seed:02x}").repeat(32)).unwrap();
    std::fs::write(dir.join("node.json"), cfg.to_string()).unwrap();
    Dir(dir)
}

struct Filled {
    dir: Dir,
    n: Arc<NodeSetup>,
    s: Arc<AdminState>,
    ticket: String,
    mine: TokenBundle,
    refs: Vec<Vec<u8>>,
    now: u64,
}

fn hold(holder: u8, right: &str) -> Grant {
    Grant {
        holder: peer(holder).0,
        rights: vec![right.into()],
        ..Grant::default()
    }
}

/// Node 2 with peer 5 in every store on disk; 6 and 8 are other peers. The invitation root of
/// peer 5, an own device of the node, has seed 15.
fn filled(name: &str) -> Filled {
    let p5 = peer_id_text(&peer(5));
    let ticket = ticket_text(&Ticket {
        peer_id: peer(5),
        addrs: vec![ma(AT)],
        static_ek: None,
    })
    .unwrap();
    let dir = folder(
        name,
        2,
        json!({"v": 1, "seed": "node.seed", "appKey": "test", "profile": "classic",
            "limits": {"datalogTimeMs": 1000},
            "roots": [root_id_text(&root(7).root_id), {"id": root_id_text(&root(15).root_id), "scope": {"groups": ["guests"]}}],
            "invite": {"groups": ["guests"]},
            "peers": {"anna": p5, "bert": peer_id_text(&peer(6)), "laptop": ticket},
            "connect": {"keep": [peer_id_text(&peer(6)), ticket]},
            "relay": {"use": [format!("/ip4/127.0.0.1/tcp/4106/alg-relay/{p5}")]},
            "dht": {"bootstrap": ["/ip4/127.0.0.1/udp/4107", format!("/ip4/127.0.0.1/udp/4108/alg-dht/{p5}")]}}),
    );
    let path = dir.0.join("node.json");
    let now = now_ms() as u64;
    // peer 6 excludes peer 5 from the network (2.6)
    let mut ring = create_key_ring("test");
    let six = identity(6);
    let signer = RenewalSigner::Identity {
        identity: &six,
        token: None,
    };
    let out = RenewalChange {
        out: vec![peer(5).0],
        ..Default::default()
    };
    let (entry, key) = make_renewal(&ring, &signer, now, &out, None).unwrap();
    // which counts here on the word of peer 13
    let on = RenewalTrust {
        by: vec![renewal_mark(&peer(13).0)],
        firm: vec![],
    };
    let r = take_renewal(&mut ring, &entry, &[key], now, |_, _| Some(on));
    assert_eq!(r, TakeResult::Ok);
    save_key_ring(&dir.0.join(RENEWALS_FILE), &ring).unwrap();
    // and this node has peer 7 on its list
    let entry = |of: u8, state| KeyTodoPeer {
        peer: peer(of),
        since: now,
        state,
    };
    let todo = KeyTodo {
        peers: vec![entry(5, KeyTodoState::Done), entry(7, KeyTodoState::Wait)],
        ..Default::default()
    };
    save_key_todo(&dir.0, &todo).unwrap();
    let n = Arc::new(node_from_config(&load_node_config(&path).unwrap(), now as i64).unwrap());
    let s = create_admin(
        n.identity.peer_id.clone(),
        Profile::Classic,
        0,
        Some(n.audit.clone()),
    );
    let device = |seed: u8, todo: Vec<(u64, u8)>| OwnDevice {
        peer: peer(seed).0,
        root_id: root(seed + 10).root_id,
        lost: false,
        todo: todo.into_iter().map(|(op, x)| (op, peer(x).0)).collect(),
    };
    let own = InviteDevices {
        devices: vec![device(5, vec![(0, 6)]), device(8, vec![(1, 5), (0, 6)])],
        gone: vec![(peer(6).0, peer(5).0), (peer(6).0, peer(9).0)],
    };
    write_atomic(
        &dir.0.join("invites").join("devices"),
        &encode_invite_devices(&own),
    )
    .unwrap();
    let held = |right: &str, from: u8, at: u64, devices: Vec<u8>, lost: Vec<u8>| {
        let tok = issue_token(&root(16), &hold(2, right)).unwrap();
        let r = keep_foreign_token(&path, &mut n.admin.lock().unwrap(), &root(16).root_id, &tok)
            .unwrap();
        let f = HeldFrom {
            peer: peer(from),
            at,
            devices: devices.into_iter().map(peer).collect(),
            lost: lost.into_iter().map(peer).collect(),
            key: false,
            guest: false,
            settled: false,
            inviter: None,
            back: None,
        };
        save_held_from(&path, &r, &f).unwrap();
        r
    };
    let refs = vec![
        held("a", 5, 1_700_000_000, vec![8], vec![]),
        held("b", 8, 1_700_000_001, vec![5, 9], vec![5]),
    ];
    held("c", 6, 1_700_000_002, vec![], vec![]);
    let mine = issue_token(&root(7), &hold(5, "echo")).unwrap();
    store_put(&mut n.access.store.lock().unwrap(), &mine).unwrap();
    let id = token_revocation_ids(&mine.token).unwrap().remove(0);
    let entry = sign_revocation(&root(7), 1, &id, 0).unwrap();
    let (r, _) = add_revocation(
        &mut n.revocations.lock().unwrap(),
        &entry,
        now as i64 / 1000,
    );
    assert_eq!(r, RevocationResult::Ok);
    let rec = create_address_record(&identity(5), &[ma(AT)], 3600, now, false).unwrap();
    let (r, _) = put_address_record(&mut n.lookup.book.lock().unwrap(), &rec, now);
    assert_eq!(r, PutResult::Ok);
    Filled {
        dir,
        n,
        s,
        ticket,
        mine,
        refs,
        now,
    }
}

/// The answer of `admin.privacy.export` or `.delete`.
fn ask(x: &Filled, m: &str, peer: Value) -> Value {
    let x = privacy_ctx(&x.n, &x.s);
    let Value::Bytes(peer) = peer else { panic!() };
    match m {
        "admin.privacy.export" => privacy_export(&x, &peer),
        _ => privacy_delete(&x, &peer),
    }
    .unwrap()
}

fn walk(dir: &Path, out: &mut Vec<PathBuf>) {
    for e in std::fs::read_dir(dir).unwrap() {
        let path = e.unwrap().path();
        if path.is_dir() {
            walk(&path, out);
        } else {
            out.push(path);
        }
    }
}

/// The files of the node that name the peer, as bytes, as hex or in text form.
fn files_naming(dir: &Path, peer: &PeerId) -> Vec<String> {
    let forms = [
        peer.0.clone(),
        hex::encode(&peer.0).into_bytes(),
        peer_id_text(peer).into_bytes(),
    ];
    let mut files = Vec::new();
    walk(dir, &mut files);
    let mut out: Vec<String> = files
        .iter()
        .filter(|f| {
            let raw = std::fs::read(f).unwrap();
            forms
                .iter()
                .any(|x| raw.windows(x.len()).any(|w| w == x.as_slice()))
        })
        .map(|f| {
            let rel = f.strip_prefix(dir).unwrap();
            rel.to_string_lossy().replace('\\', "/")
        })
        .collect();
    out.sort();
    out
}

// Who invited, when another of its devices has renewed the token, and who gave a counter-token (11.4,
// PLANUNG IW1, IW3).
#[test]
fn the_export_names_who_invited_and_who_gave_a_counter_token() {
    let x = filled("inviter");
    let keep = |right: &str, who: u8, at: u64, inviter: Option<u8>, back: Option<&str>| {
        let path = x.dir.0.join("node.json");
        let tok = issue_token(&root(16), &hold(2, right)).unwrap();
        let mut node = x.n.admin.lock().unwrap();
        let r = keep_foreign_token(&path, &mut node, &root(16).root_id, &tok).unwrap();
        let f = HeldFrom {
            peer: peer(who),
            at,
            devices: vec![],
            lost: vec![],
            key: false,
            guest: false,
            settled: false,
            inviter: inviter.map(peer),
            back: back.map(Into::into),
        };
        save_held_from(&path, &r, &f).unwrap();
        r
    };
    let id = "00112233445566ff";
    let fits = get(&admin_describe("admin.privacy.export").unwrap(), "result");
    for (r, who, time, about, more) in [
        (
            keep("d", 8, 1, Some(14), None),
            8,
            1,
            14,
            ("inviter", p(14)),
        ),
        (keep("e", 12, 2, None, Some(id)), 12, 2, 12, ("back", t(id))),
    ] {
        let e = ask(&x, "admin.privacy.export", p(about));
        let want = map(vec![
            ("ref", b(&r)),
            ("peer", p(who)),
            ("time", n(time)),
            ("devices", list(vec![])),
            ("lost", list(vec![])),
            ("key", Value::Bool(false)),
            more,
        ]);
        same(
            &format!("from of {about}"),
            get(&e, "from"),
            list(vec![want]),
        );
        assert_eq!(check_schema(&fits, &e), None);
    }
}

#[test]
fn the_export_names_every_store_with_the_peer() {
    let x = filled("export");
    let e = ask(&x, "admin.privacy.export", p(5));
    let p5 = peer_id_text(&peer(5));
    let device = vec![("root", b(&root(15).root_id)), ("lost", Value::Bool(false))];
    same("devices", get(&e, "devices"), list(vec![map(device)]));
    let report = |to: u8, about: u8, kind: &str| {
        map(vec![("to", p(to)), ("about", p(about)), ("kind", t(kind))])
    };
    same(
        "reports",
        get(&e, "reports"),
        list(vec![
            report(5, 6, "revoke"),
            report(8, 5, "lost"),
            report(6, 5, "gone"),
        ]),
    );
    let from = |r: &[u8], who: u8, time: u64, devices: Vec<Value>, lost: Vec<Value>| {
        let v = map(vec![
            ("ref", b(r)),
            ("peer", p(who)),
            ("time", n(time)),
            ("devices", list(devices)),
            ("lost", list(lost)),
            ("key", Value::Bool(false)),
        ]);
        (r.to_vec(), v)
    };
    let mut want = vec![
        from(&x.refs[0], 5, 1_700_000_000, vec![p(8)], vec![]),
        from(&x.refs[1], 8, 1_700_000_001, vec![p(5), p(9)], vec![p(5)]),
    ];
    want.sort_by(|a, b| a.0.cmp(&b.0));
    same(
        "from",
        get(&e, "from"),
        list(want.into_iter().map(|(_, v)| v).collect()),
    );
    let entry = |path: &str, value: &str| map(vec![("path", t(path)), ("value", t(value))]);
    same(
        "config",
        get(&e, "config"),
        list(vec![
            entry("roots[1]", &root_id_text(&root(15).root_id)),
            entry("peers.anna", &p5),
            entry("peers.laptop", &x.ticket),
            entry("connect.keep[1]", &x.ticket),
            entry(
                "relay.use[0]",
                &format!("/ip4/127.0.0.1/tcp/4106/alg-relay/{p5}"),
            ),
            entry(
                "dht.bootstrap[1]",
                &format!("/ip4/127.0.0.1/udp/4108/alg-dht/{p5}"),
            ),
        ]),
    );
    let record = map(vec![
        ("addresses", list(vec![t(AT)])),
        ("time", n(x.now)),
        ("until", n(x.now + 3_600_000)),
    ]);
    same("records", get(&e, "records"), list(vec![record]));
    same("attempts", get(&e, "attempts"), list(vec![]));
    let renewals = |of: u8, [out, time, waiting]: [Value; 3], signed, passed| {
        let want = list(vec![map(vec![
            ("out", out),
            ("time", time),
            ("waiting", waiting),
            ("signed", list(signed)),
            ("passed", list(passed)),
        ])]);
        let e = ask(&x, "admin.privacy.export", p(of));
        same(&format!("renewals of {of}"), get(&e, "renewals"), want);
    };
    let (no, now) = (|| Value::Null, || n(x.now));
    renewals(5, [Value::Bool(true), now(), no()], vec![], vec![]);
    renewals(6, [no(), no(), no()], vec![now()], vec![]);
    renewals(13, [no(), no(), no()], vec![], vec![now()]);
    renewals(7, [no(), no(), now()], vec![], vec![]);
    // of what came on the word of peer 14 only the exclusions are left
    let marks = [(1, 2), (2, 1), (3, 2)];
    let marks = marks.map(|(b, before)| LeftMark {
        who: [b; 16],
        at: x.now - before,
        own: b == 1,
    });
    x.n.keys.ring.lock().unwrap().left.push(LeftMarks {
        by: renewal_mark(&peer(14).0),
        marks: marks.to_vec(),
    });
    let passed = vec![n(x.now - 1), n(x.now - 2)];
    renewals(14, [no(), no(), no()], vec![], passed);
    same("revocations", get(&e, "revocations"), n(1));
    let fits = get(&admin_describe("admin.privacy.export").unwrap(), "result");
    for of in [5, 6, 7, 13] {
        let e = ask(&x, "admin.privacy.export", p(of));
        assert_eq!(check_schema(&fits, &e), None, "peer {of}");
    }
    // a peer the node does not know: every part is there, and empty
    let parts = [
        "tokens",
        "log",
        "connections",
        "keys",
        "invites",
        "devices",
        "reports",
        "from",
        "config",
        "records",
        "attempts",
        "renewals",
    ];
    let mut empty = vec![
        ("peer-id", p(11)),
        ("log-total", n(0)),
        ("revocations", n(0)),
    ];
    empty.extend(parts.map(|k| (k, list(vec![]))));
    same(
        "unknown peer",
        ask(&x, "admin.privacy.export", p(11)),
        map(empty),
    );
}

#[test]
fn the_export_names_the_exclusions_left_of_renewals_that_no_longer_count() {
    let x = filled("left");
    let (thief, seven) = (root(29), root(27));
    let from = vec![renewal_mark(&peer(13).0)];
    let take = |signer: &Root, at: u64, by: &[[u8; 16]], out: Vec<Vec<u8>>| {
        let change = RenewalChange {
            out,
            ..Default::default()
        };
        let (of, signer) = (create_key_ring("test"), RenewalSigner::Root(signer));
        let (e, key) = make_renewal(&of, &signer, at, &change, None).unwrap();
        let trust = RenewalTrust {
            by: by.to_vec(),
            firm: vec![],
        };
        let mut ring = x.n.keys.ring.lock().unwrap();
        let got = take_renewal(&mut ring, &e, &[key], x.now, |_, _| Some(trust));
        assert_eq!(got, TakeResult::Ok);
    };
    take(&thief, x.now - 3000, &from, vec![peer(21).0, peer(22).0]);
    take(&thief, x.now - 2000, &from, vec![peer(23).0]);
    take(&seven, x.now - 1000, &[], vec![thief.root_id.clone()]);
    let of = |id: &[u8]| get(&ask(&x, "admin.privacy.export", b(id)), "renewals");
    let want = |out, time, passed: &[u64]| {
        list(vec![map(vec![
            ("out", out),
            ("time", time),
            ("waiting", Value::Null),
            ("signed", list(vec![])),
            ("passed", list(passed.iter().map(|at| n(*at)).collect())),
        ])])
    };
    let passed = [x.now, x.now - 2000, x.now - 3000];
    let on_its_word = want(Value::Null, Value::Null, &passed);
    same("on its word", of(&peer(13).0), on_its_word);
    let excluded = want(Value::Bool(true), n(x.now - 1000), &[]);
    same("its signer", of(&thief.root_id), excluded);
}

#[test]
fn the_deletion_says_what_stays() {
    let x = filled("delete");
    let dir = &x.dir.0;
    let mut stay = vec!["invites/devices".to_string(), "node.json".to_string()];
    stay.push(KEY_TODO_FILE.to_string());
    stay.extend(
        x.refs
            .iter()
            .map(|r| format!("held/{}.from", hex::encode(r))),
    );
    stay.sort();
    let mut before = stay.clone();
    before.push(format!("tokens/{}", hex::encode(token_ref(&x.mine.token))));
    assert_eq!(files_naming(dir, &peer(5)), before);
    let deleted = |tokens: u64, records: u64| {
        map(vec![
            ("tokens", n(tokens)),
            ("keys", n(0)),
            ("invites", n(0)),
            ("records", n(records)),
            ("attempts", n(0)),
        ])
    };
    let d = ask(&x, "admin.privacy.delete", p(5));
    same("deleted", get(&d, "deleted"), deleted(1, 1));
    same(
        "retained",
        get(&d, "retained"),
        map(vec![
            ("log", n(0)),
            ("log-until", Value::Null),
            ("revocations", n(1)),
            ("connections", n(0)),
            ("devices", n(1)),
            ("reports", n(3)),
            ("from", n(2)),
            ("config", n(6)),
            ("renewals", n(1)),
        ]),
    );
    assert_eq!(files_naming(dir, &peer(5)), stay);
    let record = |of: &PeerId| {
        get_address_record(&mut x.n.lookup.book.lock().unwrap(), of, now_ms() as u64).is_some()
    };
    assert!(!record(&peer(5)), "the address record is still there");
    let again = ask(&x, "admin.privacy.delete", p(5));
    same("again", get(&again, "deleted"), deleted(0, 0));
    // the own record is no data about another peer: it stays for $lookup
    own_record(&x.n.lookup, now_ms() as u64).unwrap();
    let own = ask(&x, "admin.privacy.delete", p(2));
    same("own record", get(&get(&own, "deleted"), "records"), n(0));
    assert!(record(&peer(2)), "the own record is gone");
}

struct Running {
    n: RunningNode,
    _dir: Dir,
}

impl Drop for Running {
    fn drop(&mut self) {
        close_node(&self.n);
    }
}

async fn running(name: &str, seed: u8, admin: bool) -> Running {
    let dir = folder(
        name,
        seed,
        json!({"v": 1, "seed": "node.seed", "appKey": "test", "profile": "classic",
            "listen": ["/ip4/127.0.0.1/tcp/0"], "mdns": false, "local": false,
            "connect": {"lookup": false}, "limits": {"datalogTimeMs": 1000},
            "roots": [root_id_text(&root(7).root_id)]}),
    );
    let path = dir.0.join("node.json");
    if admin {
        let g = Grant {
            holder: peer(seed).0,
            prefixes: vec!["admin.".into()],
            ..Grant::default()
        };
        save_held(&held_dir(&path), &issue_token(&root(7), &g).unwrap()).unwrap();
    }
    let opts = RunOptions {
        dial_loopback: true,
        ..RunOptions::default()
    };
    let n = run_node(&path, opts).await.unwrap();
    Running { n, _dir: dir }
}

#[tokio::test]
async fn failed_setups_with_their_addresses_are_in_both_methods() {
    let a = running("node", 1, false).await;
    let c = running("caller", 3, true).await;
    let to = |s: &str| ConnectOptions {
        addrs: vec![ma(s)],
        ..ConnectOptions::default()
    };
    let port = a.n.addresses[0].rsplit(':').next().unwrap();
    node_connect(
        &c.n,
        &a.n.peer_id,
        &to(&format!("/ip4/127.0.0.1/tcp/{port}")),
    )
    .await
    .unwrap();
    let call = async |m: &str| {
        node_call(
            &c.n,
            &a.n.peer_id,
            m,
            vec![p(5)],
            &ConnectOptions::default(),
        )
        .await
        .unwrap()
    };
    // nothing listens on port 1
    let nobody = "/ip4/127.0.0.1/tcp/1";
    assert!(node_connect(&a.n, &peer(5), &to(nobody)).await.is_err());
    let tried = map(vec![
        ("dial", n(1)),
        ("punch", n(0)),
        ("addresses", list(vec![t(nobody)])),
    ]);
    let e = call("admin.privacy.export").await;
    same("attempts", get(&e, "attempts"), list(vec![tried]));
    let d = call("admin.privacy.delete").await;
    same("deleted", get(&get(&d, "deleted"), "attempts"), n(1));
    let e = call("admin.privacy.export").await;
    same("attempts after", get(&e, "attempts"), list(vec![]));
    let d = call("admin.privacy.delete").await;
    same("deleted again", get(&get(&d, "deleted"), "attempts"), n(0));
}

const CONN: &str = "ends with the connection, which is under connections";
const COUNT: &str = "counter of a limit by IP address, without a peer ID";
const APP: &str = "belongs to the application, not to the node";

/// Every place that writes files, and every map by text, bytes or peer ID in the state of a
/// node, with where the two methods have it, or why it is not theirs.
const STORES: &[(&str, &str)] = &[
    ("file access", "tokens/: tokens"),
    (
        "file admin_write",
        "node.json: config; access.datalog names only groups",
    ),
    ("file audit_days", "audit/: log, by pseudonym"),
    ("file config_load", "node.seed: the node itself"),
    ("file dht_cache", "dht.cache: dht"),
    ("file invite_devices", "invites/devices: devices, reports"),
    ("file invite_records", "invites/<id>: invites"),
    ("file invites", "invites/root.seed: the node itself"),
    ("file key_todo", "renewals.todo: renewals"),
    (
        "file mandate_log",
        "mandates for partners (root IDs) next to a root key, not in the folder of a node",
    ),
    ("file node", "held/: the own tokens; <ref>.from: from"),
    ("file renewals_file", "renewals.key: renewals"),
    (
        "file revocation_log",
        "log of revocations next to a root key, not in the folder of a node",
    ),
    (
        "file revocations",
        "revocations/: revocations; roots/<id>.pq: keys of roots",
    ),
    ("file update", APP),
    ("access.entries", "tokens"),
    ("access.conns", CONN),
    (
        "access.known",
        "from invites/devices and held/<ref>.from: devices, from",
    ),
    ("access.changed", "from invites/<id>: invites"),
    ("addrrecord.entries", "records"),
    ("authorizer.revoked", "revocations"),
    (
        "authorizer.peers",
        "the presented ones of tokens, until the connection ends",
    ),
    ("authorizer.cache", "decisions, at most 1 min"),
    ("authorizer.group_cache", "decisions, at most 1 min"),
    (
        "authorizer.busy",
        "counter of checks that took too long or cost much, at most 1 min",
    ),
    (
        "authorizer.rights",
        "from access.datalog: groups and their methods, no peer",
    ),
    ("authorizer.methods", "methods in authorizer.rights"),
    ("balance.m", APP),
    (
        "config.forward",
        "own targets of node.json, by name: config",
    ),
    ("connmgr.states", CONN),
    ("connmgr.backoff", "attempts"),
    ("connmgr.hints", "attempts"),
    ("connmgr.tcp_first", "attempts"),
    ("connmgr.tickets", "from peers and connect.keep: config"),
    ("connmgr_punch.running", CONN),
    ("connmgr_punch.timers", "timers of kept peers: config"),
    ("bencode.BencodeDict", "one packet"),
    ("dht_check.failed", "dht-verify"),
    ("dht_check.sources", COUNT),
    ("dht_guard.counts", COUNT),
    (
        "dht_guard.nets",
        "networks of the requests of the last 2 min",
    ),
    ("dht_guard.seen", "nonces of packets, at most minutes"),
    ("dht_service.open", "own requests, at most seconds"),
    ("dht_service.pings", "own requests, at most seconds"),
    (
        "dht_service.later",
        "own requests that wait for seconds, deleted with the contact",
    ),
    (
        "dht_service.asked",
        "addresses asked, without a peer ID, 5 min",
    ),
    (
        "dht_service.silent",
        "IDs of contacts, deleted with the contact",
    ),
    (
        "dht_store.entries",
        "entries for others: the node cannot tell whose they are",
    ),
    ("dht_store.sources", COUNT),
    (
        "dht_verify.peers",
        "dht-verify; its tokens are under tokens until the connection ends",
    ),
    (
        "dht_verify.open",
        "checks that wait or run, at most minutes",
    ),
    (
        "dht_verify.ended",
        "peers that dht.cache drops, at most until its next check",
    ),
    ("dial_limits.per_ip", COUNT),
    ("discover.seen", "one search"),
    (
        "discover.quiet",
        "peer ID and time of an mDNS question, 10 min",
    ),
    ("distribute.measured", APP),
    ("distribute.turns", APP),
    ("distribute.dialed", APP),
    ("distribute.dialing", APP),
    ("guests.tries", COUNT),
    ("guests.from", CONN),
    ("guests.to", CONN),
    ("guests.pairs", CONN),
    (
        "invite_confirm.waiting",
        "a redemption that waits for a person, at most 110 s",
    ),
    ("invite_redeem.fails", COUNT),
    ("invite_redeem.shares", "counter per relay, no address"),
    ("key_trust.named", "node.json: config"),
    ("limits.per_ip", CONN),
    ("limits.per_peer", CONN),
    ("limits.rate", COUNT),
    ("limits.key_fetches", COUNT),
    ("lookup.conns", CONN),
    ("mainline_service.open", "own requests, at most seconds"),
    ("manifest.entries", CONN),
    (
        "nat.last",
        "addresses of a caller that were dialed back, for a limit of 1 min",
    ),
    ("netchange.mdns_quiet", "the same as discover.quiet"),
    ("pool.conns", CONN),
    ("pool.dialing", "a running setup, at most 15 s"),
    ("pq.keys", "keys"),
    (
        "punch.calls",
        "times of calls per peer, for a limit of 1 min",
    ),
    ("punch.pending", "a running hole punching, at most 10 s"),
    ("punch.Waiters", "a running hole punching, at most 10 s"),
    ("punch_wait.PunchWaits", "attempts"),
    (
        "quic_node.dial",
        "the own ports to dial from, by the own address",
    ),
    (
        "reach.peers",
        "helpers of the running check, at most seconds",
    ),
    ("relay.reservations", CONN),
    ("renewals.keys", "the keys of the network"),
    (
        "renewals_ring.Words",
        "as hashes, only while the ring is put in order",
    ),
    (
        "renewals_ring.keys",
        "the keys of the network, only while the ring is put in order",
    ),
    (
        "revocations.asked",
        "who was asked for revocations lately, at most two intervals (30 min)",
    ),
    ("revocations.roots", "revocations"),
    ("rpc.own", "the own tokens"),
    (
        "rpc.shown",
        "refs of the own tokens presented over this connection",
    ),
    ("schema.enums", "values of one check against a schema"),
    (
        "call_node.balancers",
        "names under peers in node.json: config",
    ),
    ("call_node.peers", "from peers in node.json: config"),
    ("peers.PeerLists", "peers in node.json: config"),
    (
        "held_watch.ends",
        "token-refs of the own tokens in held/: from",
    ),
    (
        "run.renew_attempts",
        "own tokens and the time of the last renewal",
    ),
    ("update.files", APP),
    ("websocket.headers", "one request"),
];

/// Name of a field or type alias that is a map or set by anything but a number: text, bytes, peer
/// ID, or a type with a name of its own that may hold one.
fn store_field(line: &str) -> Option<&str> {
    let l = line.trim_start();
    let (name, of) = match l.strip_prefix("pub type ").or(l.strip_prefix("type ")) {
        Some(alias) => alias.split_once(" = ")?,
        None => {
            if l == line {
                return None; // a field is indented
            }
            let l = match l.strip_prefix("pub") {
                Some(r) if r.starts_with('(') => r.split_once(") ")?.1,
                Some(r) => r.trim_start(),
                None => l,
            };
            l.split_once(": ")?
        }
    };
    let plain = name.chars().all(|c| c.is_ascii_alphanumeric() || c == '_');
    let numbers = ["usize", "u64", "u32", "u16"];
    let is_map = ["HashMap<", "BTreeMap<", "HashSet<", "BTreeSet<"]
        .iter()
        .any(|m| {
            of.match_indices(m)
                .any(|(i, _)| !numbers.iter().any(|k| of[i + m.len()..].starts_with(k)))
        });
    // not a parameter (by reference) or a value
    (plain
        && is_map
        && !of.starts_with('&')
        && !of.contains("::new")
        && (of.ends_with(',') || of.ends_with(';')))
    .then_some(name)
}

#[test]
fn a_new_store_belongs_into_both_methods() {
    let writes = [
        "fs::write(",
        "File::create(",
        "OpenOptions::new(",
        "write_atomic(",
        "write_private(",
    ];
    let src = Path::new(env!("CARGO_MANIFEST_DIR")).join("src");
    let mut found = BTreeSet::new();
    for e in std::fs::read_dir(src).unwrap() {
        let path = e.unwrap().path();
        if path.extension().is_none_or(|x| x != "rs") {
            continue;
        }
        let name = path.file_stem().unwrap().to_string_lossy().into_owned();
        for line in std::fs::read_to_string(&path).unwrap().lines() {
            if writes.iter().any(|w| line.contains(w)) {
                found.insert(format!("file {name}"));
            }
            if let Some(f) = store_field(line) {
                found.insert(format!("{name}.{f}"));
            }
        }
    }
    let known: BTreeSet<String> = STORES.iter().map(|(k, _)| k.to_string()).collect();
    let new: Vec<_> = found.difference(&known).collect();
    assert!(
        new.is_empty(),
        "new store {new:?}: if it keeps a peer ID or an IP address, it belongs into admin.privacy.export and .delete and into SPEC 13.1, 13.3 and 13.4 (also in TS and Go); then enter it in STORES with the reason"
    );
    let gone: Vec<_> = known.difference(&found).collect();
    assert!(
        gone.is_empty(),
        "{gone:?} gone from the code: take it out of STORES"
    );
}
