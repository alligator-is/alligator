//! The Mainline DHT as client, in a small network on 127.0.0.1 (SPEC 2.5, PLANUNG DH21–DH24).
//! Same cases as js/src/mainline-run.test.ts and go/mainline_run_test.go. No test may reach the
//! real network: every client here has its own `bootstrap`.

use std::collections::{BTreeMap, HashSet};
use std::net::{IpAddr, Ipv4Addr};
use std::path::PathBuf;
use std::sync::atomic::{AtomicU64, Ordering::SeqCst};
use std::sync::{Arc, Mutex};
use std::time::{Duration, Instant, SystemTime, UNIX_EPOCH};

use alligator::run::{RunOptions, RunningNode, close_node, node_call, node_connect, run_node};
use alligator::*;
use biscuit_auth::{Algorithm, Biscuit, PrivateKey};
use ed25519_dalek::SigningKey;
use serde_json::{Value as J, json};
use tokio::net::UdpSocket;

const LOOP: IpAddr = IpAddr::V4(Ipv4Addr::LOCALHOST);
const TICK: Duration = Duration::from_millis(50);
const TIMEOUT: Duration = Duration::from_millis(300);
const HOUR: u64 = 3_600_000;
const DAY: u64 = 24 * HOUR;
const AT: &str = "/ip4/203.0.113.7/tcp/4100";
const AT2: &str = "/ip4/203.0.113.7/tcp/4101";
const ROOT: [u8; 32] = [7; 32];

fn id_of(n: u8) -> Identity {
    create_identity(&[n; 32], Profile::Classic).unwrap()
}

fn peer(n: u8) -> PeerId {
    id_of(n).peer_id
}

fn k_net() -> Vec<u8> {
    net_key("test")
}

fn random<const N: usize>() -> [u8; N] {
    let mut b = [0u8; N];
    getrandom::fill(&mut b).unwrap();
    b
}

fn now_ms() -> u64 {
    let d = SystemTime::now().duration_since(UNIX_EPOCH).unwrap();
    d.as_millis() as u64
}

async fn sleep(ms: u64) {
    tokio::time::sleep(Duration::from_millis(ms)).await;
}

async fn until(what: &str, ok: impl Fn() -> bool) {
    let end = Instant::now() + Duration::from_secs(20);
    while !ok() {
        assert!(Instant::now() < end, "not in time: {what}");
        sleep(20).await;
    }
}

fn addrs(list: &[&str]) -> Vec<Vec<u8>> {
    list.iter().map(|a| parse_multiaddr(a).unwrap()).collect()
}

fn texts(list: &[Vec<u8>]) -> Vec<String> {
    list.iter().map(|a| multiaddr_text(a).unwrap()).collect()
}

fn b(s: &str) -> Bencode {
    Bencode::Bytes(s.as_bytes().to_vec())
}

fn dict(list: Vec<(&str, Bencode)>) -> BencodeDict {
    let own = |(k, v): (&str, Bencode)| (k.as_bytes().to_vec(), v);
    list.into_iter().map(own).collect()
}

fn bytes(m: &BencodeDict, key: &str) -> Option<Vec<u8>> {
    match m.get(key.as_bytes()) {
        Some(Bencode::Bytes(b)) => Some(b.clone()),
        _ => None,
    }
}

fn int(m: &BencodeDict, key: &str) -> Option<i64> {
    match m.get(key.as_bytes()) {
        Some(Bencode::Int(n)) => Some(*n),
        _ => None,
    }
}

/// What a node of the network does with its answer to a question of this kind.
type Lie = Arc<dyn Fn(&str, BencodeDict) -> Out + Send + Sync>;

enum Out {
    Reply(BencodeDict),
    Raw(Vec<u8>),
    Nothing,
}

/// A node of the public network, as far as a client sees one; `answer` lets it lie or be silent.
struct Fake {
    id: [u8; 20],
    port: u16,
    items: BTreeMap<Vec<u8>, BencodeDict>,
    asked: Vec<(String, Vec<u8>, Option<i64>)>,
    answer: Option<Lie>,
}

struct Net {
    nodes: Arc<Mutex<Vec<Fake>>>,
    bootstrap: Vec<String>,
}

