//! Fast NOTIFYs beside a call that sends as much as the connection takes (SPEC 5.7). Same test as in
//! go/fast_beside_test.go.

use super::*;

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
