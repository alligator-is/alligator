//! WebSocket transport (SPEC 3.1, PLANUNG WS.5, WS.7): frames, upgrade, Origin, proxies,
//! liveness, closing, backpressure, limits and TLS (test CAs in `testdata`).

use alligator::run::{RunOptions, close_node, run_node};
use alligator::*;
use std::net::SocketAddr;
use std::sync::Arc;
use std::time::{Duration, Instant};
use tokio::io::{AsyncReadExt, AsyncWriteExt};
use tokio::net::{TcpListener, TcpStream};
use tokio::sync::mpsc;

static S1: [u8; 32] = [1; 32];
static S2: [u8; 32] = [2; 32];

/// Many test connections from 127.0.0.1 within a second.
const TEST_LIMITS: Limits = Limits {
    total: 1024,
    per_peer: 64,
    per_ip: 64,
    handshakes: 64,
    handshake_rate: 1000,
    key_fetches_per_ip: 10,
};

fn service() -> Arc<Service> {
    create_service(vec![ServiceMethod {
        name: "echo".into(),
        id: 8,
        handler: handler(|c: Call| async move { Ok(c.args[0].clone()) }),
        describe: None,
    }])
    .unwrap()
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

fn server_id() -> &'static PeerId {
    static ID: std::sync::OnceLock<PeerId> = std::sync::OnceLock::new();
    ID.get_or_init(|| create_identity(&S2, Profile::Classic).unwrap().peer_id)
}

fn node_cfg(
    limits: Limits,
    timeout: Duration,
    conns: mpsc::UnboundedSender<RpcConn>,
) -> NodeConfig {
    NodeConfig {
        handshake: hs(&S2, None),
        accept: AcceptOptions {
            timeout,
            failure_delay: Duration::ZERO,
        },
        hello: Hello::default(),
        limits,
        rpc: Arc::new(RpcConfig::default),
        on_conn: Some(Arc::new(move |c| {
            let _ = conns.send(c);
        })),
    }
}

/// A WebSocket listener with `echo`; the accepted connections come through the receiver.
async fn ws_node(o: WsServeOptions, timeout: Duration) -> (u16, mpsc::UnboundedReceiver<RpcConn>) {
    let (tx, rx) = mpsc::unbounded_channel();
    let node = start_node(service(), node_cfg(TEST_LIMITS, timeout, tx));
    let ln = TcpListener::bind("127.0.0.1:0").await.unwrap();
    let port = ln.local_addr().unwrap().port();
    tokio::spawn(serve_ws(ln, node, o));
    (port, rx)
}

fn ma(port: u16, rest: &str) -> Vec<u8> {
    parse_multiaddr(&format!("/ip4/127.0.0.1/tcp/{port}{rest}")).unwrap()
}

fn hello() -> Hello {
    Hello {
        manifest_hash: service().manifest_hash.clone(),
        ..Hello::default()
    }
}

async fn dial(port: u16, rest: &str) -> Result<RpcConn, DialError> {
    let sc = connect_addrs(&[ma(port, rest)], &hs(&S1, Some(server_id())), &hello()).await?;
    Ok(serve_rpc(sc, None, RpcConfig::default()))
}

async fn echo(c: &RpcConn, v: Value) -> Value {
    invoke_name(c, "echo", vec![v]).await.unwrap()
}

async fn next_conn(rx: &mut mpsc::UnboundedReceiver<RpcConn>) -> RpcConn {
    tokio::time::timeout(Duration::from_secs(3), rx.recv())
        .await
        .expect("server connection")
        .unwrap()
}

#[tokio::test(flavor = "multi_thread")]
async fn echo_over_ws_and_http_path() {
    let (port, mut rx) = ws_node(WsServeOptions::default(), Duration::from_secs(10)).await;
    let c = dial(port, "/ws").await.unwrap();
    assert_eq!(
        echo(&c, Value::Text("hi".into())).await,
        Value::Text("hi".into())
    );
    let big = Value::Bytes(vec![7; 60_000]);
    assert_eq!(echo(&c, big.clone()).await, big);
    let s = next_conn(&mut rx).await;
    assert!(remote_addr(&s).unwrap().ip().is_loopback());
    // a listener with http-path takes only its path
    let o = WsServeOptions {
        path: Some("/alligator".into()),
        ..Default::default()
    };
    let (p, _rx) = ws_node(o, Duration::from_secs(10)).await;
    let d = dial(p, "/ws/http-path/alligator").await.unwrap();
    assert_eq!(echo(&d, Value::Int(1)).await, Value::Int(1));
    assert!(dial(p, "/ws/http-path/other").await.is_err());
    // TLS against a plain listener fails
    assert!(dial(port, "/tls/ws").await.is_err());
}

/// A raw socket and the byte stream of a `ws_stream` on the other end.
async fn pair(server: bool, timers: WsTimers) -> (TcpStream, BoxStream) {
    let ln = TcpListener::bind("127.0.0.1:0").await.unwrap();
    let a = ln.local_addr().unwrap();
    let (raw, acc) = tokio::join!(TcpStream::connect(a), ln.accept());
    let (raw, s) = (raw.unwrap(), acc.unwrap().0);
    let (raw, link) = if server { (raw, s) } else { (s, raw) };
    (raw, ws_stream(link, server, Vec::new(), timers))
}

