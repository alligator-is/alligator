//! Tokens in the HELLO per remote side (SPEC 8.7, PLANUNG EL26): `held_for` picks the own
//! tokens of the inviting node (and its own devices) plus those without `.from`, at most 8;
//! HELLO_I, HELLO_R, `$token` and the own connection to a relay use that choice.

use alligator::issue::{Grant, create_root, issue_token};
use alligator::run::{RunOptions, RunningNode, accept_invite, close_node, run_node, stop_node};
use alligator::*;
use std::path::{Path, PathBuf};
use std::sync::{Arc, Mutex};
use std::time::Duration;
use tokio::net::TcpListener;

fn seed(b: u8) -> &'static [u8; 32] {
    Box::leak(Box::new([b; 32]))
}

fn peer(b: u8) -> PeerId {
    create_identity(&[b; 32], Profile::Classic).unwrap().peer_id
}

fn t(s: &str) -> Value {
    Value::Text(s.into())
}

fn now_s() -> u64 {
    std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .unwrap()
        .as_secs()
}

/// A token of the root with seed `root` for `holder`.
fn token(root: u8, holder: &PeerId) -> TokenBundle {
    let r = create_root(&[root; 32], Profile::Classic).unwrap();
    issue_token(
        &r,
        &Grant {
            holder: holder.0.clone(),
            rights: vec!["echo".into()],
            expires: Some(now_s() as i64 + 3600),
            ..Grant::default()
        },
    )
    .unwrap()
}

/// A node folder: group visitors may call echo, metadata level 1; `extra` goes into node.json.
fn node_dir(name: &str, b: u8, extra: &str) -> PathBuf {
    let dir = std::env::temp_dir().join(format!(
        "alligator-heldfor-{name}-{b}-{}",
        std::process::id()
    ));
    let _ = std::fs::remove_dir_all(&dir);
    std::fs::create_dir_all(&dir).unwrap();
    std::fs::write(
        dir.join("node.seed"),
        format!("{:02x}", b).repeat(32) + "\n",
    )
    .unwrap();
    std::fs::write(
        dir.join("access.datalog"),
        "group_right(\"visitors\", \"echo\");\n",
    )
    .unwrap();
    std::fs::write(
        dir.join("node.json"),
        format!(
            r#"{{"v": 1, "seed": "node.seed", "appKey": "test", "profile": "classic", "listen": ["/ip4/127.0.0.1/tcp/0"], "mdns": false, "local": false, "metadata": 1, "access": "access.datalog", "limits": {{"datalogTimeMs": 1000}}{extra}}}"#
        ),
    )
    .unwrap();
    dir
}

/// Keeps `b` in `held/` of the node at `dir`, bound to `from` (with devices and lost ones)
/// if given, as accepting an invitation does.
fn keep(dir: &Path, b: &TokenBundle, from: Option<(&PeerId, Vec<PeerId>, Vec<PeerId>)>) {
    let path = dir.join("node.json");
    save_held(&held_dir(&path), b).unwrap();
    if let Some((p, devices, lost)) = from {
        let f = HeldFrom {
            peer: p.clone(),
            at: now_s(),
            devices,
            lost,
            key: false,
            guest: false,
            settled: false,
            inviter: None,
            back: None,
        };
        save_held_from(&path, &token_ref(&b.token), &f).unwrap();
    }
}

fn setup(dir: &Path) -> NodeSetup {
    let loaded = load_node_config(&dir.join("node.json")).unwrap();
    node_from_config(&loaded, now_s() as i64 * 1000).unwrap()
}

fn refs(v: &[TokenBundle]) -> Vec<Vec<u8>> {
    token_refs_of(v)
}

