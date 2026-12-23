//! Calls two services through the files of `alligator types --lang rust`, for
//! interop/types.ts: caller <node.json> <peer of greeter> <address> <peer of forms> <address>

use alligator::run::{RunOptions, RunningNode, run_node, stop_node};
use alligator::{ConnectOptions, PeerId, Value, parse_multiaddr, parse_peer_id_text};
use caller::{forms, greeter};
use std::path::Path;
use std::time::Duration;

#[tokio::main]
async fn main() {
    let args: Vec<String> = std::env::args().collect();
    let node = run_node(Path::new(&args[1]), RunOptions::default())
        .await
        .expect("node");
    let at = |addr: &str| ConnectOptions {
        addrs: vec![parse_multiaddr(addr).expect("address")],
        ..Default::default()
    };
    let peer = |text: &str| parse_peer_id_text(text).expect("peer ID");
    call_greeter(&node, &peer(&args[2]), &at(&args[3])).await;
    call_forms(&node, &peer(&args[4]), &at(&args[5])).await;
    println!("ok");
    stop_node(&node).await;
}

async fn call_greeter(node: &RunningNode, peer: &PeerId, at: &ConnectOptions) {
    let answer: String = greeter::hello(node, peer, "Anna", at).await.expect("hello");
    assert_eq!(answer, "Hello, Anna!");
    let count = greeter::count(node, peer, 3, at).await.expect("count");
    let mut seen: Vec<u64> = Vec::new();
    while let Some(n) = greeter::stream_recv(&count).await.expect("item") {
        seen.push(n);
    }
    assert_eq!(seen, [1, 2, 3]);
    assert_eq!(
        greeter::stream_result(&count).await.expect("result"),
        "3 counted"
    );
}

async fn call_forms(node: &RunningNode, peer: &PeerId, at: &ConnectOptions) {
    let plain = |x, y| forms::AllValueListItem { x, y, label: None };
    let point = forms::AllValueListItem {
        label: Some("p".into()),
        ..plain(1.0, -2.5)
    };
    let value = forms::AllValue {
        str: "größe".into(),
        bytes: vec![0, 255],
        int: i64::MIN,
        uint: u64::MAX,
        small: 255,
        float: 2.0,
        bool: true,
        null: (),
        any: Value::Array(vec![Value::Int(1), Value::Null]),
        peer_id: node.peer_id.clone(),
        list: vec![point.clone(), plain(0.5, 0.0)],
        grid: vec![vec![1], vec![], vec![-2, 3]],
        map: [("a".into(), 1), (forms::MapKey::Int(-7), 2)].into(),
        color: forms::AllValueColor::DarkBlue,
        level: 2,
        pair: forms::AllValuePair("p".into(), true, None),
        maybe: None,
        maybe_point: Some(point.clone()),
        maybe_list: Some(vec!["a".into()]),
        shape: forms::AllValueShape::List(vec![point.clone()]),
        empty: forms::AllValueEmpty {},
        opt_str: None,
        opt_list: None,
        opt_point: None,
        opt_shape: Some(forms::AllValueOptShape::Float(1.5)),
        a_b: 1,
        a_b2: 2,
        type_: "t".into(),
        self_: "s".into(),
        field: "…".into(),
        proto: "own".into(),
    };
    assert_eq!(
        forms::all(node, peer, value.clone(), at)
            .await
            .expect("all"),
        value
    );
    let got = forms::optional(node, peer, "a", None, None, None, at)
        .await
        .expect("optional");
    assert_eq!(got, [Value::Text("a".into())]);
    let got = forms::optional(node, peer, "a", Some(2), Some(point.clone()), None, at).await;
    assert_eq!(got.expect("optional").len(), 3);
    // only the end can be left out: in between goes null, and here the node wants a number
    let got = forms::optional(node, peer, "a", None, Some(point.clone()), None, at).await;
    assert!(
        got.expect_err("optional")
            .to_string()
            .contains("args[1]: type")
    );
    let input = [
        forms::SumInput::Int(2),
        forms::SumInput::Struct(plain(3.5, 0.0)),
    ];
    assert_eq!(
        forms::sum(node, peer, 1, input, at).await.expect("sum"),
        6.5
    );

    let chat = forms::chat(node, peer, at).await.expect("chat");
    for p in [point.clone(), plain(7.0, 8.0)] {
        forms::stream_send(&chat, p).await.expect("send");
    }
    forms::stream_close_send(&chat).expect("close");
    for want in [
        forms::ChatItem(1, point),
        forms::ChatItem(2, plain(7.0, 8.0)),
    ] {
        assert_eq!(forms::stream_recv(&chat).await.expect("item"), Some(want));
    }
    assert_eq!(forms::stream_recv(&chat).await.expect("end"), None);
    forms::stream_result(&chat).await.expect("result");

    forms::note(node, peer, "keep", at).await.expect("note");
    for _ in 0..100 {
        if forms::noted(node, peer, at).await.expect("noted") == "keep" {
            break;
        }
        tokio::time::sleep(Duration::from_millis(50)).await;
    }
    assert_eq!(forms::noted(node, peer, at).await.expect("noted"), "keep");
    let args = vec![Value::Int(1), Value::Null];
    assert_eq!(
        forms::unknown(node, peer, args, at).await.expect("unknown"),
        Value::Int(2)
    );
    forms::delete(node, peer, "a", "b", at)
        .await
        .expect("delete");
    assert_eq!(
        forms::held_for(node, peer, at).await.expect("held-for"),
        "held-for"
    );
    assert_eq!(
        forms::held_for_19(node, peer, at).await.expect("heldFor"),
        "heldFor"
    );
    // no right covers such a name (SPEC 8.3), but it is a function
    let e = forms::method20(node, peer, at)
        .await
        .expect_err("method 20");
    assert_eq!(e.code, 403);

    let e = forms::wrong(node, peer, at).await.expect_err("wrong");
    assert!(e.to_string().contains("result.n: type"), "{e}");
    let wrong = forms::wrong_items(node, peer, at)
        .await
        .expect("wrong items");
    assert_eq!(forms::stream_recv(&wrong).await.expect("item"), Some(1));
    let e = forms::stream_recv(&wrong).await.expect_err("second item");
    assert!(e.to_string().contains("item: type"), "{e}");
}
