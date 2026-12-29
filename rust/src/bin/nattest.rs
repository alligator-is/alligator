//! nattest: driver for the NAT test environment (PLANUNG 67 step 4b.6, D3).
//!
//!   nattest init <dir>
//!       writes the node folders of the test environment (fixed seeds and root, tokens in
//!       held/) and prints the peer IDs, the relay address and tickets of the public nodes as
//!       JSON
//!   nattest run <node.json> [connect <peer> <multiaddr>]... [reach] [dial <peer> <multiaddr> [punch] [measure] | forward <peer> <multiaddr> <name> | find <peer> | watch]
//!       runs the node, prints {"peer": …}; connects to helpers, waits with reach until the
//!       reachability is known (12.2) and prints {"reach": …}, dials the target (also over a
//!       relay address), calls echo, tries hole punching and prints one JSON line; with
//!       measure it prints {"phase": "ready"} before dialing and {"phase": "relay"} before
//!       hole punching and each time waits for a line on stdin, so the environment can read
//!       its byte counters (step 4b.7)
//!
//! Connection manager (step 4f.8): `watch` prints every state of a peer (12.1) as
//! `{"state", "peer", "at"}` (`at` in Unix ms) and takes commands from stdin, one per line, each
//! answered with one JSON line; the end of stdin stops the node. `find <peer>` is `watch`
//! with this first command:
//! - `find <peer>`: connects with nothing but the peer ID: `{"find", "start", "ms", "via"}`,
//!   `via` is `direct` or `relay`
//! - `conns <peer>`: the open connections to the peer: `{"at", "conns": [{"via", "addr",
//!   "transport", "out"}]}`, `out`: dialed by this node
//! - `echo <peer>`: calls echo, at most 5 s: `{"echo", "ms"}`, with `"error"` when it fails
//! - `status <peer>`: the peer's `admin.status`: `{"status", "reach", "addresses", "relays",
//!   "keep"}` with the addresses of its record, the held reservations and the state of each kept
//!   peer
//!
//! WebSocket (PLANUNG WS.6): the first line also names the URLs of the WebSocket listeners;
//! `ALLIGATOR_WS_IDLE_MS` shortens ping and dead time of the listeners; after the echo the dial
//! calls `admin.status`, with `ALLIGATOR_WS_QUIET_MS` stays quiet that long and calls echo
//! again, then closes gently and reports how long that took (`closeMs`). `seenAs` is the own
//! address in the target's `admin.peers` (behind a proxy from `Forwarded`, WS.7);
//! `ALLIGATOR_DIAL_TRIES` limits the dial attempts (default 150, 200 ms apart).
//!
//! QUIC (SPEC 3.2): the first line names the addresses for TCP and QUIC, too; `<multiaddr>` may be
//! several with commas between them, which race; the dial reports what won as `transport`,
//! and what hole punching has brought as `directTransport`.
//!
//! Port forwarding (SPEC 12.6): `forward <peer> <multiaddr> <name>` dials and passes every
//! connection to an own TCP port on to the target `name` of the peer:
//! `{"forward": "127.0.0.1:…"}`, then one line for each connection when it ends, `{"end": "ok"}` or
//! the error. The end of stdin stops the node. Only node `a` has the right to it.

use alligator::issue::{Grant, create_root, issue_token};
use alligator::run::{
    RunOptions, RunningNode, close_node, node_call, node_connect, node_conns, node_dial,
    node_hole_punch, node_reach, run_node,
};
use alligator::*;
use std::path::Path;
use std::time::{Duration, Instant, SystemTime, UNIX_EPOCH};

/// Fixed seeds of the test environment (only for the test).
const ROOT_SEED: u8 = 0x07;
/// a6 and b6 are A and B (same seeds) listening on IPv4 and IPv6 (PLANUNG J8).
const NODES: [(&str, u8); 8] = [
    ("r", 0x10),
    ("h1", 0x11),
    ("h2", 0x12),
    ("a", 0x20),
    ("b", 0x21),
    ("b-pm", 0x22),
    ("a6", 0x20),
    ("b6", 0x21),
];
const RELAY: &str = "/ip4/203.0.113.10/tcp/4100";

fn peer_of(seed: u8) -> PeerId {
    create_identity(&[seed; 32], Profile::Classic)
        .unwrap()
        .peer_id
}

