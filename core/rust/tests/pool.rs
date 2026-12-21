//! Connections per peer ID and duplicate connections (SPEC 5.2), empty manifest (SPEC 7).

use alligator::*;
use std::sync::atomic::{AtomicU64, Ordering};
use std::sync::{Arc, Mutex};
use std::time::Duration;
use tokio::net::TcpListener;
use tokio::sync::Notify;

static S1: [u8; 32] = [1; 32];
static S2: [u8; 32] = [2; 32];
static S3: [u8; 32] = [3; 32];

fn hs<'a>(seed: &'a [u8; 32], remote: Option<&'a PeerId>) -> HandshakeConfig<'a> {
    HandshakeConfig {
        profile: Profile::Classic,
        app_key: "test",
        seed,
        remote,
        ephemeral: None,
        keys: None,
        kem_random: None,
    }
}

/// A node: service, listener and pool; `who` answers with the name, `slow` waits
/// for `release`.
struct Node {
    name: &'static str,
    seed: &'static [u8; 32],
    id: PeerId,
    addr: String,
    svc: Arc<Service>,
    pool: Pool,
    dials: Arc<AtomicU64>,
    release: Arc<Notify>,
}

async fn start_node(
    name: &'static str,
    seed: &'static [u8; 32],
    on_conn: Option<Arc<dyn Fn(RpcConn) + Send + Sync>>,
) -> Node {
    let release = Arc::new(Notify::new());
    let r = release.clone();
    let svc = create_service(vec![
        ServiceMethod {
            name: "who".into(),
            id: 8,
            describe: None,
            handler: handler(move |_c: Call| async move { Ok(Value::Text(name.into())) }),
        },
        ServiceMethod {
            name: "slow".into(),
            id: 9,
            describe: None,
            handler: handler(move |_c: Call| {
                let r = r.clone();
                async move {
                    r.notified().await;
                    Ok(Value::Text("done".into()))
                }
            }),
        },
    ])
    .unwrap();
    let id = create_identity(seed, Profile::Classic).unwrap().peer_id;
    let no_dial =
        dial_fn(|_peer: PeerId| async { Err::<RpcConn, _>(std::io::Error::other("dial not set")) });
    let pool = new_pool(id.clone(), no_dial, Some(Duration::from_millis(50)));
    let ln = TcpListener::bind("127.0.0.1:0").await.unwrap();
    let addr = ln.local_addr().unwrap().to_string();
    let p = pool.clone();
    let cfg = NodeConfig {
        handshake: hs(seed, None),
        accept: AcceptOptions {
            timeout: Duration::from_secs(10),
            failure_delay: Duration::ZERO,
        },
        hello: Hello::default(),
        limits: DEFAULT_LIMITS,
        rpc: Arc::new(RpcConfig::default),
        on_conn: Some(on_conn.unwrap_or_else(|| Arc::new(move |c| pool_add(&p, c)))),
    };
    tokio::spawn(serve_listener(ln, svc.clone(), cfg));
    Node {
        name,
        seed,
        id,
        addr,
        svc,
        pool,
        dials: Arc::new(AtomicU64::new(0)),
        release,
    }
}

/// Sets the dial function from `from` to `to`.
fn can_dial(from: &Node, to: &Node) {
    let (seed, addr, svc, dials) = (
        from.seed,
        to.addr.clone(),
        from.svc.clone(),
        from.dials.clone(),
    );
    pool_set_dial(
        &from.pool,
        dial_fn(move |peer: PeerId| {
            let (addr, svc) = (addr.clone(), svc.clone());
            dials.fetch_add(1, Ordering::SeqCst);
            async move {
                let hello = Hello {
                    manifest_hash: svc.manifest_hash.clone(),
                    ..Hello::default()
                };
                let sc = connect_hello(addr.as_str(), &hs(seed, Some(&peer)), &hello).await?;
                Ok::<_, TransportError>(serve_rpc(sc, Some(svc), RpcConfig::default()))
            }
        }),
    );
}

/// `a` has the smaller peer ID.
async fn two_nodes() -> (Node, Node) {
    let x = start_node("x", &S1, None).await;
    let y = start_node("y", &S2, None).await;
    let (a, b) = if x.id < y.id { (x, y) } else { (y, x) };
    can_dial(&a, &b);
    can_dial(&b, &a);
    (a, b)
}

async fn wait_for(what: &str, cond: impl Fn() -> bool) {
    for _ in 0..600 {
        if cond() {
            return;
        }
        tokio::time::sleep(Duration::from_millis(5)).await;
    }
    panic!("{what}");
}

fn text(v: Value) -> String {
    match v {
        Value::Text(s) => s,
        _ => panic!("text expected: {v:?}"),
    }
}

#[tokio::test]
async fn simultaneous_dial_keeps_same_connection() {
    let (a, b) = two_nodes().await;
    let (ra, rb) = tokio::join!(pool_get(&a.pool, &b.id), pool_get(&b.pool, &a.id));
    ra.unwrap();
    rb.unwrap();
    assert_eq!(a.dials.load(Ordering::SeqCst), 1);
    assert_eq!(b.dials.load(Ordering::SeqCst), 1);
    wait_for("one connection each", || {
        pool_conns(&a.pool, &b.id).len() == 1 && pool_conns(&b.pool, &a.id).len() == 1
    })
    .await;
    let keep_a = pool_conns(&a.pool, &b.id).remove(0);
    let keep_b = pool_conns(&b.pool, &a.id).remove(0);
    assert!(keep_a.initiator, "a (smaller peer ID) dialed");
    assert!(!keep_b.initiator, "b accepted");
    assert_eq!(text(call(&keep_a, "who", vec![]).await.unwrap()), b.name);
    assert_eq!(text(call(&keep_b, "who", vec![]).await.unwrap()), a.name);
    let again = pool_get(&a.pool, &b.id).await.unwrap();
    assert!(Arc::ptr_eq(&again, &keep_a));
    assert_eq!(a.dials.load(Ordering::SeqCst), 1, "no new dial");
    pool_close(&a.pool);
    pool_close(&b.pool);
}

