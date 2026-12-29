//! Port forwarding (SPEC 12.6, PLANUNG PW): a program reaches a TCP target behind a node over a
//! duplex call; with it the right, its end while the connection runs, and the limits. The same cases
//! as in js/src/forward.test.ts and go/forward_test.go.

use alligator::run::{RunOptions, close_node, run_node};
use alligator::*;
use biscuit_auth::{Algorithm, Biscuit, PrivateKey};
use ed25519_dalek::SigningKey;
use sha2::{Digest, Sha256};
use std::collections::BTreeMap;
use std::sync::atomic::{AtomicUsize, Ordering};
use std::sync::{Arc, Mutex};
use std::time::{Duration, Instant, SystemTime, UNIX_EPOCH};
use tokio::io::{AsyncReadExt, AsyncWriteExt};
use tokio::net::{TcpListener, TcpStream};
use tokio::sync::mpsc;

static CLIENT: [u8; 32] = [1; 32];
static SERVER: [u8; 32] = [2; 32];
static ROOT: [u8; 32] = [7; 32];
const RIGHT: &str = "right(\"node.forward.open\");";

fn id(seed: &[u8; 32]) -> PeerId {
    create_identity(seed, Profile::Classic).unwrap().peer_id
}

fn token(code: &str) -> TokenBundle {
    let holder = hex::encode(id(&CLIENT).0);
    let key = PrivateKey::from_bytes(&ROOT, Algorithm::Ed25519).unwrap();
    let code = format!("holder(hex:{holder}); {code}");
    let b = Biscuit::builder().code(code.as_str()).unwrap();
    TokenBundle {
        token: b.build(&key).unwrap().to_vec().unwrap(),
        seal: None,
        root_pq_key: None,
        mandates: Vec::new(),
    }
}

/// Token of the client (seed 1) whose check never comes to an end.
fn slow_token() -> TokenBundle {
    let path = concat!(
        env!("CARGO_MANIFEST_DIR"),
        "/../spec/vectors/authorizer.json"
    );
    let v: serde_json::Value =
        serde_json::from_str(&std::fs::read_to_string(path).unwrap()).unwrap();
    let token = v["tokens"]["slow"]["token"].as_str().unwrap();
    TokenBundle {
        token: hex::decode(token).unwrap(),
        ..TokenBundle::default()
    }
}

fn hs(seed: &'static [u8; 32], remote: Option<&'static PeerId>) -> HandshakeConfig<'static> {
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

async fn dial(addr: &str, remote: PeerId, tokens: Vec<TokenBundle>) -> RpcConn {
    let hello = Hello {
        token_refs: token_refs_of(&tokens),
        ..Hello::default()
    };
    let remote: &'static PeerId = Box::leak(Box::new(remote));
    let mut sc = connect_hello(addr, &hs(&CLIENT, Some(remote)), &hello)
        .await
        .unwrap();
    // it counts at the other side from its first message on
    let pad = encode_frames(&[Frame::Pad(vec![])]).unwrap();
    send(&mut sc, &pad).await.unwrap();
    let cfg = RpcConfig {
        tokens,
        ..RpcConfig::default()
    };
    serve_rpc(sc, None, cfg)
}

/// Hands every connection to `on`, in an own task; returns the address and for how many it runs.
async fn listener<F, Fut>(on: F) -> (String, Arc<AtomicUsize>)
where
    F: Fn(TcpStream) -> Fut + Send + 'static,
    Fut: Future<Output = ()> + Send + 'static,
{
    let ln = TcpListener::bind("127.0.0.1:0").await.unwrap();
    let addr = ln.local_addr().unwrap().to_string();
    let open = Arc::new(AtomicUsize::new(0));
    let count = open.clone();
    tokio::spawn(async move {
        while let Ok((c, _)) = ln.accept().await {
            count.fetch_add(1, Ordering::SeqCst);
            let (run, count) = (on(c), count.clone());
            tokio::spawn(async move {
                run.await;
                count.fetch_sub(1, Ordering::SeqCst);
            });
        }
    });
    (addr, open)
}

