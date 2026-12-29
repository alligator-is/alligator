//! Waiting times when the clock goes back (PLANUNG CI13): a kept peer is dialed again, a kept
//! peer's hole punching waits only for the rest, and the manager's own clock is monotonic.

use alligator::run::{RunOptions, RunningNode, close_node, run_node};
use alligator::*;
use biscuit_auth::{Algorithm, Biscuit, PrivateKey};
use ed25519_dalek::SigningKey;
use std::path::PathBuf;
use std::sync::Arc;
use std::sync::atomic::{AtomicU64, AtomicUsize, Ordering};
use std::time::{Duration, SystemTime, UNIX_EPOCH};

static ROOT: [u8; 32] = [7; 32];

fn peer_of(seed: u8) -> PeerId {
    create_identity(&[seed; 32], Profile::Classic)
        .unwrap()
        .peer_id
}

fn token(holder: u8) -> TokenBundle {
    let h: String = peer_of(holder)
        .0
        .iter()
        .map(|b| format!("{b:02x}"))
        .collect();
    let key = PrivateKey::from_bytes(&ROOT, Algorithm::Ed25519).unwrap();
    let b = Biscuit::builder()
        .code(format!("holder(hex:{h}); right(\"echo\");").as_str())
        .unwrap()
        .build(&key)
        .unwrap();
    TokenBundle {
        token: b.to_vec().unwrap(),
        seal: None,
        root_pq_key: None,
        mandates: Vec::new(),
    }
}

struct Node {
    n: RunningNode,
    dir: PathBuf,
}

impl Drop for Node {
    fn drop(&mut self) {
        close_node(&self.n);
        let _ = std::fs::remove_dir_all(&self.dir);
    }
}

fn system_ms() -> u64 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .unwrap()
        .as_millis() as u64
}

/// A port that closes every connection at once: a peer there can never be reached, and each
/// attempt fails without delay.
async fn unreachable_port() -> u16 {
    let l = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
    let port = l.local_addr().unwrap().port();
    tokio::spawn(async move {
        while let Ok((s, _)) = l.accept().await {
            drop(s);
        }
    });
    port
}

/// A node that keeps a peer it can never reach, with random 0.5 and `now` as its clock (none:
/// the default ones); returns it and how often it began to dial the peer.
async fn keeping(name: &str, now: Option<Clock>) -> (Node, Arc<AtomicUsize>) {
    let dir = std::env::temp_dir().join(format!("alg-clock-{name}-{}", std::process::id()));
    let _ = std::fs::remove_dir_all(&dir);
    std::fs::create_dir_all(&dir).unwrap();
    save_held(&held_dir(&dir.join("node.json")), &token(3)).unwrap();
    std::fs::write(dir.join("node.seed"), format!("{}\n", "03".repeat(32))).unwrap();
    let mut root = vec![0xed, 0x01];
    root.extend(SigningKey::from_bytes(&ROOT).verifying_key().as_bytes());
    let addr = format!("/ip4/127.0.0.1/tcp/{}", unreachable_port().await);
    let ticket = ticket_text(&Ticket {
        peer_id: peer_of(9),
        addrs: vec![parse_multiaddr(&addr).unwrap()],
        static_ek: None,
    })
    .unwrap();
    let cfg = serde_json::json!({"v": 1, "seed": "node.seed", "appKey": "test",
        "profile": "classic", "listen": ["/ip4/127.0.0.1/tcp/0"], "mdns": false, "local": false,
        "roots": [root_id_text(&root)], "limits": {"datalogTimeMs": 1000},
        "connect": {"keep": [ticket]}});
    std::fs::write(dir.join("node.json"), cfg.to_string()).unwrap();
    let dials = Arc::new(AtomicUsize::new(0));
    let (d2, x) = (dials.clone(), peer_of(9));
    let on_peer: OnPeer = Arc::new(move |p: &PeerId, s: &str| {
        if *p == x && s == PEER_CONNECTING {
            d2.fetch_add(1, Ordering::SeqCst);
        }
    });
    let opts = RunOptions {
        on_peer: Some(on_peer),
        random: Some(Arc::new(|| 0.5)),
        now,
        ..RunOptions::default()
    };
    let n = run_node(&dir.join("node.json"), opts).await.unwrap();
    (Node { n, dir }, dials)
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn kept_peer_dialed_again_when_the_clock_goes_back() {
    // steady, with the default clock: 0, 1 and 3 s
    let (a, dials) = keeping("steady", None).await;
    tokio::time::sleep(Duration::from_millis(3600)).await;
    assert_eq!(dials.load(Ordering::SeqCst), 3);
    drop(a);
    // 300 ms back after 200 ms: the timer of the first waiting time comes early by the clock
    let back_from = Arc::new(AtomicU64::new(u64::MAX));
    let b2 = back_from.clone();
    let clock: Clock = Arc::new(move || {
        let now = system_ms();
        if now > b2.load(Ordering::SeqCst) {
            now - 300
        } else {
            now
        }
    });
    let (b, dials) = keeping("back", Some(clock)).await;
    back_from.store(system_ms() + 200, Ordering::SeqCst);
    tokio::time::sleep(Duration::from_millis(3900)).await;
    let n = dials.load(Ordering::SeqCst);
    assert!(
        n >= 3,
        "dialed again after the rest of the waiting time: {n}"
    );
    drop(b);
}

#[test]
fn monotonic_now_is_close_to_the_system_clock_and_never_goes_back() {
    let first = monotonic_now();
    assert!(
        first.abs_diff(system_ms()) < 60_000,
        "close to the system clock"
    );
    let mut last = first;
    for _ in 0..10_000 {
        let t = monotonic_now();
        assert!(t >= last, "never back");
        last = t;
    }
}

#[test]
fn punch_retry_in_is_the_rest_of_the_waiting_time() {
    let mut waits = PunchWaits::new();
    let b = peer_of(41);
    let t = 1_000_000u64;
    let delay = punch_failed(&mut waits, &b, t, None);
    assert_eq!(punch_retry_in(&waits, &b, t), delay);
    // the timer fires after `delay`, but the clock went back 1 s meanwhile: 1 s more, not 30 min
    let end = t + delay.as_millis() as u64;
    assert_eq!(
        punch_retry_in(&waits, &b, end - 1000),
        Duration::from_secs(1)
    );
    assert_eq!(punch_retry_in(&waits, &b, end), Duration::ZERO);
    assert_eq!(
        punch_retry_in(&waits, &peer_of(42), t),
        Duration::ZERO,
        "without a waiting time"
    );
}