#[tokio::test]
async fn draining_lets_open_call_finish() {
    let (a, b) = two_nodes().await;
    // b dials first; this connection is not the preferred one (b has the larger ID).
    let old = pool_get(&b.pool, &a.id).await.unwrap();
    assert!(old.initiator);
    let o = old.clone();
    let pending = tokio::spawn(async move { call(&o, "slow", vec![]).await });
    tokio::time::sleep(Duration::from_millis(20)).await;
    // a dials itself (e.g. because it did not know the old one yet): the preferred one.
    let dial = a.pool.clone();
    let keep = {
        // Call the dial function directly so that a second connection is created.
        let sc = connect_hello(
            b.addr.as_str(),
            &hs(a.seed, Some(&b.id)),
            &Hello {
                manifest_hash: a.svc.manifest_hash.clone(),
                ..Hello::default()
            },
        )
        .await
        .unwrap();
        serve_rpc(sc, Some(a.svc.clone()), RpcConfig::default())
    };
    pool_add(&dial, keep.clone());
    wait_for("old one draining", || rpc_draining(&old)).await;
    tokio::time::sleep(Duration::from_millis(120)).await; // longer than drain_grace
    assert!(!rpc_closed(&old), "closed despite open call");
    a.release.notify_one();
    assert_eq!(text(pending.await.unwrap().unwrap()), "done");
    wait_for("old one closed", || rpc_closed(&old)).await;
    assert!(!rpc_closed(&keep));
    assert_eq!(text(call(&keep, "who", vec![]).await.unwrap()), b.name);
    assert!(
        !pool_get(&b.pool, &a.id).await.unwrap().initiator,
        "b uses the one dialed by a"
    );
    pool_close(&a.pool);
    pool_close(&b.pool);
}

#[tokio::test]
async fn concurrent_pool_get_dials_once() {
    let (a, b) = two_nodes().await;
    let mut tasks = Vec::new();
    for _ in 0..10 {
        let (p, id) = (a.pool.clone(), b.id.clone());
        tasks.push(tokio::spawn(
            async move { pool_get(&p, &id).await.unwrap() },
        ));
    }
    let mut conns = Vec::new();
    for t in tasks {
        conns.push(t.await.unwrap());
    }
    assert!(conns.iter().all(|c| Arc::ptr_eq(c, &conns[0])));
    assert_eq!(a.dials.load(Ordering::SeqCst), 1);
    close_rpc(&conns[0]);
    wait_for("out of the pool", || pool_conns(&a.pool, &b.id).is_empty()).await;
    let c = pool_get(&a.pool, &b.id).await.unwrap();
    assert_eq!(text(call(&c, "who", vec![]).await.unwrap()), b.name);
    assert_eq!(a.dials.load(Ordering::SeqCst), 2);
    // A dial error arrives; the next attempt dials again.
    pool_set_dial(
        &a.pool,
        dial_fn(|_p: PeerId| async { Err::<RpcConn, _>(std::io::Error::other("gone")) }),
    );
    close_rpc(&c);
    wait_for("out of the pool", || pool_conns(&a.pool, &b.id).is_empty()).await;
    let Err(err) = pool_get(&a.pool, &b.id).await else {
        panic!("error expected")
    };
    assert_eq!(err.to_string(), "gone");
    can_dial(&a, &b);
    assert!(pool_get(&a.pool, &b.id).await.is_ok());
    pool_close(&a.pool);
    pool_close(&b.pool);
}

#[tokio::test]
async fn without_offer_hash_of_empty_manifest() {
    let inbound: Arc<Mutex<Option<RpcConn>>> = Arc::default();
    let i = inbound.clone();
    let b = start_node(
        "b",
        &S2,
        Some(Arc::new(move |c| *i.lock().unwrap() = Some(c))),
    )
    .await;
    // Hello::default(): manifest_hash empty, so hash of the empty manifest.
    let sc = connect_hello(b.addr.as_str(), &hs(&S3, Some(&b.id)), &Hello::default())
        .await
        .unwrap();
    let c = serve_rpc(sc, None, RpcConfig::default());
    assert_eq!(text(call(&c, "who", vec![]).await.unwrap()), "b"); // lifts the send block (B7)
    wait_for("accepted", || inbound.lock().unwrap().is_some()).await;
    let inb = inbound.lock().unwrap().clone().unwrap();
    assert_eq!(
        inb.remote_hello.as_ref().unwrap().manifest_hash,
        EMPTY_MANIFEST_HASH.to_vec()
    );
    assert!(remote_manifest(&inb).await.unwrap().is_empty());
    assert_eq!(
        create_service(vec![]).unwrap().manifest_hash,
        EMPTY_MANIFEST_HASH.to_vec()
    );
    let bad = Hello {
        manifest_hash: vec![0; 15],
        ..Hello::default()
    };
    let err = encode_hello(&bad, false).unwrap_err();
    assert_eq!(err, HelloError::ManifestHashLength(15));
    assert!(err.to_string().contains("manifest_hash must be 16 bytes"));
    close_rpc(&c);
    close_rpc(&inb);
}
