//! `alligator partner …` (SPEC 8.13, PLANUNG DK): lets a partner issue tokens for its own people, within a
//! scope and until a day. The partner sends its root ID and gets a file with the mandate; it names that
//! file when it issues a token (`token issue --mandate`).

use std::path::Path;

use alligator::authorizer::BundleMandate;
use alligator::config::RootScope;
use alligator::forward::FORWARD_OPEN;
use alligator::issue::{
    MandateState, Root, issued_mandates, mandate_state, revoke_partner, sign_mandate_logged,
};
use alligator::mandate::{
    MAX_MANDATE_DAYS, MAX_PARTNER_TOKEN_DAYS, Mandate, MandateGrant, mandate_holds, mandate_text,
    parse_mandate_text, read_mandate, verify_mandate,
};
use alligator::roots::{parse_root_id_text, root_id_profile, root_id_text};
use alligator::text::trim_text;

use crate::args::{Args, many, one};
use crate::i18n::{R, fail, msg, text};
use crate::roots::{
    fmt_date, iss, log_fail, node_folders, open_root, root_path, store_in_nodes, write_revocation,
};
use crate::{Io, p, write_new};

const DAY: i64 = 86_400;
/// How long a mandate holds without `--days`.
const DEFAULT_DAYS: u64 = 90;
/// A token takes at most this many along, and a node keeps no more of one partner.
const MAX_AT_ONCE: usize = alligator::authorizer::MAX_BUNDLE_MANDATES;

/// A root ID as text or a file with one (`<root file>.id`). What is a root ID already is none of a file:
/// nobody can put one of that name here to give another partner the mandate (PLANUNG DK43).
fn partner_arg(a: &Args, io: &Io, usage: &'static str) -> R<Vec<u8>> {
    let v = (a.positional.first()).ok_or_else(|| fail(usage, p!()))?;
    if let Some(id) = parse_root_id_text(trim_text(v)) {
        return Ok(id);
    }
    let file = io.path(v);
    let s = if file.is_file() {
        std::fs::read_to_string(&file).map_err(text)?
    } else {
        v.clone()
    };
    parse_root_id_text(trim_text(&s)).ok_or_else(|| fail("partnerRootId", p!("what" => v)))
}

fn days_arg(a: &Args, name: &str, default: u64, max: u64) -> R<u64> {
    let Some(v) = one(a, name)? else {
        return Ok(default);
    };
    (v.parse().ok().filter(|d| (1..=max).contains(d)))
        .ok_or_else(|| fail("partnerDays", p!("option" => name, "max" => max)))
}

/// `shop.`, `org:partner`; what a mandate allows, on one line.
fn scope_text(io: &Io, s: &RootScope) -> String {
    let named = |key: &str, l: &[String]| {
        (!l.is_empty()).then(|| msg(io.lang, key, &p!("names" => l.join(", "))))
    };
    let parts = [
        named("partnerPrefixes", &s.prefixes),
        named("partnerGroups", &s.groups),
    ];
    parts.into_iter().flatten().collect::<Vec<_>>().join("; ")
}

fn max_days(m: &Mandate) -> i64 {
    m.scope.max_days.unwrap_or(MAX_PARTNER_TOKEN_DAYS).into()
}