async fn network(n: usize) -> Net {
    let nodes: Arc<Mutex<Vec<Fake>>> = Arc::default();
    let mut sockets = Vec::new();
    for _ in 0..n {
        let socket = UdpSocket::bind((LOOP, 0)).await.unwrap();
        nodes.lock().unwrap().push(Fake {
            id: random(),
            port: socket.local_addr().unwrap().port(),
            items: BTreeMap::new(),
            asked: Vec::new(),
            answer: None,
        });
        sockets.push(socket);
    }
    let bootstrap = vec![format!("127.0.0.1:{}", nodes.lock().unwrap()[0].port)];
    for (i, socket) in sockets.into_iter().enumerate() {
        let nodes = nodes.clone();
        tokio::spawn(async move {
            let mut buf = [0u8; 2000];
            loop {
                let Ok((n, from)) = socket.recv_from(&mut buf).await else {
                    continue;
                };
                let out = reply(&mut nodes.lock().unwrap(), i, &buf[..n]);
                if let Some(out) = out {
                    let _ = socket.send_to(&out, from).await;
                }
            }
        });
    }
    Net { nodes, bootstrap }
}

fn reply(nodes: &mut [Fake], me: usize, packet: &[u8]) -> Option<Vec<u8>> {
    let Bencode::Dict(m) = decode_bencode(packet)? else {
        return None;
    };
    let Some(Bencode::Dict(a)) = m.get(b"a".as_slice()) else {
        return None;
    };
    let q = String::from_utf8(bytes(&m, "q")?).ok()?;
    let t = Bencode::Bytes(bytes(&m, "t")?);
    let asked = (q.clone(), bytes(a, "id")?, int(&m, "ro"));
    nodes[me].asked.push(asked);
    let mut r = dict(vec![("id", Bencode::Bytes(nodes[me].id.to_vec()))]);
    if let Some(target) = bytes(a, "target") {
        let mut near: Vec<&Fake> = nodes.iter().collect();
        near.sort_by(|x, y| dht_compare_distance(&target, &x.id, &y.id));
        let mut list = Vec::new();
        for x in near.iter().take(8) {
            list.extend(x.id);
            list.extend([127, 0, 0, 1]);
            list.extend(x.port.to_be_bytes());
        }
        r.insert(b"nodes".to_vec(), Bencode::Bytes(list));
        if q == "get" {
            r.insert(b"token".to_vec(), b("token"));
            r.extend(nodes[me].items.get(&target).cloned().unwrap_or_default());
        }
    }
    if q == "put" {
        assert_eq!(a.get(b"token".as_slice()), Some(&b("token")));
        let key = mainline_target(&bytes(a, "k")?.try_into().ok()?).to_vec();
        let old = nodes[me].items.get(&key).and_then(|x| int(x, "seq"));
        if old.is_some_and(|old| Some(old) >= int(a, "seq")) {
            let e = Bencode::List(vec![Bencode::Int(302), b("old")]);
            let e = dict(vec![("e", e), ("t", t), ("y", b("e"))]);
            return Some(encode_bencode(&Bencode::Dict(e)));
        }
        let keep = ["k", "seq", "sig", "v"].map(|k| (k, a[k.as_bytes()].clone()));
        nodes[me].items.insert(key, dict(keep.to_vec()));
    }
    let out = match nodes[me].answer.clone() {
        Some(lie) => lie(&q, r),
        None => Out::Reply(r),
    };
    match out {
        Out::Nothing => None,
        Out::Raw(b) => Some(b),
        Out::Reply(r) => {
            let all = vec![("r", Bencode::Dict(r)), ("t", t), ("y", b("r"))];
            Some(encode_bencode(&Bencode::Dict(dict(all))))
        }
    }
}

impl Net {
    fn seqs(&self, target: &[u8; 20]) -> Vec<i64> {
        let nodes = self.nodes.lock().unwrap();
        let items = nodes.iter().filter_map(|n| n.items.get(target.as_slice()));
        items.map(|x| int(x, "seq").unwrap()).collect()
    }

    fn count(&self, q: &str) -> usize {
        let nodes = self.nodes.lock().unwrap();
        let all = nodes.iter().flat_map(|n| &n.asked);
        all.filter(|a| q.is_empty() || a.0 == q).count()
    }

    fn all(&self, answer: Option<Lie>) {
        for n in self.nodes.lock().unwrap().iter_mut() {
            n.answer = answer.clone();
        }
    }
}

#[derive(Default)]
struct With {
    addrs: Arc<Mutex<Vec<Vec<u8>>>>,
    /// A set clock must go on, or the requests per second never end.
    clock: Option<Clock>,
    now: Option<Clock>,
    cache: Option<PathBuf>,
}

