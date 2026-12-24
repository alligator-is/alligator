//! What the tests of the Mainline DHT share: a small network on 127.0.0.1, as far as a client sees
//! one. No test may reach the real network: every client has its own `bootstrap`.
#![allow(dead_code)] // no test file needs everything

use std::collections::BTreeMap;
use std::net::{IpAddr, Ipv4Addr};
use std::path::PathBuf;
use std::sync::{Arc, Mutex};
use std::time::{Duration, Instant, SystemTime, UNIX_EPOCH};

use alligator::*;
use tokio::net::UdpSocket;

pub const LOOP: IpAddr = IpAddr::V4(Ipv4Addr::LOCALHOST);
pub const TICK: Duration = Duration::from_millis(50);
pub const TIMEOUT: Duration = Duration::from_millis(300);

pub fn id_of(n: u8) -> Identity {
    create_identity(&[n; 32], Profile::Classic).unwrap()
}

pub fn peer(n: u8) -> PeerId {
    id_of(n).peer_id
}

pub fn k_net() -> Vec<u8> {
    net_key("test")
}

pub fn random<const N: usize>() -> [u8; N] {
    let mut b = [0u8; N];
    getrandom::fill(&mut b).unwrap();
    b
}

pub fn unix_ms() -> u64 {
    let d = SystemTime::now().duration_since(UNIX_EPOCH).unwrap();
    d.as_millis() as u64
}

pub async fn sleep(ms: u64) {
    tokio::time::sleep(Duration::from_millis(ms)).await;
}

pub async fn until(what: &str, ok: impl Fn() -> bool) {
    let end = Instant::now() + Duration::from_secs(20);
    while !ok() {
        assert!(Instant::now() < end, "not in time: {what}");
        sleep(20).await;
    }
}

pub fn addrs(list: &[&str]) -> Vec<Vec<u8>> {
    list.iter().map(|a| parse_multiaddr(a).unwrap()).collect()
}

pub fn texts(list: &[Vec<u8>]) -> Vec<String> {
    list.iter().map(|a| multiaddr_text(a).unwrap()).collect()
}

pub fn b(s: &str) -> Bencode {
    Bencode::Bytes(s.as_bytes().to_vec())
}

pub fn dict(list: Vec<(&str, Bencode)>) -> BencodeDict {
    let own = |(k, v): (&str, Bencode)| (k.as_bytes().to_vec(), v);
    list.into_iter().map(own).collect()
}

pub fn bytes(m: &BencodeDict, key: &str) -> Option<Vec<u8>> {
    match m.get(key.as_bytes()) {
        Some(Bencode::Bytes(b)) => Some(b.clone()),
        _ => None,
    }
}

pub fn int(m: &BencodeDict, key: &str) -> Option<i64> {
    match m.get(key.as_bytes()) {
        Some(Bencode::Int(n)) => Some(*n),
        _ => None,
    }
}

/// What a node of the network does with its answer to a question of this kind.
pub type Lie = Arc<dyn Fn(&str, BencodeDict) -> Out + Send + Sync>;

pub enum Out {
    Reply(BencodeDict),
    Raw(Vec<u8>),
    Nothing,
}

/// A node of the public network, as far as a client sees one; `answer` lets it lie or be silent.
pub struct Fake {
    pub id: [u8; 20],
    pub port: u16,
    pub items: BTreeMap<Vec<u8>, BencodeDict>,
    pub asked: Vec<(String, Vec<u8>, Option<i64>)>,
    pub answer: Option<Lie>,
}

pub struct Net {
    pub nodes: Arc<Mutex<Vec<Fake>>>,
    pub bootstrap: Vec<String>,
}

pub async fn network(n: usize) -> Net {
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

pub fn reply(nodes: &mut [Fake], me: usize, packet: &[u8]) -> Option<Vec<u8>> {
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
    pub fn seqs(&self, target: &[u8; 20]) -> Vec<i64> {
        let nodes = self.nodes.lock().unwrap();
        let items = nodes.iter().filter_map(|n| n.items.get(target.as_slice()));
        items.map(|x| int(x, "seq").unwrap()).collect()
    }

    pub fn count(&self, q: &str) -> usize {
        let nodes = self.nodes.lock().unwrap();
        let all = nodes.iter().flat_map(|n| &n.asked);
        all.filter(|a| q.is_empty() || a.0 == q).count()
    }

    pub fn all(&self, answer: Option<Lie>) {
        for n in self.nodes.lock().unwrap().iter_mut() {
            n.answer = answer.clone();
        }
    }
}

pub struct Dir(pub PathBuf);

impl Drop for Dir {
    fn drop(&mut self) {
        let _ = std::fs::remove_dir_all(&self.0);
    }
}

pub fn temp_dir() -> Dir {
    let name = format!("alg-mainline-{}", hex::encode(random::<8>()));
    let dir = Dir(std::env::temp_dir().join(name));
    std::fs::create_dir_all(&dir.0).unwrap();
    dir
}