#[test]
fn held_for_picks_per_peer() {
    let dir = node_dir("pick", 2, "");
    let me = peer(2);
    // 9 invitations of 9 different inviting nodes, then one token without `.from`
    let inviters: Vec<PeerId> = (0..9).map(|k| peer(0x40 + k)).collect();
    let mut held: Vec<TokenBundle> = (0..9).map(|k| token(0x60 + k, &me)).collect();
    let dev = peer(0x50);
    let gone = peer(0x51);
    for (k, b) in held.iter().enumerate() {
        // inviter 0 has two own devices, one of them lost
        let (devices, lost) = if k == 0 {
            (vec![dev.clone(), gone.clone()], vec![gone.clone()])
        } else {
            (vec![], vec![])
        };
        keep(&dir, b, Some((&inviters[k], devices, lost)));
    }
    let open = token(0x70, &me);
    keep(&dir, &open, None);
    held.push(open.clone());
    let s = setup(&dir);
    s.admin.lock().unwrap().held = held.clone();

    for (k, inviter) in inviters.iter().enumerate() {
        let got = held_for(&s, inviter);
        assert_eq!(refs(&got), refs(&[held[k].clone(), open.clone()]), "{k}");
        assert!(got.len() <= HELLO_TOKEN_SLOTS);
    }
    // an own device of the inviting node counts, a lost one does not
    assert_eq!(
        refs(&held_for(&s, &dev)),
        refs(&[held[0].clone(), open.clone()])
    );
    assert_eq!(
        refs(&held_for(&s, &gone)),
        refs(std::slice::from_ref(&open))
    );
    // a stranger gets only the open token
    assert_eq!(
        refs(&held_for(&s, &peer(0x55))),
        refs(std::slice::from_ref(&open))
    );
    // the function form reads the tokens as they are at the call
    let f = held_for_fn(&s);
    assert_eq!(refs(&f(&inviters[3])), refs(&held_for(&s, &inviters[3])));
    let _ = std::fs::remove_dir_all(dir);
}

#[test]
fn held_for_at_most_eight() {
    let dir = node_dir("eight", 3, "");
    let me = peer(3);
    let open: Vec<TokenBundle> = (0..9).map(|k| token(0x60 + k, &me)).collect();
    for b in &open {
        keep(&dir, b, None);
    }
    let s = setup(&dir);
    s.admin.lock().unwrap().held = open.clone();
    let got = held_for(&s, &peer(0x40));
    assert_eq!(got.len(), HELLO_TOKEN_SLOTS);
    assert_eq!(refs(&got), refs(&open[..8]), "in order");

    // a token of the inviting node comes first, even when it came last
    let inviter = peer(0x41);
    let mine = token(0x70, &me);
    keep(&dir, &mine, Some((&inviter, vec![], vec![])));
    s.admin.lock().unwrap().held.push(mine.clone());
    let got = held_for(&s, &inviter);
    assert_eq!(got.len(), HELLO_TOKEN_SLOTS);
    assert_eq!(refs(&got[..1]), refs(&[mine]));
    assert_eq!(refs(&got[1..]), refs(&open[..7]));
    // for others it is left out
    assert_eq!(refs(&held_for(&s, &peer(0x42))), refs(&open[..8]));
    let _ = std::fs::remove_dir_all(dir);
}

#[test]
fn rpc_own_tokens_per_peer() {
    let a = token(0x60, &peer(2));
    let b = token(0x61, &peer(2));
    let (a2, b2) = (a.clone(), b.clone());
    let cfg = RpcConfig {
        tokens: vec![a.clone(), b.clone()],
        tokens_for: Some(Arc::new(move |p: &PeerId| {
            if *p == peer(0x40) {
                vec![a2.clone()]
            } else {
                vec![b2.clone()]
            }
        })),
        ..RpcConfig::default()
    };
    assert_eq!(
        refs(&own_tokens(&cfg, Some(&peer(0x40)))),
        refs(std::slice::from_ref(&a))
    );
    assert_eq!(
        refs(&own_tokens(&cfg, Some(&peer(0x41)))),
        refs(std::slice::from_ref(&b))
    );
    assert_eq!(refs(&own_tokens(&cfg, None)), refs(&[a, b]));
}

