//! loadtest is the Rust driver for `interop/load.ts` (PLANUNG HL.2): how much two nodes manage.
//!
//!   loadtest serve <node.json>
//!       runs the node with `echo` (8, returns its argument), `data` (9, a source of <count>
//!       items of <size> bytes), `wait` (10, answers after <ms>) and `who` (11, the own peer ID),
//!       prints {"peer", "addresses", "quic"}; the end of stdin stops it
//!   loadtest run <node.json> <peer> <multiaddr> <what> <seconds>
//!       runs the node, measures against the peer and prints one JSON line; `what`:
//!       - `one`   echo with 16 bytes, one call after the other
//!       - `many`  the same, 64 calls at once
//!       - `data`  items of 60 KiB from `data`
//!       - `steady` 200 calls per second, whether or not the earlier ones are answered
//!       - `dial`  connect, first answer and close, one after the other
//!       - `again` the same, but only until the answer: how long one waits for a peer one knows
//!       - `first` once until the answer, as a node the peer has never seen; <seconds> does not count
//!
//!       The answer is {"perSecond", "p50", "p99"} with the times in ms, for `data`
//!       {"mbPerSecond"}.
//!   loadtest hold <profile> <appKey> <peer> <multiaddr> <n>
//!       opens n connections, each as another peer, prints {"open": n}, keeps them until stdin ends
//!   loadtest nodes <dir>
//!       runs the node of each <dir>/<n>/node.json, prints {"peers"}; then see nodes.rs
//!
//! Same in js/src/bin/loadtest.ts, there without `steady`, and in go/cmd/loadtest, there without
//! `hold`; both also know HTTPS for comparison.

mod nodes;

use alligator::run::{RunOptions, RunningNode, close_node, node_dial, run_node, stop_node};
use alligator::*;
use nodes::methods;
use std::path::Path;
use std::sync::{Arc, OnceLock};
use std::time::{Duration, Instant};

/// An item has to fit into one message (at most 65 519 bytes, SPEC 5).
/// After its start a node still prepares things in the background; `first` is about one that runs.
const SETTLED: Duration = Duration::from_millis(200);
const BLOCK: usize = 61_440;
const AT_ONCE: usize = 64;

fn small() -> Vec<Value> {
    vec![Value::Bytes(vec![7; 16])]
}

/// Calls `call` again and again on so many tracks at once for this time and reports how long
/// each took.
async fn measure<F, Fut>(time: Duration, tracks: usize, call: F) -> Result<(), String>
where
    F: Fn() -> Fut + Clone + Send + 'static,
    Fut: Future<Output = Result<(), String>> + Send,
{
    let start = Instant::now();
    let tasks: Vec<_> = (0..tracks)
        .map(|_| {
            let call = call.clone();
            tokio::spawn(async move {
                let mut times = Vec::new();
                let mut from = Instant::now();
                while from - start < time {
                    call().await?;
                    let now = Instant::now();
                    times.push(now - from);
                    from = now;
                }
                Ok::<_, String>(times)
            })
        })
        .collect();
    let mut all = Vec::new();
    for t in tasks {
        all.extend(t.await.map_err(|e| e.to_string())??);
    }
    report(all, start.elapsed());
    Ok(())
}

/// Prints how many calls there were per second and how long half and 99 of 100 took at most.
fn report(mut all: Vec<Duration>, took: Duration) {
    let took = took.as_secs_f64();
    all.sort_unstable();
    let at = |part: f64| all[(all.len() as f64 * part) as usize].as_secs_f64() * 1e3;
    println!(
        "{}",
        serde_json::json!({"perSecond": all.len() as f64 / took, "p50": at(0.5), "p99": at(0.99)})
    );
}

