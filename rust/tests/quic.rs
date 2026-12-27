//! QUIC as a transport (SPEC 3.2): endpoint, handshake on the first stream, keys for every stream,
//! strangers at the port. Between Go and Rust: interop/quic.ts.
use alligator::*;
use std::net::SocketAddr;
use std::sync::Arc;
use std::sync::atomic::{AtomicBool, AtomicUsize, Ordering::SeqCst};
use std::time::{Duration, Instant};
use tokio::net::UdpSocket;
use tokio::time::timeout;

const CLIENT: [u8; 32] = [1; 32];
const SERVER: [u8; 32] = [2; 32];
const WAIT: Duration = Duration::from_secs(10);

fn local() -> SocketAddr {
    "127.0.0.1:0".parse().unwrap()
}

fn cfg<'a>(p: Profile, seed: &'a [u8; 32], remote: Option<&'a PeerId>) -> HandshakeConfig<'a> {
    HandshakeConfig {
        profile: p,
        app_key: "test",
        net: None,
        seed,
        remote,
        ephemeral: None,
        keys: None,
        kem_random: None,
    }
}

fn opts() -> AcceptOptions {
    AcceptOptions {
        timeout: Duration::from_secs(2),
        failure_delay: Duration::ZERO,
    }
}

fn server_id(p: Profile) -> PeerId {
    create_identity(&SERVER, p).unwrap().peer_id
}

fn open(listen: bool) -> (QuicEndpoint, DhtPackets) {
    open_quic(&quic_options(local(), listen)).unwrap()
}

/// Takes connections until one has finished its handshake; in `pq` the first ones only fetch keys.
async fn accept_one(e: &QuicEndpoint, p: Profile) -> QuicConn {
    let hello = Hello::default();
    loop {
        let i = accept_quic(e).await.expect("listening");
        let c = cfg(p, &SERVER, None);
        if let Ok(c) = accept_quic_hello(i, &c, &opts(), &hello, |_| Ok(()), None).await {
            return c;
        }
    }
}

async fn dial(e: &QuicEndpoint, to: SocketAddr, p: Profile) -> Result<QuicConn, TransportError> {
    let id = server_id(p);
    dial_quic(e, to, &cfg(p, &CLIENT, Some(&id)), &Hello::default()).await
}

/// Two endpoints with a connection, client first.
async fn pair(p: Profile) -> (QuicEndpoint, QuicEndpoint, QuicConn, QuicConn) {
    let ((a, _), (b, _)) = (open(false), open(true));
    let (c, s) = tokio::join!(dial(&a, b.addr, p), accept_one(&b, p));
    (a, b, c.unwrap(), s)
}

async fn echo(from: &QuicConn, to: &QuicConn, msg: &[u8]) {
    let mut a = open_quic_stream(&from.streams).await.unwrap();
    send_quic(&mut a.send, msg).await.unwrap();
    finish_quic(&mut a.send).unwrap();
    let mut b = accept_quic_stream(&to.streams).await.unwrap();
    assert_eq!(a.id, b.id);
    let got = recv_quic(&mut b.recv).await.unwrap().unwrap();
    assert_eq!(recv_quic(&mut b.recv).await, Ok(None));
    send_quic(&mut b.send, &got).await.unwrap();
    finish_quic(&mut b.send).unwrap();
    assert_eq!(recv_quic(&mut a.recv).await, Ok(Some(msg.to_vec())));
    assert_eq!(recv_quic(&mut a.recv).await, Ok(None));
}

async fn handshake_and_streams(p: Profile) {
    let (_a, b, mut c, mut s) = pair(p).await;
    assert_eq!(c.control.remote_peer_id, Some(server_id(p)));
    let client = create_identity(&CLIENT, p).unwrap().peer_id;
    assert_eq!(s.control.remote_peer_id, Some(client));
    assert_eq!(c.control.remote_addr, Some(b.addr));
    // the first stream is an ordinary connection
    for size in [0, 1, MAX_PLAINTEXT] {
        let msg = vec![7; size];
        send(&mut c.control, &msg).await.unwrap();
        assert_eq!(recv(&mut s.control).await.unwrap(), msg);
        send(&mut s.control, &msg).await.unwrap();
        assert_eq!(recv(&mut c.control).await.unwrap(), msg);
    }
    echo(&c, &s, b"from the side that dialed").await;
    echo(&s, &c, &[9; MAX_PLAINTEXT]).await;
    echo(&c, &s, b"another").await;
}

#[tokio::test]
async fn handshake_and_streams_classic() {
    handshake_and_streams(Profile::Classic).await;
}

