//! Mandates in a node (SPEC 8.13, PLANUNG DK20 to DK41): the vectors, and over a connection. Same as
//! js/src/partner.test.ts and go/partner_test.go.

#[macro_use]
mod over;

use alligator::issue::{create_root, sign_revocation};
use alligator::*;
use biscuit_auth::{Algorithm, Biscuit, PrivateKey};
use serde_json::{Value as J, json};
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicU32, Ordering};
use std::sync::{Arc, Mutex};
use std::time::{Duration, SystemTime, UNIX_EPOCH};

over_quic![a_partner_over_a_connection, a_new_mandate_is_fetched];

const DAY: i64 = 86_400;

fn vectors() -> J {
    let p = concat!(env!("CARGO_MANIFEST_DIR"), "/../spec/vectors/partner.json");
    serde_json::from_str(&std::fs::read_to_string(p).unwrap()).unwrap()
}

fn unhex(v: &J) -> Vec<u8> {
    hex::decode(v.as_str().unwrap()).unwrap()
}

fn strings(v: &J) -> Vec<String> {
    serde_json::from_value(v.clone()).unwrap()
}

fn bundle_of(v: &J) -> Option<TokenBundle> {
    bundle_from_value(&decode_value(&unhex(v)).unwrap())
}

fn scope_of(v: &J) -> Option<RootScope> {
    (!v.is_null()).then(|| RootScope {
        prefixes: strings(&v["prefixes"]),
        groups: strings(&v["groups"]),
        max_days: v["maxDays"].as_u64().map(|d| d as u16),
    })
}

#[test]
fn bundles_with_mandates() {
    let v = vectors();
    let forms = v["forms"].as_array().unwrap();
    assert!(forms.len() >= 21);
    for f in forms {
        let b = bundle_of(&f["value"]);
        assert_eq!(b.is_some(), f["ok"], "{}", f["name"]);
        let Some(b) = b else { continue };
        let raw = encode_value(&bundle_value(&b)).unwrap();
        assert_eq!(raw, unhex(&f["value"]), "{}", f["name"]);
        let back = parse_token_text(&token_text(&b)).unwrap();
        assert_eq!(bundle_value(&back), bundle_value(&b), "{}", f["name"]);
        assert_eq!(back.mandates, b.mandates, "{}", f["name"]);
    }
}

