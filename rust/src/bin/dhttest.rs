//! dhttest: Rust driver for the interop of the own DHT (SPEC 2.3, `interop/dht.ts`):
//!
//!   dhttest serve <node.json>
//!       runs the node, prints {"peer", "dhtPort"}; the end of stdin stops it
//!   dhttest ask <appKey> <n> <ip>:<port> <peer> [<peer>]...
//!       a server of the DHT on 127.0.0.1 (seed: 32 times the byte n) asks the node at this
//!       address: ping, store of its own entry (address /ip4/192.0.2.<n>/tcp/4100) twice and once
//!       with a changed seq, find_value of it, find_node of itself until the node has taken it
//!       into its table, then find_value and opening of the entry of each further peer. Prints
//!       one line, the same in all languages.
//!
//! Same in js/src/bin/dhttest.ts and go/cmd/dhttest.

use alligator::run::{RunOptions, run_node, stop_node};
use alligator::*;
use std::net::{IpAddr, Ipv4Addr, SocketAddr};
use std::sync::Arc;
use std::time::{Duration, SystemTime, UNIX_EPOCH};

type R<T> = Result<T, Box<dyn std::error::Error>>;

const DAY_MS: u64 = 86_400_000;

fn now_ms() -> u64 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map_or(0, |d| d.as_millis() as u64)
}

async fn serve(path: &str) -> R<()> {
    let n = run_node(path.as_ref(), RunOptions::default()).await?;
    let line = serde_json::json!({ "peer": n.peer, "dhtPort": n.dht_port.unwrap_or(0) });
    println!("{line}");
    tokio::task::spawn_blocking(|| std::io::copy(&mut std::io::stdin(), &mut std::io::sink()))
        .await??;
    stop_node(&n).await;
    Ok(())
}

struct Asking {
    s: Arc<DhtService>,
    k_net: Vec<u8>,
    to: DhtAddress,
}

async fn call(a: &Asking, q: DhtQuery) -> R<DhtReply> {
    Ok(dht_ask(&a.s, &a.to, q).await?.reply)
}

async fn find(a: &Asking, target: [u8; 32]) -> R<Option<DhtEntry>> {
    Ok(match call(a, DhtQuery::FindValue(target)).await? {
        DhtReply::Found(e) => Some(e),
        _ => None,
    })
}

/// The addresses in the entry of `peer`, or why there are none.
async fn read(a: &Asking, peer: &PeerId) -> R<String> {
    let at = now_ms();
    let today = (at / DAY_MS) as u32;
    for day in [today, today - 1] {
        let key = dht_blind_key(&a.k_net, peer, day)?;
        let Some(e) = find(a, dht_target(&key)).await? else {
            continue;
        };
        return Ok(match open_dht_entry(&e, &a.k_net, peer, day, at) {
            Err(why) => why.into(),
            Ok(record) => {
                let addrs = parse_address_record(&record)?.addrs;
                let texts: Result<Vec<String>, _> =
                    addrs.iter().map(|b| multiaddr_text(b)).collect();
                texts?.join("+")
            }
        });
    }
    Ok("none".into())
}

async fn ask(app_key: &str, n: u8, addr: &str, peer: &str, peers: &[String]) -> R<String> {
    let k_net = net_key(app_key);
    let identity = || create_identity(&[n; 32], Profile::Classic);
    let (id, server): (Identity, SocketAddr) = (identity()?, addr.parse()?);
    let local = IpAddr::V4(Ipv4Addr::LOCALHOST);
    let s = start_dht(DhtServiceOptions {
        ips: vec![local],
        ..dht_service_options(identity()?, k_net.clone())
    })?;
    let to = DhtAddress {
        ip: server.ip(),
        port: server.port(),
        peer_id: Some(parse_peer_id_text(peer)?),
    };
    let a = Asking { s, k_net, to };
    let mut out = Vec::new();

    let pong = call(&a, DhtQuery::Ping).await?;
    let want = DhtReply::Pong {
        observed: (local, a.s.port),
        tcp_port: Some(server.port()),
    };
    out.push(if pong == want {
        "ping=ok".into()
    } else {
        format!("ping={pong:?}")
    });

    let own = parse_multiaddr(&format!("/ip4/192.0.2.{n}/tcp/4100"))?;
    let mut nonce = [0u8; 12];
    getrandom::fill(&mut nonce)?;
    let now = now_ms();
    let day = (now / DAY_MS) as u32;
    let entry = create_dht_entry(&id, &a.k_net, &[own], 3600, now, day, &nonce)?;
    let mut forged = entry.clone();
    forged.seq += 1;
    let mut results = Vec::new();
    for e in [&entry, &entry, &forged] {
        if let DhtReply::Stored(r) = call(&a, DhtQuery::Store(e.clone())).await? {
            results.push(r);
        }
    }
    out.push(format!("store={}", results.join(",")));

    let same = find(&a, dht_target(&entry.blind_key)).await? == Some(entry);
    out.push(format!("value={}", if same { "same" } else { "wrong" }));

    let mut node = "missing";
    for _ in 0..30 {
        let target = dht_node_id(&a.k_net, &id.peer_id);
        let DhtReply::Nodes(list) = call(&a, DhtQuery::FindNode(target)).await? else {
            break;
        };
        match list.first() {
            Some(c) if c.peer_id == id.peer_id => {
                node = if c.port == a.s.port {
                    "self"
                } else {
                    "wrong port"
                };
                break;
            }
            _ => tokio::time::sleep(Duration::from_millis(100)).await,
        }
    }
    out.push(format!("node={node}"));

    let mut texts = Vec::new();
    for p in peers {
        texts.push(read(&a, &parse_peer_id_text(p)?).await?);
    }
    out.push(format!("read={}", texts.join(",")));
    out.push(format!("contacts={}", dht_status(&a.s).contacts));
    close_dht(&a.s);
    Ok(out.join(" "))
}

#[tokio::main]
async fn main() -> R<()> {
    let args: Vec<String> = std::env::args().skip(1).collect();
    match args.as_slice() {
        [mode, path] if mode == "serve" => serve(path).await,
        [mode, app_key, n, addr, peer, peers @ ..] if mode == "ask" => {
            println!("{}", ask(app_key, n.parse()?, addr, peer, peers).await?);
            Ok(())
        }
        _ => {
            eprintln!(
                "usage: dhttest serve <node.json> | ask <appKey> <n> <ip>:<port> <peer> [<peer>]..."
            );
            std::process::exit(2)
        }
    }
}
