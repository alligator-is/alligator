//! What a node does with data of a stranger (PLANUNG IN6 to IN17).

use alligator::*;
use std::alloc::{GlobalAlloc, Layout, System};
use std::cell::Cell;
use std::collections::BTreeMap;
use std::future::{Future, poll_fn};
use std::sync::Arc;
use std::task::Poll;
use std::time::{Duration, Instant};
use tokio::net::TcpListener;
use tokio::sync::mpsc;
use tokio::time::{sleep, timeout};

/// Counts what the thread asks for in total.
struct Counting;
thread_local! {
    static ASKED: Cell<usize> = const { Cell::new(0) };
}
unsafe impl GlobalAlloc for Counting {
    unsafe fn alloc(&self, l: Layout) -> *mut u8 {
        _ = ASKED.try_with(|a| a.set(a.get() + l.size()));
        unsafe { System.alloc(l) }
    }
    unsafe fn dealloc(&self, p: *mut u8, l: Layout) {
        unsafe { System.dealloc(p, l) }
    }
}
#[global_allocator]
static A: Counting = Counting;

#[test]
fn claimed_counts_take_no_memory() {
    // IN6: 39 levels, each claims as many entries as bytes are left
    for map in [false, true] {
        let mut b = Vec::new();
        for _ in 0..39 {
            let n = (65_000 - b.len() - 3) / if map { 2 } else { 1 };
            b.extend([if map { 0xb9 } else { 0x99 }, (n >> 8) as u8, n as u8]);
            if map {
                b.push(0); // the key
            }
        }
        b.resize(65_000, 0xff);
        let before = ASKED.get();
        assert!(decode_value(&b).is_err());
        let kb = (ASKED.get() - before) >> 10;
        assert!(kb < 2000, "took {kb} KB");
    }
}

#[test]
fn a_map_with_many_keys_is_read_quickly() {
    // IN7
    let many = |n: i128| Value::Map((0..n).map(|i| (Value::Int(i), Value::Null)).collect());
    let b = encode_value(&many(20_000)).unwrap();
    let start = Instant::now();
    assert_eq!(decode_value(&b), Ok(many(20_000)));
    assert!(start.elapsed() < Duration::from_secs(1));
    for bad in ["a200010002", "a201010001", "a2616101616101", "a2616101000a"] {
        assert!(decode_value(&hex::decode(bad).unwrap()).is_err(), "{bad}");
    }
    assert!(decode_value(&hex::decode("a30001200161610a").unwrap()).is_ok());
}

fn t(s: &str) -> (Value, Value) {
    (Value::Text("t".into()), Value::Text(s.into()))
}
fn with(s: &str, k: &str, v: Value) -> Value {
    Value::Map(vec![t(s), (Value::Text(k.into()), v)])
}
fn one(s: &str) -> Value {
    Value::Map(vec![t(s)])
}
fn list(v: Value, n: usize) -> Value {
    Value::Array(vec![v; n])
}
fn many(n: usize, v: &Value) -> Vec<(Value, Value)> {
    (0..n)
        .map(|i| (Value::Text(format!("k{i}")), v.clone()))
        .collect()
}

