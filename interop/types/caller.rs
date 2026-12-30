//! Calls three services through the files of `alligator types --lang rust`, for
//! interop/types.ts: caller <node.json> and then peer ID and address of greeter, forms and
//! versions

use alligator::run::{RunOptions, RunningNode, run_node, stop_node};
use alligator::{
    BalanceOptions, CallError, ConnectOptions, NodeRef, PeerId, Value, parse_multiaddr,
    parse_peer_id_text,
};
use caller::{forms, greeter, versions};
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
    // spawned: the calls must also work in a task of their own
    let n = node.clone();
    tokio::spawn(async move { call_named(&n).await })
        .await
        .expect("by name");
    call_versions(&node, &peer(&args[6]), &at(&args[7])).await;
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

    // by its name, with an iterator that borrows
    let numbers = vec![2, 3];
    let input = numbers.iter().map(|n| forms::SumInput::Int(*n));
    let got = forms::sum(node, "forms", 1, input, at).await;
    assert_eq!(got.expect("sum by name"), 6.0);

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
    // the old name still works, and the compiler knows that it is old (SPEC 7.3)
    #[expect(deprecated)]
    let got = forms::may(node, peer, "a", None, None, None, at).await;
    assert_eq!(got.expect("may"), [Value::Text("a".into())]);
    #[expect(deprecated)]
    let got = forms::going(node, peer, at).await;
    assert_eq!(got.expect("going"), "still here");
    // no right covers such a name (SPEC 8.3), but it is a function
    let e = forms::method20(node, peer, at)
        .await
        .expect_err("method 20");
    assert_eq!(e.code, 403);
}

/// By the names under `peers` in node.json, every kind of method.
async fn call_named(node: &NodeRef) {
    let at = &ConnectOptions::default();
    let hello = greeter::hello(node, "greeter", "Ben", at).await;
    assert_eq!(hello.expect("hello"), "Hello, Ben!");
    let spread = BalanceOptions {
        mode: Some("roundRobin".into()),
        ..Default::default()
    };
    let hello = greeter::hello(node, ("greeter", &spread), "Ben", at).await;
    assert_eq!(hello.expect("hello"), "Hello, Ben!");
    let count = greeter::count(node, "greeter", 2, at).await.expect("count");
    assert_eq!(greeter::stream_recv(&count).await.expect("item"), Some(1));
    assert_eq!(greeter::stream_recv(&count).await.expect("item"), Some(2));
    let input = [2, 3].map(forms::SumInput::Int);
    let sum = forms::sum(node, "forms", 1, input, at).await;
    assert_eq!(sum.expect("sum"), 6.0);
    let chat = forms::chat(node, "forms", at).await.expect("chat");
    let point = forms::AllValueListItem {
        x: 7.0,
        y: 8.0,
        label: None,
    };
    forms::stream_send(&chat, point.clone())
        .await
        .expect("send");
    forms::stream_close_send(&chat).expect("close");
    let item = forms::stream_recv(&chat).await.expect("item");
    assert_eq!(item, Some(forms::ChatItem(1, point)));
    let name = String::from("forms");
    forms::note(node, &name, "by name", at).await.expect("note");
    for _ in 0..100 {
        if forms::noted(node, &name, at).await.expect("noted") == "by name" {
            break;
        }
        tokio::time::sleep(Duration::from_millis(50)).await;
    }
    assert_eq!(
        forms::noted(node, &name, at).await.expect("noted"),
        "by name"
    );
    let e = greeter::hello(node, "nobody", "Ben", at).await;
    let e = e.expect_err("nobody").to_string();
    assert!(e.contains("no peer \"nobody\""), "{e}");
}

/// The file is from the first version of this service, the second one answers: what it has
/// added is left out, at every depth, and a union takes the form that leaves out the least.
async fn call_versions(node: &RunningNode, peer: &PeerId, at: &ConnectOptions) {
    use versions::UserResultPetsItem as Pet;
    let home = versions::UserResultHome {
        city: "Bern".into(),
    };
    let dog = |name: &str, breed: &str| versions::UserResultPetsItemStruct2 {
        name: name.into(),
        breed: breed.into(),
    };
    let want = versions::UserResult {
        name: "Anna".into(),
        home: home.clone(),
        homes: vec![home.clone(), home.clone()],
        years: [("2026".into(), home.clone())].into(),
        pair: versions::UserResultPair(1, home.clone()),
        pets: vec![
            Pet::Struct(versions::UserResultPetsItemStruct { name: "Tom".into() }),
            Pet::Struct2(dog("Rex", "Pug")),
            Pet::Struct2(dog("Ben", "Lab")),
            Pet::Tuple(versions::UserResultPetsItemTuple("Pip".into())),
            Pet::Text("fish".into()),
        ],
        best_pet: Some(versions::UserResultBestPet::Struct2(dog("Ben", "Lab"))),
    };
    assert_eq!(
        versions::user(node, peer, "Anna", at).await.expect("user"),
        want
    );
    let visits = versions::visits(node, peer, at).await.expect("visits");
    for n in [1, 2] {
        let want = versions::VisitsItem {
            n,
            home: home.clone(),
        };
        assert_eq!(
            versions::stream_recv(&visits).await.expect("visit"),
            Some(want)
        );
    }
    assert_eq!(versions::stream_recv(&visits).await.expect("end"), None);
    let result = versions::stream_result(&visits).await.expect("result");
    assert_eq!(
        result,
        versions::VisitsResult {
            note: None,
            total: 2
        }
    );
    assert_eq!(
        versions::move_(node, peer, home, at).await.expect("move"),
        "Bern"
    );

    // changes that older programs cannot follow
    let fails = |e: CallError, want: &str| assert!(e.to_string().contains(want), "{e}: {want}");
    let e = versions::gone(node, peer, at).await.expect_err("gone");
    fails(e, "result[0].name: missing");
    let e = versions::changed(node, peer, at)
        .await
        .expect_err("changed");
    fails(e, "result.at.city: type");
    fails(
        versions::color(node, peer, at).await.expect_err("color"),
        "result: enum",
    );
    let numbers = versions::numbers(node, peer, at).await.expect("numbers");
    assert_eq!(
        versions::stream_recv(&numbers).await.expect("first"),
        Some(1)
    );
    let e = versions::stream_recv(&numbers).await.expect_err("second");
    fails(e, "item: type");
    fails(
        versions::shape(node, peer, at).await.expect_err("shape"),
        "result: type",
    );
    let e = versions::need(node, peer, "a", at).await.expect_err("need");
    fails(e, "args[1]: missing");
    let less = versions::LessArg1 {
        n: 1,
        x: "a".into(),
    };
    let e = versions::less(node, peer, less, at)
        .await
        .expect_err("less");
    fails(e, "args[0].x: unknown");
    let e = versions::removed(node, peer, at)
        .await
        .expect_err("removed");
    assert_eq!(e.code, 404);
}