/// What comes out of the byte stream: `Ok(Some(msg))`, `Ok(None)` at the end, `Err` for a
/// connection error (length 0).
async fn read_msg(bs: &mut BoxStream) -> Result<Option<Vec<u8>>, ()> {
    tokio::time::timeout(Duration::from_secs(3), async {
        let mut l = [0u8; 2];
        if bs.read_exact(&mut l).await.is_err() {
            return Ok(None);
        }
        let n = u16::from_be_bytes(l) as usize;
        if n == 0 {
            return Err(());
        }
        let mut m = vec![0u8; n];
        bs.read_exact(&mut m).await.map_err(|_| ())?;
        Ok(Some(m))
    })
    .await
    .expect("something from the stream")
}

/// A frame as a client sends it, with FIN, mask and RSV to choose.
fn frame(op: u8, payload: &[u8], fin: bool, mask: bool, rsv: u8) -> Vec<u8> {
    let mut f = encode_ws_frame(op, payload, mask);
    if !fin {
        f[0] &= 0x7f;
    }
    f[0] |= rsv;
    f
}

#[tokio::test(flavor = "multi_thread")]
async fn frame_sizes() {
    let (mut raw, mut bs) = pair(true, WsTimers::default()).await;
    raw.write_all(&frame(2, &[1; 65535], true, true, 0))
        .await
        .unwrap();
    assert_eq!(read_msg(&mut bs).await.unwrap().unwrap().len(), 65535);
    // 65536 bytes need the 64-bit length: connection error
    let (mut raw, mut bs) = pair(true, WsTimers::default()).await;
    raw.write_all(&[0x82, 0xff, 0, 0, 0, 0, 0, 1, 0, 0, 1, 2, 3, 4])
        .await
        .unwrap();
    assert_eq!(read_msg(&mut bs).await, Err(()));
    let (mut raw, mut bs) = pair(true, WsTimers::default()).await;
    raw.write_all(&frame(2, &[], true, true, 0)).await.unwrap();
    assert_eq!(read_msg(&mut bs).await, Err(()), "empty");
    let (mut raw, mut bs) = pair(true, WsTimers::default()).await;
    raw.write_all(&frame(2, &[0; 40_000], false, true, 0))
        .await
        .unwrap();
    raw.write_all(&frame(0, &[0; 30_000], true, true, 0))
        .await
        .unwrap();
    assert_eq!(read_msg(&mut bs).await, Err(()), "split too large");
    // parts without bytes are allowed, a message of nothing else is not (IN1)
    let (mut raw, mut bs) = pair(true, WsTimers::default()).await;
    let mut parts = frame(2, &[], false, true, 0);
    parts.extend(frame(0, &[], false, true, 0).repeat(1000));
    parts.extend(frame(0, &[7, 8], true, true, 0));
    raw.write_all(&parts).await.unwrap();
    assert_eq!(read_msg(&mut bs).await.unwrap().unwrap(), [7, 8]);
    let mut parts = frame(2, &[], false, true, 0);
    parts.extend(frame(0, &[], true, true, 0));
    raw.write_all(&parts).await.unwrap();
    assert_eq!(read_msg(&mut bs).await, Err(()), "only empty parts");
}

#[tokio::test(flavor = "multi_thread")]
async fn frame_errors() {
    let cases: Vec<(&str, Vec<u8>)> = vec![
        ("text", frame(1, b"hi", true, true, 0)),
        ("rsv", frame(2, &[1], true, true, 0x40)),
        ("opcode 3", frame(3, &[1], true, true, 0)),
        ("opcode 11", frame(11, &[], true, true, 0)),
        ("unmasked to the server", frame(2, &[1], true, false, 0)),
        ("control frame split", frame(9, &[], false, true, 0)),
        ("continuation without start", frame(0, &[1], true, true, 0)),
        ("close with 1 byte", frame(8, &[1], true, true, 0)),
    ];
    for (name, f) in cases {
        let (mut raw, mut bs) = pair(true, WsTimers::default()).await;
        raw.write_all(&f).await.unwrap();
        assert_eq!(read_msg(&mut bs).await, Err(()), "{name}");
    }
    // the client takes unmasked frames only
    let (mut raw, mut bs) = pair(false, WsTimers::default()).await;
    raw.write_all(&encode_ws_frame(2, &[5], false))
        .await
        .unwrap();
    assert_eq!(read_msg(&mut bs).await, Ok(Some(vec![5])));
    raw.write_all(&encode_ws_frame(2, &[6], true))
        .await
        .unwrap();
    assert_eq!(read_msg(&mut bs).await, Err(()), "masked to the client");
}

async fn read_n(raw: &mut TcpStream, n: usize) -> Vec<u8> {
    let mut b = vec![0u8; n];
    tokio::time::timeout(Duration::from_secs(3), raw.read_exact(&mut b))
        .await
        .expect("bytes")
        .unwrap();
    b
}

