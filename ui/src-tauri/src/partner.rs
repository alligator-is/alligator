//! Mandates for partners in the app (SPEC 8.13, PLANUNG DK32), like `alligator partner`: a partner issues tokens
//! for its own people, within a scope and until a day. The list of what was issued lies next to the root file.

use std::io::Write;
use std::path::{Path, PathBuf};

use alligator::authorizer::{BundleMandate, MAX_BUNDLE_MANDATES};
use alligator::config::RootScope;
use alligator::issue::{
    Grant, MandateState, Root, issued_mandates, longest_token, mandate_state, outside_mandates,
    revoke_partner, sign_mandate_logged,
};
use alligator::mandate::{
    MAX_PARTNER_TOKEN_DAYS, Mandate, MandateGrant, mandate_holds, mandate_text, parse_mandate_text,
    verify_mandate,
};
use alligator::roots::{root_id_profile, root_id_text};
use serde_json::{Value as J, json};

use crate::admin::{AppError, app_error};
use crate::signing::{
    Keys, id_path, io_error, log_error, now_ms, read_root_id, sign_error, text_or_file, unlocked,
    write_rev,
};

const DAY: i64 = 86_400;

fn state_name(s: MandateState) -> &'static str {
    match s {
        MandateState::Revoked => "revoked",
        MandateState::Over => "over",
        MandateState::Later => "later",
        MandateState::Renew => "renew",
        MandateState::Holds => "holds",
    }
}

fn mandate_json(m: &Mandate, state: MandateState) -> J {
    json!({
        "issuer": root_id_text(&m.issuer),
        "partner": root_id_text(&m.partner),
        "prefixes": m.scope.prefixes,
        "groups": m.scope.groups,
        "maxDays": m.scope.max_days.unwrap_or(MAX_PARTNER_TOKEN_DAYS),
        "fromMs": m.from * 1000,
        "untilMs": m.until * 1000,
        "state": state_name(state),
    })
}

/// What the root of this file has issued, oldest first. Needs no passphrase.
pub fn partner_list(root: &str) -> Result<String, AppError> {
    let path = PathBuf::from(root.trim());
    let id = read_root_id(&id_path(&path).display().to_string())?;
    let list = issued_mandates(&id, &path, now_ms() / 1000).map_err(|e| log_error(e, &path))?;
    Ok(J::Array(list.iter().map(|(m, s)| mandate_json(m, *s)).collect()).to_string())
}

/// What the UI gives for a new mandate.
#[derive(Clone, Debug, serde::Deserialize)]
pub struct PartnerInput {
    pub root: String,
    /// Root ID of the partner, or a file with it.
    pub partner: String,
    #[serde(default)]
    pub prefixes: Vec<String>,
    #[serde(default)]
    pub groups: Vec<String>,
    /// How long the mandate holds.
    pub days: u32,
    /// How long each token of the partner holds at most.
    #[serde(rename = "maxDays")]
    pub max_days: u16,
}

/// What the dialog of the system shows before a mandate is signed: what, for how long and to whom.
/// A file is read here once: `i` then holds the root ID itself, so that what was shown gets signed.
pub fn allow_text(i: &mut PartnerInput) -> Result<String, AppError> {
    let partner = root_id_text(&read_root_id(&i.partner)?);
    i.partner.clone_from(&partner);
    let mut what: Vec<String> = i.prefixes.iter().map(|p| format!("{p}*")).collect();
    what.extend(i.groups.iter().cloned());
    Ok(format!("{} · {} d · {partner}", what.join(", "), i.days))
}

/// The day of a time in seconds, for a file name: `2027-03-29`.
fn day_text(secs: i64) -> String {
    let z = secs.div_euclid(DAY) + 719_468;
    let era = z.div_euclid(146_097);
    let doe = z.rem_euclid(146_097);
    let yoe = (doe - doe / 1460 + doe / 36_524 - doe / 146_096) / 365;
    let doy = doe - (365 * yoe + yoe / 4 - yoe / 100);
    let mp = (5 * doy + 2) / 153;
    let (d, m) = (
        doy - (153 * mp + 2) / 5 + 1,
        if mp < 10 { mp + 3 } else { mp - 9 },
    );
    format!("{}-{m:02}-{d:02}", yoe + era * 400 + i64::from(m <= 2))
}

/// Writes `partner-<day>.mandate` next to the root file; an existing one stays, the new one gets a number.
fn write_mandate(root_file: &Path, until: i64, text: &str) -> Result<PathBuf, AppError> {
    let dir = root_file.parent().unwrap_or(Path::new("."));
    let day = day_text(until);
    let mut n = 1;
    loop {
        let more = if n == 1 {
            String::new()
        } else {
            format!("-{n}")
        };
        let file = dir.join(format!("partner-{day}{more}.mandate"));
        match std::fs::File::create_new(&file) {
            Ok(mut f) => {
                writeln!(f, "{text}").map_err(|e| io_error(&file, e))?;
                return Ok(file);
            }
            Err(e) if e.kind() == std::io::ErrorKind::AlreadyExists && n < 100 => n += 1,
            Err(e) => return Err(io_error(&file, e)),
        }
    }
}

