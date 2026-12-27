//! Fast data (SPEC 5.7) in the test peer. Methods and flow as in js/src/bin/fast.ts (the table of
//! methods 20–23 is there).

use alligator::*;
use std::sync::atomic::{AtomicU64, Ordering::SeqCst};
use std::time::Duration;

const LAST: i128 = 100;
const MS: Duration = Duration::from_millis(1);

static LAST_MARK: AtomicU64 = AtomicU64::new(0);
static MARKS: AtomicU64 = AtomicU64::new(0);

fn m(name: &str, id: u64, fast: bool, handler: Handler) -> ServiceMethod {
    let delivery = |()| {
        Value::Map(vec![(
            Value::Text("delivery".into()),
            Value::Text("fast".into()),
        )])
    };
    ServiceMethod {
        name: name.into(),
        id,
        describe: fast.then_some(()).map(delivery),
        handler,
    }
}

fn number(v: &Value) -> i128 {
    match v {
        Value::Int(n) => *n,
        _ => -1,
    }
}

pub fn methods() -> Vec<ServiceMethod> {
    vec![
        m(
            "places",
            20,
            true,
            stream_handler(KIND_OUTPUT, |_c: Call, _i: Input, o: Output| async move {
                for i in 0.. {
                    output_send(&o, Value::Int(i)).await?;
                    tokio::time::sleep(MS).await;
                }
                Ok(Value::Null)
            }),
        ),
        m(
            "moves",
            21,
            true,
            stream_handler(KIND_DUPLEX, |_c: Call, i: Input, o: Output| async move {
                let mut n = 0;
                while let Some(v) = input_next(&i).await? {
                    output_send(&o, v).await?;
                    n += 1;
                }
                Ok(Value::Int(n))
            }),
        ),
        m(
            "mark",
            22,
            true,
            notify_handler(|c: Call| async move {
                LAST_MARK.store(c.args.first().map_or(0, number) as u64, SeqCst);
                MARKS.fetch_add(1, SeqCst);
                Ok(Value::Null)
            }),
        ),
        m(
            "marks",
            23,
            false,
            handler(|_c: Call| async {
                let of = |n: &AtomicU64| Value::Int(n.load(SeqCst) as i128);
                Ok(Value::Array(vec![of(&LAST_MARK), of(&MARKS)]))
            }),
        ),
    ]
}

fn e(what: &str) -> impl Fn(CallError) -> String + '_ {
    move |err| format!("{what}: {err:?}")
}

fn grows(what: &str, last: &mut i128, v: &Value) -> Result<(), String> {
    let n = number(v);
    if n <= *last {
        return Err(format!("{what}: {v:?} after {last}"));
    }
    *last = n;
    Ok(())
}

async fn seen(c: &RpcConn) -> Result<(i128, i128), String> {
    match call(c, "marks", vec![]).await {
        Ok(Value::Array(a)) if a.len() == 2 => Ok((number(&a[0]), number(&a[1]))),
        r => Err(format!("marks: {r:?}")),
    }
}

/// Client flow; error at the first deviation.
pub async fn client(c: &RpcConn) -> Result<String, String> {
    tokio::time::timeout(Duration::from_secs(20), flow(c))
        .await
        .map_err(|_| "fast data: not through after 20 s".to_string())?
}

async fn flow(c: &RpcConn) -> Result<String, String> {
    let places = source(c, "places", vec![]).await.map_err(e("places"))?;
    let (mut last, mut count) = (-1, 0);
    while last < LAST {
        let v = stream_recv(&places).await.map_err(e("places"))?;
        grows("places", &mut last, &v.ok_or("places ended")?)?;
        count += 1;
    }
    drop(places);
    let missing = last + 1 - count;

    let d = duplex(c, "moves", vec![]).await.map_err(e("moves"))?;
    let through = tokio::sync::Notify::new();
    let send = async {
        for sent in 0.. {
            tokio::select! {
                _ = through.notified() => {
                    stream_close_send(&d).map_err(e("moves end"))?;
                    return Ok::<i128, String>(sent);
                }
                _ = tokio::time::sleep(MS) => {}
            }
            stream_send(&d, Value::Int(sent))
                .await
                .map_err(e("moves send"))?;
        }
        Ok(0)
    };
    let read = async {
        let mut last = -1;
        while let Some(v) = stream_recv(&d).await.map_err(e("moves"))? {
            grows("moves", &mut last, &v)?;
            if last >= LAST {
                through.notify_one();
            }
        }
        Ok::<i128, String>(last)
    };
    let (sent, last) = tokio::try_join!(send, read)?;
    let came = number(&stream_result(&d).await.map_err(e("moves result"))?);
    if last < LAST || came < 1 || came > sent {
        return Err(format!("moves: {last}, {came} of {sent}"));
    }

    let (_, before) = seen(c).await?;
    for k in 0.. {
        notify(c, "mark", vec![Value::Int(k)])
            .await
            .map_err(e("mark"))?;
        tokio::time::sleep(MS).await;
        let (at, many) = seen(c).await?;
        if many > before && at >= LAST {
            break;
        }
    }
    Ok(format!("datagrams={} missing={missing}", has_datagrams(c)))
}