/// Starts a call every 5 ms for this time and reports how long each took.
async fn measure_steady<F, Fut>(time: Duration, call: F) -> Result<(), String>
where
    F: Fn() -> Fut + Clone + Send + 'static,
    Fut: Future<Output = Result<(), String>> + Send,
{
    let (start, mut tasks) = (Instant::now(), Vec::new());
    let mut next = tokio::time::interval(Duration::from_millis(5));
    while start.elapsed() < time {
        next.tick().await;
        let call = call.clone();
        tasks.push(tokio::spawn(async move {
            let from = Instant::now();
            call().await?;
            Ok::<_, String>(from.elapsed())
        }));
    }
    let mut all = Vec::new();
    for t in tasks {
        all.push(t.await.map_err(|e| e.to_string())??);
    }
    report(all, start.elapsed());
    Ok(())
}

/// Reads the items of `data` until the time is over.
async fn measure_data(time: Duration, s: &Stream) -> Result<(), String> {
    let mut sum = 0;
    let mut start = None;
    while let Some(v) = stream_recv(s).await.map_err(|e| e.to_string())? {
        let Some(from) = start else {
            start = Some(Instant::now()); // the first item only starts the clock
            continue;
        };
        if let Value::Bytes(b) = v {
            sum += b.len();
        }
        if from.elapsed() >= time {
            break;
        }
    }
    let took = start.ok_or("no items")?.elapsed().as_secs_f64();
    println!(
        "{}",
        serde_json::json!({"mbPerSecond": sum as f64 / 1e6 / took})
    );
    Ok(())
}

async fn serve(path: &Path) -> Result<(), String> {
    let n = run_node(
        path,
        RunOptions {
            methods: methods(Arc::new(OnceLock::new())),
            ..Default::default()
        },
    )
    .await?;
    println!(
        "{}",
        serde_json::json!({"peer": n.peer, "addresses": n.addresses, "quic": n.quic})
    );
    until_end().await;
    close_node(&n);
    Ok(())
}

/// Ends with stdin.
async fn until_end() {
    let read = || std::io::copy(&mut std::io::stdin(), &mut std::io::sink());
    let _ = tokio::task::spawn_blocking(read).await;
}

async fn hold(profile: &str, app_key: &str, peer: &str, ma: &str, n: usize) -> Result<(), String> {
    let peer = parse_peer_id_text(peer).map_err(|e| e.to_string())?;
    let ma = parse_multiaddr(ma).map_err(|e| e.to_string())?;
    let service = create_service(vec![]).map_err(|e| e.to_string())?;
    let mut seed = [0; 32];
    getrandom::fill(&mut seed).map_err(|e| e.to_string())?;
    let opts = DialOptions {
        quic: Some(own_quic_dialing(&seed)),
        ..DialOptions::default()
    };
    let mut open = Vec::new();
    for _ in 0..n {
        getrandom::fill(&mut seed).map_err(|e| e.to_string())?;
        let cfg = HandshakeConfig {
            profile: match profile {
                "pq" => Profile::Pq,
                _ => Profile::Classic,
            },
            app_key,
            net: None,
            seed: &seed,
            remote: Some(&peer),
            ephemeral: None,
            keys: None,
            kem_random: None,
        };
        let hello = Hello {
            features: 1,
            manifest_hash: service.manifest_hash.clone(),
            ..Hello::default()
        };
        let sc = connect_addrs_with(std::slice::from_ref(&ma), &cfg, &hello, &opts).await;
        let sc = sc.map_err(|e| e.to_string())?;
        let c = serve_rpc(sc, Some(service.clone()), RpcConfig::default());
        // the one thing that needs no right
        remote_manifest(&c).await.map_err(|e| e.to_string())?;
        open.push(c);
    }
    open.retain(|c| !rpc_closed(c));
    println!("{}", serde_json::json!({"open": open.len()}));
    until_end().await;
    Ok(())
}

/// Dials until it works, at most 10 s: behind a relay the peer needs a moment for its
/// reservation.
async fn dial_retry(n: &RunningNode, peer: &PeerId, ma: &Vec<u8>) -> Result<RpcConn, String> {
    let mut i = 0;
    loop {
        match node_dial(n, peer, std::slice::from_ref(ma)).await {
            Ok(c) => return Ok(c),
            Err(e) if i == 50 => return Err(e.to_string()),
            Err(_) => i += 1,
        }
        tokio::time::sleep(Duration::from_millis(200)).await;
    }
}

