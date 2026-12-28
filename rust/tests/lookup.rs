//! `$lookup` and own record (PLANUNG 4.5) against vectors/lookup.json, like
//! js/src/lookup.test.ts.

use alligator::*;
use std::sync::Arc;
use std::time::Duration;
use tokio::net::TcpListener;

static S1: [u8; 32] = [1; 32];
static S2: [u8; 32] = [2; 32];
static S3: [u8; 32] = [3; 32];
static S9: [u8; 32] = [9; 32];

fn mas(v: &serde_json::Value) -> Vec<Vec<u8>> {
    v.as_array()
        .unwrap()
        .iter()
        .map(|s| parse_multiaddr(s.as_str().unwrap()).unwrap())
        .collect()
}

fn now() -> u64 {
    std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .unwrap()
        .as_millis() as u64
}

#[test]
fn vectors() {
    let t = std::fs::read_to_string("../spec/vectors/lookup.json").unwrap();
    let v: serde_json::Value = serde_json::from_str(&t).unwrap();
    for s in v["scopes"].as_array().unwrap() {
        let (text, scope) = (s[0].as_str().unwrap(), s[1].as_str().unwrap());
        let b = vec![parse_multiaddr(text).unwrap()];
        assert_eq!(addr_scope(&b[0]), scope, "{text}");
        assert_eq!(
            publishable_addrs(&b).len() == 1,
            scope == "public",
            "{text}"
        );
        let foreign = !["loopback", "unspecified", "multicast", "local"].contains(&scope);
        assert_eq!(dialable_foreign_addrs(&b).len() == 1, foreign, "{text}");
    }
    let o = &v["own"];
    let seed = hex::decode(o["seed"].as_str().unwrap()).unwrap();
    let id = create_identity(&seed, Profile::Classic).unwrap();
    let l = create_lookup(
        id,
        create_address_book(0),
        mas(&o["announce"]),
        o["ttl"].as_u64().unwrap(),
    );
    let mut rec = vec![];
    for s in o["steps"].as_array().unwrap() {
        if !s["announce"].is_null() {
            set_announce(&l, mas(&s["announce"]));
        }
        let (r, seq) = own_record(&l, s["now"].as_u64().unwrap()).unwrap();
        assert_eq!(seq, s["seq"].as_u64().unwrap(), "now {}", s["now"]);
        rec = r;
    }
    assert_eq!(hex::encode(rec), o["record"].as_str().unwrap());
}

struct Node {
    id: PeerId,
    addr: String,
    lookup: Arc<Lookup>,
}

async fn start_node(seed: &'static [u8; 32], announce: &[&str]) -> Node {
    let id = create_identity(seed, Profile::Classic).unwrap();
    let peer = id.peer_id.clone();
    let lookup = create_lookup(
        id,
        create_address_book(0),
        announce
            .iter()
            .map(|s| parse_multiaddr(s).unwrap())
            .collect(),
        0,
    );
    let ln = TcpListener::bind("127.0.0.1:0").await.unwrap();
    let addr = ln.local_addr().unwrap().to_string();
    let l2 = lookup.clone();
    let cfg = NodeConfig {
        handshake: HandshakeConfig {
            profile: Profile::Classic,
            app_key: "test",
            seed,
            remote: None,
            ephemeral: None,
            keys: None,
            kem_random: None,
            net: None,
        },
        accept: AcceptOptions {
            timeout: Duration::from_secs(10),
            failure_delay: Duration::ZERO,
        },
        hello: Hello::default(),
        limits: DEFAULT_LIMITS,
        rpc: Arc::new(move || RpcConfig {
            lookup: Some(l2.clone()),
            ..RpcConfig::default()
        }),
        on_conn: None,
    };
    tokio::spawn(serve_listener(ln, create_service(vec![]).unwrap(), cfg));
    Node {
        id: peer,
        addr,
        lookup,
    }
}

async fn dial(seed: &'static [u8; 32], to: &Node, lookup: Option<Arc<Lookup>>) -> RpcConn {
    let hs = HandshakeConfig {
        profile: Profile::Classic,
        app_key: "test",
        seed,
        remote: Some(&to.id),
        ephemeral: None,
        keys: None,
        kem_random: None,
        net: None,
    };
    let svc = create_service(vec![]).unwrap();
    let hello = Hello {
        manifest_hash: svc.manifest_hash.clone(),
        ..Hello::default()
    };
    let sc = connect_hello(&to.addr, &hs, &hello).await.unwrap();
    serve_rpc(
        sc,
        Some(svc),
        RpcConfig {
            lookup,
            ..RpcConfig::default()
        },
    )
}

