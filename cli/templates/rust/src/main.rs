//! Starts the node: my-service <path of node.json>. What it offers is in methods.rs.

mod methods;

use alligator::run::{RunOptions, run_node, stop_node};
use std::path::Path;
use std::sync::Arc;

#[tokio::main]
async fn main() {
    let path = std::env::args().nth(1).unwrap_or("node/node.json".into());
    let options = RunOptions {
        methods: methods::methods(),
        on_handler_error: Some(Arc::new(|method: &str, e| eprintln!("{method}: {e}"))),
        on_token_ends: Some(Arc::new(|t| eprintln!("{t}"))),
        ..RunOptions::default()
    };
    let node = match run_node(Path::new(&path), options).await {
        Ok(node) => node,
        Err(e) => {
            eprintln!("{e}");
            std::process::exit(1);
        }
    };
    if node.new_key {
        println!("New key created, this node has a new peer ID.");
    }
    if node.seed_readable {
        eprintln!("Other users can read the key file and pass for this node: chmod 600");
    }
    let stop = stop_signal();
    println!("Node {} is running. Stop it with Ctrl+C.", node.peer);
    for a in &node.addresses {
        println!("Listening on {a}");
    }
    for a in &node.quic {
        println!("Listening on {a} (QUIC)");
    }
    stop.await;
    // waits for running calls, at most limits.closeWaitS; a second Ctrl+C ends at once
    tokio::select! {
        _ = stop_node(&node) => {}
        _ = stop_signal() => {}
    }
}

/// Ctrl+C, on Linux and macOS also SIGTERM (Docker, systemd, Kubernetes); counts from this call on,
/// not only once it is awaited.
fn stop_signal() -> impl Future<Output = ()> {
    #[cfg(unix)]
    {
        use tokio::signal::unix::{SignalKind, signal};
        let mut int = signal(SignalKind::interrupt()).expect("signal handler");
        let mut term = signal(SignalKind::terminate()).expect("signal handler");
        async move {
            tokio::select! {
                _ = int.recv() => {}
                _ = term.recv() => {}
            }
        }
    }
    #[cfg(windows)]
    {
        let mut int = tokio::signal::windows::ctrl_c().expect("signal handler");
        async move {
            int.recv().await;
        }
    }
}