async fn echo(c: &RpcConn) -> Result<(), String> {
    match invoke_name(c, "echo", small()).await {
        Ok(_) => Ok(()),
        Err(e) => Err(e.to_string()),
    }
}

async fn run(path: &Path, peer: &str, ma: &str, what: &str, time: Duration) -> Result<(), String> {
    let peer = parse_peer_id_text(peer).map_err(|e| e.to_string())?;
    let ma = parse_multiaddr(ma).map_err(|e| e.to_string())?;
    let n = Arc::new(run_node(path, RunOptions::default()).await?);
    if what == "first" {
        tokio::time::sleep(SETTLED).await;
    }
    let begin = Instant::now();
    let c = dial_retry(&n, &peer, &ma).await?;
    echo(&c).await?; // the peer fetches the token, both sides know the methods
    let first = begin.elapsed();
    let call = {
        let c = c.clone();
        move || {
            let c = c.clone();
            async move { echo(&c).await }
        }
    };
    match what {
        "one" => measure(time, 1, call).await?,
        "many" => measure(time, AT_ONCE, call).await?,
        "steady" => measure_steady(time, call).await?,
        "data" => {
            let args = vec![Value::Int(BLOCK as i128), Value::Int(1_000_000)];
            let s = source(&c, "data", args).await.map_err(|e| e.to_string())?;
            measure_data(time, &s).await?;
        }
        "dial" => {
            close_rpc_gracefully(&c, Duration::from_secs(2)).await;
            let node = n.clone();
            let dial = move || {
                let (n, peer, ma) = (node.clone(), peer.clone(), ma.clone());
                async move {
                    let c = node_dial(&n, &peer, std::slice::from_ref(&ma))
                        .await
                        .map_err(|e| e.to_string())?;
                    let r = echo(&c).await;
                    close_rpc_gracefully(&c, Duration::from_secs(2)).await;
                    r
                }
            };
            measure(time, 1, dial).await?;
        }
        "again" => {
            close_rpc_gracefully(&c, Duration::from_secs(2)).await;
            let (start, mut all) = (Instant::now(), Vec::new());
            while start.elapsed() < time {
                let from = Instant::now();
                let c = node_dial(&n, &peer, std::slice::from_ref(&ma))
                    .await
                    .map_err(|e| e.to_string())?;
                echo(&c).await?;
                all.push(from.elapsed());
                close_rpc_gracefully(&c, Duration::from_secs(2)).await;
            }
            report(all, start.elapsed());
        }
        "first" => report(vec![first], first),
        _ => return Err(format!("unknown measurement {what}")),
    }
    stop_node(&n).await; // over QUIC nobody else tells the other side (PLANUNG ND1)
    Ok(())
}

#[tokio::main]
async fn main() {
    let args: Vec<String> = std::env::args().skip(1).collect();
    let args: Vec<&str> = args.iter().map(String::as_str).collect();
    let r = match args[..] {
        ["serve", path] => serve(Path::new(path)).await,
        ["nodes", dir] => nodes::serve(Path::new(dir)).await,
        ["hold", profile, app_key, peer, ma, n] => {
            hold(profile, app_key, peer, ma, n.parse().unwrap_or(1)).await
        }
        ["run", path, peer, ma, what, s] => {
            let time = Duration::from_secs_f64(s.parse().unwrap_or(1.0));
            run(Path::new(path), peer, ma, what, time).await
        }
        _ => {
            eprintln!(
                "usage: loadtest serve <node.json> | run <node.json> <peer> <multiaddr> one|many|data|steady|dial|again|first <seconds> | hold <profile> <appKey> <peer> <multiaddr> <n> | nodes <dir>"
            );
            std::process::exit(2);
        }
    };
    if let Err(e) = r {
        eprintln!("loadtest: {e}");
        std::process::exit(1);
    }
    std::process::exit(0);
}
