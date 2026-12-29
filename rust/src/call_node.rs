//! The running node in the calls of its own methods (SPEC 6, PLANUNG SA1): a handler that calls
//! another service takes `c.node`. A call that comes in while the node still starts waits until
//! the start is over. Same in js/src/call-node.ts and go/call_node.go.

use crate::connmgr::Manager;
use crate::distribute::Balancer;
use crate::identity::PeerId;
use crate::rpc_service::{Call, Handler, ServiceMethod, first_step};
use std::collections::BTreeMap;
use std::sync::{Arc, Mutex, Weak};
use std::task::Poll;
use tokio::sync::watch;

/// The part of a running node that calls others: `named_call`, `node_call`, `node_connect`,
/// `node_conns` and `named_peer` take it, a [`crate::run::RunningNode`] fits there as well. A handler gets it as
/// `c.node`. In a service that runs without `run_node` it is empty, and calls over it fail.
#[derive(Clone, Default)]
pub struct NodeRef(pub(crate) Option<NodeCore>);

#[derive(Clone)]
pub(crate) struct NodeCore {
    pub(crate) mgr: Arc<Manager>,
    pub(crate) names: Arc<Names>,
}

/// `peers` in node.json (11.4), for `named_peer`, and the balancers of `named_call`.
#[derive(Default)]
pub(crate) struct Names {
    pub(crate) peers: BTreeMap<String, Vec<PeerId>>,
    /// By name: they keep what they learned about the instances.
    pub(crate) balancers: Mutex<BTreeMap<String, Balancer>>,
}

/// What a call over an empty [`NodeRef`] says.
pub(crate) const NO_NODE: &str =
    "this service runs without a node: only run_node gives a handler c.node";

/// Where the methods of a node find it as soon as it runs. Weak: the manager holds the methods.
pub(crate) type NodeSlot = watch::Receiver<Option<SlotNode>>;
pub(crate) type SlotNode = (Weak<Manager>, Arc<Names>);

/// The node of the slot, once its start is over; empty if it failed or the node is gone.
async fn slot_node(mut slot: NodeSlot) -> NodeRef {
    match slot.wait_for(|n| n.is_some()).await {
        Ok(n) => NodeRef(n.as_ref().and_then(node_core)),
        Err(_) => NodeRef(None),
    }
}

fn node_core((mgr, names): &SlotNode) -> Option<NodeCore> {
    let (mgr, names) = (mgr.upgrade()?, names.clone());
    Some(NodeCore { mgr, names })
}

/// The node of the slot if its start is over; `None`: it is still starting, or it failed.
fn started_node(slot: &NodeSlot) -> Option<NodeRef> {
    slot.borrow().as_ref().map(|n| NodeRef(node_core(n)))
}

/// The turn of the NOTIFYs that wait for the start; it goes round in the order in which they came.
pub(crate) type Turns = Arc<tokio::sync::Mutex<()>>;

/// The method with the node of the slot in each of its calls. All methods of a node share `turns`.
pub(crate) fn method_with_node(
    mut m: ServiceMethod,
    slot: &NodeSlot,
    turns: &Turns,
) -> ServiceMethod {
    let (slot, turns) = (slot.clone(), turns.clone());
    m.handler = match m.handler {
        Handler::Call(f) => Handler::Call(Arc::new(move |mut c: Call| {
            let (f, slot) = (f.clone(), slot.clone());
            Box::pin(async move {
                c.node = slot_node(slot).await;
                f(c).await
            })
        })),
        Handler::Notify(f) => Handler::Notify(Arc::new(move |mut c: Call| {
            let turns = turns.clone();
            // not only in the future: those run at the same time, and the order would be lost (NO1)
            if let Some(n) = started_node(&slot)
                && turns.try_lock().is_ok()
            {
                c.node = n;
                return f(c);
            }
            // During the start they queue here, and those behind them until all have begun (NO5).
            let (f, slot) = (f.clone(), slot.clone());
            Box::pin(async move {
                let turn = turns.lock_owned().await;
                c.node = slot_node(slot).await;
                let mut fut = f(c);
                if let Poll::Ready(r) = first_step(&mut fut) {
                    return r;
                }
                drop(turn);
                fut.await
            })
        })),
        Handler::Stream(kind, f) => Handler::Stream(
            kind,
            Arc::new(move |mut c: Call, i, o| {
                let (f, slot) = (f.clone(), slot.clone());
                Box::pin(async move {
                    c.node = slot_node(slot).await;
                    f(c, i, o).await
                })
            }),
        ),
    };
    m
}

#[cfg(test)]
#[path = "call_node_tests.rs"]
mod notify_tests;

#[cfg(test)]
mod tests {
    use super::*;
    use std::time::Duration;

    /// A call that comes during the start waits until it is over; without a node it goes on empty.
    #[tokio::test]
    async fn waits_for_the_start() {
        let (ready, slot) = watch::channel(None);
        let early = tokio::spawn(slot_node(slot.clone()));
        tokio::time::sleep(Duration::from_millis(20)).await;
        assert!(!early.is_finished());
        drop(ready); // the start failed
        assert!(early.await.unwrap().0.is_none());

        let (ready, slot) = watch::channel(None);
        ready.send_replace(Some((Weak::new(), Arc::default())));
        drop(ready);
        assert!(slot_node(slot).await.0.is_none(), "the node is gone");
    }
}
