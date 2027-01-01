//! Fast NOTIFYs beside a call that sends as much as the connection takes (SPEC 5.7). Same test as in
//! go/fast_beside_test.go.

use super::*;
use crate::fast_pace::{StreamLine, stream_line};

const BULK: u64 = 40;

/// A line to `to` that takes so many bytes a second in this direction and holds what comes in 100 ms.
fn slow_line(to: SocketAddr, rate: f64) -> SocketAddr {
    let bind = || {
        let s = std::net::UdpSocket::bind("127.0.0.1:0").unwrap();
        s.set_nonblocking(true).unwrap();
        Arc::new(tokio::net::UdpSocket::from_std(s).unwrap())
    };
    let (near, far) = (bind(), bind());
    let addr = near.local_addr().unwrap();
    let (queue, mut out) = mpsc::unbounded_channel::<(Instant, Vec<u8>)>();
    let from = watch::Sender::new(None);
    let mut back_to = from.subscribe();
    let (near2, far2) = (near.clone(), far.clone());
    tokio::spawn(async move {
        let (mut buf, mut free) = ([0; 2000], Instant::now());
        while !queue.is_closed() {
            let Ok((n, a)) = near.recv_from(&mut buf).await else {
                continue; // Windows says here that nobody heard an earlier one
            };
            from.send_replace(Some(a));
            free = free.max(Instant::now()) + Duration::from_secs_f64(n as f64 / rate);
            if free < Instant::now() + Duration::from_millis(100) {
                let _ = queue.send((free, buf[..n].to_vec()));
            } else {
                free -= Duration::from_secs_f64(n as f64 / rate); // no room
            }
        }
    });
    tokio::spawn(async move {
        while let Some((at, b)) = out.recv().await {
            tokio::time::sleep_until(at.into()).await;
            let _ = far.send_to(&b, to).await;
        }
    });
    tokio::spawn(async move {
        let mut buf = [0; 2000];
        loop {
            let got = far2.recv_from(&mut buf).await;
            let a = *back_to.borrow_and_update();
            if let (Ok((n, _)), Some(a)) = (got, a) {
                let _ = near2.send_to(&buf[..n], a).await;
            }
        }
    });
    addr
}

/// The other side of a connection that is busy with other data still hears a NOTIFY at once.
#[tokio::test(flavor = "multi_thread")]
async fn notify_beside_a_large_upload() {
    let (note, mut notes) = mpsc::unbounded_channel();
    let note = move |c: Call| {
        let _ = note.send((number(c.args.first().cloned()), Instant::now()));
        async { Ok(Value::Null) }
    };
    let bulk = |_: Call, input: Input, _: Output| async move {
        while input_next(&input).await?.is_some() {}
        Ok(Value::Null)
    };
    let methods = vec![
        method(
            "note",
            NOTE,
            json!({"delivery": "fast"}),
            notify_handler(note),
        ),
        method("bulk", BULK, json!({}), stream_handler(KIND_INPUT, bulk)),
    ];
    let svc = create_service(methods).unwrap();
    let line = |addr| slow_line(addr, 500_000.0);
    let (c, s, _open) = pair_through(Way::Quic, &svc, line).await;
    let (c, _s) = (serve(c, None), serve(s, Some(svc)));
    notify(&c, "note", vec![int(0)]).await.unwrap(); // brings $fast
    until("no $fast", || peer_takes_fast(&c, NOTE)).await;
    next(&mut notes).await;
    let up = open_stream_name(&c, "bulk", vec![]).await.unwrap();
    let upload = tokio::spawn(async move {
        loop {
            let piece = Value::Bytes(vec![0; 60_000]);
            if stream_send(&up, piece).await.is_err() {
                return;
            }
        }
    });
    sleep(Duration::from_millis(500)).await; // the connection is full by now
    let mut sent = vec![];
    for i in 0..50 {
        sent.push(Instant::now());
        notify(&c, "note", vec![int(i)]).await.unwrap();
        sleep(Duration::from_millis(10)).await;
    }
    sleep(Duration::from_millis(300)).await;
    let mut late = vec![];
    while let Ok((i, at)) = notes.try_recv() {
        late.push((at - sent[i as usize]).as_millis());
    }
    upload.abort();
    late.sort_unstable();
    assert!(late.len() >= 45, "only {} of 50 came: {late:?}", late.len());
    assert!(late[late.len() / 2] < 250, "{late:?}");
}

