//! Tests: cargo test. A node with these methods and a caller run in this process and talk
//! over 127.0.0.1, with fixed test keys and without node.json.

use super::*;
use std::sync::Arc;
use tokio::net::TcpListener;

static CALLER: [u8; 32] = [1; 32];
static SERVICE: [u8; 32] = [2; 32];

fn handshake<'a>(seed: &'a [u8; 32], remote: Option<&'a PeerId>) -> HandshakeConfig<'a> {
    HandshakeConfig {
        profile: Profile::Pq,
        app_key: "test",
        net: None,
        seed,
        remote,
        ephemeral: None,
        keys: None,
        kem_random: None,
    }
}

async fn connect() -> RpcConn {
    let ln = TcpListener::bind("127.0.0.1:0").await.unwrap();
    let addr = ln.local_addr().unwrap().to_string();
    let config = NodeConfig {
        handshake: handshake(&SERVICE, None),
        accept: AcceptOptions::default(),
        hello: Hello::default(),
        limits: DEFAULT_LIMITS,
        rpc: Arc::new(RpcConfig::default),
        on_conn: None,
    };
    tokio::spawn(serve_listener(
        ln,
        create_service(methods()).unwrap(),
        config,
    ));
    let remote = create_identity(&SERVICE, Profile::Pq).unwrap().peer_id;
    let caller = handshake(&CALLER, Some(&remote));
    let sc = connect_hello(&addr, &caller, &Hello::default())
        .await
        .unwrap();
    serve_rpc(sc, None, RpcConfig::default())
}

#[tokio::test]
async fn hello_greets() {
    let conn = connect().await;
    let r = call(&conn, "my-service.hello", vec![Value::Text("Anna".into())]).await;
    assert_eq!(r.unwrap(), Value::Text("Hello, Anna!".into()));
    close_rpc(&conn);
}

#[tokio::test]
async fn hello_refuses_a_number() {
    let conn = connect().await;
    let r = call(&conn, "my-service.hello", vec![Value::Int(42)]).await;
    assert_eq!(r.unwrap_err().code, 400);
    close_rpc(&conn);
}

#[tokio::test]
async fn play_moves_and_ends_with_the_points() {
    let conn = connect().await;
    let s = source(&conn, "my-service.play", vec![Value::Int(5)]).await;
    let s = s.unwrap();
    let mut last = None;
    while let Some(position) = stream_recv(&s).await.unwrap() {
        last = Some(position);
    }
    // positions may be missing, the result is not; over TCP the newest one always arrives
    assert_eq!(last, Some(Value::Array(vec![Value::Int(5), Value::Int(0)])));
    assert_eq!(stream_result(&s).await.unwrap(), Value::Int(50));
    close_rpc(&conn);
}
