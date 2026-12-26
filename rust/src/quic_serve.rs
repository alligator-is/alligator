//! A node that listens over QUIC (SPEC 3.2). Same behaviour as go/quic_serve.go.

use crate::limits::{
    COUNTER_SWEEP, Incoming, NodeConfig, NodeShared, admit_or_close, invite_key, serve_incoming,
    start_node, with_sweep,
};
use crate::quic::{QuicEndpoint, accept_quic};
use crate::rpc_service::Service;
use std::sync::Arc;

/// Accepts connections at an endpoint that listens, as `serve_listener` does over TCP: with the limits
/// of 9.2, the exchange of HELLOs and the call layer. Ends when the endpoint no longer listens; it does
/// not close the endpoint, which also dials and carries the DHT.
pub async fn serve_quic(e: &QuicEndpoint, service: Arc<Service>, cfg: NodeConfig) {
    serve_quic_shared(e, start_node(service, cfg)).await
}

/// Like [`serve_quic`] with a prepared node.
pub async fn serve_quic_shared(e: &QuicEndpoint, node: NodeShared) {
    with_sweep(&node.gate, COUNTER_SWEEP, async {
        while let Some(i) = accept_quic(e).await {
            let addr = Some(i.remote_addr);
            if let Some(a) = admit_or_close(&node, addr) {
                let i = Incoming::Quic(Box::new(i));
                serve_incoming(&node, a, i, addr, None, invite_key(addr));
            }
        }
    })
    .await
}
