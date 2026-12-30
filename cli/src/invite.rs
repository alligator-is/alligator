//! `alligator invite …` and `node init --invite` (PLANUNG 68.6, step 4c.7; SPEC 2, 11.1):
//! invitations over the admin API of the running node (`admin.invites.*`). Accepting also
//! works with a stopped node: then the command takes the identity from `node.json`, dials the
//! inviting node itself and writes `held/` (library function `accept_invite_with`).
//!
//! The target is `[node.json]` where the command takes one (create, accept), otherwise as in
//! `node …` (`--node`, `--peer …`, the remembered one), and failing that `node.json` here.

use std::io::BufRead;
use std::path::Path;
use std::sync::Arc;

use alligator::admin_client::map_get;
use alligator::api::source;
use alligator::authorizer::{TokenBundle, token_ref};
use alligator::biscuit::token_groups;
use alligator::cbor::Value;
use alligator::config::{LoadedNode, load_node_config};
use alligator::identity::{
    PeerId, Profile, parse_peer_id, parse_peer_id_text, peer_id_profile, peer_id_text,
};
use alligator::invite::{
    INVITE_CONFIRM, INVITE_DEVICE, INVITE_LINK_PREFIX, INVITE_MUTUAL, Invite, parse_invite,
};
use alligator::invites::accept_invite_with;
use alligator::issue::{inspect_token, token_expiry};
use alligator::lookup::{SCOPE_PUBLIC, addr_scope};
use alligator::multiaddr::{multiaddr_text, parse_multiaddr};
use alligator::node::{held_dir, load_held, node_from_config};
use alligator::quic_node::config_dials_quic;
use alligator::renewals::ring_at;
use alligator::roots::root_id_text;
use alligator::rpc::{
    CODE_BAD_REQUEST, CODE_FORBIDDEN, CODE_INTERNAL, CODE_NOT_FOUND, CODE_TOO_MANY,
    CODE_UNREACHABLE, CallError, RpcConn, close_rpc_gracefully, invoke_name, stream_recv,
};

use crate::args::{Args, duration_ms, flag, many, one};
use crate::i18n::{Fail, R, fail, msg, text};
use crate::invite_device::{knows_no_device, own_device};
use crate::invite_dial::{LanSearch, dialer};
use crate::node::{
    CLOSE_WAIT, Target, block_on, call_failed, local_target, open, read_arg, target, texts,
    with_target,
};
use crate::node_target::{given_target, peer_arg, peer_invalid};
use crate::ticket::{print_qr, profile_name, profile_of};
use crate::time::iso_s;
use crate::{Io, p, to_hex};

fn t(s: &str) -> Value {
    Value::Text(s.into())
}

pub(crate) fn get<'a>(v: &'a Value, k: &str) -> Option<&'a Value> {
    map_get(v, k)
}

pub(crate) fn text_of(v: Option<&Value>) -> String {
    match v {
        Some(Value::Text(s)) => s.clone(),
        _ => String::new(),
    }
}

fn int_of(v: Option<&Value>) -> i64 {
    match v {
        Some(Value::Int(n)) => i64::try_from(*n).unwrap_or(0),
        _ => 0,
    }
}

fn bytes_of(v: Option<&Value>) -> Vec<u8> {
    match v {
        Some(Value::Bytes(b)) => b.clone(),
        _ => Vec::new(),
    }
}

fn bool_of(v: Option<&Value>) -> bool {
    matches!(v, Some(Value::Bool(true)))
}

fn texts_of(v: Option<&Value>) -> Vec<String> {
    match v {
        Some(Value::Array(a)) => a
            .iter()
            .filter_map(|x| match x {
                Value::Text(s) => Some(s.clone()),
                _ => None,
            })
            .collect(),
        _ => Vec::new(),
    }
}

/// Peer ID in text form; other bytes as hex.
fn peer_text(b: &[u8]) -> String {
    parse_peer_id(b).map_or_else(|_| to_hex(b), |p| peer_id_text(&p))
}

fn list_or_dash(v: &[String]) -> String {
    if v.is_empty() {
        "-".into()
    } else {
        v.join(",")
    }
}

fn yes_no(io: &Io, b: bool) -> String {
    msg(io.lang, if b { "yes" } else { "no" }, &p!())
}

/// Seconds as `90d`, `12h`, `30m` or `45s`.
fn span(s: i64) -> String {
    for (unit, n) in [("d", 86_400), ("h", 3_600), ("m", 60)] {
        if s > 0 && s % n == 0 {
            return format!("{}{unit}", s / n);
        }
    }
    format!("{s}s")
}

/// The target: `[node.json]` if given, else as in `node …` (which ends with `node.json` here).
fn invite_target(a: &Args, io: &Io, file: Option<&String>) -> R<Target> {
    match file {
        Some(f) => local_target(f.clone(), a, io),
        None => target(a, io),
    }
}

