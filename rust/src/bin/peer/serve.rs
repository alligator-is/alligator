//! Basic roles of the test peer: the server (`serve`) and the client flow (`client`).

use crate::quic::{connect, over_quic, serve_calls};
use crate::{ADMIN, BURST, MDNS_OFF, PKARR_RELAYS, arg, fail, fast, phase2, service, text};
use alligator::*;
use std::sync::Arc;
use std::sync::atomic::Ordering;
use tokio::net::TcpListener;

/// Creates the settings of each connection (like `NodeConfig::rpc`).
pub(crate) type RpcFn = Arc<dyn Fn() -> RpcConfig + Send + Sync>;

pub(crate) async fn serve(
    addr: &str,
    cfg: HandshakeConfig<'static>,
    hello: Hello,
    rpc: RpcFn,
    limits: Limits,
    local_at: Option<String>,
    lookup: Arc<Lookup>,
) {
    let args: Vec<String> = std::env::args().collect();
    let id = create_identity(cfg.seed, cfg.profile).unwrap_or_else(|e| fail(&e.to_string()));
    if over_quic() {
        let node = NodeConfig {
            handshake: cfg,
            accept: AcceptOptions::default(),
            hello,
            limits,
            rpc,
            on_conn: None,
        };
        return serve_calls(addr, &id, node).await;
    }
    let ln = TcpListener::bind(addr)
        .await
        .unwrap_or_else(|e| fail(&e.to_string()));
    let node = || NodeConfig {
        handshake: cfg,
        accept: AcceptOptions::default(),
        hello: hello.clone(),
        limits,
        rpc: rpc.clone(),
        on_conn: ADMIN.get().map(|a| {
            let a = a.clone();
            Arc::new(move |c: RpcConn| track_conn(&a, &c, "in"))
                as Arc<dyn Fn(RpcConn) + Send + Sync>
        }),
    };
    let svc = service();
    if let Some(path) = local_at {
        serve_local(&path, svc.clone(), node())
            .unwrap_or_else(|e| fail(&format!("local transport {path}: {e}")));
    }
    let bound = ln.local_addr().unwrap();
    if args
        .iter()
        .any(|a| a == "--announce-self" || a == "-announce-self")
    {
        let proto = if bound.is_ipv4() { "ip4" } else { "ip6" };
        let m = format!("/{proto}/{}/tcp/{}", bound.ip(), bound.port());
        set_announce(
            &lookup,
            vec![parse_multiaddr(&m).unwrap_or_else(|e| fail(&e.0))],
        );
    }
    let mut _join = None;
    if let Some(join) = arg(&args, "--join") {
        // Register with the other node: keep the connection open, one $lookup (SPEC 4)
        let jr = parse_peer_id_text(&arg(&args, "--join-remote").unwrap_or_default())
            .unwrap_or_else(|_| fail("join: peer ID invalid"));
        let jr: &'static PeerId = Box::leak(Box::new(jr));
        let mut jc = cfg;
        jc.remote = Some(jr);
        let h = Hello {
            features: hello.features,
            manifest_hash: svc.manifest_hash.clone(),
            ..Hello::default()
        };
        let sc = connect_hello(&join, &jc, &h)
            .await
            .unwrap_or_else(|e| fail(&format!("join: {e}")));
        let j = serve_rpc(sc, Some(svc.clone()), rpc());
        lookup_peer(&j, jr)
            .await
            .unwrap_or_else(|e| fail(&format!("join: {e}")));
        _join = Some(j);
    }
    // mDNS (step 4.6): only with --mdns; with node.json only with "mdns": {"answer": true} (or true)
    let mut mdns_at = String::new();
    let mut _mdns = None;
    if let Some(m) = arg(&args, "--mdns")
        && !MDNS_OFF.load(Ordering::Relaxed)
    {
        let ip = bound.ip().to_string();
        let k_net = net_key(cfg.app_key);
        let r = serve_mdns(MdnsServeOptions {
            k_nets: Arc::new(move || vec![k_net.clone()]),
            peer: id.peer_id.clone(),
            tcp_port: bound.port(),
            ips: Arc::new(move || local_ips(&ip)),
            bind: (m != "multicast").then(|| m.parse().unwrap_or_else(|_| fail("--mdns invalid"))),
            now: None,
        })
        .await
        .unwrap_or_else(|e| fail(&format!("mDNS: {e}")));
        mdns_at = format!(" mdns={}", r.addr.port());
        _mdns = Some(r);
    }
    // pkarr (step 4.7): only with --pkarr or "pkarr" in node.json; the addresses of the own
    // record, then again every 45 min
    let relays = arg(&args, "--pkarr")
        .map(|r| vec![r])
        .unwrap_or_else(|| PKARR_RELAYS.get().cloned().unwrap_or_default());
    let mut pkarr_at = String::new();
    if !relays.is_empty() {
        let publish = {
            let id = Arc::new(
                create_identity(cfg.seed, cfg.profile).unwrap_or_else(|e| fail(&e.to_string())),
            );
            let (lookup, relays) = (lookup.clone(), relays.clone());
            let k_net = net_key(cfg.app_key);
            move || {
                let (lookup, id, relays, k_net) =
                    (lookup.clone(), id.clone(), relays.clone(), k_net.clone());
                async move {
                    let mut nonce = [0u8; 12];
                    getrandom::fill(&mut nonce).map_err(|e| e.to_string())?;
                    let (name, payload) = create_pkarr(
                        &id,
                        &k_net,
                        &announce(&lookup),
                        now_ms() as u64 * 1000,
                        &nonce,
                    )?;
                    for r in &relays {
                        publish_pkarr(r, &name, &payload, &None).await?;
                    }
                    Ok::<(), String>(())
                }
            }
        };
        publish()
            .await
            .unwrap_or_else(|e| fail(&format!("pkarr: {e}")));
        tokio::spawn(async move {
            loop {
                tokio::time::sleep(PKARR_REPUBLISH).await;
                let _ = publish().await;
            }
        });
        pkarr_at = format!(" pkarr={}", relays.len());
    }
    println!(
        "listening {} {}{}{}",
        bound,
        peer_id_text(&id.peer_id),
        mdns_at,
        pkarr_at
    );
    serve_listener(ln, svc, node()).await
}

