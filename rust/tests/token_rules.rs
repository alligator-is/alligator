//! What a peer cannot do with a call, an answer or a wrong clock (SPEC 8.2, 8.3, 8.8, 9.5, PLANUNG
//! TK2, TK3, TK5, TK7). The same cases as in js/src/token-rules.test.ts.

use alligator::config::AccessFact;
use alligator::issue::{
    Grant, Restored, Root, create_revocation_log, create_root, issue_token, restore_revocation_log,
    revocation_log_path, revoke_logged, sign_revocation,
};
use alligator::*;
use biscuit_auth::{Algorithm, Biscuit, PrivateKey};
use std::pin::Pin;
use std::sync::{Arc, Mutex};
use std::task::Poll;
use std::time::{Duration, Instant};
use tokio::net::TcpListener;

const DAY: i64 = 86_400;

fn id(b: u8) -> PeerId {
    create_identity(&[b; 32], Profile::Classic).unwrap().peer_id
}

fn root(b: u8) -> Root {
    create_root(&[b; 32], Profile::Classic).unwrap()
}

fn now() -> i64 {
    now_ms() / 1000
}

fn token(r: &Root, peer: u8) -> TokenBundle {
    let g = Grant {
        holder: id(peer).0,
        rights: vec!["echo".into()],
        expires: Some(now() + DAY),
        ..Grant::default()
    };
    issue_token(r, &g).unwrap()
}

fn entry_for(r: &Root, t: &TokenBundle, seq: u64) -> Vec<u8> {
    let ids = token_revocation_ids(&t.token).unwrap();
    sign_revocation(r, seq, &ids[0], (now() + DAY) as u64).unwrap()
}

fn store_of(roots: &[&Root], poll: Duration, answer: Duration) -> Arc<Mutex<RevocationStore>> {
    let config = |r: &&Root| RevocationRootConfig {
        root_id: r.root_id.clone(),
        root_pq_key: None,
    };
    let roots = roots.iter().map(config).collect();
    let mut s = create_revocation_store(roots, None, poll, now()).unwrap();
    s.answer = answer;
    Arc::new(Mutex::new(s))
}

fn authorizer(roots: &[&Root], access: &[AccessFact]) -> Authorizer {
    let roots: Vec<_> = roots.iter().map(|r| r.root_id.clone()).collect();
    // 5 ms are not always enough on a busy computer (SPEC A.5)
    let limits = AuthorizerLimits {
        time_ms: 1000,
        ..DEFAULT_AUTHORIZER_LIMITS
    };
    new_authorizer(Profile::Classic, &id(2).0, &roots, access, limits, &[]).unwrap()
}