/// Errors of `admin.invites.*` and of accepting, with all causes (SPEC 2, 11.1).
fn invite_error(m: &str, e: CallError) -> Fail {
    let text = e.message.clone().unwrap_or_default();
    match (e.code, text.as_str()) {
        (CODE_FORBIDDEN, "invite") => fail("inviteRefused", p!()),
        (CODE_TOO_MANY, _) => fail("inviteTooMany", p!()),
        (CODE_UNREACHABLE, "inviting node unreachable") => fail("inviteUnreachable", p!()),
        // what the relay in the invitation said (12.3)
        (CODE_UNREACHABLE, "relay lets no guests through") => fail("inviteRelayGuests", p!()),
        (CODE_UNREACHABLE, "relay busy") => fail("inviteRelayBusy", p!()),
        (CODE_UNREACHABLE, "peer not at the relay") => fail("inviteRelayAbsent", p!()),
        (CODE_UNREACHABLE, "node cannot dial") => fail("inviteCannotDial", p!()),
        (CODE_BAD_REQUEST, "invitation for another network") => fail("inviteOtherNet", p!()),
        (CODE_BAD_REQUEST, "invitations are off (no invite in node.json)") => {
            fail("invitesOff", p!())
        }
        (CODE_BAD_REQUEST, "redeemed: close or revoke it instead") => fail("inviteRedeemed", p!()),
        // a node before SPEC 0.162, which cannot close one
        (CODE_BAD_REQUEST, "redeemed: revoke it instead") => fail("inviteRedeemedOld", p!()),
        (CODE_BAD_REQUEST, "an invitation for an own device: accept it only with device") => {
            fail("inviteDeviceMissing", p!())
        }
        (CODE_BAD_REQUEST, "not an invitation for an own device") => fail("inviteNotDevice", p!()),
        (CODE_BAD_REQUEST, "this node renews the network key itself, it follows nobody") => {
            fail("inviteFollowsNobody", p!())
        }
        (CODE_BAD_REQUEST, "args[0].uses: 1 for an own device") => fail("inviteDeviceUses", p!()),
        (CODE_BAD_REQUEST, "invalid invite record") => fail("inviteRecordInvalid", p!()),
        (CODE_BAD_REQUEST, "device needs back") => fail("inviteDeviceNeedsBack", p!()),
        (CODE_BAD_REQUEST, "device already lost") => fail("deviceAlreadyLost", p!()),
        (CODE_NOT_FOUND, "unknown invitation") => fail("inviteUnknown", p!()),
        (CODE_NOT_FOUND, "peer did not redeem this invitation") => {
            fail("inviteNotRedeemedBy", p!())
        }
        (CODE_NOT_FOUND, "peer has no running redemption") => fail("inviteNoneRunning", p!()),
        (CODE_BAD_REQUEST, "an own device has all groups") => fail("inviteDeviceGroups", p!()),
        (CODE_BAD_REQUEST, "renewed for another device: change it there") => {
            fail("inviteRegroupThere", p!())
        }
        (CODE_NOT_FOUND, "no waiting redemption") => fail("inviteNotWaiting", p!()),
        (CODE_NOT_FOUND, "unknown device") => fail("deviceUnknown", p!()),
        (CODE_NOT_FOUND, _) if m == "$invite" || m == "admin.invites.accept" => fail(
            "inviteNotOffered",
            p!("text" => format!("{} {text}", e.code).trim_end()),
        ),
        (CODE_INTERNAL, "invalid answer to $invite") => fail("inviteBadAnswer", p!()),
        (CODE_INTERNAL, r) if r.starts_with("token of the invitation rejected: ") => fail(
            "inviteTokenRejected",
            p!("reason" => &r["token of the invitation rejected: ".len()..]),
        ),
        (CODE_BAD_REQUEST, r) if r.ends_with(": scope") => fail(
            "inviteGroupScope",
            p!("path" => &r[..r.len() - ": scope".len()]),
        ),
        _ => call_failed(m, e),
    }
}

/// Calls an `admin.invites.*` method with the translated errors.
pub(crate) async fn call(c: &RpcConn, m: &str, args: Vec<Value>) -> R<Value> {
    invoke_name(c, m, args)
        .await
        .map_err(|e| invite_error(m, e))
}

// ---------------------------------------------------------------------------- create

/// The warning about addresses that did not fit into a new invitation (SPEC 2, PLANUNG RF19, RF20):
/// what is missing, what that means and what helps, as message keys. None as long as the other
/// node gets through with what is in it: over a relay, or directly if the node has no relay. With
/// only addresses of the own network or computer in it (`lan`, `loopback`) it does not, if the node
/// has a public one. An older node names no `omitted`.
fn omitted_parts(inv: &Invite, omitted: &[String]) -> Option<[&'static str; 3]> {
    let is_relay = |a: &str| a.contains("/alg-relay/");
    let relay_in = inv
        .addrs
        .iter()
        .any(|a| multiaddr_text(a).is_ok_and(|a| is_relay(&a)));
    let relay = !relay_in && omitted.iter().any(|a| is_relay(a));
    let none = inv.addrs.is_empty();
    if omitted.is_empty() {
        return None;
    }
    if !(relay || none) {
        let public = |a: &[u8]| addr_scope(a) == SCOPE_PUBLIC;
        let public_in = relay_in || inv.addrs.iter().any(|a| public(a));
        let public_out = omitted
            .iter()
            .any(|a| parse_multiaddr(a).is_ok_and(|a| public(&a)));
        return (!public_in && public_out).then_some([
            "inviteOmittedPublic",
            "inviteOmittedLocal",
            "inviteOmittedAnnounce",
        ]);
    }
    let device = inv.flags & INVITE_DEVICE != 0;
    Some([
        if relay {
            "inviteOmittedRelay"
        } else {
            "inviteOmittedDirect"
        },
        if none {
            "inviteOmittedNone"
        } else {
            "inviteOmittedRouter"
        },
        // the app key is always in the invitation for an own device
        if inv.net.is_some() && !device {
            "inviteOmittedNet"
        } else {
            "inviteOmittedShorter"
        },
    ])
}