fn publishes(list: &[&str]) -> With {
    With {
        addrs: Arc::new(Mutex::new(addrs(list))),
        ..Default::default()
    }
}

/// A client with its loop; it ends with the test.
struct Client(Arc<MainlineRun>);

impl Drop for Client {
    fn drop(&mut self) {
        close_mainline_run(&self.0);
    }
}

impl Client {
    fn status(&self) -> MainlineRunStatus {
        mainline_run_status(&self.0)
    }

    async fn ready(&self) {
        until("ready", || self.status().state == DHT_READY).await;
    }

    async fn published(&self) {
        until("published", || self.status().published == 8).await;
    }

    async fn find(&self, k_net: &[u8], who: u8, found: Option<MainlineFound>) -> Vec<String> {
        let r = mainline_lookup(&self.0.service, k_net, &peer(who), found).await;
        texts(&r.unwrap_or_default())
    }
}

fn client(n: u8, bootstrap: &[String], w: With) -> Client {
    let service = start_mainline(MainlineServiceOptions {
        ips: vec![LOOP],
        timeout: Some(TIMEOUT),
        now: w.now,
        clock: w.clock,
        ..Default::default()
    })
    .unwrap();
    let own = w.addrs;
    Client(start_mainline_run(
        service,
        MainlineRunOptions {
            identity: id_of(n),
            k_net: k_net(),
            addrs: Arc::new(move || own.lock().unwrap().clone()),
            bootstrap: bootstrap.to_vec(),
            cache: w.cache,
            tick: Some(TICK),
            random: Arc::new(|| 0.5),
        },
    ))
}

fn target_of(n: u8, day: u64) -> [u8; 20] {
    mainline_target(&mainline_key(&k_net(), &peer(n), day as u32).unwrap())
}

/// Collects what a lookup passes on.
fn collect() -> (Arc<Mutex<Vec<Vec<String>>>>, MainlineFound) {
    let all: Arc<Mutex<Vec<Vec<String>>>> = Arc::default();
    let of = all.clone();
    (
        all,
        Arc::new(move |a: &[Vec<u8>]| of.lock().unwrap().push(texts(a))),
    )
}

#[tokio::test]
async fn one_publishes_another_finds_it_only_with_the_peer_id() {
    let net = network(12).await;
    let one = client(1, &net.bootstrap, publishes(&[AT]));
    one.published().await;
    let two = client(2, &net.bootstrap, With::default());
    two.ready().await;
    assert_eq!(two.find(&k_net(), 1, None).await, [AT]);
    assert!(two.find(&k_net(), 3, None).await.is_empty());
    assert!(two.find(&net_key("another"), 1, None).await.is_empty());
    assert_eq!(two.status().published, 0, "without an address nothing");
    let nodes = net.nodes.lock().unwrap();
    let asked: Vec<_> = nodes.iter().flat_map(|n| &n.asked).collect();
    let ro = asked.iter().all(|a| a.2 == Some(1));
    assert!(ro, "every request says that the node only asks");
    let gets = asked.iter().filter(|a| a.0 == "get").map(|a| &a.1);
    let ids: HashSet<&Vec<u8>> = gets.collect();
    assert_eq!(ids.len(), 4, "another ID for every search");
}

