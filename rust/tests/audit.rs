//! Audit log against vectors/audit.json and from real connections (step 3.6).

use alligator::*;
use biscuit_auth::{Algorithm, Biscuit, PrivateKey};
use serde_json::Value as J;
use std::path::PathBuf;
use std::sync::{Arc, Mutex};
use std::time::Duration;
use tokio::io::AsyncWriteExt;
use tokio::net::TcpListener;

fn vectors() -> J {
    let p = concat!(env!("CARGO_MANIFEST_DIR"), "/../spec/vectors/audit.json");
    serde_json::from_str(&std::fs::read_to_string(p).unwrap()).unwrap()
}

fn unhex(s: &str) -> Vec<u8> {
    hex::decode(s).unwrap()
}

fn entry_hex(e: &AuditEntry) -> String {
    hex::encode(encode_value(&audit_entry_value(e)).unwrap())
}

#[test]
fn vectors_match() {
    let v = vectors();
    let key = unhex(v["logKey"].as_str().unwrap());
    for p in v["pseudonyms"].as_array().unwrap() {
        let got = audit_pseudonym(&key, &unhex(p["peerId"].as_str().unwrap()));
        assert_eq!(hex::encode(got), p["pseudonym"]);
    }
    for x in v["ips"].as_array().unwrap() {
        let input = x["input"].as_str().unwrap();
        let c = canonical_ip(input);
        assert_eq!(c.as_deref(), x["canonical"].as_str(), "{input}");
        if let Some(c) = c {
            assert_eq!(truncate_ip(&c), x["truncated"].as_str().unwrap(), "{input}");
        }
    }
    for e in v["entries"].as_array().unwrap() {
        let entry = AuditEntry {
            time: e["time"].as_i64().unwrap(),
            kind: e["kind"].as_str().unwrap().into(),
            peer: e["peer"].as_str().map(unhex),
            ip: e["ip"].as_str().map(String::from),
            detail: e["detail"].as_str().unwrap().into(),
        };
        assert_eq!(entry_hex(&entry), e["cbor"]);
        let back =
            audit_entry_from_value(&decode_value(&unhex(e["cbor"].as_str().unwrap())).unwrap());
        assert_eq!(back, Some(entry));
    }
    let bad = Value::Array(vec![
        Value::Int(1),
        Value::Text("unknown".into()),
        Value::Null,
        Value::Null,
        Value::Text(String::new()),
    ]);
    assert_eq!(audit_entry_from_value(&bad), None);
}

fn run_steps(steps: &[J], l: &mut AuditLog, read: fn(&AuditLog, i64) -> Vec<AuditEntry>) {
    for (i, s) in steps.iter().enumerate() {
        if let Some(a) = s.get("add") {
            let peer = a["peer"].as_str().map(unhex);
            let got = audit(
                l,
                a["kind"].as_str().unwrap(),
                peer.as_deref(),
                a["ip"].as_str(),
                a["detail"].as_str().unwrap(),
                s["at"].as_i64().unwrap(),
            );
            assert_eq!(got, s["expect"], "step {i}");
        } else if let Some(p) = s.get("prune") {
            prune_audit(l, p.as_i64().unwrap());
        } else {
            let got: Vec<String> = read(l, 0).iter().map(entry_hex).collect();
            let want: Vec<String> = s["entries"]
                .as_array()
                .unwrap()
                .iter()
                .map(|x| x.as_str().unwrap().to_string())
                .collect();
            assert_eq!(got, want, "step {i}");
        }
    }
}

fn opts(v: &J, dir: Option<PathBuf>) -> AuditOptions {
    AuditOptions {
        dir,
        rate: v["log"]["rate"].as_u64().unwrap() as usize,
        key: Some(unhex(v["logKey"].as_str().unwrap())),
        ..Default::default()
    }
}

#[test]
fn sequence() {
    let v = vectors();
    let t0 = v["log"]["steps"][0]["at"].as_i64().unwrap();
    let mut l = create_audit_log(opts(&v, None), t0).unwrap();
    run_steps(v["log"]["steps"].as_array().unwrap(), &mut l, audit_entries);
}