#[tokio::test(flavor = "multi_thread")]
async fn split_message_with_ping_and_ping_flood() {
    let (mut raw, mut bs) = pair(true, WsTimers::default()).await;
    raw.write_all(&frame(2, &[1, 2], false, true, 0))
        .await
        .unwrap();
    raw.write_all(&frame(9, &[9, 9], true, true, 0))
        .await
        .unwrap();
    raw.write_all(&frame(0, &[3], false, true, 0))
        .await
        .unwrap();
    raw.write_all(&frame(0, &[4], true, true, 0)).await.unwrap();
    assert_eq!(read_msg(&mut bs).await, Ok(Some(vec![1, 2, 3, 4])));
    assert_eq!(read_n(&mut raw, 4).await, vec![0x8a, 2, 9, 9], "pong");
    // more than 10 pings per second
    let (mut raw, mut bs) = pair(true, WsTimers::default()).await;
    for _ in 0..11 {
        raw.write_all(&frame(9, &[], true, true, 0)).await.unwrap();
    }
    assert_eq!(read_msg(&mut bs).await, Err(()));
}

#[tokio::test(flavor = "multi_thread")]
async fn ping_after_silence_and_dead() {
    let timers = WsTimers {
        idle: Duration::from_millis(100),
        dead: Duration::from_millis(150),
    };
    let (mut raw, mut bs) = pair(true, timers).await;
    assert_eq!(read_n(&mut raw, 2).await, vec![0x89, 0], "empty ping");
    let t0 = Instant::now();
    assert_eq!(read_msg(&mut bs).await, Err(()));
    assert!(
        t0.elapsed() >= Duration::from_millis(100),
        "only after the second period"
    );
    // an answering side stays open; it has a second to answer, for a busy computer
    let timers = WsTimers {
        dead: Duration::from_secs(1),
        ..timers
    };
    let (raw, mut bs) = pair(true, timers).await;
    let (mut r, mut w) = raw.into_split();
    tokio::spawn(async move {
        let mut b = [0u8; 2];
        while r.read_exact(&mut b).await.is_ok() {
            if w.write_all(&frame(10, &[], true, true, 0)).await.is_err() {
                return;
            }
        }
    });
    assert!(
        tokio::time::timeout(Duration::from_millis(1500), read_msg(&mut bs))
            .await
            .is_err(),
        "closed although answering"
    );
}

#[tokio::test(flavor = "multi_thread")]
async fn graceful_close() {
    let (port, mut rx) = ws_node(WsServeOptions::default(), Duration::from_secs(10)).await;
    let c = dial(port, "/ws").await.unwrap();
    echo(&c, Value::Text("x".into())).await;
    let s = next_conn(&mut rx).await;
    close_rpc_gracefully(&c, Duration::from_secs(2)).await;
    tokio::time::timeout(Duration::from_secs(3), rpc_done(&s))
        .await
        .expect("server side ended");
    // on the frame level: ending the own direction sends Close 1000, the other side answers
    let (mut raw, mut bs) = pair(true, WsTimers::default()).await;
    bs.shutdown().await.unwrap();
    assert_eq!(read_n(&mut raw, 4).await, vec![0x88, 2, 0x03, 0xe8]);
    raw.write_all(&frame(8, &[0x03, 0xe8], true, true, 0))
        .await
        .unwrap();
    assert_eq!(read_msg(&mut bs).await, Ok(None));
    let mut b = [0u8; 1];
    let n = tokio::time::timeout(Duration::from_secs(3), raw.read(&mut b))
        .await
        .unwrap();
    assert!(matches!(n, Ok(0) | Err(_)), "TCP closed");
    // the other side ends first: after its Close the stream ends, our answer follows
    let (mut raw, mut bs) = pair(true, WsTimers::default()).await;
    raw.write_all(&frame(8, &[0x03, 0xe8], true, true, 0))
        .await
        .unwrap();
    assert_eq!(read_msg(&mut bs).await, Ok(None));
    drop(bs); // the call layer closes everything: Close is answered anyway (WSB10)
    assert_eq!(read_n(&mut raw, 4).await, vec![0x88, 2, 0x03, 0xe8]);
    // TCP closed without Close frame is a connection error
    let (raw, mut bs) = pair(true, WsTimers::default()).await;
    drop(raw);
    assert_eq!(read_msg(&mut bs).await, Err(()));
    // a hard close sends no Close frame
    let (mut raw, bs) = pair(true, WsTimers::default()).await;
    drop(bs);
    let mut rest = Vec::new();
    let _ = tokio::time::timeout(Duration::from_secs(3), raw.read_to_end(&mut rest)).await;
    assert!(rest.is_empty(), "frames after a hard close: {rest:?}");
}

#[tokio::test(flavor = "multi_thread")]
async fn backpressure() {
    let (raw, mut bs) = pair(true, WsTimers::default()).await;
    const COUNT: usize = 300;
    let (_r, mut w) = raw.into_split();
    let msg = frame(2, &[0; 60_000], true, true, 0);
    let writer = tokio::spawn(async move {
        for _ in 0..COUNT {
            if w.write_all(&msg).await.is_err() {
                break;
            }
        }
        w
    });
    tokio::time::sleep(Duration::from_millis(300)).await;
    assert!(
        !writer.is_finished(),
        "all 18 MB written although nobody reads"
    );
    for _ in 0..COUNT {
        assert_eq!(read_msg(&mut bs).await.unwrap().unwrap().len(), 60_000);
    }
    let _w = writer.await.unwrap();
}

