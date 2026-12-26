//! For tests that run over TCP and once more over QUIC.

use alligator::*;
use std::cell::Cell;
use std::sync::Arc;
use tokio::net::TcpListener;

thread_local!(static QUIC: Cell<bool> = const { Cell::new(false) });

/// Runs a test on this thread with `serve` and `connect` over QUIC.
pub fn quic(test: fn()) {
    struct Reset;
    impl Drop for Reset {
        fn drop(&mut self) {
            QUIC.set(false);
        }
    }
    let _reset = Reset;
    QUIC.set(true);
    test();
}

/// The named tests of a file once more over QUIC (SPEC 5.6). Not among them: those that write frames by
/// hand or look at a transport of their own; quic_calls.rs has the like for QUIC.
macro_rules! over_quic {
    ($($name:ident),+ $(,)?) => {
        mod over_quic {
            $(#[test]
            fn $name() {
                crate::over::quic(crate::$name);
            })+
        }
    };
}

/// Starts a node on a port of its own and gives its address.
pub async fn serve(service: Arc<Service>, cfg: NodeConfig) -> String {
    let any = "127.0.0.1:0";
    if QUIC.get() {
        let (e, _) = open_quic(&quic_options(any.parse().unwrap(), true)).unwrap();
        let addr = e.addr.to_string();
        tokio::spawn(async move { serve_quic(&e, service, cfg).await });
        return addr;
    }
    let ln = TcpListener::bind(any).await.unwrap();
    let addr = ln.local_addr().unwrap().to_string();
    tokio::spawn(serve_listener(ln, service, cfg));
    addr
}

/// Dials a node over the transport it listens at.
pub async fn connect(
    addr: &str,
    cfg: &HandshakeConfig<'_>,
    hello: &Hello,
) -> Result<SecureConn, TransportError> {
    if !QUIC.get() {
        return connect_hello(addr, cfg, hello).await;
    }
    let (e, _) = open_quic(&quic_options("127.0.0.1:0".parse().unwrap(), false)).unwrap();
    let c = dial_quic(&e, addr.parse().unwrap(), cfg, hello).await?;
    tokio::spawn(async move {
        let _open = e;
        std::future::pending::<()>().await
    });
    Ok(c.control)
}