/// Other periods and a full day, in memory and on disk (PLANUNG LF1, LF5).
#[test]
fn sequences_with_other_periods() {
    let v = vectors();
    let all = v["logs"].as_array().unwrap();
    assert!(!all.is_empty());
    for s in all {
        let num = |k: &str| s[k].as_u64().unwrap();
        let steps = s["steps"].as_array().unwrap();
        let t0 = steps[0]["at"].as_i64().unwrap();
        let open = |dir: Option<PathBuf>| {
            let o = AuditOptions {
                dir,
                log: Some(LogConfig {
                    keep_days: num("keepDays") as u32,
                    ip_days: num("ipDays") as u32,
                    access: s["access"].as_bool().unwrap_or(false),
                }),
                rate: num("rate") as usize,
                day_bytes: num("dayBytes") as usize,
                key: Some(unhex(v["logKey"].as_str().unwrap())),
            };
            create_audit_log(o, t0).unwrap()
        };
        println!("{}", s["name"]);
        run_steps(steps, &mut open(None), audit_entries);
        let dir = temp_dir("periods");
        run_steps(steps, &mut open(Some(dir.0.clone())), read_audit);
    }
}

struct Dir(PathBuf);

impl Drop for Dir {
    fn drop(&mut self) {
        let _ = std::fs::remove_dir_all(&self.0);
    }
}

/// An empty folder that goes away after the test.
fn temp_dir(name: &str) -> Dir {
    let dir = std::env::temp_dir().join(format!("alligator-audit-{name}-{}", std::process::id()));
    let _ = std::fs::remove_dir_all(&dir);
    std::fs::create_dir_all(&dir).unwrap();
    Dir(dir)
}

/// 2027-01-01T00:00:00Z
const T0: i64 = 1_798_761_600_000;

fn open(dir: &Dir, keep_days: u32, ip_days: u32, now: i64) -> AuditLog {
    let o = AuditOptions {
        dir: Some(dir.0.clone()),
        log: Some(LogConfig {
            keep_days,
            ip_days,
            access: false,
        }),
        ..Default::default()
    };
    create_audit_log(o, now).unwrap()
}

fn details(entries: &[AuditEntry]) -> Vec<&str> {
    entries.iter().map(|e| e.detail.as_str()).collect()
}

/// PLANUNG LF5
#[test]
fn a_day_stays_full_after_a_restart_and_old_entries_stay() {
    let dir = temp_dir("full");
    let open = || {
        let o = AuditOptions {
            dir: Some(dir.0.clone()),
            day_bytes: 100,
            ..Default::default()
        };
        create_audit_log(o, T0 + 1000).unwrap()
    };
    let put = |l: &mut AuditLog, at: i64| audit(l, "forbidden", None, None, "contacts.put", at);
    let entry = |time: i64| AuditEntry {
        time,
        kind: "forbidden".into(),
        peer: None,
        ip: None,
        detail: "contacts.put".into(),
    };
    let size = entry_hex(&entry(T0)).len() / 2;
    let fits = (100 / size) as i64;
    let mut l = open();
    for i in 0..fits + 5 {
        let want = if i < fits { "ok" } else { "dropped" };
        assert_eq!(put(&mut l, T0 + i), want, "{i}");
    }
    let mut again = open();
    assert_eq!(put(&mut again, T0 + 2000), "dropped");
    let want: Vec<AuditEntry> = (0..fits).map(|i| entry(T0 + i)).collect();
    assert_eq!(read_audit(&again, 0), want);
    assert_eq!(put(&mut again, T0 + DAY_MS), "ok");
    let next: Vec<(String, String)> = read_audit(&again, T0 + DAY_MS)
        .into_iter()
        .map(|e| (e.kind, e.detail))
        .collect();
    let row = |k: &str, d: &str| (k.to_string(), d.to_string());
    assert_eq!(
        next,
        [row("dropped", "1"), row("forbidden", "contacts.put")]
    );
}