async fn eventually(what: &str, f: impl Fn() -> bool) {
    let t0 = Instant::now();
    while !f() {
        assert!(t0.elapsed() < Duration::from_secs(10), "{what}");
        tokio::time::sleep(Duration::from_millis(20)).await;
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

fn service() -> Arc<Service> {
    let echo = |c: Call| async move { Ok(c.args.into_iter().next().unwrap_or(Value::Null)) };
    let method = ServiceMethod {
        name: "echo".into(),
        id: 8,
        handler: handler(echo),
        describe: None,
    };
    create_service(vec![method]).unwrap()
}

/// The node (seed 2) with this authorizer and store; returns its address.
async fn serve(az: Authorizer, store: Arc<Mutex<RevocationStore>>) -> (String, Arc<Access>) {
    let tokens = create_token_store(None, 10).unwrap();
    let access = create_access(az, false, tokens, Duration::from_secs(2));
    let ln = TcpListener::bind("127.0.0.1:0").await.unwrap();
    let addr = ln.local_addr().unwrap().to_string();
    let a = access.clone();
    let cfg = NodeConfig {
        handshake: hs(2, None),
        accept: AcceptOptions {
            timeout: Duration::from_secs(10),
            failure_delay: Duration::ZERO,
        },
        hello: Hello::default(),
        limits: DEFAULT_LIMITS,
        rpc: Arc::new(move || RpcConfig {
            access: Some(a.clone()),
            revocations: Some(store.clone()),
            ..RpcConfig::default()
        }),
        on_conn: None,
    };
    tokio::spawn(serve_listener(ln, service(), cfg));
    (addr, access)
}

async fn dial(addr: &str, peer: u8, token_refs: Vec<Vec<u8>>) -> SecureConn {
    let server: &'static PeerId = Box::leak(Box::new(id(2)));
    let hello = Hello {
        manifest_hash: service().manifest_hash.clone(),
        token_refs,
        ..Hello::default()
    };
    let hs = hs(peer, Some(server));
    connect_hello(addr, &hs, &hello).await.unwrap()
}

/// The same side as `asking`, which knows these revocations.
async fn honest(addr: &str, r: &Root, entries: &[Vec<u8>]) -> RpcConn {
    let own = store_of(&[r], Duration::from_secs(3600), REVOCATION_ANSWER);
    for e in entries {
        let got = add_revocation(&mut own.lock().unwrap(), e, now()).0;
        assert_eq!(got, RevocationResult::Ok);
    }
    asking(addr, r, own).await
}

/// What a side made by hand has seen: how often it was asked for revocations, and other frames.
#[derive(Default)]
struct Seen {
    asked: usize,
    got: Vec<Frame>,
}

/// A side made by hand: calls `echo`, gives its token and answers `$revocations` with `answer`
/// (number of the question, call ID, root ID; nothing: never).
fn by_hand(
    mut sc: SecureConn,
    tok: TokenBundle,
    answer: impl Fn(usize, u64, &[u8]) -> Vec<Frame> + Send + 'static,
) -> Arc<Mutex<Seen>> {
    let seen = Arc::new(Mutex::new(Seen::default()));
    let s = seen.clone();
    tokio::spawn(async move {
        // the node waits for the first message
        let mut out = vec![Frame::Call {
            id: 1,
            method: 8,
            args: vec![Value::Bytes(vec![])],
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
                match f {
                    Frame::Call { id, method, .. } if method == METHOD_TOKEN => {
                        let result = Some(bundle_value(&tok));
                        out.push(Frame::Done { id, result });
                    }
                    Frame::Call { id, method, args } if method == METHOD_REVOCATIONS => {
                        let Some(Value::Bytes(root)) = args.first() else {
                            panic!("no root ID")
                        };
                        let mut s = s.lock().unwrap();
                        s.asked += 1;
                        out.extend(answer(s.asked, id, root));
                    }
                    Frame::Call { id, .. } => out.push(Frame::Error {
                        id,
                        code: CODE_NOT_FOUND,
                        message: None,
                    }),
                    f => s.lock().unwrap().got.push(f),
                }
            }
        }
    });
    seen
}

/// Was it told that nobody waits for its answer any more?
fn canceled(seen: &Mutex<Seen>) -> bool {
    let is = |f: &Frame| matches!(f, Frame::Error { code, .. } if *code == CODE_CANCELED);
    seen.lock().unwrap().got.iter().any(is)
}

fn known(s: &Mutex<RevocationStore>) -> usize {
    revoked_ids(&s.lock().unwrap()).len()
}

fn add(a: &Access, peer: u8, t: &TokenBundle) -> AddResult {
    add_token(&mut a.authorizer.lock().unwrap(), &id(peer).0, t)
}

/// A side that never answers holds no other one up (TK3).
#[tokio::test]
async fn silent_side_holds_nobody_up() {
    let r = root(7);
    let s = store_of(&[&r], Duration::from_secs(1), Duration::from_millis(300));
    let (addr, access) = serve(authorizer(&[&r], &[]), s.clone()).await;
    let bad = token(&r, 1);
    let sc = dial(&addr, 1, token_refs_of(std::slice::from_ref(&bad))).await;
    let seen = by_hand(sc, bad.clone(), |_, _, _| vec![]);
    let asked = || seen.lock().unwrap().asked;
    eventually("the node asks the first side", || asked() > 0).await;
    let from = Instant::now();
    let _c = honest(&addr, &r, &[entry_for(&r, &bad, 1)]).await;
    eventually("learned from the second side", || known(&s) == 1).await;
    // once at the start, and again only after the interval
    let most = 2 + from.elapsed().as_secs() as usize;
    assert!(asked() <= most, "asked {} times", asked());
    eventually("the authorizer knows it", || {
        add(&access, 1, &bad) == AddResult::Revoked
    })
    .await;
    // it was told that nobody waits any more
    eventually("canceled", || canceled(&seen)).await;
}

/// What came before the time was up counts, and such a side is asked again at once (TK3).
#[tokio::test]
async fn unfinished_answer_with_new_entries() {
    let r = root(7);
    // the node looks every second whether a poll is due
    let (interval, answer) = (Duration::from_secs(4), Duration::from_millis(300));
    let s = store_of(&[&r], interval, answer);
    let (addr, access) = serve(authorizer(&[&r], &[]), s).await;
    let (own, bad) = (token(&r, 1), token(&r, 3));
    let entry = entry_for(&r, &bad, 1);
    let sc = dial(&addr, 1, token_refs_of(std::slice::from_ref(&own))).await;
    let from = Instant::now();
    let seen = by_hand(sc, own, move |n, id, _| {
        let value = Value::Bytes(entry.clone());
        (n == 1)
            .then_some(Frame::Item { id, value })
            .into_iter()
            .collect()
    });
    eventually("asked again", || seen.lock().unwrap().asked == 2).await;
    assert!(from.elapsed() < interval, "{:?}", from.elapsed());
    assert_eq!(add(&access, 3, &bad), AddResult::Revoked);
}

/// An invalid entry ends the poll, and it does not count as one (TK3).
#[tokio::test]
async fn invalid_entry_ends_the_poll() {
    let (r, other) = (root(7), root(8));
    // far longer than the test: only a poll that did not count lets the second side be asked
    let hour = Duration::from_secs(3600);
    let s = store_of(&[&r], hour, hour);
    let (addr, _access) = serve(authorizer(&[&r], &[]), s.clone()).await;
    let bad = token(&r, 1);
    let sc = dial(&addr, 1, token_refs_of(std::slice::from_ref(&bad))).await;
    // an entry of a root the node does not know, then no entry at all, and no end
    let foreign = sign_revocation(&other, 1, &[1; 64], 0).unwrap();
    let seen = by_hand(sc, bad.clone(), move |_, id, _| {
        let item = |b: &[u8]| Frame::Item {
            id,
            value: Value::Bytes(b.to_vec()),
        };
        vec![item(&foreign), item(&[1, 2, 3])]
    });
    let asked = || seen.lock().unwrap().asked;
    eventually("the node asks the first side", || asked() > 0).await;
    let _c = honest(&addr, &r, &[entry_for(&r, &bad, 1)]).await;
    eventually("canceled", || canceled(&seen)).await;
    // the look of the second side may have come while the first poll still ran
    let _d = honest(&addr, &r, &[entry_for(&r, &bad, 1)]).await;
    eventually("learned from another side", || known(&s) == 1).await;
    assert_eq!(asked(), 1);
}

/// New entries count before the next root is asked (TK3).
#[tokio::test]
async fn new_entries_count_before_the_next_root() {
    let roots = [root(7), root(8)];
    let both = [&roots[0], &roots[1]];
    let hour = Duration::from_secs(3600);
    let s = store_of(&both, hour, hour);
    let (addr, access) = serve(authorizer(&both, &[]), s.clone()).await;
    let bad = [token(&roots[0], 3), token(&roots[1], 3)];
    let entries = [
        entry_for(&roots[0], &bad[0], 1),
        entry_for(&roots[1], &bad[1], 1),
    ];
    let own = token(&roots[0], 1);
    let sc = dial(&addr, 1, token_refs_of(std::slice::from_ref(&own))).await;
    // the root asked for first gets an answer, the other one never
    let ids = roots.map(|r| r.root_id);
    let seen = by_hand(sc, own, move |n, id, root| {
        let i = ids.iter().position(|r| r == root).unwrap();
        let value = Value::Bytes(entries[i].clone());
        let result = Some(Value::Int(1));
        match n {
            1 => vec![Frame::Item { id, value }, Frame::Done { id, result }],
            _ => vec![],
        }
    });
    eventually("both roots are asked for", || {
        seen.lock().unwrap().asked == 2
    })
    .await;
    // Two polls may run side by side: the answer to the first can still be on its way.
    let revoked = |b: &&TokenBundle| add(&access, 3, b) == AddResult::Revoked;
    eventually("the entry of one root counts", || {
        bad.iter().filter(revoked).count() == 1
    })
    .await;
}

/// Looks at a future once, without waiting.
async fn look<F: Future + Unpin>(f: &mut F) -> Poll<F::Output> {
    std::future::poll_fn(|cx| Poll::Ready(Pin::new(&mut *f).poll(cx))).await
}

/// Asks for all roots now and waits for the answers; a poll that already runs ends first.
async fn poll_now(c: &RpcConn) -> usize {
    for _ in 0..500 {
        let mut poll = Box::pin(poll_revocations(c, true));
        if look(&mut poll).await.is_pending() {
            return poll.await;
        }
        tokio::time::sleep(Duration::from_millis(20)).await;
    }
    panic!("the root never becomes free");
}

/// An ordinary side (seed 3) with this store.
async fn asking(addr: &str, r: &Root, s: Arc<Mutex<RevocationStore>>) -> RpcConn {
    let tokens = vec![token(r, 3)];
    let sc = dial(addr, 3, token_refs_of(&tokens)).await;
    let cfg = RpcConfig {
        tokens,
        revocations: Some(s),
        ..RpcConfig::default()
    };
    serve_rpc(sc, Some(service()), cfg)
}

/// Nobody waits for a poll any more: the root is free for the next one (TK3).
#[tokio::test]
async fn abandoned_poll_frees_the_root() {
    let r = root(7);
    let hour = Duration::from_secs(3600);
    let (addr, _access) = serve(authorizer(&[&r], &[]), store_of(&[], hour, hour)).await;
    let c = asking(&addr, &r, store_of(&[&r], hour, hour)).await;
    assert_eq!(poll_now(&c).await, 0);
    let mut first = Box::pin(poll_revocations(&c, true));
    assert!(look(&mut first).await.is_pending());
    let mut second = Box::pin(poll_revocations(&c, true));
    assert_eq!(look(&mut second).await, Poll::Ready(0), "one at a time");
    drop(first);
    let mut third = Box::pin(poll_revocations(&c, true));
    assert!(look(&mut third).await.is_pending(), "it asks again");
    assert_eq!(third.await, 0);
}

/// A pq root whose ML-DSA key becomes known is asked for at once (TK3).
#[tokio::test]
async fn learned_key_asks_at_once() {
    let r = create_root(&[7; 32], Profile::Pq).unwrap();
    let key = r.mldsa.as_ref().unwrap().public_key.clone();
    let hour = Duration::from_secs(3600);
    let theirs = store_of(&[&r], hour, hour);
    let entry = sign_revocation(&r, 1, &[5; 64], 0).unwrap();
    {
        let mut s = theirs.lock().unwrap();
        assert!(learn_root_pq_keys(&mut s, |_| Some(key.to_vec())).is_empty());
        assert_eq!(
            add_revocation(&mut s, &entry, now()).0,
            RevocationResult::Ok
        );
    }
    let classic = root(8);
    let (addr, _access) = serve(authorizer(&[&classic], &[]), theirs).await;
    let ours = store_of(&[&r], hour, hour);
    let c = asking(&addr, &classic, ours.clone()).await;
    // without the key the entry cannot be checked, and the poll counts
    assert_eq!(poll_now(&c).await, 0);
    assert_eq!(poll_revocations(&c, false).await, 0);
    let learned = learn_root_pq_keys(&mut ours.lock().unwrap(), |_| Some(key.to_vec()));
    assert!(learned.is_empty());
    assert_eq!(poll_revocations(&c, false).await, 1);
    assert_eq!(known(&ours), 1);
}

/// A clock that was ahead: the entries come again (TK5).
#[test]
fn clock_that_was_ahead() {
    let r = root(7);
    let dir = std::env::temp_dir().join(format!("alligator-clock-{}", std::process::id()));
    let _ = std::fs::remove_dir_all(&dir);
    let open = |dir: Option<&std::path::PathBuf>, at: i64| {
        let config = RevocationRootConfig {
            root_id: r.root_id.clone(),
            root_pq_key: None,
        };
        create_revocation_store(vec![config], dir.cloned(), REVOCATION_POLL, at).unwrap()
    };
    let gapless = |s: &RevocationStore| revocations_gapless(s, &r.root_id).unwrap();
    let now = now();
    let until = now + DAY;
    let ahead = until + 3600;
    let sign = |seq, x: u8, until: i64| sign_revocation(&r, seq, &[x; 64], until as u64).unwrap();
    let entry = sign(1, 5, until);
    let mut s = open(Some(&dir), now);
    assert_eq!(add_revocation(&mut s, &entry, now).0, RevocationResult::Ok);
    refetch_after_clock(&mut s, now);
    assert_eq!(gapless(&s), 1, "nothing was dropped");
    // ahead: the entry seems to be over, a new one as well
    assert_eq!(prune_revocations(&mut s, ahead), 1);
    let got = add_revocation(&mut s, &sign(2, 6, until), ahead).0;
    assert_eq!(got, RevocationResult::Expired);
    assert_eq!(gapless(&s), 2);
    refetch_after_clock(&mut s, ahead - 200);
    assert_eq!(gapless(&s), 2, "a few minutes are no jump");
    // right again: after a restart and in the running node
    assert_eq!(gapless(&open(Some(&dir), now)), 0);
    assert_eq!(gapless(&open(Some(&dir), ahead)), 2);
    refetch_after_clock(&mut s, now);
    assert_eq!(gapless(&s), 0);
    assert_eq!(gapless(&open(Some(&dir), ahead)), 0, "also in the file");
    assert_eq!(add_revocation(&mut s, &entry, now).0, RevocationResult::Ok);
    assert_eq!((gapless(&s), revoked_ids(&s).len()), (1, 1));
    // what is really over does not come back
    let mut old = open(None, now);
    let got = add_revocation(&mut old, &sign(1, 5, 1000), now).0;
    assert_eq!(got, RevocationResult::Expired);
    refetch_after_clock(&mut old, now);
    assert_eq!(gapless(&old), 1);
    let _ = std::fs::remove_dir_all(&dir);
}

/// The same for a pq root whose ML-DSA key is not known yet: its entries still wait (TK5, 11.4).
#[test]
fn clock_that_was_ahead_without_the_key() {
    let r = create_root(&[7; 32], Profile::Pq).unwrap();
    let key = r.mldsa.as_ref().unwrap().public_key.clone();
    let dir = std::env::temp_dir().join(format!("alligator-clock-pq-{}", std::process::id()));
    let _ = std::fs::remove_dir_all(&dir);
    let open = |root_pq_key: Option<Vec<u8>>, at: i64| {
        let config = RevocationRootConfig {
            root_id: r.root_id.clone(),
            root_pq_key,
        };
        create_revocation_store(vec![config], Some(dir.clone()), REVOCATION_POLL, at).unwrap()
    };
    let (now, ahead) = (now(), now() + 2 * DAY);
    let entry = sign_revocation(&r, 1, &[5; 64], (now + DAY) as u64).unwrap();
    let mut s = open(Some(key.clone()), now);
    assert_eq!(add_revocation(&mut s, &entry, now).0, RevocationResult::Ok);
    assert_eq!(prune_revocations(&mut s, ahead), 1);
    // started again with the clock still ahead, then it is right again, then the key comes
    let mut s = open(None, ahead);
    refetch_after_clock(&mut s, now);
    learn_root_pq_keys(&mut s, |_| Some(key.clone()));
    assert_eq!(revocations_gapless(&s, &r.root_id), Some(0));
    let _ = std::fs::remove_dir_all(&dir);
}

/// Empty bytes as an argument, and Datalog the library cannot read: an answer, and the authorizer
/// goes on (TK2).
#[test]
fn library_errors_deny() {
    let r = root(7);
    let t = token(&r, 1);
    let peer = id(1).0;
    let ask = |az: &mut Authorizer, args: &[Value]| {
        let call = CallFacts {
            peer: &peer,
            method: "echo",
            kind: 0,
            args,
            now: now(),
        };
        // the decision alone, however slow the computer is (CI34)
        sweep_busy_checks(az, Instant::now() + Duration::from_secs(3600));
        let d = authorize(az, &call);
        (d.allow, d.busy)
    };
    let mut az = authorizer(&[&r], &[]);
    assert_eq!(add_token(&mut az, &peer, &t), AddResult::Ok);
    assert_eq!(ask(&mut az, &[Value::Bytes(vec![])]), (true, false));
    // no name like this comes from a file (8.4)
    let broken = AccessFact {
        kind: "group_right",
        group: "x\"".into(),
        value: "echo".into(),
    };
    set_access(&mut az, &[broken]);
    assert_eq!(ask(&mut az, &[]), (false, false));
    set_access(&mut az, &[]);
    assert_eq!(ask(&mut az, &[]), (true, false));
}

/// A token of the root 7 from Datalog.
fn custom(code: &str) -> Vec<u8> {
    let key = PrivateKey::from_bytes(&[7; 32], Algorithm::Ed25519).unwrap();
    let b = Biscuit::builder().code(code).unwrap();
    b.build(&key).unwrap().to_vec().unwrap()
}

/// A check cannot hold a node up (TK7).
#[test]
fn check_holds_no_node_up() {
    let many = |n: usize, f: &dyn Fn(usize) -> String| (0..n).map(f).collect::<Vec<_>>().join(", ");
    let vars = |n| many(n, &|i| format!("$v{i}"));
    let numbers = |n| many(n, &|i| i.to_string());
    let weight = |code: String| token_weight(&custom(&format!("{code};"))).unwrap();
    assert_eq!(weight("right(\"echo\")".into()), 1);
    let set = numbers(100);
    assert_eq!(
        weight(format!("check if peer($p), {{{set}}}.contains($p)")),
        4
    );
    let five = vars(5);
    assert_eq!(
        weight(format!("check if a({five}), {{{set}}}.contains($v0)")),
        16
    );
    assert_eq!(weight(format!("check if a({}), b($v0)", vars(39))), 7);
    assert_eq!(weight(format!("q(1) <- a({}), b($v0)", vars(39))), 7);
    assert_eq!(weight(format!("a(\"{}\")", "x".repeat(1100))), 3);
    let facts: String = (0..20).map(|i| format!("a({i}); ")).collect();
    let four = "a($a), a($b), a($c), a($d), $a > 99";
    let ones = many(200, &|_| "1".into());
    let peer = id(1).0;
    for code in [
        format!("p({ones}); q(1) <- p({}), {four}", vars(200)),
        format!("s({{{}}}); check if s($s), {four}", numbers(700)),
    ] {
        let roots = [root(7).root_id];
        let limits = DEFAULT_AUTHORIZER_LIMITS;
        let mut az = new_authorizer(Profile::Classic, &id(2).0, &roots, &[], limits, &[]).unwrap();
        let holder = format!("holder(hex:{}); right(\"echo\");", hex::encode(&peer));
        let token = TokenBundle {
            token: custom(&format!("{holder} {facts} {code};")),
            ..TokenBundle::default()
        };
        assert_eq!(add_token(&mut az, &peer, &token), AddResult::Ok);
        let call = CallFacts {
            peer: &peer,
            method: "echo",
            kind: 0,
            args: &[],
            now: now(),
        };
        let from = Instant::now();
        assert!(authorize(&mut az, &call).busy);
        assert!(from.elapsed() < Duration::from_millis(700));
    }
    for e in [
        "\"x\".matches(\"y\")",
        "1 + 1 === 2",
        "{1}.union({2}).contains(1)",
        "{1}.intersection({1}).contains(1)",
    ] {
        let t = custom(&format!("right(\"echo\"); check if {e};"));
        let r = token_precheck(&t, DEFAULT_TOKEN_LIMITS);
        assert_eq!(r, Err(TokenError::Version), "{e}");
    }
}

/// The log of a root is replaced as a whole, and one that cannot be read is never taken for empty.
#[test]
fn revocation_log_is_replaced() {
    let r = root(7);
    let dir = std::env::temp_dir().join(format!("alligator-log-{}", std::process::id()));
    let _ = std::fs::remove_dir_all(&dir);
    std::fs::create_dir_all(&dir).unwrap();
    let file = dir.join("a.root");
    let log = revocation_log_path(&file);
    let revoke = |x: u8| revoke_logged(&r, &file, &[x; 64], 0);
    assert_eq!(revoke(1).unwrap_err().code, "log-missing");
    assert!(!log.exists());
    create_revocation_log(&file).unwrap();
    assert_eq!(revoke(1).unwrap().0, 1);
    let e = create_revocation_log(&file).unwrap_err();
    assert_eq!(e.code, "log-exists");
    assert_eq!(revoke(2).unwrap().0, 2);
    assert_eq!(revoke(1).unwrap_err().code, "already-revoked");
    let raw = std::fs::read(&log).unwrap();
    assert_eq!(decode_sequence(&raw).unwrap().len(), 2);
    let files = std::fs::read_dir(&dir).unwrap().count();
    assert_eq!(files, 1, "no temporary file is left");
    // half an entry, as after a crash while appending
    std::fs::write(&log, &raw[..raw.len() - 1]).unwrap();
    assert_eq!(revoke(3).unwrap_err().code, "log");
    assert_eq!(std::fs::read(&log).unwrap().len(), raw.len() - 1);
    // a folder in its place cannot be read as a file
    std::fs::remove_file(&log).unwrap();
    std::fs::create_dir(&log).unwrap();
    assert_eq!(revoke(3).unwrap_err().code, "log");
    let _ = std::fs::remove_dir_all(&dir);
}

/// A lost list comes back from what nodes have stored (SPEC 11.3, PLANUNG RE5): no number is given twice,
/// also none of an entry that the nodes have deleted after its end.
#[test]
fn a_lost_revocation_log_comes_back() {
    let r = root(7);
    let dir = std::env::temp_dir().join(format!("alligator-log-back-{}", std::process::id()));
    let _ = std::fs::remove_dir_all(&dir);
    std::fs::create_dir_all(&dir).unwrap();
    let file = dir.join("a.root");
    let sign = |root: &Root, seq, x: u8| sign_revocation(root, seq, &[x; 64], 0).unwrap();
    // `revocations/<root-id hex>` of a node (11.4)
    let node = |max: i128, entries: Vec<Vec<u8>>| {
        let list = entries.into_iter().map(Value::Bytes).collect();
        encode_value(&Value::Array(vec![
            Value::Int(max),
            Value::Array(list),
            Value::Int(max),
        ]))
        .unwrap()
    };
    let list = || -> Vec<(u64, u8)> {
        let raw = std::fs::read(revocation_log_path(&file)).unwrap();
        let entry = |v: &Value| match v {
            Value::Bytes(b) => verify_revocation(b, &r.root_id, None).unwrap(),
            _ => panic!("no bytes"),
        };
        let all = decode_sequence(&raw).unwrap();
        let all = all.iter().map(entry);
        all.map(|e| (e.seq, if e.until == 1 { 0 } else { e.revocation_id[0] }))
            .collect()
    };

    // two nodes, one of them behind; the second has deleted number 4 after its end
    let one = node(2, vec![sign(&r, 1, 1), sign(&r, 2, 2)]);
    let two = node(4, vec![sign(&r, 2, 2), sign(&r, 3, 3)]);
    let done = restore_revocation_log(&r, &file, &[one, two]).unwrap();
    assert!(done.renewed.is_empty());
    assert_eq!(list(), [(1, 1), (2, 2), (3, 3), (4, 0)]);
    assert_eq!(revoke_logged(&r, &file, &[5; 64], 0).unwrap().0, 5);

    // signed here with number 5 while a node has it for another one, and with 3 the same as the node
    let three = node(5, vec![sign(&r, 3, 3), sign(&r, 5, 9)]);
    let done = restore_revocation_log(&r, &file, std::slice::from_ref(&three)).unwrap();
    assert_eq!(done.renewed.len(), 1);
    assert_eq!(done.renewed[0].0, 6);
    let want = [(1, 1), (2, 2), (3, 3), (4, 0), (5, 9), (6, 5)];
    assert_eq!(list(), want);
    // once more: nothing left to do
    let done = restore_revocation_log(&r, &file, &[three]).unwrap();
    let nothing = Restored {
        entries: 6,
        renewed: Vec::new(),
    };
    assert_eq!(done, nothing);

    // another root, or no such file: nothing is written
    for bad in [node(1, vec![sign(&root(8), 1, 1)]), vec![1, 2, 3]] {
        let e = restore_revocation_log(&r, &file, &[bad]).unwrap_err();
        assert_eq!(e.code, "log-node");
    }
    assert_eq!(list(), want);
    let _ = std::fs::remove_dir_all(&dir);
}
