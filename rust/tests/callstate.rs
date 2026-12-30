//! State machine against vectors/call-states.json (SPEC Appendix E).

use alligator::*;
use serde_json::{Value as J, json};

fn to_json(v: &Value) -> J {
    match v {
        Value::Null => J::Null,
        Value::Bool(b) => json!(b),
        Value::Int(n) => json!(*n as i64),
        Value::Text(s) => json!(s),
        Value::Array(a) => J::Array(a.iter().map(to_json).collect()),
        other => panic!("not expected in the vectors: {other:?}"),
    }
}

fn from_json(v: &J) -> Value {
    match v {
        J::Null => Value::Null,
        J::Number(n) => Value::Int(n.as_i64().unwrap() as i128),
        J::String(s) => Value::Text(s.clone()),
        other => panic!("not expected in the vectors: {other}"),
    }
}

fn event(name: &str, arg: Option<&J>) -> CallEvent {
    let value = || from_json(arg.unwrap_or(&J::Null));
    let n = || arg.and_then(J::as_u64).unwrap();
    match name {
        "send_item" => CallEvent::SendItem(value()),
        "send_done" => CallEvent::SendDone,
        "recv_item" => CallEvent::RecvItem(value()),
        "recv_credit" => CallEvent::RecvCredit(n()),
        "recv_done" => CallEvent::RecvDone(arg.map(from_json)),
        "recv_error" => CallEvent::RecvError(n()),
        "cancel" => CallEvent::Cancel,
        "consumed" => CallEvent::Consumed,
        "conn_lost" => CallEvent::ConnLost,
        "finish" => CallEvent::Finish(value()),
        "fail" => CallEvent::Fail(n()),
        "widen" => CallEvent::Widen(n()),
        _ => panic!("unknown event {name}"),
    }
}

fn app_json(a: &Option<AppEvent>) -> J {
    match a {
        None => J::Null,
        Some(AppEvent::Item(v)) => json!(["item", to_json(v)]),
        Some(AppEvent::Result(v)) => json!(["result", v.as_ref().map_or(J::Null, to_json)]),
        Some(AppEvent::Error(c)) => json!(["error", c]),
        Some(AppEvent::Cancel) => json!(["cancel"]),
        Some(AppEvent::InputDone) => json!(["input_done"]),
    }
}

fn phase_name(p: CallPhase) -> &'static str {
    match p {
        CallPhase::Open => "open",
        CallPhase::InputClosed => "input_closed",
        CallPhase::Aborting => "aborting",
        CallPhase::Closed => "closed",
    }
}

#[test]
fn state_machine_vectors() {
    let v: J = serde_json::from_str(include_str!("../../spec/vectors/call-states.json")).unwrap();
    assert_eq!(v["window"], json!(STREAM_WINDOW));
    assert_eq!(v["refill"], json!(STREAM_REFILL));
    let id = v["id"].as_u64().unwrap();
    let cases = v["cases"].as_array().unwrap();
    assert!(!cases.is_empty());
    for c in cases {
        let name = c["name"].as_str().unwrap();
        let kind = c["kind"].as_u64().unwrap() as u8;
        let mut s = new_call_state(c["role"] == "callee", kind, id);
        for (i, st) in c["steps"].as_array().unwrap().iter().enumerate() {
            let ev = st["event"].as_str().unwrap();
            let (next, r) = step_call(s, event(ev, st.get("arg")));
            s = next;
            let local = match r.local {
                None => J::Null,
                Some(LocalError::Blocked) => json!("blocked"),
                Some(LocalError::Invalid) => json!("invalid"),
            };
            let got = json!({
                "send": r.send.iter().map(|f| to_json(&frame_value(f))).collect::<Vec<_>>(),
                "app": app_json(&r.app),
                "local": local,
                "state": phase_name(s.phase),
                "out": s.out,
                "in": s.inn,
            });
            let want = json!({
                "send": st["send"], "app": st["app"], "local": st["local"],
                "state": st["state"], "out": st["out"], "in": st["in"],
            });
            assert_eq!(got, want, "{name}, step {} ({ev})", i + 1);
        }
    }
}
