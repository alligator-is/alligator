//! `queue` in descriptions and in `$fast`, and what may wait (SPEC 5.7). Over all transports:
//! fast_queue_ways_tests.rs.

use super::*;
use crate::fast::{FastState, MAX_FAST_FRAME, on_fast};
use crate::rpc_service::{ServiceMethod, create_service, handler, notify_handler, stream_handler};
use crate::schema::json_value;
use serde_json::json;
use std::collections::HashMap;

fn method(id: u64, kind: u8, describe: serde_json::Value) -> ServiceMethod {
    let handler = match kind {
        KIND_NOTIFY => notify_handler(|_| async { Ok(Value::Null) }),
        0 => handler(|_| async { Ok(Value::Null) }),
        _ => stream_handler(kind, |_, _, _| async { Ok(Value::Null) }),
    };
    ServiceMethod {
        name: format!("m{id}"),
        id,
        describe: Some(json_value(&describe)),
        handler,
    }
}

fn queued(n: impl Into<serde_json::Value>) -> serde_json::Value {
    json!({"delivery": "fast", "queue": n.into()})
}

#[test]
fn queue_in_a_description() {
    let fault = |kind, d| {
        let e = create_service(vec![method(8, kind, d)]).err();
        e.map(|e| e.to_string()).unwrap_or_default()
    };
    for n in [1, 256] {
        assert_eq!(fault(2, queued(n)), "");
    }
    for n in [json!(0), json!(257), json!(-1), json!(true), json!("8")] {
        let e = fault(2, queued(n.clone()));
        assert!(e.ends_with("schema queue: range"), "{n}: {e}");
    }
    assert!(fault(2, json!({"queue": 8})).ends_with("schema queue: delivery"));
    for n in [1, 8] {
        assert!(fault(KIND_NOTIFY, queued(n)).ends_with("schema queue: kind"));
    }
}

#[test]
fn what_fast_says_of_queues() {
    let methods = [
        method(8, 2, queued(256)),
        method(9, 3, queued(2)),
        method(10, 2, queued(16)),
        method(11, 1, queued(1)),
        method(12, KIND_NOTIFY, json!({"delivery": "fast"})),
        method(13, 3, json!({})),
    ];
    let args = |v: serde_json::Value| match json_value(&v) {
        Value::Array(a) => a,
        v => panic!("{v:?}"),
    };
    let said = fast_args(&methods);
    assert_eq!(said, args(json!([9, 11, 12, [8, 256], [9, 2]])));

    // what is neither an ID nor a pair is ignored
    let mut st = FastState::default();
    let strange = json!(["x", [14, 0], [15, 257], ["a", 8], [16], [17, 8, 8]]);
    on_fast(&mut st, &[said, args(strange)].concat());
    assert_eq!(st.peer, Some([9, 11, 12].into()));
    let queues = st.rules.into_iter().map(|(id, rule)| (id, rule.queue));
    assert_eq!(queues.collect::<HashMap<_, _>>(), [(8, 256), (9, 2)].into());

    let many: Vec<_> = (8..1008).map(|id| method(id, 3, queued(8))).collect();
    let said = fast_args(&many);
    assert_eq!(said.len(), MAX_FAST_METHODS);
    assert!(matches!(said[999], Value::Int(_)), "the IDs come first");
}

#[test]
fn ordered_in_a_description() {
    let fault = |kind, d| {
        let e = create_service(vec![method(8, kind, d)]).err();
        e.map(|e| e.to_string()).unwrap_or_default()
    };
    for ordered in [true, false] {
        let d = json!({"delivery": "fast", "ordered": ordered});
        assert_eq!(fault(3, d.clone()), "");
        assert!(fault(KIND_NOTIFY, d).ends_with("schema ordered: kind"));
    }
    let e = fault(3, json!({"delivery": "fast", "ordered": 0}));
    assert!(e.ends_with("schema ordered: value"), "{e}");
    let e = fault(3, json!({"ordered": false}));
    assert!(e.ends_with("schema ordered: delivery"), "{e}");
}

#[test]
fn what_fast_says_of_the_order() {
    let m = |id, kind, queue, ordered: bool| {
        let d = json!({"delivery": "fast", "queue": queue, "ordered": ordered});
        method(id, kind, d)
    };
    let methods = [
        m(8, 2, 1, false),
        m(9, 3, 32, false),
        m(10, 1, 32, false),
        m(11, 1, 1, false),
        m(12, 2, 32, true),
        m(13, 2, 8, true),
    ];
    let args = |v: serde_json::Value| match json_value(&v) {
        Value::Array(a) => a,
        v => panic!("{v:?}"),
    };
    let said = fast_args(&methods);
    let want = json!([9, 10, 11, [8, 1, false], [9, 32, false], [10, 32], [12, 32]]);
    assert_eq!(said, args(want));

    let mut st = FastState::default();
    let more = json!([
        [14, 8, true],
        [15, 8, false, "from a later draft"],
        [16, 8, "no"],
        [17, 0, false]
    ]);
    on_fast(&mut st, &[said, args(more)].concat());
    let rule = |queue, ordered| Rule { queue, ordered };
    let want = [
        (8, rule(1, false)),
        (9, rule(32, false)),
        (10, rule(32, true)),
        (12, rule(32, true)),
        (14, rule(8, true)),
        (15, rule(8, false)),
    ];
    assert_eq!(st.rules, want.into());
}

/// All calls of a connection together: the newest item of each always waits (FQ2).
#[test]
fn queues_share_their_bytes() {
    let mut bytes = 0;
    let frame = |i: usize| OwnItem {
        value: Value::Int(i as i128),
        frame: vec![0; MAX_FAST_FRAME],
        since: std::time::Instant::now(),
    };
    let mut calls: Vec<VecDeque<OwnItem>> = (0..8).map(|_| VecDeque::new()).collect();
    for i in 0..MAX_FAST_QUEUE {
        for own in &mut calls {
            keep(own, frame(i), MAX_FAST_QUEUE, &mut bytes);
        }
    }
    let newest = Value::Int(MAX_FAST_QUEUE as i128 - 1);
    assert!(calls.iter().all(|own| own.back().unwrap().value == newest));
    let sum: usize = calls.iter().map(VecDeque::len).sum();
    assert_eq!(bytes, sum * MAX_FAST_FRAME);
    assert!(bytes <= MAX_FAST_BYTES);
    let mut late = VecDeque::new();
    for i in 0..2 {
        keep(&mut late, frame(i), MAX_FAST_QUEUE, &mut bytes);
    }
    assert!(late.len() == 1 && late[0].value == Value::Int(1));
    for own in calls.iter_mut().chain([&mut late]) {
        while take(own, &mut bytes).is_some() {}
    }
    assert_eq!(bytes, 0);
}