fn create(a: &Args, io: &mut Io) -> R<()> {
    if a.positional.len() > 1 {
        return Err(fail("usageInvite", p!()));
    }
    let groups = many(a, "group");
    if groups.is_empty() {
        return Err(fail("inviteGroupMissing", p!()));
    }
    let mut m = vec![(t("groups"), texts(&groups))];
    if let Some(u) = one(a, "uses")? {
        let n = u
            .parse::<u32>()
            .ok()
            .filter(|n| *n > 0)
            .ok_or_else(|| fail("usesArg", p!("s" => u)))?;
        m.push((t("uses"), Value::Int(n.into())));
    }
    for (opt, key) in [("expires", "expiresS"), ("valid", "validS")] {
        if let Some(s) = one(a, opt)? {
            let ms = duration_ms(&s)
                .filter(|d| *d >= 1000)
                .ok_or_else(|| fail("spanArg", p!("name" => opt, "s" => s)))?;
            m.push((t(key), Value::Int((ms / 1000).into())));
        }
    }
    for f in ["confirm", "mutual", "device", "net", "anywhere"] {
        if flag(a, f) {
            m.push((t(f), Value::Bool(true)));
        }
    }
    if let Some(l) = one(a, "label")? {
        m.push((t("label"), t(&l)));
    }
    let tgt = invite_target(a, io, a.positional.first())?;
    let qr = flag(a, "qr");
    let device = flag(a, "device");
    with_target(tgt, a, io, async |c, _, io| {
        let r = call(c, "admin.invites.create", vec![Value::Map(m)]).await?;
        let text = text_of(get(&r, "text"));
        io.out(&text);
        io.out(&format!("{INVITE_LINK_PREFIX}{text}"));
        io.err(&msg(
            io.lang,
            "inviteCreated",
            &p!(
                "id" => text_of(get(&r, "id")),
                "until" => iso_s(int_of(get(&r, "expires")) * 1000),
                "chars" => text.len()
            ),
        ));
        // the way of the invitation is its only protection (SPEC 2)
        io.err(&msg(io.lang, "inviteHandOver", &p!()));
        if device {
            io.err(&msg(io.lang, "inviteHandOverDevice", &p!()));
        }
        // accepting dials only the addresses of the invitation (SPEC 2); a warning comes last
        let omitted = texts_of(get(&r, "omitted"));
        if let Ok(inv) = parse_invite(&text) {
            if let Some([what, means, help]) = omitted_parts(&inv, &omitted) {
                let part = |key| msg(io.lang, key, &p!());
                let parts = p!("what" => part(what), "means" => part(means), "help" => part(help));
                io.err(&msg(io.lang, "inviteOmitted", &parts));
            } else if inv.addrs.is_empty() {
                io.err(&msg(io.lang, "inviteNoAddress", &p!()));
            }
        }
        if qr {
            print_qr(&text, a, io)?;
        }
        Ok(())
    })
}

// ---------------------------------------------------------------------------- ls, remove, close, revoke, regroup, root, devices

fn flag_names(flags: i64) -> String {
    let names: Vec<String> = [
        (INVITE_CONFIRM, "confirm"),
        (INVITE_MUTUAL, "mutual"),
        (INVITE_DEVICE, "device"),
    ]
    .iter()
    .filter(|(b, _)| flags as u64 & b != 0)
    .map(|(_, n)| n.to_string())
    .collect();
    list_or_dash(&names)
}

fn ls(a: &Args, io: &mut Io) -> R<()> {
    if !a.positional.is_empty() {
        return Err(fail("usageInvite", p!()));
    }
    let tgt = invite_target(a, io, None)?;
    with_target(tgt, a, io, async |c, _, io| {
        let Value::Array(list) = call(c, "admin.invites.ls", vec![]).await? else {
            return Err(text("admin.invites.ls: not a list"));
        };
        for v in &list {
            let label = text_of(get(v, "label"));
            io.out(&msg(
                io.lang,
                "inviteLine",
                &p!(
                    "id" => text_of(get(v, "id")),
                    "groups" => list_or_dash(&texts_of(get(v, "groups"))),
                    "uses" => int_of(get(v, "uses")),
                    "expires" => iso_s(int_of(get(v, "expires")) * 1000),
                    "valid" => span(int_of(get(v, "valid-s"))),
                    "flags" => flag_names(int_of(get(v, "flags"))),
                    "anywhere" => yes_no(io, bool_of(get(v, "anywhere"))),
                    "label" => if label.is_empty() { "-".into() } else { label }
                ),
            ));
            if let Some(Value::Array(red)) = get(v, "redeemed") {
                for x in red {
                    // its own groups, once they were changed (SPEC 2)
                    let key = match get(x, "groups") {
                        Some(_) => "inviteRegroupedLine",
                        None => "inviteRedeemedLine",
                    };
                    io.out(&msg(
                        io.lang,
                        key,
                        &p!(
                            "peer" => peer_text(&bytes_of(get(x, "peer"))),
                            "time" => iso_s(int_of(get(x, "time")) * 1000),
                            "until" => iso_s(int_of(get(x, "until")) * 1000),
                            "groups" => list_or_dash(&texts_of(get(x, "groups")))
                        ),
                    ));
                }
            }
        }
        io.err(&msg(io.lang, "entries", &p!("n" => list.len())));
        Ok(())
    })
}

fn id_arg(a: &Args) -> R<String> {
    match a.positional.as_slice() {
        [id] => Ok(id.clone()),
        _ => Err(fail("usageInvite", p!())),
    }
}

fn remove(a: &Args, io: &mut Io) -> R<()> {
    let id = id_arg(a)?;
    let tgt = invite_target(a, io, None)?;
    with_target(tgt, a, io, async |c, _, io| {
        call(c, "admin.invites.remove", vec![t(&id)]).await?;
        io.err(&msg(io.lang, "inviteRemoved", &p!("id" => id)));
        Ok(())
    })
}

fn close(a: &Args, io: &mut Io) -> R<()> {
    let id = id_arg(a)?;
    let tgt = invite_target(a, io, None)?;
    with_target(tgt, a, io, async |c, _, io| {
        call(c, "admin.invites.close", vec![t(&id)]).await?;
        io.err(&msg(io.lang, "inviteClosed", &p!("id" => id)));
        Ok(())
    })
}

fn revoke(a: &Args, io: &mut Io) -> R<()> {
    let id = id_arg(a)?;
    let mut args = vec![t(&id)];
    let peer = one(a, "peer")?;
    if let Some(p) = &peer {
        args.push(Value::Bytes(peer_arg(p, io)?.id.0));
    }
    // --peer names the redeeming peer here, not a target over the network
    let mut rest = a.clone();
    rest.options.retain(|(k, _)| k != "peer");
    let tgt = invite_target(&rest, io, None)?;
    with_target(tgt, &rest, io, async |c, _, io| {
        let n = int_of(Some(&call(c, "admin.invites.revoke", args).await?));
        io.err(&msg(io.lang, "inviteRevoked", &p!("id" => id, "n" => n)));
        Ok(())
    })
}