#[tokio::test]
async fn handshake_and_streams_pq() {
    handshake_and_streams(Profile::Pq).await;
}

#[tokio::test]
async fn a_wrong_app_key_and_a_wrong_peer_fail() {
    let ((a, _), (b, _)) = (open(false), open(true));
    let to = b.addr;
    let serving = tokio::spawn(async move { accept_one(&b, Profile::Classic).await });
    let (right, other) = (
        server_id(Profile::Classic),
        create_identity(&[3; 32], Profile::Classic).unwrap().peer_id,
    );
    let wrong_key = HandshakeConfig {
        app_key: "other",
        ..cfg(Profile::Classic, &CLIENT, Some(&right))
    };
    for c in [wrong_key, cfg(Profile::Classic, &CLIENT, Some(&other))] {
        let start = Instant::now();
        let r = dial_quic(&a, to, &c, &Hello::default()).await;
        assert_eq!(r.err(), Some(TransportError::Handshake));
        assert!(
            start.elapsed() < Duration::from_secs(2),
            "it says no at once"
        );
    }
    let (c, s) = tokio::join!(dial(&a, to, Profile::Classic), serving);
    assert!(c.is_ok() && s.is_ok());
}

#[tokio::test]
async fn both_sides_dial_from_the_port_they_listen_at() {
    let ((a, _), (b, _)) = (open(true), open(true));
    let to_b = async {
        let id = server_id(Profile::Classic);
        let c = cfg(Profile::Classic, &CLIENT, Some(&id));
        dial_quic(&a, b.addr, &c, &Hello::default()).await.unwrap()
    };
    let to_a = async {
        let id = server_id(Profile::Classic);
        let c = cfg(Profile::Classic, &CLIENT, Some(&id));
        dial_quic(&b, a.addr, &c, &Hello::default()).await.unwrap()
    };
    let (at_a, at_b) = (
        accept_one(&a, Profile::Classic),
        accept_one(&b, Profile::Classic),
    );
    let (ab, ba, at_a, at_b) = tokio::join!(to_b, to_a, at_a, at_b);
    assert_eq!(at_b.control.remote_addr, Some(a.addr));
    assert_eq!(at_a.control.remote_addr, Some(b.addr));
    tokio::join!(
        echo(&ab, &at_b, &[1; 50_000]),
        echo(&ba, &at_a, &[2; 50_000])
    );
}

#[tokio::test]
async fn packets_of_the_dht_share_the_port() {
    let ((a, mut dht_a), (b, mut dht_b)) = (open(true), open(true));
    let (c, s) = tokio::join!(
        dial(&a, b.addr, Profile::Classic),
        accept_one(&b, Profile::Classic)
    );
    let (c, s) = (c.unwrap(), s);
    for i in 0..200u8 {
        let msg = [i & 0x3f, i, 3, 4];
        dht_a.socket.send_to(&msg, b.addr).await.unwrap();
        echo(&c, &s, &[i; 1000]).await;
        let got = timeout(WAIT, dht_b.from.recv()).await.unwrap().unwrap();
        assert_eq!(got, (a.addr, msg.to_vec()));
        dht_b.socket.send_to(&msg, got.0).await.unwrap();
        let got = timeout(WAIT, dht_a.from.recv()).await.unwrap().unwrap();
        assert_eq!(got, (b.addr, msg.to_vec()));
    }
}

#[tokio::test]
async fn garbage_at_the_port_changes_nothing() {
    let (_a, b, c, s) = pair(Profile::Classic).await;
    let stranger = UdpSocket::bind(local()).await.unwrap();
    let mut buf = [0u8; 2000];
    for i in 0..2000usize {
        let mut p = vec![0u8; 1 + i % 1400];
        getrandom::fill(&mut p).unwrap();
        match i % 4 {
            0 => p[0] |= 0x40, // short
            1 => {
                p[..5.min(1 + i % 1400)].copy_from_slice(&[0xc3, 0, 0, 0, 1][..5.min(1 + i % 1400)])
            } // Initial
            2 => p[0] |= 0x80, // any version
            _ => {}
        }
        stranger.send_to(&p, b.addr).await.unwrap();
        if i % 100 == 0 {
            echo(&c, &s, b"still here").await;
        }
    }
    echo(&s, &c, b"still here").await;
    // an answer is never longer than what a forged address could be made to pay for
    while let Ok(Ok((n, _))) =
        timeout(Duration::from_millis(200), stranger.recv_from(&mut buf)).await
    {
        assert!(n <= 3 * 1400, "{n}");
    }
}

