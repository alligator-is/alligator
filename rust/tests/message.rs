//! Message transports (PLANUNG WS.1): handshake and messages over an in-memory transport
//! that carries whole messages, through `message_stream`.

use alligator::*;
use std::net::SocketAddr;
use std::sync::{Arc, Mutex};
use tokio::io::{AsyncReadExt, AsyncWriteExt};
use tokio::sync::mpsc;

const S1: [u8; 32] = [1; 32];
const S2: [u8; 32] = [2; 32];

/// `None` ends the direction.
type Msg = Option<Vec<u8>>;

struct ChanRead(mpsc::Receiver<Msg>);
struct ChanWrite {
    tx: mpsc::Sender<Msg>,
    sent: Arc<Mutex<Vec<usize>>>,
}

impl MessageRead for ChanRead {
    async fn read_message(&mut self) -> Result<Option<Vec<u8>>, TransportError> {
        match self.0.recv().await {
            Some(m) => Ok(m),
            None => Err(TransportError::Closed),
        }
    }
}

impl MessageWrite for ChanWrite {
    async fn write_message(&mut self, msg: &[u8]) -> Result<(), TransportError> {
        self.sent.lock().unwrap().push(msg.len());
        self.tx
            .send(Some(msg.to_vec()))
            .await
            .map_err(|_| TransportError::Closed)
    }
    async fn close_write(&mut self) -> Result<(), TransportError> {
        self.tx.send(None).await.map_err(|_| TransportError::Closed)
    }
}

/// Both ends of a new in-memory transport: sizes sent by each side, a sender that injects
/// messages towards the server, and the server's byte stream.
struct Link {
    client: Option<BoxStream>,
    server: Option<BoxStream>,
    client_sent: Arc<Mutex<Vec<usize>>>,
    server_sent: Arc<Mutex<Vec<usize>>>,
    to_server: mpsc::Sender<Msg>,
}

fn link() -> Link {
    let (c2s, s_in) = mpsc::channel(8);
    let (s2c, c_in) = mpsc::channel(8);
    let (client_sent, server_sent) = (Arc::default(), Arc::default());
    Link {
        client: Some(message_stream(
            ChanRead(c_in),
            ChanWrite {
                tx: c2s.clone(),
                sent: Arc::clone(&client_sent),
            },
        )),
        server: Some(message_stream(
            ChanRead(s_in),
            ChanWrite {
                tx: s2c,
                sent: Arc::clone(&server_sent),
            },
        )),
        client_sent,
        server_sent,
        to_server: c2s,
    }
}

fn cfg<'a>(seed: &'a [u8; 32], remote: Option<&'a PeerId>) -> HandshakeConfig<'a> {
    HandshakeConfig {
        profile: Profile::Pq,
        app_key: "test",
        seed,
        remote,
        ephemeral: None,
        keys: None,
        kem_random: None,
        net: None,
    }
}

fn hello() -> Hello {
    Hello {
        manifest_hash: vec![0; HASH_SIZE],
        ..Hello::default()
    }
}

struct Pair {
    c: SecureConn,
    s: SecureConn,
    client_sent: Arc<Mutex<Vec<usize>>>,
    server_sent: Arc<Mutex<Vec<usize>>>,
    to_server: mpsc::Sender<Msg>,
}