/// Other groups for one peer of an invitation (SPEC 2, PLANUNG GR1).
fn regroup(a: &Args, io: &mut Io) -> R<()> {
    let [id, peer] = a.positional.as_slice() else {
        return Err(fail("usageInvite", p!()));
    };
    let groups = many(a, "group");
    if groups.is_empty() {
        return Err(fail("inviteGroupMissing", p!()));
    }
    let peer = peer_arg(peer, io)?.id;
    let names = groups.iter().map(|g| t(g)).collect();
    let args = vec![t(id), Value::Bytes(peer.0.clone()), Value::Array(names)];
    let tgt = invite_target(a, io, None)?;
    with_target(tgt, a, io, async |c, _, io| {
        let n = int_of(Some(&call(c, "admin.invites.regroup", args).await?));
        let parts = p!("id" => id, "peer" => peer_text(&peer.0), "groups" => list_or_dash(&groups), "n" => n);
        io.err(&msg(io.lang, "inviteRegrouped", &parts));
        Ok(())
    })
}

fn root(a: &Args, io: &mut Io) -> R<()> {
    if !a.positional.is_empty() {
        return Err(fail("usageInvite", p!()));
    }
    let tgt = invite_target(a, io, None)?;
    with_target(tgt, a, io, async |c, _, io| {
        let Value::Array(r) = call(c, "admin.invites.root", vec![]).await? else {
            return Err(text("admin.invites.root: not a list"));
        };
        let id = root_id_text(&bytes_of(r.first()));
        io.out(&format!("root-id     {id}"));
        let pq = r.get(1).map(|k| to_hex(&bytes_of(Some(k))));
        if let Some(k) = &pq {
            io.out(&format!("root-pq-key {k}"));
        }
        let key = if pq.is_some() {
            " --pq-key <root-pq-key>"
        } else {
            ""
        };
        io.err(&msg(
            io.lang,
            "inviteRootHint",
            &p!("id" => id, "key" => key),
        ));
        Ok(())
    })
}

fn devices(a: &Args, io: &mut Io) -> R<()> {
    if !a.positional.is_empty() {
        return Err(fail("usageInvite", p!()));
    }
    let tgt = invite_target(a, io, None)?;
    with_target(tgt, a, io, async |c, _, io| {
        let Value::Array(list) = call(c, "admin.invites.devices", vec![]).await? else {
            return Err(text("admin.invites.devices: not a list"));
        };
        for d in &list {
            io.out(&msg(
                io.lang,
                "deviceLine",
                &p!(
                    "peer" => peer_text(&bytes_of(get(d, "peer"))),
                    "root" => root_id_text(&bytes_of(get(d, "root"))),
                    "lost" => yes_no(io, bool_of(get(d, "lost"))),
                    "waiting" => int_of(get(d, "waiting"))
                ),
            ));
        }
        io.err(&msg(io.lang, "entries", &p!("n" => list.len())));
        Ok(())
    })
}

// ---------------------------------------------------------------------------- answers

/// `j`/`ja`/`y`/`yes` → true, `n`/`nein`/`no` → false, anything else `None`.
fn answer(line: &str) -> Option<bool> {
    match line.trim().to_lowercase().as_str() {
        "j" | "ja" | "y" | "yes" => Some(true),
        "n" | "nein" | "no" => Some(false),
        _ => None,
    }
}

fn prompt(io: &mut Io, key: &str) {
    use std::io::Write;
    let q = msg(io.lang, key, &p!());
    let mut e = std::io::stderr().lock();
    let _ = write!(e, "{q} ");
    let _ = e.flush();
}

/// One line of standard input without blocking the runtime; `None` at its end.
async fn read_line() -> Option<String> {
    tokio::task::spawn_blocking(|| {
        let mut s = String::new();
        match std::io::stdin().lock().read_line(&mut s) {
            Ok(0) | Err(_) => None,
            Ok(_) => Some(s),
        }
    })
    .await
    .ok()
    .flatten()
}

// ---------------------------------------------------------------------------- confirm

/// Waiting redemptions live (`admin.invites.pending`): each with label, peer and groups,
/// answered with `j`/`n` (`admin.invites.confirm`). Ends with the input (Ctrl+D or Ctrl+Z)
/// or Ctrl+C.
fn confirm(a: &Args, io: &mut Io) -> R<()> {
    if !a.positional.is_empty() {
        return Err(fail("usageInvite", p!()));
    }
    let tgt = invite_target(a, io, None)?;
    let (tx, mut lines) = tokio::sync::mpsc::unbounded_channel::<String>();
    std::thread::spawn(move || {
        for l in std::io::stdin().lock().lines() {
            let Ok(l) = l else { break };
            if tx.send(l).is_err() {
                break;
            }
        }
    });
    with_target(tgt, a, io, async |c, _, io| {
        let m = "admin.invites.pending";
        let s = source(c, m, vec![Value::Bool(true)])
            .await
            .map_err(|e| invite_error(m, e))?;
        io.err(&msg(io.lang, "confirmWatching", &p!()));
        let key = |v: &Value| (text_of(get(v, "id")), bytes_of(get(v, "peer")));
        let mut queue: Vec<Value> = Vec::new();
        let mut asked = false;
        loop {
            if !asked && let Some(v) = queue.first() {
                let label = text_of(get(v, "label"));
                io.out(&msg(
                    io.lang,
                    "pendingLine",
                    &p!(
                        "peer" => peer_text(&bytes_of(get(v, "peer"))),
                        "label" => if label.is_empty() { text_of(get(v, "id")) } else { label },
                        "groups" => list_or_dash(&texts_of(get(v, "groups")))
                    ),
                ));
                io.flush();
                prompt(io, "confirmPrompt");
                asked = true;
            }
            tokio::select! {
                item = stream_recv(&s) => match item.map_err(|e| invite_error(m, e))? {
                    Some(v) if get(&v, "end").is_some() => {
                        let k = key(&v);
                        if asked && queue.first().is_some_and(|x| key(x) == k) {
                            io.err("");
                            io.out(&msg(io.lang, "pendingGone", &p!("id" => k.0)));
                            asked = false;
                        }
                        queue.retain(|x| key(x) != k);
                    }
                    Some(v) => queue.push(v),
                    None => break,
                },
                line = lines.recv() => {
                    let Some(line) = line else { break };
                    if queue.is_empty() {
                        continue;
                    }
                    let Some(ok) = answer(&line) else {
                        prompt(io, "confirmPrompt");
                        continue;
                    };
                    let v = queue.remove(0);
                    asked = false;
                    let (id, peer) = key(&v);
                    let args = vec![t(&id), Value::Bytes(peer.clone()), Value::Bool(ok)];
                    let shown = peer_text(&peer);
                    match call(c, "admin.invites.confirm", args).await {
                        Ok(_) => io.out(&msg(
                            io.lang,
                            if ok { "pendingAccepted" } else { "pendingDeclined" },
                            &p!("id" => id, "peer" => shown),
                        )),
                        Err(Fail::Msg("inviteNotWaiting", _)) => {
                            io.out(&msg(io.lang, "pendingGone", &p!("id" => id)))
                        }
                        Err(e) => return Err(e),
                    }
                    io.flush();
                }
            }
        }
        Ok(())
    })
}

