//! Beispiel: alle Aufrufarten zwischen zwei Knoten im selben Prozess.
//!
//! ```text
//! cargo run --example streams
//! ```
//!
//! Die Schlüssel sind feste Testwerte; echte Knoten erzeugen ihren Seed einmal und
//! speichern ihn außerhalb des Repos (*.seed steht in .gitignore).

use alligator_wire::*;
use std::sync::Arc;
use std::time::Duration;
use tokio::net::TcpListener;

static CALLER: [u8; 32] = [1; 32];
static PROVIDER: [u8; 32] = [2; 32];

fn int(n: u64) -> Value {
    Value::Int(n as i128)
}

fn as_u64(v: &Value) -> u64 {
    match v {
        Value::Int(n) => *n as u64,
        _ => 0,
    }
}

/// Eine Methode pro kind.
fn service() -> Arc<Service> {
    let m = |name: &str, id: u64, handler: Handler| ServiceMethod {
        name: name.into(),
        id,
        handler,
        describe: None,
    };
    create_service(vec![
        m(
            "add",
            8,
            handler(|c: Call| async move { Ok(int(as_u64(&c.args[0]) + as_u64(&c.args[1]))) }),
        ),
        m(
            "log",
            9,
            notify_handler(|c: Call| async move {
                println!("  log: {:?}", c.args[0]);
                Ok(Value::Null)
            }),
        ),
        m(
            "count",
            10,
            stream_handler(KIND_OUTPUT, |c: Call, _i: Input, out: Output| async move {
                let n = as_u64(&c.args[0]);
                for i in 1..=n {
                    output_send(&out, int(i)).await?;
                }
                Ok(Value::Text(format!("{n} gezählt")))
            }),
        ),
        m(
            "sum",
            11,
            stream_handler(
                KIND_INPUT,
                |_c: Call, input: Input, _o: Output| async move {
                    let mut sum = 0;
                    while let Some(v) = input_next(&input).await? {
                        sum += as_u64(&v);
                    }
                    Ok(int(sum))
                },
            ),
        ),
        m(
            "upper",
            12,
            stream_handler(
                KIND_DUPLEX,
                |_c: Call, input: Input, out: Output| async move {
                    let mut n = 0;
                    while let Some(v) = input_next(&input).await? {
                        let Value::Text(s) = v else {
                            return Err(call_error(1000, Some("nur Text")));
                        };
                        output_send(&out, Value::Text(s.to_uppercase())).await?;
                        n += 1;
                    }
                    Ok(int(n))
                },
            ),
        ),
    ])
    .expect("Dienst")
}

#[tokio::main]
async fn main() -> Result<(), Box<dyn std::error::Error>> {
    // Anbieter
    let ln = TcpListener::bind("127.0.0.1:0").await?;
    let addr = ln.local_addr()?.to_string();
    let hook: HandlerErrorHook = Arc::new(|m: &str, e: &CallError| eprintln!("Handler {m}: {e}"));
    let cfg = NodeConfig {
        handshake: HandshakeConfig {
            profile: Profile::Pq,
            app_key: "beispiel",
            seed: &PROVIDER,
            remote: None,
            ephemeral: None,
            keys: None,
            kem_random: None,
        },
        accept: AcceptOptions {
            timeout: Duration::from_secs(10),
            failure_delay: Duration::ZERO,
        },
        hello: Hello::default(),
        limits: DEFAULT_LIMITS,
        rpc: Arc::new(move || RpcConfig {
            on_handler_error: Some(hook.clone()),
            ..RpcConfig::default()
        }),
        on_conn: None,
    };
    tokio::spawn(serve_listener(ln, service(), cfg));

    // Aufrufer: kennt die Peer-ID des Anbieters.
    let remote = create_identity(&PROVIDER, Profile::Pq)?.peer_id;
    let hs = HandshakeConfig {
        profile: Profile::Pq,
        app_key: "beispiel",
        seed: &CALLER,
        remote: Some(&remote),
        ephemeral: None,
        keys: None,
        kem_random: None,
    };
    // Hello::default(): nichts angeboten, Hash des leeren Manifests (SPEC 7)
    let sc = connect_hello(&addr, &hs, &Hello::default()).await?;
    let conn = serve_rpc(sc, None, RpcConfig::default());

    println!(
        "call add(2, 3) = {:?}",
        call(&conn, "add", vec![int(2), int(3)]).await?
    );

    notify(&conn, "log", vec![Value::Text("Hallo ohne Antwort".into())]).await?;

    let s = source(&conn, "count", vec![int(5)]).await?;
    let mut seen = vec![];
    while let Some(v) = stream_recv(&s).await? {
        seen.push(as_u64(&v));
    }
    println!("source count(5): {seen:?} → {:?}", stream_result(&s).await?);

    let sum = sink(&conn, "sum", vec![], (1..=100).map(int)).await?;
    println!("sink sum(1..100) = {sum:?}");

    let d = duplex(&conn, "upper", vec![]).await?;
    let writer = async {
        for w in ["alligator", "wire", "v2"] {
            stream_send(&d, Value::Text(w.into())).await?;
        }
        stream_close_send(&d)
    };
    let reader = async {
        while let Some(v) = stream_recv(&d).await? {
            println!("duplex upper: {v:?}");
        }
        Ok::<(), CallError>(())
    };
    let (w, r) = tokio::join!(writer, reader);
    w?;
    r?;
    println!("duplex Ergebnis: {:?}", stream_result(&d).await?);

    // Abbruch: drop des Streams sendet ERROR 499; die Verbindung bleibt nutzbar.
    let big = source(&conn, "count", vec![int(1_000_000)]).await?;
    while let Some(v) = stream_recv(&big).await? {
        if as_u64(&v) == 3 {
            break;
        }
    }
    drop(big);
    println!(
        "nach Abbruch: add(1, 1) = {:?}",
        call(&conn, "add", vec![int(1), int(1)]).await?
    );

    // Falsches kind über den Namen: lokal abgelehnt, nichts gesendet.
    if let Err(e) = call(&conn, "count", vec![int(1)]).await {
        println!("falsches kind: {e}");
    }
    close_rpc(&conn);
    Ok(())
}