async fn echo(mut c: TcpStream) {
    let (mut rd, mut wr) = c.split();
    let _ = tokio::io::copy(&mut rd, &mut wr).await;
}

struct Node {
    conn: RpcConn,
    incoming: RpcConn,
    access: Arc<Access>,
    audit: Arc<Mutex<AuditLog>>,
    token: TokenBundle,
}

/// A node with these targets, and a connection of the client with a token of this content.
async fn start(targets: &[(&str, &str)], code: &str, limits: ForwardLimits) -> Node {
    let targets: BTreeMap<String, String> = targets
        .iter()
        .map(|(k, v)| (k.to_string(), v.to_string()))
        .collect();
    let svc = create_service(forward_methods_with(&targets, limits)).unwrap();
    let az = AuthorizerLimits {
        time_ms: 1000,
        ..DEFAULT_AUTHORIZER_LIMITS
    };
    let mut az = new_authorizer(Profile::Classic, &id(&SERVER).0, &[], &[], az, &[]).unwrap();
    add_own_root(&mut az, &ROOT).unwrap();
    let store = create_token_store(None, 10).unwrap();
    let access = create_access(az, false, store, Duration::from_secs(5));
    let log = AuditOptions {
        log: Some(LogConfig {
            access: true,
            ..LogConfig::default()
        }),
        ..AuditOptions::default()
    };
    let now = SystemTime::now().duration_since(UNIX_EPOCH).unwrap();
    let audit = create_audit_log(log, now.as_millis() as i64).unwrap();
    let audit = Arc::new(Mutex::new(audit));
    let ln = TcpListener::bind("127.0.0.1:0").await.unwrap();
    let addr = ln.local_addr().unwrap().to_string();
    let (tx, mut conns) = mpsc::unbounded_channel();
    let (a, l) = (access.clone(), audit.clone());
    let cfg = NodeConfig {
        handshake: hs(&SERVER, None),
        accept: AcceptOptions {
            timeout: Duration::from_secs(10),
            failure_delay: Duration::ZERO,
        },
        hello: Hello::default(),
        limits: DEFAULT_LIMITS,
        rpc: Arc::new(move || RpcConfig {
            access: Some(a.clone()),
            audit: Some(l.clone()),
            ..RpcConfig::default()
        }),
        on_conn: Some(Arc::new(move |c| {
            let _ = tx.send(c);
        })),
    };
    tokio::spawn(serve_listener(ln, svc, cfg));
    let token = token(code);
    let conn = dial(&addr, id(&SERVER), vec![token.clone()]).await;
    Node {
        conn,
        incoming: conns.recv().await.unwrap(),
        access,
        audit,
        token,
    }
}

fn details(n: &Node, kind: &str) -> Vec<String> {
    let entries = audit_entries(&n.audit.lock().unwrap(), 0).into_iter();
    entries
        .filter(|e| e.kind == kind)
        .map(|e| e.detail)
        .collect()
}

type Ends = mpsc::UnboundedReceiver<Result<(), CallError>>;

/// A listener of the caller; each connection goes to the target `name`. `Ends` gets how.
async fn forwarder(conn: &RpcConn, name: &'static str) -> (String, Ends) {
    let (tx, ends) = mpsc::unbounded_channel();
    let conn = conn.clone();
    let (addr, _) = listener(move |c| {
        let (conn, tx) = (conn.clone(), tx.clone());
        async move {
            let _ = tx.send(forward_tcp(&conn, name, c).await);
        }
    })
    .await;
    (addr, ends)
}

/// The code and the text of a call error.
fn said<T>(r: Result<T, CallError>) -> String {
    match r {
        Ok(_) => "no error".into(),
        Err(e) => format!("{} {}", e.code, e.message.unwrap_or_default())
            .trim()
            .into(),
    }
}

async fn until_ok(what: &str, ok: impl Fn() -> bool) {
    let end = Instant::now() + Duration::from_secs(5);
    while !ok() {
        assert!(Instant::now() < end, "{what}");
        tokio::time::sleep(Duration::from_millis(10)).await;
    }
}

