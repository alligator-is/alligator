//! Fast streams with `"ordered": false` (SPEC 5.7): what was overtaken still comes in. Same tests as in
//! go/fast_order_test.go.

use super::*;
use crate::fast_queue::{late_item, make_room};

const PIECES: u64 = 40;
const SCRAPS: u64 = 41;

/// Takes items in any order (`pieces`) and sends them so (`scraps`).
fn unordered() -> Probe {
    let mut p = probe();
    let (item, got) = mpsc::unbounded_channel();
    let pieces = move |_: Call, input: Input, _: Output| {
        let item = item.clone();
        async move {
            while let Some(v) = input_next(&input).await? {
                let _ = item.send(v);
            }
            Ok(text("end"))
        }
    };
    let scraps = |_: Call, _: Input, _: Output| async { std::future::pending().await };
    let describe = || json!({"delivery": "fast", "ordered": false});
    let methods = vec![
        method(
            "pieces",
            PIECES,
            describe(),
            stream_handler(KIND_INPUT, pieces),
        ),
        method(
            "scraps",
            SCRAPS,
            describe(),
            stream_handler(KIND_OUTPUT, scraps),
        ),
    ];
    p.svc = create_service(methods).unwrap();
    p.got = got;
    p
}

#[tokio::test]
async fn overtaken_by_hand() {
    let mut r = raw_with(unordered()).await;
    let mut s = r.call(&[call(1, PIECES)]).await;
    // the caller only sends to `pieces`, so an ID is enough
    let entry = Value::Array(vec![int(SCRAPS), int(1), Value::Bool(false)]);
    let Frame::Notify { args, .. } = r.next_on_first().await else {
        panic!("no $fast");
    };
    assert_eq!(args, [int(PIECES), entry]);
    put(&mut s, &[say(1, "stream")]).await;
    expect(&mut r.p.got, &["stream"]).await;
    r.datagram(5, &[say(4, "five")]).await;
    r.datagram(3, &[say(4, "three")]).await;
    r.datagram(5, &[say(4, "five again")]).await;
    r.datagram(3, &[say(4, "three again")]).await;
    put(&mut s, &[say(1, "stream, late")]).await;
    expect(&mut r.p.got, &["five", "three", "stream, late"]).await;
    r.datagram(4, &[say(4, "four")]).await;
    r.datagram(6, &[say(4, "six")]).await;
    expect(&mut r.p.got, &["four", "six"]).await;

    put(&mut s, &[done(1, None)]).await;
    assert_eq!(answer_on(&mut s).await, done(1, Some(text("end"))));
    r.datagram(2, &[say(4, "after the end")]).await;
    r.datagram(7, &[say(4, "after the end")]).await;
    expect(&mut r.p.got, &[]).await;
}

/// A call of `scraps` at a caller that knows its rule.
async fn scraps(p: &Probe, config: RpcConfig) -> (RpcConn, Stream, RpcConn, Vec<QuicEndpoint>) {
    let (c, s, open) = pair(Way::Quic, &p.svc).await;
    let (c, peer) = (serve_rpc(c, None, config), serve(s, Some(p.svc.clone())));
    let s = source(&c, "scraps", vec![]).await.unwrap();
    let known = || c.fast.lock().unwrap().rules.contains_key(&SCRAPS);
    until("no $fast", known).await;
    (c, s, peer, open)
}

fn items(s: &Stream) -> Vec<Value> {
    s.e.data.lock().unwrap().items.iter().cloned().collect()
}

/// The caller learns from `$fast` that a method sends in any order; until then it drops what was overtaken.
#[tokio::test]
async fn overtaken_output() {
    let p = unordered();
    let (c, s, _peer, _open) = scraps(&p, RpcConfig::default()).await;
    let take = |ns: [u64; 2]| ns.into_iter().for_each(|n| take_fast(&c, &s.e, n, int(n)));
    take([5, 3]);
    c.fast.lock().unwrap().rules.clear(); // as if there were no $fast
    take([4, 6]);
    assert_eq!(items(&s), [5, 3, 6].map(int));
}

/// The newest are those with the highest counters, not those that came last.
#[tokio::test]
async fn the_newest_stay() {
    let p = unordered();
    let config = RpcConfig {
        max_buffered_bytes: 10_000,
        ..RpcConfig::default()
    };
    let (c, s, _peer, _open) = scraps(&p, config).await;
    let take = |n: u64, v: Value| take_fast(&c, &s.e, n, v);
    crate::rpc::add_item(&c, &mut s.e.data.lock().unwrap(), text("stream"), 0);
    take(30, int(30));
    for n in 1..=20 {
        take(n, int(n));
    }
    take(2, int(2)); // older than all that wait
    let want: Vec<Value> = [30].into_iter().chain(6..=20).map(int).collect();
    assert_eq!(items(&s), want);
    let late = late_item(&c, &s.e, &text("stream"));
    assert!(!late, "an item from the stream is older than all of them");
    assert_eq!(c.buffered.load(SeqCst), 16 * crate::value_size(&int(30)));

    // the same if the bytes are short
    let other = source(&c, "scraps", vec![]).await.unwrap();
    let mut d = other.e.data.lock().unwrap();
    let rule = crate::fast_queue::fast_rule(&c, &other.e);
    let mut add = |rank: u64, v: Value| {
        let room = make_room(&c, &mut d, rule, rank, crate::value_size(&v));
        if room {
            crate::rpc::add_item(&c, &mut d, v, rank);
        }
        let ranks: Vec<u64> = d.about.iter().map(|x| x.rank).collect();
        (room, ranks)
    };
    let large = || text(&"a".repeat(4000));
    add(9, large());
    add(7, text("seven"));
    assert_eq!(add(8, large()), (true, vec![9, 7, 8]));
    assert_eq!(add(6, large()), (false, vec![9, 7, 8]));
    assert_eq!(add(10, large()), (true, vec![9, 10]));
}