/// Connects with HELLOs in profile pq (the first connection may fetch the static key, 4.1).
async fn pair() -> Pair {
    let server_id = create_identity(&S2, Profile::Pq).unwrap().peer_id;
    let (acc_tx, mut acc_rx) = mpsc::unbounded_channel();
    let last: Arc<Mutex<Option<Link>>> = Arc::default();
    let addr: SocketAddr = "192.0.2.1:443".parse().unwrap();
    let c = connect_hello_with(
        || {
            let mut l = link();
            let server = l.server.take().unwrap();
            let client = l.client.take().unwrap();
            *last.lock().unwrap() = Some(l);
            let acc_tx = acc_tx.clone();
            tokio::spawn(async move {
                let opts = AcceptOptions {
                    failure_delay: std::time::Duration::ZERO,
                    ..AcceptOptions::default()
                };
                let r =
                    accept_hello_stream(server, None, &cfg(&S2, None), &opts, &hello(), |_| Ok(()))
                        .await;
                let _ = acc_tx.send(r);
            });
            async move { Ok((client, Some(addr))) }
        },
        &cfg(&S1, Some(&server_id)),
        &hello(),
    )
    .await
    .unwrap();
    let s = loop {
        if let Ok(s) = acc_rx.recv().await.unwrap() {
            break s;
        }
    };
    let l = last.lock().unwrap().take().unwrap();
    Pair {
        c,
        s,
        client_sent: l.client_sent,
        server_sent: l.server_sent,
        to_server: l.to_server,
    }
}

#[tokio::test]
async fn handshake_and_messages_one_noise_message_per_message() {
    let mut p = pair().await;
    assert_eq!(p.c.remote_addr, Some("192.0.2.1:443".parse().unwrap()));
    send(&mut p.c, &[1, 2, 3]).await.unwrap();
    assert_eq!(recv(&mut p.s).await.unwrap(), vec![1, 2, 3]);
    send(&mut p.s, &vec![9; MAX_PLAINTEXT]).await.unwrap();
    assert_eq!(recv(&mut p.c).await.unwrap().len(), MAX_PLAINTEXT);
    // no length prefix on the wire: one message per Noise message
    assert_eq!(*p.client_sent.lock().unwrap().last().unwrap(), 3 + 16);
    assert_eq!(
        *p.server_sent.lock().unwrap().last().unwrap(),
        MAX_NOISE_MESSAGE
    );
}

#[tokio::test]
async fn half_close_reaches_the_other_side() {
    let mut p = pair().await;
    p.c.stream.shutdown().await.unwrap();
    assert_eq!(recv(&mut p.s).await, Err(TransportError::Closed));
    send(&mut p.s, &[7]).await.unwrap();
    assert_eq!(recv(&mut p.c).await.unwrap(), vec![7]);
}

#[tokio::test]
async fn empty_or_too_large_message_is_a_connection_error() {
    for bad in [Vec::new(), vec![0u8; MAX_NOISE_MESSAGE + 1]] {
        let mut p = pair().await;
        p.to_server.send(Some(bad)).await.unwrap();
        assert_eq!(recv(&mut p.s).await, Err(TransportError::Connection));
    }
}

#[tokio::test]
async fn split_and_joined_writes_become_whole_messages() {
    let mut l = link();
    let (mut a, mut b) = (l.client.take().unwrap(), l.server.take().unwrap());
    a.write_all(&[0, 3, 1]).await.unwrap();
    a.write_all(&[2, 3, 0, 1, 4, 0]).await.unwrap();
    a.write_all(&[2, 5, 6]).await.unwrap();
    let mut got = [0u8; 12];
    b.read_exact(&mut got).await.unwrap();
    assert_eq!(got, [0, 3, 1, 2, 3, 0, 1, 4, 0, 2, 5, 6]);
    assert_eq!(*l.client_sent.lock().unwrap(), vec![3, 1, 2]);
}

#[tokio::test]
async fn dropping_the_connection_ends_the_transport() {
    let (c2s, s_in) = mpsc::channel::<Msg>(8);
    let (_s2c, c_in) = mpsc::channel::<Msg>(8);
    let stream = message_stream(
        ChanRead(c_in),
        ChanWrite {
            tx: c2s,
            sent: Arc::default(),
        },
    );
    drop(stream);
    // both pumps end and drop their halves: a hard close (abort), not the end of the own
    // direction (PLANUNG WSB14); the other side sees the transport gone
    let mut s_in = s_in;
    assert_eq!(s_in.recv().await, None, "transport dropped without own end");
}