fn text(s: &str) -> Value {
    Value::Text(s.into())
}

fn bytes(b: &[u8]) -> Value {
    Value::Bytes(b.to_vec())
}

async fn open(n: &Node, args: &[&str]) -> Stream {
    let args = args.iter().map(|a| text(a)).collect();
    open_stream_name(&n.conn, FORWARD_OPEN, args).await.unwrap()
}

/// Sends a byte and gets it back.
async fn say(s: &Stream, b: u8) {
    stream_send(s, bytes(&[b])).await.unwrap();
    assert_eq!(stream_recv(s).await, Ok(Some(bytes(&[b]))));
}

#[tokio::test(flavor = "multi_thread")]
async fn bytes_both_ways() {
    // the target answers only once the caller has ended its direction
    let (sum, open1) = listener(|mut c: TcpStream| async move {
        let mut all = vec![];
        c.read_to_end(&mut all).await.unwrap();
        let hash = hex::encode(Sha256::digest(&all));
        c.write_all(hash.as_bytes()).await.unwrap();
        c.shutdown().await.unwrap();
    })
    .await;
    let (source, open2) = listener(|mut c: TcpStream| async move {
        c.write_all(&vec![5; 3_000_000]).await.unwrap();
        c.shutdown().await.unwrap();
        let _ = c.read_to_end(&mut vec![]).await;
    })
    .await;
    let n = start(&[("sum", &sum), ("source", &source)], RIGHT, FORWARD_LIMITS).await;
    let (at, mut ends) = forwarder(&n.conn, "sum").await;
    let big: Vec<u8> = (0..2_000_000u32).map(|i| (i * 7) as u8).collect();
    // several at once over one Alligator connection, one of them without a byte
    let runs = [big, b"short".to_vec(), vec![]].map(|b| {
        let at = at.clone();
        tokio::spawn(async move {
            let mut c = TcpStream::connect(at).await.unwrap();
            c.write_all(&b).await.unwrap();
            c.shutdown().await.unwrap();
            let mut got = String::new();
            c.read_to_string(&mut got).await.unwrap();
            assert_eq!(got, hex::encode(Sha256::digest(&b)), "{}", b.len());
        })
    });
    for r in runs {
        r.await.unwrap();
        assert_eq!(ends.recv().await.unwrap(), Ok(()));
    }
    let (from, mut ends) = forwarder(&n.conn, "source").await;
    let mut c = TcpStream::connect(from).await.unwrap();
    let mut got = vec![];
    c.read_to_end(&mut got).await.unwrap();
    assert!(got == vec![5; 3_000_000], "{}", got.len());
    drop(c);
    assert_eq!(ends.recv().await.unwrap(), Ok(()));
    until_ok("nothing left open", || {
        let tcp = open1.load(Ordering::SeqCst) + open2.load(Ordering::SeqCst);
        open_calls(&n.conn) + open_calls(&n.incoming) + tcp == 0
    })
    .await;
    // with log.access each forwarding is an entry, without the name of the target (9.3, PW8)
    assert_eq!(details(&n, "call"), [FORWARD_OPEN; 4]);
}

