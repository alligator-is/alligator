//! The Mainline DHT as client, in a small network on 127.0.0.1 (SPEC 2.5, PLANUNG DH21–DH24).
//! Same cases as js/src/mainline-run.test.ts and go/mainline_run_test.go; those with whole nodes
//! are in mainline_node.rs.

mod mainline_net;

use std::collections::HashSet;
use std::net::Ipv4Addr;
use std::path::PathBuf;
use std::sync::atomic::{AtomicU64, Ordering::SeqCst};
use std::sync::{Arc, Mutex};
use std::time::{Duration, Instant};

use alligator::*;
use mainline_net::*;
use tokio::net::UdpSocket;

const HOUR: u64 = 3_600_000;
const DAY: u64 = 24 * HOUR;
const AT: &str = "/ip4/203.0.113.7/tcp/4100";
const AT2: &str = "/ip4/203.0.113.7/tcp/4101";

#[derive(Default)]
struct With {
    addrs: Arc<Mutex<Vec<Vec<u8>>>>,
    /// A set clock must go on, or the requests per second never end.
    clock: Option<Clock>,
    now: Option<Clock>,
    cache: Option<PathBuf>,
    /// Another one than `TIMEOUT`.
    timeout: Option<Duration>,
    /// Others than `k_net()`.
    k_nets: Option<NetKeys>,
}

/// In the first hour of a day each search asks for yesterday too, in the last one the entry of
/// tomorrow goes out.
fn noon() -> u64 {
    u64::from(dht_day(unix_ms())) * 86_400_000 + 43_200_000
}

fn at(now: u64, w: With) -> With {
    With {
        now: Some(Arc::new(move || now)),
        ..w
    }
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
        timeout: w.timeout.or(Some(TIMEOUT)),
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
            k_nets: w.k_nets.unwrap_or_else(|| Arc::new(|| vec![k_net()])),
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
    let now = noon();
    let one = client(1, &net.bootstrap, at(now, publishes(&[AT])));
    one.published().await;
    let two = client(2, &net.bootstrap, at(now, With::default()));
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
    let now = noon();
    let one = client(1, &net.bootstrap, at(now, publishes(&[AT])));
    one.published().await;
    let two = client(2, &net.bootstrap, at(now, With::default()));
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
    let (now, id) = (noon(), id_of(1));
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
    let two = client(2, &net.bootstrap, at(now, With::default()));
    two.ready().await;
    let (all, found) = collect();
    assert_eq!(two.find(&k_net(), 1, Some(found)).await, [AT2]);
    let all = all.lock().unwrap();
    assert!(all.len() <= 2 && all.last().unwrap() == &[AT2], "{all:?}");
}

