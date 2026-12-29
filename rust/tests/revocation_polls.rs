//! Whom a node asks for revocations, how often, and what an answer is worth (SPEC 8.8, PLANUNG RE9, RE12).
//! The same cases as in js/src/revocation-polls.test.ts.

use alligator::issue::{Grant, Root, create_root, issue_token, sign_revocation};
use alligator::*;
use std::sync::{Arc, Mutex};
use std::time::{Duration, Instant};
use tokio::net::TcpListener;

const HOUR: Duration = Duration::from_secs(3600);

fn id(b: u8) -> PeerId {
    create_identity(&[b; 32], Profile::Classic).unwrap().peer_id
}

fn root() -> Root {
    create_root(&[7; 32], Profile::Classic).unwrap()
}

fn tomorrow() -> i64 {
    now_ms() / 1000 + 86_400
}

async fn eventually(what: &str, f: impl Fn() -> bool) {
    let t0 = Instant::now();
    while !f() {
        assert!(t0.elapsed() < Duration::from_secs(10), "{what}");
        tokio::time::sleep(Duration::from_millis(10)).await;
    }
}

fn hs(seed: u8, remote: Option<&'static PeerId>) -> HandshakeConfig<'static> {
    HandshakeConfig {
        profile: Profile::Classic,
        app_key: "test",
        seed: Box::leak(Box::new([seed; 32])),
        remote,
        ephemeral: None,
        keys: None,
        kem_random: None,
        net: None,
    }
}

/// What a side made by hand sends for `$revocations(root, since)`: call ID, `since`.
type Answer = Box<dyn Fn(u64, u64) -> Vec<Frame> + Send>;

fn done(id: u64, result: Option<u64>) -> Frame {
    let result = result.map_or(Value::Null, |n| Value::Int(n as i128));
    Frame::Done {
        id,
        result: Some(result),
    }
}

/// These entries of the list of the root, as far as they are after `since`, and then the end with
/// the highest.
fn items(id: u64, since: u64, seqs: &[u64]) -> Vec<Frame> {
    let entry = |q: &&u64| sign_revocation(&root(), **q, &[**q as u8; 64], tomorrow() as u64);
    let item = |q: &u64| Frame::Item {
        id,
        value: Value::Bytes(entry(&q).unwrap()),
    };
    let mut out: Vec<_> = seqs.iter().filter(|q| **q > since).map(item).collect();
    out.push(done(id, seqs.iter().max().copied()));
    out
}

fn honest() -> Answer {
    Box::new(|id, since| items(id, since, &[1, 2, 3]))
}

struct Node {
    store: Arc<Mutex<RevocationStore>>,
    addr: String,
}

/// A node that asks for the revocations of the root.
async fn node(poll: Duration, per_poll: usize) -> Node {
    let limits = AuthorizerLimits {
        time_ms: 1000,
        ..DEFAULT_AUTHORIZER_LIMITS
    };
    let roots = [root().root_id];
    let az = new_authorizer(Profile::Classic, &id(2).0, &roots, &[], limits, &[]).unwrap();
    let tokens = create_token_store(None, 10).unwrap();
    let access = create_access(az, false, tokens, Duration::from_secs(2));
    let config = RevocationRootConfig {
        root_id: root().root_id,
        root_pq_key: None,
    };
    let mut store = create_revocation_store(vec![config], None, poll, now_ms() / 1000).unwrap();
    (store.answer, store.per_poll) = (Duration::from_secs(2), per_poll);
    let store = Arc::new(Mutex::new(store));
    let s = store.clone();
    let cfg = NodeConfig {
        handshake: hs(2, None),
        accept: AcceptOptions {
            timeout: Duration::from_secs(10),
            failure_delay: Duration::ZERO,
        },
        hello: Hello::default(),
        limits: DEFAULT_LIMITS,
        rpc: Arc::new(move || RpcConfig {
            access: Some(access.clone()),
            revocations: Some(s.clone()),
            ..RpcConfig::default()
        }),
        on_conn: None,
    };
    let ln = TcpListener::bind("127.0.0.1:0").await.unwrap();
    let addr = ln.local_addr().unwrap().to_string();
    tokio::spawn(serve_listener(ln, create_service(vec![]).unwrap(), cfg));
    Node { store, addr }
}

/// A side with a token that answers as given.
struct Side {
    since: Arc<Mutex<Vec<u64>>>,
    task: tokio::task::JoinHandle<()>,
}

impl Side {
    fn asked(&self) -> Vec<u64> {
        self.since.lock().unwrap().clone()
    }
}

impl Node {
    fn known(&self) -> usize {
        revoked_ids(&self.store.lock().unwrap()).len()
    }

    async fn join(&self, peer: u8, answer: Answer) -> Side {
        let grant = Grant {
            holder: id(peer).0,
            rights: vec!["echo".into()],
            expires: Some(tomorrow()),
            ..Grant::default()
        };
        let tok = issue_token(&root(), &grant).unwrap();
        let server: &'static PeerId = Box::leak(Box::new(id(2)));
        let hello = Hello {
            token_refs: token_refs_of(std::slice::from_ref(&tok)),
            ..Hello::default()
        };
        let hs = hs(peer, Some(server));
        let mut sc = connect_hello(&self.addr, &hs, &hello).await.unwrap();
        let since = Arc::new(Mutex::new(Vec::new()));
        let asked = since.clone();
        let task = tokio::spawn(async move {
            // the node waits for the first message
            let mut out = vec![Frame::Call {
                id: 1,
                method: 8,
                args: vec![],
            }];
            loop {
                if !out.is_empty() {
                    let b = encode_frames(&out).unwrap();
                    if send(&mut sc, &b).await.is_err() {
                        return;
                    }
                    out.clear();
                }
                let Ok(msg) = recv(&mut sc).await else { return };
                for f in decode_frames(&msg).unwrap() {
                    let Frame::Call { id, method, args } = f else {
                        continue;
                    };
                    match (method, args.get(1)) {
                        (METHOD_TOKEN, _) => out.push(Frame::Done {
                            id,
                            result: Some(bundle_value(&tok)),
                        }),
                        (METHOD_REVOCATIONS, Some(Value::Int(from))) => {
                            asked.lock().unwrap().push(*from as u64);
                            out.extend(answer(id, *from as u64));
                        }
                        _ => out.push(not_found(id)),
                    }
                }
            }
        });
        Side { since, task }
    }
}

fn not_found(id: u64) -> Frame {
    Frame::Error {
        id,
        code: CODE_NOT_FOUND,
        message: None,
    }
}

/// RE9
#[tokio::test]
async fn one_peer_does_not_stand_for_all() {
    type Answer = fn(u64, u64) -> Vec<Frame>;
    let answers: [(&str, Answer); 3] = [
        ("empty", |id, _| vec![done(id, Some(0))]),
        ("404", |id, _| vec![not_found(id)]),
        ("null", |id, _| vec![done(id, None)]),
    ];
    for (what, answer) in answers {
        let n = node(HOUR, 100).await;
        let first = n.join(1, Box::new(answer)).await;
        eventually(what, || first.asked().len() == 1).await;
        // a new connection of the same peer changes nothing
        first.task.abort();
        let again = n.join(1, Box::new(answer)).await;
        let _second = n.join(3, honest()).await;
        eventually(what, || n.known() == 3).await;
        assert!(again.asked().is_empty(), "{what}: asked again");
    }
}

/// RE9
#[tokio::test]
async fn three_answers_are_enough() {
    let n = node(HOUR, 100).await;
    let mut sides = Vec::new();
    for peer in 10..15 {
        let s = n.join(peer, honest()).await;
        if sides.len() < REVOCATION_PEERS {
            eventually("is asked", || s.asked().len() == 1).await;
        }
        // its answer has to be there before the next one comes
        tokio::time::sleep(Duration::from_millis(50)).await;
        sides.push(s);
    }
    let asked: Vec<_> = sides.iter().map(Side::asked).collect();
    assert_eq!(asked, [vec![0], vec![3], vec![3], vec![], vec![]]);
}

/// RE12
#[tokio::test]
async fn a_long_list_comes_in_parts() {
    let n = node(Duration::from_millis(400), 3).await;
    // seq 1 and 2 have expired long ago, nobody has them any more
    let list = |id: u64, since: u64| items(id, since, &[3, 4, 5, 6, 7, 8, 9]);
    let s = n.join(1, Box::new(list)).await;
    eventually("all of them", || n.known() == 7).await;
    assert_eq!(s.asked()[..3], [0, 5, 8]);
    // the next one begins at the gap again: it may be filled meanwhile
    eventually("asked again", || s.asked().len() > 3).await;
    assert_eq!(s.asked()[3], 0);
}

/// RE12
#[tokio::test]
async fn entries_out_of_order_end_the_poll() {
    let n = node(HOUR, 100).await;
    let s = n
        .join(1, Box::new(|id, _| items(id, 0, &[1, 2, 2, 3])))
        .await;
    eventually("up to there", || n.known() == 2).await;
    tokio::time::sleep(Duration::from_millis(50)).await;
    assert_eq!((n.known(), s.asked().len()), (2, 1));
}
