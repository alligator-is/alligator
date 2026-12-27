//! Calls by the name of a service (SPEC 11.4, 12.1, PLANUNG SA5): a name under `peers` in node.json
//! stands for one node or for several instances of a service. `named_call` calls the one, or spreads
//! the calls over the instances (12.5). Same in js/src/named-call.ts and go/named_call.go.

use std::sync::{Arc, Mutex};

use crate::call_node::{NO_NODE, NodeRef};
use crate::cbor::Value;
use crate::connmgr::{ConnectError, ConnectOptions, manager_connect, manager_conns};
use crate::distribute::{
    BalanceOptions, Balancer, BalancerOptions, balanced_call, balancer_closed, create_balancer,
};
use crate::identity::PeerId;
use crate::peers::named_peers;
use crate::pool::dial_fn;
use crate::rpc::{CODE_CONNECTION_LOST, CODE_FORBIDDEN, CODE_UNREACHABLE, CallError, call_error};
use crate::run::node_call;

/// The balancer over the instances of a name under `peers`, the same for every call: for streams
/// and NOTIFY by name (`balanced_source`, `balanced_notify` …). Its connections belong to the node.
pub fn named_balancer(n: &NodeRef, name: &str) -> Result<Balancer, CallError> {
    let peers = named_peers(n, name)?;
    let Some(core) = &n.0 else {
        return Err(call_error(CODE_UNREACHABLE, Some(NO_NODE)));
    };
    let mut all = core.names.balancers.lock().unwrap();
    if let Some(b) = all.get(name).filter(|b| !balancer_closed(b)) {
        return Ok(b.clone());
    }
    // weak: the manager holds the methods, and those the names with this balancer
    let (mgr, to) = (Arc::downgrade(&core.mgr), peers.clone());
    let conns = move || match mgr.upgrade() {
        Some(m) => to.iter().flat_map(|p| manager_conns(&m, p)).collect(),
        None => Vec::new(),
    };
    let mgr = Arc::downgrade(&core.mgr);
    let dial = move |p: PeerId| {
        let mgr = mgr.upgrade();
        async move {
            let m = mgr.ok_or(ConnectError::Closed)?;
            manager_connect(&m, &p, &ConnectOptions::default()).await
        }
    };
    let b = create_balancer(BalancerOptions {
        conns: Some(Arc::new(conns)),
        providers: peers,
        dial: Some(dial_fn(dial)),
        shared: true,
        only: true,
        ..Default::default()
    });
    all.insert(name.to_string(), b.clone());
    Ok(b)
}

/// Calls a method of the service with this name under `peers` in node.json (11.4), where `alligator
/// allow` enters it. With one instance this is `node_call`; with several it picks one for each call
/// and goes to another one if that one is down (12.5). `needs` counts with one instance too: if that
/// one does not fit, the call ends with `503`.
///
/// ```no_run
/// # use alligator::{NodeRef, cbor::Value, named_call, rpc::CallError};
/// # async fn small(n: &NodeRef) -> Result<Value, CallError> {
/// named_call(n, "images", "images.resize", vec![Value::Int(800)], &Default::default()).await
/// # }
/// ```
pub async fn named_call(
    n: &NodeRef,
    name: &str,
    method: &str,
    args: Vec<Value>,
    o: &BalanceOptions,
) -> Result<Value, CallError> {
    let peers = named_peers(n, name)?;
    if let ([one], None) = (peers.as_slice(), &o.needs) {
        if let Some(f) = &o.on_choose {
            f(one);
        }
        return node_call(n, one, method, args, &ConnectOptions::default()).await;
    }
    let last = Arc::new(Mutex::new(None));
    let (asked, told) = (last.clone(), o.on_choose.clone());
    let o = BalanceOptions {
        on_choose: Some(Arc::new(move |p| {
            *asked.lock().unwrap() = Some(p.clone());
            if let Some(f) = &told {
                f(p);
            }
        })),
        ..o.clone()
    };
    let r = balanced_call(&named_balancer(n, name)?, method, args, &o).await;
    r.map_err(|e| {
        let asked = last.lock().unwrap().take().map_or(peers, |p| vec![p]);
        why_not(n, &asked, method, e)
    })
}

/// Names the reason if this node has no token for the instances (PLANUNG SA3).
fn why_not(n: &NodeRef, asked: &[PeerId], method: &str, e: CallError) -> CallError {
    let nobody = e.code == CODE_UNREACHABLE
        && e.message.as_deref() == Some(&format!("no provider for {method}"));
    let refused = e.message.is_none() && [CODE_FORBIDDEN, CODE_CONNECTION_LOST].contains(&e.code);
    let no_token = n.0.as_ref().and_then(|c| c.mgr.no_token.as_ref());
    let Some(no_token) = no_token.filter(|_| nobody || refused) else {
        return e;
    };
    // only if it holds for all of them
    let why: Option<Vec<&str>> = asked.iter().map(|p| no_token(p)).collect();
    let Some(why) = why.and_then(|w| w.first().copied()) else {
        return e;
    };
    let text = match (nobody, &e.message) {
        (true, Some(m)) => format!("{m}: {why}"),
        _ => why.to_string(),
    };
    call_error(e.code, Some(&text))
}