#[test]
fn partner_vectors() {
    let v = vectors();
    let access = parse_access(v["access"].as_str().unwrap()).unwrap();
    let l = |k: &str| v["limits"][k].as_u64().unwrap();
    let limits = AuthorizerLimits {
        facts: l("facts"),
        iterations: l("iterations"),
        time_ms: l("timeMs"),
        token_size: l("tokenSize") as usize,
        token_blocks: l("tokenBlocks") as usize,
        tokens_per_peer: l("tokensPerPeer") as usize,
    };
    let scenarios = v["scenarios"].as_array().unwrap();
    assert!(scenarios.len() >= 23);
    for sc in scenarios {
        let profile = match sc["profile"].as_str() {
            Some("pq") => Profile::Pq,
            _ => Profile::Classic,
        };
        // `hybrid`: a node of profile classic that knows hybrid roots
        let x = match profile == Profile::Pq || sc["hybrid"] == true {
            true => "pq ",
            false => "",
        };
        let named = |of: &str, n: &str| unhex(&v[of][format!("{x}{n}")]);
        let root = |n: &J| named("roots", n.as_str().unwrap());
        let roots = |n: &J| {
            strings(n)
                .iter()
                .map(|n| named("roots", n))
                .collect::<Vec<_>>()
        };
        let peer = |n: &J| unhex(&v["peers"][n.as_str().unwrap()]);
        let node = unhex(&v["node"]);
        let mut az =
            new_authorizer(profile, &node, &roots(&sc["roots"]), &access, limits, &[]).unwrap();
        for (n, k) in sc["keys"].as_object().into_iter().flatten() {
            assert!(
                set_root_pq_key(&mut az, &named("roots", n), &unhex(k)),
                "key of {n}"
            );
        }
        for (i, s) in sc["steps"].as_array().unwrap().iter().enumerate() {
            let at = format!("{}, step {}: {s}", sc["name"], i + 1);
            let now = s["at"].as_i64().unwrap_or_default();
            // the decision alone, however slow the computer is
            sweep_busy_checks(&az, std::time::Instant::now() + Duration::from_secs(3600));
            let bundle = |p: &J| {
                let token = &v["tokens"][format!("{x}{}", p["token"].as_str().unwrap())];
                bundle_of(token).unwrap()
            };
            let got = if let Some(p) = s.get("present") {
                json!(add_token_at(&mut az, &peer(&p["peer"]), &bundle(p), now).code())
            } else if let Some(k) = s.get("kept") {
                let b = checked_bundle(&az, &peer(&k["peer"]), &bundle(k));
                json!(hex::encode(encode_value(&bundle_value(&b)).unwrap()))
            } else if let Some(k) = s.get("pqKeys") {
                let known = |n: &String| root_pq_key(&az, &named("roots", n)).is_some();
                let k = k.as_object().unwrap();
                assert!(k.iter().all(|(n, want)| known(n) == *want), "{at}");
                continue;
            } else if let Some(c) = s.get("call") {
                let call = CallFacts {
                    peer: &peer(&c["peer"]),
                    method: c["method"].as_str().unwrap(),
                    kind: 0,
                    args: &[],
                    now,
                };
                json!(authorize(&mut az, &call).allow)
            } else if let Some(p) = s.get("groups") {
                let only = s.get("roots").map(roots);
                json!(peer_groups(&mut az, &peer(p), now, only.as_deref()).groups)
            } else if let Some(p) = s.get("admits") {
                json!(token_admits(&az, &peer(p), now))
            } else if let Some(p) = s.get("partners") {
                let ids: Vec<_> = partner_roots(&az, now)
                    .into_iter()
                    .map(|r| r.root_id)
                    .collect();
                assert_eq!(ids, roots(p), "{at}");
                continue;
            } else if let Some(r) = s.get("revoke") {
                let ids = strings(&r["ids"]);
                let one = |id: &String| RevokedBy {
                    root_id: root(&r["root"]),
                    revocation_id: named("ids", id),
                };
                revoke_by(&mut az, &ids.iter().map(one).collect::<Vec<_>>());
                continue;
            } else if let Some(r) = s.get("scope") {
                let scope = scope_of(&r["scope"]);
                assert!(
                    set_root_scope(&mut az, &root(&r["root"]), scope.as_ref()),
                    "{at}"
                );
                continue;
            } else if let Some(r) = s.get("addRoot") {
                assert!(add_root(&mut az, &root(r)), "{at}");
                continue;
            } else if let Some(r) = s.get("removeRoot") {
                remove_root(&mut az, &root(r));
                continue;
            } else {
                panic!("{at}");
            };
            assert_eq!(got, s["expect"], "{at}");
        }
    }
}

// Over a connection

fn now() -> i64 {
    let d = SystemTime::now().duration_since(UNIX_EPOCH).unwrap();
    d.as_secs() as i64
}

fn id(seed: u8) -> PeerId {
    create_identity(&[seed; 32], Profile::Classic)
        .unwrap()
        .peer_id
}

fn root_id(seed: u8) -> Vec<u8> {
    root_id_from_seed(&[seed; 32], Profile::Classic)
}

fn mandate(from: i64, until: i64) -> BundleMandate {
    let scope = RootScope {
        prefixes: vec!["shop.".into()],
        groups: vec![],
        max_days: Some(30),
    };
    let grant = MandateGrant {
        partner: root_id(8),
        scope,
        from: from as u64,
        until: until as u64,
    };
    let own = create_root(&[7; 32], Profile::Classic).unwrap();
    BundleMandate {
        mandate: sign_mandate(&own, &grant).unwrap(),
        issuer_pq_key: None,
    }
}

/// A token the partner (root 8) has issued for a peer.
fn token(peer: u8, mandates: Vec<BundleMandate>) -> TokenBundle {
    let code = format!(
        "holder(hex:{}); right_prefix(\"\"); check if time($t), $t < {};",
        hex::encode(id(peer).0),
        datalog_time(now() + 20 * DAY)
    );
    let key = PrivateKey::from_bytes(&[8; 32], Algorithm::Ed25519).unwrap();
    let b = Biscuit::builder().code(code).unwrap().build(&key).unwrap();
    TokenBundle {
        token: b.to_vec().unwrap(),
        seal: None,
        root_pq_key: None,
        mandates,
    }
}

fn first_id(t: &TokenBundle) -> Vec<u8> {
    let key = PrivateKey::from_bytes(&[8; 32], Algorithm::Ed25519).unwrap();
    let b = Biscuit::from(&t.token, key.public()).unwrap();
    b.revocation_identifiers()[0].clone()
}

