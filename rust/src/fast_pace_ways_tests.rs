//! `stream_pace` and `stream_line` over all transports, and with a node that lets no more than 16 items come at
//! once. Same tests as in go/fast_pace_ways_test.go.

use super::*;
use crate::fast_pace::{output_pace, stream_line, stream_pace};

const FLOW: u64 = 50;
const FILM: u64 = 51;
const NEWEST: u64 = 52;
const AHEAD: Duration = Duration::from_millis(50);

/// `flow` and `newest`, which has no `queue`, take items, `film` sends the numbers up to its argument, one each millisecond.
fn flowing() -> (Arc<Service>, mpsc::UnboundedReceiver<Value>) {
    let (svc, got, _) = flowing_until();
    (svc, got)
}

/// With what those wait for from number 299 on: until somebody sends `true`, or nobody can any more.
fn flowing_until() -> (
    Arc<Service>,
    mpsc::UnboundedReceiver<Value>,
    watch::Sender<bool>,
) {
    let (item, got) = mpsc::unbounded_channel();
    let (hold, held) = watch::channel(false);
    let flow = move |_: Call, input: Input, _: Output| {
        let (item, mut held) = (item.clone(), held.clone());
        async move {
            while let Some(v) = input_next(&input).await? {
                let waits = number(Some(v.clone())) >= 299;
                let _ = item.send(v);
                if waits {
                    let _ = held.wait_for(|x| *x).await;
                }
            }
            Ok(Value::Null)
        }
    };
    let film = |c: Call, _: Input, out: Output| async move {
        output_pace(&out, AHEAD);
        for i in 0..number(c.args.first().cloned()) {
            output_send(&out, int(i)).await?;
            sleep(Duration::from_millis(1)).await;
        }
        std::future::pending().await
    };
    let describe = || json!({"delivery": "fast", "queue": 64});
    let methods = vec![
        method(
            "newest",
            NEWEST,
            json!({"delivery": "fast"}),
            stream_handler(KIND_INPUT, flow.clone()),
        ),
        method("flow", FLOW, describe(), stream_handler(KIND_INPUT, flow)),
        method("film", FILM, describe(), stream_handler(KIND_OUTPUT, film)),
    ];
    (create_service(methods).unwrap(), got, hold)
}

fn over_datagrams(s: &Stream) -> bool {
    s.e.data.lock().unwrap().last_datagram.is_some()
}

#[tokio::test]
async fn all_items_come_over_the_stream() {
    for way in WAYS {
        let (svc, mut got, hold) = flowing_until();
        let (c, s, _open) = pair(way, &svc).await;
        let (c, s2) = (serve(c, None), serve(s, Some(svc)));
        let up = open_stream_name(&c, "flow", vec![]).await.unwrap();
        stream_pace(&up, AHEAD);
        until("no $fast", || peer_takes_fast(&c, FLOW)).await;
        for i in 0..300 {
            stream_send(&up, int(i)).await.unwrap();
            sleep(Duration::from_millis(1)).await;
        }
        for i in 0..300 {
            assert_eq!(next(&mut got).await, int(i), "{way:?}");
        }
        let at_the_other = s2.state.lock().unwrap().inbound.values().next().cloned();
        let last = at_the_other.unwrap().data.lock().unwrap().last_datagram;
        assert_eq!(last, None, "{way:?}: not over the stream");
        let l = stream_line(&up);
        assert_eq!(
            (l.waiting, l.dropped, l.slow),
            (0, 0, false),
            "{way:?} {l:?}"
        );
        assert!(l.quickest > Duration::ZERO && l.trip >= l.quickest, "{l:?}");
        for i in 300..400 {
            stream_send(&up, int(i)).await.unwrap(); // the last ones wait here, 64 at most
        }
        until("not slow", || stream_line(&up).slow).await;
        let l = stream_line(&up);
        assert!(l.waits >= AHEAD / 2, "{way:?}: slow too early: {l:?}");
        hold.send(true).unwrap();
        while next(&mut got).await != int(399) {}
        let l = stream_line(&up);
        assert!(!l.slow, "{way:?}: slow with nothing waiting: {l:?}");

        let down = source(&c, "film", vec![int(100)]).await.unwrap();
        for i in 0..100 {
            assert_eq!(stream_recv(&down).await, Ok(Some(int(i))), "{way:?}");
        }
        assert!(!over_datagrams(&down), "{way:?}");
    }
}

