use alligator::*;
use std::time::Duration;
use tokio::io::AsyncWriteExt;
use tokio::net::TcpListener;

const S1: [u8; 32] = [1; 32];
const S2: [u8; 32] = [2; 32];

fn server_id() -> PeerId {
    create_identity(&S2, Profile::Classic).unwrap().peer_id
}

fn client_cfg<'a>(remote: &'a PeerId, app_key: &'a str) -> HandshakeConfig<'a> {
    HandshakeConfig {
        profile: Profile::Classic,
        app_key,
        seed: &S1,
        remote: Some(remote),
        ephemeral: None,
        keys: None,
        kem_random: None,
        net: None,
    }
}

fn server_cfg() -> HandshakeConfig<'static> {
    HandshakeConfig {
        profile: Profile::Classic,
        app_key: "test",
        seed: &S2,
        remote: None,
        ephemeral: None,
        keys: None,
        kem_random: None,
        net: None,
    }
}

fn opts() -> AcceptOptions {
    AcceptOptions {
        timeout: Duration::from_secs(10),
        failure_delay: Duration::ZERO,
    }
}

/// Starts a server that accepts one connection; returns address and result.
async fn serve(
    opts: AcceptOptions,
    accept_hello: bool,
) -> (
    String,
    tokio::task::JoinHandle<Result<(SecureConn, Vec<u8>), TransportError>>,
) {
    let ln = TcpListener::bind("127.0.0.1:0").await.unwrap();
    let addr = ln.local_addr().unwrap().to_string();
    let h = tokio::spawn(async move {
        let (stream, _) = ln.accept().await.unwrap();
        let mut got = Vec::new();
        let c = accept(stream, &server_cfg(), &opts, |h, _rs| {
            got = h.to_vec();
            if accept_hello {
                Ok(b"hello-r".to_vec())
            } else {
                Err(())
            }
        })
        .await?;
        Ok((c, got))
    });
    (addr, h)
}

#[tokio::test]
async fn handshake_and_messages_up_to_65519_bytes() {
    let remote = server_id();
    let (addr, h) = serve(opts(), true).await;
    let (mut c, hello_r) = connect(&addr, &client_cfg(&remote, "test"), b"hello-i")
        .await
        .unwrap();
    let (mut s, hello_i) = h.await.unwrap().unwrap();
    assert_eq!(hello_i, b"hello-i");
    assert_eq!(hello_r, b"hello-r");
    let me = create_identity(&S1, Profile::Classic).unwrap().peer_id;
    assert_eq!(s.remote_static, peer_id_x25519(&me).unwrap().to_vec());
    for n in [0usize, 1, 1000, MAX_PLAINTEXT] {
        let msg = vec![n as u8; n];
        send(&mut c, &msg).await.unwrap();
        assert_eq!(recv(&mut s).await.unwrap(), msg);
        send(&mut s, &msg).await.unwrap();
        assert_eq!(recv(&mut c).await.unwrap(), msg);
    }
    assert_eq!(
        send(&mut c, &vec![0; MAX_PLAINTEXT + 1]).await,
        Err(TransportError::MessageTooLarge)
    );
}

#[tokio::test]
async fn mac_error_closes_the_connection() {
    let remote = server_id();
    let (addr, h) = serve(opts(), true).await;
    let (mut c, _) = connect(&addr, &client_cfg(&remote, "test"), b"x")
        .await
        .unwrap();
    let (mut s, _) = h.await.unwrap().unwrap();
    write_frame(&mut c.stream, &[7u8; 40]).await.unwrap();
    assert_eq!(recv(&mut s).await.err(), Some(TransportError::Connection));
    assert_eq!(recv(&mut c).await.err(), Some(TransportError::Closed));
}

/// The nonce does not move on after a MAC error: the next message could still be opened.
#[tokio::test]
async fn nothing_is_read_any_more_after_a_mac_error() {
    let remote = server_id();
    let (addr, h) = serve(opts(), true).await;
    let (mut c, _) = connect(&addr, &client_cfg(&remote, "test"), b"x")
        .await
        .unwrap();
    let (mut s, _) = h.await.unwrap().unwrap();
    write_frame(&mut c.stream, &[7u8; 40]).await.unwrap();
    send(&mut c, b"after it").await.unwrap();
    for _ in 0..2 {
        assert_eq!(recv(&mut s).await.err(), Some(TransportError::Connection));
    }
    // the same for the first message (HS1)
    let (addr, h) = serve(opts(), true).await;
    let (mut c, _) = connect(&addr, &client_cfg(&remote, "test"), b"x")
        .await
        .unwrap();
    let (mut s, _) = h.await.unwrap().unwrap();
    write_frame(&mut c.stream, &[7u8; 40]).await.unwrap();
    send(&mut c, b"after it").await.unwrap();
    let wait = Duration::from_secs(5);
    assert!(await_peer(&mut s, wait).await.is_err());
    assert!(recv(&mut s).await.is_err());
}

#[tokio::test]
async fn length_zero_is_a_connection_error() {
    let remote = server_id();
    let (addr, h) = serve(opts(), true).await;
    let (mut c, _) = connect(&addr, &client_cfg(&remote, "test"), b"x")
        .await
        .unwrap();
    let (mut s, _) = h.await.unwrap().unwrap();
    c.stream.write_all(&[0, 0]).await.unwrap();
    assert_eq!(recv(&mut s).await.err(), Some(TransportError::Connection));
}

#[tokio::test]
async fn wrong_app_key_fails_silently() {
    let remote = server_id();
    let (addr, h) = serve(opts(), true).await;
    assert_eq!(
        connect(&addr, &client_cfg(&remote, "wrong"), b"x")
            .await
            .err(),
        Some(TransportError::Handshake)
    );
    assert_eq!(h.await.unwrap().err(), Some(TransportError::Handshake));
}

#[tokio::test]
async fn rejection_by_the_responder() {
    let remote = server_id();
    let (addr, h) = serve(opts(), false).await;
    assert!(
        connect(&addr, &client_cfg(&remote, "test"), b"x")
            .await
            .is_err()
    );
    assert!(h.await.unwrap().is_err());
}

#[tokio::test]
async fn handshake_timeout() {
    let o = AcceptOptions {
        timeout: Duration::from_millis(200),
        failure_delay: Duration::ZERO,
    };
    let (addr, h) = serve(o, true).await;
    let _idle = tokio::net::TcpStream::connect(&addr).await.unwrap();
    let r = tokio::time::timeout(Duration::from_secs(3), h)
        .await
        .expect("no timeout");
    assert_eq!(r.unwrap().err(), Some(TransportError::Handshake));
}
