//! The access of a connection starts before anything is read from it (PLANUNG CI35), as in TS and Go.

use super::*;
use crate::access::{Access, create_access, create_token_store, token_refs_of};
use crate::authorizer::{
    AuthorizerLimits, DEFAULT_AUTHORIZER_LIMITS, TokenBundle, add_own_root, new_authorizer,
};
use crate::hello::Hello;
use crate::identity::{PeerId, Profile, create_identity};
use crate::issue::{create_root, issue_code};
use crate::noise::HandshakeConfig;
use crate::rpc::{RpcConfig, serve_rpc};
use crate::rpc_service::{Call, ServiceMethod, create_service_with, handler};
use crate::transport::{AcceptOptions, SecureConn, accept_hello, connect_hello};
use std::sync::{Arc, mpsc};

const HERE: u64 = 8;
const DEADLINE: Duration = Duration::from_secs(1);

fn peer(seed: &[u8; 32]) -> PeerId {
    create_identity(seed, Profile::Classic).unwrap().peer_id
}

/// Closed mode, trusts root 7.
fn access() -> Arc<Access> {
    let limits = AuthorizerLimits {
        time_ms: 1000,
        ..DEFAULT_AUTHORIZER_LIMITS
    };
    let own = peer(&[2; 32]);
    let mut az = new_authorizer(Profile::Classic, &own.0, &[], &[], limits, &[]).unwrap();
    add_own_root(&mut az, &[7; 32]).unwrap();
    create_access(az, false, create_token_store(None, 10).unwrap(), DEADLINE)
}

/// Both ends of a connection over TCP, before the call layer.
async fn connected(tokens: &[TokenBundle]) -> (SecureConn, SecureConn) {
    let id = peer(&[2; 32]);
    let hs = |seed, remote| HandshakeConfig {
        profile: Profile::Classic,
        app_key: "test",
        net: None,
        seed,
        remote,
        ephemeral: None,
        keys: None,
        kem_random: None,
    };
    let (from, at) = (hs(&[1; 32], Some(&id)), hs(&[2; 32], None));
    let mine = Hello {
        token_refs: token_refs_of(tokens),
        ..Hello::default()
    };
    let l = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
    let addr = l.local_addr().unwrap().to_string();
    let accept = async {
        let (s, _) = l.accept().await.unwrap();
        let opts = AcceptOptions::default();
        accept_hello(s, &at, &opts, &Hello::default(), |_| Ok(())).await
    };
    let (c, s) = tokio::join!(connect_hello(&addr, &from, &mine), accept);
    (c.unwrap(), s.unwrap())
}

/// Calls HERE while the start of the other side is held up, just before it notes that the tokens
/// still have to come. The answer: was the caller a guest?
async fn first_call(tokens: Vec<TokenBundle>) -> Result<Value, CallError> {
    let here = ServiceMethod {
        name: "here".into(),
        id: HERE,
        describe: None,
        handler: handler(|call: Call| async move {
            // as at a relay: longer than the deadline, which rests (8.10)
            let _rest = rest_admission(&call.conn, 5 * DEADLINE);
            tokio::time::sleep(2 * DEADLINE).await;
            Ok(Value::Bool(call.guest.is_some()))
        }),
    };
    let svc = create_service_with(vec![here], &[HERE]).unwrap();
    let (c, s) = connected(&tokens).await;
    let a = access();
    let (locked, is_locked) = mpsc::channel();
    let (free, freed) = mpsc::channel::<()>();
    let held = a.clone();
    let lock = std::thread::spawn(move || {
        let _conns = held.conns.lock().unwrap();
        locked.send(()).unwrap();
        let _ = freed.recv();
    });
    is_locked.recv().unwrap();
    let serving = tokio::task::spawn_blocking(move || {
        let cfg = RpcConfig {
            access: Some(a),
            invite_from: Some("source".into()),
            ..RpcConfig::default()
        };
        serve_rpc(s, Some(svc), cfg)
    });
    let cfg = RpcConfig {
        tokens,
        ..RpcConfig::default()
    };
    let c = serve_rpc(c, None, cfg);
    let asked = tokio::spawn(async move { invoke(&c, HERE, vec![]).await });
    tokio::time::sleep(Duration::from_millis(300)).await;
    free.send(()).unwrap();
    lock.join().unwrap();
    let _s = serving.await.unwrap();
    asked.await.unwrap()
}

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn a_peer_with_the_right_is_never_a_guest() {
    let holder: String = peer(&[1; 32])
        .0
        .iter()
        .map(|b| format!("{b:02x}"))
        .collect();
    let root = create_root(&[7; 32], Profile::Classic).unwrap();
    let code = format!("holder(hex:{holder}); right(\"here\");");
    let token = issue_code(&root, &code).unwrap();
    assert_eq!(first_call(vec![token]).await, Ok(Value::Bool(false)));
}

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn the_deadline_rests_for_a_guest_that_calls_at_once() {
    assert_eq!(first_call(vec![]).await, Ok(Value::Bool(true)));
}

/// Closed by the start itself (nobody to admit): nothing goes on reading, though the other side
/// keeps its end open.
#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn a_connection_closed_by_the_start_is_gone() {
    let (_other, mut s) = connected(&[]).await;
    s.remote_peer_id = None;
    let cfg = RpcConfig {
        access: Some(access()),
        ..RpcConfig::default()
    };
    let c = serve_rpc(s, None, cfg);
    assert!(rpc_closed(&c));
    let left = Arc::downgrade(&c);
    drop(c);
    let end = Instant::now() + Duration::from_secs(5);
    while left.upgrade().is_some() {
        assert!(Instant::now() < end, "a task still holds the connection");
        tokio::time::sleep(Duration::from_millis(20)).await;
    }
}