#[tokio::test]
async fn nodes_that_lie_change_nothing() {
    let net = network(12).await;
    let now = now_ms();
    let one = client(1, &net.bootstrap, publishes(&[AT]));
    one.published().await;
    let two = client(2, &net.bootstrap, With::default());
    two.ready().await;
    let elsewhere = addrs(&["/ip4/198.51.100.1/tcp/1"]);
    let (seq, day) = (now * 1000 + 1, dht_day(now));
    let other = create_mainline_entry(&id_of(9), &k_net(), &elsewhere, seq, day, &[0; 12]).unwrap();
    let set = |k: &'static str, v: Vec<u8>| -> Lie {
        Arc::new(move |_, mut r| {
            r.insert(k.as_bytes().to_vec(), Bencode::Bytes(v.clone()));
            Out::Reply(r)
        })
    };
    let lies: Vec<Lie> = vec![
        set("sig", vec![0; 64]),
        Arc::new(|_, mut r| {
            let later = int(&r, "seq").unwrap() + 5; // later than signed
            r.insert(b"seq".to_vec(), Bencode::Int(later));
            Out::Reply(r)
        }),
        Arc::new(move |_, mut r| {
            r.extend(dict(vec![
                ("k", Bencode::Bytes(other.k.to_vec())),
                ("seq", Bencode::Int(other.seq as i64)),
                ("sig", Bencode::Bytes(other.sig.to_vec())),
                ("v", Bencode::Bytes(other.v.clone())),
            ]));
            Out::Reply(r)
        }),
        set("id", vec![0; 20]),
        set("nodes", vec![0; 27]),
        Arc::new(|_, _| Out::Raw(vec![b'l'; 20_000])),
        Arc::new(|_, _| Out::Nothing),
    ];
    {
        let mut nodes = net.nodes.lock().unwrap();
        let holders: Vec<&mut Fake> = nodes.iter_mut().filter(|n| !n.items.is_empty()).collect();
        assert_eq!(holders.len(), 8);
        for (n, lie) in holders.into_iter().zip(lies) {
            n.answer = Some(Arc::new(move |q, r| match q {
                "get" => lie(q, r),
                _ => Out::Reply(r),
            }));
        }
    }
    let (all, found) = collect();
    let got = two.find(&k_net(), 1, Some(found)).await;
    assert_eq!(got, [AT], "one honest one of eight is enough");
    assert_eq!(*all.lock().unwrap(), [[AT]]);
}

#[tokio::test]
async fn the_later_entry_wins_and_each_better_one_is_passed_on() {
    let net = network(8).await;
    let (now, id) = (now_ms(), id_of(1));
    let day = dht_day(now);
    for (i, n) in net.nodes.lock().unwrap().iter_mut().enumerate() {
        let (at, more) = if i == 5 { (AT2, 1) } else { (AT, 0) };
        let seq = now * 1000 + more;
        let e = create_mainline_entry(&id, &k_net(), &addrs(&[at]), seq, day, &[0; 12]).unwrap();
        let item = dict(vec![
            ("k", Bencode::Bytes(e.k.to_vec())),
            ("seq", Bencode::Int(e.seq as i64)),
            ("sig", Bencode::Bytes(e.sig.to_vec())),
            ("v", Bencode::Bytes(e.v)),
        ]);
        n.items.insert(mainline_target(&e.k).to_vec(), item);
    }
    let two = client(2, &net.bootstrap, With::default());
    two.ready().await;
    let (all, found) = collect();
    assert_eq!(two.find(&k_net(), 1, Some(found)).await, [AT2]);
    let all = all.lock().unwrap();
    assert!(all.len() <= 2 && all.last().unwrap() == &[AT2], "{all:?}");
}

#[tokio::test]
async fn an_entry_goes_out_again_and_that_of_tomorrow_before_midnight() {
    let net = network(8).await;
    let today = now_ms() / DAY;
    let midnight = (today + 1) * DAY;
    let begin = midnight - 3 * HOUR;
    let (real, ahead) = (Instant::now(), Arc::new(AtomicU64::new(0)));
    let of = ahead.clone();
    let passed: Clock = Arc::new(move || real.elapsed().as_millis() as u64 + of.load(SeqCst));
    let (clock, own) = (passed.clone(), publishes(&[AT]));
    let list = own.addrs.clone();
    let _one = client(
        1,
        &net.bootstrap,
        With {
            now: Some(Arc::new(move || begin + passed())),
            clock: Some(clock),
            ..own
        },
    );
    let (target, tomorrow) = (target_of(1, today), target_of(1, today + 1));
    let newer = |than: i64| {
        let s = net.seqs(&target);
        s.len() == 8 && s.iter().all(|x| *x > than)
    };
    let last = || net.seqs(&target).into_iter().max().unwrap();
    until("published", || newer(0)).await;
    let first = last();
    sleep(200).await;
    assert_eq!(last(), first, "nothing before it is due");
    *list.lock().unwrap() = addrs(&[AT, AT2]);
    until("new addresses", || newer(first)).await;
    let second = last();
    ahead.store(HOUR, SeqCst);
    until("an hour later", || newer(second)).await;
    assert!(net.seqs(&tomorrow).is_empty());
    ahead.store(midnight - begin - 600_000, SeqCst);
    sleep(300).await; // the time for tomorrow is drawn
    assert!(net.seqs(&tomorrow).is_empty());
    ahead.store(midnight - begin - 200_000, SeqCst);
    until("tomorrow", || net.seqs(&tomorrow).len() == 8).await;
    let two = client(
        2,
        &net.bootstrap,
        With {
            now: Some(Arc::new(move || midnight + 1000)),
            ..Default::default()
        },
    );
    two.ready().await;
    assert_eq!(two.find(&k_net(), 1, None).await, [AT, AT2]);
}

