//! The client: what it measures is described in ../go/main.go and ../run.ts.
use std::net::{SocketAddr, UdpSocket};
use std::sync::Arc;
use std::sync::atomic::{AtomicU64, Ordering};
use std::time::{Duration, Instant, SystemTime, UNIX_EPOCH};

use alligator::identity::Profile;
use quinn::Endpoint;
use serde_json::{Value, json};

use crate::link::{self, Fail, Link};
use crate::udx;

#[derive(Clone)]
pub struct Options {
    pub addr: SocketAddr,
    pub transport: String,
    pub groups: String,
    pub bench: String,
    pub profile: Profile,
    pub n: usize,
    pub parallel: usize,
    pub seconds: f64,
    pub size: usize,
    pub window: u32,
    pub fast: bool,
}

pub fn unix_nanos() -> u64 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map_or(0, |d| d.as_nanos() as u64)
}

fn any_port() -> SocketAddr {
    ([0, 0, 0, 0], 0).into()
}

async fn dial(o: &Options, e: &Endpoint) -> Result<Link, Fail> {
    let d = link::dial(e, o);
    tokio::time::timeout(Duration::from_secs(15), d).await?
}

pub async fn bench(o: Options) -> Result<Value, Fail> {
    if o.bench == "connect" {
        return bench_connect(&o).await;
    }
    let e = link::endpoint(any_port(), None, false)?;
    let l = Arc::new(dial(&o, &e).await?);
    let r = match o.bench.as_str() {
        "echo" => bench_echo(&o, &l).await,
        "rate" => bench_rate(&o, &l).await,
        "down" => bench_down(&o, &l).await,
        "items" => bench_items(&o, &l).await,
        "move" => bench_move(&e, &l).await,
        "dht" => bench_dht(&o, &l).await,
        "hold" => bench_hold(&o, &l).await,
        _ => Err("unknown bench".into()),
    };
    link::close(&l).await;
    e.wait_idle().await;
    r
}

async fn echo(l: &Link, size: usize) -> Result<Duration, Fail> {
    let start = Instant::now();
    let mut c = link::open(l).await?;
    let mut msg = vec![0; size];
    msg[0] = b'E';
    link::send_last(&mut c, &msg).await?;
    let got = link::recv(&mut c).await?.ok_or("no answer")?;
    let took = start.elapsed();
    if got.len() != size || link::recv(&mut c).await?.is_some() {
        return Err("wrong echo".into());
    }
    Ok(took)
}

/// Median, 95th and 99th percentile and the largest value in milliseconds.
fn spread(mut d: Vec<Duration>) -> Value {
    if d.is_empty() {
        return json!({"count": 0});
    }
    d.sort_unstable();
    let ms = |i: usize| d[i].as_micros() as f64 / 1000.0;
    json!({"count": d.len(), "p50": ms(d.len() / 2), "p95": ms(d.len() * 95 / 100), "p99": ms(d.len() * 99 / 100), "max": ms(d.len() - 1)})
}

/// A new connection up to the first answer, n times in a row.
async fn bench_connect(o: &Options) -> Result<Value, Fail> {
    let mut all = Vec::new();
    for _ in 0..o.n {
        let e = link::endpoint(any_port(), None, false)?;
        let start = Instant::now();
        let l = dial(o, &e).await?;
        echo(&l, 8).await?;
        all.push(start.elapsed());
        link::close(&l).await;
        e.wait_idle().await;
    }
    Ok(spread(all))
}

async fn bench_echo(o: &Options, l: &Arc<Link>) -> Result<Value, Fail> {
    let end = Instant::now() + Duration::from_secs_f64(o.seconds);
    let (size, mut tasks, mut all) = (o.size, tokio::task::JoinSet::new(), Vec::new());
    for _ in 0..o.parallel {
        let l = l.clone();
        tasks.spawn(async move {
            let mut own = Vec::new();
            while Instant::now() < end {
                own.push(echo(&l, size).await?);
            }
            Ok::<_, Fail>(own)
        });
    }
    while let Some(r) = tasks.join_next().await {
        all.extend(r??);
    }
    let per_second = all.len() as f64 / o.seconds;
    let mut r = spread(all);
    r["perSecond"] = json!(per_second);
    Ok(r)
}

/// n calls per second, each starts at its time and waits for no other.
async fn bench_rate(o: &Options, l: &Arc<Link>) -> Result<Value, Fail> {
    let mut t = tokio::time::interval(Duration::from_secs(1) / o.n as u32);
    let (size, mut tasks, mut all) = (o.size, tokio::task::JoinSet::new(), Vec::new());
    for _ in 0..(o.seconds * o.n as f64) as usize {
        t.tick().await;
        let l = l.clone();
        tasks.spawn(async move { echo(&l, size).await });
    }
    while let Some(r) = tasks.join_next().await {
        all.push(r??);
    }
    Ok(spread(all))
}