/// PLANUNG LF6
#[test]
fn cleanup_reads_only_the_days_in_which_something_is_due() {
    let dir = temp_dir("days");
    let mut l = open(&dir, 60, 7, T0);
    let put = |l: &mut AuditLog, ip: &str, at: i64| {
        assert_eq!(audit(l, "rejected", None, Some(ip), "rate", at), "ok");
    };
    for i in 0..20 {
        put(&mut l, "192.0.2.7", T0 + i * DAY_MS);
    }
    let mark = || std::fs::read_to_string(dir.0.join("truncated")).unwrap();
    let ips = |l: &AuditLog| -> Vec<String> {
        let entries = read_audit(l, 0).into_iter();
        entries.map(|e| e.ip.unwrap()).collect()
    };
    let now = T0 + 20 * DAY_MS;
    prune_audit(&mut l, now);
    // days 0 to 11 are over for more than 7 days
    assert_eq!(mark(), "2027-01-12\n");
    let mut want = vec!["192.0.2.0/24"; 13];
    want.extend(["192.0.2.7"; 7]);
    assert_eq!(ips(&l), want);
    // A done day is not read again, not even after a restart: a broken end there stays.
    let day3 = dir.0.join("2027-01-04");
    let whole = std::fs::read(&day3).unwrap();
    let broken = [&whole[..], &[0x85, 0xff]].concat();
    std::fs::write(&day3, &broken).unwrap();
    let mut again = open(&dir, 60, 7, now + DAY_MS);
    assert_eq!(std::fs::read(&day3).unwrap(), broken);
    assert_eq!(mark(), "2027-01-13\n");
    // A shorter period truncates the days since, a longer one brings nothing back.
    open(&dir, 60, 0, now);
    assert_eq!(mark(), "2027-01-19\n");
    let all_truncated = |l: &AuditLog| ips(l).iter().all(|ip| ip == "192.0.2.0/24");
    assert!(all_truncated(&again));
    open(&dir, 60, 60, now);
    assert_eq!(mark(), "2027-01-19\n");
    // A clock that was set back writes into a done day: its new addresses are truncated later.
    put(&mut again, "192.0.2.9", T0 + 5 * DAY_MS + 5);
    assert_eq!(mark(), "2027-01-05\n");
    prune_audit(&mut again, now);
    assert!(all_truncated(&again));
    // Without the mark, or with a broken one, every day is read once.
    std::fs::write(dir.0.join("truncated"), "yesterday").unwrap();
    open(&dir, 60, 7, now);
    assert_eq!(mark(), "2027-01-12\n");
    assert_eq!(std::fs::read(&day3).unwrap(), whole);
    // Nor does a mark that looks like a day but is none.
    put(&mut again, "192.0.2.9", T0 + 5 * DAY_MS + 6);
    std::fs::write(dir.0.join("truncated"), "2027-99-99").unwrap();
    assert!(all_truncated(&open(&dir, 60, 7, now)));
    assert_eq!(mark(), "2027-01-12\n");
}

/// PLANUNG LF4
#[test]
fn a_log_key_stays_until_its_successor_is_older_than_keep_days() {
    let dir = temp_dir("keys");
    let mut l = open(&dir, 90, 7, T0);
    let peer = [3u8; 34];
    for day in [0, 31, 62] {
        audit(
            &mut l,
            "forbidden",
            Some(&peer),
            None,
            "echo",
            T0 + day * DAY_MS,
        );
    }
    // log-keys, and entries that one of them names
    let state = |l: &AuditLog| {
        let names: Vec<_> = l
            .keys
            .iter()
            .map(|k| audit_pseudonym(&k.1, &peer))
            .collect();
        let entries = read_audit(l, 0).into_iter();
        let known = entries.filter(|e| names.contains(e.peer.as_ref().unwrap()));
        (l.keys.len(), known.count())
    };
    assert_eq!(state(&l), (3, 3));
    assert_eq!(state(&open(&dir, 90, 7, T0 + 90 * DAY_MS)), (3, 3));
    prune_audit(&mut l, T0 + 121 * DAY_MS);
    assert_eq!(state(&l), (3, 2));
    prune_audit(&mut l, T0 + 121 * DAY_MS + 1);
    assert_eq!(state(&l), (2, 1));
}

