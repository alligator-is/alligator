//! A fast stream with `queue` may have as many items on the way as may wait (SPEC 5.7), where there are no
//! datagrams. Same tests as go/fast_window_test.go.

use alligator::callstate::STREAM_WINDOW;
use alligator::*;
use serde_json::json;
use std::sync::Arc;
use std::time::Duration;
use tokio::io::{AsyncReadExt, AsyncWriteExt};
use tokio::net::{TcpListener, TcpStream};
use tokio::sync::{Notify, mpsc};
use tokio::time::{Instant, sleep, sleep_until, timeout};

static RAW: [u8; 32] = [1; 32];
static CALLER: [u8; 32] = [32; 32];
static NODE: [u8; 32] = [30; 32];
static FAR: [u8; 32] = [31; 32];
const LONG: Duration = Duration::from_secs(20);

fn int(n: u64) -> Value {
    Value::Int(n.into())
}

fn number(v: &Value) -> u64 {
    match v {
        Value::Int(n) => *n as u64,
        _ => panic!("no number: {v:?}"),
    }
}

fn hs(own: &'static [u8; 32], remote: Option<&'static [u8; 32]>) -> HandshakeConfig<'static> {
    let id = |s: &[u8; 32]| {
        let id = create_identity(s, Profile::Classic).unwrap().peer_id;
        &*Box::leak(Box::new(id))
    };
    HandshakeConfig {
        profile: Profile::Classic,
        app_key: "test",
        seed: own,
        remote: remote.map(id),
        ephemeral: None,
        keys: None,
        kem_random: None,
        net: None,
    }
}

type OnConn = Arc<dyn Fn(RpcConn) + Send + Sync>;

fn config(own: &'static [u8; 32], on_conn: Option<OnConn>) -> NodeConfig {
    NodeConfig {
        handshake: hs(own, None),
        accept: AcceptOptions {
            timeout: Duration::from_secs(10),
            failure_delay: Duration::ZERO,
        },
        hello: Hello::default(),
        limits: DEFAULT_LIMITS,
        rpc: Arc::new(|| RpcConfig {
            max_inbound: ALL as usize, // no NOTIFY is one too many
            ..RpcConfig::default()
        }),
        on_conn,
    }
}

async fn serve(svc: Arc<Service>, on_conn: Option<OnConn>) -> String {
    let ln = TcpListener::bind("127.0.0.1:0").await.unwrap();
    let addr = ln.local_addr().unwrap().to_string();
    tokio::spawn(serve_listener(ln, svc, config(&NODE, on_conn)));
    addr
}

fn method(name: &str, id: u64, describe: serde_json::Value, handler: Handler) -> ServiceMethod {
    ServiceMethod {
        name: name.into(),
        id,
        describe: Some(json_value(&describe)),
        handler,
    }
}

fn queued(queue: u64) -> serde_json::Value {
    json!({"delivery": "fast", "queue": queue})
}

/// The other side written by hand.
async fn raw(addr: &str) -> SecureConn {
    let hs = hs(&RAW, Some(&NODE));
    connect_hello(addr, &hs, &Hello::default()).await.unwrap()
}

async fn say(sc: &mut SecureConn, frames: &[Frame]) {
    send(sc, &encode_frames(frames).unwrap()).await.unwrap();
}

/// Reads `n` frames, however they are bundled.
async fn hear(sc: &mut SecureConn, n: usize) -> Vec<Frame> {
    let mut all = vec![];
    while all.len() < n {
        let m = timeout(Duration::from_secs(5), recv(sc)).await;
        let m = m.unwrap_or_else(|_| panic!("nothing after {all:?}"));
        all.extend(decode_frames(&m.unwrap()).unwrap());
    }
    assert_eq!(all.len(), n, "{all:?}");
    all
}

fn call(id: u64, method: u64) -> Frame {
    let args = vec![];
    Frame::Call { id, method, args }
}

fn items(id: u64, n: u64) -> Vec<Frame> {
    let item = |i| Frame::Item { id, value: int(i) };
    (0..n).map(item).collect()
}

fn error(id: u64, code: u64) -> Frame {
    let message = None;
    Frame::Error { id, code, message }
}

