//! quic-spike is the trial for QUIC as a second transport (PLANUNG QU4), the counterpart of the
//! program in ../go, with the same arguments (see ../go/main.go; `mitm` is only there).
mod bench;
#[cfg(feature = "with-quiche")]
mod cloudflare;
mod link;
mod port;
mod s2n;
mod shared;
mod shared_check;
mod tls;
mod udx;

use std::sync::Arc;
use std::time::{Duration, Instant};

use alligator::identity::Profile;

use link::{Call, Fail, Link};

fn arg(args: &[String], name: &str, default: &str) -> String {
    let at = args
        .iter()
        .position(|a| a.trim_start_matches('-') == name && a.starts_with('-'));
    at.and_then(|i| args.get(i + 1))
        .cloned()
        .unwrap_or_else(|| default.into())
}

#[tokio::main]
async fn main() -> Result<(), Fail> {
    let args: Vec<String> = std::env::args().skip(1).collect();
    let get = |name, default| arg(&args, name, default);
    let profile = if get("profile", "pq") == "classic" {
        Profile::Classic
    } else {
        Profile::Pq
    };
    match args.first().map(String::as_str) {
        Some("serve") => {
            let bbr = args.iter().any(|a| a == "-bbr");
            let addr = get("listen", "127.0.0.1:0");
            if args.iter().any(|a| a == "-s2n") {
                let s = s2n::listen(addr.parse()?, profile, bbr)?;
                println!("listening {addr}");
                s2n::serve(s, profile, serve_link).await;
                return Ok(());
            }
            #[cfg(feature = "with-quiche")]
            if args.iter().any(|a| a == "-quiche") {
                return cloudflare::serve(addr.parse()?, profile, bbr, serve_link).await;
            }
            serve(&addr, profile, bbr).await
        }
        Some("client") => {
            let o = bench::Options {
                addr: get("connect", "").parse()?,
                transport: get("transport", "quic"),
                groups: get("groups", ""),
                bench: get("bench", "echo"),
                profile,
                n: get("n", "20").parse()?,
                parallel: get("parallel", "1").parse()?,
                seconds: get("seconds", "5").parse()?,
                size: get("size", "200").parse()?,
                window: get("window", "1").parse()?,
                fast: args.iter().any(|a| a == "-fast"),
            };
            println!("{}", bench::bench(o).await?);
            Ok(())
        }
        Some(part @ ("raw-serve" | "raw")) => {
            let (own, peer) = (get("listen", "").parse()?, get("connect", "").parse()?);
            let size = get("size", "1000000").parse()?;
            udx::raw(own, peer, part == "raw-serve", size).await
        }
        Some("shared") => shared_check::check(get("seconds", "3").parse()?).await,
        _ => Err("serve, client, raw-serve, raw or shared".into()),
    }
}

async fn serve(addr: &str, profile: Profile, bbr: bool) -> Result<(), Fail> {
    let e = link::endpoint(addr.parse()?, Some(profile), bbr)?;
    let tcp = tokio::net::TcpListener::bind(e.local_addr()?).await?;
    let over_udx = udx::listen(
        tcp.local_addr()?,
        profile,
        |u, c| async move {
            serve_call(&Fast::Udx(u), c).await;
        },
        serve_link,
    );
    tokio::spawn(async move {
        if let Err(e) = over_udx.await {
            eprintln!("udx: {e}");
        }
    });
    println!("listening {}", tcp.local_addr()?);
    tokio::spawn(async move {
        while let Ok((s, _)) = tcp.accept().await {
            alligator::transport::tune_tcp(&s);
            tokio::spawn(async move {
                if let Ok(c) = link::handshake(Box::new(s), profile, &[], false).await {
                    serve_link(link::tcp_link(c)).await;
                }
            });
        }
    });
    while let Some(c) = e.accept().await {
        tokio::spawn(async move {
            let Ok(c) = c.await else { return };
            let hs = link::quic_link(c.clone(), profile, false);
            match tokio::time::timeout(Duration::from_secs(10), hs).await {
                Ok(Ok(l)) => serve_link(l).await,
                _ => c.close(1u32.into(), b""),
            }
        });
    }
    Ok(())
}

/// Where items go as datagrams.
#[derive(Clone)]
enum Fast {
    None,
    Quic(quinn::Connection),
    Udx(Arc<udx::Udx>),
}

async fn serve_link(l: Link) {
    let fast = match &l {
        Link::Quic { conn, .. } => Fast::Quic(conn.clone()),
        _ => Fast::None,
    };
    while let Ok(c) = link::accept(&l).await {
        let fast = fast.clone();
        tokio::spawn(async move { serve_call(&fast, c).await });
    }
}

/// E = echo, D = data for some milliseconds, I = items at a fixed interval.
async fn serve_call(l: &Fast, mut c: Call) {
    let Ok(Some(m)) = link::recv(&mut c).await else {
        return;
    };
    let number = |at: usize| {
        m.get(at..at + 4)
            .map_or(0, |b| u32::from_be_bytes([b[0], b[1], b[2], b[3]]))
    };
    match m.first() {
        Some(b'E') => link::send_last(&mut c, &m).await.unwrap_or(()),
        Some(b'D') => {
            let (start, chunk) = (Instant::now(), vec![0; 32 << 10]);
            let long = Duration::from_millis(number(1).into());
            while start.elapsed() < long && link::send(&mut c, &chunk).await.is_ok() {}
        }
        Some(b'I') => {
            let fast = m.get(9) == Some(&1);
            let every = Duration::from_millis(number(5).max(1).into());
            let mut t = tokio::time::interval(every);
            for i in 0..number(1) {
                t.tick().await;
                let mut item = [&i.to_be_bytes()[..], &bench::unix_nanos().to_be_bytes()].concat();
                item.resize(200, 0);
                match l {
                    Fast::Quic(conn) if fast => conn.send_datagram(item.into()).unwrap_or(()),
                    Fast::Udx(u) if fast => udx::send_datagram(u, &item).unwrap_or(()),
                    _ => {
                        if link::send(&mut c, &item).await.is_err() {
                            return;
                        }
                    }
                }
            }
            if fast {
                tokio::time::sleep(Duration::from_millis(500)).await; // the last ones are on their way
            }
        }
        _ => {}
    }
    if m.first() != Some(&b'E') {
        link::close_send(&mut c).await;
    }
    // a stream counts as open until its end is read, and only a limited number may be open
    while let Ok(Some(_)) = link::recv(&mut c).await {}
}
