//! An accepted connection counts only from the first valid message of its peer on (SPEC 4, 5.2,
//! PLANUNG HS1), connections that send nothing keep nobody out (HS2), and every failed handshake
//! closes alike (HS3). Same cases in js/src/handshake-live.test.ts.

use std::net::SocketAddr;
use std::sync::atomic::{AtomicBool, AtomicUsize, Ordering::SeqCst};
use std::sync::{Arc, Mutex};
use std::time::{Duration, Instant};

use alligator::*;
use tokio::io::{AsyncReadExt, AsyncWriteExt};
use tokio::net::tcp::OwnedWriteHalf;
use tokio::net::{TcpListener, TcpStream};
use tokio::task::JoinHandle;

static S1: [u8; 32] = [1; 32];
static S2: [u8; 32] = [2; 32];

fn ms(n: u64) -> Duration {
    Duration::from_millis(n)
}

fn peer(seed: &[u8; 32], profile: Profile) -> &'static PeerId {
    Box::leak(Box::new(create_identity(seed, profile).unwrap().peer_id))
}

fn service() -> Arc<Service> {
    let echo = |c: Call| async move { Ok(c.args.into_iter().next().unwrap_or(Value::Null)) };
    create_service(vec![ServiceMethod {
        name: "echo".into(),
        id: 8,
        describe: None,
        handler: handler(echo),
    }])
    .unwrap()
}

struct Options {
    profile: Profile,
    limits: Limits,
    timeout: Duration,
    failure_delay: Duration,
    /// Is everybody excluded from now on?
    excluded: Arc<AtomicBool>,
}

fn options() -> Options {
    Options {
        profile: Profile::Classic,
        limits: Limits {
            handshake_rate: 1000,
            per_ip: 100,
            ..DEFAULT_LIMITS
        },
        timeout: ms(10_000),
        failure_delay: Duration::ZERO,
        excluded: Arc::default(),
    }
}

struct Node {
    profile: Profile,
    id: &'static PeerId,
    at: SocketAddr,
    ws: SocketAddr,
    pool: Pool,
    reported: Arc<Mutex<Vec<RpcConn>>>,
    log: Arc<Mutex<AuditLog>>,
}

/// A node with a TCP and a WebSocket listener, which count together.
async fn start(o: Options) -> Node {
    let id = peer(&S1, o.profile);
    let no_dial = dial_fn(|_| async { Err::<RpcConn, _>(std::io::Error::other("no dialing")) });
    let pool = new_pool(id.clone(), no_dial, None);
    let reported: Arc<Mutex<Vec<RpcConn>>> = Arc::default();
    let log = create_audit_log(AuditOptions::default(), now_ms()).unwrap();
    let log = Arc::new(Mutex::new(log));
    let (seen, p, l) = (reported.clone(), pool.clone(), log.clone());
    let keys = KeysNow {
        active: "test".into(),
        accept: vec!["test".into()],
        next: None,
    };
    let net = NetworkKeys {
        now: Arc::new(move || keys.clone()),
        excluded: Arc::new(move |_| o.excluded.load(SeqCst)),
        features: Arc::new(|| 0),
    };
    let node = start_node(
        service(),
        NodeConfig {
            handshake: HandshakeConfig {
                net: Some(Box::leak(Box::new(net))),
                keys: Some(Box::leak(Box::new(create_key_cache(0)))),
                ..config(&S1, o.profile, None)
            },
            accept: AcceptOptions {
                timeout: o.timeout,
                failure_delay: o.failure_delay,
            },
            hello: Hello::default(),
            limits: o.limits,
            rpc: Arc::new(move || RpcConfig {
                audit: Some(l.clone()),
                ..RpcConfig::default()
            }),
            on_conn: Some(Arc::new(move |c| {
                seen.lock().unwrap().push(c.clone());
                pool_add(&p, c);
            })),
        },
    );
    let tcp = TcpListener::bind("127.0.0.1:0").await.unwrap();
    let ws = TcpListener::bind("127.0.0.1:0").await.unwrap();
    let (at, ws_at) = (tcp.local_addr().unwrap(), ws.local_addr().unwrap());
    tokio::spawn(serve_listener_shared(tcp, node.clone()));
    tokio::spawn(serve_ws(ws, node, WsServeOptions::default()));
    Node {
        profile: o.profile,
        id,
        at,
        ws: ws_at,
        pool,
        reported,
        log,
    }
}

fn config(
    seed: &'static [u8; 32],
    profile: Profile,
    remote: Option<&'static PeerId>,
) -> HandshakeConfig<'static> {
    HandshakeConfig {
        profile,
        app_key: "test",
        seed,
        remote,
        ephemeral: None,
        keys: None,
        kem_random: None,
        net: None,
    }
}

