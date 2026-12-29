//! NOTIFYs that arrive while the node still starts (PLANUNG NO5). Same test as in js/src/notify-order.test.ts.

use super::*;
use crate::api::{call, notify};
use crate::cbor::Value;
use crate::hello::Hello;
use crate::identity::{Profile, create_identity};
use crate::noise::HandshakeConfig;
use crate::rpc::{RpcConfig, RpcConn, close_rpc, serve_rpc};
use crate::rpc_service::{create_service, handler, notify_handler};
use crate::transport::{AcceptOptions, accept_hello, connect_hello};
use std::time::Duration;
use tokio::sync::mpsc;

/// A caller and what serves it, over TCP.
async fn connected(methods: Vec<ServiceMethod>) -> (RpcConn, RpcConn) {
    let svc = create_service(methods).unwrap();
    let id = create_identity(&[2; 32], Profile::Classic).unwrap().peer_id;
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
    let (own, other, hello) = (
        hs(&[2; 32], None),
        hs(&[1; 32], Some(&id)),
        Hello {
            manifest_hash: svc.manifest_hash.clone(),
            ..Hello::default()
        },
    );
    let opts = AcceptOptions {
        timeout: Duration::from_secs(5),
        failure_delay: Duration::ZERO,
    };
    let l = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
    let addr = l.local_addr().unwrap().to_string();
    let accept = async {
        let (s, _) = l.accept().await.unwrap();
        accept_hello(s, &own, &opts, &hello, |_| Ok(())).await
    };
    let (c, s) = tokio::join!(connect_hello(&addr, &other, &hello), accept);
    (
        serve_rpc(c.unwrap(), None, RpcConfig::default()),
        serve_rpc(s.unwrap(), Some(svc), RpcConfig::default()),
    )
}

/// Two methods in turn, half of the NOTIFYs before the start is over and half of them right after it.
#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn those_that_wait_begin_in_order() {
    for round in 0..20 {
        let (began, mut came) = mpsc::unbounded_channel();
        let (ready, slot) = watch::channel(None);
        let turns = Turns::default();
        let note = |name: &str, id| {
            let began = began.clone();
            let m = ServiceMethod {
                name: name.into(),
                id,
                describe: None,
                handler: notify_handler(move |c: Call| {
                    let began = began.clone();
                    async move {
                        let _ = began.send(c.args[0].clone());
                        tokio::task::yield_now().await;
                        Ok(Value::Null)
                    }
                }),
            };
            method_with_node(m, &slot, &turns)
        };
        let echo = ServiceMethod {
            name: "echo".into(),
            id: 32,
            describe: None,
            handler: handler(|c: Call| async move { Ok(c.args[0].clone()) }),
        };
        let (c, _s) = connected(vec![note("even", 30), note("odd", 31), echo]).await;
        let send = async |from: i128| {
            for i in from..from + 30 {
                let name = if i % 2 == 0 { "even" } else { "odd" };
                notify(&c, name, vec![Value::Int(i)]).await.unwrap();
            }
        };
        send(0).await;
        call(&c, "echo", vec![Value::Null]).await.unwrap(); // so all of them have arrived
        assert!(came.try_recv().is_err(), "before the start was over");
        ready.send_replace(Some((Weak::new(), Arc::default())));
        send(30).await;
        let mut got = vec![];
        while got.len() < 60 {
            let v = tokio::time::timeout(Duration::from_secs(5), came.recv()).await;
            let Ok(Some(Value::Int(n))) = v else {
                panic!("round {round}: {v:?} after {got:?}");
            };
            got.push(n);
        }
        assert!(got.is_sorted(), "round {round}: {got:?}");
        close_rpc(&c);
    }
}