const INVITE: &str = r#", "invite": {"groups": ["visitors"]}"#;

fn methods() -> Vec<ServiceMethod> {
    vec![ServiceMethod {
        name: "echo".into(),
        id: 8,
        handler: handler(
            |c: Call| async move { Ok(c.args.into_iter().next().unwrap_or(Value::Null)) },
        ),
        describe: None,
    }]
}

async fn run(dir: &Path, methods: Vec<ServiceMethod>) -> RunningNode {
    run_node(
        &dir.join("node.json"),
        RunOptions {
            methods,
            ..RunOptions::default()
        },
    )
    .await
    .unwrap()
}

fn tcp_ma(addr: &str) -> Vec<u8> {
    let port = addr.rsplit(':').next().unwrap();
    parse_multiaddr(&format!("/ip4/127.0.0.1/tcp/{port}")).unwrap()
}

/// Writes an invitation into A's folder (as admin.invites.create does).
fn new_invite(dir: &Path, peer: &PeerId, addr: &str) -> String {
    let cfg = InviteConfig {
        groups: vec!["visitors".into()],
        confirm: false,
    };
    let host = InviteHost {
        dir,
        config: Some(&cfg),
        peer_id: &peer.0,
        app_key: "test",
    };
    let c = InviteCreate {
        groups: vec!["visitors".into()],
        ..InviteCreate::default()
    };
    let (_, text) = create_invite(&host, &[tcp_ma(addr)], &c, now_s(), None).unwrap();
    text
}

fn hs(b: u8, remote: &PeerId) -> HandshakeConfig<'static> {
    HandshakeConfig {
        profile: Profile::Classic,
        app_key: "test",
        seed: seed(b),
        remote: Some(Box::leak(Box::new(remote.clone()))),
        ephemeral: None,
        keys: None,
        kem_random: None,
        net: None,
    }
}

/// The token-refs of B's HELLO_R for a connection with the identity of seed `b`.
async fn hello_r_refs(addr: &str, b: u8, remote: &PeerId) -> Vec<Vec<u8>> {
    let hello = Hello {
        features: with_metadata_level(0, 1),
        ..Hello::default()
    };
    let sc = connect_hello(addr, &hs(b, remote), &hello).await.unwrap();
    sc.remote_hello.unwrap().token_refs
}

#[tokio::test]
async fn more_than_eight_tokens_still_dial() {
    let a_dir = node_dir("a", 1, INVITE);
    let b_dir = node_dir("b", 2, "");
    let me = peer(2);
    // B already holds 9 tokens of invitations from 9 other nodes
    let others: Vec<(u8, TokenBundle)> = (0..9u8)
        .map(|k| {
            let b = token(0x60 + k, &me);
            keep(&b_dir, &b, Some((&peer(0x40 + k), vec![], vec![])));
            (0x40 + k, b)
        })
        .collect();
    let a = run(&a_dir, methods()).await;
    let b = run(&b_dir, vec![]).await;
    let text = new_invite(&a_dir, &a.peer_id, &a.addresses[0]);

    // B accepts at metadata level 1: its HELLO has no room for 9 refs, and A gets none of them
    let acc = accept_invite(&b, &text, None).await.unwrap();
    assert_eq!(
        invoke_name(&acc.conn, "echo", vec![t("hi")]).await,
        Ok(t("hi"))
    );
    for c in alligator::run::node_conns(&a, &b.peer_id) {
        let h = c.remote_hello.as_ref().unwrap();
        assert!(h.token_refs.is_empty(), "{:?}", h.token_refs);
    }

    // B again with 10 tokens: it dials A anew with only A's token
    stop_node(&b).await;
    let held = std::fs::read_dir(held_dir(&b_dir.join("node.json")))
        .unwrap()
        .filter(|e| e.as_ref().unwrap().file_name().len() == 32)
        .count();
    assert_eq!(held, 10);
    let b = run(&b_dir, vec![]).await;
    let o = alligator::connmgr::ConnectOptions {
        addrs: vec![tcp_ma(&a.addresses[0])],
        ..Default::default()
    };
    let r = alligator::run::node_call(&b, &a.peer_id, "echo", vec![t("again")], &o).await;
    assert_eq!(r, Ok(t("again")));
    let mut seen = false;
    for _ in 0..50 {
        seen = alligator::run::node_conns(&a, &b.peer_id).iter().any(|c| {
            c.remote_hello.as_ref().map(|h| h.token_refs.clone())
                == Some(vec![acc.token_ref.clone()])
        });
        if seen {
            break;
        }
        tokio::time::sleep(Duration::from_millis(20)).await;
    }
    assert!(seen, "A sees exactly its own token in B's HELLO");

    // B as responder: HELLO_R carries the refs for the one who dialed
    let addr = b.addresses[0].clone();
    assert_eq!(
        hello_r_refs(&addr, 1, &b.peer_id).await,
        vec![acc.token_ref.clone()]
    );
    let (k, tok) = &others[3];
    assert_eq!(
        hello_r_refs(&addr, *k, &b.peer_id).await,
        vec![token_ref(&tok.token)]
    );
    assert!(hello_r_refs(&addr, 0x55, &b.peer_id).await.is_empty());
    close_node(&a);
    close_node(&b);
    let _ = std::fs::remove_dir_all(a_dir);
    let _ = std::fs::remove_dir_all(b_dir);
}