impl Node {
    /// The settings of a peer that dials this node.
    fn dialer(&self) -> HandshakeConfig<'static> {
        HandshakeConfig {
            keys: Some(Box::leak(Box::new(create_key_cache(0)))),
            ..config(&S2, self.profile, Some(self.id))
        }
    }

    fn reported(&self) -> Vec<RpcConn> {
        self.reported.lock().unwrap().clone()
    }

    /// Kind, IP and detail of the entries in the audit log.
    fn logged(&self) -> Vec<(String, Option<String>, String)> {
        let entries = audit_entries(&self.log.lock().unwrap(), 0).into_iter();
        entries.map(|e| (e.kind, e.ip, e.detail)).collect()
    }
}

fn rejected(detail: &str) -> (String, Option<String>, String) {
    let ip = Some("127.0.0.1".to_string());
    ("rejected".into(), ip, detail.into())
}

async fn dial(at: SocketAddr, cfg: &HandshakeConfig<'_>) -> SecureConn {
    connect_hello(at, cfg, &Hello::default()).await.unwrap()
}

fn serve(sc: SecureConn) -> RpcConn {
    serve_rpc(sc, None, RpcConfig::default())
}

async fn echo(c: &RpcConn, n: i128) {
    let v = Value::Int(n);
    let answer = tokio::time::timeout(ms(5000), invoke(c, 8, vec![v.clone()])).await;
    assert_eq!(answer.expect("an answer"), Ok(v));
}

async fn say_something(sc: &mut SecureConn) {
    let pad = encode_frames(&[Frame::Pad(vec![])]).unwrap();
    send(sc, &pad).await.unwrap();
}

async fn until(what: &str, ok: impl Fn() -> bool) {
    let end = Instant::now() + ms(10_000);
    while !ok() {
        assert!(Instant::now() < end, "not reached: {what}");
        tokio::time::sleep(ms(5)).await;
    }
}

/// A socket that notes what comes in and when it is closed.
struct Raw {
    write: OwnedWriteHalf,
    got: Arc<AtomicUsize>,
    closed: JoinHandle<Duration>,
}

async fn raw(at: SocketAddr, bytes: &[u8]) -> Raw {
    let (mut read, mut write) = TcpStream::connect(at).await.unwrap().into_split();
    let start = Instant::now();
    let got = Arc::new(AtomicUsize::new(0));
    let n = got.clone();
    let closed = tokio::spawn(async move {
        let mut buf = [0u8; 4096];
        while let Ok(more @ 1..) = read.read(&mut buf).await {
            n.fetch_add(more, SeqCst);
        }
        start.elapsed()
    });
    write.write_all(bytes).await.unwrap();
    Raw { write, got, closed }
}

impl Raw {
    fn open(&self) -> bool {
        !self.closed.is_finished()
    }

    fn got(&self) -> usize {
        self.got.load(SeqCst)
    }

    /// After what time it was closed.
    async fn closed(&mut self) -> Duration {
        let closed = tokio::time::timeout(ms(10_000), &mut self.closed).await;
        closed.expect("not closed").unwrap()
    }
}

/// Message 1 of `cfg` as it goes over the line, written down by somebody without any key.
async fn first_message(cfg: &HandshakeConfig<'_>) -> Vec<u8> {
    let ln = TcpListener::bind("127.0.0.1:0").await.unwrap();
    let at = ln.local_addr().unwrap();
    let hello = Hello::default();
    let listen = async {
        let (mut s, _) = ln.accept().await.unwrap();
        read_frame(&mut s).await.unwrap()
    };
    let (m1, failed) = tokio::join!(listen, connect_hello(at, cfg, &hello));
    assert!(failed.is_err());
    [&(m1.len() as u16).to_be_bytes()[..], &m1].concat()
}