/// Without `queue` an item that waits is dropped before it gets old.
#[tokio::test]
async fn a_pace_without_a_queue() {
    for way in [Way::Tcp, Way::WithoutDatagrams] {
        let (svc, _got, hold) = flowing_until();
        let (c, s, _open) = pair(way, &svc).await;
        let (c, _s) = (serve(c, None), serve(s, Some(svc)));
        let up = open_stream_name(&c, "newest", vec![]).await.unwrap();
        stream_pace(&up, AHEAD);
        until("no $fast", || peer_takes_fast(&c, NEWEST)).await;
        for i in 0..200 {
            stream_send(&up, int(i)).await.unwrap();
            sleep(Duration::from_millis(1)).await;
        }
        let l = stream_line(&up);
        assert!(!l.slow, "{way:?} {l:?}");
        let end = Instant::now() + SECOND;
        // on a busy computer one item may wait long enough before the next one drops it (PLANUNG CI46)
        let enough = || {
            let l = stream_line(&up);
            l.slow && l.dropped > 0
        };
        while !enough() {
            assert!(Instant::now() < end, "{way:?}: not slow");
            stream_send(&up, int(299)).await.unwrap();
            sleep(Duration::from_millis(1)).await;
        }
        {
            let own = &up.e.data.lock().unwrap().own;
            let at = own.pace.as_ref().unwrap().dropped_at;
            assert!(own.dropped > 0 && at.is_some(), "{way:?}: none dropped");
        }
        hold.send(true).unwrap();
        until("slow for ever", || !stream_line(&up).slow).await;
    }
}

/// Without `stream_pace` everything stays in datagrams, and the line is known there, too.
#[tokio::test]
async fn datagrams_without_a_pace() {
    let (svc, mut got) = flowing();
    let (c, s, _open) = pair(Way::Quic, &svc).await;
    let (c, s2) = (serve(c, None), serve(s, Some(svc)));
    let up = open_stream_name(&c, "flow", vec![]).await.unwrap();
    until("no $fast", || peer_takes_fast(&c, FLOW)).await;
    for i in 0..50 {
        stream_send(&up, int(i)).await.unwrap();
        sleep(Duration::from_millis(1)).await;
    }
    next(&mut got).await;
    let e = s2.state.lock().unwrap().inbound.values().next().cloned();
    let e = e.unwrap();
    until("no datagram", || {
        e.data.lock().unwrap().last_datagram.is_some()
    })
    .await;
    until("still waiting", || stream_line(&up).waiting == 0).await;
    let l = stream_line(&up);
    assert!(l.rate > 0.0 && !l.slow && l.dropped == 0, "{l:?}");
    stream_pace(&up, AHEAD); // too late: items in datagrams stay there
    stream_send(&up, int(50)).await.unwrap();
    let datagrams = in_datagrams(&c, &up.e.data.lock().unwrap(), 64).is_some();
    assert!(datagrams);
}

/// An older node: from now on in datagrams. As long as somebody still sends an item over the stream, a newer one waits
/// behind it. Otherwise it would overtake that, and an older node would drop the one that comes late.
#[tokio::test]
async fn no_datagram_overtakes_an_item_on_the_stream() {
    let (svc, mut got) = flowing();
    let (c, s, _open) = pair(Way::Quic, &svc).await;
    let (c, _s) = (serve(c, None), serve(s, Some(svc)));
    let up = open_stream_name(&c, "flow", vec![]).await.unwrap();
    until("no $fast", || peer_takes_fast(&c, FLOW)).await;
    up.e.data.lock().unwrap().own.flushing = true; // it has just taken the last item
    stream_send(&up, int(1)).await.unwrap();
    let waiting = || up.e.data.lock().unwrap().own.items.len();
    assert_eq!(waiting(), 1);
    assert!(flush_fast(&c, &up.e) == Flushed::All); // now it goes on
    assert_eq!(waiting(), 0);
    assert!(up.e.data.lock().unwrap().own.in_datagrams);
    assert_eq!(next(&mut got).await, int(1));
}

