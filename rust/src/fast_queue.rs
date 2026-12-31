//! `queue` and `ordered` of fast streams (SPEC 5.7). So many own items of a call wait for the way out, without
//! `queue` one; then the oldest goes. The other side keeps as many, and with `"ordered": false` also those that
//! were overtaken. Same behaviour as go/fast_queue.go and js/src/fast-queue.ts.

use crate::callstate::may_receive_item;
use crate::cbor::Value;
use crate::fast::{MAX_FAST_METHODS, OwnItem, is_fast};
use crate::goaway::{release_bytes, value_size};
use crate::manifest::{KIND_INPUT, KIND_NOTIFY};
use crate::quic_datagram::Plaintext;
use crate::rpc::{Entry, EntryData, RpcConn};
use crate::rpc_service::{ServiceMethod, handler_kind};
use std::collections::VecDeque;
use std::sync::atomic::Ordering;

/// The largest `queue` in the description of a method.
pub const MAX_FAST_QUEUE: usize = 256;
/// So many items of a call wait for the application, or `queue` if that is more; then the oldest goes.
pub(crate) const MAX_FAST_ITEMS: usize = 16;
/// How much of all calls of a connection waits for the way out; the newest item of each always may.
pub(crate) const MAX_FAST_BYTES: usize = 1 << 20;

fn queue(v: &Value) -> Option<usize> {
    let Value::Int(n) = v else { return None };
    let n = usize::try_from(*n).ok()?;
    (1..=MAX_FAST_QUEUE).contains(&n).then_some(n)
}

/// How items of a fast stream may wait and arrive.
#[derive(Clone, Copy, Debug, PartialEq)]
pub(crate) struct Rule {
    /// how many wait; 1: only the newest counts
    pub(crate) queue: usize,
    /// what was overtaken is dropped
    pub(crate) ordered: bool,
}

impl Default for Rule {
    fn default() -> Self {
        Rule {
            queue: 1,
            ordered: true,
        }
    }
}

/// `queue` and `ordered` in a description.
pub(crate) fn rule_in(describe: Option<&Value>) -> Rule {
    let of = |key| describe.and_then(|d| crate::schema::get(d, key));
    Rule {
        queue: of("queue").and_then(queue).unwrap_or(1),
        ordered: of("ordered") != Some(&Value::Bool(false)),
    }
}

/// Reads an entry `[method, queue, ? ordered]` of `$fast`; what a later draft adds behind that is ignored.
pub(crate) fn fast_entry(v: &Value) -> Option<(u64, Rule)> {
    let Value::Array(a) = v else { return None };
    let (Value::Int(id), n) = (a.first()?, a.get(1)?) else {
        return None;
    };
    let ordered = match a.get(2) {
        None => true,
        Some(Value::Bool(b)) => *b,
        Some(_) => return None,
    };
    let queue = queue(n)?;
    Some((u64::try_from(*id).ok()?, Rule { queue, ordered }))
}

/// What `$fast` says of these methods: the IDs of those that take fast data, then queue and order of those of
/// which the caller has to know more.
pub(crate) fn fast_args(methods: &[ServiceMethod]) -> Vec<Value> {
    let (mut args, mut more) = (Vec::new(), Vec::new());
    for m in methods.iter().filter(|m| is_fast(m.describe.as_ref())) {
        let (kind, rule) = (handler_kind(&m.handler), rule_in(m.describe.as_ref()));
        let id = Value::Int(m.id.into());
        if takes_fast(kind) {
            args.push(id.clone());
        }
        let late = !rule.ordered && kind != KIND_INPUT; // the caller gets items
        if late || rule.queue > 1 && tells_fast(kind, rule) {
            let mut entry = vec![id, Value::Int(rule.queue as i128)];
            entry.extend(late.then_some(Value::Bool(false)));
            more.push(Value::Array(entry));
        }
    }
    args.extend(more);
    args.truncate(MAX_FAST_METHODS);
    args
}

fn takes_fast(kind: u8) -> bool {
    kind == KIND_NOTIFY || kind & KIND_INPUT != 0
}

/// Does a caller of a fast method need `$fast`? For what it sends, to keep more items than it does anyway, and
/// to take those that were overtaken.
pub(crate) fn tells_fast(kind: u8, rule: Rule) -> bool {
    takes_fast(kind) || rule.queue > MAX_FAST_ITEMS || !rule.ordered
}

/// The rule of the method of a call, at both of its ends.
pub(crate) fn fast_rule(c: &RpcConn, e: &Entry) -> Rule {
    if e.callee {
        return e.rule;
    }
    let st = c.fast.lock().unwrap();
    st.rules.get(&e.method).copied().unwrap_or_default()
}

/// Drops the oldest items of a call that nobody has picked up until one of this size and with this rank has
/// room (0: from the stream, otherwise the counter of its datagram + 1). false: it is itself the oldest, and
/// there is none. The newest always has.
pub(crate) fn make_room(
    c: &RpcConn,
    d: &mut EntryData,
    rule: Rule,
    rank: u64,
    size: usize,
) -> bool {
    let most = MAX_FAST_ITEMS.max(rule.queue);
    while d.items.len() >= most || c.buffered.load(Ordering::SeqCst) + size > c.max_buffered {
        let ranks = d.about.iter().map(|x| x.rank).enumerate();
        let Some((i, oldest)) = ranks.min_by_key(|(_, rank)| *rank) else {
            return true;
        };
        if oldest > rank {
            return false;
        }
        d.items.remove(i);
        let size = d.about.remove(i).map_or(0, |x| x.size);
        release_bytes(c, d, size);
    }
    true
}

/// Does an item on the stream come in? After one from a datagram it is older.
pub(crate) fn late_item(c: &RpcConn, e: &Entry, value: &Value) -> bool {
    if e.data.lock().unwrap().last_datagram.is_none() {
        return true; // none came
    }
    let rule = fast_rule(c, e);
    let mut d = e.data.lock().unwrap();
    !rule.ordered && (!may_receive_item(&d.st) || make_room(c, &mut d, rule, 0, value_size(value)))
}

/// Puts `x` behind those of its call that wait. Beyond `queue`, and beyond what all calls of the connection
/// may hold together (`bytes`), the oldest go. Gives back how many.
pub(crate) fn keep<T: Waits>(own: &mut VecDeque<T>, x: T, queue: usize, bytes: &mut usize) -> u64 {
    let (size, mut gone) = (x.size(), 0);
    while !own.is_empty() && (own.len() >= queue || *bytes + size > MAX_FAST_BYTES) {
        take(own, bytes);
        gone += 1;
    }
    *bytes += size;
    own.push_back(x);
    gone
}

/// Takes the oldest that waits.
pub(crate) fn take<T: Waits>(own: &mut VecDeque<T>, bytes: &mut usize) -> Option<T> {
    let x = own.pop_front()?;
    *bytes -= x.size();
    Some(x)
}

/// What waits.
pub(crate) trait Waits {
    fn size(&self) -> usize;
}

impl Waits for Plaintext {
    fn size(&self) -> usize {
        self.bytes.len()
    }
}

impl Waits for OwnItem {
    fn size(&self) -> usize {
        self.frame.len()
    }
}

#[cfg(test)]
#[path = "fast_queue_tests.rs"]
mod tests;