/// `partner allow <root-id>`: signs a mandate and writes it into a file for the partner.
fn partner_allow(a: &Args, io: &mut Io) -> R<()> {
    let partner = partner_arg(a, io, "usagePartnerAllow")?;
    let scope = RootScope {
        prefixes: many(a, "prefix"),
        groups: many(a, "group"),
        max_days: Some(days_arg(
            a,
            "max-days",
            MAX_PARTNER_TOKEN_DAYS.into(),
            MAX_PARTNER_TOKEN_DAYS.into(),
        )? as u16),
    };
    if scope.prefixes.is_empty() && scope.groups.is_empty() {
        return Err(fail("partnerScope", p!()));
    }
    let refused = |p: &&String| p.is_empty() || *p == "admin" || p.starts_with("admin.");
    if let Some(p) = scope.prefixes.iter().find(refused) {
        return Err(fail("partnerNever", p!("prefix" => p)));
    }
    let days = days_arg(a, "days", DEFAULT_DAYS, MAX_MANDATE_DAYS)?;
    let now = io.now_ms() / 1000;
    let until = now + days as i64 * DAY;
    // one file per end: a renewed mandate does not take the place of the old one
    let day = fmt_date(io, Some(until));
    let out = one(a, "out")?.unwrap_or(format!("partner-{}.mandate", &day[..10]));
    if io.path(&out).exists() {
        return Err(fail("exists", p!("path" => io.path(&out).display())));
    }
    let (root, path) = open_root(a, io)?;
    if partner == root.root_id {
        return Err(fail("partnerSelf", p!()));
    }
    if root_id_profile(&partner) != root_id_profile(&root.root_id) {
        return Err(fail("partnerProfile", p!()));
    }
    let grant = MandateGrant {
        partner: partner.clone(),
        scope,
        from: now as u64,
        until: until as u64,
    };
    let (m, bytes) = sign_mandate_logged(&root, &path, &grant, now).map_err(|e| match e.code {
        "partner-revoked" => fail("partnerTakenBack", p!()),
        _ => iss(e),
    })?;
    let file = mandate_text(&BundleMandate {
        mandate: bytes,
        issuer_pq_key: root.mldsa.as_ref().map(|k| k.public_key.clone()),
    });
    write_new(&io.path(&out), format!("{file}\n").as_bytes(), false)?;
    io.err(&msg(
        io.lang,
        "partnerAllowed",
        &p!(
            "id" => root_id_text(&partner),
            "scope" => scope_text(io, &m.scope),
            "until" => day,
            "days" => max_days(&m),
            "path" => out
        ),
    ));
    warn_wide(io, &m.scope);
    let done = |s: MandateState| matches!(s, MandateState::Revoked | MandateState::Over);
    let list = issued_mandates(&root.root_id, &path, now).map_err(iss)?;
    let mine = (list
        .iter()
        .filter(|(x, s)| x.partner == partner && !done(*s)))
    .count();
    if mine > MAX_AT_ONCE {
        let t = msg(
            io.lang,
            "partnerTooMany",
            &p!("n" => mine, "max" => MAX_AT_ONCE),
        );
        io.err(&t);
    }
    Ok(())
}

/// Methods of the node itself are more than a service of the application: say so.
fn warn_wide(io: &mut Io, s: &RootScope) {
    for p in &s.prefixes {
        if FORWARD_OPEN.starts_with(p.as_str()) || p.starts_with("node.") {
            io.err(&msg(io.lang, "partnerNodeMethods", &p!("prefix" => p)));
        }
    }
}

/// Until when a mandate holds, and whether it is time for a new one.
fn state_text(io: &Io, m: &Mandate, state: MandateState) -> String {
    let (key, date) = match state {
        MandateState::Revoked => return msg(io.lang, "partnerRevoked", &p!()),
        MandateState::Over => ("partnerOver", m.until),
        MandateState::Later => ("partnerLater", m.from),
        MandateState::Renew => ("partnerRenew", m.until),
        MandateState::Holds => ("partnerHolds", m.until),
    };
    let date = fmt_date(io, Some(date as i64));
    msg(io.lang, key, &p!("date" => date))
}

/// `partner ls`: what this root has issued. Needs no passphrase.
fn partner_ls(a: &Args, io: &mut Io) -> R<()> {
    let path = root_path(a, io)?;
    let mut id_file = path.as_os_str().to_os_string();
    id_file.push(".id");
    let id = std::fs::read_to_string(&id_file)
        .map_err(|e| text(format!("{}: {e}", Path::new(&id_file).display())))?;
    let root_id = parse_root_id_text(trim_text(&id)).ok_or_else(|| text("invalid root ID"))?;
    let list = issued_mandates(&root_id, &path, io.now_ms() / 1000).map_err(iss)?;
    if list.is_empty() {
        io.err(&msg(io.lang, "partnerNone", &p!()));
    }
    for (m, state) in &list {
        io.out(&root_id_text(&m.partner));
        io.out(&format!("  {}", scope_text(io, &m.scope)));
        io.out(&format!("  {}", state_text(io, m, *state)));
    }
    Ok(())
}

/// Reads a file from `partner allow`: the mandate, checked against its issuer.
pub(crate) fn read_mandate_file(file: &str, io: &Io) -> R<(Mandate, BundleMandate)> {
    let bad = || fail("mandateInvalid", p!("path" => file));
    let s = std::fs::read_to_string(io.path(file)).map_err(|e| text(format!("{file}: {e}")))?;
    let b = parse_mandate_text(&s).ok_or_else(bad)?;
    let m = verify_mandate(&b.mandate, b.issuer_pq_key.as_deref()).ok_or_else(bad)?;
    Ok((m, b))
}

