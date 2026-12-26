//! Dialing the addresses of a peer (SPEC 2, 3.1, 3.2, 12.3): one attempt per address, directly or over
//! a relay, and the race of several. How a node finds the addresses is in `discover.rs`. Same behaviour
//! as `go/dial.go`.

use std::collections::VecDeque;
use std::future::Future;
use std::net::SocketAddr;
use std::pin::Pin;
use std::sync::Arc;
use std::task::Poll;
use std::time::Duration;

use crate::access::token_refs_of;
use crate::authorizer::TokenBundle;
use crate::hello::Hello;
use crate::identity::PeerId;
use crate::local::connect_hello_local;
use crate::multiaddr::{DialTarget, HAPPY_EYEBALLS_DELAY, MultiaddrError, dial_target, relay_base};
use crate::noise::HandshakeConfig;
use crate::proxy::ProxySetting;
use crate::quic_dial::{QuicDialing, dial_quic_addr, place_addr, quic_fault, quic_won};
use crate::relay::relay_connect_owned;
use crate::rpc::{RpcConfig, RpcConn, serve_rpc};
use crate::transport::{SecureConn, TransportError, connect_hello};

/// Error when connecting via an address list.
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum DialError {
    Multiaddr(MultiaddrError),
    Transport(TransportError),
    /// skipped for a limit of the node's own dialing (PLANUNG VM17)
    Limit(&'static str),
}

impl std::fmt::Display for DialError {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        match self {
            DialError::Multiaddr(e) => e.fmt(f),
            DialError::Transport(e) => e.fmt(f),
            DialError::Limit(m) => write!(f, "{m}"),
        }
    }
}

impl std::error::Error for DialError {}

async fn dial_one(
    t: &DialTarget,
    cfg: &HandshakeConfig<'_>,
    local: &Hello,
    opts: &DialOptions,
    get: Option<(&RelayFn, Vec<u8>)>,
) -> Result<SecureConn, TransportError> {
    let DialTarget::Relay { via, relay } = t else {
        return dial_way(t, cfg, local, opts).await;
    };
    if let Some((get, base)) = get {
        // over a connection the node gives (VM6c); it stays when the inner one ends
        let (conn, release) = get(base, relay.clone()).await?;
        return crate::relay::relay_connect_then(&conn, cfg, local, Some(release)).await;
    }
    // to the relay with the own identity and the tokens for it (PLANUNG U7)
    let to_relay = HandshakeConfig {
        remote: Some(relay),
        ..*cfg
    };
    // with `tokens_for` the tokens picked for the relay, their refs even when there are none
    // (8.7, PLANUNG EL26)
    let tokens = match &opts.tokens_for {
        Some(f) => f(relay),
        None => opts.tokens.clone(),
    };
    let hello = Hello {
        features: local.features,
        token_refs: if tokens.is_empty() && opts.tokens_for.is_none() {
            local.token_refs.clone()
        } else {
            token_refs_of(&tokens)
        },
        ..Hello::default()
    };
    let sc = dial_way(via, &to_relay, &hello, opts).await?;
    let conn = serve_rpc(
        sc,
        None,
        RpcConfig {
            tokens,
            ..RpcConfig::default()
        },
    );
    relay_connect_owned(conn, cfg, local).await
}

/// A direct address, also over QUIC.
async fn dial_way(
    t: &DialTarget,
    cfg: &HandshakeConfig<'_>,
    local: &Hello,
    opts: &DialOptions,
) -> Result<SecureConn, TransportError> {
    match (t, &opts.quic) {
        (DialTarget::Quic { host, port, family }, Some(q)) => {
            dial_quic_addr(q, (host, *port), *family, cfg, local).await
        }
        _ => dial_direct(t, cfg, local, &opts.proxy).await,
    }
}

/// Why this address cannot be dialed with these settings, neither directly nor over a relay.
pub(crate) fn dial_fault(
    a: &[u8],
    quic: Option<&QuicDialing>,
    proxy: &ProxySetting,
) -> Result<(), MultiaddrError> {
    let t = dial_target(a)?;
    let way = match &t {
        DialTarget::Relay { via, .. } => via,
        t => t,
    };
    match way {
        DialTarget::Quic { host, port, .. } => quic_fault((host, *port), quic, proxy),
        _ => Ok(()),
    }
}