async fn raw_request(port: u16, head: &str) -> (String, String) {
    let mut s = TcpStream::connect(("127.0.0.1", port)).await.unwrap();
    s.write_all(head.as_bytes()).await.unwrap();
    let mut buf = Vec::new();
    let mut b = [0u8; 1024];
    let _ = tokio::time::timeout(Duration::from_secs(2), async {
        while !buf.windows(4).any(|w| w == b"\r\n\r\n") {
            match s.read(&mut b).await {
                Ok(0) | Err(_) => break,
                Ok(n) => buf.extend_from_slice(&b[..n]),
            }
        }
    })
    .await;
    let text = String::from_utf8_lossy(&buf).into_owned();
    if text.is_empty() {
        return ("closed".into(), text);
    }
    (text.split("\r\n").next().unwrap().to_string(), text)
}

fn upgrade(path: &str, extra: &[&str]) -> String {
    let mut k = [0u8; 16];
    k[0] = path.len() as u8;
    let key = base64_encode(&k);
    let mut lines = vec![
        format!("GET {path} HTTP/1.1"),
        "Host: 127.0.0.1".into(),
        "Upgrade: websocket".into(),
        "Connection: Upgrade".into(),
        format!("Sec-WebSocket-Key: {key}"),
        "Sec-WebSocket-Version: 13".into(),
    ];
    lines.extend(extra.iter().map(|x| x.to_string()));
    lines.push(String::new());
    lines.push(String::new());
    lines.join("\r\n")
}

#[tokio::test(flavor = "multi_thread")]
async fn upgrade_answers() {
    let o = WsServeOptions {
        path: Some("/a".into()),
        origins: vec!["https://app.example.org".into()],
        ..Default::default()
    };
    let (port, _rx) = ws_node(o, Duration::from_secs(10)).await;
    let key = upgrade("/a", &[]);
    let key_line = key
        .lines()
        .find(|l| l.starts_with("Sec-WebSocket-Key"))
        .unwrap();
    let pad = "X-Pad: ".to_string() + &"p".repeat(9000);
    let many: Vec<String> = (0..64).map(|i| format!("X-{i}: 1")).collect();
    let many: Vec<&str> = many.iter().map(String::as_str).collect();
    let cases: Vec<(&str, String, &str)> = vec![
        ("ok", upgrade("/a", &[]), " 101 "),
        ("query", upgrade("/a?x=1", &[]), " 101 "),
        ("other path", upgrade("/b", &[]), " 404 "),
        (
            "no upgrade",
            "GET /a HTTP/1.1\r\nHost: x\r\n\r\n".into(),
            " 404 ",
        ),
        (
            "origin rejected",
            upgrade("/a", &["Origin: https://evil.example"]),
            " 403 ",
        ),
        (
            "origin allowed",
            upgrade("/a", &["Origin: https://app.example.org"]),
            " 101 ",
        ),
        (
            "two origins",
            upgrade(
                "/a",
                &[
                    "Origin: https://app.example.org",
                    "Origin: https://app.example.org",
                ],
            ),
            " 400 ",
        ),
        (
            "POST",
            upgrade("/a", &[]).replacen("GET", "POST", 1),
            " 400 ",
        ),
        (
            "HTTP/1.0",
            upgrade("/a", &[]).replacen("HTTP/1.1", "HTTP/1.0", 1),
            " 400 ",
        ),
        (
            "version 8",
            upgrade("/a", &[]).replace("Version: 13", "Version: 8"),
            " 400 ",
        ),
        (
            "short key",
            upgrade("/a", &[]).replace(key_line, "Sec-WebSocket-Key: abc"),
            " 400 ",
        ),
        (
            "no host",
            upgrade("/a", &[]).replace("Host: 127.0.0.1\r\n", ""),
            " 400 ",
        ),
        (
            "keep-alive",
            upgrade("/a", &[]).replace("Connection: Upgrade", "Connection: keep-alive"),
            " 400 ",
        ),
        ("body", upgrade("/a", &["Content-Length: 3"]), " 400 "),
        ("bytes after the head", upgrade("/a", &[]) + "xyz", " 400 "),
        ("head over 8 KB", upgrade("/a", &[pad.as_str()]), " 400 "),
        ("more than 64 lines", upgrade("/a", &many), " 400 "),
    ];
    for (name, head, want) in cases {
        let (status, _) = raw_request(port, &head).await;
        assert!(
            status.starts_with("HTTP/1.1") && status.contains(want),
            "{name}: {status}"
        );
    }
    // offered extensions and subprotocols are ignored, the answer names neither
    let (status, text) = raw_request(
        port,
        &upgrade(
            "/a",
            &[
                "Sec-WebSocket-Extensions: permessage-deflate",
                "Sec-WebSocket-Protocol: chat",
            ],
        ),
    )
    .await;
    let lower = text.to_ascii_lowercase();
    assert!(status.contains(" 101 "));
    assert!(
        !lower.contains("sec-websocket-extensions") && !lower.contains("sec-websocket-protocol")
    );
    assert!(!lower.contains("alligator"));
    // without http-path every path; "*" allows every origin
    let o = WsServeOptions {
        origins: vec!["*".into()],
        ..Default::default()
    };
    let (any, _rx2) = ws_node(o, Duration::from_secs(10)).await;
    let (status, _) = raw_request(any, &upgrade("/irgendwo", &["Origin: https://x.example"])).await;
    assert!(status.contains(" 101 "), "{status}");
}

