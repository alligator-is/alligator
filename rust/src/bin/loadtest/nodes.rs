//! Many nodes in one process, for `interop/load-nodes.ts` (PLANUNG HL.3): the commands on stdin are
//! described in js/src/bin/loadtest-nodes.ts.

use alligator::connmgr::ConnectOptions;
use alligator::run::{
    RunOptions, RunningNode, close_node, node_call, node_connect, node_dht_status, run_node,
};
use alligator::*;
use serde_json::{Value as Json, json};
use std::collections::HashMap;
use std::path::Path;
use std::sync::atomic::{AtomicI64, Ordering::Relaxed};
use std::sync::{Arc, Mutex, OnceLock};
use std::time::{Duration, Instant};

fn number(c: &Call, i: usize) -> usize {
    match c.args.get(i) {
        Some(Value::Int(n)) => *n as usize,
        _ => 0,
    }
}

/// What the nodes of the measurements offer; `peer` holds the own peer ID.
pub fn methods(peer: Arc<OnceLock<String>>) -> Vec<ServiceMethod> {
    let m = |name: &str, id, handler| ServiceMethod {
        name: name.into(),
        id,
        describe: None,
        handler,
    };
    vec![
        m(
            "echo",
            8,
            handler(|c: Call| async move { Ok(c.args.into_iter().next().unwrap_or(Value::Null)) }),
        ),
        m(
            "data",
            9,
            stream_handler(KIND_OUTPUT, |c: Call, _i: Input, o: Output| async move {
                let block = Value::Bytes(vec![0; number(&c, 0)]);
                for _ in 0..number(&c, 1) {
                    output_send(&o, block.clone()).await?;
                }
                Ok(Value::Null)
            }),
        ),
        m(
            "wait",
            10,
            handler(|c: Call| async move {
                tokio::time::sleep(Duration::from_millis(number(&c, 0) as u64)).await;
                Ok(Value::Null)
            }),
        ),
        m(
            "who",
            11,
            handler(move |_c: Call| {
                let peer = peer.get().cloned().unwrap_or_default();
                async move { Ok(Value::Text(peer)) }
            }),
        ),
    ]
}

async fn find(n: &RunningNode, i: usize, peers: Vec<&str>) -> Json {
    let (mut ms, mut errors) = (Vec::new(), Vec::new());
    for p in peers {
        let from = Instant::now();
        let who = match parse_peer_id_text(p) {
            Ok(id) => node_call(n, &id, "who", vec![], &ConnectOptions::default())
                .await
                .map_err(|e| e.to_string()),
            Err(e) => Err(e.to_string()),
        };
        match who {
            Ok(Value::Text(x)) if x == p => ms.push(from.elapsed().as_secs_f64() * 1e3),
            Ok(_) => errors.push("another peer".to_string()),
            Err(e) => errors.push(e),
        }
    }
    json!({"cmd": "find", "i": i, "found": ms.len(), "ms": ms, "errors": errors})
}

/// How many calls each peer took, and the errors.
type Seen = (HashMap<String, u64>, Vec<String>);

async fn spread(
    n: Arc<RunningNode>,
    i: usize,
    calls: i64,
    mode: &str,
    peers: Vec<&str>,
) -> Result<Json, String> {
    let mut providers = Vec::new();
    for p in peers {
        providers.push(parse_peer_id_text(p).map_err(|e| e.to_string())?);
    }
    let dial = dial_fn(move |peer: PeerId| {
        let n = n.clone();
        async move { node_connect(&n, &peer, &ConnectOptions::default()).await }
    });
    let b = create_balancer(BalancerOptions {
        providers,
        only: true,
        dial: Some(dial),
        ..Default::default()
    });
    let left = Arc::new(AtomicI64::new(calls));
    let seen: Arc<Mutex<Seen>> = Arc::default();
    let tracks: Vec<_> = (0..16)
        .map(|_| {
            let (b, left, seen) = (b.clone(), left.clone(), seen.clone());
            let mode = Some(mode.to_string());
            tokio::spawn(async move {
                while left.fetch_sub(1, Relaxed) > 0 {
                    let o = BalanceOptions {
                        mode: mode.clone(),
                        ..Default::default()
                    };
                    let who = balanced_call(&b, "who", vec![], &o).await;
                    let mut s = seen.lock().unwrap();
                    match who {
                        Ok(Value::Text(p)) => *s.0.entry(p).or_default() += 1,
                        Ok(_) => s.1.push("no text".into()),
                        Err(e) => s.1.push(e.to_string()),
                    }
                }
            })
        })
        .collect();
    for t in tracks {
        t.await.map_err(|e| e.to_string())?;
    }
    close_balancer(&b).await;
    let s = seen.lock().unwrap();
    let errors: Vec<_> = s.1.iter().take(5).collect();
    Ok(json!({"cmd": "spread", "i": i, "counts": s.0, "errors": errors}))
}

async fn command(nodes: &[Arc<RunningNode>], line: &str) -> Result<Json, String> {
    let a: Vec<&str> = line.split(' ').collect();
    let node = |i: &str| -> Result<(usize, Arc<RunningNode>), String> {
        let i = i.parse::<usize>().map_err(|e| e.to_string())?;
        Ok((i, nodes.get(i).ok_or("no such node")?.clone()))
    };
    match a[..] {
        ["find", i, peers] => {
            let (i, n) = node(i)?;
            Ok(find(&n, i, peers.split(',').collect()).await)
        }
        ["spread", i, calls, mode, peers] => {
            let (i, n) = node(i)?;
            let calls = calls.parse().unwrap_or(0);
            spread(n, i, calls, mode, peers.split(',').collect()).await
        }
        _ => {
            let all: Vec<_> = nodes.iter().filter_map(|n| node_dht_status(n)).collect();
            let ready = all.iter().filter(|s| s.state == "ready").count();
            let least = all.iter().map(|s| s.service.contacts).min().unwrap_or(0);
            Ok(json!({"cmd": a[0], "ready": ready, "least": least}))
        }
    }
}

pub async fn serve(dir: &Path) -> Result<(), String> {
    let mut starting = Vec::new();
    loop {
        let path = dir.join(starting.len().to_string()).join("node.json");
        if !path.exists() {
            break;
        }
        starting.push(tokio::spawn(async move {
            let peer = Arc::new(OnceLock::new());
            let opts = RunOptions {
                methods: methods(peer.clone()),
                dial_loopback: true,
                ..Default::default()
            };
            let n = run_node(&path, opts).await?;
            let _ = peer.set(n.peer.clone());
            Ok::<_, String>(Arc::new(n))
        }));
    }
    let mut nodes = Vec::new();
    for s in starting {
        nodes.push(s.await.map_err(|e| e.to_string())??);
    }
    let nodes = Arc::new(nodes);
    let peers: Vec<&str> = nodes.iter().map(|n| n.peer.as_str()).collect();
    println!("{}", json!({ "peers": peers }));
    let (send, mut lines) = tokio::sync::mpsc::unbounded_channel();
    std::thread::spawn(move || {
        for line in std::io::stdin().lines().map_while(Result::ok) {
            let _ = send.send(line);
        }
    });
    while let Some(line) = lines.recv().await {
        let nodes = nodes.clone();
        tokio::spawn(async move {
            let answer = command(&nodes, &line).await;
            println!("{}", answer.unwrap_or_else(|e| json!({ "error": e })));
        });
    }
    for n in nodes.iter() {
        close_node(n);
    }
    Ok(())
}
