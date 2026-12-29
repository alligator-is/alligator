//! What a partner or a stranger can cost a node, and what a token bound to a mandate says (SPEC 8.13, PLANUNG
//! DK33 to DK41). Same as js/src/partner-limits.test.ts and go/partner_limits_test.go; the limits of the list
//! of a partner are in src/revocations.rs, that each partner is tried once in src/authorizer_partner.rs.

#[macro_use]
mod over;

use alligator::issue::*;
use alligator::*;
use std::sync::{Arc, Mutex};
use std::time::{Duration, SystemTime, UNIX_EPOCH};

over_quic![
    a_stranger_cannot_let_a_node_check_tokens_without_end,
    a_node_asks_a_stranger_for_no_revocations,
    a_node_stores_only_what_it_has_checked,
];

const DAY: i64 = 86_400;
const OWN: u8 = 7;
const PARTNER: u8 = 8;
const STRANGER: u8 = 66;

fn now() -> i64 {
    let d = SystemTime::now().duration_since(UNIX_EPOCH).unwrap();
    d.as_secs() as i64
}

fn id(seed: u8) -> PeerId {
    create_identity(&[seed; 32], Profile::Classic)
        .unwrap()
        .peer_id
}

fn root(seed: u8) -> Root {
    create_root(&[seed; 32], Profile::Classic).unwrap()
}

fn mandate(to: u8) -> Vec<u8> {
    let grant = MandateGrant {
        partner: root(to).root_id,
        scope: RootScope {
            prefixes: vec!["shop.".into()],
            groups: vec![],
            max_days: Some(30),
        },
        from: now() as u64 - 60,
        until: (now() + 90 * DAY) as u64,
    };
    sign_mandate(&root(OWN), &grant).unwrap()
}

/// Each time another one; it names a root the node trusts, but that has not signed it.
fn forged(to: u8) -> Vec<u8> {
    let mut m = mandate(to);
    *m.last_mut().unwrap() ^= 1;
    m
}

/// A token for the peer 1.
fn token(by: u8, prefix: &str, mandates: Vec<Vec<u8>>) -> TokenBundle {
    let grant = Grant {
        holder: id(1).0,
        prefixes: vec![prefix.into()],
        expires: Some(now() + 20 * DAY),
        ..Default::default()
    };
    let one = |mandate| BundleMandate {
        mandate,
        issuer_pq_key: None,
    };
    TokenBundle {
        mandates: mandates.into_iter().map(one).collect(),
        ..issue_token(&root(by), &grant).unwrap()
    }
}

#[test]
fn a_token_is_bound_to_the_mandates_of_issuers() {
    let grant = |mandate_from| Grant {
        holder: id(1).0,
        rights: vec!["shop.buy".into()],
        mandate_from,
        ..Default::default()
    };
    let (own, partner) = (root(OWN), root(PARTNER));
    let ids = vec![own.root_id.clone(), partner.root_id.clone()];
    let [a, b] = [&ids[0], &ids[1]].map(hex::encode);
    let line = format!("check if mandate(hex:{a}) or mandate(hex:{b});");
    let code = grant_code(&grant(ids.clone())).unwrap();
    assert_eq!(code.lines().last(), Some(line.as_str()));
    assert!(!grant_code(&grant(vec![])).unwrap().contains("mandate"));
    let short = vec![own.root_id[1..].to_vec()];
    assert_eq!(grant_code(&grant(short)).unwrap_err().code, "root-id");

    let from = |ids| {
        let t = issue_token(&partner, &grant(ids)).unwrap();
        token_mandate_from(&t.token).unwrap()
    };
    assert_eq!(from(ids.clone()), Some(ids));
    assert_eq!(from(vec![]), None);
}

#[test]
fn the_id_that_ends_everything() {
    let p = concat!(env!("CARGO_MANIFEST_DIR"), "/../spec/vectors/partner.json");
    let v: serde_json::Value = serde_json::from_str(&std::fs::read_to_string(p).unwrap()).unwrap();
    for x in ["", "pq "] {
        let partner = v["roots"][format!("{x}partner")].as_str().unwrap();
        let id = partner_revocation_id(&hex::decode(partner).unwrap());
        assert_eq!(
            hex::encode(id),
            v["ids"][format!("{x}everything of partner")]
        );
    }
}