#[tokio::test]
async fn dialing_where_nobody_listens_leaves_the_endpoint_whole() {
    let ((a, _), (b, _)) = (open(true), open(true));
    let nobody = UdpSocket::bind(local())
        .await
        .unwrap()
        .local_addr()
        .unwrap();
    let start = Instant::now();
    let r = timeout(
        Duration::from_millis(500),
        dial(&a, nobody, Profile::Classic),
    )
    .await;
    assert!(
        r.is_err() || r.unwrap().is_err(),
        "after {:?}",
        start.elapsed()
    );
    let (c, s) = tokio::join!(
        dial(&a, b.addr, Profile::Classic),
        accept_one(&b, Profile::Classic)
    );
    echo(&c.unwrap(), &s, b"it still works").await;
}

/// Passes packets on between dialing endpoints and `to`, counts `Retry` packets, and sends nothing
/// back while `silent`.
async fn relay(to: SocketAddr, silent: Arc<AtomicBool>, retries: Arc<AtomicUsize>) -> SocketAddr {
    let front = Arc::new(UdpSocket::bind(local()).await.unwrap());
    let at = front.local_addr().unwrap();
    tokio::spawn(async move {
        let mut ways = std::collections::HashMap::new();
        let mut buf = [0u8; 65535];
        while let Ok((n, from)) = front.recv_from(&mut buf).await {
            if let std::collections::hash_map::Entry::Vacant(e) = ways.entry(from) {
                let back = Arc::new(UdpSocket::bind(local()).await.unwrap());
                e.insert(back.clone());
                let (front, silent, retries) = (front.clone(), silent.clone(), retries.clone());
                tokio::spawn(async move {
                    let mut buf = [0u8; 65535];
                    while let Ok((n, _)) = back.recv_from(&mut buf).await {
                        retries.fetch_add(usize::from(buf[0] >> 4 == 0xf), SeqCst);
                        if !silent.load(SeqCst) {
                            front.send_to(&buf[..n], from).await.unwrap();
                        }
                    }
                });
            }
            ways[&from].send_to(&buf[..n], to).await.unwrap();
        }
    });
    at
}

#[tokio::test]
async fn many_half_open_connections_cost_newcomers_a_retry() {
    let options = QuicOptions {
        retry_from: 4,
        half_open: 8,
        ..quic_options(local(), true)
    };
    let (b, _dht) = open_quic(&options).unwrap();
    let to = b.addr;
    let (silent, retries) = (
        Arc::new(AtomicBool::new(true)),
        Arc::new(AtomicUsize::new(0)),
    );
    let quiet = relay(to, silent.clone(), retries.clone()).await;
    let mut waiting = Vec::new();
    for _ in 0..4 {
        let (e, _) = open(false); // each from an address of its own
        waiting.push(tokio::spawn(async move {
            dial(&e, quiet, Profile::Classic).await.is_ok()
        }));
    }
    tokio::time::sleep(Duration::from_millis(300)).await;
    assert_eq!(retries.load(SeqCst), 0, "no Retry for the first ones");

    let seen = Arc::new(AtomicUsize::new(0));
    let open_relay = relay(to, Arc::new(AtomicBool::new(false)), seen.clone()).await;
    let (e, _) = open(false);
    let (c, s) = tokio::join!(
        dial(&e, open_relay, Profile::Classic),
        accept_one(&b, Profile::Classic)
    );
    assert_eq!(seen.load(SeqCst), 1, "it had to show its address first");
    echo(&c.unwrap(), &s, b"through a Retry").await;
    waiting.iter().for_each(|w| w.abort());
}

#[tokio::test]
async fn a_connection_without_a_handshake_ends() {
    let ((_a, _), (b, _)) = (open(false), open(true));
    // a stranger that speaks QUIC and our name, but no Noise
    #[allow(deprecated)]
    let stranger = s2n_quic::Client::builder()
        .with_tls(s2n_quic::provider::tls::rustls::Client::new(any_tls()))
        .unwrap()
        .with_io("127.0.0.1:0")
        .unwrap()
        .start()
        .unwrap();
    for streams in [0, 1, 2] {
        let to = s2n_quic::client::Connect::new(b.addr).with_server_name("localhost");
        let mut c = stranger.connect(to).await.unwrap();
        let mut open = Vec::new();
        for _ in 0..streams {
            let mut s = c.open_bidirectional_stream().await.unwrap();
            s.send(vec![0u8, 200, 1].into()).await.unwrap(); // not all of a message
            open.push(s);
        }
        let i = accept_quic(&b).await.unwrap();
        let start = Instant::now();
        let c1 = cfg(Profile::Classic, &SERVER, None);
        let r = accept_quic_hello(i, &c1, &opts(), &Hello::default(), |_| Ok(()), None).await;
        assert!(r.is_err());
        let took = start.elapsed();
        if streams == 2 {
            assert!(
                took < Duration::from_secs(1),
                "a second stream is refused at once: {took:?}"
            );
        } else {
            assert!(
                took >= Duration::from_millis(1900) && took < Duration::from_secs(3),
                "{took:?}"
            );
        }
        let end = timeout(WAIT, c.accept_bidirectional_stream())
            .await
            .unwrap();
        assert!(!matches!(end, Ok(Some(_))), "the connection is closed");
    }
}