/// What the client does on its connection.
pub(crate) enum Flow {
    Calls { measure: bool, his: Option<u64> },
    Phase2,
    Fast,
}

pub(crate) async fn client(
    addr: &str,
    mut cfg: HandshakeConfig<'static>,
    remote: &PeerId,
    mut hello: Hello,
    flow: Flow,
) {
    let remote: &'static PeerId = Box::leak(Box::new(remote.clone()));
    cfg.remote = Some(remote);
    let svc = service();
    hello.manifest_hash = svc.manifest_hash.clone();
    let sc = connect(addr, &cfg, &hello)
        .await
        .unwrap_or_else(|e| fail(&format!("Handshake: {e}")));
    let rh = sc.remote_hello.clone().unwrap_or_default();
    if rh.token_refs.len() != hello.token_refs.len() || rh.manifest_hash != svc.manifest_hash {
        fail("HELLO_R does not match");
    }
    let level = sc.level;
    // Phase 2: own limit above 64, so that the 65th call reaches the server (429).
    let c = serve_rpc(
        sc,
        Some(svc),
        RpcConfig {
            max_outbound: 128,
            ..RpcConfig::default()
        },
    );
    let (measure, his) = match flow {
        Flow::Calls { measure, his } => (measure, his),
        Flow::Phase2 => {
            phase2::client(&c)
                .await
                .unwrap_or_else(|e| fail(&format!("Phase 2: {e}")));
            println!("ok phase2");
            return close_rpc(&c);
        }
        Flow::Fast => {
            let seen = fast::client(&c).await;
            println!("ok fast {}", seen.unwrap_or_else(|e| fail(&e)));
            return close_rpc(&c);
        }
    };
    if let Some(n) = his {
        phase2::his(&c, n).await.unwrap_or_else(|e| fail(&e));
        println!("ok his");
        close_rpc(&c);
        return;
    }
    let check = |what: &str, ok: bool| {
        if !ok {
            fail(what)
        }
    };
    if measure {
        // cold: $manifest and echo; warm: only echo (manifest in the cache)
        for _ in 0..2 {
            check(
                "echo",
                invoke_name(&c, "echo", vec![text("hi")]).await == Ok(text("hi")),
            );
        }
        if cfg.profile == Profile::Pq {
            // profile pq: one more setup with known keys (normal case, SPEC 4.1)
            let sc2 = connect_hello(addr, &cfg, &hello)
                .await
                .unwrap_or_else(|e| fail(&format!("second setup: {e}")));
            drop(sc2);
        }
        println!("ok level={level}");
        close_rpc(&c);
        return;
    }
    for i in 0..100 {
        check(
            &format!("echo {i}"),
            invoke(&c, 8, vec![text("hi")]).await == Ok(text("hi")),
        );
    }
    let values = vec![
        text("hi"),
        Value::Map(vec![
            (Value::Int(7), Value::Bool(false)),
            (
                text("a"),
                Value::Array(vec![
                    Value::Int(1),
                    Value::Int(-2),
                    Value::Float(1.5),
                    Value::Null,
                    Value::Bool(true),
                    Value::Bytes(vec![1, 2, 3]),
                ]),
            ),
            (text("b"), text("ü")),
        ]),
        Value::Bytes(vec![0xab; 60000]),
    ];
    for v in values {
        let r = invoke_name(&c, "echo", vec![v.clone()]).await;
        check(
            &format!("echo: {r:?}"),
            r.map(|x| encode_value(&x).ok()) == Ok(encode_value(&v).ok()),
        );
    }
    check(
        "unknown method",
        invoke(&c, 99, vec![]).await.err().map(|e| e.code) == Some(CODE_NOT_FOUND),
    );
    check(
        "echo without argument",
        invoke_name(&c, "echo", vec![]).await.err().map(|e| e.code) == Some(CODE_BAD_REQUEST),
    );
    let d = describe(&c).await;
    let want = Value::Map(vec![(text("desc"), text("returns the argument"))]);
    check(
        &format!("$describe: {d:?}"),
        matches!(&d, Ok(Value::Map(m)) if m.iter().any(|(k, v)| *k == text("echo") && *v == want)),
    );
    check(
        "callback",
        invoke_name(&c, "callback", vec![text("back")]).await == Ok(text("back")),
    );
    // 50 concurrent calls: go out batched and come back batched.
    let (m0, _) = sent_stats(&c);
    let tasks: Vec<_> = (0..BURST)
        .map(|i| {
            let c = c.clone();
            tokio::spawn(async move {
                invoke(&c, 8, vec![Value::Int(i as i128)]).await == Ok(Value::Int(i as i128))
            })
        })
        .collect();
    for t in tasks {
        check("concurrent calls", t.await.unwrap_or(false));
    }
    let (m1, _) = sent_stats(&c);
    // over QUIC every call has a stream and a message of its own
    let batched = m1 - m0 < BURST || over_quic();
    check(&format!("batching: {} messages", m1 - m0), batched);
    println!("ok level={level}");
    close_rpc(&c);
}