/// HS1: whoever sends the message 1 of somebody else again gets an answer and nothing more.
async fn a_message_1_sent_again_counts_for_nothing(profile: Profile) {
    let mut o = options();
    (o.profile, o.timeout) = (profile, ms(2500));
    // three replays and the real one: there is no room for one more
    (o.limits.per_peer, o.limits.total) = (1, 4);
    let n = start(o).await;
    let (victim, cfg) = (peer(&S2, profile), n.dialer());
    // once for real: in pq each side has the key of the other from then on
    let c = serve(dial(n.at, &cfg).await);
    echo(&c, 1).await;
    assert_eq!(n.reported().len(), 1);
    close_rpc(&c);
    rpc_done(&n.reported()[0]).await;
    let m1 = first_message(&cfg).await;
    tokio::time::sleep(ms(100)).await; // its place is given back a moment after its end

    let mut ghosts = vec![];
    for _ in 0..3 {
        ghosts.push(raw(n.at, &m1).await);
    }
    until("each one is answered: nobody can tell yet", || {
        ghosts.iter().all(|g| g.got() > 50)
    })
    .await;
    assert!(ghosts.iter().all(Raw::open));
    assert_eq!(n.reported().len(), 1);
    assert!(pool_conns(&n.pool, victim).is_empty() && pool_peek(&n.pool, victim).is_none());
    // the real one comes in, although only one connection per peer is allowed, and it is the one in
    // use
    let real = serve(dial(n.at, &cfg).await);
    echo(&real, 2).await;
    let reported = n.reported();
    assert_eq!(reported.len(), 2);
    assert!(Arc::ptr_eq(
        &pool_peek(&n.pool, victim).unwrap(),
        &reported[1]
    ));
    let full = raw(n.at, &[]).await.closed().await;
    assert!(full < ms(1000), "they still count for the connections");
    // after the time for a handshake they are gone
    for g in &mut ghosts {
        let after = g.closed().await;
        assert!(after >= ms(2400) && after < ms(4500), "{after:?}");
    }
    tokio::time::sleep(ms(50)).await;
    let mut idle = vec![];
    for _ in 0..3 {
        idle.push(raw(n.at, &[]).await);
    }
    tokio::time::sleep(ms(200)).await;
    assert!(idle.iter().all(Raw::open), "there is room again");
    assert_eq!(n.reported().len(), 2);
    assert_eq!(n.logged(), [rejected("total")]);
    echo(&real, 3).await;
}

#[tokio::test]
async fn classic_a_message_1_sent_again_counts_for_nothing() {
    a_message_1_sent_again_counts_for_nothing(Profile::Classic).await;
}

#[tokio::test]
async fn pq_a_message_1_sent_again_counts_for_nothing() {
    a_message_1_sent_again_counts_for_nothing(Profile::Pq).await;
}

#[tokio::test]
async fn who_dials_and_has_nothing_to_say_yet_stays_connected() {
    let mut o = options();
    o.timeout = ms(4000);
    let n = start(o).await;
    let c = serve(dial(n.at, &n.dialer()).await);
    tokio::time::sleep(ms(1000)).await;
    assert_eq!((sent_stats(&c).0, n.reported().len()), (0, 0));
    tokio::time::sleep(ms(2000)).await;
    assert_eq!((sent_stats(&c).0, n.reported().len()), (1, 1));
    tokio::time::sleep(ms(1500)).await;
    assert!(!rpc_closed(&c));
    echo(&c, 1).await;
}

#[tokio::test]
async fn the_first_message_has_no_time_of_its_own() {
    let mut o = options();
    o.timeout = ms(1500);
    let n = start(o).await;
    let m1 = first_message(&n.dialer()).await;
    let mut late = raw(n.at, &[]).await;
    tokio::time::sleep(ms(1000)).await;
    late.write.write_all(&m1).await.unwrap();
    let after = late.closed().await;
    assert!(late.got() > 50, "it was answered");
    assert!(after >= ms(1400) && after < ms(2300), "{after:?}");
}

#[tokio::test]
async fn an_invalid_first_message_closes_the_connection_and_nobody_hears_of_it() {
    let n = start(options()).await;
    for bad in [&[0u8, 0][..], &[&[0, 40][..], &[7; 40]].concat()] {
        let mut sc = dial(n.at, &n.dialer()).await;
        sc.stream.write_all(bad).await.unwrap();
        let end = tokio::time::timeout(ms(5000), recv(&mut sc)).await;
        assert!(end.expect("closed").is_err());
    }
    assert_eq!((n.reported().len(), n.logged()), (0, vec![]));
}

/// Between the HELLO and the first message the node may have excluded the peer (2.6).
#[tokio::test]
async fn a_peer_excluded_before_its_first_message_does_not_come_in() {
    let o = options();
    let excluded = o.excluded.clone();
    let n = start(o).await;
    let mut sc = dial(n.at, &n.dialer()).await;
    excluded.store(true, SeqCst);
    say_something(&mut sc).await;
    let end = tokio::time::timeout(ms(5000), recv(&mut sc)).await;
    assert!(end.expect("closed").is_err());
    assert_eq!((n.reported().len(), n.logged()), (0, vec![]));
    excluded.store(false, SeqCst);
    echo(&serve(dial(n.at, &n.dialer()).await), 1).await;
}

/// The limit per peer counts connections that have sent something: at the HELLO it is only looked at.
#[tokio::test]
async fn of_several_at_once_only_as_many_come_in_as_the_peer_may_have() {
    let mut o = options();
    o.limits.per_peer = 1;
    let n = start(o).await;
    let mut a = dial(n.at, &n.dialer()).await;
    let mut b = dial(n.at, &n.dialer()).await;
    say_something(&mut a).await;
    until("the first one is there", || n.reported().len() == 1).await;
    say_something(&mut b).await;
    let end = tokio::time::timeout(ms(5000), recv(&mut b)).await;
    assert!(end.expect("closed").is_err());
    assert_eq!(
        (n.reported().len(), n.logged()),
        (1, vec![rejected("peer")])
    );
    let more = connect_hello(n.at, &n.dialer(), &Hello::default()).await;
    assert_eq!(more.err(), Some(TransportError::Handshake), "not answered");
    assert_eq!(n.logged(), [rejected("peer"), rejected("peer")]);
    echo(&serve(a), 1).await;
}