fn init(dir: &Path) {
    let root = create_root(&[ROOT_SEED; 32], Profile::Classic).unwrap();
    let expires = SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .unwrap()
        .as_secs() as i64
        + 30 * 24 * 3600;
    let relay = format!("{RELAY}/alg-relay/{}", peer_id_text(&peer_of(0x10)));
    let mut peers = serde_json::Map::new();
    for (name, seed) in NODES {
        let d = dir.join(name);
        std::fs::create_dir_all(&d).unwrap();
        std::fs::write(
            d.join("node.seed"),
            format!("{}\n", format!("{seed:02x}").repeat(32)),
        )
        .unwrap();
        let extra = match name {
            "r" => r#", "relay": {"serve": true}"#.to_string(),
            // A punches by hand (dial … punch) and counts the bytes: not the manager (VM7)
            "a" | "a6" => {
                format!(r#", "relay": {{"use": ["{relay}"]}}, "connect": {{"punch": false}}"#)
            }
            "b" | "b6" => format!(r#", "relay": {{"use": ["{relay}"]}}"#),
            "b-pm" => r#", "portMapping": true"#.to_string(),
            _ => String::new(),
        };
        // the public side and a6/b6 on both families (J1, J8)
        let listen = match name {
            "r" | "h1" | "h2" | "a6" | "b6" => r#""/ip4/0.0.0.0/tcp/4100", "/ip6/::/tcp/4100""#,
            _ => r#""/ip4/0.0.0.0/tcp/4100""#,
        };
        std::fs::write(
            d.join("node.json"),
            format!(
                r#"{{"v": 1, "seed": "node.seed", "appKey": "nattest", "profile": "classic", "listen": [{listen}], "mdns": false, "local": false, "roots": ["{}"]{extra}}}"#,
                root_id_text(&root.root_id)
            ),
        )
        .unwrap();
        // $lookup: the records of others, e.g. at the relay (7.1)
        let mut rights = vec!["echo".into(), "$lookup".into()];
        if name == "a" {
            rights.push(FORWARD_OPEN.into());
        }
        let grant = Grant {
            holder: peer_of(seed).0,
            rights,
            prefixes: vec!["node.relay.".into(), "admin.".into()],
            groups: vec![],
            expires: Some(expires),
            mandate_from: vec![],
        };
        // tokens of an earlier init go (a repeated init in --debug would pile them up in HELLO)
        let _ = std::fs::remove_dir_all(held_dir(&d.join("node.json")));
        save_held(
            &held_dir(&d.join("node.json")),
            &issue_token(&root, &grant).unwrap(),
        )
        .unwrap();
        peers.insert(name.into(), peer_id_text(&peer_of(seed)).into());
    }
    // tickets of the public nodes, e.g. for connect.keep (step 4f.8)
    let mut tickets = serde_json::Map::new();
    for (name, seed, host) in [("r", 0x10, 10), ("h1", 0x11, 11), ("h2", 0x12, 12)] {
        let addr = parse_multiaddr(&format!("/ip4/203.0.113.{host}/tcp/4100")).unwrap();
        let ticket = Ticket {
            peer_id: peer_of(seed),
            addrs: vec![addr],
            static_ek: None,
        };
        tickets.insert(name.into(), ticket_text(&ticket).unwrap().into());
    }
    println!(
        "{}",
        serde_json::json!({"peers": peers, "relay": relay, "tickets": tickets})
    );
}

fn unix_ms() -> u64 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .unwrap()
        .as_millis() as u64
}

fn field<'a>(v: &'a Value, k: &str) -> Option<&'a Value> {
    let Value::Map(m) = v else { return None };
    m.iter()
        .find(|(x, _)| *x == Value::Text(k.into()))
        .map(|(_, v)| v)
}

fn via(c: &RpcConn) -> &'static str {
    if rpc_relayed(c) { "relay" } else { "direct" }
}

