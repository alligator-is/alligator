//! `stream_pace` and `stream_line` over all transports, and with a node that lets no more than 16 items come at
//! once. Same tests as in go/fast_pace_ways_test.go.

use super::*;
use crate::fast_pace::{output_pace, stream_line, stream_pace};

const FLOW: u64 = 50;
const FILM: u64 = 51;
const AHEAD: Duration = Duration::from_millis(50);

/// `flow` takes items, `film` sends the numbers up to its argument, one each millisecond.
fn flowing() -> (Arc<Service>, mpsc::UnboundedReceiver<Value>) {
    let (item, got) = mpsc::unbounded_channel();
    let flow = move |_: Call, input: Input, _: Output| {
        let item = item.clone();
        async move {
            while let Some(v) = input_next(&input).await? {
                let _ = item.send(v);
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
        method("flow", FLOW, describe(), stream_handler(KIND_INPUT, flow)),
        method("film", FILM, describe(), stream_handler(KIND_OUTPUT, film)),
    ];
    (create_service(methods).unwrap(), got)
}

fn over_datagrams(s: &Stream) -> bool {
    s.e.data.lock().unwrap().last_datagram.is_some()
}

#[tokio::test]
async fn all_items_come_over_the_stream() {
    for way in WAYS {
        let (svc, mut got) = flowing();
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

        let down = source(&c, "film", vec![int(100)]).await.unwrap();
        for i in 0..100 {
            assert_eq!(stream_recv(&down).await, Ok(Some(int(i))), "{way:?}");
        }
        assert!(!over_datagrams(&down), "{way:?}");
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
    for i in 0..16 {
        assert_eq!(answer_on(&mut call).await, item(1, int(i)));
    }
    let nothing = timeout(Duration::from_millis(50), recv_quic(&mut call.recv)).await;
    assert!(nothing.is_err(), "more than the window");
    put(&mut call, &[Frame::Credit { id: 1, n: 8 }]).await;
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