async fn bench_down(o: &Options, l: &Arc<Link>) -> Result<Value, Fail> {
    let (total, mut tasks, start) = (
        Arc::new(AtomicU64::new(0)),
        tokio::task::JoinSet::new(),
        Instant::now(),
    );
    let req = [
        b"D".as_slice(),
        &((o.seconds * 1000.0) as u32).to_be_bytes(),
    ]
    .concat();
    for _ in 0..o.parallel {
        let (l, total, req) = (l.clone(), total.clone(), req.clone());
        tasks.spawn(async move {
            let mut c = link::open(&l).await?;
            link::send_last(&mut c, &req).await?;
            while let Some(m) = link::recv(&mut c).await? {
                total.fetch_add(m.len() as u64, Ordering::Relaxed);
            }
            Ok::<_, Fail>(())
        });
    }
    // s2n-quic takes 4 MB for each stream before it says stop: with much loss that is a minute
    let end = start + Duration::from_secs_f64(o.seconds + 10.0);
    while let Ok(Some(r)) = tokio::time::timeout_at(end.into(), tasks.join_next()).await {
        r??;
    }
    let (bytes, took) = (total.load(Ordering::Relaxed), start.elapsed());
    // more than `mbit` for the seconds: what the other side has buffered still comes
    Ok(json!({"mbit": bytes as f64 * 8.0 / 1e6 / took.as_secs_f64(), "bytes": bytes}))
}

/// The way of an item from the server to here; both run on the same computer.
async fn bench_items(o: &Options, l: &Link) -> Result<Value, Fail> {
    let mut c = link::open(l).await?;
    let req = [
        b"I".as_slice(),
        &(o.n as u32).to_be_bytes(),
        &10u32.to_be_bytes(),
        &[u8::from(o.fast)],
    ]
    .concat();
    link::send_last(&mut c, &req).await?;
    let mut all = Vec::new();
    let mut add = |m: &[u8]| {
        let sent = u64::from_be_bytes(m[4..12].try_into().unwrap_or_default());
        all.push(Duration::from_nanos(unix_nanos().saturating_sub(sent)));
    };
    match l {
        Link::Quic { conn, .. } if o.fast => loop {
            tokio::select! {
                d = conn.read_datagram() => add(&d?),
                _ = link::recv(&mut c) => break,
            }
        },
        Link::Udx { udx, raw, .. } if o.fast => loop {
            tokio::select! {
                d = udx::recv_datagram(udx, raw) => add(&d?),
                _ = link::recv(&mut c) => break,
            }
        },
        _ => {
            while let Some(m) = link::recv(&mut c).await? {
                add(&m);
            }
        }
    }
    let lost = o.n - all.len();
    let mut r = spread(all);
    r["lost"] = json!(lost);
    Ok(r)
}

/// A connection for somebody else to attack: prints the numbers of its first stream, which every
/// packet shows, then an echo every 50 ms.
async fn bench_hold(o: &Options, l: &Link) -> Result<Value, Fail> {
    if let Link::Udx { udx, .. } = l {
        println!("{}", json!({"client": udx.local, "server": udx.remote}));
    }
    let (start, mut all) = (Instant::now(), Vec::new());
    while start.elapsed().as_secs_f64() < o.seconds {
        let one = tokio::time::timeout(Duration::from_secs(5), echo(l, 200)).await;
        all.push(one.map_err(|_| "no answer within 5 s")??);
        tokio::time::sleep(Duration::from_millis(50)).await;
    }
    Ok(spread(all))
}

/// Echo every 10 ms; after one second the connection moves to another local port.
async fn bench_move(e: &Endpoint, l: &Link) -> Result<Value, Fail> {
    if matches!(l, Link::Tcp(_)) {
        return Err("only over QUIC".into());
    }
    let (start, before, mut moved, mut all) = (Instant::now(), e.local_addr()?, false, Vec::new());
    while start.elapsed() < Duration::from_secs(3) {
        if !moved && start.elapsed() > Duration::from_secs(1) {
            e.rebind(UdpSocket::bind(any_port())?)?;
            moved = e.local_addr()? != before;
        }
        all.push(echo(l, 200).await?);
        tokio::time::sleep(Duration::from_millis(10)).await;
    }
    let mut r = spread(all);
    r["moved"] = json!(moved);
    Ok(r)
}

/// Packets of the DHT at the port of QUIC while calls are running, with a nonce as today (random)
/// and with its two highest bits 0 (QU4h).
async fn bench_dht(o: &Options, l: &Arc<Link>) -> Result<Value, Fail> {
    let ask = |mask: u8| async move {
        let u = tokio::net::UdpSocket::bind(any_port()).await?;
        u.connect(o.addr).await?;
        let (mut got, mut b) = (0, [0; 2048]);
        for _ in 0..200 {
            let mut p = [0u8; 256];
            getrandom::fill(&mut p)?;
            p[0] &= mask;
            u.send(&p).await?;
            if let Ok(Ok(n)) = tokio::time::timeout(Duration::from_millis(20), u.recv(&mut b)).await
                && b[..n] == p
            {
                got += 1;
            }
        }
        Ok::<i32, Fail>(got)
    };
    let calls = Options {
        seconds: 3.0,
        parallel: 4,
        ..o.clone()
    };
    let (echo, asked) = tokio::join!(bench_echo(&calls, l), async {
        Ok::<_, Fail>((ask(0xff).await?, ask(0x3f).await?))
    });
    let (today, masked) = asked?;
    Ok(json!({"sent": 200, "today": today, "masked": masked, "echo": echo?["count"]}))
}