/// PLANUNG LF6
#[test]
fn watch_audit_gives_the_latest_day_at_once_and_the_days_before_one_by_one() {
    let dir = temp_dir("watch");
    let mut l = open(&dir, 30, 7, T0);
    let put = |l: &mut AuditLog, i: i64, at: i64| {
        audit(l, "forbidden", None, None, &i.to_string(), at);
    };
    for i in 0..6 {
        put(&mut l, i, T0 + i * (DAY_MS / 2));
    }
    let live = Arc::new(Mutex::new(Vec::new()));
    let live2 = live.clone();
    let since = T0 + DAY_MS / 2;
    let f = move |e: &AuditEntry| live2.lock().unwrap().push(e.detail.clone());
    let w = watch_audit(&mut l, since, Box::new(f));
    assert_eq!(w.days, ["2027-01-01", "2027-01-02"]);
    let day = |i: usize| read_audit_day(&l, &w.days[i], since);
    assert_eq!(
        (details(&day(0)), details(&day(1))),
        (vec!["1"], vec!["2", "3"])
    );
    assert_eq!(details(&w.last), ["4", "5"]);
    put(&mut l, 6, T0 + 3 * DAY_MS);
    unwatch_audit(&mut l, w.id);
    put(&mut l, 7, T0 + 3 * DAY_MS + 1);
    assert_eq!(*live.lock().unwrap(), ["6"]);
}

/// SPEC 9.3
#[test]
fn a_folder_that_cannot_be_written_does_not_stop_the_node() {
    let dir = temp_dir("error");
    let mut l = open(&dir, 30, 7, T0);
    std::fs::remove_dir_all(&dir.0).unwrap();
    let r = audit(&mut l, "forbidden", Some(&[0; 34]), None, "echo", T0 + 1);
    assert_eq!(r, "dropped");
    prune_audit(&mut l, T0 + DAY_MS);
    assert_eq!(read_audit(&l, 0), []);
}

#[test]
fn on_disk() {
    let v = vectors();
    let t0 = v["log"]["steps"][0]["at"].as_i64().unwrap();
    let dir = std::env::temp_dir().join(format!("alligator-audit-{}", std::process::id()));
    let _ = std::fs::remove_dir_all(&dir);
    let mut l = create_audit_log(opts(&v, Some(dir.clone())), t0).unwrap();
    let steps = v["log"]["steps"].as_array().unwrap();
    run_steps(&steps[..7], &mut l, audit_entries);
    let names = || {
        let mut n: Vec<String> = std::fs::read_dir(&dir)
            .unwrap()
            .map(|e| e.unwrap().file_name().to_string_lossy().into_owned())
            .collect();
        n.sort();
        n
    };
    assert_eq!(names(), ["2027-01-01", "keys"]);
    let on_disk = || -> Vec<String> {
        decode_sequence(&std::fs::read(dir.join("2027-01-01")).unwrap())
            .unwrap()
            .iter()
            .map(|x| hex::encode(encode_value(x).unwrap()))
            .collect()
    };
    let want = |i: usize| -> Vec<String> {
        v["log"]["steps"][i]["entries"]
            .as_array()
            .unwrap()
            .iter()
            .map(|x| x.as_str().unwrap().to_string())
            .collect()
    };
    assert_eq!(on_disk(), want(7));
    prune_audit(&mut l, t0 + 7 * DAY_MS + 25);
    assert_eq!(on_disk(), want(11));
    let mut again = create_audit_log(
        AuditOptions {
            dir: Some(dir.clone()),
            ..Default::default()
        },
        t0 + 8 * DAY_MS,
    )
    .unwrap();
    assert_eq!(again.keys.len(), 1);
    assert_eq!(hex::encode(&again.keys[0].1), v["logKey"]);
    prune_audit(&mut again, t0 + 31 * DAY_MS + 1);
    assert_eq!(names(), ["keys"]);
    audit(
        &mut again,
        "forbidden",
        Some(&[0u8; 34]),
        None,
        "echo",
        t0 + 31 * DAY_MS + 2,
    );
    assert_eq!(again.keys.len(), 2);
    assert_ne!(hex::encode(&again.keys[1].1), v["logKey"]);
    prune_audit(&mut again, t0 + 31 * DAY_MS + 2 + 30 * DAY_MS + 1);
    assert_eq!(again.keys.len(), 1);
    // Broken end: truncated on cleanup, even on the same day; a file without a
    // readable entry is deleted.
    let t1 = 1_806_537_600_000; // 2027-04-01T00:00:00Z
    let ok = encode_value(&audit_entry_value(&AuditEntry {
        time: t1 + 1,
        kind: "forbidden".into(),
        peer: None,
        ip: None,
        detail: "echo".into(),
    }))
    .unwrap();
    let mut broken = ok.clone();
    broken.extend([0x85, 0xff]);
    std::fs::write(dir.join("2027-04-01"), &broken).unwrap();
    std::fs::write(dir.join("2027-04-02"), [0x85, 0xff]).unwrap();
    prune_audit(&mut again, t1 + DAY_MS + 3_600_000);
    assert_eq!(std::fs::read(dir.join("2027-04-01")).unwrap(), ok);
    assert!(!names().contains(&"2027-04-02".to_string()));
    let _ = std::fs::remove_dir_all(&dir);
}