/// Lines about a mandate, for `partner show` and `token show`.
pub(crate) fn mandate_lines(m: &Mandate, io: &Io) -> Vec<String> {
    let state = state_text(io, m, mandate_state(m, io.now_ms() / 1000));
    let one = |key: &str, p: crate::i18n::Params| msg(io.lang, key, &p);
    vec![
        one("mandateIssuer", p!("id" => root_id_text(&m.issuer))),
        one("mandatePartner", p!("id" => root_id_text(&m.partner))),
        scope_text(io, &m.scope),
        one("mandateDays", p!("days" => max_days(m))),
        state,
    ]
}

/// The lines of the mandates that come along with a token; a broken one says so.
pub(crate) fn bundle_lines(list: &[BundleMandate], io: &Io) -> Vec<Vec<String>> {
    let one = |b: &BundleMandate| match read_mandate(&b.mandate) {
        Some(m) if verify_mandate(&b.mandate, b.issuer_pq_key.as_deref()).is_some() => {
            mandate_lines(&m, io)
        }
        _ => vec![msg(io.lang, "mandateBroken", &p!())],
    };
    list.iter().map(one).collect()
}

/// `partner show <file>`: what a mandate allows.
fn partner_show(a: &Args, io: &mut Io) -> R<()> {
    let file = (a.positional.first()).ok_or_else(|| fail("usagePartnerShow", p!()))?;
    let (m, _) = read_mandate_file(file, io)?;
    for line in mandate_lines(&m, io) {
        io.out(&line);
    }
    Ok(())
}

/// `partner revoke <root-id|file>`: ends everything this partner may do with one revocation, also mandates
/// that are not in the list and those of a copy of this root (PLANUNG DK34).
fn partner_revoke(a: &Args, io: &mut Io) -> R<()> {
    let what = (a.positional.first()).ok_or_else(|| fail("usagePartnerRevoke", p!()))?;
    let given = if parse_root_id_text(trim_text(what)).is_some() {
        None
    } else {
        read_mandate_file(what, io).ok().map(|(m, _)| m)
    };
    let partner = match &given {
        Some(m) => m.partner.clone(),
        None => partner_arg(a, io, "usagePartnerRevoke")?,
    };
    let (root, path) = open_root(a, io)?;
    if given.as_ref().is_some_and(|m| m.issuer != root.root_id) {
        return Err(fail("mandateOtherIssuer", p!()));
    }
    if partner == root.root_id {
        return Err(fail("partnerSelf", p!()));
    }
    let nodes = node_folders(a, io, &root.root_id)?;
    let done = revoke_partner(&root, &path, &partner, io.now_ms() / 1000)
        .map_err(|e| log_fail(e, &path))?;
    if done.is_none() && nodes.is_empty() {
        return Err(fail("alreadyRevoked", p!()));
    }
    if let Some(r) = done.as_ref().filter(|_| nodes.is_empty()) {
        write_revocation(io, None, r.seq, &r.entry, r.until)?;
    }
    store_in_nodes(io, &root, &path, &nodes)?;
    let n = done.map_or(0, |r| r.mandates);
    io.err(&msg(
        io.lang,
        "partnerEnded",
        &p!("id" => root_id_text(&partner), "n" => n),
    ));
    Ok(())
}

/// The mandates of `token issue --mandate <file>…`: each must be for this root and still hold.
pub(crate) fn mandates_arg(a: &Args, io: &mut Io, root: &Root) -> R<Vec<(Mandate, BundleMandate)>> {
    let files = many(a, "mandate");
    if files.len() > MAX_AT_ONCE {
        return Err(fail("mandateTooMany", p!("max" => MAX_AT_ONCE)));
    }
    let now = io.now_ms() / 1000;
    let mut out = Vec::new();
    for f in &files {
        let (m, b) = read_mandate_file(f, io)?;
        if m.partner != root.root_id {
            return Err(fail("mandateOtherPartner", p!("path" => f)));
        }
        let until = fmt_date(io, Some(m.until as i64));
        if !mandate_holds(&m, now) {
            return Err(fail("mandateNotNow", p!("path" => f, "until" => until)));
        }
        if mandate_state(&m, now) == MandateState::Renew {
            io.err(&msg(
                io.lang,
                "mandateEndsSoon",
                &p!("path" => f, "until" => until),
            ));
        }
        out.push((m, b));
    }
    Ok(out)
}

/// Commands under `partner`.
pub fn partner_command(cmd: &str) -> Option<fn(&Args, &mut Io) -> R<()>> {
    Some(match cmd {
        "allow" => partner_allow,
        "ls" => partner_ls,
        "show" => partner_show,
        "revoke" => partner_revoke,
        _ => return None,
    })
}
