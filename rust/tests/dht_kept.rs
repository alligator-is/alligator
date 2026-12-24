//! The own entry after it has gone out, and contacts that are all gone, on 127.0.0.1 (SPEC 2.4,
//! PLANUNG KU1, KU2). Same cases as in js/src/dht-run.test.ts and go/dht_kept_test.go.

use std::net::{IpAddr, Ipv4Addr};
use std::sync::Arc;
use std::sync::atomic::{AtomicU64, AtomicUsize, Ordering::SeqCst};
use std::time::{Duration, Instant};

use alligator::dht_kept::dht_look_ms;
use alligator::*;

const LOOP: IpAddr = IpAddr::V4(Ipv4Addr::LOCALHOST);
const HOUR: u64 = 3_600_000;
const NOON: u64 = 20_834 * 24 * HOUR + 12 * HOUR; // away from the change of the day (DX3)

async fn until(what: &str, ok: impl Fn() -> bool) {
    let end = Instant::now() + Duration::from_secs(20);
    while !ok() {
        assert!(Instant::now() < end, "not reached: {what}");
        tokio::time::sleep(Duration::from_millis(20)).await;
    }
}

fn service(n: u8, ms: &Arc<AtomicU64>) -> DhtServiceOptions {
    let ms = ms.clone();
    DhtServiceOptions {
        ips: vec![LOOP],
        limits: DhtGuardLimits {
            requests_per_ip: 1_000_000, // all nodes have the same IP here
            stores_per_ip: 1_000_000,
            ..DhtGuardLimits::default()
        },
        now: Some(Arc::new(move || NOON + ms.load(SeqCst))),
        ..dht_service_options(
            create_identity(&[n; 32], Profile::Classic).unwrap(),
            net_key("dht-test"),
        )
    }
}

/// Starts a server that asks nobody by itself; after a restart its port may still be taken.
async fn server(n: u8, port: u16, ms: &Arc<AtomicU64>) -> Arc<DhtService> {
    let end = Instant::now() + Duration::from_secs(20);
    loop {
        match start_dht(DhtServiceOptions {
            port,
            ..service(n, ms)
        }) {
            Ok(s) => return s,
            Err(e) => assert!(Instant::now() < end, "port {port}: {e}"),
        }
        tokio::time::sleep(Duration::from_millis(20)).await;
    }
}

/// The same server again, without its entries.
async fn restart(s: &mut Arc<DhtService>, n: u8, ms: &Arc<AtomicU64>) {
    close_dht(s);
    *s = server(n, s.port, ms).await;
}

fn stored(s: &Arc<DhtService>) -> usize {
    dht_status(s).stored
}

fn free_port() -> u16 {
    let s = std::net::UdpSocket::bind((LOOP, 0)).unwrap();
    s.local_addr().unwrap().port()
}

/// A client that publishes at A and B.
struct Owner {
    a: Arc<DhtService>,
    b: Arc<DhtService>,
    c: Arc<DhtRun>,
    ms: Arc<AtomicU64>,
    /// How often its loop has asked for the own addresses: once a round, after the look.
    rounds: Arc<AtomicUsize>,
}

impl Drop for Owner {
    fn drop(&mut self) {
        close_dht_run(&self.c);
        [&self.a, &self.b].iter().for_each(|s| close_dht(s));
    }
}

/// With `random` 0 it looks after 4 min. `more` are ports of start contacts besides A and B.
async fn owner(timeout: Option<Duration>, more: &[u16]) -> Owner {
    let ms = Arc::new(AtomicU64::new(0));
    let (a, b) = (server(1, 0, &ms).await, server(2, 0, &ms).await);
    let ports = [a.port, b.port].into_iter().chain(more.iter().copied());
    let rounds = Arc::new(AtomicUsize::new(0));
    let (count, clock) = (rounds.clone(), ms.clone());
    let own = parse_multiaddr("/ip4/192.0.2.3/tcp/4100").unwrap();
    let options = DhtRunOptions {
        bootstrap: ports.map(|p| format!("/ip4/127.0.0.1/udp/{p}")).collect(),
        tick: Some(Duration::from_millis(50)),
        random: Arc::new(|| 0.0),
        ..dht_run_options(Arc::new(move || {
            count.fetch_add(1, SeqCst);
            vec![own.clone()]
        }))
    };
    let service = DhtServiceOptions {
        clock: Some(Arc::new(move || clock.load(SeqCst))),
        server: Arc::new(|| false),
        timeout,
        ..service(3, &ms)
    };
    let c = start_dht_run(start_dht(service).unwrap(), options);
    until("published", || dht_run_status(&c).published == 2).await;
    let o = Owner {
        a,
        b,
        c,
        ms,
        rounds,
    };
    settled(&o).await;
    o
}