#[test]
fn accept_key_and_base64() {
    assert_eq!(
        ws_accept_key("dGhlIHNhbXBsZSBub25jZQ=="),
        "s3pPLMBiTxaQ9kYGzzhZRbK+xOo="
    );
    for n in 0..20 {
        let b: Vec<u8> = (0..n).map(|i| (i * 37) as u8).collect();
        assert_eq!(base64_decode(&base64_encode(&b)).unwrap(), b);
    }
    for bad in ["abc", "a===", "ab=c", "ab==ab==", "ab!="] {
        assert!(base64_decode(bad).is_none(), "{bad}");
    }
}

#[tokio::test(flavor = "multi_thread")]
async fn upgrade_within_handshake_time() {
    let (port, _rx) = ws_node(WsServeOptions::default(), Duration::from_millis(300)).await;
    let t0 = Instant::now();
    let (status, _) = raw_request(port, "GET / HTTP/1.1\r\nHost: x\r\n").await;
    assert_eq!(status, "closed");
    assert!(t0.elapsed() < Duration::from_millis(1500));
}

/// Dials with own head lines (e.g. X-Forwarded-For).
async fn dial_raw(port: u16, extra: &'static [&'static str]) -> RpcConn {
    let sc = connect_hello_with(
        || async move {
            let mut s = TcpStream::connect(("127.0.0.1", port))
                .await
                .map_err(|_| TransportError::Handshake)?;
            s.write_all(upgrade("/", extra).as_bytes()).await.unwrap();
            let h = read_ws_head(&mut s)
                .await
                .map_err(|_| TransportError::Handshake)?;
            let a = s.peer_addr().ok();
            Ok((ws_stream(s, false, h.rest, WsTimers::default()), a))
        },
        &hs(&S1, Some(server_id())),
        &hello(),
    )
    .await
    .unwrap();
    let c = serve_rpc(sc, None, RpcConfig::default());
    echo(&c, Value::Int(0)).await;
    c
}

#[tokio::test(flavor = "multi_thread")]
async fn trusted_proxies() {
    let o = WsServeOptions {
        trusted_proxies: parse_trusted_proxies(&["127.0.0.0/8".into(), "::1".into()]).unwrap(),
        ..Default::default()
    };
    let (port, mut rx) = ws_node(o, Duration::from_secs(10)).await;
    let cases: [(&'static [&'static str], Option<&str>); 11] = [
        (
            &["X-Forwarded-For: 198.51.100.1, 203.0.113.7"],
            Some("203.0.113.7:0"),
        ),
        (
            &[r#"Forwarded: for=192.0.2.1, for="[2001:db8::1]:4711""#],
            Some("[2001:db8::1]:0"),
        ),
        (
            &["Forwarded: for=192.0.2.9:80;proto=https"],
            Some("192.0.2.9:0"),
        ),
        (&[], None), // without the head the proxy's address
        // a proxy sets one head and passes on the other as the client wrote it (IN8, IN13)
        (
            &["Forwarded: for=192.0.2.66", "X-Forwarded-For: 203.0.113.7"],
            None,
        ),
        (
            &["Forwarded: for=unknown", "X-Forwarded-For: 203.0.113.7"],
            None,
        ),
        (
            &["Forwarded: proto=https", "X-Forwarded-For: 203.0.113.7"],
            None,
        ),
        (
            &[
                "Forwarded: fo\u{fc}=\u{fc}\u{fc}",
                "X-Forwarded-For: \u{fc}",
            ],
            None,
        ),
        (
            &[
                "Forwarded: for=203.0.113.7",
                "X-Forwarded-For: 1.2.3.4, 203.0.113.7",
            ],
            Some("203.0.113.7:0"),
        ),
        (
            &[
                r#"Forwarded: for="[2001:DB8:0::1]""#,
                "X-Forwarded-For: 2001:db8::1",
            ],
            Some("[2001:db8::1]:0"),
        ),
        (
            &["X-Forwarded-For: ::ffff:cb00:7107"],
            Some("203.0.113.7:0"),
        ),
    ];
    for (extra, want) in cases {
        let _c = dial_raw(port, extra).await;
        let s = next_conn(&mut rx).await;
        let a = remote_addr(&s).unwrap();
        match want {
            Some(w) => {
                // port unknown: node.nat.observed answers null for port 0
                assert_eq!(a, w.parse::<SocketAddr>().unwrap());
            }
            None => assert!(a.ip().is_loopback() && a.port() != 0),
        }
    }
    let (direct, mut rx2) = ws_node(WsServeOptions::default(), Duration::from_secs(10)).await;
    let _c = dial_raw(direct, &["X-Forwarded-For: 203.0.113.7"]).await;
    assert!(
        remote_addr(&next_conn(&mut rx2).await)
            .unwrap()
            .ip()
            .is_loopback(),
        "untrusted head believed"
    );
    let p = parse_trusted_proxies(&["::ffff:10.0.0.0/104".into()]).unwrap();
    assert_eq!(p, vec![("10.0.0.0".parse().unwrap(), 8)]);
    assert!(parse_trusted_proxies(&["10.0.0.0/33".into()]).is_err());
}