/// Keeps the revocations of these roots; one of each has been revoked if `revoked`.
fn revocations(roots: &[u8], revoked: bool) -> Arc<Mutex<RevocationStore>> {
    let config = |r: &u8| RevocationRootConfig {
        root_id: root(*r).root_id,
        root_pq_key: None,
    };
    let configs = roots.iter().map(config).collect();
    // asked again only after an hour: what comes at once does not come from the clock
    let hour = Duration::from_secs(3600);
    let mut s = create_revocation_store(configs, None, hour, now()).unwrap();
    for r in roots.iter().filter(|_| revoked) {
        let e = sign_revocation(&root(*r), 1, &[*r; 64], (now() + DAY) as u64).unwrap();
        assert_eq!(add_revocation(&mut s, &e, now()).0, RevocationResult::Ok);
    }
    Arc::new(Mutex::new(s))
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

/// A node in closed mode that trusts only the root `OWN`.
async fn node() -> Node {
    let limits = AuthorizerLimits {
        time_ms: 1000,
        ..DEFAULT_AUTHORIZER_LIMITS
    };
    let roots = [root(OWN).root_id];
    let az = new_authorizer(Profile::Classic, &id(2).0, &roots, &[], limits, &[]).unwrap();
    let tokens = create_token_store(None, DEFAULT_TOKEN_STORE_SIZE).unwrap();
    let access = create_access(az, false, tokens, Duration::from_secs(30));
    let store = revocations(&[OWN], false);
    let audit = create_audit_log(AuditOptions::default(), now() * 1000).unwrap();
    let audit = Arc::new(Mutex::new(audit));
    let echo = ServiceMethod {
        name: "shop.echo".into(),
        id: 8,
        handler: handler(|c: Call| async move { Ok(c.args.into_iter().next().unwrap()) }),
        describe: None,
    };
    let service = create_service(vec![echo]).unwrap();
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
    /// The peer 1 dials with these tokens in its HELLO.
    async fn dial(
        &self,
        tokens: Vec<TokenBundle>,
        revocations: Option<Arc<Mutex<RevocationStore>>>,
    ) -> RpcConn {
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
        let sc = over::connect(&self.addr, &handshake(&[1; 32], Some(&id(2))), &hello).await;
        serve_rpc(sc.unwrap(), Some(self.service.clone()), own)
    }

    /// How many tokens did not count for want of a mandate.
    fn denied(&self) -> usize {
        let all = audit_entries(&self.audit.lock().unwrap(), 0);
        let one = |e: &&AuditEntry| e.kind == "token" && e.detail == "mandate";
        all.iter().filter(one).count()
    }

    /// How many revocations the node has learned.
    fn learned(&self) -> usize {
        revoked_ids(&self.store.lock().unwrap()).len()
    }
}

async fn call(c: &RpcConn) -> Result<Value, u64> {
    let r = invoke_name(c, "shop.echo", vec![Value::Text("a".into())]).await;
    r.map_err(|e| e.code)
}

async fn present(c: &RpcConn, t: &[TokenBundle]) -> Result<(), u64> {
    present_tokens(c, t).await.map_err(|e| e.code)
}

#[tokio::test]
async fn a_stranger_cannot_let_a_node_check_tokens_without_end() {
    let n = node().await;
    let c = n.dial(vec![], None).await;
    let bad: Vec<_> = (0..24)
        .map(|i| token(STRANGER, &format!("x{i}."), vec![forged(STRANGER)]))
        .collect();
    let good = token(PARTNER, "", vec![mandate(PARTNER)]);
    present(&c, &bad[..8]).await.unwrap();
    present(&c, &bad[8..16]).await.unwrap();
    assert_eq!(n.denied(), MAX_REJECTED_TOKENS);
    assert_eq!(present(&c, &bad[16..]).await, Err(CODE_TOO_MANY));
    let one = std::slice::from_ref(&good);
    assert_eq!(present(&c, one).await, Err(CODE_TOO_MANY));
    assert_eq!(n.denied(), MAX_REJECTED_TOKENS);
    let admits = || token_admits(&n.access.authorizer.lock().unwrap(), &id(1).0, now());
    assert!(!admits());
    // on another connection it counts, and who is admitted may show more
    let d = n.dial(vec![good], None).await;
    call(&d).await.unwrap();
    assert!(admits());
    for t in bad.chunks(8) {
        present(&d, t).await.unwrap();
    }
    assert_eq!(n.denied(), MAX_REJECTED_TOKENS + 24);
    call(&d).await.unwrap();
}

#[tokio::test]
async fn a_node_asks_a_stranger_for_no_revocations() {
    let n = node().await;
    let lists = revocations(&[OWN, PARTNER], true);
    let c = n.dial(vec![], Some(lists)).await;
    present(&c, &[token(STRANGER, "", vec![])]).await.unwrap();
    tokio::time::sleep(Duration::from_millis(200)).await;
    assert_eq!(n.learned(), 0);
    let good = token(PARTNER, "", vec![mandate(PARTNER)]);
    present(&c, &[good]).await.unwrap();
    // one that it admits at once, also for the list of the partner
    let end = tokio::time::Instant::now() + Duration::from_secs(5);
    while n.learned() < 2 {
        assert!(tokio::time::Instant::now() < end, "both are asked for");
        tokio::time::sleep(Duration::from_millis(10)).await;
    }
}

#[tokio::test]
async fn a_node_stores_only_what_it_has_checked() {
    let n = node().await;
    let good = mandate(PARTNER);
    let others = [forged(PARTNER), vec![0; MAX_MANDATE_SIZE], good.clone()];
    let all = std::iter::once(good.clone()).chain(others).collect();
    let b = token(PARTNER, "", all);
    let c = n.dial(vec![b.clone()], None).await;
    call(&c).await.unwrap();
    let stored = store_get(&mut n.access.store.lock().unwrap(), &token_ref(&b.token)).unwrap();
    let kept: Vec<_> = stored.mandates.into_iter().map(|m| m.mandate).collect();
    assert_eq!(kept, [good]);
}