/// One command of `watch` (step 4f.8).
async fn command(n: &RunningNode, line: &str) -> serde_json::Value {
    let (cmd, id) = line.split_once(' ').unwrap_or((line, ""));
    let Ok(peer) = parse_peer_id_text(id) else {
        return serde_json::json!({"error": "peer ID"});
    };
    let opts = ConnectOptions::default();
    let (start, t) = (unix_ms(), Instant::now());
    match cmd {
        "find" => match node_connect(n, &peer, &opts).await {
            Ok(c) => {
                serde_json::json!({"find": true, "start": start, "ms": ms(t), "via": via(&c)})
            }
            Err(e) => {
                serde_json::json!({"find": false, "start": start, "ms": ms(t), "error": e.to_string()})
            }
        },
        "conns" => {
            let conns: Vec<_> = node_conns(n, &peer)
                .iter()
                .map(|c| {
                    let addr = remote_addr(c).map(|a| a.to_string());
                    serde_json::json!({"via": via(c), "addr": addr, "transport": transport_of(c), "out": c.initiator})
                })
                .collect();
            serde_json::json!({"at": start, "conns": conns})
        }
        "echo" => {
            let x = Value::Text("x".into());
            let call = node_call(n, &peer, "echo", vec![x.clone()], &opts);
            let r = tokio::time::timeout(Duration::from_secs(5), call).await;
            match r {
                Ok(Ok(v)) => serde_json::json!({"echo": v == x, "ms": ms(t)}),
                Ok(Err(e)) => {
                    serde_json::json!({"echo": false, "error": format!("{e:?}"), "ms": ms(t)})
                }
                Err(_) => serde_json::json!({"echo": false, "error": "timeout", "ms": ms(t)}),
            }
        }
        "status" => match node_call(n, &peer, "admin.status", vec![], &opts).await {
            Ok(v) => {
                let items = |k: &str| match field(&v, k) {
                    Some(Value::Array(a)) => a.clone(),
                    _ => vec![],
                };
                let relays: Vec<bool> = items("relays")
                    .iter()
                    .map(|r| field(r, "reserved") == Some(&Value::Bool(true)))
                    .collect();
                let mut keep = serde_json::Map::new();
                for k in items("keep") {
                    if let (Some(Value::Text(p)), Some(Value::Text(s))) =
                        (field(&k, "peer"), field(&k, "state"))
                    {
                        keep.insert(p.clone(), s.clone().into());
                    }
                }
                let reach = match field(&v, "reach") {
                    Some(Value::Text(r)) => r.clone(),
                    _ => String::new(),
                };
                let addrs: Vec<String> = items("addresses")
                    .into_iter()
                    .filter_map(|a| match a {
                        Value::Text(t) => Some(t),
                        _ => None,
                    })
                    .collect();
                serde_json::json!({"status": true, "reach": reach, "addresses": addrs, "relays": relays, "keep": keep})
            }
            Err(e) => serde_json::json!({"status": false, "error": e.to_string()}),
        },
        _ => serde_json::json!({"error": format!("unknown command {cmd}")}),
    }
}

/// Runs the first commands and then those from stdin until it ends (step 4f.8).
async fn watch(n: &RunningNode, first: Vec<String>) {
    let (tx, mut rx) = tokio::sync::mpsc::unbounded_channel();
    for line in first {
        let _ = tx.send(line);
    }
    std::thread::spawn(move || {
        for line in std::io::stdin().lines().map_while(Result::ok) {
            if tx.send(line).is_err() {
                return;
            }
        }
    });
    while let Some(line) = rx.recv().await {
        if !line.trim().is_empty() {
            println!("{}", command(n, line.trim()).await);
        }
    }
}

/// Milliseconds from the environment (WebSocket checks, WS.6); 0 if not set.
fn env_ms(name: &str) -> u64 {
    std::env::var(name)
        .ok()
        .and_then(|v| v.parse().ok())
        .unwrap_or(0)
}

fn ms(t: Instant) -> u64 {
    t.elapsed().as_millis() as u64
}

