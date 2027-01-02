//! Fast streams with `queue` (SPEC 5.7) over all transports. Same tests as in go/fast_queue_test.go and
//! js/src/fast-queue.test.ts.

use super::*;

const BURST: u64 = 30;
const FEW: u64 = 31;
const TAKE: u64 = 32;

/// `burst` and `few` send the numbers up to their argument and then say so; `take` reads none of its items
/// before `hold`.
struct Queued {
    svc: Arc<Service>,
    sent: mpsc::UnboundedReceiver<()>,
    got: mpsc::UnboundedReceiver<Value>,
    hold: watch::Sender<bool>,
}

fn queued() -> Queued {
    let (done, sent) = mpsc::unbounded_channel();
    let (item, got) = mpsc::unbounded_channel();
    let hold = watch::Sender::new(false);
    let burst = |name, id, queue: u64| {
        let done = done.clone();
        let send = move |c: Call, _: Input, out: Output| {
            let done = done.clone();
            async move {
                until("no credits", || have_credits(&c.conn, queue)).await;
                for i in 1..=number(c.args.first().cloned()) {
                    output_send(&out, int(i)).await?;
                }
                let _ = done.send(());
                std::future::pending().await
            }
        };
        let describe = json!({"delivery": "fast", "queue": queue});
        method(name, id, describe, stream_handler(KIND_OUTPUT, send))
    };
    let h = hold.clone();
    let take = move |_: Call, input: Input, _: Output| {
        let (item, mut hold) = (item.clone(), h.subscribe());
        async move {
            let _ = hold.wait_for(|h| *h).await;
            while let Some(v) = input_next(&input).await? {
                let _ = item.send(v);
            }
            Ok(Value::Null)
        }
    };
    let describe = json!({"delivery": "fast", "queue": 32});
    let methods = vec![
        burst("burst", BURST, 32),
        burst("few", FEW, 4),
        method("take", TAKE, describe, stream_handler(KIND_INPUT, take)),
    ];
    Queued {
        svc: create_service(methods).unwrap(),
        sent,
        got,
        hold,
    }
}

/// With as many credits as each call has from a `queue` where there are no datagrams.
fn have_credits(c: &RpcConn, queue: u64) -> bool {
    let st = c.state.lock().unwrap();
    let most = queue.max(STREAM_WINDOW);
    let sends = |e: &EntryRef| may_send_item(&e.data.lock().unwrap().st);
    let has = |e: &EntryRef| e.data.lock().unwrap().st.out >= most;
    let mut calls = st.inbound.values().chain(st.out.values());
    has_datagrams(c) || calls.all(|e| !sends(e) || has(e))
}

fn knows_queue(c: &RpcConn, method: u64) -> bool {
    c.fast.lock().unwrap().rules.contains_key(&method)
}

/// The newest few items wait, not only one.
#[tokio::test]
async fn queue_of_the_output() {
    for way in WAYS {
        let mut q = queued();
        let (c, s, _open) = pair(way, &q.svc).await;
        let (c, _s) = (serve(c, None), serve(s, Some(q.svc.clone())));
        let first = source(&c, "burst", vec![int(0)]).await.unwrap(); // brings $fast
        until("no $fast", || knows_queue(&c, BURST)).await;
        assert!(!peer_takes_fast(&c, BURST), "a queue alone is no input");
        next(&mut q.sent).await;
        stream_cancel(&first);
        for (name, queue) in [("burst", 32), ("few", 4)] {
            let s = source(&c, name, vec![int(100)]).await.unwrap();
            next(&mut q.sent).await; // it never waited, although nobody reads
            let mut want: Vec<u64> = (101 - queue..=100).collect();
            if way == Way::Quic {
                let newest = || s.e.data.lock().unwrap().items.back() == Some(&int(100));
                until("the newest is missing", newest).await;
            } else {
                let credits = queue.max(STREAM_WINDOW);
                want = (1..=credits).chain(want).collect(); // as many as there were credits
            }
            let mut got = vec![];
            while got.last() != Some(&100) {
                let v = timeout(SECOND, stream_recv(&s)).await;
                got.push(number(v.expect("the newest is missing").unwrap()));
            }
            if way == Way::Quic {
                // those before may be there, too, but no more than the caller keeps
                assert!(got.is_sorted() && got.len() <= 16.max(queue as usize));
                got.drain(..got.len().saturating_sub(want.len()));
            }
            assert_eq!(got, want, "{way:?} {name}");
            stream_cancel(&s);
        }
    }
}