/// The callee lets as many items come as may wait, and not one more.
#[tokio::test]
async fn window_of_the_input() {
    let stay = || {
        stream_handler(KIND_INPUT, |_: Call, _: Input, _: Output| {
            std::future::pending()
        })
    };
    let methods = vec![
        method("wide", 40, queued(20), stay()),
        method("usual", 41, queued(16), stay()),
        method("by 8", 42, queued(24), stay()),
    ];
    let addr = serve(create_service(methods).unwrap(), None).await;
    for (method, more) in [(40, vec![4]), (41, vec![]), (42, vec![4, 4])] {
        let mut sc = raw(&addr).await;
        say(&mut sc, &[call(1, method)]).await;
        let window = STREAM_WINDOW + more.iter().sum::<u64>();
        let first = hear(&mut sc, 1 + more.len()).await;
        let told = |f: &Frame| matches!(f, Frame::Notify { method, .. } if *method == METHOD_FAST);
        assert!(told(&first[0]), "{first:?}");
        let credits: Vec<_> = more
            .iter()
            .map(|n| Frame::Credit { id: 1, n: *n })
            .collect();
        assert_eq!(first[1..], credits);
        let mut frames = items(1, window);
        frames.push(call(3, 99));
        say(&mut sc, &frames).await;
        // all the items were fine
        assert_eq!(hear(&mut sc, 1).await, [error(3, CODE_NOT_FOUND)]);
        say(&mut sc, &items(1, 1)).await;
        assert_eq!(hear(&mut sc, 1).await, [error(1, CODE_BAD_REQUEST)]);
    }
}

/// The caller does so once it knows the queue from `$fast`: for calls that run already, and right after the CALL.
#[tokio::test]
async fn window_of_the_output() {
    let (conn, mut conns) = mpsc::unbounded_channel();
    let on_conn: OnConn = Arc::new(move |c| conn.send(c).unwrap());
    let addr = serve(create_service(vec![]).unwrap(), Some(on_conn)).await;
    let mut sc = raw(&addr).await;
    say(&mut sc, &[Frame::Pad(vec![])]).await; // now the other side may speak
    let c = conns.recv().await.unwrap();
    let open = |method| open_stream(&c, method, KIND_OUTPUT, vec![]);
    let credit = |id| Frame::Credit { id, n: 4 };
    let _first = open(40).await.unwrap();
    assert_eq!(hear(&mut sc, 1).await, [call(0, 40)]);
    let rule = |id, queue| Value::Array(vec![int(id), int(queue)]);
    let said = Frame::Notify {
        method: METHOD_FAST,
        args: vec![rule(40, 20), rule(41, 16)],
    };
    say(&mut sc, &[said.clone(), said]).await;
    assert_eq!(hear(&mut sc, 1).await, [credit(0)]);
    let wide = open(40).await.unwrap();
    assert_eq!(hear(&mut sc, 2).await, [call(2, 40), credit(2)]);
    let _usual = open(41).await.unwrap();
    let _more = open(40).await.unwrap();
    // nothing for the queue of 16, and nothing twice
    let want = [call(4, 41), call(6, 40), credit(6)];
    assert_eq!(hear(&mut sc, 3).await, want);
    say(&mut sc, &items(2, 20)).await;
    let end = Instant::now() + LONG;
    while stream_buffered(&wide) < 20 {
        assert!(Instant::now() < end, "not all items came in");
        sleep(Duration::from_millis(1)).await;
    }
    say(&mut sc, &items(2, 1)).await;
    assert_eq!(hear(&mut sc, 1).await, [error(2, CODE_BAD_REQUEST)]);
}

const DELAY: Duration = Duration::from_millis(50);
const EACH: u64 = 30;
const ALL: u64 = 1200;
const ENOUGH: usize = 1080;

/// Passes on everything to `addr`, each direction later by `DELAY`.
async fn slow_way(addr: String) -> String {
    let ln = TcpListener::bind("127.0.0.1:0").await.unwrap();
    let own = ln.local_addr().unwrap().to_string();
    tokio::spawn(async move {
        while let Ok((a, _)) = ln.accept().await {
            let b = TcpStream::connect(&addr).await.unwrap();
            a.set_nodelay(true).unwrap();
            b.set_nodelay(true).unwrap();
            let ((ar, aw), (br, bw)) = (a.into_split(), b.into_split());
            for (mut from, mut to) in [(ar, bw), (br, aw)] {
                let (way, mut parts) = mpsc::unbounded_channel::<(Instant, Vec<u8>)>();
                tokio::spawn(async move {
                    let mut b = vec![0; 16 << 10];
                    while let Ok(n @ 1..) = from.read(&mut b).await {
                        let _ = way.send((Instant::now() + DELAY, b[..n].to_vec()));
                    }
                });
                tokio::spawn(async move {
                    while let Some((due, b)) = parts.recv().await {
                        sleep_until(due).await;
                        if to.write_all(&b).await.is_err() {
                            return;
                        }
                    }
                });
            }
        }
    });
    own
}

