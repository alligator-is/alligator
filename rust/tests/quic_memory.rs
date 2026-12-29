//! What a stream costs before a whole CALL has come over it (SPEC 5.6, 9.2, PLANUNG QU6a): the other side opens all it
//! may and only sends the length of a message. Same test as go/quic_memory_test.go. The only test of this file: it
//! counts what the whole program holds.

use alligator::*;
use std::alloc::{GlobalAlloc, Layout, System};
use std::sync::Arc;
use std::sync::atomic::{AtomicIsize, Ordering::Relaxed};
use std::time::Duration;

/// Counts what the program holds now.
struct Counting;
static HELD: AtomicIsize = AtomicIsize::new(0);
unsafe impl GlobalAlloc for Counting {
    unsafe fn alloc(&self, l: Layout) -> *mut u8 {
        HELD.fetch_add(l.size() as isize, Relaxed);
        unsafe { System.alloc(l) }
    }
    unsafe fn dealloc(&self, p: *mut u8, l: Layout) {
        HELD.fetch_sub(l.size() as isize, Relaxed);
        unsafe { System.dealloc(p, l) }
    }
}
#[global_allocator]
static A: Counting = Counting;

fn hs(seed: u8, remote: Option<u8>) -> HandshakeConfig<'static> {
    let id = |b: u8| create_identity(&[b; 32], Profile::Classic).unwrap().peer_id;
    HandshakeConfig {
        profile: Profile::Classic,
        app_key: "test",
        net: None,
        seed: Box::leak(Box::new([seed; 32])),
        remote: remote.map(|b| &*Box::leak(Box::new(id(b)))),
        ephemeral: None,
        keys: None,
        kem_random: None,
    }
}

fn open(listen: bool) -> QuicEndpoint {
    let addr = "127.0.0.1:0".parse().unwrap();
    open_quic(&quic_options(addr, listen)).unwrap().0
}

#[tokio::test]
async fn silent_streams_cost_little() {
    let echo = |mut c: Call| async move { Ok(c.args.remove(0)) };
    let method = ServiceMethod {
        name: "echo".into(),
        id: 8,
        describe: None,
        handler: handler(echo),
    };
    let svc = create_service(vec![method]).unwrap();
    let node = open(true);
    let addr = node.addr;
    let cfg = NodeConfig {
        handshake: hs(2, None),
        accept: AcceptOptions {
            timeout: Duration::from_secs(10),
            failure_delay: Duration::ZERO,
        },
        hello: Hello::default(),
        limits: DEFAULT_LIMITS,
        rpc: Arc::new(RpcConfig::default),
        on_conn: None,
    };
    tokio::spawn(async move { serve_quic(&node, svc, cfg).await });
    let from = open(false);
    let pad = encode_frames(&[Frame::Pad(vec![])]).unwrap();
    let mut conns = Vec::new();
    for _ in 0..4 {
        let c = dial_quic(&from, addr, &hs(1, Some(2)), &Hello::default()).await;
        let mut c = c.unwrap();
        send(&mut c.control, &pad).await.unwrap();
        conns.push(c);
    }
    tokio::time::sleep(Duration::from_millis(100)).await;
    let before = HELD.load(Relaxed);
    let mut held = Vec::new();
    for c in &conns {
        for _ in 0..QUIC_STREAMS - 2 {
            let mut s = open_quic_stream(&c.streams).await.unwrap();
            assert!(alligator::quic::send_quic_raw(&mut s.send, &[0xff, 0xff]).await);
            held.push(s);
        }
    }
    tokio::time::sleep(Duration::from_millis(500)).await;
    let each = (HELD.load(Relaxed) - before) / held.len() as isize;
    println!("per stream: {each} bytes");
    assert!(
        each < 30_000,
        "too much for a stream over which nothing came: {each}"
    );
    // they do not keep a call out
    let mut s = open_quic_stream(&conns[0].streams).await.unwrap();
    let args = vec![Value::Int(7)];
    let call = Frame::Call {
        id: 1,
        method: 8,
        args,
    };
    let msg = encode_frames(&[call]).unwrap();
    send_quic(&mut s.send, &msg).await.unwrap();
    let answer = tokio::time::timeout(Duration::from_secs(3), recv_quic(&mut s.recv)).await;
    let answer = decode_frames(&answer.unwrap().unwrap().unwrap()).unwrap();
    assert!(
        matches!(&answer[0], Frame::Done { id: 1, .. }),
        "{answer:?}"
    );
}