// ---------------------------------------------------------------------------- lost

/// Reports an own device as lost (EL25): asks first (`--yes` skips the question), then
/// shows which own devices and how many contacts were reached.
fn lost(a: &Args, io: &mut Io) -> R<()> {
    let [peer] = a.positional.as_slice() else {
        return Err(fail("usageInvite", p!()));
    };
    let id = peer_arg(peer, io)?.id;
    let shown = peer_id_text(&id);
    let tgt = invite_target(a, io, None)?;
    let yes = flag(a, "yes");
    with_target(tgt, a, io, async |c, _, io| {
        let Value::Array(before) = call(c, "admin.invites.devices", vec![]).await? else {
            return Err(text("admin.invites.devices: not a list"));
        };
        let known = before.iter().find(|d| bytes_of(get(d, "peer")) == id.0);
        match known {
            None => return Err(fail("deviceUnknown", p!())),
            Some(d) if bool_of(get(d, "lost")) => return Err(fail("deviceAlreadyLost", p!())),
            Some(_) => {}
        }
        if !yes {
            io.err(&msg(io.lang, "lostQuestion", &p!("peer" => shown)));
            prompt(io, "lostPrompt");
            if read_line().await.as_deref().and_then(answer) != Some(true) {
                return Err(fail("aborted", p!()));
            }
        }
        let r = call(c, "admin.invites.lost", vec![Value::Bytes(id.0.clone())]).await?;
        let (revoked, waiting) = (int_of(get(&r, "revoked")), int_of(get(&r, "waiting")));
        io.out(&msg(
            io.lang,
            "lostDone",
            &p!("peer" => shown, "n" => revoked),
        ));
        // a node before SPEC 0.156 says nothing about it
        if let Some(renewed) = get(&r, "renewed") {
            let key = if bool_of(Some(renewed)) {
                "lostKey"
            } else {
                "lostNoKey"
            };
            io.out(&msg(io.lang, key, &p!()));
        }
        let after = match call(c, "admin.invites.devices", vec![]).await? {
            Value::Array(l) => l,
            _ => Vec::new(),
        };
        let mut on_devices = 0;
        for d in after.iter().filter(|d| bytes_of(get(d, "peer")) != id.0) {
            let w = int_of(get(d, "waiting"));
            on_devices += w;
            let peer = peer_text(&bytes_of(get(d, "peer")));
            let (key, p) = if bool_of(get(d, "lost")) {
                ("lostDeviceLost", p!("peer" => peer))
            } else if w == 0 {
                ("lostDeviceReached", p!("peer" => peer))
            } else {
                ("lostDeviceWaiting", p!("peer" => peer, "n" => w))
            };
            io.out(&msg(io.lang, key, &p));
        }
        let contacts = (waiting - on_devices).max(0);
        if contacts == 0 {
            io.out(&msg(io.lang, "lostContactsReached", &p!()));
        } else {
            io.out(&msg(io.lang, "lostContactsWaiting", &p!("n" => contacts)));
        }
        Ok(())
    })
}

// ---------------------------------------------------------------------------- accept

/// What accepting gave, for the output.
struct Accepted {
    peer: Vec<u8>,
    root: Vec<u8>,
    token_ref: Vec<u8>,
    back: bool,
    device: bool,
    /// the token, if this process can see it (not with a target over the network)
    bundle: Option<TokenBundle>,
}

/// The network keys under which this node takes part at the moment (2.6).
fn accepted_keys(n: &LoadedNode, io: &Io) -> Vec<String> {
    ring_at(&n.ring, io.now_ms().max(0) as u64).accept
}

/// Checks what the command can check itself (SPEC 2: profile from the peer ID, `net`), so
/// that the error names the cause instead of an unreachable node. Without `keys` it does not look at
/// `net`: over the network, and with `--follow`, where the node may have missed the newer keys.
fn precheck(inv: &Invite, profile: Profile, keys: &[String], now_ms: i64) -> R<()> {
    let theirs = peer_id_profile(&inv.peer_id);
    if theirs != profile {
        return Err(fail(
            "inviteOtherProfile",
            p!("theirs" => profile_name(theirs), "ours" => profile_name(profile)),
        ));
    }
    if inv
        .net
        .as_ref()
        .is_some_and(|k| !keys.is_empty() && !keys.contains(k))
    {
        return Err(fail("inviteOtherNet", p!()));
    }
    // a few minutes of grace for clocks that differ; the inviting node decides anyway
    if (inv.expires as i64 + 300) * 1000 < now_ms {
        return Err(fail(
            "inviteExpired",
            p!("date" => iso_s(inv.expires as i64 * 1000)),
        ));
    }
    Ok(())
}