fn revocations(root: u8, dir: Option<PathBuf>, poll: Duration) -> Arc<Mutex<RevocationStore>> {
    let root = RevocationRootConfig {
        root_id: root_id(root),
        root_pq_key: None,
    };
    let s = create_revocation_store(vec![root], dir, poll, now()).unwrap();
    Arc::new(Mutex::new(s))
}

fn known(s: &Mutex<RevocationStore>) -> usize {
    revoked_ids(&s.lock().unwrap()).len()
}

/// An empty folder that is removed again.
struct Dir(PathBuf);

impl Drop for Dir {
    fn drop(&mut self) {
        let _ = std::fs::remove_dir_all(&self.0);
    }
}

fn dir() -> Dir {
    static NEXT: AtomicU32 = AtomicU32::new(0);
    let n = NEXT.fetch_add(1, Ordering::Relaxed);
    let d = std::env::temp_dir().join(format!("alg-partner-{n}-{}", std::process::id()));
    let _ = std::fs::remove_dir_all(&d);
    Dir(d)
}

struct Node {
    access: Arc<Access>,
    store: Arc<Mutex<RevocationStore>>,
    audit: Arc<Mutex<AuditLog>>,
    service: Arc<Service>,
    addr: String,
}

fn handshake<'a>(seed: &'a [u8; 32], remote: Option<&'a PeerId>) -> HandshakeConfig<'a> {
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

/// A node that trusts only the root 7; `dir` keeps its tokens and revocations.
async fn node(dir: &Path) -> Node {
    let limits = AuthorizerLimits {
        time_ms: 1000,
        ..DEFAULT_AUTHORIZER_LIMITS
    };
    let az = new_authorizer(Profile::Classic, &id(2).0, &[root_id(7)], &[], limits, &[]).unwrap();
    let tokens = create_token_store(Some(dir.join("tokens")), DEFAULT_TOKEN_STORE_SIZE).unwrap();
    let mut access = create_access(az, false, tokens, Duration::from_secs(2));
    let own = Arc::get_mut(&mut access).unwrap();
    (own.look, own.ask) = (Duration::from_millis(20), Duration::from_secs(3600));
    let poll = Duration::from_millis(200);
    let store = revocations(7, Some(dir.join("revocations")), poll);
    let audit = create_audit_log(AuditOptions::default(), now() * 1000).unwrap();
    let audit = Arc::new(Mutex::new(audit));
    let method = |name: &str, id, handler| ServiceMethod {
        name: name.into(),
        id,
        handler,
        describe: None,
    };
    let echo = || handler(|c: Call| async move { Ok(c.args.into_iter().next().unwrap()) });
    let watch = stream_handler(KIND_OUTPUT, |_: Call, _: Input, out: Output| async move {
        output_send(&out, Value::Text("on".into())).await?;
        std::future::pending().await
    });
    let service = create_service(vec![
        method("shop.echo", 8, echo()),
        method("base.echo", 9, echo()),
        method("shop.watch", 10, watch),
    ])
    .unwrap();
    let (a, r, l) = (access.clone(), store.clone(), audit.clone());
    let cfg = NodeConfig {
        handshake: handshake(&[2; 32], None),
        accept: AcceptOptions {
            timeout: Duration::from_secs(10),
            failure_delay: Duration::ZERO,
        },
        hello: Hello::default(),
        limits: DEFAULT_LIMITS,
        rpc: Arc::new(move || RpcConfig {
            access: Some(a.clone()),
            revocations: Some(r.clone()),
            audit: Some(l.clone()),
            ..RpcConfig::default()
        }),
        on_conn: None,
    };
    let addr = over::serve(service.clone(), cfg).await;
    Node {
        access,
        store,
        audit,
        service,
        addr,
    }
}

impl Node {
    async fn dial(
        &self,
        seed: u8,
        t: &TokenBundle,
        revocations: Option<Arc<Mutex<RevocationStore>>>,
    ) -> RpcConn {
        let tokens = vec![t.clone()];
        let hello = Hello {
            manifest_hash: self.service.manifest_hash.clone(),
            token_refs: token_refs_of(&tokens),
            ..Hello::default()
        };
        let own = RpcConfig {
            tokens,
            revocations,
            ..RpcConfig::default()
        };
        let sc = over::connect(&self.addr, &handshake(&[seed; 32], Some(&id(2))), &hello).await;
        serve_rpc(sc.unwrap(), Some(self.service.clone()), own)
    }
}

async fn call(c: &RpcConn, name: &str) -> Result<Value, u64> {
    let r = invoke_name(c, name, vec![Value::Text("a".into())]).await;
    r.map_err(|e| e.code)
}

/// Opens a stream and takes its first item.
async fn running(c: &RpcConn) -> Stream {
    let s = open_stream_name(c, "shop.watch", vec![]).await.unwrap();
    assert_eq!(stream_recv(&s).await, Ok(Some(Value::Text("on".into()))));
    s
}

async fn until(what: &str, f: impl Fn() -> bool) {
    let end = tokio::time::Instant::now() + Duration::from_secs(10);
    while !f() {
        assert!(tokio::time::Instant::now() < end, "{what}");
        tokio::time::sleep(Duration::from_millis(10)).await;
    }
}

#[tokio::test]
async fn a_partner_over_a_connection() {
    let dir = dir();
    let x = node(&dir.0).await;
    let m = mandate(now(), now() + 90 * DAY);
    let (ann, ben) = (token(1, vec![m.clone()]), token(3, vec![m.clone()]));
    let c = x.dial(1, &ann, None).await;
    call(&c, "shop.echo").await.unwrap();
    assert_eq!(
        call(&c, "base.echo").await,
        Err(CODE_FORBIDDEN),
        "outside of the mandate"
    );
    let _on = running(&c).await;

    // the partner withdraws a token of its own: its node has the list, and this one asks for it
    let list = revocations(8, None, Duration::from_secs(3600));
    let partner = create_root(&[8; 32], Profile::Classic).unwrap();
    let entry = sign_revocation(&partner, 1, &first_id(&ben), (now() + DAY) as u64).unwrap();
    let (r, _) = add_revocation(&mut list.lock().unwrap(), &entry, now());
    assert_eq!(r, RevocationResult::Ok);
    let b = x.dial(3, &ben, Some(list)).await;
    until("the node knows the list of the partner", || {
        known(&x.store) == 1
    })
    .await;
    let count = |peer: u8| peer_token_count(&x.access.authorizer.lock().unwrap(), &id(peer).0);
    until("the token is gone", || count(3) == 0).await;
    call(&b, "shop.echo")
        .await
        .expect_err("revoked by the partner");
    call(&c, "shop.echo")
        .await
        .expect("nobody else is concerned");

    // after a restart: token and mandate come out of the store, and so does what the partner has revoked
    let x = node(&dir.0).await;
    assert_eq!(known(&x.store), 0, "known without a mandate");
    let d = x.dial(1, &ann, None).await;
    call(&d, "shop.echo").await.unwrap();
    assert_eq!(known(&x.store), 1, "known with it");
    let e = x.dial(3, &ben, None).await;
    call(&e, "shop.echo")
        .await
        .expect_err("revoked by the partner");
    let logged = audit_entries(&x.audit.lock().unwrap(), 0);
    let logged: Vec<_> = logged
        .into_iter()
        .filter(|e| e.kind == "token")
        .map(|e| e.detail)
        .collect();
    assert_eq!(logged, ["revoked"]);

    // the own root ends the mandate: a running stream too
    let s = running(&d).await;
    let own = create_root(&[7; 32], Profile::Classic).unwrap();
    let mandate_id = read_mandate(&m.mandate).unwrap().id;
    let entry = sign_revocation(&own, 1, &mandate_id, (now() + 90 * DAY) as u64).unwrap();
    let (r, rev) = add_revocation(&mut x.store.lock().unwrap(), &entry, now());
    assert_eq!(r, RevocationResult::Ok);
    revoke_by(
        &mut x.access.authorizer.lock().unwrap(),
        &[(&rev.unwrap()).into()],
    );
    let end = tokio::time::timeout(Duration::from_secs(5), stream_recv(&s)).await;
    assert_eq!(
        end.expect("the stream goes on").unwrap_err().code,
        CODE_FORBIDDEN
    );
    assert!(!token_admits(
        &x.access.authorizer.lock().unwrap(),
        &id(1).0,
        now()
    ));
}

// A stored token whose mandate is over is fetched once more: the peer may have a newer one (DK26).
#[tokio::test]
async fn a_new_mandate_is_fetched() {
    let dir = dir();
    let x = node(&dir.0).await;
    let old = token(1, vec![mandate(now() - DAY, now() - 1)]);
    store_put(&mut x.access.store.lock().unwrap(), &old).unwrap();
    let fresh = TokenBundle {
        mandates: vec![mandate(now(), now() + DAY)],
        ..old.clone()
    };
    let c = x.dial(1, &fresh, None).await;
    call(&c, "shop.echo").await.unwrap();
    let stored = store_get(&mut x.access.store.lock().unwrap(), &token_ref(&old.token)).unwrap();
    assert_eq!(stored.mandates, fresh.mandates);
}