/// A direct address: local transport, WebSocket or TCP; TCP and WebSocket through the
/// HTTP proxy for `proxy` (3.1).
pub async fn dial_direct(
    t: &DialTarget,
    cfg: &HandshakeConfig<'_>,
    local: &Hello,
    proxy: &ProxySetting,
) -> Result<SecureConn, TransportError> {
    match t {
        DialTarget::Relay { .. } | DialTarget::Quic { .. } => Err(TransportError::Handshake),
        DialTarget::Local { path } => connect_hello_local(path, cfg, local).await,
        DialTarget::Ws(t) => {
            let o = crate::websocket::WsDialOptions {
                proxy: proxy.clone(),
                ..Default::default()
            };
            crate::transport::connect_hello_with(|| crate::websocket::dial_ws(t, &o), cfg, local)
                .await
        }
        DialTarget::Tcp { host, port, .. }
            if crate::proxy::proxy_for(proxy, host, *port, false).is_some() =>
        {
            let dial = || async {
                let (s, remote) =
                    crate::proxy::dial_tcp_via(proxy, host, *port, None, false).await?;
                Ok((Box::new(s) as crate::transport::BoxStream, remote))
            };
            crate::transport::connect_hello_with(dial, cfg, local).await
        }
        DialTarget::Tcp {
            host,
            port,
            family: None,
        } => connect_hello((host.as_str(), *port), cfg, local).await,
        DialTarget::Tcp {
            host,
            port,
            family: Some(f),
        } => {
            let addrs: Vec<SocketAddr> = tokio::net::lookup_host((host.as_str(), *port))
                .await
                .map_err(|_| TransportError::Handshake)?
                .filter(|a| a.is_ipv4() == (*f == 4))
                .collect();
            if addrs.is_empty() {
                return Err(TransportError::Handshake);
            }
            connect_hello(addrs.as_slice(), cfg, local).await
        }
    }
}

/// One attempt for an address, up to the complete handshake.
pub type Attempt<'a> =
    Pin<Box<dyn Future<Output = Result<SecureConn, TransportError>> + Send + 'a>>;

/// One attempt for an address: direct up to the handshake with HELLO, or over a relay (with
/// `opts.relay` over a connection the node gives). Fails for an address that cannot be
/// dialed. Nothing happens until the attempt is polled.
pub fn dial_attempt<'a>(
    a: &[u8],
    cfg: &'a HandshakeConfig<'a>,
    local: &'a Hello,
    opts: &'a DialOptions,
) -> Result<Attempt<'a>, MultiaddrError> {
    dial_fault(a, opts.quic.as_ref(), &opts.proxy)?;
    let t = dial_target(a)?;
    // with the address of the relay itself, for `opts.relay` (VM6c)
    let get = opts.relay.as_ref().zip(relay_base(a).map(|(b, _)| b));
    Ok(Box::pin(async move {
        dial_one(&t, cfg, local, opts, get).await
    }))
}

/// Settings for `connect_addrs_with`.
#[derive(Clone)]
pub struct DialOptions {
    /// Offset between two attempts (Happy Eyeballs).
    pub delay: Duration,
    /// Tokens presented to a relay (`node.relay.connect`, 12.3); without them the token
    /// refs of the HELLO.
    pub tokens: Vec<TokenBundle>,
    /// The own tokens for the own connection to a relay, by its peer ID; replaces `tokens`
    /// (8.7, PLANUNG EL26).
    pub tokens_for: Option<crate::rpc::TokensFor>,
    /// `proxy` as in node.json (3.1); `None` = from the environment.
    pub proxy: ProxySetting,
    /// Gives a connection to a relay for an address over it (PLANUNG VM6c), e.g. an open one
    /// of the node, and what to run when the inner connection ends or the attempt fails.
    /// Without it every attempt opens its own connection to the relay.
    pub relay: Option<RelayFn>,
    /// Also dials quic-v1 addresses; without it they are skipped.
    pub quic: Option<QuicDialing>,
}

/// Connection to a relay for dialing over it: `(base address, relay) → (connection, release)`.
pub type RelayFn = Arc<
    dyn Fn(
            Vec<u8>,
            PeerId,
        ) -> Pin<
            Box<
                dyn Future<Output = Result<(RpcConn, Box<dyn FnOnce() + Send>), TransportError>>
                    + Send,
            >,
        > + Send
        + Sync,
>;

