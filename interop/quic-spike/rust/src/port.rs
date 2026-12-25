//! One UDP port for QUIC and the DHT (PLANUNG QU4h): a thin layer around the socket of `quinn`
//! that takes out the packets whose first two bits are 0. Here they are only sent back.
use std::io::{self, IoSliceMut};
use std::net::SocketAddr;
use std::pin::Pin;
use std::sync::Arc;
use std::task::{Context, Poll, ready};

use quinn::udp::{RecvMeta, Transmit};
use quinn::{AsyncUdpSocket, UdpPoller};

#[derive(Debug)]
pub struct SharedPort(pub Arc<dyn AsyncUdpSocket>);

impl AsyncUdpSocket for SharedPort {
    fn create_io_poller(self: Arc<Self>) -> Pin<Box<dyn UdpPoller>> {
        self.0.clone().create_io_poller()
    }

    fn try_send(&self, transmit: &Transmit) -> io::Result<()> {
        self.0.try_send(transmit)
    }

    fn poll_recv(
        &self,
        cx: &mut Context,
        bufs: &mut [IoSliceMut<'_>],
        meta: &mut [RecvMeta],
    ) -> Poll<io::Result<usize>> {
        let n = ready!(self.0.poll_recv(cx, bufs, meta))?;
        for (buf, m) in bufs.iter_mut().zip(meta.iter_mut()).take(n) {
            // one buffer may hold several packets of the same size (GRO)
            let (mut from, mut kept) = (0, 0);
            while from < m.len {
                let end = (from + m.stride).min(m.len);
                if buf[from] & 0xc0 == 0 {
                    let back = Transmit {
                        destination: m.addr,
                        ecn: None,
                        contents: &buf[from..end],
                        segment_size: None,
                        src_ip: None,
                    };
                    self.0.try_send(&back).ok();
                } else {
                    buf.copy_within(from..end, kept);
                    kept += end - from;
                }
                from = end;
            }
            m.len = kept; // 0: quinn skips the buffer
        }
        Poll::Ready(Ok(n))
    }

    fn local_addr(&self) -> io::Result<SocketAddr> {
        self.0.local_addr()
    }

    fn max_transmit_segments(&self) -> usize {
        self.0.max_transmit_segments()
    }

    fn max_receive_segments(&self) -> usize {
        self.0.max_receive_segments()
    }

    fn may_fragment(&self) -> bool {
        self.0.may_fragment()
    }
}
