//! Phase-2-Teil des Test-Peers (Interop 2.8, Abnahme PLANUNG 4.3). Methoden und Ablauf
//! wie in js/src/bin/phase2.ts (dort die Tabelle der Methoden 10–19).

use alligator_wire::*;
use std::sync::atomic::{AtomicU64, Ordering};
use std::time::Duration;

static PRODUCED: AtomicU64 = AtomicU64::new(0);
static CANCELLED: AtomicU64 = AtomicU64::new(0);
static NOTES: AtomicU64 = AtomicU64::new(0);

fn int(n: u64) -> Value {
    Value::Int(n as i128)
}

fn as_u64(v: &Value) -> u64 {
    match v {
        Value::Int(n) => *n as u64,
        _ => u64::MAX,
    }
}

fn arg0(c: &Call) -> u64 {
    c.args.first().map(as_u64).unwrap_or(0)
}

/// Zählt einen Abbruch, wenn der Handler verworfen wird, bevor er fertig ist (in Rust
/// bricht die Bibliothek den Task ab).
struct CancelGuard(bool);

impl Drop for CancelGuard {
    fn drop(&mut self) {
        if !self.0 {
            CANCELLED.fetch_add(1, Ordering::SeqCst);
        }
    }
}

fn m(name: &str, id: u64, handler: Handler) -> ServiceMethod {
    ServiceMethod {
        name: name.into(),
        id,
        describe: None,
        handler,
    }
}

pub fn methods() -> Vec<ServiceMethod> {
    vec![
        m(
            "count",
            10,
            stream_handler(KIND_OUTPUT, |c: Call, _i: Input, o: Output| async move {
                let n = arg0(&c);
                for i in 0..n {
                    output_send(&o, int(i)).await?;
                }
                Ok(int(n))
            }),
        ),
        m(
            "sum",
            11,
            stream_handler(KIND_INPUT, |_c: Call, i: Input, _o: Output| async move {
                let mut s = 0;
                while let Some(v) = input_next(&i).await? {
                    s += as_u64(&v);
                }
                Ok(int(s))
            }),
        ),
        m(
            "pipe",
            12,
            stream_handler(KIND_DUPLEX, |_c: Call, i: Input, o: Output| async move {
                let mut n = 0;
                while let Some(v) = input_next(&i).await? {
                    output_send(&o, v).await?;
                    n += 1;
                }
                Ok(int(n))
            }),
        ),
        m(
            "note",
            13,
            notify_handler(|_c: Call| async {
                NOTES.fetch_add(1, Ordering::SeqCst);
                Ok(Value::Null)
            }),
        ),
        m(
            "ticks",
            14,
            stream_handler(KIND_OUTPUT, |_c: Call, _i: Input, o: Output| async move {
                let mut guard = CancelGuard(false);
                for i in 0..1_000_000 {
                    if let Err(e) = output_send(&o, int(i)).await {
                        guard.0 = e.code != CODE_CANCELED; // abgebrochen: Drop zählt
                        return Err(e);
                    }
                }
                guard.0 = true;
                Ok(Value::Null)
            }),
        ),
        m(
            "stats",
            15,
            handler(|c: Call| async move {
                Ok(Value::Array(vec![
                    int(PRODUCED.load(Ordering::SeqCst)),
                    int(CANCELLED.load(Ordering::SeqCst)),
                    int(open_calls(&c.conn) as u64),
                    int(NOTES.load(Ordering::SeqCst)),
                ]))
            }),
        ),
        m(
            "slow",
            16,
            stream_handler(KIND_OUTPUT, |c: Call, _i: Input, o: Output| async move {
                let n = arg0(&c);
                for i in 0..n {
                    output_send(&o, int(i)).await?;
                    PRODUCED.fetch_add(1, Ordering::SeqCst);
                }
                Ok(int(n))
            }),
        ),
        m(
            "hold",
            17,
            handler(|c: Call| async move {
                let ms = arg0(&c);
                tokio::time::sleep(Duration::from_millis(ms)).await;
                Ok(int(ms))
            }),
        ),
        m(
            "his",
            18,
            stream_handler(KIND_OUTPUT, |c: Call, _i: Input, o: Output| async move {
                let n = arg0(&c);
                for _ in 0..n {
                    output_send(&o, Value::Text("hi".into())).await?;
                }
                Ok(int(n))
            }),
        ),
        m(
            "stuck",
            19,
            stream_handler(KIND_INPUT, |_c: Call, _i: Input, _o: Output| async move {
                tokio::time::sleep(Duration::from_secs(2)).await;
                Ok(int(0))
            }),
        ),
    ]
}

async fn stats(c: &RpcConn) -> Result<Vec<u64>, String> {
    match call(c, "stats", vec![]).await {
        Ok(Value::Array(a)) if a.len() == 4 => Ok(a.iter().map(as_u64).collect()),
        r => Err(format!("stats: {r:?}")),
    }
}

async fn wait_stats(c: &RpcConn, what: &str, cond: impl Fn(&[u64]) -> bool) -> Result<(), String> {
    let end = std::time::Instant::now() + Duration::from_secs(3);
    loop {
        let s = stats(c).await?;
        if cond(&s) {
            return Ok(());
        }
        if std::time::Instant::now() > end {
            return Err(format!("{what}: {s:?}"));
        }
        tokio::time::sleep(Duration::from_millis(20)).await;
    }
}