#[tokio::test]
async fn refused() {
    let (echo, count) = listener(echo).await;
    let gone = TcpListener::bind("127.0.0.1:0").await.unwrap();
    let nobody = gone.local_addr().unwrap().to_string();
    drop(gone);
    let limits = ForwardLimits {
        open: 2,
        ..FORWARD_LIMITS
    };
    let code =
        format!("{RIGHT} check if arg(0, \"ssh\") or arg(0, \"gone\") or arg(0, \"other\");");
    let n = start(
        &[("ssh", &echo), ("web", &echo), ("gone", &nobody)],
        &code,
        limits,
    )
    .await;
    for (args, want) in [
        (vec!["other"], "404 no such target"),
        (vec!["web"], "403"),
        (vec!["ssh", "x"], "400 args[1]: unknown"),
        (vec!["gone"], "503 target not reachable"),
    ] {
        assert_eq!(said(stream_recv(&open(&n, &args).await).await), want);
    }
    let s = open(&n, &["ssh"]).await;
    let _ = stream_send(&s, text("text")).await;
    assert_eq!(said(stream_recv(&s).await), "400 input: type");
    // two at once for each target; a free place is given again
    let a = open(&n, &["ssh"]).await;
    say(&a, 1).await;
    let b = open(&n, &["ssh"]).await;
    say(&b, 2).await;
    let third = open(&n, &["ssh"]).await;
    assert_eq!(said(stream_recv(&third).await), "429 forwarded connections");
    drop(a);
    until_ok("the cancelled one is closed", || {
        count.load(Ordering::SeqCst) == 1
    })
    .await;
    let c = open(&n, &["ssh"]).await;
    say(&c, 3).await;
    // the end of the Alligator connection closes what is open at the target
    close_rpc(&n.conn);
    until_ok("all closed", || count.load(Ordering::SeqCst) == 0).await;
}

/// A broken connection is no normal end, on both sides.
#[tokio::test]
async fn broken() {
    let (tx, mut conns) = mpsc::unbounded_channel();
    let (at, _) = listener(move |mut c| {
        let tx = tx.clone();
        async move {
            let mut b = [0; 2];
            c.read_exact(&mut b).await.unwrap();
            c.write_all(&b).await.unwrap();
            let _ = tx.send(c);
        }
    })
    .await;
    let n = start(&[("ssh", &at)], RIGHT, FORWARD_LIMITS).await;
    let (l, mut ends) = forwarder(&n.conn, "ssh").await;
    for (target, want) in [
        (true, "503 target connection lost"),
        (false, "499 connection of the program lost"),
    ] {
        let mut mine = TcpStream::connect(&l).await.unwrap();
        mine.write_all(b"hi").await.unwrap();
        let mut b = [0; 2];
        mine.read_exact(&mut b).await.unwrap();
        assert_eq!(&b, b"hi");
        let there = conns.recv().await.unwrap();
        let (breaks, mut other) = if target { (there, mine) } else { (mine, there) };
        let s = socket2::SockRef::from(&breaks);
        s.set_linger(Some(Duration::ZERO)).unwrap();
        drop(breaks);
        assert!(other.read(&mut b).await.is_err(), "a normal end");
        assert_eq!(said(ends.recv().await.unwrap()), want);
    }
}

/// A running forwarding ends with the right (PW4).
#[tokio::test]
async fn ends_with_the_right() {
    let (echo, count) = listener(echo).await;
    // revoked: noticed at the next look, long before the node asks by itself
    let look = Duration::from_millis(20);
    let limits = |ask: Duration| ForwardLimits {
        look,
        ask,
        ..FORWARD_LIMITS
    };
    let n = start(&[("ssh", &echo)], RIGHT, limits(Duration::from_secs(3600))).await;
    let s = open(&n, &["ssh"]).await;
    say(&s, 1).await;
    tokio::time::sleep(5 * look).await;
    say(&s, 2).await;
    let ids = token_revocation_ids(&n.token.token).unwrap();
    revoke(&mut n.access.authorizer.lock().unwrap(), &ids);
    assert_eq!(said(stream_recv(&s).await), "403");
    assert_eq!(details(&n, "forbidden"), [FORWARD_OPEN]);
    // the same with a second token whose check never comes to an end (RE8)
    let n = start(&[("ssh", &echo)], RIGHT, limits(Duration::from_secs(3600))).await;
    let s = open(&n, &["ssh"]).await;
    say(&s, 1).await;
    let ids = token_revocation_ids(&n.token.token).unwrap();
    {
        let mut az = n.access.authorizer.lock().unwrap();
        let added = add_token(&mut az, &id(&CLIENT).0, &slow_token());
        assert_eq!(added, AddResult::Ok);
        revoke(&mut az, &ids);
    }
    assert_eq!(said(stream_recv(&s).await), "403");
    assert_eq!(details(&n, "busy"), [FORWARD_OPEN]);
    // expired: found by asking again; a token with `arg` is never cached (8.5)
    let now = SystemTime::now().duration_since(UNIX_EPOCH).unwrap();
    let soon = now.as_secs() + 2;
    let date = biscuit_auth::builder::date(&(UNIX_EPOCH + Duration::from_secs(soon)));
    let code = format!(
        "{RIGHT} check if method(\"node.forward.open\"), arg(0, \"ssh\"); check if time($t), $t < {date};"
    );
    let n = start(&[("ssh", &echo)], &code, limits(Duration::from_millis(50))).await;
    let s = open(&n, &["ssh"]).await;
    say(&s, 1).await;
    assert_eq!(said(stream_recv(&s).await), "403");
    let now = SystemTime::now().duration_since(UNIX_EPOCH).unwrap();
    assert!(now.as_secs() >= soon, "before its end");
    until_ok("the target is closed", || count.load(Ordering::SeqCst) == 0).await;
}

