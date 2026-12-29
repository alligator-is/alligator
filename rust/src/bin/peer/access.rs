//! Access part of the test peer (PLANUNG 3.4, 3.5, 4e.4): access, revocations and load
//! balancing.

use crate::{fail, hex_decode, service, text};
use alligator::*;
use std::sync::{Arc, Mutex};
use std::time::Duration;

pub(crate) fn new_access(
    cfg: &HandshakeConfig,
    root: Vec<u8>,
    local: &[AccessFact],
    admission: Duration,
    open: bool,
) -> Arc<Access> {
    let id = create_identity(cfg.seed, cfg.profile).unwrap_or_else(|e| fail(&e.to_string()));
    let az = new_authorizer(
        cfg.profile,
        &id.peer_id.0,
        &[root],
        local,
        DEFAULT_AUTHORIZER_LIMITS,
        &[],
    )
    .unwrap_or_else(|e| fail(&e.0));
    let store =
        create_token_store(None, DEFAULT_TOKEN_STORE_SIZE).unwrap_or_else(|e| fail(&e.to_string()));
    create_access(az, open, store, admission)
}

/// `--held`/`--token`: hex (only the token) or the text form `alt1…` with seal and key (11.2).
pub(crate) fn token_arg(t: &str) -> TokenBundle {
    if lower_text(trim_text(t)).starts_with("alt1") {
        parse_token_text(t).unwrap_or_else(|| fail("token invalid"))
    } else {
        TokenBundle {
            token: hex_decode(t).unwrap_or_else(|| fail("token invalid")),
            seal: None,
            root_pq_key: None,
            mandates: Vec::new(),
        }
    }
}
/// Checks access like js/src/bin/peer.ts: first without a token (tokens apply per peer
/// while a connection is open, 8.5), then with the token in HELLO, then with `$present`.
pub(crate) async fn access_client(
    addr: &str,
    mut cfg: HandshakeConfig<'static>,
    remote: &PeerId,
    tok: TokenBundle,
) {
    let remote: &'static PeerId = Box::leak(Box::new(remote.clone()));
    cfg.remote = Some(remote);
    let svc = service();
    let open = |refs: Vec<Vec<u8>>, tokens: Vec<TokenBundle>| {
        let (cfg, svc) = (&cfg, svc.clone());
        async move {
            let hello = Hello {
                manifest_hash: svc.manifest_hash.clone(),
                token_refs: refs,
                ..Hello::default()
            };
            let sc = connect_hello(addr, cfg, &hello)
                .await
                .unwrap_or_else(|e| fail(&format!("Handshake: {e}")));
            serve_rpc(
                sc,
                Some(svc),
                RpcConfig {
                    tokens,
                    ..RpcConfig::default()
                },
            )
        }
    };
    let code = |r: Result<Value, CallError>| r.err().map_or(0, |e| e.code);
    // 1. without a token: the server defers and closes after the deadline
    let c0 = open(vec![], vec![]).await;
    if code(invoke_name(&c0, "echo", vec![text("x")]).await) != CODE_CONNECTION_LOST {
        fail("not closed without token");
    }
    close_rpc(&c0);
    // 2. token in HELLO: echo allowed, callback 403
    let c1 = open(token_refs_of(std::slice::from_ref(&tok)), vec![tok.clone()]).await;
    let echo = invoke_name(&c1, "echo", vec![text("hi")]).await;
    if echo != Ok(text("hi")) {
        fail(&format!("echo: {echo:?}"));
    }
    if code(invoke_name(&c1, "callback", vec![text("x")]).await) != CODE_FORBIDDEN {
        fail("callback not 403");
    }
    close_rpc(&c1);
    tokio::time::sleep(Duration::from_millis(200)).await; // server sees the connection closed
    // 3. supplied later with $present: the deferred call then goes through
    let c2 = open(vec![], vec![]).await;
    let c3 = c2.clone();
    let call = tokio::spawn(async move { invoke_name(&c3, "echo", vec![text("late")]).await });
    tokio::time::sleep(Duration::from_millis(100)).await;
    if let Err(e) = present_tokens(&c2, &[tok]).await {
        fail(&format!("$present: {e}"));
    }
    if call.await.ok() != Some(Ok(text("late"))) {
        fail("echo after $present");
    }
    close_rpc(&c2);
}

pub(crate) fn new_revocations(
    root: Vec<u8>,
    poll: Duration,
    pq_key: Option<Vec<u8>>,
) -> Arc<Mutex<RevocationStore>> {
    let cfg = vec![RevocationRootConfig {
        root_id: root,
        root_pq_key: pq_key,
    }];
    let s = create_revocation_store(cfg, None, poll, 0).unwrap_or_else(|e| fail(&e.to_string()));
    Arc::new(Mutex::new(s))
}

fn now_secs() -> i64 {
    std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .map_or(0, |d| d.as_secs() as i64)
}