async fn run(args: &[String]) -> i32 {
    let echo = ServiceMethod {
        name: "echo".into(),
        id: 8,
        describe: None,
        handler: handler(
            |c: Call| async move { Ok(c.args.into_iter().next().unwrap_or(Value::Null)) },
        ),
    };
    let watching = args.iter().any(|x| x == "watch" || x == "find");
    let print_net: alligator::netchange::OnNetChange = std::sync::Arc::new(|parts: Vec<String>| {
        println!(
            "{}",
            serde_json::json!({"state": parts.join("+"), "peer": "net", "at": unix_ms()})
        );
    });
    let print_state: alligator::connmgr::OnPeer = std::sync::Arc::new(|peer: &PeerId, s: &str| {
        println!(
            "{}",
            serde_json::json!({"state": s, "peer": peer_id_text(peer), "at": unix_ms()})
        );
    });
    let mut commands = Vec::new();
    let path = Path::new(&args[0]);
    if let Err(e) = mainline_test_only(path) {
        eprintln!("nattest: {e}");
        return 2;
    }
    let n = match run_node(
        path,
        RunOptions {
            methods: vec![echo],
            on_peer: watching.then_some(print_state),
            on_net_change: watching.then_some(print_net),
            ws_timers: WsTimers {
                idle: Duration::from_millis(env_ms("ALLIGATOR_WS_IDLE_MS")),
                dead: Duration::from_millis(env_ms("ALLIGATOR_WS_IDLE_MS")),
            },
            ..RunOptions::default()
        },
    )
    .await
    {
        Ok(n) => n,
        Err(e) => {
            eprintln!("nattest: {e}");
            return 2;
        }
    };
    println!(
        "{}",
        serde_json::json!({"peer": n.peer, "addresses": n.addresses, "webSockets": n.web_sockets, "quic": n.quic})
    );
    let target = |i: usize| {
        (
            parse_peer_id_text(&args[i]).expect("peer"),
            args[i + 1]
                .split(',')
                .map(|a| parse_multiaddr(a).expect("multiaddr"))
                .collect::<Vec<_>>(),
        )
    };
    let mut i = 1;
    let mut code = 0;
    while i < args.len() {
        match args[i].as_str() {
            "connect" => {
                let (peer, ma) = target(i + 1);
                let mut ok = false;
                for _ in 0..100 {
                    if let Ok(c) = node_dial(&n, &peer, &ma).await {
                        // use it at once: a closed responder fetches our token only after
                        // our first message (B7) and drops a silent connection after 10 s
                        ok = remote_manifest(&c).await.is_ok();
                        break;
                    }
                    tokio::time::sleep(Duration::from_millis(200)).await;
                }
                if !ok {
                    eprintln!("nattest: connect {} failed", args[i + 2]);
                }
                i += 3;
            }
            "reach" => {
                // until the first check is done (E1: every 30 s), at most 90 s
                let t0 = Instant::now();
                while node_reach(&n) == "unknown" && t0.elapsed() < Duration::from_secs(90) {
                    tokio::time::sleep(Duration::from_millis(500)).await;
                }
                println!("{}", serde_json::json!({"reach": node_reach(&n)}));
                i += 1;
            }
            "dial" => {
                let (peer, ma) = target(i + 1);
                i += 3;
                let punch = args.get(i).is_some_and(|x| x == "punch");
                i += usize::from(punch);
                let measure = args.get(i).is_some_and(|x| x == "measure");
                i += usize::from(measure);
                code = dial(&n, &peer, ma, punch, measure).await;
            }
            "forward" => {
                let (peer, ma) = target(i + 1);
                forward(&n, &peer, ma, &args[i + 3]).await;
                i += 4;
            }
            "find" => {
                commands.push(format!("find {}", args[i + 1]));
                i += 2;
            }
            "watch" => i += 1,
            x => {
                eprintln!("nattest: unknown {x}");
                return 2;
            }
        }
    }
    if args.iter().any(|x| x == "dial") {
        close_node(&n);
        return code;
    }
    if watching {
        watch(&n, commands).await;
        alligator::run::stop_node(&n).await;
        return 0;
    }
    // serve until stdin ends, then stop cleanly (port mapping is deleted, D7)
    let (tx, rx) = tokio::sync::oneshot::channel::<()>();
    std::thread::spawn(move || {
        let _ = std::io::copy(&mut std::io::stdin(), &mut std::io::sink());
        let _ = tx.send(());
    });
    let _ = rx.await;
    alligator::run::stop_node(&n).await;
    0
}

/// Prints the phase and waits for a line on stdin (measure, step 4b.7).
async fn pause(phase: &str) {
    println!("{}", serde_json::json!({ "phase": phase }));
    let _ = tokio::task::spawn_blocking(|| std::io::stdin().read_line(&mut String::new())).await;
}

/// Passes connections to an own port on to the target `name` of the peer (12.6).
async fn forward(n: &RunningNode, peer: &PeerId, ma: Vec<Vec<u8>>, name: &str) {
    let mut conn = node_dial(n, peer, &ma).await;
    for _ in 0..150 {
        if conn.is_ok() {
            break;
        }
        tokio::time::sleep(Duration::from_millis(200)).await;
        conn = node_dial(n, peer, &ma).await;
    }
    let conn = match conn {
        Ok(c) => c,
        Err(e) => return println!("{}", serde_json::json!({"error": e.to_string()})),
    };
    let ln = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
    let at = ln.local_addr().unwrap().to_string();
    let name = name.to_string();
    tokio::spawn(async move {
        while let Ok((tcp, _)) = ln.accept().await {
            let (conn, name) = (conn.clone(), name.clone());
            tokio::spawn(async move {
                let end = match forward_tcp(&conn, &name, tcp).await {
                    Ok(()) => "ok".into(),
                    Err(e) => format!("{} {}", e.code, e.message.unwrap_or_default()),
                };
                println!("{}", serde_json::json!({"end": end.trim()}));
            });
        }
    });
    println!("{}", serde_json::json!({ "forward": at }));
}

