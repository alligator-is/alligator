//! Verbindungen pro Peer-ID und doppelte Verbindungen (SPEC 5.2), leeres Manifest (SPEC 7).

use alligator_wire::*;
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

/// Ein Knoten: Dienst, Listener und Pool; `who` antwortet mit dem Namen, `slow` wartet
/// auf `release`.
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
                    Ok(Value::Text("fertig".into()))
                }
            }),
        },
    ])
    .unwrap();
    let id = create_identity(seed, Profile::Classic).unwrap().peer_id;
    let no_dial = dial_fn(|_peer: PeerId| async {
        Err::<RpcConn, _>(std::io::Error::other("dial nicht gesetzt"))
    });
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

/// Setzt die Wählfunktion von `from` zu `to`.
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

/// `a` hat die kleinere Peer-ID.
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
        _ => panic!("Text erwartet: {v:?}"),
    }
}

#[tokio::test]
async fn gleichzeitiges_waehlen_behaelt_dieselbe_verbindung() {
    let (a, b) = two_nodes().await;
    let (ra, rb) = tokio::join!(pool_get(&a.pool, &b.id), pool_get(&b.pool, &a.id));
    ra.unwrap();
    rb.unwrap();
    assert_eq!(a.dials.load(Ordering::SeqCst), 1);
    assert_eq!(b.dials.load(Ordering::SeqCst), 1);
    wait_for("je eine Verbindung", || {
        pool_conns(&a.pool, &b.id).len() == 1 && pool_conns(&b.pool, &a.id).len() == 1
    })
    .await;
    let keep_a = pool_conns(&a.pool, &b.id).remove(0);
    let keep_b = pool_conns(&b.pool, &a.id).remove(0);
    assert!(keep_a.initiator, "a (kleinere Peer-ID) hat gewählt");
    assert!(!keep_b.initiator, "b hat angenommen");
    assert_eq!(text(call(&keep_a, "who", vec![]).await.unwrap()), b.name);
    assert_eq!(text(call(&keep_b, "who", vec![]).await.unwrap()), a.name);
    let again = pool_get(&a.pool, &b.id).await.unwrap();
    assert!(Arc::ptr_eq(&again, &keep_a));
    assert_eq!(a.dials.load(Ordering::SeqCst), 1, "kein neues Wählen");
    pool_close(&a.pool);
    pool_close(&b.pool);
}

#[tokio::test]
async fn abbau_laesst_offenen_aufruf_zu_ende_laufen() {
    let (a, b) = two_nodes().await;
    // b wählt zuerst; diese Verbindung ist nicht die bevorzugte (b hat die größere ID).
    let old = pool_get(&b.pool, &a.id).await.unwrap();
    assert!(old.initiator);
    let o = old.clone();
    let pending = tokio::spawn(async move { call(&o, "slow", vec![]).await });
    tokio::time::sleep(Duration::from_millis(20)).await;
    // a wählt selbst (z. B. weil es die alte noch nicht kannte): die bevorzugte.
    let dial = a.pool.clone();
    let keep = {
        // Wählfunktion direkt aufrufen, damit eine zweite Verbindung entsteht.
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
    wait_for("alte im Abbau", || rpc_draining(&old)).await;
    tokio::time::sleep(Duration::from_millis(120)).await; // länger als drain_grace
    assert!(!rpc_closed(&old), "trotz offenem Aufruf geschlossen");
    a.release.notify_one();
    assert_eq!(text(pending.await.unwrap().unwrap()), "fertig");
    wait_for("alte geschlossen", || rpc_closed(&old)).await;
    assert!(!rpc_closed(&keep));
    assert_eq!(text(call(&keep, "who", vec![]).await.unwrap()), b.name);
    assert!(
        !pool_get(&b.pool, &a.id).await.unwrap().initiator,
        "b nutzt die von a gewählte"
    );
    pool_close(&a.pool);
    pool_close(&b.pool);
}

#[tokio::test]
async fn gleichzeitige_pool_get_waehlen_einmal() {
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
    wait_for("aus dem Pool", || pool_conns(&a.pool, &b.id).is_empty()).await;
    let c = pool_get(&a.pool, &b.id).await.unwrap();
    assert_eq!(text(call(&c, "who", vec![]).await.unwrap()), b.name);
    assert_eq!(a.dials.load(Ordering::SeqCst), 2);
    // Ein Fehler beim Wählen kommt an; der nächste Versuch wählt neu.
    pool_set_dial(
        &a.pool,
        dial_fn(|_p: PeerId| async { Err::<RpcConn, _>(std::io::Error::other("weg")) }),
    );
    close_rpc(&c);
    wait_for("aus dem Pool", || pool_conns(&a.pool, &b.id).is_empty()).await;
    let Err(err) = pool_get(&a.pool, &b.id).await else {
        panic!("Fehler erwartet")
    };
    assert_eq!(err.to_string(), "weg");
    can_dial(&a, &b);
    assert!(pool_get(&a.pool, &b.id).await.is_ok());
    pool_close(&a.pool);
    pool_close(&b.pool);
}

#[tokio::test]
async fn ohne_angebot_hash_des_leeren_manifests() {
    let inbound: Arc<Mutex<Option<RpcConn>>> = Arc::default();
    let i = inbound.clone();
    let b = start_node(
        "b",
        &S2,
        Some(Arc::new(move |c| *i.lock().unwrap() = Some(c))),
    )
    .await;
    // Hello::default(): manifest_hash leer, also Hash des leeren Manifests.
    let sc = connect_hello(b.addr.as_str(), &hs(&S3, Some(&b.id)), &Hello::default())
        .await
        .unwrap();
    let c = serve_rpc(sc, None, RpcConfig::default());
    assert_eq!(text(call(&c, "who", vec![]).await.unwrap()), "b"); // hebt die Sendesperre auf (B7)
    wait_for("angenommen", || inbound.lock().unwrap().is_some()).await;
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
    assert!(err.to_string().contains("manifest_hash muss 16 Byte"));
    close_rpc(&c);
    close_rpc(&inb);
}
