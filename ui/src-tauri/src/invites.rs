//! Invitations in the app (PLANUNG 68.6, step 4c.8): reading an invitation the user pasted or
//! opened as a link, before it is redeemed (who invites, until when, the flags, the comparison
//! number for one's own node), and after accepting what the token from it allows (groups and
//! end). The one-time code stays here: the UI only gets what it shows. Creating, confirming,
//! redeeming and revoking are calls to the node (`admin.invites.*`, SPEC 11.1).

use std::path::Path;

use alligator::access::bundle_from_value;
use alligator::authorizer::token_ref;
use alligator::cbor::decode_value;
use alligator::identity::{Profile, parse_peer_id_text, peer_id_profile, peer_id_text};
use alligator::invite::{
    INVITE_CONFIRM, INVITE_DEVICE, INVITE_MUTUAL, invite_sas, invite_sas_text, parse_invite,
};
use alligator::issue::{inspect_token, token_expiry};
use alligator::multiaddr::multiaddr_text;
use alligator::roots::{parse_root_id_text, root_id_text};
use serde_json::json;

use crate::admin::{AppError, app_error};

fn hex(b: &[u8]) -> String {
    b.iter().map(|x| format!("{x:02x}")).collect()
}

/// An invitation (text `ali1…` or a link, SPEC 2) as JSON: `peer` (inviting node), `profile`,
/// `addrs`, `expires` (Unix seconds), `confirm`, `mutual`, `device`, `net` (whether the app key
/// is inside; never the key itself) and, with `own` (peer ID of the node that will redeem it),
/// the comparison number `sas` both sides show ("012 345", EL14).
pub fn invite_inspect(text: &str, own: Option<&str>) -> Result<String, AppError> {
    let inv = parse_invite(text).map_err(|_| app_error("inviteInvalid", &[]))?;
    let sas = match own.map(str::trim).filter(|s| !s.is_empty()) {
        Some(p) => {
            let b = parse_peer_id_text(p)
                .map_err(|_| app_error("invalidArg", &[("text", "peer ID")]))?;
            Some(invite_sas_text(invite_sas(&inv.code, &inv.peer_id, &b)))
        }
        None => None,
    };
    let addrs: Vec<String> = inv
        .addrs
        .iter()
        .filter_map(|a| multiaddr_text(a).ok())
        .collect();
    Ok(json!({
        "peer": peer_id_text(&inv.peer_id),
        "profile": if peer_id_profile(&inv.peer_id) == Profile::Classic { "classic" } else { "pq" },
        "addrs": addrs,
        "expires": inv.expires,
        "confirm": inv.flags & INVITE_CONFIRM != 0,
        "mutual": inv.flags & INVITE_MUTUAL != 0,
        "device": inv.flags & INVITE_DEVICE != 0,
        "net": inv.net.is_some(),
        "sas": sas,
    })
    .to_string())
}

/// The app key of an invitation with `net` (for a new node that joins the network, PLANUNG
/// 68.6 "Einem Netz beitreten") and the profile; only used in the Rust part.
pub fn invite_net(text: &str) -> Result<(String, &'static str), AppError> {
    let inv = parse_invite(text).map_err(|_| app_error("inviteInvalid", &[]))?;
    let net = inv
        .net
        .ok_or_else(|| app_error("inviteNoNet", &[]))?;
    let profile = if peer_id_profile(&inv.peer_id) == Profile::Classic {
        "classic"
    } else {
        "pq"
    };
    Ok((net, profile))
}

/// The group names of `group("…")` facts in a Datalog block, in their order.
fn groups_of(code: &str) -> Vec<String> {
    let mut out: Vec<String> = Vec::new();
    let mut rest = code;
    while let Some(i) = rest.find("group(\"") {
        // only the fact group("…"), not group_right(…) or allowed_group(…)
        let before = rest[..i].chars().next_back();
        rest = &rest[i + 7..];
        if before.is_some_and(|c| c.is_alphanumeric() || c == '_') {
            continue;
        }
        if let Some(end) = rest.find('"') {
            let g = rest[..end].to_string();
            if !out.contains(&g) {
                out.push(g);
            }
            rest = &rest[end..];
        }
    }
    out
}

/// What a token from an invitation allows the node: `held/<ref>` of the node with `node.json`
/// at `node`, checked against the root in `held/<ref>.root` (PLANUNG EL16). JSON `{root, groups,
/// expiresMs, anywhere}`; the token itself stays here.
pub fn held_info(node: &str, token_ref_hex: &str) -> Result<String, AppError> {
    let r = token_ref_hex
        .trim()
        .trim_start_matches("hex:")
        .to_ascii_lowercase();
    if r.len() != 32 || !r.bytes().all(|c| c.is_ascii_hexdigit()) {
        return Err(app_error("invalidArg", &[("text", "token-ref")]));
    }
    let dir = alligator::node::held_dir(Path::new(node.trim()));
    let read = |name: &str| {
        let p = dir.join(name);
        std::fs::read(&p).map_err(|e| {
            app_error(
                "fileUnreadable",
                &[("path", &p.display().to_string()), ("text", &e.to_string())],
            )
        })
    };
    let raw = read(&r)?;
    let bundle = decode_value(&raw)
        .ok()
        .and_then(|v| bundle_from_value(&v))
        .filter(|b| hex(&token_ref(&b.token)) == r)
        .ok_or_else(|| app_error("invalidArg", &[("text", "token")]))?;
    let root_text = String::from_utf8_lossy(&read(&format!("{r}.root"))?).into_owned();
    let root_id = root_text
        .lines()
        .next()
        .and_then(|l| parse_root_id_text(l.trim()))
        .ok_or_else(|| app_error("invalidArg", &[("text", "root ID")]))?;
    let info = inspect_token(&bundle.token, &root_id)
        .map_err(|e| app_error("tokenInvalid", &[("text", &e.to_string())]))?;
    let code = info.blocks.first().map(|b| b.code.as_str()).unwrap_or("");
    Ok(json!({
        "root": root_id_text(&root_id),
        "groups": groups_of(code),
        "expiresMs": token_expiry(&info).map(|s| s * 1000),
        "anywhere": !code.contains("check if node("),
    })
    .to_string())
}

#[cfg(test)]
mod tests {
    use super::groups_of;

    #[test]
    fn groups_only_from_group_facts() {
        let code = "holder(hex:ab);\ngroup(\"chat\");\ngroup(\"gaeste\");\nallowed_group(\"x\");\ngroup_right(\"y\", \"m\");\ngroup(\"chat\");";
        assert_eq!(groups_of(code), vec!["chat", "gaeste"]);
        assert!(groups_of("holder(hex:ab);").is_empty());
    }
}
