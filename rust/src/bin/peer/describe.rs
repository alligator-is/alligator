//! Languages of `$describe` (PLANUNG MB.2), like js/src/bin/peer.ts.

use crate::{fail, text};
use alligator::admin_client::map_get;
use alligator::*;

/// Texts of echo in the given languages (comma-separated, an empty one asks with `[]`) and the
/// answers to wrong arguments.
pub(crate) async fn client(
    addr: &str,
    mut cfg: HandshakeConfig<'static>,
    remote: &'static PeerId,
    langs: &str,
) -> String {
    cfg.remote = Some(remote);
    let sc = connect_hello(addr, &cfg, &Hello::default())
        .await
        .unwrap_or_else(|e| fail(&format!("Handshake: {e}")));
    let c = serve_rpc(sc, None, RpcConfig::default());
    let mut out = vec![];
    for lang in langs.split(',') {
        let d = describe_in(&c, lang)
            .await
            .unwrap_or_else(|e| fail(&format!("$describe: {e}")));
        let desc = match map_get(&d, "echo").and_then(|e| map_get(e, "desc")) {
            Some(Value::Text(t)) => t.clone(),
            other => format!("{other:?}"),
        };
        let lang = if lang.is_empty() { "-" } else { lang };
        out.push(format!("{lang}={desc}"));
    }
    let mut bad = vec![];
    for args in [
        vec![text(&"a".repeat(36))],
        vec![text("de"), text("fr")],
        vec![Value::Int(1)],
    ] {
        let code = invoke(&c, METHOD_DESCRIBE, args)
            .await
            .map_or_else(|e| e.code, |_| 0);
        bad.push(code.to_string());
    }
    close_rpc(&c);
    format!("ok describe {}; bad={}", out.join("; "), bad.join(","))
}