#[tokio::test]
async fn after_a_restart_with_a_clock_that_is_behind_seq_still_grows() {
    let net = network(8).await;
    let day = now_ms() / DAY;
    let now = day * DAY + 12 * HOUR;
    let one = client(
        1,
        &net.bootstrap,
        With {
            now: Some(Arc::new(move || now)),
            ..publishes(&[AT])
        },
    );
    one.published().await;
    drop(one);
    let two = client(
        1,
        &net.bootstrap,
        With {
            now: Some(Arc::new(move || now - 60_000)),
            ..publishes(&[AT2])
        },
    );
    two.published().await;
    assert_eq!(net.seqs(&target_of(1, day)), [now as i64 * 1000 + 1; 8]);
}

#[tokio::test]
async fn without_answers_the_node_is_alone_and_comes_back() {
    let dir = temp_dir();
    let cache = dir.0.join(MAINLINE_CACHE_FILE);
    let net = network(8).await;
    let (real, ahead) = (Instant::now(), Arc::new(AtomicU64::new(0)));
    let of = ahead.clone();
    let clock: Clock = Arc::new(move || real.elapsed().as_millis() as u64 + of.load(SeqCst));
    let one = client(
        1,
        &net.bootstrap,
        With {
            clock: Some(clock),
            cache: Some(cache.clone()),
            ..publishes(&[AT])
        },
    );
    one.published().await;
    net.all(Some(Arc::new(|_, _| Out::Nothing)));
    assert!(one.find(&k_net(), 3, None).await.is_empty());
    until("alone", || one.status().state == DHT_ALONE).await;
    assert_eq!(one.status().contacts, 0);
    sleep(1000).await; // the attempt with the start contacts is over
    let before = net.count("");
    sleep(300).await;
    assert_eq!(net.count(""), before, "it waits");
    net.all(None);
    ahead.store(5000, SeqCst);
    one.ready().await;
    drop(one);
    assert_eq!(load_mainline_cache(&cache, now_ms()).len(), 8);
    let with_cache = || With {
        cache: Some(cache.clone()),
        ..Default::default()
    };
    let two = client(2, &[], with_cache());
    two.ready().await;
    drop(two);
    std::fs::write(&cache, "broken").unwrap();
    // a name is not looked up while the socket is on loopback
    let three = client(2, &["does-not-exist.example.org:1".into()], with_cache());
    until("alone", || three.status().state == DHT_ALONE).await;
}

#[tokio::test]
async fn an_answer_counts_only_from_the_address_that_was_asked() {
    let s = start_mainline(MainlineServiceOptions {
        ips: vec![LOOP],
        timeout: Some(TIMEOUT),
        ..Default::default()
    })
    .unwrap();
    let node = UdpSocket::bind((LOOP, 0)).await.unwrap();
    let stranger = UdpSocket::bind((LOOP, 0)).await.unwrap();
    let port = node.local_addr().unwrap().port();
    let ask = async |from: &UdpSocket, change: u8, id: Option<[u8; 20]>| {
        let to = MainlineAddress {
            ip: Ipv4Addr::LOCALHOST,
            port,
            id,
        };
        let shown = mainline_random_id();
        let answer = async {
            let mut buf = [0u8; 2000];
            let (n, _) = node.recv_from(&mut buf).await.unwrap();
            let Some(Bencode::Dict(m)) = decode_bencode(&buf[..n]) else {
                panic!("not a question");
            };
            let mut t = bytes(&m, "t").unwrap();
            t[0] ^= change;
            let r = dict(vec![("id", Bencode::Bytes(vec![7; 20]))]);
            let all = vec![
                ("r", Bencode::Dict(r)),
                ("t", Bencode::Bytes(t)),
                ("y", b("r")),
            ];
            let out = encode_bencode(&Bencode::Dict(dict(all)));
            from.send_to(&out, (LOOP, s.port)).await.unwrap();
        };
        let q = MainlineQuery::Ping;
        tokio::join!(mainline_ask(&s, &to, &shown, &q), answer).0
    };
    assert_eq!(ask(&stranger, 0, None).await, None, "from another port");
    assert_eq!(ask(&node, 1, None).await, None, "another transaction ID");
    let other = ask(&node, 0, Some([8; 20])).await;
    assert_eq!(other, None, "another node than meant");
    assert_eq!(ask(&node, 0, Some([7; 20])).await.unwrap().id, [7; 20]);
    close_mainline(&s);
}

