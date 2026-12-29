//! The end of a connection whose other side is gone (PLANUNG CI32). Only Linux says how often it has
//! repeated something.
#![cfg(target_os = "linux")]

use alligator::*;
use std::ffi::{c_int, c_void};
use std::os::fd::AsRawFd;
use std::time::Duration;
use tokio::io::AsyncReadExt;
use tokio::net::{TcpListener, TcpStream};

static S1: [u8; 32] = [1; 32];
static S2: [u8; 32] = [2; 32];

fn config<'a>(seed: &'a [u8; 32], remote: Option<&'a PeerId>) -> HandshakeConfig<'a> {
    HandshakeConfig {
        profile: Profile::Classic,
        app_key: "test",
        seed,
        remote,
        ephemeral: None,
        keys: None,
        kem_random: None,
        net: None,
    }
}

/// The state of the socket from the port `local` to the port `remote`, as the system shows it.
fn socket_state(local: u16, remote: u16) -> Option<String> {
    let all = std::fs::read_to_string("/proc/net/tcp").unwrap();
    all.lines().find_map(|l| {
        let f: Vec<&str> = l.split_whitespace().collect();
        let ends = |i: usize, port: u16| {
            f.get(i)
                .is_some_and(|a| a.ends_with(&format!(":{port:04X}")))
        };
        (ends(1, local) && ends(2, remote)).then(|| f[3].to_string())
    })
}

/// Drops everything that arrives at the socket, as if its computer had left the net: packets begin
/// with a TTL of 64, and it takes only those with 255. A packet filter would need special rights on a
/// new Linux.
fn deafen(tcp: &TcpStream) {
    // without an extra crate (the C library is part of the system)
    unsafe extern "C" {
        fn setsockopt(
            fd: c_int,
            level: c_int,
            name: c_int,
            value: *const c_void,
            len: u32,
        ) -> c_int;
    }
    const IPPROTO_IP: c_int = 0;
    const IP_MINTTL: c_int = 21;
    let hops: c_int = 255;
    // SAFETY: the system reads one `c_int`
    let r = unsafe {
        setsockopt(
            tcp.as_raw_fd(),
            IPPROTO_IP,
            IP_MINTTL,
            (&raw const hops).cast(),
            size_of::<c_int>() as u32,
        )
    };
    assert_eq!(r, 0, "{}", std::io::Error::last_os_error());
}

/// A connection that gives way to a newer one of the same peer (5.2); `gone`: everything that arrives
/// at the other side is dropped, as if its computer had left the net.
async fn replaced(gone: bool) {
    let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
    let addr = listener.local_addr().unwrap();
    let server = create_identity(&S2, Profile::Classic).unwrap().peer_id;
    let (own, other, hello) = (
        config(&S2, None),
        config(&S1, Some(&server)),
        Hello::default(),
    );
    let opts = AcceptOptions::default();
    let accept = async {
        let (stream, remote) = listener.accept().await.unwrap();
        let sc = accept_hello(stream, &own, &opts, &hello, |_| Ok(())).await;
        (sc.unwrap(), remote.port())
    };
    // the initiator may say $goaway at once
    let ((mut sc, port), dialed) = tokio::join!(accept, connect_hello(addr, &other, &hello));
    let s = serve_rpc(dialed.unwrap(), None, RpcConfig::default());
    if gone {
        deafen((*sc.stream).as_any().downcast_ref().unwrap());
    }
    goaway_rpc(&s, GOAWAY_DUPLICATE, DEFAULT_DRAIN_GRACE, None);
    tokio::time::timeout(Duration::from_secs(15), rpc_done(&s))
        .await
        .expect("not closed");
    if gone {
        tokio::time::sleep(Duration::from_millis(200)).await; // the reader lets go of the socket
        let state = socket_state(port, addr.port());
        assert_eq!(
            state, None,
            "the system still tries to reach the other side"
        );
        return;
    }
    // one that is still there gets everything, and then the end
    recv(&mut sc).await.expect("no $goaway");
    let end = sc.stream.read(&mut [0; 1]).await;
    assert_eq!(end.expect("a reset instead of the end"), 0);
}

#[tokio::test]
async fn connection_ends_with_a_reset_once_the_other_side_is_gone() {
    replaced(true).await;
}

#[tokio::test]
async fn a_side_that_is_still_there_gets_everything() {
    replaced(false).await;
}