/// Waits until the round that has published is over. A server that goes away before does not answer
/// its last request, and that is a sign: the owner looks sooner.
async fn settled(o: &Owner) {
    set(o, o.ms.load(SeqCst)).await;
}

/// Sets the clock and waits until the loop has done a whole round with it.
async fn set(o: &Owner, ms: u64) {
    o.ms.store(ms, SeqCst);
    let seen = o.rounds.load(SeqCst);
    until("a round", || o.rounds.load(SeqCst) >= seen + 2).await;
}

#[tokio::test]
async fn servers_that_have_lost_its_entry() {
    let mut o = owner(None, &[]).await;
    let ms = o.ms.clone();
    let mut at = 0;
    for wait in [240_000, 240_000, 480_000] {
        restart(&mut o.a, 1, &ms).await;
        restart(&mut o.b, 2, &ms).await;
        at += wait; // twice as long from the second loss in a row on
        set(&o, at - 1).await;
        assert_eq!((stored(&o.a), stored(&o.b)), (0, 0), "not before {at}");
        o.ms.store(at, SeqCst);
        until("published again", || (stored(&o.a), stored(&o.b)) == (1, 1)).await;
        settled(&o).await;
    }
    restart(&mut o.a, 1, &ms).await;
    at += 960_000;
    set(&o, at).await;
    assert_eq!((stored(&o.a), stored(&o.b)), (0, 1), "one of two is enough");
    restart(&mut o.b, 2, &ms).await;
    at += 240_000; // and the waiting time starts anew
    set(&o, at - 1).await;
    assert_eq!((stored(&o.a), stored(&o.b)), (0, 0), "not before {at}");
    o.ms.store(at, SeqCst);
    until("published again", || (stored(&o.a), stored(&o.b)) == (1, 1)).await;
    let minutes = [0, 1, 2, 9].map(|losses| dht_look_ms(losses, 0.5) / 60_000);
    assert_eq!(minutes, [5, 5, 10, 45]);
}

#[tokio::test]
async fn a_server_with_its_entry_is_to_be_forgotten() {
    let o = owner(None, &[]).await;
    let peer = &o.a.options.identity.peer_id;
    dht_forget(&o.c.service, peer); // no contact any more, only a server with the entry
    assert_eq!(
        dht_known_peer(&o.c, peer).map(|c| c.port),
        Some(o.a.port),
        "its address"
    );
    assert!(dht_forget_peer(&o.c, peer));
    assert_eq!(dht_known_peer(&o.c, peer), None);
    assert!(!dht_forget_peer(&o.c, peer), "nothing is left");
}

#[tokio::test]
async fn a_server_with_its_entry_does_not_answer() {
    let mut o = owner(Some(Duration::from_millis(200)), &[]).await;
    let ms = o.ms.clone();
    restart(&mut o.b, 2, &ms).await;
    close_dht(&o.a);
    let a = DhtAddress {
        ip: LOOP,
        port: o.a.port,
        peer_id: Some(o.a.options.identity.peer_id.clone()),
    };
    let r = dht_ask(&o.c.service, &a, DhtQuery::Ping).await;
    assert_eq!(r, Err(DhtAskError::Timeout));
    set(&o, 59_999).await;
    assert_eq!(stored(&o.b), 0, "a minute after the entry went out");
    o.ms.store(60_000, SeqCst);
    until("published again", || stored(&o.b) == 1).await;
}

#[tokio::test]
async fn all_contacts_are_gone() {
    let ports = [free_port(), free_port()];
    let o = owner(Some(Duration::from_millis(200)), &ports).await;
    close_dht(&o.a);
    close_dht(&o.b);
    let other = create_identity(&[1; 32], Profile::Classic).unwrap().peer_id;
    assert_eq!(dht_lookup(&o.c.service, &other, None).await, None);
    set(&o, 0).await;
    let status = dht_run_status(&o.c);
    assert_eq!(
        (status.state, status.service.contacts),
        (DHT_READY, 2),
        "it may be the own network"
    );
    // now start contacts at other addresses answer, one with the same key as before
    let (a, b) = (
        server(1, ports[0], &o.ms).await,
        server(4, ports[1], &o.ms).await,
    );
    o.ms.store(5_000, SeqCst);
    until("published there", || (stored(&a), stored(&b)) == (1, 1)).await;
    until("only they are contacts", || {
        let status = dht_run_status(&o.c);
        (status.state, status.service.contacts) == (DHT_READY, 2)
    })
    .await;
    [a, b].iter().for_each(|s| close_dht(s));
}