impl Default for DialOptions {
    fn default() -> Self {
        DialOptions {
            delay: HAPPY_EYEBALLS_DELAY,
            tokens: Vec::new(),
            tokens_for: None,
            proxy: None,
            relay: None,
            quic: None,
        }
    }
}

/// Connects to `cfg.remote` via a list of multiaddrs (Happy Eyeballs): attempt
/// i starts 250 ms after attempt i−1, or at once when all running ones have failed. The
/// first complete handshake wins; the remaining attempts are dropped. Non-dialable
/// addresses are skipped; addresses over a relay come after the direct ones (PLANUNG U7).
pub async fn connect_addrs(
    addrs: &[Vec<u8>],
    cfg: &HandshakeConfig<'_>,
    local: &Hello,
) -> Result<SecureConn, DialError> {
    connect_addrs_with(addrs, cfg, local, &DialOptions::default()).await
}

/// `connect_addrs` with its own offset (for tests).
pub async fn connect_addrs_with_delay(
    addrs: &[Vec<u8>],
    cfg: &HandshakeConfig<'_>,
    local: &Hello,
    delay: Duration,
) -> Result<SecureConn, DialError> {
    let opts = DialOptions {
        delay,
        ..DialOptions::default()
    };
    connect_addrs_with(addrs, cfg, local, &opts).await
}

/// `connect_addrs` with settings, e.g. the tokens for relays.
pub async fn connect_addrs_with(
    addrs: &[Vec<u8>],
    cfg: &HandshakeConfig<'_>,
    local: &Hello,
    opts: &DialOptions,
) -> Result<SecureConn, DialError> {
    let tcp_first = opts.quic.as_ref().is_some_and(|q| q.tcp_first);
    let (mut direct, mut relayed) = (VecDeque::new(), VecDeque::new());
    for a in addrs {
        let list = match relay_base(a) {
            Some(_) => &mut relayed,
            None => &mut direct,
        };
        place_addr(list, a.clone(), tcp_first);
    }
    let (mut tried, mut attempts) = (Vec::new(), Vec::new());
    let mut first_err = None;
    // direct addresses first
    for a in direct.into_iter().chain(relayed) {
        match dial_attempt(&a, cfg, local, opts) {
            Ok(t) => {
                attempts.push(t);
                tried.push(a);
            }
            Err(e) => {
                first_err.get_or_insert(e);
            }
        }
    }
    if attempts.is_empty() {
        return Err(DialError::Multiaddr(
            first_err.unwrap_or_else(|| MultiaddrError("no address".into())),
        ));
    }
    let (sc, i) = race_attempts(attempts, opts.delay)
        .await
        .map_err(DialError::Transport)?;
    quic_won(opts.quic.as_ref(), &tried[..i], &tried[i]);
    Ok(sc)
}

/// Starts the attempts in their order, each one `delay` after the one before, or at once if all earlier
/// ones have failed. The first success wins, with its index; the others are dropped.
pub(crate) async fn race_attempts(
    attempts: Vec<Attempt<'_>>,
    delay: Duration,
) -> Result<(SecureConn, usize), TransportError> {
    let mut targets = attempts.into_iter().enumerate();
    let mut running: Vec<(usize, Attempt<'_>)> = Vec::new();
    let mut next = targets.next();
    let mut last_err = TransportError::Handshake;
    let mut sleep = Box::pin(tokio::time::sleep(Duration::ZERO));
    std::future::poll_fn(|cx| {
        loop {
            // start a new attempt: at the beginning, after the offset, or when none is running anymore
            while next.is_some() && (running.is_empty() || sleep.as_mut().poll(cx).is_ready()) {
                running.extend(next.take());
                next = targets.next();
                sleep.as_mut().reset(tokio::time::Instant::now() + delay);
            }
            let mut i = 0;
            while i < running.len() {
                match running[i].1.as_mut().poll(cx) {
                    Poll::Ready(Ok(sc)) => return Poll::Ready(Ok((sc, running[i].0))),
                    Poll::Ready(Err(e)) => {
                        if crate::guests::tells_more(&last_err, &e) {
                            last_err = e;
                        }
                        drop(running.swap_remove(i));
                    }
                    Poll::Pending => i += 1,
                }
            }
            if !running.is_empty() {
                return Poll::Pending;
            }
            if next.is_none() {
                return Poll::Ready(Err(last_err));
            }
        }
    })
    .await
}