// ---- Entries from real connections ----

static S1: [u8; 32] = [1; 32];
static S2: [u8; 32] = [2; 32];
static S3: [u8; 32] = [3; 32];
static ROOT: [u8; 32] = [7; 32];

fn id(seed: &[u8; 32]) -> PeerId {
    create_identity(seed, Profile::Classic).unwrap().peer_id
}

fn hs(seed: &'static [u8; 32], remote: Option<&'static PeerId>) -> HandshakeConfig<'static> {
    HandshakeConfig {
        profile: Profile::Classic,
        app_key: "test",
        seed,
        remote,
        ephemeral: None,
        keys: None,
        kem_random: None,
        net: None,
    }
}

fn token(root: &[u8; 32], holder: &PeerId) -> TokenBundle {
    let h: String = holder.0.iter().map(|b| format!("{b:02x}")).collect();
    let key = PrivateKey::from_bytes(root, Algorithm::Ed25519).unwrap();
    let b = Biscuit::builder()
        .code(format!("holder(hex:{h}); right(\"echo\");").as_str())
        .unwrap()
        .build(&key)
        .unwrap();
    TokenBundle {
        token: b.to_vec().unwrap(),
        seal: None,
        root_pq_key: None,
        mandates: Vec::new(),
    }
}

fn service() -> Arc<Service> {
    let echo = |c: Call| async move { Ok(c.args.into_iter().next().unwrap_or(Value::Null)) };
    create_service(vec![
        ServiceMethod {
            name: "echo".into(),
            id: 8,
            handler: handler(echo),
            describe: None,
        },
        ServiceMethod {
            name: "secret".into(),
            id: 9,
            handler: handler(|_c: Call| async move { Ok(Value::Text("secret".into())) }),
            describe: None,
        },
        ServiceMethod {
            name: "hint".into(),
            id: 10,
            handler: notify_handler(|_c: Call| async move { Ok(Value::Null) }),
            describe: None,
        },
    ])
    .unwrap()
}

async fn start(log: Arc<Mutex<AuditLog>>, admission: Duration, limits: Limits) -> String {
    let mut az = new_authorizer(
        Profile::Classic,
        &id(&S2).0,
        &[],
        &[],
        // 5 ms of Datalog time gave a false 403 under load and on slow CI machines (SPEC A.5)
        AuthorizerLimits {
            time_ms: 1000,
            ..DEFAULT_AUTHORIZER_LIMITS
        },
        &[],
    )
    .unwrap();
    add_own_root(&mut az, &ROOT).unwrap();
    let access = create_access(az, false, create_token_store(None, 10).unwrap(), admission);
    let ln = TcpListener::bind("127.0.0.1:0").await.unwrap();
    let addr = ln.local_addr().unwrap().to_string();
    let cfg = NodeConfig {
        handshake: hs(&S2, None),
        accept: AcceptOptions {
            timeout: Duration::from_secs(10),
            failure_delay: Duration::ZERO,
        },
        hello: Hello::default(),
        limits,
        rpc: Arc::new(move || RpcConfig {
            access: Some(access.clone()),
            audit: Some(log.clone()),
            ..RpcConfig::default()
        }),
        on_conn: None,
    };
    tokio::spawn(serve_listener(ln, service(), cfg));
    addr
}

fn server() -> &'static PeerId {
    Box::leak(Box::new(id(&S2)))
}

async fn say_something(sc: &mut SecureConn) {
    let pad = encode_frames(&[Frame::Pad(vec![])]).unwrap();
    send(sc, &pad).await.unwrap();
}