#[test]
fn a_schema_check_has_a_limit() {
    // IN9
    let mut forms = vec![one("null"); 999];
    forms.push(one("int"));
    let wide = with(
        "array",
        "items",
        with("union", "elems", Value::Array(forms)),
    );
    // 1 for the array, then for each element 1 and 1000 forms: exactly a million
    assert_eq!(check_schema(&wide, &list(Value::Int(1), 999)), None);
    let e = check_schema(&wide, &list(Value::Int(1), 1000)).unwrap();
    assert_eq!((e.reason, e.path), ("work", vec![PathStep::Index(999)]));

    let array = |items: Value| with("array", "items", items);
    let numbers = || Value::Array((0..20_000).map(|i| Value::Int(i + 10)).collect());
    let opt = Value::Map(vec![
        t("int"),
        (Value::Text("opt".into()), Value::Bool(true)),
    ]);
    let mut keys = many(20_000, &Value::Int(1));
    keys.push(t("int"));
    let start = Instant::now();
    for (schema, v, want) in [
        (
            array(with("enum", "enum", numbers())),
            list(Value::Int(20_009), 20_000),
            "",
        ),
        (
            array(with("enum", "enum", numbers())),
            list(Value::Int(1), 20_000),
            "enum",
        ),
        (
            with(
                "union",
                "elems",
                list(with("struct", "fields", Value::Map(vec![])), 7000),
            ),
            Value::Map(many(10_000, &Value::Int(1))),
            "work",
        ),
        (
            array(with("struct", "fields", Value::Map(many(5000, &opt)))),
            list(Value::Map(vec![]), 5000),
            "work",
        ),
        (
            array(with("tuple", "elems", list(opt.clone(), 5000))),
            list(Value::Array(vec![]), 5000),
            "work",
        ),
        (
            with(
                "union",
                "elems",
                list(with("enum", "enum", list(Value::Int(1), 1)), 5000),
            ),
            Value::Bytes(vec![0; 60_000]),
            "work",
        ),
        (array(Value::Map(keys)), list(Value::Int(1), 5000), "work"),
    ] {
        let got = check_schema(&schema, &v).map_or("", |e| e.reason);
        assert_eq!(got, want);
    }
    // a struct with many fields: each is looked up once
    let fields = with("struct", "fields", Value::Map(many(20_000, &one("int"))));
    let v = Value::Map(many(20_000, &Value::Int(1)));
    assert_eq!(check_schema(&fields, &v), None);
    assert!(start.elapsed() < Duration::from_secs(10));
}

#[tokio::test]
async fn a_local_path_stays_on_this_machine() {
    // IN10
    let path = |s: &str| dial_target(&parse_multiaddr(&format!("/unix/{s}")).unwrap());
    for (s, want) in [
        (r"\\.\pipe\alligator-1", r"\\.\pipe\alligator-1"),
        ("run/node.sock", "/run/node.sock"),
    ] {
        assert_eq!(path(s), Ok(DialTarget::Local { path: want.into() }));
    }
    for s in [
        r"\\host\pipe\x",
        "/host/pipe/x",
        r"\\.\UNC\host\pipe\x",
        r"\\.\pipe\..\UNC\host\pipe\x",
        r"\\.\pipe\a/../x",
        r"\\?\UNC\host\pipe\x",
        r"\\.\pipe\",
    ] {
        assert!(path(s).is_err(), "{s}");
    }
    if cfg!(windows) {
        let id = create_identity(&S2, Profile::Classic).unwrap().peer_id;
        let dial = |p: &'static str| {
            let id = id.clone();
            async move { connect_hello_local(p, &hs(&S1, Some(&id)), &Hello::default()).await }
        };
        assert_eq!(
            dial(r"\\host.invalid\pipe\x").await.err(),
            Some(TransportError::Unreachable)
        );
    }
}

#[test]
fn the_text_of_an_error_is_cut_off() {
    // IN12
    let long = "\u{fc}".repeat(2000);
    let want = Frame::Error {
        id: 1,
        code: 400,
        message: Some("\u{fc}".repeat(512)),
    };
    let sent = encode_frames(&[Frame::Error {
        id: 1,
        code: 400,
        message: Some(long.clone()),
    }])
    .unwrap();
    assert!(sent.len() < 1040);
    let raw = encode_value(&Value::Array(vec![
        Value::Int(4),
        Value::Int(1),
        Value::Int(400),
        Value::Text(long),
    ]))
    .unwrap();
    for b in [sent, raw] {
        assert_eq!(decode_frames(&b).unwrap(), std::slice::from_ref(&want));
    }
}

static S1: [u8; 32] = [1; 32];
static S2: [u8; 32] = [2; 32];