/// Half open and silent: it ends (9.2).
#[tokio::test]
async fn half_open() {
    let (mute, _) = listener(|mut c: TcpStream| async move {
        let _ = c.read_to_end(&mut vec![]).await;
        std::future::pending::<()>().await;
    })
    .await;
    let limits = ForwardLimits {
        look: Duration::from_millis(20),
        half: Duration::from_millis(100),
        ..FORWARD_LIMITS
    };
    let n = start(&[("ssh", &mute)], RIGHT, limits).await;
    let _whole = open(&n, &["ssh"]).await;
    let half = open(&n, &["ssh"]).await;
    stream_send(&half, bytes(&[])).await.unwrap();
    assert_eq!(said(stream_recv(&half).await), "504 half open");
    assert_eq!(open_calls(&n.conn), 1, "the other one ended too");
}

/// node.json: without `forward` there is no method, with it the target is reached.
#[tokio::test]
async fn of_a_node() {
    let (echo, _) = listener(echo).await;
    let mut root = vec![0xed, 0x01];
    root.extend(SigningKey::from_bytes(&ROOT).verifying_key().as_bytes());
    let root = root_id_text(&root);
    for forward in ["".into(), format!(r#", "forward": {{"ssh": "{echo}"}}"#)] {
        let name = format!("alligator-forward-{}-{}", forward.len(), std::process::id());
        let dir = std::env::temp_dir().join(name);
        let _ = std::fs::remove_dir_all(&dir);
        std::fs::create_dir_all(&dir).unwrap();
        std::fs::write(dir.join("node.seed"), format!("{}\n", "02".repeat(32))).unwrap();
        let json = format!(
            r#"{{"v": 1, "seed": "node.seed", "appKey": "test", "profile": "classic", "listen": ["/ip4/127.0.0.1/tcp/0"], "mdns": false, "local": false, "roots": ["{root}"], "limits": {{"datalogTimeMs": 1000}}{forward}}}"#
        );
        std::fs::write(dir.join("node.json"), json).unwrap();
        let node = run_node(&dir.join("node.json"), RunOptions::default())
            .await
            .unwrap();
        let addr = node.addresses[0].as_str();
        let conn = dial(addr, node.peer_id.clone(), vec![token(RIGHT)]).await;
        if forward.is_empty() {
            let r = open_stream_name(&conn, FORWARD_OPEN, vec![text("ssh")]).await;
            assert!(r.is_err(), "the method is there");
        } else {
            let (at, _) = forwarder(&conn, "ssh").await;
            let mut c = TcpStream::connect(at).await.unwrap();
            c.write_all(b"over a node").await.unwrap();
            c.shutdown().await.unwrap();
            let mut got = String::new();
            c.read_to_string(&mut got).await.unwrap();
            assert_eq!(got, "over a node");
        }
        close_node(&node);
        let _ = std::fs::remove_dir_all(&dir);
    }
}
