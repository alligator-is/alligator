//! The kind of a method as `alligator node methods` shows it.

use crate::invite::get;
use alligator::cbor::Value;
use alligator::fast::DELIVERY_FAST;

const KIND_NAMES: [&str; 5] = ["call", "sink", "source", "duplex", "notify"];

/// `source`, or `source fast` if only the newest value counts, with `queue 32` if as many may wait, and with
/// `unordered` if those that were overtaken arrive, too (SPEC 5.7).
pub(crate) fn kind_text(kind: u8, described: Option<&Value>) -> String {
    let mut text = KIND_NAMES
        .get(kind as usize)
        .map_or(kind.to_string(), |k| k.to_string());
    let of = |key| described.and_then(|d| get(d, key));
    if matches!(of("delivery"), Some(Value::Text(t)) if t == DELIVERY_FAST) {
        text += " fast";
        if let Some(Value::Int(n)) = of("queue")
            && *n > 1
        {
            text += &format!(" queue {n}");
        }
        if of("ordered") == Some(&Value::Bool(false)) {
            text += " unordered";
        }
    }
    text
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn fast_and_its_queue() {
        let text = |s: &str| Value::Text(s.into());
        let queue = |n| (text("queue"), Value::Int(n));
        let fast = (text("delivery"), text("fast"));
        let shown = |kind, d: Vec<_>| kind_text(kind, Some(&Value::Map(d)));
        assert_eq!(kind_text(0, None), "call");
        assert_eq!(shown(2, vec![]), "source");
        assert_eq!(shown(4, vec![fast.clone()]), "notify fast");
        assert_eq!(shown(2, vec![fast.clone(), queue(1)]), "source fast");
        let ordered = |b| (text("ordered"), Value::Bool(b));
        let d = vec![queue(32), fast.clone(), ordered(true)];
        assert_eq!(shown(3, d), "duplex fast queue 32");
        assert_eq!(
            shown(2, vec![fast.clone(), ordered(false)]),
            "source fast unordered"
        );
        let d = vec![fast, queue(32), ordered(false)];
        assert_eq!(shown(2, d), "source fast queue 32 unordered");
        assert_eq!(shown(2, vec![queue(32)]), "source", "only with fast");
        assert_eq!(kind_text(9, None), "9");
    }
}
