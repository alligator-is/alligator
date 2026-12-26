//! Does one socket serve a listening and a dialing endpoint of s2n-quic and the DHT (shared.rs), and
//! what does it cost? Everything in one program, on 127.0.0.1.
use std::net::SocketAddr;
use std::time::{Duration, Instant};

use alligator::identity::Profile;
use s2n_quic::client::Connect;
use s2n_quic::connection::Connection;
use s2n_quic::provider::congestion_controller::Bbr;
use s2n_quic::provider::tls::rustls as s2n_tls;
use s2n_quic::{Client, Server};
use tokio::time::timeout;

use crate::link::{ALPN_TWICE, Fail};
use crate::shared::{self, DialerIds, Shared, SharedIo};
use crate::{s2n, tls};

const WAIT: Duration = Duration::from_secs(10);

#[allow(deprecated)]
fn server(io: SharedIo) -> Result<Server, Fail> {
    let config = tls::server_config(Profile::Classic, &[ALPN_TWICE]);
    Ok(Server::builder()
        .with_tls(s2n_tls::Server::new(config))?
        .with_io(io)?
        .with_limits(s2n::limits(4)?)?
        .with_congestion_controller(Bbr::default())?
        .start()?)
}

#[allow(deprecated)]
fn client(io: SharedIo, ids: DialerIds) -> Result<Client, Fail> {
    let config = tls::client_config(Profile::Classic, ALPN_TWICE, "");
    Ok(Client::builder()
        .with_tls(s2n_tls::Client::new(config))?
        .with_io(io)?
        .with_connection_id(ids)?
        .with_limits(s2n::limits(4)?)?
        .with_congestion_controller(Bbr::default())?
        .start()?)
}

/// Both sides as s2n-quic does it itself, each with a socket of its own.
#[allow(deprecated)]
fn plain() -> Result<(Client, Server), Fail> {
    let c = tls::client_config(Profile::Classic, ALPN_TWICE, "");
    let s = tls::server_config(Profile::Classic, &[ALPN_TWICE]);
    Ok((
        Client::builder()
            .with_tls(s2n_tls::Client::new(c))?
            .with_io("127.0.0.1:0")?
            .with_limits(s2n::limits(4)?)?
            .with_congestion_controller(Bbr::default())?
            .start()?,
        Server::builder()
            .with_tls(s2n_tls::Server::new(s))?
            .with_io("127.0.0.1:0")?
            .with_limits(s2n::limits(4)?)?
            .with_congestion_controller(Bbr::default())?
            .start()?,
    ))
}

/// Echoes every stream; says from where each connection came.
fn serve(mut s: Server) -> tokio::sync::mpsc::UnboundedReceiver<SocketAddr> {
    let (tx, rx) = tokio::sync::mpsc::unbounded_channel();
    tokio::spawn(async move {
        while let Some(mut c) = s.accept().await {
            let _ = c.remote_addr().map(|a| tx.send(a));
            tokio::spawn(async move {
                while let Ok(Some(mut s)) = c.accept_bidirectional_stream().await {
                    tokio::spawn(async move {
                        while let Ok(Some(b)) = s.receive().await {
                            if s.send(b).await.is_err() {
                                return;
                            }
                        }
                        let _ = s.finish();
                    });
                }
            });
        }
    });
    rx
}

async fn dial(c: &Client, to: SocketAddr) -> Result<Connection, Fail> {
    let to = Connect::new(to).with_server_name("localhost");
    let mut c = timeout(WAIT, c.connect(to)).await??;
    c.keep_alive(true)?;
    Ok(c)
}

async fn echo(c: &mut Connection, size: usize) -> Result<Duration, Fail> {
    let start = Instant::now();
    let mut s = c.open_bidirectional_stream().await?;
    s.send(vec![7; size].into()).await?;
    s.finish()?;
    let mut got = 0;
    while let Some(b) = timeout(WAIT, s.receive()).await?? {
        got += b.len();
    }
    (got == size)
        .then(|| start.elapsed())
        .ok_or_else(|| "echo".into())
}

