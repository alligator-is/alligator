//! Nodes of the Mainline DHT by the library `mainline` (PLANUNG 69 step 4d.8), as a counterpart that
//! does not come from this repository:
//!
//!   mainline-peer serve <port> <ip> [<ip>]...
//!       one server per IP, which know each other; prints "ready" and runs until stdin ends
//!   mainline-peer get <ip> <k> <ip>:<port> [<ip>:<port>]...
//!       a client at this IP looks for the latest mutable item of the key k (hex) with these start
//!       contacts; prints "<seq> <v>" (v in hex) or "none"
//!
//! Every address must be in 198.18.0.0/15, which is only for tests and leads nowhere in the
//! internet: so it can never reach the real network, whatever it is called with.

// the library wants everybody to use its async interface; for a test the other one is simpler
#![allow(deprecated)]

use mainline::Dht;
use std::io::Read;
use std::net::{Ipv4Addr, SocketAddrV4};
use std::time::{Duration, Instant};

type R<T> = Result<T, Box<dyn std::error::Error>>;

fn main() -> R<()> {
    let args: Vec<String> = std::env::args().skip(1).collect();
    match args.as_slice() {
        [mode, port, ips @ ..] if mode == "serve" && !ips.is_empty() => serve(port.parse()?, ips),
        [mode, ip, k, start @ ..] if mode == "get" && !start.is_empty() => get(ip, k, start),
        _ => Err("usage: mainline-peer serve <port> <ip>... | get <ip> <k> <ip>:<port>...".into()),
    }
}

fn test_ip(s: &str) -> R<Ipv4Addr> {
    let ip: Ipv4Addr = s.parse()?;
    match ip.octets() {
        [198, 18 | 19, ..] => Ok(ip),
        _ => Err(format!("{ip} is not in 198.18.0.0/15").into()),
    }
}

fn contact(s: &str) -> R<SocketAddrV4> {
    let a: SocketAddrV4 = s.parse()?;
    test_ip(&a.ip().to_string())?;
    Ok(a)
}

fn serve(port: u16, ips: &[String]) -> R<()> {
    let ips: Vec<Ipv4Addr> = ips.iter().map(|s| test_ip(s)).collect::<R<_>>()?;
    let first = SocketAddrV4::new(ips[0], port);
    let mut nodes = Vec::new();
    for ip in ips {
        let mut b = Dht::builder();
        b.server_mode().bind_address(ip).port(port);
        if ip == *first.ip() {
            b.no_bootstrap();
        } else {
            b.bootstrap(&[first]);
        }
        nodes.push(b.build()?);
    }
    let others = &nodes[1..];
    let end = Instant::now() + Duration::from_secs(20);
    while !others.iter().all(Dht::bootstrapped) {
        if Instant::now() > end {
            return Err("the servers do not find each other".into());
        }
    }
    println!("ready");
    std::io::stdin().read_to_end(&mut Vec::new())?;
    Ok(())
}

fn get(ip: &str, k: &str, start: &[String]) -> R<()> {
    let start: Vec<SocketAddrV4> = start.iter().map(|s| contact(s)).collect::<R<_>>()?;
    let mut key = [0u8; 32];
    if k.len() != 64 || !k.is_ascii() {
        return Err("k has 64 hex digits".into());
    }
    for (i, b) in key.iter_mut().enumerate() {
        *b = u8::from_str_radix(&k[2 * i..2 * i + 2], 16)?;
    }
    let mut b = Dht::builder();
    let dht = b.bootstrap(&start).bind_address(test_ip(ip)?).build()?;
    match dht.get_mutable_most_recent(&key, None) {
        None => println!("none"),
        Some(item) => {
            let v: String = item.value().iter().map(|b| format!("{b:02x}")).collect();
            println!("{} {v}", item.seq());
        }
    }
    Ok(())
}