async fn dial(addr: &str, seed: &'static [u8; 32], tokens: Vec<TokenBundle>) -> RpcConn {
    let svc = service();
    let hello = Hello {
        manifest_hash: svc.manifest_hash.clone(),
        token_refs: token_refs_of(&tokens),
        ..Hello::default()
    };
    let mut sc = connect_hello(addr, &hs(seed, Some(server())), &hello)
        .await
        .unwrap();
    // it counts at the other side from its first message on
    say_something(&mut sc).await;
    serve_rpc(
        sc,
        Some(svc),
        RpcConfig {
            tokens,
            ..RpcConfig::default()
        },
    )
}

#[tokio::test]
async fn entries_from_connections() {
    let log = Arc::new(Mutex::new(
        create_audit_log(AuditOptions::default(), now_ms()).unwrap(),
    ));
    let limits = Limits {
        handshake_rate: 2,
        ..DEFAULT_LIMITS
    };
    let addr = start(log.clone(), Duration::from_millis(300), limits).await;
    let me = id(&S1);
    let c = dial(&addr, &S1, vec![token(&ROOT, &me), token(&[9; 32], &me)]).await;
    let t = |s: &str| Value::Text(s.into());
    assert_eq!(invoke_name(&c, "echo", vec![t("a")]).await, Ok(t("a")));
    let r = invoke_name(&c, "secret", vec![]).await;
    assert_eq!(r.err().map(|e| e.code), Some(CODE_FORBIDDEN));
    notify_id(&c, 10, vec![]).await.unwrap();
    // other peer without token: deadline 300 ms, then closed
    let other = dial(&addr, &S3, vec![]).await;
    tokio::time::sleep(Duration::from_millis(500)).await;
    // third handshake in the same second: rate per IP
    if let Ok(s) = tokio::net::TcpStream::connect(&addr).await {
        tokio::time::sleep(Duration::from_millis(100)).await;
        drop(s);
    }
    let l = log.lock().unwrap();
    let key = l.keys.last().unwrap().1.clone();
    let p = |x: &PeerId| Some(hex::encode(audit_pseudonym(&key, &x.0)));
    let mut got: Vec<(String, Option<String>, Option<String>, String)> = audit_entries(&l, 0)
        .into_iter()
        .map(|e| (e.kind, e.peer.map(hex::encode), e.ip, e.detail))
        .collect();
    got.sort();
    let local = Some("127.0.0.1".to_string());
    let mut want = vec![
        ("forbidden".into(), p(&me), None, "secret".into()),
        ("forbidden".into(), p(&me), None, "hint".into()),
        (
            "rejected".into(),
            p(&id(&S3)),
            local.clone(),
            "admission".into(),
        ),
        ("rejected".into(), None, local, "rate".into()),
        ("token".into(), p(&me), None, "root".into()),
    ];
    want.sort();
    assert_eq!(got, want);
    drop(l);
    close_rpc(&c);
    close_rpc(&other);
}

#[tokio::test]
async fn connection_errors() {
    let log = Arc::new(Mutex::new(
        create_audit_log(AuditOptions::default(), now_ms()).unwrap(),
    ));
    let addr = start(log.clone(), Duration::from_secs(2), DEFAULT_LIMITS).await;
    let hello = Hello {
        manifest_hash: service().manifest_hash.clone(),
        ..Hello::default()
    };
    let mut sc = connect_hello(&addr, &hs(&S1, Some(server())), &hello)
        .await
        .unwrap();
    say_something(&mut sc).await;
    sc.stream.write_all(&[0, 0]).await.unwrap(); // length 0 (5.1)
    tokio::time::sleep(Duration::from_millis(200)).await;
    let mut sc2 = connect_hello(&addr, &hs(&S1, Some(server())), &hello)
        .await
        .unwrap();
    send(&mut sc2, &[0xff]).await.unwrap(); // not a valid frame
    tokio::time::sleep(Duration::from_millis(200)).await;
    let got: Vec<(String, Option<String>, String)> = audit_entries(&log.lock().unwrap(), 0)
        .into_iter()
        .map(|e| (e.kind, e.ip, e.detail))
        .collect();
    let ip = Some("127.0.0.1".to_string());
    assert_eq!(
        got,
        vec![
            ("conn".into(), ip.clone(), "transport".into()),
            ("conn".into(), ip, "protocol".into()),
        ]
    );
}