async fn drain(what: &str, s: &Stream, n: u64) -> Result<(), String> {
    let mut i = 0;
    while let Some(v) = stream_recv(s).await.map_err(|e| format!("{what}: {e:?}"))? {
        if as_u64(&v) != i {
            return Err(format!("{what}: Item {i} ist {v:?}"));
        }
        i += 1;
    }
    let r = stream_result(s).await;
    if i != n || r != Ok(int(n)) {
        return Err(format!("{what}: {i} Items, Ergebnis {r:?}"));
    }
    Ok(())
}

fn e(what: &str) -> impl Fn(CallError) -> String + '_ {
    move |err| format!("{what}: {err:?}")
}

/// Ablauf des Clients; Fehler bei der ersten Abweichung.
pub async fn client(c: &RpcConn) -> Result<(), String> {
    let s0 = stats(c).await?;

    // Source, Sink und Duplex
    let cnt = source(c, "count", vec![int(10_000)])
        .await
        .map_err(e("count"))?;
    drain("count", &cnt, 10_000).await?;
    let sum = sink(c, "sum", vec![], (1..=10_000).map(int)).await;
    if sum != Ok(int(50_005_000)) {
        return Err(format!("sum: {sum:?}"));
    }
    let d = duplex(c, "pipe", vec![]).await.map_err(e("pipe"))?;
    let send = async {
        for i in 0..1000 {
            stream_send(&d, int(i)).await?;
        }
        stream_close_send(&d)
    };
    let (sent, read) = tokio::join!(send, drain("pipe", &d, 1000));
    sent.map_err(e("pipe senden"))?;
    read?;

    // NOTIFY
    for _ in 0..5 {
        notify(c, "note", vec![]).await.map_err(e("note"))?;
    }
    wait_stats(c, "notify", |s| s[3] == s0[3] + 5).await?;

    // Abbruch mitten im Burst (drop sendet ERROR 499)
    let t = source(c, "ticks", vec![]).await.map_err(e("ticks"))?;
    for i in 0..50 {
        let v = stream_recv(&t).await.map_err(e("ticks"))?;
        if v != Some(int(i)) {
            return Err(format!("ticks: {v:?}"));
        }
    }
    drop(t);
    wait_stats(c, "Abbruch", |s| s[1] > s0[1]).await?;
    let after = source(c, "count", vec![int(100)])
        .await
        .map_err(e("count"))?;
    drain("count nach Abbruch", &after, 100).await?;

    // Abbruch-Sturm: 100 Streams, je 20 gleichzeitig, nach einem Item abbrechen
    for _ in 0..5 {
        let tasks: Vec<_> = (0..20)
            .map(|_| {
                let c = c.clone();
                tokio::spawn(async move {
                    let s = source(&c, "ticks", vec![]).await?;
                    stream_recv(&s).await.map(|_| ())
                })
            })
            .collect();
        for t in tasks {
            t.await
                .map_err(|x| x.to_string())?
                .map_err(e("Abbruch-Sturm"))?;
        }
    }
    wait_stats(c, "Abbruch-Sturm", |s| s[1] >= s0[1] + 101 && s[2] == 1).await?;
    let r = sink(c, "sum", vec![], [1, 2, 3].map(int)).await;
    if r != Ok(int(6)) {
        return Err(format!("sum nach Sturm: {r:?}"));
    }

    // Langsamer Leser: Der Sender bleibt am Credit-Fenster stehen.
    let p0 = stats(c).await?[0];
    let slow = source(c, "slow", vec![int(1000)])
        .await
        .map_err(e("slow"))?;
    tokio::time::sleep(Duration::from_millis(300)).await;
    let n = stats(c).await?[0] - p0;
    if n != 16 {
        return Err(format!("langsamer Leser: {n} gesendet statt 16"));
    }
    for i in 0..8 {
        if stream_recv(&slow).await.map_err(e("slow"))? != Some(int(i)) {
            return Err(format!("slow Item {i}"));
        }
    }
    tokio::time::sleep(Duration::from_millis(300)).await;
    let n = stats(c).await?[0] - p0;
    if n != 24 {
        return Err(format!("nach 8 gelesenen: {n} statt 24"));
    }
    let mut i = 8;
    while let Some(v) = stream_recv(&slow).await.map_err(e("slow"))? {
        if v != int(i) {
            return Err(format!("slow Item {i}: {v:?}"));
        }
        i += 1;
    }
    if i != 1000 || stream_result(&slow).await != Ok(int(1000)) {
        return Err(format!("slow: {i} Items"));
    }

    // 65 gleichzeitige Aufrufe: genau einer bekommt 429.
    let tasks: Vec<_> = (0..65)
        .map(|_| {
            let c = c.clone();
            tokio::spawn(async move { call(&c, "hold", vec![int(1000)]).await })
        })
        .collect();
    let (mut ok, mut too_many) = (0, 0);
    for t in tasks {
        match t.await.map_err(|x| x.to_string())? {
            Ok(v) if v == int(1000) => ok += 1,
            Err(err) if err.code == CODE_TOO_MANY => too_many += 1,
            r => return Err(format!("65 gleichzeitig: {r:?}")),
        }
    }
    if ok != 64 || too_many != 1 {
        return Err(format!("65 gleichzeitig: {ok} ok, {too_many} × 429"));
    }
    Ok(())
}

/// Liest n × "hi" (Byte-Zählung, PLANUNG 4.3).
pub async fn his(c: &RpcConn, n: u64) -> Result<(), String> {
    let s = source(c, "his", vec![int(n)]).await.map_err(e("his"))?;
    let mut i = 0;
    while stream_recv(&s).await.map_err(e("his"))?.is_some() {
        i += 1;
    }
    if i != n || stream_result(&s).await != Ok(int(n)) {
        return Err(format!("his: {i} Items"));
    }
    Ok(())
}
