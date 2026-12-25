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
    println!("Node {} is running. Stop it with Ctrl+C.", node.peer);
    for a in &node.addresses {
        println!("Listening on {a}");
    }
    stop_signal().await;
    // waits for running calls, at most limits.closeWaitS; a second Ctrl+C ends at once
    tokio::select! {
        _ = stop_node(&node) => {}
        _ = stop_signal() => {}
    }
}

/// Ctrl+C, on Linux and macOS also SIGTERM (Docker, systemd, Kubernetes).
async fn stop_signal() {
    #[cfg(unix)]
    {
        use tokio::signal::unix::{SignalKind, signal};
        let mut term = signal(SignalKind::terminate()).expect("signal handler");
        tokio::select! {
            _ = tokio::signal::ctrl_c() => {}
            _ = term.recv() => {}
        }
    }
    #[cfg(not(unix))]
    let _ = tokio::signal::ctrl_c().await;
}
