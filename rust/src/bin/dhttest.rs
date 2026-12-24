//! dhttest: Rust driver for the interop of the own DHT (SPEC 2.3, 2.4, `interop/dht.ts`):
//!
//!   dhttest serve <node.json>
//!       runs the node (dials loopback, looks every 100 ms what the DHT has to do), prints
//!       {"peer", "dhtPort"} and one line for each line of stdin, whose end stops it:
//!         lookup <peer>   the addresses found in the DHT, joined by "+", or "none"
//!         call <peer> [<method>]
//!                         node.dht.info of the peer, connected only with its peer ID
//!         status          state, contacts, entries for others and servers with the own entry,
//!                         with "verify" also the verified contacts
//!         revoke <peer> <hex>
//!                         passes a signed revocation on to the peer (admin.revocations.put)
//!         mlookup <peer>  the addresses found in the Mainline DHT (2.5), or "none"
//!         mstatus         its state, contacts and nodes with the own entry
//!         clock <ms>      shifts the clock of the node to this many ms from the real time
//!         later <ms>      the same, and its waiting times are over so much earlier (only forward)
//!       It does not start with the public start contacts of the Mainline DHT.
//!   dhttest ask <appKey> <n> <ip>:<port> <peer> [<peer>]...
//!       a server of the DHT on 127.0.0.1 (seed: 32 times the byte n) asks the node at this
//!       address: ping, store of its own entry (address /ip4/192.0.2.<n>/tcp/4100) twice and once
//!       with a changed seq, find_value of it, find_node of itself until the node has taken it
//!       into its table, then find_value and opening of the entry of each further peer. Prints
//!       one line, the same in all languages.
//!   dhttest find <appKey> <paths> <peer> <ip>:<port> [<ip>:<port>]...
//!       a client of the DHT that knows only the servers at these addresses and searches on so
//!       many separate paths; prints the addresses in the entry of the peer, or "none"
//!
//! Same in js/src/bin/dhttest.ts and go/cmd/dhttest.

use alligator::run::{
    RunOptions, RunningNode, node_call, node_dht_lookup, node_dht_status, run_node, stop_node,
};
use alligator::*;
use std::net::{IpAddr, Ipv4Addr, SocketAddr};
use std::sync::Arc;
use std::sync::atomic::{AtomicI64, Ordering::SeqCst};
use std::time::{Duration, Instant, SystemTime, UNIX_EPOCH};

type R<T> = Result<T, Box<dyn std::error::Error>>;

const DAY_MS: u64 = 86_400_000;

fn now_ms() -> u64 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map_or(0, |d| d.as_millis() as u64)
}

async fn serve(path: &str) -> R<()> {
    let offset = Arc::new(AtomicI64::new(0));
    let ahead = Arc::new(AtomicI64::new(0));
    let (shift, passed, start) = (offset.clone(), ahead.clone(), Instant::now());
    let tick = Some(Duration::from_millis(100));
    let clock: Clock = Arc::new(move || {
        (start.elapsed().as_millis() as u64).saturating_add_signed(passed.load(SeqCst))
    });
    mainline_test_only(&load_node_config(path.as_ref())?.config)?;
    let opts = RunOptions {
        now: Some(Arc::new(move || {
            now_ms().saturating_add_signed(shift.load(SeqCst))
        })),
        dial_loopback: true,
        dht_test: DhtTest {
            tick,
            timeout: None,
            clock: Some(clock.clone()),
        },
        mainline_test: MainlineTest {
            tick,
            timeout: None,
            clock: Some(clock),
        },
        ..RunOptions::default()
    };
    let n = run_node(path.as_ref(), opts).await?;
    let line = serde_json::json!({ "peer": n.peer, "dhtPort": n.dht_port.unwrap_or(0) });
    println!("{line}");
    let (tx, mut lines) = tokio::sync::mpsc::unbounded_channel();
    std::thread::spawn(move || {
        for line in std::io::stdin().lines().map_while(Result::ok) {
            let _ = tx.send(line);
        }
    });
    while let Some(line) = lines.recv().await {
        let (name, arg) = line.split_once(' ').unwrap_or((&line, ""));
        let out = command(&n, &offset, &ahead, name, arg).await;
        println!("{}", out.unwrap_or_else(|e| format!("error {e}")));
    }
    stop_node(&n).await;
    Ok(())
}