struct Dir(PathBuf);

impl Drop for Dir {
    fn drop(&mut self) {
        let _ = std::fs::remove_dir_all(&self.0);
    }
}

fn temp_dir() -> Dir {
    let name = format!("alg-mainline-{}", hex::encode(random::<8>()));
    let dir = Dir(std::env::temp_dir().join(name));
    std::fs::create_dir_all(&dir.0).unwrap();
    dir
}

/// A TCP port on 127.0.0.1 that is free.
fn free_port() -> u16 {
    let l = std::net::TcpListener::bind((LOOP, 0)).unwrap();
    l.local_addr().unwrap().port()
}

struct Node {
    n: RunningNode,
    at: String,
    dir: Dir,
}

impl Drop for Node {
    fn drop(&mut self) {
        close_node(&self.n);
    }
}

/// A running node on 127.0.0.1 that publishes its address; everybody has the right for "echo".
async fn try_node(n: u8, extra: J) -> Result<Node, String> {
    let dir = temp_dir();
    let path = dir.0.join("node.json");
    let key = PrivateKey::from_bytes(&ROOT, Algorithm::Ed25519).unwrap();
    let holder = hex::encode(&peer(n).0);
    let code = format!("holder(hex:{holder}); right(\"echo\"); right_prefix(\"admin.\");");
    let token = Biscuit::builder().code(code.as_str()).unwrap();
    let token = TokenBundle {
        token: token.build(&key).unwrap().to_vec().unwrap(),
        seal: None,
        root_pq_key: None,
    };
    save_held(&held_dir(&path), &token).unwrap();
    std::fs::write(dir.0.join("node.seed"), hex::encode([n; 32]) + "\n").unwrap();
    let mut root = vec![0xed, 0x01];
    root.extend(SigningKey::from_bytes(&ROOT).verifying_key().as_bytes());
    let at = format!("/ip4/127.0.0.1/tcp/{}", free_port());
    let mut cfg = json!({ "v": 1, "seed": "node.seed", "appKey": "test", "profile": "classic",
        "listen": [at], "announce": [at], "mdns": false, "local": false, "adminRemote": true,
        "roots": [root_id_text(&root)], "connect": { "lookup": false },
        "limits": { "datalogTimeMs": 1000 } });
    for (k, v) in extra.as_object().unwrap() {
        cfg[k] = v.clone();
    }
    std::fs::write(&path, cfg.to_string()).unwrap();
    let echo = ServiceMethod {
        name: "echo".into(),
        id: 8,
        describe: None,
        handler: handler(
            |c: Call| async move { Ok(c.args.into_iter().next().unwrap_or(Value::Null)) },
        ),
    };
    let opts = RunOptions {
        methods: vec![echo],
        dial_loopback: true,
        mainline_test: MainlineTest {
            tick: Some(TICK),
            timeout: Some(TIMEOUT),
            clock: None,
        },
        ..Default::default()
    };
    let n = run_node(&path, opts).await?;
    Ok(Node { n, at, dir })
}

async fn node(n: u8, extra: J) -> Node {
    try_node(n, extra).await.unwrap()
}

fn status(n: &Node) -> MainlineStatus {
    node_mainline_status(&n.n).unwrap()
}

async fn call(from: &Node, to: &Node, name: &str, args: Vec<Value>) -> Value {
    let r = node_call(&from.n, &to.n.peer_id, name, args, &Default::default()).await;
    r.unwrap()
}

fn field(v: &Value, name: &str) -> Value {
    let Value::Map(m) = v else {
        panic!("not a map: {v:?}")
    };
    let of = m.iter().find(|(k, _)| *k == Value::Text(name.into()));
    of.unwrap().1.clone()
}