#[tokio::test]
async fn an_entry_goes_out_again_and_that_of_tomorrow_before_midnight() {
    let net = network(8).await;
    let today = unix_ms() / DAY;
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
    // The next time is set only after the last answer; a clock moved before that would put it off by an hour.
    sleep(300).await;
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

/// Before a switch of the network key the entry goes out under both, after it only under the new
/// one (2.6).
#[tokio::test]
async fn around_a_switch_of_the_network_key_the_entry_goes_out_under_the_right_ones() {
    let net = network(8).await;
    let next = net_key("two");
    let keys = Arc::new(Mutex::new(vec![k_net()]));
    let (now, ahead) = (noon(), Arc::new(AtomicU64::new(0)));
    let (of, later) = (keys.clone(), ahead.clone());
    let one = client(
        1,
        &net.bootstrap,
        With {
            now: Some(Arc::new(move || now + later.load(SeqCst))),
            k_nets: Some(Arc::new(move || of.lock().unwrap().clone())),
            ..publishes(&[AT])
        },
    );
    let two = client(2, &net.bootstrap, at(now, With::default()));
    one.published().await;
    two.ready().await;
    assert!(two.find(&next, 1, None).await.is_empty());
    *keys.lock().unwrap() = vec![k_net(), next.clone()];
    until("under both", || net.count("put") == 16).await;
    assert_eq!(two.find(&k_net(), 1, None).await, [AT]);
    assert_eq!(two.find(&next, 1, None).await, [AT]);
    assert_eq!(one.status().published, 8, "only what the active key says");
    *keys.lock().unwrap() = vec![next.clone()];
    sleep(300).await; // the run has dropped the old one
    assert_eq!((net.count("put"), one.status().published), (16, 8));
    let old = target_of(1, now / DAY);
    let new = mainline_target(&mainline_key(&next, &peer(1), (now / DAY) as u32).unwrap());
    let before = (net.seqs(&old), net.seqs(&new));
    ahead.store(3_700_000, SeqCst);
    until("an hour later", || net.count("put") == 24).await;
    sleep(300).await;
    assert_eq!(net.count("put"), 24);
    assert_eq!(net.seqs(&old), before.0);
    let newer = |s: Vec<i64>| s.len() == 8 && s.iter().min() > before.1.iter().max();
    assert!(newer(net.seqs(&new)));
}

#[tokio::test]
async fn after_a_restart_with_a_clock_that_is_behind_seq_still_grows() {
    let net = network(8).await;
    let day = unix_ms() / DAY;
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
    assert_eq!(load_mainline_cache(&cache, unix_ms()).len(), 8);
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

/// Whoever names another address, mainline.cache, node.json or an answer: nothing goes there. A
/// request would hold up the start until its time is over.
#[tokio::test]
async fn on_loopback_no_packet_goes_to_another_address() {
    const LONG: Duration = Duration::from_secs(4);
    let net = network(3).await;
    let far = Ipv4Addr::new(203, 0, 113, 9);
    let mut named = random::<20>().to_vec();
    named.extend([203, 0, 113, 9, 26, 225]);
    let lie: Lie = Arc::new(move |_, mut r| {
        if let Some(Bencode::Bytes(list)) = r.get_mut(b"nodes".as_slice()) {
            list.splice(0..0, named.iter().copied());
        }
        Out::Reply(r)
    });
    for f in net.nodes.lock().unwrap().iter_mut() {
        f.answer = Some(lie.clone());
    }
    let dir = temp_dir();
    let cache = dir.0.join(MAINLINE_CACHE_FILE);
    let old = DhtCached {
        peer_id: PeerId(random::<20>().to_vec()),
        ip: far.into(),
        port: 6881,
        seen: unix_ms(),
    };
    save_dht_cache(&cache, &[old]).unwrap();
    let w = With {
        cache: Some(cache),
        timeout: Some(LONG),
        ..publishes(&[AT])
    };
    let start = Instant::now();
    let bootstrap = [format!("{far}:6881"), net.bootstrap[0].clone()];
    let one = client(1, &bootstrap, w);
    until("published", || one.status().published == 3).await;
    assert!(start.elapsed() < LONG, "another address was asked");
}

/// No search, the status says why, and others go out again.
#[tokio::test]
async fn addresses_that_fit_into_no_entry() {
    let net = network(10).await;
    let part = format!("{}.", "x".repeat(60)).repeat(3);
    let long = |i| format!("/dns/{part}n{i}.example/tcp/443/tls/ws");
    let long: Vec<String> = (0..8).map(long).collect();
    let long: Vec<&str> = long.iter().map(String::as_str).collect();
    let own = peer(1);
    assert!(!mainline_fits(&own, &k_net(), &addrs(&long)));
    assert!(mainline_fits(&own, &k_net(), &addrs(&[AT, AT2])));
    let w = publishes(&long);
    let list = w.addrs.clone();
    let one = client(1, &net.bootstrap, w);
    one.ready().await;
    sleep(1000).await; // longer than the first waiting time of the schedule in this test
    assert_eq!(net.count("get"), 0);
    let s = one.status();
    assert_eq!((s.state, s.published, s.too_large), (DHT_READY, 0, true));
    *list.lock().unwrap() = addrs(&[AT]);
    one.published().await;
    assert!(!one.status().too_large);
}