#[tokio::test(flavor = "multi_thread")]
async fn limits_count_tcp_and_ws_together() {
    let limits = Limits {
        total: 100,
        per_peer: 10,
        per_ip: 1,
        handshakes: 10,
        handshake_rate: 100,
        key_fetches_per_ip: 10,
    };
    let (tx, _rx) = mpsc::unbounded_channel();
    let node = start_node(service(), node_cfg(limits, Duration::from_secs(10), tx));
    let tcp = TcpListener::bind("127.0.0.1:0").await.unwrap();
    let tcp_port = tcp.local_addr().unwrap().port();
    let ws = TcpListener::bind("127.0.0.1:0").await.unwrap();
    let ws_port = ws.local_addr().unwrap().port();
    tokio::spawn(serve_listener_shared(tcp, node.clone()));
    tokio::spawn(serve_ws(ws, node, WsServeOptions::default()));
    let sc = connect_hello(
        ("127.0.0.1", tcp_port),
        &hs(&S1, Some(server_id())),
        &hello(),
    )
    .await
    .unwrap();
    let c = serve_rpc(sc, None, RpcConfig::default());
    echo(&c, Value::Text("tcp".into())).await;
    assert!(
        dial(ws_port, "/ws").await.is_err(),
        "second connection from the same IP"
    );
    close_rpc(&c);
    let end = Instant::now() + Duration::from_secs(3);
    loop {
        if let Ok(d) = dial(ws_port, "/ws").await {
            assert_eq!(
                echo(&d, Value::Text("ws".into())).await,
                Value::Text("ws".into())
            );
            break;
        }
        assert!(Instant::now() < end, "not released");
        tokio::time::sleep(Duration::from_millis(50)).await;
    }
}

fn temp_dir(name: &str) -> std::path::PathBuf {
    let mut r = [0u8; 6];
    getrandom::fill(&mut r).unwrap();
    let d = std::env::temp_dir().join(format!("alligator-ws-{name}-{}", hex::encode(r)));
    std::fs::create_dir_all(&d).unwrap();
    d
}

#[tokio::test(flavor = "multi_thread")]
async fn run_node_listens_on_ws() {
    let dir = temp_dir("run");
    std::fs::write(dir.join("node.seed"), "02".repeat(32)).unwrap();
    std::fs::write(
        dir.join("node.json"),
        r#"{"v": 1, "seed": "node.seed", "appKey": "test", "profile": "classic", "listen": ["/ip4/127.0.0.1/tcp/0", "/ip4/127.0.0.1/tcp/0/ws/http-path/alligator"], "mdns": false, "local": false}"#,
    )
    .unwrap();
    let n = run_node(&dir.join("node.json"), RunOptions::default())
        .await
        .unwrap();
    assert_eq!(n.addresses.len(), 1);
    assert_eq!(n.web_sockets.len(), 1);
    let url = &n.web_sockets[0];
    assert!(
        url.starts_with("ws://127.0.0.1:") && url.ends_with("/alligator"),
        "{url}"
    );
    let port: u16 = url["ws://127.0.0.1:".len()..url.len() - "/alligator".len()]
        .parse()
        .unwrap();
    let sc = connect_addrs(
        &[ma(port, "/ws/http-path/alligator")],
        &hs(&S1, Some(server_id())),
        &Hello::default(),
    )
    .await
    .unwrap();
    assert!(sc.remote_peer_id.is_some());
    close_node(&n);
    // /tls/ws with files relative to node.json; missing files stop the start
    std::fs::write(
        dir.join("node.json"),
        r#"{"v": 1, "seed": "node.seed", "appKey": "test", "profile": "classic", "listen": ["/ip4/127.0.0.1/tcp/0/wss"], "ws": {"tls": {"cert": "tls/c.pem", "key": "tls/k.pem"}}, "mdns": false, "local": false}"#,
    )
    .unwrap();
    assert!(
        run_node(&dir.join("node.json"), RunOptions::default())
            .await
            .is_err()
    );
    std::fs::create_dir_all(dir.join("tls")).unwrap();
    std::fs::copy(testdata("leaf1.pem"), dir.join("tls/c.pem")).unwrap();
    std::fs::copy(testdata("leaf1-key.pem"), dir.join("tls/k.pem")).unwrap();
    let n = run_node(&dir.join("node.json"), RunOptions::default())
        .await
        .unwrap();
    let url = &n.web_sockets[0];
    assert!(
        url.starts_with("wss://127.0.0.1:") && url.ends_with('/'),
        "{url}"
    );
    let port: u16 = url["wss://127.0.0.1:".len()..url.len() - 1]
        .parse()
        .unwrap();
    assert!(dial_tls(port, "ca1.pem").await.is_ok());
    close_node(&n);
    let _ = std::fs::remove_dir_all(&dir);
}

fn testdata(name: &str) -> std::path::PathBuf {
    std::path::Path::new(env!("CARGO_MANIFEST_DIR"))
        .join("tests/testdata")
        .join(name)
}

fn ca(name: &str) -> Vec<rustls_pki_types::CertificateDer<'static>> {
    use rustls_pki_types::pem::PemObject;
    rustls_pki_types::CertificateDer::pem_file_iter(testdata(name))
        .unwrap()
        .map(Result::unwrap)
        .collect()
}

/// HELLO over `/tls/ws` with `roots` from a test CA; `None` = the store of the system.
async fn dial_tls_with(port: u16, roots: Option<&str>) -> Result<RpcConn, TransportError> {
    let t = web_socket_target(&ma(port, "/tls/ws")).unwrap();
    let o = WsDialOptions {
        roots: roots.map(ca),
        ..Default::default()
    };
    let sc = connect_hello_with(|| dial_ws(&t, &o), &hs(&S1, Some(server_id())), &hello()).await?;
    Ok(serve_rpc(sc, None, RpcConfig::default()))
}

