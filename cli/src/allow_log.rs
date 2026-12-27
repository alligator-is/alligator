//! What `alligator allow` has issued: a list next to the root file (`<root file>.allowed`,
//! SPEC 11.3) with caller, service, expiry and revocation ID of each token, never the token
//! itself. `alligator deny` needs it: a renewed token is no longer in the project, but a copy of
//! it stays valid until it is revoked (PLANUNG SA6). It belongs to the root, like the revocations
//! next to it: only with the root can a token be revoked.

use std::path::{Path, PathBuf};

use alligator::authorizer::token_ref;
use alligator::cbor::{Value, decode_sequence, decode_value};
use alligator::issue::{inspect_token, revocation_log_path, token_expiry};
use alligator::node::{held_dir, load_held, load_held_from, load_held_root, write_atomic};
use alligator::peers::peer_entry;
use alligator::revocations::{Revocation, parse_revocation_payload};
use serde_json::{Value as J, json};

use crate::i18n::{R, fail, text};
use crate::{from_hex, p, to_hex};

/// A token: its revocation ID (block 0) and its expiry in seconds.
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct Issued {
    pub id: Vec<u8>,
    pub expires: i64,
}

/// What was issued so that `caller` may call `service`.
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct Pair {
    pub caller: String,
    pub service: String,
    /// The entry under `peers` in the caller's `node.json`, if `allow` wrote it: several for a
    /// service with several instances (PLANUNG SA5).
    pub peers: Option<Vec<String>>,
    /// Oldest first.
    pub tokens: Vec<Issued>,
}

pub fn allowed_path(root_file: &Path) -> PathBuf {
    let mut p = root_file.as_os_str().to_owned();
    p.push(".allowed");
    p.into()
}

/// Reads the list; empty if there is none yet.
pub fn read_allowed(root_file: &Path) -> R<Vec<Pair>> {
    let file = allowed_path(root_file);
    let t = match std::fs::read_to_string(&file) {
        Ok(t) => t,
        Err(e) if e.kind() == std::io::ErrorKind::NotFound => return Ok(Vec::new()),
        Err(e) => return Err(text(format!("{}: {e}", file.display()))),
    };
    parse_allowed(&t).ok_or_else(|| fail("newFileInvalid", p!("path" => file.display())))
}

/// One peer ID or ticket, or a list of them (`peers` in `node.json` and `net.json`).
pub(crate) fn entries(v: &J) -> Option<Vec<String>> {
    match v {
        J::String(s) => Some(vec![s.clone()]),
        J::Array(l) if !l.is_empty() => l.iter().map(|x| Some(x.as_str()?.into())).collect(),
        _ => None,
    }
}

fn parse_allowed(t: &str) -> Option<Vec<Pair>> {
    let j: J = serde_json::from_str(t).ok()?;
    if j.get("v")? != 1 {
        return None;
    }
    let token = |t: &J| {
        Some(Issued {
            id: from_hex(t.get("revocationId")?.as_str()?).filter(|id| id.len() == 64)?,
            expires: t.get("expires")?.as_i64()?,
        })
    };
    (j.get("pairs")?.as_array()?.iter())
        .map(|x| {
            Some(Pair {
                caller: x.get("caller")?.as_str()?.into(),
                service: x.get("service")?.as_str()?.into(),
                peers: match x.get("peers") {
                    None => None,
                    Some(p) => Some(entries(p)?),
                },
                tokens: (x.get("tokens")?.as_array()?.iter())
                    .map(token)
                    .collect::<Option<_>>()?,
            })
        })
        .collect()
}

/// Writes the list without what nobody needs any more: of the expired tokens only the newest of
/// a pair stays, and none that was revoked.
pub fn write_allowed(root_file: &Path, list: &[Pair], revoked: &[SignedEntry], now: i64) -> R<()> {
    let mut pairs = Vec::new();
    for x in list {
        let last = x.tokens.last().map(|t| t.id.clone());
        let keep = |t: &&Issued| {
            t.expires > now || (last.as_ref() == Some(&t.id) && !is_revoked(revoked, &t.id))
        };
        let tokens: Vec<J> = (x.tokens.iter().filter(keep))
            .map(|t| json!({"expires": t.expires, "revocationId": to_hex(&t.id)}))
            .collect();
        if tokens.is_empty() {
            continue;
        }
        let mut o = json!({"caller": x.caller, "service": x.service, "tokens": tokens});
        if let Some(p) = &x.peers {
            o["peers"] = peer_entry(p);
        }
        pairs.push(o);
    }
    let t = serde_json::to_string_pretty(&json!({"v": 1, "pairs": pairs})).map_err(text)?;
    write_atomic(&allowed_path(root_file), format!("{t}\n").as_bytes()).map_err(text)
}