async fn command(
    n: &RunningNode,
    offset: &AtomicI64,
    ahead: &AtomicI64,
    name: &str,
    arg: &str,
) -> R<String> {
    Ok(match name {
        "lookup" => match node_dht_lookup(n, &parse_peer_id_text(arg)?).await? {
            Some(record) => record_text(&record)?,
            None => "none".into(),
        },
        "call" => {
            let (peer, method) = arg.split_once(' ').unwrap_or((arg, "node.dht.info"));
            let (peer, o) = (parse_peer_id_text(peer)?, ConnectOptions::default());
            match node_call(n, &peer, method, vec![], &o).await? {
                Value::Array(v) => match v.as_slice() {
                    [Value::Int(port), Value::Bool(server)] => format!("[{port},{server}]"),
                    v => format!("{v:?}"),
                },
                v => format!("{v:?}"),
            }
        }
        "mlookup" => match node_mainline_lookup(n, &parse_peer_id_text(arg)?).await? {
            Some(addrs) => addrs_text(&addrs)?,
            None => "none".into(),
        },
        "mstatus" => node_mainline_status(n).map_or("off".into(), |s| {
            let (contacts, published) = (s.run.contacts, s.run.published);
            format!("{} contacts={contacts} published={published}", s.run.state)
        }),
        "revoke" => {
            let (peer, entry) = arg.split_once(' ').ok_or("no entry")?;
            let args = vec![Value::Bytes(hex_decode(entry)?)];
            let (peer, o) = (parse_peer_id_text(peer)?, ConnectOptions::default());
            node_call(n, &peer, "admin.revocations.put", args, &o).await?;
            "ok".into()
        }
        "clock" | "later" => {
            let ms = arg.parse()?;
            offset.store(ms, SeqCst);
            if name == "later" {
                ahead.store(ms, SeqCst);
            }
            "ok".into()
        }
        _ => node_dht_status(n).map_or("off".into(), |s| {
            let (contacts, stored) = (s.service.contacts, s.service.stored);
            let (published, verified) = (s.published, s.service.verified);
            let verified = verified.map_or(String::new(), |n| format!(" verified={n}"));
            format!(
                "{} contacts={contacts} stored={stored} published={published}{verified}",
                s.state
            )
        }),
    })
}

fn hex_decode(s: &str) -> R<Vec<u8>> {
    let pairs = (0..s.len()).step_by(2).map(|i| s.get(i..i + 2));
    let bytes = pairs.map(|p| Ok(u8::from_str_radix(p.ok_or("hex")?, 16)?));
    bytes.collect()
}

fn record_text(record: &[u8]) -> R<String> {
    addrs_text(&parse_address_record(record)?.addrs)
}

fn addrs_text(addrs: &[Vec<u8>]) -> R<String> {
    let texts: Result<Vec<String>, _> = addrs.iter().map(|b| multiaddr_text(b)).collect();
    Ok(texts?.join("+"))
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
            Ok(record) => record_text(&record)?,
        });
    }
    Ok("none".into())
}

async fn find_entry(app_key: &str, paths: usize, peer: &str, servers: &[String]) -> R<String> {
    let mut seed = [0u8; 32];
    getrandom::fill(&mut seed)?;
    let s = start_dht(DhtServiceOptions {
        ips: vec![IpAddr::V4(Ipv4Addr::LOCALHOST)],
        server: Arc::new(|| false),
        paths,
        ..dht_service_options(create_identity(&seed, Profile::Classic)?, net_key(app_key))
    })?;
    for addr in servers {
        let at: SocketAddr = addr.parse()?;
        let to = DhtAddress {
            ip: at.ip(),
            port: at.port(),
            peer_id: None,
        };
        dht_ask(&s, &to, DhtQuery::Ping).await?;
    }
    let record = dht_lookup(&s, &parse_peer_id_text(peer)?, None).await;
    close_dht(&s);
    record.map_or(Ok("none".into()), |r| record_text(&r))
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
        [mode, app_key, paths, peer, servers @ ..] if mode == "find" => {
            let found = find_entry(app_key, paths.parse()?, peer, servers).await?;
            println!("{found}");
            Ok(())
        }
        _ => {
            eprintln!(
                "usage: dhttest serve <node.json> | ask <appKey> <n> <ip>:<port> <peer> [<peer>]... | find <appKey> <paths> <peer> <ip>:<port> [<ip>:<port>]..."
            );
            std::process::exit(2)
        }
    }
}