#[tokio::test]
async fn nodes_connect_only_with_the_peer_id_and_off_means_off() {
    let net = network(10).await;
    let mainline = json!({ "bootstrap": net.bootstrap });
    let one = node(1, json!({ "mainline": mainline })).await;
    let two = node(2, json!({ "mainline": mainline, "announce": [] })).await;
    until("one is published", || status(&one).run.published == 8).await;
    until("two is ready", || status(&two).run.state == DHT_READY).await;
    let who = &one.n.peer_id;
    let found = node_mainline_lookup(&two.n, who).await.unwrap().unwrap();
    assert_eq!(texts(&found), [one.at.as_str()]);
    let hello = Value::Text("hello".into());
    assert_eq!(call(&two, &one, "echo", vec![hello.clone()]).await, hello);
    let s = field(&call(&two, &one, "admin.status", vec![]).await, "mainline");
    assert_eq!(field(&s, "state"), Value::Text("ready".into()));
    assert_eq!(field(&s, "published"), Value::Int(8));
    assert_eq!(field(&s, "weak-key"), Value::Bool(true));
    assert!(matches!(field(&s, "contacts"), Value::Int(n) if n > 0));
    let c = field(
        &call(&two, &one, "admin.config.get", vec![]).await,
        "mainline",
    );
    let boot = Value::Array(vec![Value::Text(net.bootstrap[0].clone())]);
    assert_eq!(field(&c, "on"), Value::Bool(true));
    assert_eq!(field(&c, "bootstrap"), boot);
    assert_eq!(field(&c, "port"), Value::Null);

    let off = node(3, json!({})).await;
    assert!(node_mainline_status(&off.n).is_none());
    assert!(!off.n.discovery.contains(&"mainline".into()));
    assert!(one.n.discovery.contains(&"mainline".into()));
    assert!(node_mainline_lookup(&off.n, who).await.is_err());
    let connect = json!({ "lookup": false, "pkarr": false });
    let quiet = json!({ "mainline": mainline, "announce": [], "connect": connect });
    let quiet = node(4, quiet).await;
    until("ready", || status(&quiet).run.state == DHT_READY).await;
    let before = net.count("get");
    let o = ConnectOptions::default();
    assert!(node_connect(&off.n, who, &o).await.is_err());
    let r = node_connect(&quiet.n, who, &o).await;
    assert!(r.is_err(), "connect.pkarr counts for Mainline too");
    assert_eq!(net.count("get"), before);
    [&off, &one].iter().for_each(|n| close_node(&n.n));
    let cached = |n: &Node| n.dir.0.join(MAINLINE_CACHE_FILE).exists();
    assert_eq!((cached(&one), cached(&off)), (true, false));
}

#[tokio::test]
async fn nobody_there_and_the_node_runs_as_usual() {
    let silent = UdpSocket::bind((LOOP, 0)).await.unwrap();
    let port = silent.local_addr().unwrap().port();
    let bootstrap = [
        format!("127.0.0.1:{port}"),
        "does-not-exist.example.org:1".into(),
    ];
    let one = node(1, json!({ "mainline": { "bootstrap": bootstrap } })).await;
    until("alone", || status(&one).run.state == DHT_ALONE).await;
    let two = node(2, json!({})).await;
    let o = ConnectOptions {
        addrs: addrs(&[&one.at]),
        ..Default::default()
    };
    node_connect(&two.n, &one.n.peer_id, &o).await.unwrap();
    let v = call(&two, &one, "echo", vec![Value::Int(1)]).await;
    assert_eq!(v, Value::Int(1));
    let taken = json!({ "mainline": { "bootstrap": [], "port": port } });
    let e = try_node(3, taken).await.err().unwrap();
    assert!(e.contains("is not available"), "{e}");
}

#[test]
fn test_drivers_never_start_with_a_public_start_contact() {
    let dir = temp_dir();
    let path = dir.0.join("node.json");
    for (mainline, ok) in [
        (json!(true), false),
        (json!({}), false),
        (json!({"port": 1}), false),
        (
            json!({"bootstrap": ["127.0.0.1:1", MAINLINE_BOOTSTRAP[2]]}),
            false,
        ),
        (json!(false), true),
        (json!({"bootstrap": []}), true),
        (json!({"bootstrap": ["127.0.0.1:1"]}), true),
    ] {
        // without the seed: the node creates it when it starts
        let config = json!({"v": 1, "seed": "node.seed", "appKey": "test", "mainline": mainline});
        std::fs::write(&path, config.to_string()).unwrap();
        assert_eq!(mainline_test_only(&path).is_ok(), ok, "{mainline}");
    }
}