/// Datagrams have no CREDIT, and with a short `queue` the oldest goes before it has waited for long. So what waits
/// here does not say enough about a way that is slow, and some are dropped or lost on a free one, too (PLANUNG FQ32).
#[tokio::test(flavor = "multi_thread")]
async fn datagrams_with_a_short_queue() {
    // items at once, all so many ms; bytes a second, an item has about 1075 of them on the way; beside an upload?
    let cases = [
        ("a third", 1, 1, 10, 36_000.0, false, true),
        ("a third, queue 4", 4, 1, 10, 36_000.0, false, true),
        ("two thirds", 1, 1, 10, 72_000.0, false, true),
        (
            "less than nine tenths, lost on the way",
            1,
            1,
            20,
            46_000.0,
            false,
            true,
        ),
        ("free", 1, 1, 10, 1_250_000.0, false, false),
        ("free, three at once", 1, 3, 33, 1_250_000.0, false, false),
        (
            "free, ten at once, queue 4",
            4,
            10,
            33,
            1_250_000.0,
            false,
            false,
        ),
        ("beside an upload", 1, 1, 10, 1_250_000.0, true, false),
    ];
    let runs = cases.map(|(name, queue, burst, gap, rate, upload, is_slow)| {
        tokio::spawn(async move {
            let (slow, all, l) = time_slow(queue, burst, gap, rate, upload).await;
            // a computer that is busy may hold the program up for a moment
            let right = if is_slow {
                slow >= all / 2
            } else {
                slow <= all / 4
            };
            assert!(right, "{name}: slow {slow} of {all} times, {l:?}");
            assert!(burst <= queue || l.dropped > 0, "{name}: none dropped");
        })
    });
    for r in runs {
        r.await.unwrap();
    }
}

/// How often `stream_line` says slow, of how many times.
async fn time_slow(
    queue: usize,
    burst: usize,
    gap: u64,
    rate: f64,
    upload: bool,
) -> (usize, usize, StreamLine) {
    let take = |_: Call, input: Input, _: Output| async move {
        while input_next(&input).await?.is_some() {}
        Ok(Value::Null)
    };
    let fast = json!({"delivery": "fast", "queue": queue});
    let methods = vec![
        method("flow", 50, fast, stream_handler(KIND_INPUT, take)),
        method("bulk", BULK, json!({}), stream_handler(KIND_INPUT, take)),
    ];
    let svc = create_service(methods).unwrap();
    let (c, s, _open) = pair_through(Way::Quic, &svc, |addr| slow_line(addr, rate)).await;
    let (c, _s) = (serve(c, None), serve(s, Some(svc)));
    let up = open_stream_name(&c, "flow", vec![]).await.unwrap();
    until("no $fast", || peer_takes_fast(&c, 50)).await;
    if upload {
        let bulk = open_stream_name(&c, "bulk", vec![]).await.unwrap();
        let piece = || Value::Bytes(vec![0; 20_000]);
        tokio::spawn(async move { while stream_send(&bulk, piece()).await.is_ok() {} });
    }
    let (mut slow, mut all) = (0, 0);
    let start = Instant::now();
    let mut next = start;
    while start.elapsed() < Duration::from_secs(5) {
        if Instant::now() >= next {
            next += Duration::from_millis(gap);
            for _ in 0..burst {
                let item = Value::Bytes(vec![0; 1000]);
                stream_send(&up, item).await.unwrap();
            }
        }
        if start.elapsed() > Duration::from_secs(2) {
            all += 1; // until then the way fills up
            slow += usize::from(stream_line(&up).slow);
        }
        sleep(Duration::from_millis(1)).await;
    }
    (slow, all, stream_line(&up))
}

/// A program may send nothing at all as long as the way is slow. Then it hears nothing new about the way, and has to go
/// on soon all the same.
#[tokio::test(flavor = "multi_thread")]
async fn datagrams_go_on_after_a_pause() {
    let runs = [(); 4].map(|()| tokio::spawn(pauses()));
    for r in runs {
        let mut pauses = r.await.unwrap();
        pauses.sort();
        // it takes 300 ms; what got lost counts for a second, and without a next item for ever
        let middle = pauses.get(pauses.len() / 2);
        let right = middle.is_some_and(|x| *x < Duration::from_millis(600));
        assert!(right, "{pauses:?}");
    }
}

/// How long such a program pauses each time.
async fn pauses() -> Vec<Duration> {
    let take = |_: Call, input: Input, _: Output| async move {
        while input_next(&input).await?.is_some() {}
        Ok(Value::Null)
    };
    let fast = json!({"delivery": "fast", "queue": 1});
    let methods = vec![method("flow", 50, fast, stream_handler(KIND_INPUT, take))];
    let svc = create_service(methods).unwrap();
    let (c, s, _open) = pair_through(Way::Quic, &svc, |addr| slow_line(addr, 36_000.0)).await;
    let (c, _s) = (serve(c, None), serve(s, Some(svc)));
    let up = open_stream_name(&c, "flow", vec![]).await.unwrap();
    until("no $fast", || peer_takes_fast(&c, 50)).await;
    let mut every = tokio::time::interval(Duration::from_millis(10));
    let start = Instant::now();
    let (mut pauses, mut last, mut slow) = (vec![], start, false);
    while start.elapsed() < Duration::from_secs(6) {
        every.tick().await;
        let before = std::mem::replace(&mut slow, stream_line(&up).slow);
        if slow {
            if before {
                pauses.pop();
            }
            pauses.push(last.elapsed());
            continue;
        }
        last = Instant::now();
        let item = Value::Bytes(vec![0; 1000]);
        stream_send(&up, item).await.unwrap();
    }
    pauses
}
