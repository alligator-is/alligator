//! Holding a connection without bytes (PLANUNG VM10, step 4f.5): the holder opens
//! `node.conn.hold` (kind 2, no arguments, no items). An open call counts as not idle (9.2), so
//! neither side closes the connection after its idle timeout. It triggers no `$ping` (5): while
//! idle nothing goes over the connection. It ends with `DONE` and `null` when one side ends it,
//! at the latest when one side says `$goaway`.
//!
//! Same in TS (`hold.ts`) and Go (`hold.go`).

use std::collections::HashSet;
use std::sync::{Arc, Mutex};

use tokio::sync::watch;

use crate::cbor::Value;
use crate::manifest::{KIND_OUTPUT, find_method};
use crate::rpc::{
    CODE_TOO_MANY, Call, Input, Output, RpcConn, ServiceMethod, call_error, going_away, rpc_away,
    rpc_closed, rpc_done, stream_cancel, stream_handler, stream_result,
};

/// Method ID of `node.conn.hold` (PLANUNG VM-F2).
pub const HOLD_ID: u64 = 82;
pub const HOLD_NAME: &str = "node.conn.hold";
/// Default of `limits.holds`: open holds in the node.
pub const DEFAULT_HOLDS: usize = 256;

fn hold_describe() -> Value {
    crate::schema::json_value(&serde_json::json!({
        "desc": "holds the connection open without traffic until one side ends the call or says $goaway (PLANUNG VM10)",
        "args": {"t": "tuple", "elems": []},
        "item": {"t": "null"},
        "result": {"t": "null"},
    }))
}

/// Open holds of a node: at most one per connection, at most `max` in all (`limits.holds`).
pub struct Holds {
    pub max: usize,
    /// the held connections, by the address of the connection
    open: Mutex<HashSet<usize>>,
}

pub fn create_holds(max: usize) -> Arc<Holds> {
    Arc::new(Holds {
        max,
        open: Mutex::default(),
    })
}

/// Number of open holds of the node (for tests).
pub fn holds_open(h: &Holds) -> usize {
    h.open.lock().unwrap().len()
}

/// `node.conn.hold` for the node: no right needed (like `node.nat.*`), `429` beyond the limits.
pub fn hold_methods(h: &Arc<Holds>, id: u64) -> Vec<ServiceMethod> {
    let h = h.clone();
    vec![ServiceMethod {
        name: HOLD_NAME.into(),
        id,
        handler: stream_handler(KIND_OUTPUT, move |call: Call, _i: Input, _o: Output| {
            let h = h.clone();
            async move {
                let c = call.conn;
                let key = Arc::as_ptr(&c) as usize;
                {
                    let mut open = h.open.lock().unwrap();
                    if open.contains(&key) {
                        return Err(call_error(
                            CODE_TOO_MANY,
                            Some("one node.conn.hold per connection"),
                        ));
                    }
                    if open.len() >= h.max {
                        return Err(call_error(
                            CODE_TOO_MANY,
                            Some("too many held connections (limits.holds)"),
                        ));
                    }
                    open.insert(key);
                }
                // also when the caller cancels (the handler is aborted)
                let h2 = h.clone();
                let _guard = crate::admin::Unwatch(move || {
                    h2.open.lock().unwrap().remove(&key);
                });
                tokio::select! {
                    _ = rpc_away(&c) => {}
                    _ = rpc_done(&c) => {}
                }
                Ok(Value::Null)
            }
        }),
        describe: Some(hold_describe()),
    }]
}

/// How a hold of this side ended: by one side or `$goaway`; `429` or the peer does not offer
/// it; another error.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum HoldEnd {
    Ended,
    Refused,
    Failed,
}

/// A hold opened by this side: `hold_end` (or dropping it) ends it, `hold_done` tells how it
/// ended.
pub struct Hold {
    pub conn: RpcConn,
    stop: watch::Sender<bool>,
    done: watch::Receiver<Option<HoldEnd>>,
}

/// Holds `c` open (VM10): opens `node.conn.hold` if the other side offers it. Ends by itself
/// when one side says `$goaway` or the connection ends. Needs a Tokio runtime.
pub fn open_hold(c: &RpcConn) -> Hold {
    let (stop, mut stop_rx) = watch::channel(false);
    let (done_tx, done) = watch::channel(None);
    let conn = c.clone();
    tokio::spawn(async move {
        let r = tokio::select! {
            r = hold_run(&conn) => r,
            // ended, or the hold was dropped
            _ = stop_rx.wait_for(|s| *s) => HoldEnd::Ended,
        };
        let _ = done_tx.send(Some(r));
    });
    Hold {
        conn: c.clone(),
        stop,
        done,
    }
}

/// Ends the hold (ERROR 499 to the other side if it is still open).
pub fn hold_end(h: &Hold) {
    h.stop.send_replace(true);
}

/// How the hold ended, once it has.
pub fn hold_ended(h: &Hold) -> Option<HoldEnd> {
    *h.done.borrow()
}

/// Waits until the hold has ended and tells how.
pub async fn hold_done(h: &Hold) -> HoldEnd {
    let mut rx = h.done.clone();
    match rx.wait_for(Option::is_some).await {
        Ok(r) => r.unwrap_or(HoldEnd::Ended),
        Err(_) => HoldEnd::Ended,
    }
}

async fn hold_run(c: &RpcConn) -> HoldEnd {
    let lost = |c: &RpcConn| {
        if rpc_closed(c) || going_away(c) {
            HoldEnd::Ended
        } else {
            HoldEnd::Failed
        }
    };
    let ms = match crate::rpc::remote_manifest(c).await {
        Ok(ms) => ms,
        Err(_) => return lost(c),
    };
    let Some(m) = find_method(&ms, HOLD_NAME) else {
        return HoldEnd::Refused;
    };
    // quiet from the start: no $ping for it
    let e =
        match crate::rpc_outbound::open_call_with(c, m.id, KIND_OUTPUT, vec![], true, true).await {
            Ok(e) => e,
            Err(e) if e.code == CODE_TOO_MANY => return HoldEnd::Refused,
            Err(_) => return lost(c),
        };
    let s = crate::stream::Stream { c: c.clone(), e };
    let r = tokio::select! {
        r = stream_result(&s) => r,
        _ = rpc_away(c) => {
            stream_cancel(&s);
            return HoldEnd::Ended;
        }
    };
    match r {
        Ok(_) => HoldEnd::Ended,
        Err(e) if e.code == CODE_TOO_MANY => HoldEnd::Refused,
        Err(_) => lost(c),
    }
}
