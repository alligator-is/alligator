//! The own items of fast streams that wait for the way out (SPEC 5.7): one per call, or as many as `queue` in
//! the description of the method says. Then the oldest goes. Same behaviour as go/fast_queue.go and
//! js/src/fast-queue.ts.

use crate::cbor::Value;
use crate::fast::{MAX_FAST_METHODS, is_fast};
use crate::manifest::{KIND_INPUT, KIND_NOTIFY};
use crate::rpc::{Entry, RpcConn};
use crate::rpc_service::{ServiceMethod, handler_kind};
use std::collections::VecDeque;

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

/// `queue` in a description; without it only the newest item counts.
pub(crate) fn queue_in(describe: Option<&Value>) -> Option<usize> {
    let Some(Value::Map(d)) = describe else {
        return None;
    };
    let q = |(k, v): &(Value, Value)| match k {
        Value::Text(t) if t == "queue" => queue(v),
        _ => None,
    };
    d.iter().find_map(q)
}

/// Reads an entry `[method, queue]` of `$fast`.
pub(crate) fn queue_pair(v: &Value) -> Option<(u64, usize)> {
    let Value::Array(pair) = v else { return None };
    let [Value::Int(id), n] = &pair[..] else {
        return None;
    };
    Some((u64::try_from(*id).ok()?, queue(n)?))
}

/// What `$fast` says of these methods: the IDs of those that take fast data, then the queues.
pub(crate) fn fast_args(methods: &[ServiceMethod]) -> Vec<Value> {
    let (mut args, mut queues) = (Vec::new(), Vec::new());
    for m in methods.iter().filter(|m| is_fast(m.describe.as_ref())) {
        let (kind, n) = (
            handler_kind(&m.handler),
            queue_in(m.describe.as_ref()).unwrap_or(1),
        );
        let id = Value::Int(m.id.into());
        if takes_fast(kind) {
            args.push(id.clone());
        }
        if n > 1 && tells_fast(kind, n) {
            queues.push(Value::Array(vec![id, Value::Int(n as i128)]));
        }
    }
    args.extend(queues);
    args.truncate(MAX_FAST_METHODS);
    args
}

fn takes_fast(kind: u8) -> bool {
    kind == KIND_NOTIFY || kind & KIND_INPUT != 0
}

/// Does a caller of a fast method need `$fast`? For what it sends, and to keep more items than it does
/// anyway.
pub(crate) fn tells_fast(kind: u8, queue: usize) -> bool {
    takes_fast(kind) || queue > MAX_FAST_ITEMS
}

/// The queue of the method of a call, at both of its ends.
pub(crate) fn fast_queue(c: &RpcConn, e: &Entry) -> usize {
    if e.callee {
        return e.queue;
    }
    let st = c.fast.lock().unwrap();
    st.queues.get(&e.method).copied().unwrap_or(1)
}

/// Puts `x` behind those of its call that wait. Beyond `queue`, and beyond what all calls of the connection
/// may hold together (`bytes`), the oldest go.
pub(crate) fn keep<T: Waits>(own: &mut VecDeque<T>, x: T, queue: usize, bytes: &mut usize) {
    let size = x.size();
    while !own.is_empty() && (own.len() >= queue || *bytes + size > MAX_FAST_BYTES) {
        take(own, bytes);
    }
    *bytes += size;
    own.push_back(x);
}

/// Takes the oldest that waits.
pub(crate) fn take<T: Waits>(own: &mut VecDeque<T>, bytes: &mut usize) -> Option<T> {
    let x = own.pop_front()?;
    *bytes -= x.size();
    Some(x)
}

/// What waits: a frame, without datagrams together with its value.
pub(crate) trait Waits {
    fn size(&self) -> usize;
}

impl Waits for Vec<u8> {
    fn size(&self) -> usize {
        self.len()
    }
}

impl Waits for (Value, Vec<u8>) {
    fn size(&self) -> usize {
        self.1.len()
    }
}

#[cfg(test)]
#[path = "fast_queue_tests.rs"]
mod tests;