/// echo works, entry at the client, echo 403 (as in js/src/bin/peer.ts).
pub(crate) async fn revocation_client(
    addr: &str,
    mut cfg: HandshakeConfig<'static>,
    remote: &PeerId,
    tok: TokenBundle,
    root: Vec<u8>,
    entry: Vec<u8>,
) {
    let remote: &'static PeerId = Box::leak(Box::new(remote.clone()));
    cfg.remote = Some(remote);
    let svc = service();
    let store = new_revocations(root, Duration::from_secs(3600), tok.root_pq_key.clone());
    let hello = Hello {
        manifest_hash: svc.manifest_hash.clone(),
        token_refs: token_refs_of(std::slice::from_ref(&tok)),
        ..Hello::default()
    };
    let sc = connect_hello(addr, &cfg, &hello)
        .await
        .unwrap_or_else(|e| fail(&format!("Handshake: {e}")));
    let c = serve_rpc(
        sc,
        Some(svc),
        RpcConfig {
            tokens: vec![tok],
            revocations: Some(store.clone()),
            ..RpcConfig::default()
        },
    );
    if invoke_name(&c, "echo", vec![text("a")]).await != Ok(text("a")) {
        fail("echo");
    }
    let (res, _) = add_revocation(&mut store.lock().unwrap(), &entry, now_secs());
    if res != RevocationResult::Ok {
        fail(&format!("entry: {}", res.code()));
    }
    let t0 = std::time::Instant::now();
    loop {
        let r = invoke_name(&c, "echo", vec![text("b")]).await;
        if r.as_ref().err().map(|e| e.code) == Some(CODE_FORBIDDEN) {
            break;
        }
        if t0.elapsed() > Duration::from_secs(3) {
            fail(&format!("not rejected after 3 s: {r:?}"));
        }
        tokio::time::sleep(Duration::from_millis(50)).await;
    }
    close_rpc(&c);
}

/// Distributes `calls` calls of `lb.work` round robin over exactly the given providers
/// (`host:port=peer,…`, dialed when needed) and prints the answers and each provider's state. Then it
/// goes on calling until `paused` is paused: Windows needs 2 s to refuse a connection, and no call
/// waits for that when others answer.
pub(crate) async fn balance_client(
    cfg: HandshakeConfig<'static>,
    hello: Hello,
    list: &str,
    calls: usize,
    access: Option<Arc<Access>>,
    group: Option<String>,
    paused: Option<String>,
) -> String {
    let provs: Vec<(String, PeerId)> = list
        .split(',')
        .map(|x| {
            let (addr, peer) = x
                .split_once('=')
                .unwrap_or_else(|| fail("--balance: host:port=peer"));
            (
                addr.to_string(),
                parse_peer_id_text(peer).unwrap_or_else(|_| fail("peer ID invalid")),
            )
        })
        .collect();
    let table = Arc::new(provs.clone());
    let dial: DialFn = Arc::new(move |peer: PeerId| {
        let (table, hello, access) = (table.clone(), hello.clone(), access.clone());
        Box::pin(async move {
            let addr = table
                .iter()
                .find(|(_, p)| *p == peer)
                .map(|(a, _)| a.clone())
                .ok_or(PoolError::NoConn)?;
            let remote: &'static PeerId = Box::leak(Box::new(peer));
            let hs = HandshakeConfig {
                remote: Some(remote),
                ..cfg
            };
            let sc = connect_hello(addr.as_str(), &hs, &hello)
                .await
                .map_err(|e| PoolError::Dial(Arc::new(e)))?;
            Ok(serve_rpc(
                sc,
                None,
                RpcConfig {
                    access,
                    ..RpcConfig::default()
                },
            ))
        })
    });
    let b = create_balancer(BalancerOptions {
        providers: provs.iter().map(|(_, p)| p.clone()).collect(),
        only: true,
        dial: Some(dial),
        ..Default::default()
    });
    let rr = BalanceOptions {
        mode: Some("roundRobin".into()),
        needs: group.map(|g| Needs {
            must: Some(Requirement {
                groups: Some(vec![g.split(',').map(String::from).collect()]),
                ..Default::default()
            }),
            ..Default::default()
        }),
        ..Default::default()
    };
    let mut names = std::collections::BTreeSet::new();
    let mut ok = 0;
    for _ in 0..calls {
        match balanced_call(&b, "lb.work", vec![], &rr).await {
            Ok(Value::Text(t)) => {
                names.insert(t);
                ok += 1;
            }
            Ok(v) => fail(&format!("lb.work: {v:?}")),
            Err(e) => fail(&format!("lb.work: {}", e.code)),
        }
    }
    let mut states: Vec<(&PeerId, &str)> = provs
        .iter()
        .map(|(_, p)| (p, provider_state(&b, p)))
        .collect();
    if let Some(down) = paused {
        let down = parse_peer_id_text(&down).unwrap_or_else(|_| fail("--until-paused invalid"));
        let end = tokio::time::Instant::now() + Duration::from_secs(20);
        while provider_state(&b, &down) != "paused" && tokio::time::Instant::now() < end {
            let _ = balanced_call(&b, "lb.work", vec![], &rr).await;
            tokio::time::sleep(Duration::from_millis(50)).await;
        }
        // only this one: 5 s after its 429 the busy one may be asked again
        for (_, s) in states.iter_mut().filter(|(p, _)| **p == down) {
            *s = provider_state(&b, &down);
        }
    }
    let mut states: Vec<String> = states
        .iter()
        .map(|(p, s)| format!("{}:{s}", peer_id_text(p)))
        .collect();
    states.sort();
    close_balancer(&b).await;
    format!(
        "balance ok={ok} answered={} states={}",
        names.into_iter().collect::<Vec<_>>().join(","),
        states.join(",")
    )
}