pub fn find_pair<'a>(list: &'a [Pair], caller: &str, service: &str) -> Option<&'a Pair> {
    (list.iter()).find(|x| x.caller == caller && x.service == service)
}

/// The entry of a pair, added if it is missing.
pub fn pair_mut<'a>(list: &'a mut Vec<Pair>, caller: &str, service: &str) -> &'a mut Pair {
    let found = (list.iter()).position(|x| x.caller == caller && x.service == service);
    let i = found.unwrap_or_else(|| {
        list.push(Pair {
            caller: caller.into(),
            service: service.into(),
            peers: None,
            tokens: Vec::new(),
        });
        list.len() - 1
    });
    &mut list[i]
}

/// Notes a token, once.
pub fn note_token(x: &mut Pair, t: Issued) {
    if !x.tokens.iter().any(|o| o.id == t.id) {
        x.tokens.push(t);
    }
}

/// An entry of `<root file>.revocations`: its content and the signed bytes (a `.rev` file).
#[derive(Clone, Debug)]
pub struct SignedEntry {
    pub what: Revocation,
    pub bytes: Vec<u8>,
}

pub fn is_revoked(list: &[SignedEntry], id: &[u8]) -> bool {
    list.iter().any(|e| e.what.revocation_id == id)
}

/// All revocations signed with this root (SPEC 11.3). The signatures are not checked here:
/// `revoke_logged` checks them before it signs, a node before it takes them.
pub fn read_signed(root_file: &Path) -> R<Vec<SignedEntry>> {
    let file = revocation_log_path(root_file);
    let raw = match std::fs::read(&file) {
        Ok(b) => b,
        Err(e) if e.kind() == std::io::ErrorKind::NotFound => return Ok(Vec::new()),
        Err(e) => return Err(text(format!("{}: {e}", file.display()))),
    };
    let entry = |v: &Value| -> Option<SignedEntry> {
        let Value::Bytes(bytes) = v else { return None };
        // COSE_Sign1 and COSE_Sign: [protected, unprotected, payload, signatures]
        let Ok(Value::Array(a)) = decode_value(bytes) else {
            return None;
        };
        let Some(Value::Bytes(payload)) = a.get(2) else {
            return None;
        };
        Some(SignedEntry {
            what: parse_revocation_payload(payload)?,
            bytes: bytes.clone(),
        })
    };
    decode_sequence(&raw)
        .ok()
        .and_then(|list| list.iter().map(entry).collect())
        .ok_or_else(|| fail("newFileInvalid", p!("path" => file.display())))
}

/// A token in `held/` of a service.
pub struct Held {
    /// Name of its file.
    pub file: String,
    /// The service it is for, if `alligator allow` issued it with one of the given roots.
    pub service: Option<String>,
    /// The one of the given roots that issued it: only this one can revoke it.
    pub root: Option<Vec<u8>>,
    pub token: Issued,
}

/// The tokens in `held/` next to a `node.json`. Those of other roots, from invitations and put
/// there by hand have no `service`.
pub fn held_tokens(node_json: &Path, roots: &[Vec<u8>]) -> Vec<Held> {
    let dir = held_dir(node_json);
    if !dir.is_dir() {
        return Vec::new();
    }
    let read = |t: &alligator::authorizer::TokenBundle| {
        let r = token_ref(&t.token);
        let found = (roots.iter()).find_map(|r| Some((r, inspect_token(&t.token, r).ok()?)));
        let (root, info) = found.map(|(r, i)| (r.clone(), i)).unzip();
        // bound to a peer (`.from`) and not from an invitation (`.root`)
        let bound = load_held_from(node_json, &r).is_some();
        let service = (info.as_ref())
            .filter(|i| i.blocks.len() == 1 && bound && load_held_root(node_json, &r).is_none())
            .and_then(|i| service_of(&i.blocks[0].code));
        Held {
            file: to_hex(&r),
            service,
            root,
            token: Issued {
                id: (info.as_ref())
                    .and_then(|i| i.blocks.first())
                    .map(|b| b.revocation_id.clone())
                    .unwrap_or_default(),
                expires: info.as_ref().and_then(token_expiry).unwrap_or_default(),
            },
        }
    };
    load_held(&dir)
        .unwrap_or_default()
        .iter()
        .map(read)
        .collect()
}