/// With `confirm` a human at the inviting node decides while B waits and sees its peer ID:
/// show it before (EL14).
fn announce(io: &mut Io, inv: &Invite, own: &PeerId) {
    io.err(&msg(
        io.lang,
        "acceptDialing",
        &p!("peer" => peer_id_text(&inv.peer_id)),
    ));
    if inv.flags & INVITE_CONFIRM != 0 {
        io.err(&msg(
            io.lang,
            "acceptWaitConfirm",
            &p!("peer" => peer_id_text(own)),
        ));
    }
    io.flush();
}

fn show_accepted(io: &mut Io, r: &Accepted) {
    io.err(&msg(io.lang, "inviteAccepted", &p!()));
    if r.back {
        io.err(&msg(io.lang, "inviteBackSent", &p!()));
    }
    if r.device {
        io.err(&msg(io.lang, "inviteDevice", &p!()));
    }
    let rows: Vec<(&str, String)> = {
        let mut rows = vec![("acceptFrom", peer_text(&r.peer))];
        if let Some(b) = &r.bundle {
            let groups = token_groups(&b.token).unwrap_or_default();
            rows.push(("acceptGroups", list_or_dash(&groups)));
            let until = inspect_token(&b.token, &r.root)
                .ok()
                .and_then(|i| token_expiry(&i));
            rows.push((
                "acceptUntil",
                until.map_or_else(|| msg(io.lang, "noExpiry", &p!()), |s| iso_s(s * 1000)),
            ));
        }
        rows.push(("acceptRef", to_hex(&r.token_ref)));
        rows
    };
    for (k, v) in rows {
        io.out(&msg(io.lang, k, &p!("v" => v)));
    }
}

/// The own token with this ref from `held/` next to node.json.
fn held_bundle(node_json: &Path, r: &[u8]) -> Option<TokenBundle> {
    load_held(&held_dir(node_json))
        .ok()?
        .into_iter()
        .find(|b| token_ref(&b.token) == r)
}

/// How an invitation is accepted: `back`: groups for the counter-token; `device`: as an own device;
/// `follow`: from now on the key of the network comes from the inviting node.
#[derive(Clone)]
struct How {
    back: Option<Vec<String>>,
    device: bool,
    follow: bool,
}

/// Accepting through the running node (`admin.invites.accept`).
async fn accept_admin(
    c: &RpcConn,
    tgt: &Target,
    io: &mut Io,
    inv: &Invite,
    text: &str,
    how: How,
) -> R<Accepted> {
    let How {
        back,
        device,
        follow,
    } = how;
    // over the network only the node itself knows which keys apply
    let (own, keys, profile) = match tgt {
        Target::Local {
            node,
            peer,
            profile,
            ..
        } => (
            peer,
            load_node_config(&io.path(node)).map_or(vec![], |n| accepted_keys(&n, io)),
            *profile,
        ),
        Target::Network { peer, profile, .. } => (peer, vec![], *profile),
    };
    let keys = if follow { vec![] } else { keys };
    precheck(inv, profile, &keys, io.now_ms())?;
    let own = parse_peer_id_text(own).map_err(|_| peer_invalid(own))?;
    announce(io, inv, &own);
    let m = "admin.invites.accept";
    let mut args = vec![t(text)];
    args.extend(back.map(|b| texts(&b)));
    let r = match device {
        true => {
            let mut with = args.clone();
            with.resize(2, Value::Null);
            with.push(Value::Bool(true));
            with.extend(follow.then_some(Value::Bool(true)));
            match invoke_name(c, m, with).await {
                // the person here has agreed to it all the same
                Err(e) if knows_no_device(&e) => call(c, m, args).await?,
                r => r.map_err(|e| invite_error(m, e))?,
            }
        }
        false => {
            if follow {
                args.resize(2, Value::Null);
                args.extend([Value::Bool(false), Value::Bool(true)]);
            }
            call(c, m, args).await?
        }
    };
    let token_ref = bytes_of(get(&r, "ref"));
    let bundle = match tgt {
        Target::Local { node, .. } => held_bundle(&io.path(node), &token_ref),
        Target::Network { .. } => None,
    };
    Ok(Accepted {
        peer: bytes_of(get(&r, "peer")),
        root: bytes_of(get(&r, "root")),
        token_ref,
        back: bool_of(get(&r, "back")),
        device: bool_of(get(&r, "device")),
        bundle,
    })
}

fn text_err(e: impl std::fmt::Display) -> Fail {
    text(e)
}

/// Accepting with a stopped node (PLANUNG 68.6): identity from node.json, `held/` written by
/// the library; the connection to the inviting node is closed afterwards (PLANUNG IC8).
async fn accept_offline(
    io: &mut Io,
    node_json: &Path,
    inv: &Invite,
    text: &str,
    how: How,
) -> R<Accepted> {
    let How {
        back,
        device,
        follow,
    } = how;
    let loaded = load_node_config(node_json).map_err(text_err)?;
    let keys = match follow {
        true => vec![],
        false => accepted_keys(&loaded, io),
    };
    let profile = profile_of(&loaded.config.profile);
    precheck(inv, profile, &keys, io.now_ms())?;
    let quic = config_dials_quic(&loaded.config);
    let lan = loaded.config.mdns.ask.then(|| LanSearch {
        app_key: ring_at(&loaded.ring, io.now_ms().max(0) as u64).active,
        to: None,
    });
    let setup = Arc::new(node_from_config(&loaded, io.now_ms()).map_err(text_err)?);
    io.err(&msg(
        io.lang,
        "acceptOffline",
        &p!("path" => node_json.display()),
    ));
    announce(io, inv, &setup.identity.peer_id);
    let dial = dialer(setup.clone(), quic, lan);
    let acc = accept_invite_with(&setup, &dial, text, back, device, follow)
        .await
        .map_err(|e| invite_error("$invite", e))?;
    close_rpc_gracefully(&acc.conn, CLOSE_WAIT).await;
    Ok(Accepted {
        peer: acc.peer.0.clone(),
        root: acc.root_id.clone(),
        token_ref: acc.token_ref.clone(),
        back: acc.back,
        device: acc.device,
        bundle: Some(acc.bundle.clone()),
    })
}