async fn dial_tls(port: u16, ca_file: &str) -> Result<RpcConn, TransportError> {
    dial_tls_with(port, Some(ca_file)).await
}

/// Writes a certificate pair from `testdata` over the files of the listener.
fn put_pair(dir: &std::path::Path, n: u8) {
    std::fs::copy(testdata(&format!("leaf{n}.pem")), dir.join("cert.pem")).unwrap();
    std::fs::copy(testdata(&format!("leaf{n}-key.pem")), dir.join("key.pem")).unwrap();
}

#[tokio::test(flavor = "multi_thread")]
async fn tls_with_checked_certificate_and_alpn() {
    let dir = temp_dir("tls");
    put_pair(&dir, 1);
    let tls = ws_tls_server(dir.join("cert.pem"), dir.join("key.pem")).unwrap();
    let o = WsServeOptions {
        tls: Some(tls),
        ..Default::default()
    };
    let (port, mut rx) = ws_node(o, Duration::from_secs(10)).await;
    let c = dial_tls(port, "ca1.pem").await.unwrap();
    assert_eq!(
        echo(&c, Value::Text("tls".into())).await,
        Value::Text("tls".into())
    );
    let big = Value::Bytes(vec![9; 60_000]);
    assert_eq!(echo(&c, big.clone()).await, big);
    assert!(
        remote_addr(&next_conn(&mut rx).await)
            .unwrap()
            .ip()
            .is_loopback()
    );
    // a certificate of another CA, the store of the system and plain /ws all fail
    assert!(
        dial_tls(port, "ca2.pem").await.is_err(),
        "wrong CA accepted"
    );
    assert!(
        dial_tls_with(port, None).await.is_err(),
        "test CA in the system store?"
    );
    assert!(dial(port, "/ws").await.is_err(), "/ws against TLS");
    // ALPN http/1.1 (WS16)
    let mut store = rustls::RootCertStore::empty();
    for cert in ca("ca1.pem") {
        store.add(cert).unwrap();
    }
    let mut cfg = rustls::ClientConfig::builder_with_provider(Arc::new(
        #[allow(deprecated)]
        rustls::crypto::ring::default_provider(),
    ))
    .with_safe_default_protocol_versions()
    .unwrap()
    .with_root_certificates(store)
    .with_no_client_auth();
    cfg.alpn_protocols = vec![b"http/1.1".to_vec()];
    let tcp = TcpStream::connect(("127.0.0.1", port)).await.unwrap();
    let s = tokio_rustls::TlsConnector::from(Arc::new(cfg))
        .connect("localhost".try_into().unwrap(), tcp)
        .await
        .unwrap();
    assert_eq!(s.get_ref().1.alpn_protocol(), Some(&b"http/1.1"[..]));
    // broken files at the start: an error, not a listener without certificate
    std::fs::write(dir.join("key.pem"), "no key").unwrap();
    assert!(ws_tls_server(dir.join("cert.pem"), dir.join("key.pem")).is_err());
    let _ = std::fs::remove_dir_all(&dir);
}

#[tokio::test(flavor = "multi_thread")]
async fn tls_certificate_reloads_without_restart() {
    let dir = temp_dir("reload");
    put_pair(&dir, 1);
    let tls = ws_tls_server(dir.join("cert.pem"), dir.join("key.pem")).unwrap();
    let o = WsServeOptions {
        tls: Some(tls),
        ..Default::default()
    };
    let (port, _rx) = ws_node(o, Duration::from_secs(10)).await;
    let first = dial_tls(port, "ca1.pem").await.unwrap();
    // a renewed certificate counts from the next handshake on (WS17)
    put_pair(&dir, 2);
    assert!(dial_tls(port, "ca2.pem").await.is_ok(), "new certificate");
    assert!(dial_tls(port, "ca1.pem").await.is_err(), "old certificate");
    // open connections stay
    assert_eq!(echo(&first, Value::Int(1)).await, Value::Int(1));
    // half written (only the certificate is new): the old pair stays (PLANUNG WSB11)
    std::fs::copy(testdata("leaf1.pem"), dir.join("cert.pem")).unwrap();
    assert!(
        dial_tls(port, "ca2.pem").await.is_ok(),
        "half written pair taken"
    );
    std::fs::copy(testdata("leaf1-key.pem"), dir.join("key.pem")).unwrap();
    assert!(
        dial_tls(port, "ca1.pem").await.is_ok(),
        "complete pair not taken"
    );
    let _ = std::fs::remove_dir_all(&dir);
}

// HTTP proxy for outgoing connections (SPEC 3.1, PLANUNG WS.7b)

