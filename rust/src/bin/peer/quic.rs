//! Drivers for interop/quic.ts, the same flow as go/cmd/peer/quic.go: calls over QUIC, and QUIC
//! without RPC.
use crate::{fail, service};
use alligator::*;
use std::net::SocketAddr;
use std::sync::Arc;
use std::sync::atomic::{AtomicUsize, Ordering::Relaxed};
use std::time::{Duration, Instant};

/// What the client got back so far.
static STEPS: AtomicUsize = AtomicUsize::new(0);

/// Ends the client when nothing comes back for 10 s. A slow computer may take its time, though.
async fn watch_progress() {
    loop {
        let before = STEPS.load(Relaxed);
        tokio::time::sleep(Duration::from_secs(10)).await;
        if STEPS.load(Relaxed) == before {
            fail(&format!("no progress for 10 s, after {before} messages"));
        }
    }
}

/// `--quic`: `--listen` and `--connect` take QUIC instead of TCP.
pub fn over_quic() -> bool {
    std::env::args().any(|a| a == "--quic" || a == "-quic")
}

pub async fn serve_calls(at: &str, id: &Identity, node: NodeConfig) {
    let e = open(at, true);
    println!("listening {} {}", e.addr, peer_id_text(&id.peer_id));
    serve_quic(&e, service(), node).await;
    fail("no longer listening");
}

/// Sets up the connection for the calls of the client.
pub async fn connect(
    to: &str,
    cfg: &HandshakeConfig<'_>,
    local: &Hello,
) -> Result<SecureConn, TransportError> {
    if !over_quic() {
        return connect_hello(to, cfg, local).await;
    }
    let addr = to.parse().unwrap_or_else(|_| fail("address invalid"));
    // open until the program ends
    let e = Box::leak(Box::new(open("127.0.0.1:0", false)));
    Ok(dial_quic(e, addr, cfg, local).await?.control)
}

fn open(at: &str, listen: bool) -> QuicEndpoint {
    let at = at.parse().unwrap_or_else(|_| fail("address invalid"));
    match open_quic(&quic_options(at, listen)) {
        Ok((e, _)) => e,
        Err(e) => fail(&e.to_string()),
    }
}

/// Sends back every message, on the first stream and on the others, and opens a stream itself. It
/// prints "listening <address> <peer ID>", then "conn <address>" and "served <address>" for each
/// connection.
pub async fn quic_server(at: &str, cfg: HandshakeConfig<'static>, local: Hello) {
    let id = create_identity(cfg.seed, cfg.profile).unwrap_or_else(|_| fail("seed invalid"));
    let e = open(at, true);
    println!("listening {} {}", e.addr, peer_id_text(&id.peer_id));
    while let Some(i) = accept_quic(&e).await {
        tokio::spawn(serve(i, cfg, local.clone()));
    }
}

async fn serve(i: QuicIncoming, cfg: HandshakeConfig<'static>, local: Hello) {
    let from = i.remote_addr;
    let opts = AcceptOptions {
        failure_delay: Duration::ZERO,
        ..Default::default()
    };
    let Ok(c) = accept_quic_hello(i, &cfg, &opts, &local, |_| Ok(()), None).await else {
        return;
    };
    println!("conn {from}");
    let QuicConn {
        mut control,
        streams,
    } = c;
    tokio::spawn(async move {
        while let Ok(m) = recv(&mut control).await {
            let _ = send(&mut control, &m).await;
        }
    });
    let own = streams.clone();
    tokio::spawn(async move {
        match call(&own, vec![b"from the server".to_vec()]).await {
            Ok(()) => println!("served {from}"),
            Err(e) => println!("failed {from} {e}"),
        }
    });
    echo_streams(streams).await;
}

async fn echo_streams(streams: Arc<QuicStreams>) {
    while let Ok(mut s) = accept_quic_stream(&streams).await {
        tokio::spawn(async move {
            while let Ok(Some(m)) = recv_quic(&mut s.recv).await {
                if send_quic(&mut s.send, &m).await.is_err() {
                    return;
                }
            }
            let _ = finish_quic(&mut s.send);
        });
    }
}

/// Sends the messages on a new stream and expects them back.
async fn call(streams: &QuicStreams, msgs: Vec<Vec<u8>>) -> Result<(), String> {
    let s = open_quic_stream(streams).await.map_err(|e| e.to_string())?;
    let (id, mut tx, mut rx) = (s.id, s.send, s.recv);
    let sent = msgs.clone();
    tokio::spawn(async move {
        for m in sent {
            let _ = send_quic(&mut tx, &m).await;
        }
        let _ = finish_quic(&mut tx);
    });
    let expected = msgs.into_iter().map(Some).chain([None]);
    for (i, m) in expected.enumerate() {
        if recv_quic(&mut rx).await != Ok(m) {
            return Err(format!(
                "stream {id}, message {i} is not the one that was sent"
            ));
        }
        STEPS.fetch_add(1, Relaxed);
    }
    Ok(())
}

/// Dials from a port it also listens at and prints "ok <own address> …".
pub async fn quic_client(to: &str, cfg: HandshakeConfig<'static>, local: Hello) {
    let to: SocketAddr = to.parse().unwrap_or_else(|_| fail("address invalid"));
    let e = open("127.0.0.1:0", true);
    let c = dial_quic(&e, to, &cfg, &local).await;
    let QuicConn {
        mut control,
        streams,
    } = c.unwrap_or_else(|e| fail(&format!("handshake: {e}")));
    tokio::spawn(watch_progress());
    tokio::spawn(echo_streams(streams.clone()));
    for n in [0, 1, MAX_PLAINTEXT] {
        let m = vec![5; n];
        let sent = send(&mut control, &m).await;
        if sent.is_err() || recv(&mut control).await != Ok(m) {
            fail(&format!("first stream: {n} bytes"));
        }
        STEPS.fetch_add(1, Relaxed);
    }
    let mut calls = tokio::task::JoinSet::new();
    for i in 0..64u8 {
        let streams = streams.clone();
        let msgs = vec![vec![i], vec![], vec![i; 1000 * (usize::from(i) + 1)]];
        calls.spawn(async move { call(&streams, msgs).await });
    }
    for r in calls.join_all().await {
        r.unwrap_or_else(|e| fail(&e));
    }
    let start = Instant::now();
    let data = (0..320u32).map(|i| vec![i as u8; MAX_PLAINTEXT]).collect(); // 20 MB
    call(&streams, data).await.unwrap_or_else(|e| fail(&e));
    let ms = start.elapsed().as_millis();
    println!("ok {} 64 streams, 20 MB there and back in {ms} ms", e.addr);
    close_quic(&streams);
    tokio::time::sleep(Duration::from_millis(50)).await; // the other side learns of the end
}

/// Dials `n` times, each from a port of its own, and waits.
pub async fn quic_half_open(to: &str, n: usize, cfg: HandshakeConfig<'static>, local: Hello) {
    let to: SocketAddr = to.parse().unwrap_or_else(|_| fail("address invalid"));
    let mut dials = tokio::task::JoinSet::new();
    for _ in 0..n {
        let (e, local) = (open("127.0.0.1:0", false), local.clone());
        dials.spawn(async move { dial_quic(&e, to, &cfg, &local).await.is_ok() });
    }
    println!("dialing");
    dials.join_all().await;
}