/// A caller of an earlier draft does not widen the window over QUIC. Its first CREDIT says so, and from then on
/// the items come in datagrams.
#[tokio::test]
async fn a_caller_that_does_not_widen() {
    let (svc, _got) = flowing();
    let (mut c, s, _open) = pair(Way::Quic, &svc).await;
    let _s = serve(s, Some(svc));
    send(&mut c, &encode_frames(&[Frame::Pad(vec![])]).unwrap())
        .await
        .unwrap();
    let streams = c.streams.clone().unwrap();
    let mut call = open_quic_stream(&streams).await.unwrap();
    let args = vec![int(200)];
    let film = Frame::Call {
        id: 1,
        method: FILM,
        args,
    };
    put(&mut call, &[film]).await;
    let mut came = vec![]; // several may come in one message
    while came.len() < 16 {
        let msg = timeout(SECOND, recv_quic(&mut call.recv)).await;
        let msg = msg.expect("no more items").unwrap().unwrap();
        came.extend(decode_frames(&msg).unwrap());
    }
    let first: Vec<_> = (0..16).map(|i| item(1, int(i))).collect();
    assert_eq!(came, first);
    let nothing = timeout(Duration::from_millis(50), recv_quic(&mut call.recv)).await;
    assert!(nothing.is_err(), "more than the window");
    // one for nothing says nothing
    let credits = [0, 8].map(|n| Frame::Credit { id: 1, n });
    put(&mut call, &credits).await;
    let mut o = quic_datagram_opener(&streams).unwrap();
    let mut least = 16;
    for _ in 0..50 {
        let b = timeout(SECOND, recv_datagram(&streams.datagrams))
            .await
            .unwrap();
        let (pt, _) = open_datagram(&mut o, &b).unwrap();
        let Some(Frame::Item { id, value }) = datagram_frame(&pt) else {
            panic!("no item");
        };
        let n = number(Some(value));
        assert!(id == call.id && n >= least, "{n} after {least}");
        least = n + 1;
    }
    let nothing = timeout(Duration::from_millis(50), recv_quic(&mut call.recv)).await;
    assert!(
        nothing.is_err(),
        "an item over the stream after one in a datagram"
    );
}

/// A CREDIT makes the window larger and lets more go out, both at once. An item that went out in between made the
/// pace wait for items that were never there, and after 32 of them nothing came any more.
#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn a_credit_counts_at_once() {
    let (svc, _got) = flowing();
    let (mut c, s, _open) = pair(Way::Quic, &svc).await;
    let s = serve(s, Some(svc));
    send(&mut c, &encode_frames(&[Frame::Pad(vec![])]).unwrap())
        .await
        .unwrap();
    let streams = c.streams.clone().unwrap();
    let mut calls = vec![]; // a stream that is dropped would end the connection
    for id in (1..40).step_by(2) {
        let mut call = open_quic_stream(&streams).await.unwrap();
        let film = Frame::Call {
            id,
            method: FILM,
            args: vec![int(0)], // it sends nothing, so nothing is ever under way
        };
        put(&mut call, &[film]).await;
        let number = call.id;
        let found = || {
            let st = s.state.lock().unwrap();
            let e = st.inbound.values().find(|e| e.lane.number == number);
            e.cloned()
        };
        until("no call", || found().is_some()).await;
        let e = found().unwrap();
        let e2 = e.clone();
        let sees = std::thread::spawn(move || {
            loop {
                let d = e2.data.lock().unwrap();
                if under_way(&d) != 0 || d.own.wider == 48 {
                    return under_way(&d);
                }
            }
        });
        for _ in 0..48 {
            put(&mut call, &[Frame::Credit { id, n: 1 }]).await;
        }
        until("not all CREDITs", || sees.is_finished()).await;
        let under_way = sees.join().unwrap();
        assert_eq!(under_way, 0, "items under way that never went out");
        calls.push(call);
    }
}
