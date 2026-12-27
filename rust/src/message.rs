//! Message transports (SPEC 3, 3.1): a transport that carries whole Noise messages
//! (WebSocket, later WebTransport) is shaped like the byte streams of the other transports.
//! Towards handshake and call layer every message gets its 2-byte length again, only inside
//! the process, never on the wire. So handshake, backpressure, half-close and limits stay the
//! same for every transport (PLANUNG WS.1). Like `relay_stream` (12.3).

use crate::transport::{BoxStream, MAX_NOISE_MESSAGE, TransportError};
use std::future::Future;
use std::net::SocketAddr;
use std::pin::Pin;
use std::sync::Arc;
use std::sync::atomic::{AtomicBool, Ordering};
use std::task::{Context, Poll};
use tokio::io::{AsyncRead, AsyncReadExt, AsyncWrite, AsyncWriteExt, DuplexStream, ReadBuf};
use tokio::sync::oneshot;

/// Receiving side of a message transport.
pub trait MessageRead: Send + 'static {
    /// The next whole message; `Ok(None)` when the other side has ended its direction.
    fn read_message(
        &mut self,
    ) -> impl Future<Output = Result<Option<Vec<u8>>, TransportError>> + Send;
}

/// Sending side of a message transport.
pub trait MessageWrite: Send + 'static {
    /// Sends one message of 1 to 65535 bytes.
    fn write_message(
        &mut self,
        msg: &[u8],
    ) -> impl Future<Output = Result<(), TransportError>> + Send;
    /// Ends the own direction; messages of the other side still arrive.
    fn close_write(&mut self) -> impl Future<Output = Result<(), TransportError>> + Send;
    /// The connection dropped its end (hard close): end the transport without a goodbye.
    fn abort(&mut self) -> impl Future<Output = ()> + Send {
        async {}
    }
}

/// Bytes held between transport and connection per direction: one whole message with its
/// length, so a connection that does not read stops the transport (backpressure, 6.5).
const BUFFER: usize = MAX_NOISE_MESSAGE + 2;

/// The connection's end of the adapter; dropping it ends the transport too.
struct MessageStreamEnd {
    inner: DuplexStream,
    /// own address of the TCP connection below
    local: Option<SocketAddr>,
    _gone: oneshot::Sender<()>,
    dropped: Arc<AtomicBool>,
}

/// Was the stream made by [`message_stream`], as for WebSocket?
pub(crate) fn is_message_stream(s: &BoxStream) -> bool {
    (**s).as_any().is::<MessageStreamEnd>() // not the box itself, which is a stream too
}

/// The own address of a stream over TCP, WebSocket included.
pub(crate) fn stream_addr(s: &BoxStream) -> Option<SocketAddr> {
    let any = (**s).as_any();
    match any.downcast_ref::<tokio::net::TcpStream>() {
        Some(tcp) => tcp.local_addr().ok(),
        None => any.downcast_ref::<MessageStreamEnd>()?.local,
    }
}

impl Drop for MessageStreamEnd {
    fn drop(&mut self) {
        // before `inner` goes: the pump that then reads the end knows it was a drop
        self.dropped.store(true, Ordering::SeqCst);
    }
}

impl AsyncRead for MessageStreamEnd {
    fn poll_read(
        self: Pin<&mut Self>,
        cx: &mut Context<'_>,
        buf: &mut ReadBuf<'_>,
    ) -> Poll<std::io::Result<()>> {
        Pin::new(&mut self.get_mut().inner).poll_read(cx, buf)
    }
}

impl AsyncWrite for MessageStreamEnd {
    fn poll_write(
        self: Pin<&mut Self>,
        cx: &mut Context<'_>,
        buf: &[u8],
    ) -> Poll<std::io::Result<usize>> {
        Pin::new(&mut self.get_mut().inner).poll_write(cx, buf)
    }
    fn poll_flush(self: Pin<&mut Self>, cx: &mut Context<'_>) -> Poll<std::io::Result<()>> {
        Pin::new(&mut self.get_mut().inner).poll_flush(cx)
    }
    fn poll_shutdown(self: Pin<&mut Self>, cx: &mut Context<'_>) -> Poll<std::io::Result<()>> {
        Pin::new(&mut self.get_mut().inner).poll_shutdown(cx)
    }
}

/// Shapes a message transport like a byte stream with 2-byte lengths, for
/// `initiate_stream`, `accept_hello_stream` and `connect_hello_with`. A message of the other
/// side with length 0 or above 65535 bytes is passed on as length 0, which the connection
/// treats as a connection error (5.1), like over TCP.
pub fn message_stream<R: MessageRead, W: MessageWrite>(r: R, w: W) -> BoxStream {
    message_stream_from(r, w, None)
}

/// [`message_stream`] over a TCP connection with this own address.
pub(crate) fn message_stream_from<R: MessageRead, W: MessageWrite>(
    mut r: R,
    mut w: W,
    local: Option<SocketAddr>,
) -> BoxStream {
    let (app, pumps) = tokio::io::duplex(BUFFER);
    let (mut rd, mut wr) = tokio::io::split(pumps);
    let (gone_tx, mut gone_rx) = oneshot::channel::<()>();
    let dropped = Arc::new(AtomicBool::new(false));
    let dropped2 = dropped.clone();
    // connection -> transport; ends with the own end (half-close), when the connection is
    // dropped (hard close) or an error
    tokio::spawn(async move {
        loop {
            let mut l = [0u8; 2];
            match rd.read(&mut l[..1]).await {
                Ok(0) if dropped2.load(Ordering::SeqCst) => {
                    w.abort().await;
                    return;
                }
                Ok(0) => {
                    let _ = w.close_write().await;
                    return;
                }
                Ok(_) => {}
                Err(_) => return,
            }
            if rd.read_exact(&mut l[1..]).await.is_err() {
                return;
            }
            let n = u16::from_be_bytes(l) as usize;
            if n == 0 {
                return;
            }
            let mut b = vec![0u8; n];
            if rd.read_exact(&mut b).await.is_err() || w.write_message(&b).await.is_err() {
                return;
            }
        }
    });
    // transport -> connection; ends with the other side's end, an error or when the
    // connection is dropped
    tokio::spawn(async move {
        loop {
            let m = tokio::select! {
                m = r.read_message() => m,
                _ = &mut gone_rx => return,
            };
            match m {
                Ok(Some(m)) if !m.is_empty() && m.len() <= MAX_NOISE_MESSAGE => {
                    let mut b = Vec::with_capacity(2 + m.len());
                    b.extend_from_slice(&(m.len() as u16).to_be_bytes());
                    b.extend_from_slice(&m);
                    if wr.write_all(&b).await.is_err() {
                        return;
                    }
                }
                Ok(Some(_)) => {
                    let _ = wr.write_all(&[0, 0]).await; // invalid length (5.1)
                    return;
                }
                Ok(None) => {
                    let _ = wr.shutdown().await;
                    return;
                }
                Err(_) => {
                    // connection error of the transport: length 0 makes it one for the
                    // connection too (5.1), which then drops its end
                    let _ = wr.write_all(&[0, 0]).await;
                    return;
                }
            }
        }
    });
    Box::new(MessageStreamEnd {
        inner: app,
        local,
        _gone: gone_tx,
        dropped,
    })
}