/// The invitation from text, link or file.
fn invite_arg(s: &str, io: &Io) -> R<(String, Invite)> {
    let text = read_arg(s, io);
    let inv = parse_invite(&text).map_err(|e| fail("inviteInvalid", p!("text" => e)))?;
    Ok((text, inv))
}

fn back_groups(a: &Args) -> Option<Vec<String>> {
    let b = many(a, "back-group");
    (!b.is_empty()).then_some(b)
}

/// Whether the node becomes an own device with this invitation, after a question if need be.
fn as_device(a: &Args, io: &mut Io, inv: &Invite) -> R<bool> {
    own_device(a, io, inv, |io| {
        prompt(io, "inviteDevicePrompt");
        block_on(read_line()).as_deref().and_then(answer) == Some(true)
    })
}

/// `invite accept <ali1…|link|file> [node.json] [--back-group g]… [--device] [--follow]`: with a
/// running node over its admin API, otherwise with the identity from node.json.
fn accept(a: &Args, io: &mut Io) -> R<()> {
    let (arg, file) = match a.positional.as_slice() {
        [x] => (x, None),
        [x, f] => (x, Some(f.clone())),
        [] => return Err(fail("inviteArgMissing", p!())),
        _ => return Err(fail("usageInvite", p!())),
    };
    let (text, inv) = invite_arg(arg, io)?;
    let how = How {
        back: back_groups(a),
        device: as_device(a, io, &inv)?,
        follow: flag(a, "follow"),
    };
    // [node.json] or node.json here: running or not; otherwise the target must run
    let (file, tgt) = match file {
        Some(f) => (Some(f), None),
        None => match given_target(a, io)? {
            Some(t) => (None, Some(t)),
            None if io.path("node.json").is_file() => (Some("node.json".to_string()), None),
            None => return Err(fail("noTarget", p!())),
        },
    };
    let r = block_on(async {
        let tgt = match (tgt, &file) {
            (Some(t), _) => Some(t),
            (None, Some(f)) => local_target(f.clone(), a, io).ok(),
            (None, None) => None,
        };
        if let Some(t) = tgt {
            match open(&t, a, io).await {
                Ok(c) => {
                    let r = accept_admin(&c, &t, io, &inv, &text, how.clone()).await;
                    close_rpc_gracefully(&c, CLOSE_WAIT).await;
                    return r;
                }
                Err(e) if file.is_none() => return Err(e),
                Err(_) => {}
            }
        }
        let path = io.path(file.as_deref().unwrap_or("node.json"));
        accept_offline(io, &path, &inv, &text, how).await
    })?;
    show_accepted(io, &r);
    Ok(())
}

/// `node init --invite`: appKey and profile from the invitation (SPEC 2: `net`, profile
/// from the peer ID); `--app-key`, `--app-key-file` and `--profile` would contradict it. Whether the
/// new node becomes an own device is settled here, before there is a folder.
pub fn init_from_invite(a: &Args, io: &mut Io, s: &str) -> R<(String, Invite, String, String)> {
    let given = ["app-key", "app-key-file", "profile"];
    if given.iter().any(|o| !many(a, o).is_empty()) {
        return Err(fail("inviteInitConflict", p!()));
    }
    let (text, inv) = invite_arg(s, io)?;
    let Some(net) = inv.net.clone() else {
        return Err(fail("inviteNoNet", p!()));
    };
    let profile = profile_name(peer_id_profile(&inv.peer_id)).to_string();
    as_device(a, io, &inv)?;
    Ok((text, inv, net, profile))
}

/// Accepts the invitation with the node just created (stopped), after [`init_from_invite`].
pub fn accept_new_node(a: &Args, io: &mut Io, node_json: &Path, text: &str, inv: &Invite) -> R<()> {
    let how = How {
        back: back_groups(a),
        device: inv.flags & INVITE_DEVICE != 0,
        follow: false,
    };
    let r = block_on(accept_offline(io, node_json, inv, text, how)).map_err(|e| {
        let why = crate::i18n::error_text(io.lang, &e);
        fail(
            "initAcceptFailed",
            p!("why" => why, "path" => node_json.display()),
        )
    })?;
    show_accepted(io, &r);
    Ok(())
}

