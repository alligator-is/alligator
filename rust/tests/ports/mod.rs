//! A port for a node whose address is needed before it runs; also for the tests of the command.

use std::net::{TcpListener, UdpSocket};
use std::sync::OnceLock;
use std::sync::atomic::{AtomicU32, Ordering};
use std::time::{SystemTime, UNIX_EPOCH};

/// Below the ports that the system gives out by itself (Linux from 32768, Windows and macOS from
/// 49152): between the look and the start of the node no other program gets the port by chance
/// (PLANUNG MB25).
const FIRST: u32 = 20_000;
const PORTS: u32 = 12_000;
/// Goes to every port once: 7 919 is a prime that does not divide `PORTS`.
const STEP: u32 = 7_919;

/// Where this test program begins: several run at the same time.
fn start() -> u32 {
    static START: OnceLock<u32> = OnceLock::new();
    *START.get_or_init(|| {
        let nanos = SystemTime::now().duration_since(UNIX_EPOCH).unwrap();
        (nanos.subsec_nanos() / 100).wrapping_add(std::process::id().wrapping_mul(31)) % PORTS
    })
}

/// A port on 127.0.0.1 that is free for TCP and for UDP: the two have different ones, and Windows
/// keeps whole ranges for itself (`netsh int ipv4 show excludedportrange udp`).
pub fn free_port() -> u16 {
    static TAKEN: AtomicU32 = AtomicU32::new(0);
    for _ in 0..PORTS {
        let n = TAKEN.fetch_add(1, Ordering::Relaxed) % PORTS;
        let port = u16::try_from(FIRST + (start() + n * STEP) % PORTS).unwrap();
        let at = ("127.0.0.1", port);
        if TcpListener::bind(at).is_ok() && UdpSocket::bind(at).is_ok() {
            return port;
        }
    }
    panic!("no free port");
}