/// The own connection to a relay carries the refs of the tokens for the relay, none when there
/// are none, not those of the target (8.7, PLANUNG EL26).
#[tokio::test]
async fn relay_hello_uses_tokens_for_the_relay() {
    let relay = peer(0x30);
    let ln = TcpListener::bind("127.0.0.1:0").await.unwrap();
    let port = ln.local_addr().unwrap().port();
    let seen: Arc<Mutex<Vec<Vec<Vec<u8>>>>> = Arc::default();
    let seen2 = seen.clone();
    tokio::spawn(async move {
        loop {
            let Ok((s, _)) = ln.accept().await else {
                return;
            };
            let seen = seen2.clone();
            tokio::spawn(async move {
                let cfg = HandshakeConfig {
                    remote: None,
                    ..hs(0x30, &peer(0))
                };
                let opts = AcceptOptions {
                    timeout: Duration::from_secs(5),
                    failure_delay: Duration::ZERO,
                };
                // record HELLO_I and refuse: the dial fails, the refs are what counts
                let _ = accept_hello(s, &cfg, &opts, &Hello::default(), |h| {
                    seen.lock().unwrap().push(h.token_refs.clone());
                    Err(())
                })
                .await;
            });
        }
    });
    let target = peer(0x31);
    let addr = parse_multiaddr(&format!(
        "/ip4/127.0.0.1/tcp/{port}/alg-relay/{}",
        peer_id_text(&relay)
    ))
    .unwrap();
    let target_tok = token(0x60, &peer(1));
    let relay_tok = token(0x61, &peer(1));
    let local = Hello {
        token_refs: refs(std::slice::from_ref(&target_tok)),
        ..Hello::default()
    };
    let asked: Arc<Mutex<Vec<PeerId>>> = Arc::default();
    for chosen in [vec![], vec![relay_tok.clone()]] {
        let (asked2, chosen2) = (asked.clone(), chosen.clone());
        let opts = DialOptions {
            tokens_for: Some(Arc::new(move |p: &PeerId| {
                asked2.lock().unwrap().push(p.clone());
                chosen2.clone()
            })),
            ..DialOptions::default()
        };
        let r =
            connect_addrs_with(std::slice::from_ref(&addr), &hs(1, &target), &local, &opts).await;
        assert!(r.is_err());
        assert_eq!(seen.lock().unwrap().pop(), Some(refs(&chosen)));
    }
    assert_eq!(*asked.lock().unwrap(), vec![relay.clone(), relay]);
}