/// `ALL` numbers, `EACH` every 50 ms.
async fn send_all<F: Future<Output = Result<(), CallError>>>(
    mut out: impl FnMut(Value) -> F,
) -> Result<(), CallError> {
    let start = Instant::now();
    for i in 0..ALL {
        if i % EACH == 0 {
            sleep_until(start + Duration::from_millis(i / EACH * 50)).await;
        }
        out(int(i)).await?;
    }
    Ok(())
}

/// How many come up to the last one, which always arrives.
async fn count(mut next: impl AsyncFnMut() -> Value) -> usize {
    let mut n = 0;
    loop {
        let v = timeout(LONG, next()).await;
        n += 1;
        if number(&v.unwrap_or_else(|_| panic!("the last is missing after {n}"))) == ALL - 1 {
            return n;
        }
    }
}

/// 600 items a second with 100 ms there and back are 60 on the way: with 16 only every fourth would arrive. A
/// stream has to bring as many as NOTIFY.
async fn on_a_slow_way(relay: bool) {
    let (item, mut got) = mpsc::unbounded_channel();
    let (note, mut notes) = mpsc::unbounded_channel();
    let out = |_: Call, _: Input, out: Output| async move {
        send_all(|v| output_send(&out, v)).await?;
        std::future::pending().await // what waits at the end would not go out
    };
    let take = move |_: Call, input: Input, _: Output| {
        let item = item.clone();
        async move {
            while let Some(v) = input_next(&input).await? {
                let _ = item.send(v);
            }
            Ok(Value::Null)
        }
    };
    let note = move |mut c: Call| {
        let _ = note.send(c.args.remove(0));
        async { Ok(Value::Null) }
    };
    let mut methods = relay_methods();
    methods.extend([
        method("out", 200, queued(256), stream_handler(KIND_OUTPUT, out)),
        method("in", 201, queued(256), stream_handler(KIND_INPUT, take)),
        method(
            "note",
            202,
            json!({"delivery": "fast"}),
            notify_handler(note),
        ),
    ]);
    let svc = create_service(methods).unwrap();
    let addr = serve(svc.clone(), None).await;
    let dial = async |addr: &str, own| {
        let hs = hs(own, Some(&NODE));
        let sc = connect_hello(addr, &hs, &Hello::default()).await.unwrap();
        serve_rpc(sc, None, RpcConfig::default())
    };
    let near = dial(&slow_way(addr.clone()).await, &CALLER).await;
    let mut c = near.clone();
    if relay {
        let reserved = Arc::new(Notify::new());
        let on_reserved = reserved.clone();
        relay_listen(
            dial(&addr, &FAR).await,
            start_node(svc, config(&FAR, None)),
            Some(Box::new(move || on_reserved.notify_one())),
        );
        reserved.notified().await;
        let hs = hs(&CALLER, Some(&FAR));
        let sc = relay_connect(&near, &hs, &Hello::default()).await.unwrap();
        c = serve_rpc(sc, None, RpcConfig::default());
    }
    // the first call brings $fast
    let out = open_stream_name(&c, "out", vec![]).await.unwrap();
    let input = open_stream_name(&c, "in", vec![]).await.unwrap();
    sleep(4 * DELAY).await;
    let (output, input, notify, a, b) = tokio::join!(
        count(async || stream_recv(&out).await.unwrap().unwrap()),
        count(async || got.recv().await.unwrap()),
        count(async || notes.recv().await.unwrap()),
        send_all(|v| stream_send(&input, v)),
        send_all(|v| async { notify_id(&c, 202, vec![v]).await }),
    );
    a.and(b).unwrap();
    println!("output {output}, input {input}, notify {notify}");
    for n in [output, input, notify] {
        assert!(
            n >= ENOUGH,
            "output {output}, input {input}, notify {notify} of {ALL}"
        );
    }
    close_rpc(&c);
    close_rpc(&near);
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn a_queue_on_a_slow_way() {
    on_a_slow_way(false).await;
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn a_queue_on_a_slow_way_through_a_relay() {
    on_a_slow_way(true).await;
}