#[derive(Debug)]
struct Any;

impl rustls::client::danger::ServerCertVerifier for Any {
    fn verify_server_cert(
        &self,
        _: &rustls::pki_types::CertificateDer<'_>,
        _: &[rustls::pki_types::CertificateDer<'_>],
        _: &rustls::pki_types::ServerName<'_>,
        _: &[u8],
        _: rustls::pki_types::UnixTime,
    ) -> Result<rustls::client::danger::ServerCertVerified, rustls::Error> {
        Ok(rustls::client::danger::ServerCertVerified::assertion())
    }
    fn verify_tls12_signature(
        &self,
        _: &[u8],
        _: &rustls::pki_types::CertificateDer<'_>,
        _: &rustls::DigitallySignedStruct,
    ) -> Result<rustls::client::danger::HandshakeSignatureValid, rustls::Error> {
        Ok(rustls::client::danger::HandshakeSignatureValid::assertion())
    }
    fn verify_tls13_signature(
        &self,
        _: &[u8],
        _: &rustls::pki_types::CertificateDer<'_>,
        _: &rustls::DigitallySignedStruct,
    ) -> Result<rustls::client::danger::HandshakeSignatureValid, rustls::Error> {
        Ok(rustls::client::danger::HandshakeSignatureValid::assertion())
    }
    fn supported_verify_schemes(&self) -> Vec<rustls::SignatureScheme> {
        vec![rustls::SignatureScheme::ECDSA_NISTP256_SHA256]
    }
}

fn any_tls() -> rustls::ClientConfig {
    let p = Arc::new(rustls::crypto::aws_lc_rs::default_provider());
    let mut c = rustls::ClientConfig::builder_with_provider(p)
        .with_protocol_versions(&[&rustls::version::TLS13])
        .unwrap()
        .dangerous()
        .with_custom_certificate_verifier(Arc::new(Any))
        .with_no_client_auth();
    c.alpn_protocols = vec![b"alligator/2".to_vec()];
    c
}

#[tokio::test]
async fn an_altered_message_ends_the_connection() {
    let (_a, _b, mut c, mut s) = pair(Profile::Classic).await;
    let mut a = open_quic_stream(&c.streams).await.unwrap();
    send_quic(&mut a.send, b"right").await.unwrap();
    let mut b = accept_quic_stream(&s.streams).await.unwrap();
    assert!(recv_quic(&mut b.recv).await.unwrap().is_some());
    // a message in clear on the first stream, whose keys are its own too
    tokio::io::AsyncWriteExt::write_all(
        &mut c.control.stream,
        &[
            0, 20, 1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11, 12, 13, 14, 15, 16, 17, 18, 19, 20,
        ],
    )
    .await
    .unwrap();
    assert_eq!(recv(&mut s.control).await, Err(TransportError::Connection));
}

#[tokio::test]
async fn the_port_is_free_again_at_the_end() {
    let (a, b, c, s) = pair(Profile::Classic).await;
    let (at_a, at_b) = (a.addr, b.addr);
    drop((a, b, c, s));
    let end = Instant::now() + WAIT;
    for at in [at_a, at_b] {
        while std::net::UdpSocket::bind(at).is_err() {
            assert!(Instant::now() < end, "{at} is still in use");
            tokio::time::sleep(Duration::from_millis(50)).await;
        }
    }
}

/// The room for what arrives, as Linux gives it to a socket: `net.core.rmem_max`, where that can be read
/// (not in a container). PLANUNG QU4zzb.
#[test]
fn a_small_buffer_is_named_under_linux() {
    let got = small_quic_buffer();
    let max = std::fs::read_to_string("/proc/sys/net/core/rmem_max");
    if let Some(max) = max.ok().and_then(|s| s.trim().parse::<usize>().ok()) {
        assert_eq!(got, (max < 4 << 20).then_some(max));
    } else if !cfg!(target_os = "linux") {
        assert_eq!(got, None);
    }
}