/// The service whose methods a block allows, if it allows nothing else: `right_prefix("x.")`
/// besides the holder and the expiry, as `allow` issues it.
fn service_of(code: &str) -> Option<String> {
    let rest: Vec<&str> = (code.lines().map(str::trim))
        .filter(|l| !l.is_empty() && !l.starts_with("holder(") && !l.starts_with("check if time("))
        .collect();
    let [one] = rest.as_slice() else { return None };
    let name = (one.trim_end_matches(';').strip_prefix("right_prefix(\""))?.strip_suffix(".\")")?;
    let plain = |c: char| c.is_ascii_alphanumeric() || c == '-' || c == '_';
    (!name.is_empty() && name.chars().all(plain)).then(|| name.to_string())
}

/// Deletes a token in `held/` with its companion file.
pub fn remove_held_file(node_json: &Path, file: &str) -> R<()> {
    for ext in [".from", ""] {
        let f = held_dir(node_json).join(format!("{file}{ext}"));
        match std::fs::remove_file(&f) {
            Err(e) if e.kind() != std::io::ErrorKind::NotFound => {
                return Err(text(format!("{}: {e}", f.display())));
            }
            _ => {}
        }
    }
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn only_a_token_of_allow_names_a_service() {
        let holder = "holder(hex:ed01);\n";
        let end = "check if time($t), $t < 2027-03-23T00:00:00Z;";
        let of = |right: &str| service_of(&format!("{holder}{right}{end}"));
        assert_eq!(of("right_prefix(\"splat.\");\n").as_deref(), Some("splat"));
        for other in [
            "",
            "right(\"splat.hello\");\n",
            "right_prefix(\"\");\n",
            "right_prefix(\"splat\");\n",
            "right_prefix(\"splat.x.\");\n",
            "right_prefix(\"splat.\");\ngroup(\"users\");\n",
            "right_prefix(\"splat.\");\nright_prefix(\"images.\");\n",
        ] {
            assert_eq!(of(other), None, "{other}");
        }
    }

    #[test]
    fn the_list_forgets_what_nobody_needs() {
        let dir = std::env::temp_dir().join(format!("al-allowed-{}", std::process::id()));
        std::fs::create_dir_all(&dir).unwrap();
        let root = dir.join("x.root");
        assert_eq!(read_allowed(&root).unwrap(), []);
        let t = |n: u8, expires| Issued {
            id: vec![n; 64],
            expires,
        };
        let pair = |caller: &str, peers: Option<&str>, tokens| Pair {
            caller: caller.into(),
            service: "splat".into(),
            peers: peers.map(|p| p.split(' ').map(str::to_string).collect()),
            tokens,
        };
        let revoked = SignedEntry {
            what: Revocation {
                root_id: vec![],
                seq: 1,
                revocation_id: vec![4; 64],
                until: 90,
            },
            bytes: vec![],
        };
        let mut list = vec![
            pair("a", Some("alg1x"), vec![t(1, 90), t(2, 200)]),
            pair("b", None, vec![t(3, 90)]),
            pair("c", None, vec![t(4, 90)]),
        ];
        note_token(pair_mut(&mut list, "a", "splat"), t(2, 200));
        write_allowed(&root, &list, &[revoked], 100).unwrap();
        let want = [
            pair("a", Some("alg1x"), vec![t(2, 200)]),
            pair("b", None, vec![t(3, 90)]),
        ];
        assert_eq!(read_allowed(&root).unwrap(), want);
        std::fs::write(allowed_path(&root), "{\"v\": 2}").unwrap();
        assert!(read_allowed(&root).is_err());
        std::fs::remove_dir_all(&dir).unwrap();
    }
}
