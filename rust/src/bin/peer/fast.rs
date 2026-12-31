//! Fast data (SPEC 5.7) in the test peer. Methods and flow as in js/src/bin/fast.ts (the table of
//! methods 20–25 is there).

use alligator::*;
use std::sync::atomic::{AtomicU64, Ordering::SeqCst};
use std::time::Duration;

const LAST: i128 = 100;
const LAST_SCRAP: i128 = 500;
const PACED: i128 = 200;
const AHEAD_MS: i128 = 50;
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

/// Returns every item; up to 32 may wait.
fn back(name: &str, id: u64, more: &[(&str, Value)]) -> ServiceMethod {
    let queued = [
        ("delivery", Value::Text("fast".into())),
        ("queue", Value::Int(32)),
    ];
    let describe = queued.iter().chain(more);
    let describe = describe.map(|(k, v)| (Value::Text((*k).into()), v.clone()));
    ServiceMethod {
        name: name.into(),
        id,
        describe: Some(Value::Map(describe.collect())),
        handler: stream_handler(KIND_DUPLEX, |c: Call, i: Input, o: Output| async move {
            if let Some(ahead) = c.args.first() {
                output_pace(&o, MS * number(ahead) as u32);
            }
            while let Some(v) = input_next(&i).await? {
                output_send(&o, v).await?;
            }
            Ok(Value::Null)
        }),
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
        back("pieces", 24, &[]),
        back("scraps", 25, &[("ordered", Value::Bool(false))]),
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
    let whole = pieces(c).await?;
    let late = scraps(c).await?;
    let paced = paced(c).await?;
    let datagrams = has_datagrams(c);
    Ok(format!(
        "datagrams={datagrams} missing={missing} pieces={whole} late={late} paced={paced}"
    ))
}

/// Sends bursts until the last item of one is back, and says how many of that burst came. The first burst
/// does not count: datagrams may overtake the call.
async fn pieces(c: &RpcConn) -> Result<u64, String> {
    let p = duplex(c, "pieces", vec![]).await.map_err(e("pieces"))?;
    let burst = match has_datagrams(c) {
        true => 24,  // more than wait without "queue"
        false => 56, // more than the 16 credits of the start and the 32 that wait
    };
    let (whole, news) = (AtomicU64::new(0), tokio::sync::Notify::new());
    let send = async {
        let mut n = 0;
        while whole.load(SeqCst) == 0 {
            for _ in 0..burst {
                stream_send(&p, Value::Int(n))
                    .await
                    .map_err(e("pieces send"))?;
                n += 1;
            }
            // without news its last item is lost
            let _ = tokio::time::timeout(MS * 500, news.notified()).await;
        }
        stream_close_send(&p).map_err(e("pieces end"))
    };
    let read = async {
        let (mut last, mut count) = (-1, 0);
        while let Some(v) = stream_recv(&p).await.map_err(e("pieces"))? {
            if number(&v) / burst != last.max(0) / burst {
                count = 0;
            }
            grows("pieces", &mut last, &v)?;
            count += 1;
            if last % burst == burst - 1 && whole.load(SeqCst) == 0 {
                if last > burst {
                    whole.store(count, SeqCst);
                }
                news.notify_one();
            }
        }
        Ok::<(), String>(())
    };
    tokio::try_join!(send, read)?;
    Ok(whole.into_inner())
}

/// Sends eight items at a time until number 500 is back, and says how many came after a later one. Each is a
/// text of 1000 bytes: small ones would share a packet, and then none overtakes another.
async fn scraps(c: &RpcConn) -> Result<usize, String> {
    let d = duplex(c, "scraps", vec![]).await.map_err(e("scraps"))?;
    let through = std::sync::atomic::AtomicBool::new(false);
    let send = async {
        let mut n = 0;
        while !through.load(SeqCst) {
            for _ in 0..8 {
                stream_send(&d, Value::Text(format!("{n:<1000}")))
                    .await
                    .map_err(e("scraps send"))?;
                n += 1;
            }
            tokio::time::sleep(MS).await;
        }
        stream_close_send(&d).map_err(e("scraps end"))
    };
    let read = async {
        let mut seen = std::collections::HashSet::new();
        let (mut last, mut late) = (-1, 0);
        while let Some(v) = stream_recv(&d).await.map_err(e("scraps"))? {
            let n: i128 = match &v {
                Value::Text(t) => t.trim().parse().map_err(|e| format!("scraps: {e}"))?,
                _ => return Err(format!("scraps: {v:?}")),
            };
            if !seen.insert(n) {
                return Err(format!("scraps: {n} again"));
            }
            late += usize::from(n < last);
            last = last.max(n);
            through.fetch_or(last >= LAST_SCRAP, SeqCst);
        }
        Ok(late)
    };
    Ok(tokio::try_join!(send, read)?.1)
}

/// Sends items with `stream_pace` to a side that does the same, and says how many came back.
async fn paced(c: &RpcConn) -> Result<usize, String> {
    let args = vec![Value::Int(AHEAD_MS)];
    let d = duplex(c, "pieces", args).await.map_err(e("paced"))?;
    stream_pace(&d, MS * AHEAD_MS as u32);
    let last = std::sync::atomic::AtomicI64::new(-1);
    let send = async {
        for n in 0..=PACED {
            let most = if n < PACED { 24 } else { 1 }; // fewer than may wait
            let room = async {
                while n - i128::from(last.load(SeqCst)) > most {
                    tokio::time::sleep(MS).await;
                }
            };
            // if the last ones are lost, it goes on after 500 ms
            let _ = tokio::time::timeout(MS * 500, room).await;
            if n < PACED {
                stream_send(&d, Value::Int(n))
                    .await
                    .map_err(e("paced send"))?;
            }
        }
        stream_close_send(&d).map_err(e("paced end"))
    };
    let read = async {
        let mut count = 0;
        while let Some(v) = stream_recv(&d).await.map_err(e("paced"))? {
            let mut before = i128::from(last.load(SeqCst));
            grows("paced", &mut before, &v)?;
            last.store(before as i64, SeqCst);
            count += 1;
        }
        Ok(count)
    };
    Ok(tokio::try_join!(send, read)?.1)
}
