//! Discovery part of the test peer (PLANUNG 4.5–4.7): mDNS, pkarr and finding addresses.

use crate::{fail, service, text};
use alligator::*;
use std::time::Duration;

/// mDNS (PLANUNG 4.6, same as in js/src/bin/peer.ts): find `target`, dial, echo.
pub(crate) async fn mdns_client(
    mut cfg: HandshakeConfig<'static>,
    target: PeerId,
    at: Option<std::net::SocketAddr>,
) -> String {
    let addrs = find_mdns(MdnsFindOptions {
        k_net: net_key(cfg.app_key),
        peer: target.clone(),
        to: at,
        timeout: Duration::from_secs(3),
        now_ms: None,
    })
    .await
    .unwrap_or_else(|e| fail(&format!("mDNS: {e}")));
    if !addrs.is_empty() {
        let svc = service();
        let hello = Hello {
            manifest_hash: svc.manifest_hash.clone(),
            ..Hello::default()
        };
        let target: &'static PeerId = Box::leak(Box::new(target));
        cfg.remote = Some(target);
        let sc = connect_addrs(&addrs, &cfg, &hello)
            .await
            .unwrap_or_else(|e| fail(&format!("dial: {e:?}")));
        let c = serve_rpc(sc, Some(svc), RpcConfig::default());
        let v = invoke_name(&c, "echo", vec![text("hi")])
            .await
            .unwrap_or_else(|e| fail(&format!("echo: {e}")));
        if v != text("hi") {
            fail("echo");
        }
        close_rpc(&c);
    }
    format!("ok mdns addrs={}", addrs.len())
}

/// pkarr (PLANUNG 4.7, same as in js/src/bin/peer.ts): fetch the entry from the relay, open it,
/// filter the addresses like foreign ones, dial and call echo.
pub(crate) async fn pkarr_client(
    mut cfg: HandshakeConfig<'static>,
    target: PeerId,
    relay: &str,
    loopback: bool,
) -> String {
    let Some(payload) = fetch_pkarr(relay, &target)
        .await
        .unwrap_or_else(|e| fail(&format!("pkarr: {e}")))
    else {
        return "ok pkarr none".into();
    };
    let addrs = match open_pkarr(
        &payload,
        &target,
        &net_key(cfg.app_key),
        now_ms() as u64 * 1000,
    ) {
        Ok((a, _)) => a,
        Err(e) => return format!("ok pkarr error={e}"),
    };
    let dialable = if loopback {
        addrs.clone()
    } else {
        dialable_foreign_addrs(&addrs)
    };
    if !dialable.is_empty() {
        let svc = service();
        let hello = Hello {
            manifest_hash: svc.manifest_hash.clone(),
            ..Hello::default()
        };
        let target: &'static PeerId = Box::leak(Box::new(target));
        cfg.remote = Some(target);
        let sc = connect_addrs(&dialable, &cfg, &hello)
            .await
            .unwrap_or_else(|e| fail(&format!("dial: {e:?}")));
        let c = serve_rpc(sc, Some(svc), RpcConfig::default());
        let v = invoke_name(&c, "echo", vec![text("hi")])
            .await
            .unwrap_or_else(|e| fail(&format!("echo: {e}")));
        if v != text("hi") {
            fail("echo");
        }
        close_rpc(&c);
    }
    format!("ok pkarr addrs={} dialable={}", addrs.len(), dialable.len())
}

/// Find addresses (PLANUNG 4.5, same as in js/src/bin/peer.ts): ask the node for the
/// record of `target`, take it over, filter, dial and call echo.
pub(crate) async fn find_client(
    addr: &str,
    mut cfg: HandshakeConfig<'static>,
    remote: &'static PeerId,
    target: PeerId,
    loopback: bool,
) -> String {
    let svc = service();
    let hello = Hello {
        manifest_hash: svc.manifest_hash.clone(),
        ..Hello::default()
    };
    cfg.remote = Some(remote);
    let sc = connect_hello(addr, &cfg, &hello)
        .await
        .unwrap_or_else(|e| fail(&format!("Handshake: {e}")));
    let c = serve_rpc(sc, Some(svc.clone()), RpcConfig::default());
    let recs = lookup_peer(&c, &target)
        .await
        .unwrap_or_else(|e| fail(&format!("$lookup: {e}")));
    let list = Value::Array(recs.into_iter().map(Value::Bytes).collect());
    let r = take_lookup_result(&mut create_address_book(0), &target, &list, now_ms() as u64)
        .unwrap_or_else(|| fail("$lookup: no record"));
    close_rpc(&c);
    let dialable = if loopback {
        r.addrs.clone()
    } else {
        dialable_foreign_addrs(&r.addrs)
    };
    if !dialable.is_empty() {
        let target: &'static PeerId = Box::leak(Box::new(target));
        cfg.remote = Some(target);
        let sc2 = connect_addrs(&dialable, &cfg, &hello)
            .await
            .unwrap_or_else(|e| fail(&format!("dial: {e:?}")));
        let c2 = serve_rpc(sc2, Some(svc), RpcConfig::default());
        let v = invoke_name(&c2, "echo", vec![text("hi")])
            .await
            .unwrap_or_else(|e| fail(&format!("echo: {e}")));
        if v != text("hi") {
            fail("echo");
        }
        close_rpc(&c2);
    }
    format!(
        "ok find addrs={} dialable={}",
        r.addrs.len(),
        dialable.len()
    )
}