#[tokio::test]
async fn queue_of_the_input() {
    for way in WAYS {
        let mut q = queued();
        let (c, s, _open) = pair(way, &q.svc).await;
        let (c, _s) = (serve(c, None), serve(s, Some(q.svc.clone())));
        let s = open_stream_name(&c, "take", vec![]).await.unwrap();
        until("no $fast", || knows_queue(&c, TAKE)).await;
        assert!(peer_takes_fast(&c, TAKE));
        until("no credits", || have_credits(&c, 32)).await;
        for i in 1..=100 {
            stream_send(&s, int(i)).await.unwrap();
        }
        let mut want: Vec<u64> = (69..=100).collect();
        if way == Way::Quic {
            sleep(Duration::from_millis(200)).await; // until all have arrived
        } else {
            want = (1..=32).chain(want).collect();
        }
        q.hold.send_replace(true);
        for n in want {
            assert_eq!(next(&mut q.got).await, int(n), "{way:?}");
        }
    }
}

/// Items from datagrams count in the budget of the connection (FQ2): the oldest of the call go, never the
/// newest.
#[tokio::test]
async fn items_in_the_budget() {
    let q = queued();
    let (c, s, _open) = pair(Way::Quic, &q.svc).await;
    let small = RpcConfig {
        max_buffered_bytes: 10_000,
        ..RpcConfig::default()
    };
    let (c, _s) = (serve_rpc(c, None, small), serve(s, Some(q.svc.clone())));
    let first = source(&c, "burst", vec![int(0)]).await.unwrap();
    until("no $fast", || knows_queue(&c, BURST)).await;
    let second = source(&c, "burst", vec![int(0)]).await.unwrap();
    let take = |s: &Stream, n: u64| {
        let v = Value::Array(vec![int(n), text(&"a".repeat(1000))]);
        take_fast(&c, &s.e, n, v.clone());
        let d = s.e.data.lock().unwrap();
        assert_eq!(d.items.back(), Some(&v));
        d.items.len()
    };
    let kept = (0..100).fold(0, |_, n| take(&first, n));
    let bytes = c.buffered.load(SeqCst);
    assert!(kept >= 5 && bytes <= 10_000, "{kept} items, {bytes} bytes");
    let kept = (0..3).fold(0, |_, n| take(&second, n));
    assert_eq!(kept, 1, "without room");
}

/// A huge CREDIT before `$fast`: no items count as under way that are not there (FQ33).
#[tokio::test]
async fn a_huge_credit_before_fast() {
    const MAX: u64 = (1 << 53) - 1;
    let q = queued();
    let (c, s, _open) = pair(Way::Tcp, &q.svc).await;
    let (c, _s) = (serve(c, None), serve(s, Some(q.svc.clone())));
    let s = open_stream_name(&c, "take", vec![]).await.unwrap();
    until("no $fast", || knows_queue(&c, TAKE)).await;
    c.fast.lock().unwrap().peer = None;
    let mut d = s.e.data.lock().unwrap();
    for _ in 0..2 {
        on_credit(&c, &s.e, &mut d, MAX);
    }
    d.st.out = MAX;
    assert_eq!((d.own.wider, under_way(&d)), (MAX_FAST_QUEUE as u64, 0));
}