/// HS2: a handshake takes a few round trips; what has been there longest most likely sends nothing.
#[tokio::test]
async fn connections_that_send_nothing_keep_nobody_out_the_oldest_handshake_makes_room() {
    let mut o = options();
    o.limits.handshakes = 8;
    let n = start(o).await;
    let mut idle = vec![];
    for _ in 0..8 {
        idle.push(raw(n.at, &[]).await);
    }
    tokio::time::sleep(ms(50)).await;
    assert!(idle.iter().all(Raw::open));
    assert_eq!(n.logged(), []);
    let c = serve(dial(n.at, &n.dialer()).await);
    echo(&c, 1).await;
    assert!(idle[0].closed().await < ms(5000), "the oldest one went");
    assert!(idle[1..].iter().all(Raw::open));
    assert_eq!(n.logged(), [rejected("handshakes")]);
    // a connection that is there is none of them
    for _ in 0..20 {
        idle.push(raw(n.at, &[]).await);
    }
    echo(&c, 2).await;
    for x in &mut idle[1..20] {
        x.closed().await;
    }
    assert!(idle[20..].iter().all(Raw::open));
    assert_eq!(n.logged(), vec![rejected("handshakes"); 20]);
}

/// HS2 for a handshake that has got its answer and waits for the first message, and for WebSocket
/// before and after the upgrade.
#[tokio::test]
async fn whoever_waits_for_the_first_message_or_the_upgrade_makes_room_too() {
    let mut o = options();
    o.limits.handshakes = 1;
    let n = start(o).await;
    let mut waits = dial(n.at, &n.dialer()).await;
    let mut before = raw(n.ws, &[]).await;
    let end = tokio::time::timeout(ms(5000), recv(&mut waits)).await;
    assert!(end.expect("closed").is_err());

    let url = format!("/ip4/127.0.0.1/tcp/{}/ws", n.ws.port());
    let target = web_socket_target(&parse_multiaddr(&url).unwrap()).unwrap();
    let ws = WsDialOptions::default();
    let (cfg, hello) = (n.dialer(), Hello::default());
    let mut after = connect_hello_with(|| dial_ws(&target, &ws), &cfg, &hello)
        .await
        .unwrap();
    assert!(before.closed().await < ms(5000));
    let last = raw(n.at, &[]).await;
    let end = tokio::time::timeout(ms(5000), recv(&mut after)).await;
    assert!(end.expect("closed").is_err());
    tokio::time::sleep(ms(50)).await;
    assert!(last.open());
    assert_eq!(n.reported().len(), 0);
    assert_eq!(n.logged(), vec![rejected("handshakes"); 3]);
}

#[tokio::test]
async fn every_failed_handshake_closes_after_a_random_time() {
    let mut o = options();
    (o.timeout, o.failure_delay) = (ms(300), ms(400));
    let n = start(o).await;
    let garbage = [&[0, 96][..], &[7; 96]].concat();
    for (what, bytes, from) in [
        ("length 0", &[0u8, 0][..], ms(0)),
        ("garbage", &garbage, ms(0)),
        ("nothing", &[], ms(290)),
    ] {
        let mut all = vec![];
        for _ in 0..12 {
            all.push(raw(n.at, bytes).await);
        }
        let mut times = vec![];
        for x in &mut all {
            times.push(x.closed().await);
        }
        let (min, max) = (times.iter().min().unwrap(), times.iter().max().unwrap());
        assert!(*min >= from && *max > from + ms(100), "{what}: {times:?}");
        assert!(*max < from + ms(1500), "{what}: {times:?}");
    }
}

#[tokio::test]
async fn what_comes_after_the_time_for_the_handshake_is_not_answered_any_more() {
    let mut o = options();
    (o.timeout, o.failure_delay) = (ms(100), ms(1000));
    let n = start(o).await;
    let m1 = first_message(&n.dialer()).await;
    let mut all = vec![];
    for _ in 0..6 {
        all.push(raw(n.at, &[]).await);
    }
    tokio::time::sleep(ms(150)).await;
    for x in all.iter_mut().filter(|x| x.open()) {
        let _ = x.write.write_all(&m1).await;
    }
    for x in &mut all {
        x.closed().await;
    }
    assert!(all.iter().all(|x| x.got() == 0));
}