/// Commands under `invite`, by the second word.
pub fn invite_command(name: &str) -> Option<fn(&Args, &mut Io) -> R<()>> {
    Some(match name {
        "create" => create,
        "ls" => ls,
        "remove" => remove,
        "close" => close,
        "revoke" => revoke,
        "regroup" => regroup,
        "confirm" => confirm,
        "root" => root,
        "devices" => devices,
        "lost" => lost,
        "accept" => accept,
        _ => return None,
    })
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::i18n::Lang;

    #[test]
    fn answers_and_spans() {
        for s in ["j", "J", "ja", " y\n", "Yes"] {
            assert_eq!(answer(s), Some(true), "{s}");
        }
        for s in ["n", "nein", "No\r\n"] {
            assert_eq!(answer(s), Some(false), "{s}");
        }
        for s in ["", "jein", "ok", "1"] {
            assert_eq!(answer(s), None, "{s}");
        }
        assert_eq!(span(90 * 86_400), "90d");
        assert_eq!(span(7_200), "2h");
        assert_eq!(span(900), "15m");
        assert_eq!(span(61), "61s");
        assert_eq!(span(0), "0s");
        assert_eq!(flag_names(0), "-");
        assert_eq!(flag_names(1 | 2 | 8), "confirm,mutual");
    }

    #[test]
    fn warns_only_when_an_address_is_missing_that_counts() {
        const RELAY: &str = "/ip4/203.0.113.10/tcp/4100/alg-relay/bpeer";
        const DIRECT: &str = "/ip4/203.0.113.5/tcp/4001";
        let id = |seed| {
            alligator::identity::create_identity(&[seed; 32], alligator::identity::Profile::Classic)
                .unwrap()
                .peer_id
        };
        let relay_in = format!(
            "/ip4/203.0.113.10/tcp/4100/alg-relay/{}",
            peer_id_text(&id(2))
        );
        let parts = |addrs: &[&str], flags: u64, net: bool, omitted: &[&str]| {
            let inv = Invite {
                peer_id: id(1),
                addrs: addrs
                    .iter()
                    .map(|a| alligator::multiaddr::parse_multiaddr(a).unwrap())
                    .collect(),
                code: vec![0; 16],
                expires: 1,
                flags,
                net: net.then(|| "test".to_string()),
            };
            let omitted: Vec<String> = omitted.iter().map(|a| a.to_string()).collect();
            omitted_parts(&inv, &omitted)
                .map(|p| p.map(|k| k.strip_prefix("inviteOmitted").unwrap()))
        };
        let device = INVITE_DEVICE | INVITE_MUTUAL;
        // nothing omitted, also from an older node that names nothing
        assert_eq!(parts(&[DIRECT], 0, true, &[]), None);
        assert_eq!(parts(&[], 0, true, &[]), None);
        // a relay is in it: a second one and the direct addresses may be missing
        assert_eq!(parts(&[&relay_in], 0, false, &[RELAY, DIRECT]), None);
        assert_eq!(parts(&[DIRECT], 0, false, &[DIRECT]), None);
        assert_eq!(
            parts(&[DIRECT], 0, true, &[RELAY]),
            Some(["Relay", "Router", "Net"])
        );
        assert_eq!(
            parts(&[], 0, true, &[RELAY, DIRECT]),
            Some(["Relay", "None", "Net"])
        );
        assert_eq!(
            parts(&[DIRECT], device, true, &[RELAY]),
            Some(["Relay", "Router", "Shorter"])
        );
        assert_eq!(
            parts(&[DIRECT], 0, false, &[RELAY]),
            Some(["Relay", "Router", "Shorter"])
        );
        assert_eq!(
            parts(&[], device, true, &[DIRECT]),
            Some(["Direct", "None", "Shorter"])
        );
        // only addresses of the own network or computer are in it, a public one is missing (RF20)
        const HOST: &str = "/dns/node.example.org/tcp/4001";
        const LAN: &str = "/ip4/192.168.1.5/tcp/4001";
        const LOOPBACK: &str = "/ip4/127.0.0.1/tcp/4001";
        const LINK_LOCAL: &str = "/ip6/fe80::1/tcp/4001";
        let local = Some(["Public", "Local", "Announce"]);
        for addrs in [&[LAN][..], &[LOOPBACK], &[LINK_LOCAL], &[LAN, LOOPBACK]] {
            assert_eq!(parts(addrs, 0, false, &[HOST]), local, "{addrs:?}");
            assert_eq!(parts(addrs, device, true, &[LAN, DIRECT]), local);
        }
        // a public one or a relay is in it as well
        for public in [DIRECT, HOST, &relay_in] {
            assert_eq!(parts(&[LOOPBACK, public], 0, false, &[HOST]), None);
        }
        // the node has no public one
        assert_eq!(parts(&[LOOPBACK], 0, true, &[LAN, LINK_LOCAL]), None);
        assert_eq!(parts(&[LAN], 0, true, &["/dns/nas.local/tcp/1"]), None);
        // the relay counts more: it helps the other node behind any router
        assert_eq!(
            parts(&[LOOPBACK], 0, false, &[RELAY, HOST]),
            Some(["Relay", "Router", "Shorter"])
        );
    }

    #[test]
    fn errors_name_the_causes() {
        let e = |code, m: &str| {
            crate::i18n::error_text(
                Lang::En,
                &invite_error(
                    "admin.invites.accept",
                    alligator::rpc::call_error(code, Some(m)),
                ),
            )
        };
        let refused = e(403, "invite");
        for cause in ["wrong", "expired", "already used", "declined"] {
            assert!(refused.contains(cause), "{refused}");
        }
        assert!(e(503, "inviting node unreachable").contains("not running"));
        assert!(e(503, "inviting node unreachable").contains("appKey"));
        assert!(e(503, "relay lets no guests through").contains("\"guests\": true"));
        assert!(e(503, "relay busy").contains("minute"));
        assert!(e(503, "peer not at the relay").contains("relay"));
        assert!(e(400, "invitation for another network").contains("appKey"));
        assert!(e(429, "too many invite attempts").contains("too many"));
        assert!(e(500, "token of the invitation rejected: holder").contains("holder"));
        assert!(e(400, "args[0].groups[1]: scope").contains("args[0].groups[1]"));
        assert_eq!(e(400, "other"), "admin.invites.accept: 400 other");
        // the text of a node from SPEC 0.162 on, and that of an older one, which cannot close
        assert!(e(400, "redeemed: close or revoke it instead").contains("invite close <id>"));
        let old = e(400, "redeemed: revoke it instead");
        assert!(old.contains("invite revoke <id>") && !old.contains("close"));
        let only = "an invitation for an own device: accept it only with device";
        assert!(e(400, only).contains("--device"));
        let none = e(400, "not an invitation for an own device");
        assert!(none.contains("without --device"));
        assert!(e(400, "args[0].uses: 1 for an own device").contains("only once"));
        assert!(e(400, "invalid invite record").contains("cannot be read"));
        // of admin.invites.regroup
        assert!(e(404, "peer has no running redemption").contains("invite ls"));
        assert!(e(400, "an own device has all groups").contains("own device"));
        let there = e(400, "renewed for another device: change it there");
        assert!(there.contains("the node that invited"), "{there}");
        assert!(e(400, "args[2][1]: scope").contains("args[2][1]"));
    }
}
