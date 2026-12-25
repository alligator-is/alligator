//! loadtest is the Rust driver for `interop/load.ts` (PLANUNG HL.2): how much two nodes manage.
//!
//!   loadtest serve <node.json>
//!       runs the node with `echo` (8, returns its argument), `data` (9, a source of <count>
//!       items of <size> bytes), `wait` (10, answers after <ms>) and `who` (11, the own peer ID),
//!       prints {"peer", "addresses"}; the end of stdin stops it
//!   loadtest run <node.json> <peer> <multiaddr> <what> <seconds>
//!       runs the node, measures against the peer and prints one JSON line; `what`:
//!       - `one`   echo with 16 bytes, one call after the other
//!       - `many`  the same, 64 calls at once
//!       - `data`  items of 60 KiB from `data`
//!       - `dial`  connect, first answer and close, one after the other
//!
//!       The answer is {"perSecond", "p50", "p99"} with the times in ms, for `data`
//!       {"mbPerSecond"}.
//!   loadtest nodes <dir>
//!       runs the node of each <dir>/<n>/node.json, prints {"peers"}; then see nodes.rs
//!
//! Same in js/src/bin/loadtest.ts and go/cmd/loadtest, which also know HTTPS for comparison.

mod nodes;

use alligator::run::{RunOptions, RunningNode, close_node, node_dial, run_node};
use alligator::*;
use nodes::methods;
use std::path::Path;
use std::sync::{Arc, OnceLock};
use std::time::{Duration, Instant};

/// An item has to fit into one message (at most 65 519 bytes, SPEC 5).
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
    let took = start.elapsed().as_secs_f64();
    all.sort_unstable();
    let at = |part: f64| all[(all.len() as f64 * part) as usize].as_secs_f64() * 1e3;
    println!(
        "{}",
        serde_json::json!({"perSecond": all.len() as f64 / took, "p50": at(0.5), "p99": at(0.99)})
    );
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
        serde_json::json!({"peer": n.peer, "addresses": n.addresses})
    );
    let _ =
        tokio::task::spawn_blocking(|| std::io::copy(&mut std::io::stdin(), &mut std::io::sink()))
            .await;
    close_node(&n);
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
    let c = dial_retry(&n, &peer, &ma).await?;
    echo(&c).await?; // the peer fetches the token, both sides know the methods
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
        _ => return Err(format!("unknown measurement {what}")),
    }
    close_node(&n);
    Ok(())
}

#[tokio::main]
async fn main() {
    let args: Vec<String> = std::env::args().skip(1).collect();
    let args: Vec<&str> = args.iter().map(String::as_str).collect();
    let r = match args[..] {
        ["serve", path] => serve(Path::new(path)).await,
        ["nodes", dir] => nodes::serve(Path::new(dir)).await,
        ["run", path, peer, ma, what, s] => {
            let time = Duration::from_secs_f64(s.parse().unwrap_or(1.0));
            run(Path::new(path), peer, ma, what, time).await
        }
        _ => {
            eprintln!(
                "usage: loadtest serve <node.json> | run <node.json> <peer> <multiaddr> one|many|data|dial <seconds> | nodes <dir>"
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