/// Echoes data for some seconds: Mbit/s in each direction at once.
async fn rate(c: &mut Connection, seconds: u64) -> Result<f64, Fail> {
    let s = c.open_bidirectional_stream().await?;
    let (mut rx, mut tx) = s.split();
    let start = Instant::now();
    let long = Duration::from_secs(seconds);
    let sender = tokio::spawn(async move {
        let chunk = s2n_quic_chunk();
        while start.elapsed() < long && tx.send(chunk.clone()).await.is_ok() {}
        let _ = tx.finish();
    });
    let mut got = 0;
    while let Some(b) = timeout(WAIT, rx.receive()).await?? {
        got += b.len();
    }
    sender.await?;
    Ok(got as f64 * 8.0 / start.elapsed().as_secs_f64() / 1e6)
}

fn s2n_quic_chunk() -> bytes::Bytes {
    vec![1; 32 << 10].into()
}

/// 200 packets of the DHT there and back while calls are running; `mask` as in SPEC 2.1.
async fn dht(a: &mut Shared2, b: &mut Shared2, c: &mut Connection, mask: u8) -> Result<u32, Fail> {
    let mut back = 0;
    for i in 0..200u32 {
        let mut p = [0u8; 256];
        getrandom::fill(&mut p)?;
        p[0] &= mask;
        a.dht.0.send_to(&p, b.addr).await?;
        if i % 4 == 0 {
            echo(c, 1000).await?;
        }
        let one = Duration::from_millis(100);
        if let Ok(Some((from, q))) = timeout(one, b.dht.1.recv()).await {
            if from != a.addr || q != p {
                return Err("another packet".into());
            }
            b.dht.0.send_to(&q, from).await?;
            if let Ok(Some((_, q))) = timeout(one, a.dht.1.recv()).await {
                back += u32::from(q == p);
            }
        }
    }
    Ok(back)
}

/// What is left of [`Shared`] once both endpoints are running.
struct Shared2 {
    addr: SocketAddr,
    dht: (
        tokio::net::UdpSocket,
        tokio::sync::mpsc::Receiver<(SocketAddr, Vec<u8>)>,
    ),
}

fn start(s: Shared) -> Result<(Shared2, Client, Server), Fail> {
    let rest = Shared2 {
        addr: s.addr,
        dht: s.dht,
    };
    Ok((rest, client(s.dialer, s.ids)?, server(s.listener)?))
}

pub async fn check(seconds: u64) -> Result<(), Fail> {
    let at = "127.0.0.1:0".parse()?;
    let (mut a, dial_a, s) = start(shared::open(at)?)?;
    let mut at_a = serve(s);
    let (mut b, dial_b, s) = start(shared::open(at)?)?;
    let mut at_b = serve(s);

    // both dial each other at the same time, from the port they listen at
    let (ab, ba) = tokio::join!(dial(&dial_a, b.addr), dial(&dial_b, a.addr));
    let (mut ab, mut ba) = (ab?, ba?);
    let seen = (at_b.recv().await, at_a.recv().await);
    if seen != (Some(a.addr), Some(b.addr)) {
        return Err(format!("seen {seen:?}, listening {} {}", a.addr, b.addr).into());
    }
    for size in [1, 1000, 1 << 20] {
        tokio::try_join!(echo(&mut ab, size), echo(&mut ba, size))?;
    }
    println!("ok   both dial each other from the port they listen at");

    for i in 0..100 {
        let mut c = dial(&dial_a, b.addr)
            .await
            .map_err(|e| format!("connection {i}: {e}"))?;
        echo(&mut c, 100).await?;
    }
    println!("ok   100 more connections at the same port, one after the other");

    let back = dht(&mut a, &mut b, &mut ab, 0x3f).await?;
    println!(
        "{}   DHT: {back} of 200 packets there and back",
        if back == 200 { "ok" } else { "FAIL" }
    );
    let random = dht(&mut a, &mut b, &mut ab, 0xff).await?;
    println!("     DHT with any first byte: {random} of 200");

    let (dialer, listener) = plain()?;
    let own = listener.local_addr()?;
    let _serving = serve(listener);
    let mut plain = dial(&dialer, own).await?;
    for (name, c) in [
        ("one socket for all", &mut ab),
        ("a socket for each", &mut plain),
    ] {
        let mbit = rate(c, seconds).await?;
        let mut calls = Vec::new();
        for _ in 0..500 {
            calls.push(echo(c, 100).await?.as_secs_f64() * 1e3);
        }
        calls.sort_by(f64::total_cmp);
        println!(
            "     {name}: {mbit:.0} Mbit/s each way, one call {:.2} ms, p99 {:.2}",
            calls[250], calls[495]
        );
    }
    Ok(())
}
