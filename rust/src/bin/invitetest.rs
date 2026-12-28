//! invitetest: Rust driver for the acceptance of invitations behind NATs (PLANUNG 68 step 4c.9).
//!
//!   invitetest run <node.json>
//!
//! It runs the node with two methods, `chat.send` (ID 8, gives its argument back) and
//! `chat.secret` (ID 9), and prints {"peer": …}. The inviting node only serves; the
//! invitations are created over its local transport. The invited one gets one command per line
//! on stdin and answers each with one JSON line; the end of stdin stops the node:
//!
//!   accept <text>          redeems the invitation and calls chat.send at once:
//!                          {"ok", "acceptMs", "ms", "via", "peer", "ref"}; ms runs from
//!                          reading the text to the answer of the first call
//!   direct <peer>          waits (at most 20 s) for a direct connection and calls chat.send:
//!                          {"ok", "ms", "via"}; ms runs since the last accept
//!   call <peer> <method> [bytes]
//!                          {"ok", "ms", "via"}; with so many bytes as argument; if a new
//!                          connection is needed, over the addresses of the last accept
//!
//! A failed call is {"ok": false, "code", "message", "ms"}. The text of an invitation is a
//! secret and never printed. Same driver in TS (`js/src/bin/invitetest.ts`) and Go
//! (`go/cmd/invitetest`), environment in `interop/nat-invite.ts`.

use alligator::connmgr::ConnectOptions;
use alligator::run::{
    RunOptions, RunningNode, accept_device, accept_invite, node_call, node_conns, run_node,
    stop_node,
};
use alligator::*;
use serde_json::json;
use std::path::Path;
use std::time::{Duration, Instant};

/// Time since `t` in ms with one decimal.
fn since(t: Instant) -> f64 {
    (t.elapsed().as_micros() as f64 / 100.0).round() / 10.0
}

fn via(n: &RunningNode, peer: &PeerId) -> &'static str {
    if node_conns(n, peer).iter().any(|c| !rpc_relayed(c)) {
        "direct"
    } else {
        "relay"
    }
}

fn failed(e: &CallError, t: Instant) -> serde_json::Value {
    json!({"ok": false, "code": e.code, "message": e.message.clone().unwrap_or_default(), "ms": since(t)})
}

/// chat.send at the peer over the preferred connection.
async fn send(n: &RunningNode, peer: &PeerId) -> Result<(), CallError> {
    let text = Value::Text("hello".into());
    let v = node_call(
        n,
        peer,
        "chat.send",
        vec![text.clone()],
        &ConnectOptions::default(),
    )
    .await?;
    if v == text {
        Ok(())
    } else {
        Err(CallError {
            code: 0,
            message: Some("wrong answer".into()),
        })
    }
}

/// `last`: when the last accept began and the addresses in it, for a new connection.
async fn command(
    n: &RunningNode,
    line: &str,
    last: &mut (Instant, ConnectOptions),
) -> serde_json::Value {
    let f: Vec<&str> = line.split(' ').collect();
    let arg = f.get(1).copied().unwrap_or("");
    let t0 = Instant::now();
    if f[0] == "accept" {
        last.0 = t0;
        let mut device = false;
        if let Ok(inv) = parse_invite(arg) {
            last.1.addrs = inv.addrs;
            device = inv.flags & INVITE_DEVICE != 0;
        }
        let res = if device {
            accept_device(n, arg).await
        } else {
            accept_invite(n, arg, None).await
        };
        let a = match res {
            Ok(a) => a,
            Err(e) => return failed(&e, t0),
        };
        let accept_ms = since(t0);
        if let Err(e) = send(n, &a.peer).await {
            return failed(&e, t0);
        }
        let hex: String = a.token_ref.iter().map(|b| format!("{b:02x}")).collect();
        return json!({"ok": true, "acceptMs": accept_ms, "ms": since(t0), "via": via(n, &a.peer),
            "peer": peer_id_text(&a.peer), "ref": hex});
    }
    let Ok(peer) = parse_peer_id_text(arg) else {
        return json!({"ok": false, "message": "not a peer ID"});
    };
    match f[0] {
        "direct" => {
            while via(n, &peer) != "direct" {
                if t0.elapsed() > Duration::from_secs(20) {
                    return json!({"ok": false, "message": "no direct connection", "ms": since(last.0)});
                }
                tokio::time::sleep(Duration::from_millis(2)).await;
            }
            match send(n, &peer).await {
                Ok(()) => json!({"ok": true, "ms": since(last.0), "via": via(n, &peer)}),
                Err(e) => failed(&e, last.0),
            }
        }
        "call" => {
            let method = f.get(2).copied().unwrap_or("");
            let args = match f.get(3).and_then(|s| s.parse().ok()) {
                Some(size) => vec![Value::Bytes(vec![0; size])],
                None => vec![Value::Text("x".into())],
            };
            match node_call(n, &peer, method, args, &last.1).await {
                Ok(_) => json!({"ok": true, "ms": since(t0), "via": via(n, &peer)}),
                Err(e) => failed(&e, t0),
            }
        }
        _ => json!({"ok": false, "message": "unknown command"}),
    }
}

async fn run(path: &Path) -> i32 {
    let methods = vec![
        ServiceMethod {
            name: "chat.send".into(),
            id: 8,
            describe: None,
            handler: handler(|c: Call| async move {
                Ok(c.args.into_iter().next().unwrap_or(Value::Null))
            }),
        },
        ServiceMethod {
            name: "chat.secret".into(),
            id: 9,
            describe: None,
            handler: handler(|_: Call| async move { Ok(Value::Null) }),
        },
    ];
    let options = RunOptions {
        methods,
        ..RunOptions::default()
    };
    if let Err(e) = mainline_test_only(path) {
        eprintln!("invitetest: {e}");
        return 2;
    }
    let n = match run_node(path, options).await {
        Ok(n) => n,
        Err(e) => {
            eprintln!("invitetest: {e}");
            return 2;
        }
    };
    println!("{}", json!({"peer": n.peer}));
    let (tx, mut rx) = tokio::sync::mpsc::unbounded_channel::<String>();
    std::thread::spawn(move || {
        for line in std::io::stdin().lines().map_while(Result::ok) {
            if !line.trim().is_empty() && tx.send(line.trim().to_string()).is_err() {
                break;
            }
        }
    });
    let mut last = (Instant::now(), ConnectOptions::default());
    while let Some(line) = rx.recv().await {
        println!("{}", command(&n, &line, &mut last).await);
    }
    stop_node(&n).await;
    0
}

#[tokio::main]
async fn main() {
    let args: Vec<String> = std::env::args().skip(1).collect();
    let code = match args.as_slice() {
        [cmd, path] if cmd == "run" => run(Path::new(path)).await,
        _ => {
            eprintln!("usage: invitetest run <node.json>");
            2
        }
    };
    std::process::exit(code);
}