/// Lets a partner issue tokens (`alligator partner allow`): signs a mandate and writes it into a file for it.
pub fn partner_allow(keys: &Keys, input: &PartnerInput) -> Result<String, AppError> {
    let partner = read_root_id(&input.partner)?;
    let root = unlocked(keys, &input.root)?;
    if partner == root.root_id {
        return Err(app_error("partnerSelf", &[]));
    }
    if root_id_profile(&partner) != root_id_profile(&root.root_id) {
        return Err(app_error("partnerProfile", &[]));
    }
    let now = now_ms() / 1000;
    let grant = MandateGrant {
        partner,
        scope: RootScope {
            prefixes: input.prefixes.clone(),
            groups: input.groups.clone(),
            max_days: Some(input.max_days),
        },
        from: now as u64,
        until: (now + i64::from(input.days) * DAY) as u64,
    };
    let path = PathBuf::from(input.root.trim());
    let (m, mandate) = sign_mandate_logged(&root, &path, &grant, now).map_err(sign_error)?;
    let text = mandate_text(&BundleMandate {
        mandate,
        issuer_pq_key: root.mldsa.as_ref().map(|k| k.public_key.clone()),
    });
    let out = write_mandate(&path, m.until as i64, &text)?;
    let mut j = mandate_json(&m, mandate_state(&m, now));
    j["out"] = json!(out.display().to_string());
    j["text"] = json!(text);
    Ok(j.to_string())
}

/// Takes everything back from a partner (`alligator partner revoke`): revokes all its mandates. Returns one
/// revocation file each, for the nodes.
pub fn partner_revoke(keys: &Keys, root_path: &str, partner: &str) -> Result<String, AppError> {
    let partner = read_root_id(partner)?;
    let root = unlocked(keys, root_path)?;
    let path = PathBuf::from(root_path.trim());
    let list = revoke_partner(&root, &path, &partner, None, now_ms() / 1000)
        .map_err(|e| log_error(e, &path))?
        .ok_or_else(|| app_error("partnerUnknown", &[]))?;
    if list.is_empty() {
        return Err(app_error("alreadyRevoked", &[]));
    }
    let files: Vec<String> = (list.iter())
        .map(|r| {
            Ok(write_rev(&path, r.seq, &r.entry, &None)?
                .display()
                .to_string())
        })
        .collect::<Result<_, AppError>>()?;
    Ok(json!({ "files": files }).to_string())
}

fn read_mandate_input(s: &str) -> Result<(Mandate, BundleMandate), AppError> {
    let bad = || app_error("mandateInvalid", &[]);
    let b = parse_mandate_text(&text_or_file(s)?).ok_or_else(bad)?;
    let m = verify_mandate(&b.mandate, b.issuer_pq_key.as_deref()).ok_or_else(bad)?;
    Ok((m, b))
}

/// Checks and shows a mandate, as text or a file (`alligator partner show`).
pub fn mandate_inspect(mandate: &str) -> Result<String, AppError> {
    let (m, _) = read_mandate_input(mandate)?;
    Ok(mandate_json(&m, mandate_state(&m, now_ms() / 1000)).to_string())
}

/// The mandates that come along with a token; `null` for a broken one.
pub(crate) fn bundle_json(list: &[BundleMandate]) -> Vec<J> {
    let one = |b: &BundleMandate| {
        let m = verify_mandate(&b.mandate, b.issuer_pq_key.as_deref())?;
        Some(mandate_json(&m, mandate_state(&m, now_ms() / 1000)))
    };
    list.iter().map(|b| one(b).unwrap_or(J::Null)).collect()
}

/// The mandates for a new token of this root. What no node would take is refused here already (PLANUNG DK29).
pub(crate) fn mandates_for(
    root: &Root,
    grant: &Grant,
    given: &[String],
) -> Result<Vec<BundleMandate>, AppError> {
    let now = now_ms() / 1000;
    let max = MAX_BUNDLE_MANDATES;
    if given.len() > max {
        return Err(app_error("mandateTooMany", &[("max", &max.to_string())]));
    }
    let mut known = Vec::new();
    let mut out = Vec::new();
    for s in given {
        let (m, b) = read_mandate_input(s)?;
        if m.partner != root.root_id {
            return Err(app_error("mandateOtherPartner", &[]));
        }
        if !mandate_holds(&m, now) {
            return Err(app_error("mandateNotNow", &[]));
        }
        known.push(m);
        out.push(b);
    }
    if let Some(longest) = longest_token(&known, now) {
        if let Some(name) = outside_mandates(grant, &known) {
            return Err(app_error("mandateOutside", &[("name", name)]));
        }
        if grant.expires.is_none_or(|e| e > now + longest) {
            let days = (longest / DAY).to_string();
            return Err(app_error("mandateMaxDays", &[("days", &days)]));
        }
    }
    Ok(out)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn days_of_file_names() {
        for (secs, day) in [
            (0, "1970-01-01"),
            (951_782_400, "2000-02-29"),
            (1_806_278_399, "2027-03-28"),
            (1_806_278_400, "2027-03-29"),
            (4_107_542_400, "2100-03-01"),
        ] {
            assert_eq!(day_text(secs), day);
        }
    }
}