/// CONNECT proxy on 127.0.0.1 that sends every target to 127.0.0.1 with the same port.
/// `mode` "ok" tunnels, "refuse" answers 403, "garbage" something else. The targets it was
/// asked for come through the receiver.
async fn test_proxy(mode: &'static str) -> (String, mpsc::UnboundedReceiver<String>) {
    let ln = TcpListener::bind("127.0.0.1:0").await.unwrap();
    let addr = ln.local_addr().unwrap().to_string();
    let (tx, rx) = mpsc::unbounded_channel();
    tokio::spawn(async move {
        while let Ok((mut c, _)) = ln.accept().await {
            let tx = tx.clone();
            tokio::spawn(async move {
                let Ok(h) = read_ws_head(&mut c).await else {
                    return;
                };
                let Some(target) = h
                    .line
                    .strip_prefix("CONNECT ")
                    .and_then(|r| r.strip_suffix(" HTTP/1.1"))
                else {
                    return;
                };
                let _ = tx.send(target.to_string());
                match mode {
                    "refuse" => {
                        let _ = c
                            .write_all(b"HTTP/1.1 403 Forbidden\r\nContent-Length: 0\r\n\r\n")
                            .await;
                        return;
                    }
                    "garbage" => {
                        let _ = c.write_all(b"SSH-2.0-nope\r\n\r\n").await;
                        return;
                    }
                    _ => {}
                }
                let port = target.rsplit_once(':').unwrap().1;
                let Ok(mut up) = TcpStream::connect(format!("127.0.0.1:{port}")).await else {
                    let _ = c.write_all(b"HTTP/1.1 502 Bad Gateway\r\n\r\n").await;
                    return;
                };
                let _ = c
                    .write_all(b"HTTP/1.1 200 Connection established\r\n\r\n")
                    .await;
                let _ = tokio::io::copy_bidirectional(&mut c, &mut up).await;
            });
        }
    });
    (addr, rx)
}

async fn echo_via(ma: &str, proxy: ProxySetting) -> Result<(), DialError> {
    let opts = DialOptions {
        proxy,
        ..Default::default()
    };
    let sc = connect_addrs_with(
        &[parse_multiaddr(ma).unwrap()],
        &hs(&S1, Some(server_id())),
        &hello(),
        &opts,
    )
    .await?;
    let c = serve_rpc(sc, None, RpcConfig::default());
    assert_eq!(
        echo(&c, Value::Text("via".into())).await,
        Value::Text("via".into())
    );
    close_rpc(&c);
    Ok(())
}

#[tokio::test(flavor = "multi_thread")]
async fn connect_through_an_http_proxy() {
    let (tx, _rx) = mpsc::unbounded_channel();
    let ln = TcpListener::bind("127.0.0.1:0").await.unwrap();
    let tcp = ln.local_addr().unwrap().port();
    tokio::spawn(serve_listener(
        ln,
        service(),
        node_cfg(TEST_LIMITS, Duration::from_secs(10), tx),
    ));
    let (ws, _rx2) = ws_node(WsServeOptions::default(), Duration::from_secs(10)).await;
    let (addr, mut seen) = test_proxy("ok").await;
    let via: ProxySetting = Some(Some(format!("http://{addr}")));
    echo_via(&format!("/dns4/node.test/tcp/{tcp}"), via.clone())
        .await
        .unwrap();
    assert_eq!(seen.recv().await.unwrap(), format!("node.test:{tcp}"));
    echo_via(&format!("/dns4/node.test/tcp/{ws}/ws"), via.clone())
        .await
        .unwrap();
    assert_eq!(seen.recv().await.unwrap(), format!("node.test:{ws}"));
    // loopback never goes through the proxy
    echo_via(&format!("/ip4/127.0.0.1/tcp/{tcp}"), via.clone())
        .await
        .unwrap();
    assert!(seen.try_recv().is_err(), "loopback over the proxy");
    // proxy false: node.test is not resolvable directly
    assert!(
        echo_via(&format!("/dns4/node.test/tcp/{tcp}"), Some(None))
            .await
            .is_err()
    );

    // TLS in the tunnel: name and certificate of node.test
    let tls = ws_tls_server(testdata("leaf3.pem"), testdata("leaf3-key.pem")).unwrap();
    let o = WsServeOptions {
        tls: Some(tls),
        ..Default::default()
    };
    let (wss, _rx3) = ws_node(o, Duration::from_secs(10)).await;
    let t =
        web_socket_target(&parse_multiaddr(&format!("/dns4/node.test/tcp/{wss}/tls/ws")).unwrap())
            .unwrap();
    let o = WsDialOptions {
        roots: Some(ca("ca3.pem")),
        proxy: via.clone(),
        ..Default::default()
    };
    let sc = connect_hello_with(|| dial_ws(&t, &o), &hs(&S1, Some(server_id())), &hello())
        .await
        .unwrap();
    let c = serve_rpc(sc, None, RpcConfig::default());
    assert_eq!(
        echo(&c, Value::Text("tls".into())).await,
        Value::Text("tls".into())
    );
    assert_eq!(seen.recv().await.unwrap(), format!("node.test:{wss}"));
}

#[tokio::test(flavor = "multi_thread")]
async fn proxy_refusal_is_a_clear_error() {
    for (mode, status) in [("refuse", 403), ("garbage", 0)] {
        let (addr, _seen) = test_proxy(mode).await;
        for ma in [
            "/dns4/node.test/tcp/1/ws",
            "/dns4/node.test/tcp/1/tls/ws",
            "/dns4/node.test/tcp/1",
        ] {
            let start = Instant::now();
            let e = echo_via(ma, Some(Some(format!("http://{addr}"))))
                .await
                .unwrap_err();
            assert_eq!(
                e,
                DialError::Transport(TransportError::Proxy(status)),
                "{mode} {ma}"
            );
            assert!(start.elapsed() < Duration::from_secs(2), "{mode} {ma}");
        }
    }
}
