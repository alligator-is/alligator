//! `alligator node key`: the network key of a running node (SPEC 2.6, 11.1): since when it applies,
//! who renews it, who is excluded; renew it, exclude somebody and readmit. The key itself never
//! comes out of the node. For the networks of a project there is `alligator network renew`.

use alligator::admin_client::map_get;
use alligator::cbor::Value;
use alligator::identity::{PeerId, peer_id_text};
use alligator::rpc::RpcConn;

use crate::Io;
use crate::args::{Args, flag, many};
use crate::i18n::{Params, R, msg};
use crate::node::{invoke, with_node};
use crate::node_target::peer_arg;
use crate::p;
use crate::roots::fmt_date;

fn date(io: &Io, v: Option<&Value>) -> Option<String> {
    match v {
        Some(Value::Int(ms)) => Some(fmt_date(io, Some(*ms as i64 / 1000))),
        _ => None,
    }
}

fn say(io: &mut Io, key: &'static str, p: Params) {
    io.out(&msg(io.lang, key, &p));
}

/// The peers of `out` or `waiting` with their times; without a peer ID only its hash is known.
fn peers(v: &Value, key: &str) -> Vec<(Option<String>, Value)> {
    let Some(Value::Array(list)) = map_get(v, key) else {
        return vec![];
    };
    (list.iter())
        .map(|x| {
            let peer = match map_get(x, "peer") {
                Some(Value::Bytes(b)) => Some(peer_id_text(&PeerId(b.clone()))),
                _ => None,
            };
            (peer, map_get(x, "time").cloned().unwrap_or(Value::Null))
        })
        .collect()
}

async fn print_key(c: &RpcConn, io: &mut Io) -> R<()> {
    let s = invoke(c, "admin.key.status", vec![]).await?;
    match (map_get(&s, "since"), date(io, map_get(&s, "since"))) {
        (Some(Value::Int(0)), _) | (_, None) => say(io, "nodeKeyFirst", p!()),
        (_, Some(d)) => say(io, "nodeKeySince", p!("date" => d)),
    }
    for (field, text) in [("next", "nodeKeyNext"), ("old", "nodeKeyOld")] {
        if let Some(d) = date(io, map_get(&s, field)) {
            say(io, text, p!("date" => d));
        }
    }
    let role = match map_get(&s, "role") {
        Some(Value::Text(r)) => r.as_str(),
        _ => "",
    };
    match role {
        "leads" => say(io, "nodeKeyLeads", p!()),
        "follows" => say(io, "nodeKeyFollows", p!()),
        "right" => say(io, "nodeKeyRight", p!()),
        _ => say(io, "nodeKeyAlone", p!()),
    }
    let mut hidden = 0;
    for (peer, time) in peers(&s, "out") {
        match (peer, date(io, Some(&time))) {
            (Some(peer), Some(d)) => say(io, "nodeKeyOut", p!("peer" => peer, "date" => d)),
            _ => hidden += 1,
        }
    }
    if hidden > 0 {
        say(io, "nodeKeyOthers", p!("n" => hidden));
    }
    let renews = date(io, map_get(&s, "renews")).unwrap_or_default();
    for (peer, _) in peers(&s, "waiting") {
        let peer = peer.unwrap_or_default();
        say(
            io,
            "nodeKeyWaiting",
            p!("peer" => peer, "date" => renews.clone()),
        );
    }
    Ok(())
}

/// What to do; `None` = only show. An exclusion alone may wait for the next key, so that not
/// every one makes a new one; readmitting and `--renew` or `--fast` do it at once.
fn request(a: &Args, io: &Io) -> R<Option<Value>> {
    let ids = |name: &str| -> R<Vec<Value>> {
        many(a, name)
            .iter()
            .map(|x| Ok(Value::Bytes(peer_arg(x, io)?.id.0)))
            .collect()
    };
    let (out, back) = (ids("exclude")?, ids("readmit")?);
    let (renew, fast) = (flag(a, "renew"), flag(a, "fast"));
    if out.is_empty() && back.is_empty() && !renew && !fast {
        return Ok(None);
    }
    let mut m = Vec::new();
    let mut put = |k: &str, v: Value| m.push((Value::Text(k.into()), v));
    if fast {
        put("fast", Value::Bool(true));
    }
    if !renew && !fast {
        put("later", Value::Bool(true));
    }
    for (k, v) in [("out", out), ("back", back)] {
        if !v.is_empty() {
            put(k, Value::Array(v));
        }
    }
    Ok(Some(Value::Map(m)))
}

pub fn key(a: &Args, io: &mut Io) -> R<()> {
    let change = request(a, io)?;
    with_node(a, io, async |c, _, io| {
        if let Some(change) = change {
            let r = invoke(c, "admin.key.renew", vec![change]).await?;
            match date(io, map_get(&r, "from")) {
                Some(d) => say(io, "nodeKeyRenewed", p!("date" => d)),
                None => say(io, "nodeKeyLater", p!()),
            }
        }
        print_key(c, io).await
    })
}