async fn dial(n: &RunningNode, peer: &PeerId, ma: Vec<Vec<u8>>, punch: bool, measure: bool) -> i32 {
    if measure {
        pause("ready").await;
    }
    let t0 = Instant::now();
    let mut conn = None;
    let mut last = String::new();
    let tries = match env_ms("ALLIGATOR_DIAL_TRIES") {
        0 => 150,
        t => t,
    };
    for _ in 0..tries {
        // until the target's reservation holds
        match node_dial(n, peer, &ma).await {
            Ok(c) => {
                conn = Some(c);
                break;
            }
            Err(e) => last = e.to_string(),
        }
        tokio::time::sleep(Duration::from_millis(200)).await;
    }
    let Some(conn) = conn else {
        println!(
            "{}",
            serde_json::json!({"connected": false, "error": last, "failMs": ms(t0)})
        );
        return 1;
    };
    let connect_ms = ms(t0);
    let echo = invoke_name(&conn, "echo", vec![Value::Text("x".into())])
        .await
        .is_ok();
    let mut out = serde_json::json!({
        "connected": true, "connectMs": connect_ms, "echo": echo,
        "transport": transport_of(&conn), "relayed": remote_addr(&conn).is_none(),
        "addr": remote_addr(&conn).map(|a| a.to_string()),
    });
    out["admin"] = invoke_name(&conn, "admin.status", vec![])
        .await
        .is_ok()
        .into();
    if let Ok(s) = source(&conn, "admin.peers", vec![Value::Bool(false)]).await {
        while let Ok(Some(Value::Map(m))) = stream_recv(&s).await {
            let get = |k: &str| {
                m.iter()
                    .find(|(x, _)| *x == Value::Text(k.into()))
                    .map(|(_, v)| v.clone())
            };
            if get("peer-id") == Some(Value::Bytes(n.peer_id.0.clone()))
                && let Some(Value::Text(a)) = get("address")
            {
                out["seenAs"] = a.into();
            }
        }
    }
    let quiet = env_ms("ALLIGATOR_WS_QUIET_MS");
    if quiet > 0 {
        tokio::time::sleep(Duration::from_millis(quiet)).await;
        out["quietEcho"] = invoke_name(&conn, "echo", vec![Value::Text("q".into())])
            .await
            .is_ok()
            .into();
    }
    if punch {
        if measure {
            pause("relay").await;
        }
        let t1 = Instant::now();
        match node_hole_punch(n, &conn).await {
            Ok(d) => {
                out["direct"] = true.into();
                out["punchMs"] = ms(t1).into();
                out["directEcho"] = invoke_name(&d, "echo", vec![Value::Text("y".into())])
                    .await
                    .is_ok()
                    .into();
                out["directAddr"] = remote_addr(&d).map(|a| a.to_string()).into();
                out["directTransport"] = transport_of(&d).into();
            }
            Err(e) => {
                out["direct"] = false.into();
                out["punchMs"] = ms(t1).into();
                out["punchError"] = format!("{e:?}").into();
                // the relayed connection still works
                out["relayEcho"] = invoke_name(&conn, "echo", vec![Value::Text("z".into())])
                    .await
                    .is_ok()
                    .into();
            }
        }
    }
    let t2 = Instant::now();
    close_rpc_gracefully(&conn, Duration::from_secs(2)).await;
    out["closeMs"] = ms(t2).into();
    println!("{out}");
    if echo { 0 } else { 1 }
}

#[tokio::main]
async fn main() {
    let args: Vec<String> = std::env::args().skip(1).collect();
    let code = match args.first().map(String::as_str) {
        Some("init") if args.len() == 2 => {
            init(Path::new(&args[1]));
            0
        }
        Some("run") if args.len() >= 2 => run(&args[1..]).await,
        _ => {
            eprintln!(
                "usage: nattest init <dir> | nattest run <node.json> [connect <peer> <ma>]… [reach] [dial <peer> <ma> [punch] [measure] | forward <peer> <ma> <name> | find <peer> | watch]"
            );
            2
        }
    };
    std::process::exit(code);
}