/// A connected peer is asked again, so new addresses count at once (CI33).
#[tokio::test]
async fn asks_again() {
    let b = start_node(&S2, &[]).await;
    let c = start_node(&S3, &[]).await;
    let cb = dial(&S3, &b, Some(c.lookup.clone())).await;
    lookup_peer(&cb, &b.id).await.unwrap();
    let a = dial(&S1, &b, None).await;
    let addrs = async || {
        let recs = lookup_peer(&a, &c.id).await.unwrap();
        parse_address_record(&recs[0]).unwrap().addrs.len()
    };
    let wait = async || tokio::time::sleep(LOOKUP_FRESH + Duration::from_millis(50)).await;
    assert_eq!(
        addrs().await,
        0,
        "before C has its reservation at the relay"
    );
    let public = parse_multiaddr("/ip4/203.0.113.9/tcp/1").unwrap();
    set_announce(&c.lookup, vec![public]);
    wait().await;
    assert_eq!(addrs().await, 1);
    set_announce(&c.lookup, vec![]);
    assert_eq!(addrs().await, 1, "within a second the stored one");
    close_rpc(&cb);
    wait().await;
    assert_eq!(addrs().await, 1, "C is gone: the stored one");
    close_rpc(&a);
}

#[tokio::test]
async fn one_hop() {
    let b = start_node(&S2, &[]).await;
    let c = start_node(&S3, &["/ip4/203.0.113.9/tcp/1"]).await;
    // C connects to B and calls something there (after that B may send, SPEC 4).
    let cb = dial(&S3, &b, Some(c.lookup.clone())).await;
    assert_eq!(lookup_peer(&cb, &b.id).await.unwrap().len(), 1);
    assert!(get_address_record(&mut b.lookup.book.lock().unwrap(), &c.id, now()).is_none());
    let a = dial(&S1, &b, None).await;
    let recs = lookup_peer(&a, &c.id).await.unwrap();
    assert_eq!(recs.len(), 1);
    let r = parse_address_record(&recs[0]).unwrap();
    assert_eq!(r.peer_id, c.id);
    assert_eq!(
        multiaddr_text(&r.addrs[0]).unwrap(),
        "/ip4/203.0.113.9/tcp/1"
    );
    assert!(get_address_record(&mut b.lookup.book.lock().unwrap(), &c.id, now()).is_some());
    // records nobody asked for do not get in, however many there are
    let mut full = create_address_book(3);
    let id_of = |n: u8| create_identity(&[100 + n; 32], Profile::Classic).unwrap();
    let kept = |book: &mut AddressBook| {
        let ids = (0..5).map(|n| id_of(n).peer_id);
        ids.filter(|id| get_address_record(book, id, now()).is_some())
            .count()
    };
    let foreign = |n: u8| {
        let id = id_of(n);
        let addrs = [parse_multiaddr("/ip4/203.0.113.66/tcp/1").unwrap()];
        Value::Bytes(create_address_record(&id, &addrs, 86_400, now(), false).unwrap())
    };
    let mut answer: Vec<Value> = (0..5).map(foreign).collect();
    let none = take_lookup_result(&mut full, &b.id, &Value::Array(answer.clone()), now());
    assert!(none.is_none() && kept(&mut full) == 0);
    answer.push(Value::Bytes(recs[0].clone()));
    let own = take_lookup_result(&mut full, &c.id, &Value::Array(answer), now());
    assert!(own.is_some() && kept(&mut full) == 0);
    let mut book = create_address_book(0);
    let list = Value::Array(vec![Value::Bytes(recs[0].clone())]);
    assert!(take_lookup_result(&mut book, &c.id, &list, now()).is_some());
    let unknown = create_identity(&S9, Profile::Classic).unwrap().peer_id;
    assert!(lookup_peer(&a, &unknown).await.unwrap().is_empty());
    let e = invoke(&a, METHOD_LOOKUP, vec![Value::Bytes(vec![1, 2, 3])])
        .await
        .unwrap_err();
    assert_eq!(e.code, 400);
    close_rpc(&a);
    close_rpc(&cb);
}
