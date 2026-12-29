//! A connection over TCP whose other side is gone ends with a reset (PLANUNG CI32). With an
//! ordinary close the system goes on for minutes: it repeats what was never acknowledged, and a
//! new Linux (seen with 7.3, not with 6.6) keeps the FIN back until then. The router of the other
//! side sees no end and holds the port for the old address for 5 more minutes; hole punching from
//! this port fails that long.
//!
//! Same in Go (`reset_linux.go`). TS never dials from its listening port and cannot ask the system.

use std::pin::Pin;
use std::task::{Context, Poll};

use tokio::io::{AsyncRead, AsyncWrite, ReadBuf};

use crate::transport::BoxStream;

/// That many repetitions in a row without an answer. The system waits longer before each one and
/// measures the way for it, so a slow other side gets there later than a fast one.
#[cfg(target_os = "linux")]
const RESET_AFTER_RETRIES: u8 = 3;

/// The stream of a running connection. Its end is a reset if the other side acknowledges nothing any
/// more; one that is only slow still gets everything, as after any other close.
pub(crate) struct RunningStream(pub(crate) BoxStream);

impl Drop for RunningStream {
    fn drop(&mut self) {
        #[cfg(target_os = "linux")]
        if let Some(tcp) = (*self.0).as_any().downcast_ref::<tokio::net::TcpStream>()
            && retries(tcp).is_some_and(|n| n >= RESET_AFTER_RETRIES)
        {
            socket2::SockRef::from(tcp)
                .set_linger(Some(std::time::Duration::ZERO))
                .ok();
        }
    }
}

/// How often the system has repeated the oldest segment that is not acknowledged; 0 without one.
#[cfg(target_os = "linux")]
fn retries(tcp: &tokio::net::TcpStream) -> Option<u8> {
    use std::ffi::{c_int, c_void};
    use std::os::fd::AsRawFd;
    // without an extra crate (the C library is part of the system)
    unsafe extern "C" {
        fn getsockopt(
            fd: c_int,
            level: c_int,
            name: c_int,
            value: *mut c_void,
            len: *mut u32,
        ) -> c_int;
    }
    const IPPROTO_TCP: c_int = 6;
    const TCP_INFO: c_int = 11;
    // the first bytes of `struct tcp_info`: state, state of the congestion control, retransmits
    let mut info = [0u8; 8];
    let mut len = info.len() as u32;
    // SAFETY: the system writes at most `len` bytes into `info`
    let r = unsafe {
        getsockopt(
            tcp.as_raw_fd(),
            IPPROTO_TCP,
            TCP_INFO,
            info.as_mut_ptr().cast(),
            &mut len,
        )
    };
    (r == 0 && len >= 3).then_some(info[2])
}

impl AsyncRead for RunningStream {
    fn poll_read(
        mut self: Pin<&mut Self>,
        cx: &mut Context<'_>,
        buf: &mut ReadBuf<'_>,
    ) -> Poll<std::io::Result<()>> {
        Pin::new(&mut *self.0).poll_read(cx, buf)
    }
}

impl AsyncWrite for RunningStream {
    fn poll_write(
        mut self: Pin<&mut Self>,
        cx: &mut Context<'_>,
        buf: &[u8],
    ) -> Poll<std::io::Result<usize>> {
        Pin::new(&mut *self.0).poll_write(cx, buf)
    }

    fn poll_write_vectored(
        mut self: Pin<&mut Self>,
        cx: &mut Context<'_>,
        bufs: &[std::io::IoSlice<'_>],
    ) -> Poll<std::io::Result<usize>> {
        Pin::new(&mut *self.0).poll_write_vectored(cx, bufs)
    }

    fn is_write_vectored(&self) -> bool {
        self.0.is_write_vectored()
    }

    fn poll_flush(mut self: Pin<&mut Self>, cx: &mut Context<'_>) -> Poll<std::io::Result<()>> {
        Pin::new(&mut *self.0).poll_flush(cx)
    }

    fn poll_shutdown(mut self: Pin<&mut Self>, cx: &mut Context<'_>) -> Poll<std::io::Result<()>> {
        Pin::new(&mut *self.0).poll_shutdown(cx)
    }
}
