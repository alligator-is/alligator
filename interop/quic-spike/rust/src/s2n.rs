//! QUIC with s2n-quic instead of quinn (PLANUNG QU5): it has a BBR of its own, after draft 02 of
//! version 2. Only with Noise inside every stream (QU4d); an endpoint for each kind of control.
use std::net::SocketAddr;
use std::sync::Arc;
use std::time::Duration;

use alligator::identity::Profile;
use s2n_quic::client::Connect;
use s2n_quic::connection::{Handle, StreamAcceptor};
use s2n_quic::provider::congestion_controller::{Bbr, Cubic};
use s2n_quic::provider::io::tokio::{Builder, Provider as Io};
use s2n_quic::provider::limits::Limits;
use s2n_quic::provider::tls::rustls as s2n_tls;
use s2n_quic::{Client, Connection, Server};
use tokio::sync::Mutex;

use crate::link::{ALPN_TWICE, Call, Fail, Keys, Link, confirm, directions, handshake};
use crate::tls;

/// The port over that of TCP and quinn, with CUBIC and with BBR.
pub fn port(bbr: bool) -> u16 {
    if bbr { 8000 } else { 7000 }
}

pub struct S2n {
    handle: Mutex<Handle>,
    acceptor: Mutex<StreamAcceptor>,
    keys: Keys,
    /// Of the caller: it sends the end of the connection.
    client: Option<Client>,
}

/// The same windows and buffers as for quinn.
pub fn limits(window: u32) -> Result<Limits, Fail> {
    let stream = u64::from(window) << 20;
    Ok(Limits::new()
        .with_data_window(8 << 20)?
        .with_bidirectional_local_data_window(stream)?
        .with_bidirectional_remote_data_window(stream)?
        .with_max_send_buffer_size(4 << 20)?
        .with_max_open_local_bidirectional_streams(256)?
        .with_max_open_remote_bidirectional_streams(256)?
        .with_max_keep_alive_period(Duration::from_secs(20))?
        .with_max_idle_timeout(Duration::from_secs(60))?)
}

fn io(addr: SocketAddr) -> Result<Io, Fail> {
    Ok(Builder::default()
        .with_receive_address(addr)?
        .with_send_buffer_size(7 << 20)?
        .with_recv_buffer_size(7 << 20)?
        .build()?)
}

async fn link(c: Connection, profile: Profile, client: Option<Client>) -> Result<Link, Fail> {
    let initiator = client.is_some();
    let (mut handle, mut acceptor) = c.split();
    let control = if initiator {
        handle.open_bidirectional_stream().await?
    } else {
        let s = acceptor.accept_bidirectional_stream().await?;
        s.ok_or("closed")?
    };
    let mut control = handshake(Box::new(control), profile, &[], initiator).await?;
    confirm(&mut control, initiator).await?;
    Ok(Link::S2n {
        s2n: Arc::new(S2n {
            handle: Mutex::new(handle),
            acceptor: Mutex::new(acceptor),
            keys: directions(&control),
            client,
        }),
        _control: Box::new(control),
    })
}

#[allow(deprecated)] // the builder takes neither our certificate nor the group of `pq`
pub async fn dial(
    addr: SocketAddr,
    profile: Profile,
    bbr: bool,
    window: u32,
) -> Result<Link, Fail> {
    let config = tls::client_config(profile, ALPN_TWICE, "");
    let b = Client::builder()
        .with_tls(s2n_tls::Client::new(config))?
        .with_io(io(([0, 0, 0, 0], 0).into())?)?
        .with_limits(limits(window)?)?;
    let client = if bbr {
        b.with_congestion_controller(Bbr::default())?.start()?
    } else {
        b.with_congestion_controller(Cubic::default())?.start()?
    };
    let to = SocketAddr::new(addr.ip(), addr.port() + port(bbr));
    let c = client
        .connect(Connect::new(to).with_server_name("localhost"))
        .await?;
    link(c, profile, Some(client)).await
}

#[allow(deprecated)]
pub fn listen(addr: SocketAddr, profile: Profile, bbr: bool) -> Result<Server, Fail> {
    let config = tls::server_config(profile, &[ALPN_TWICE]);
    let at = SocketAddr::new(addr.ip(), addr.port() + port(bbr));
    let b = Server::builder()
        .with_tls(s2n_tls::Server::new(config))?
        .with_io(io(at)?)?
        .with_limits(limits(4)?)?;
    Ok(if bbr {
        b.with_congestion_controller(Bbr::default())?.start()?
    } else {
        b.with_congestion_controller(Cubic::default())?.start()?
    })
}

pub async fn serve<F: Future<Output = ()> + Send + 'static>(
    mut server: Server,
    profile: Profile,
    each: fn(Link) -> F,
) {
    while let Some(c) = server.accept().await {
        tokio::spawn(async move {
            let hs = tokio::time::timeout(Duration::from_secs(10), link(c, profile, None));
            if let Ok(Ok(l)) = hs.await {
                each(l).await;
            }
        });
    }
}

pub async fn open(l: &S2n) -> Result<Call, Fail> {
    let s = l.handle.lock().await.open_bidirectional_stream().await?;
    Ok(call(l, s))
}

pub async fn accept(l: &S2n) -> Result<Call, Fail> {
    let s = l
        .acceptor
        .lock()
        .await
        .accept_bidirectional_stream()
        .await?;
    Ok(call(l, s.ok_or("closed")?))
}

fn call(l: &S2n, s: s2n_quic::stream::BidirectionalStream) -> Call {
    let seal = crate::link::stream_sealers(&l.keys, s.id());
    let (rx, tx) = s.split();
    Call::S2n {
        tx,
        rx: tokio::io::BufReader::with_capacity(32 << 10, rx),
        seal,
    }
}

pub async fn close(l: &S2n) {
    l.handle.lock().await.close(0u32.into());
    if let Some(c) = &l.client {
        let end = Duration::from_secs(3);
        let _ = tokio::time::timeout(end, c.clone().wait_idle()).await;
    }
}