fn hs<'a>(seed: &'a [u8; 32], remote: Option<&'a PeerId>) -> HandshakeConfig<'a> {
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

/// A node, and a peer that speaks frames by hand; `refs` are the tokens it says it has.
async fn pair(access: Option<Arc<Access>>, refs: Vec<Vec<u8>>) -> (RpcConn, SecureConn) {
    let ln = TcpListener::bind("127.0.0.1:0").await.unwrap();
    let addr = ln.local_addr().unwrap().to_string();
    let (tx, mut rx) = mpsc::unbounded_channel();
    let cfg = NodeConfig {
        handshake: hs(&S2, None),
        accept: AcceptOptions {
            timeout: Duration::from_secs(10),
            failure_delay: Duration::ZERO,
        },
        hello: Hello::default(),
        limits: DEFAULT_LIMITS,
        rpc: Arc::new(move || RpcConfig {
            access: access.clone(),
            ..RpcConfig::default()
        }),
        on_conn: Some(Arc::new(move |c| _ = tx.send(c))),
    };
    tokio::spawn(serve_listener(ln, create_service(vec![]).unwrap(), cfg));
    let id = create_identity(&S2, Profile::Classic).unwrap().peer_id;
    let hello = Hello {
        token_refs: refs,
        ..Hello::default()
    };
    let mut sc = connect_hello(&addr, &hs(&S1, Some(&id)), &hello)
        .await
        .unwrap();
    say(&mut sc, Frame::Pad(vec![])).await;
    let c = timeout(Duration::from_secs(5), rx.recv()).await.unwrap();
    (c.unwrap(), sc)
}

async fn say(sc: &mut SecureConn, f: Frame) {
    send(sc, &encode_frames(&[f]).unwrap()).await.unwrap();
}

/// Reads until `n` frames other than PAD are there.
async fn hear(sc: &mut SecureConn, n: usize) -> Vec<Frame> {
    let mut got = Vec::new();
    while got.len() < n {
        let b = timeout(Duration::from_secs(5), recv(sc))
            .await
            .expect("no frame");
        let f = decode_frames(&b.unwrap()).unwrap();
        got.extend(f.into_iter().filter(|f| !matches!(f, Frame::Pad(_))));
    }
    got
}

#[tokio::test]
async fn a_silent_token_holder_holds_nobody_up() {
    // IN15: $token is given up after 3 times the deadline for admission
    let own = create_identity(&S2, Profile::Classic).unwrap().peer_id;
    let limits = DEFAULT_AUTHORIZER_LIMITS;
    let az = new_authorizer(Profile::Classic, &own.0, &[], &[], limits, &[]).unwrap();
    let store = create_token_store(None, DEFAULT_TOKEN_STORE_SIZE).unwrap();
    let a = create_access(az, true, store, Duration::from_millis(100));
    let (c, mut sc) = pair(Some(a), vec![vec![7; 16]]).await;
    let start = Instant::now();
    let got = hear(&mut sc, 2).await;
    assert!(matches!(&got[0], Frame::Call { id: 0, method, .. } if *method == METHOD_TOKEN));
    assert!(matches!(&got[1], Frame::Error { id: 0, code, .. } if *code == CODE_CANCELED));
    assert!(start.elapsed() < Duration::from_secs(2));
    assert!(!rpc_closed(&c));
}

#[tokio::test]
async fn canceled_calls_take_no_slot() {
    // IN17
    let (c, mut sc) = pair(None, vec![]).await;
    for _ in 0..64 + MAX_ABORTING {
        let mut call = Box::pin(invoke(&c, 8, vec![]));
        // sent, then given up
        poll_fn(|cx| {
            assert!(call.as_mut().poll(cx).is_pending());
            Poll::Ready(())
        })
        .await;
        drop(call);
        tokio::task::yield_now().await;
    }
    // now they count again: the next call waits for an answer to one of them
    let c2 = c.clone();
    let next = tokio::spawn(async move { invoke(&c2, 8, vec![]).await });
    sleep(Duration::from_millis(50)).await;
    let mut seen = BTreeMap::new();
    for f in hear(&mut sc, 2 * (64 + MAX_ABORTING)).await {
        match f {
            Frame::Call { id, .. } => assert!(seen.insert(id, false).is_none(), "{id}"),
            Frame::Error { id, .. } => assert_eq!(seen.insert(id, true), Some(false), "{id}"),
            f => panic!("{f:?}"),
        }
    }
    assert_eq!(seen.len(), 64 + MAX_ABORTING);
    say(
        &mut sc,
        Frame::Error {
            id: 0,
            code: CODE_CANCELED,
            message: None,
        },
    )
    .await;
    assert!(matches!(
        hear(&mut sc, 1).await[..],
        [Frame::Call { id: 0, .. }]
    ));
    say(
        &mut sc,
        Frame::Done {
            id: 0,
            result: Some(Value::Int(7)),
        },
    )
    .await;
    assert_eq!(next.await.unwrap(), Ok(Value::Int(7)));
}
