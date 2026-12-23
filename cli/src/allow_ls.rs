//! `alligator allow ls [service]`: who may call whom in the networks of a project (PLANUNG
//! SA7). It reads files only, without a running node and without a passphrase: the list next to
//! the root (`allow_log`), the tokens in `held/`, the revocations of the root and the
//! `access.datalog` of each service.

use std::collections::BTreeMap;
use std::path::Path;

use alligator::config::{AccessFact, NodeConfigFile, parse_access};
use alligator::roots::parse_root_id_text;

use crate::allow::{find_network, root_file_of, settings, shown};
use crate::allow_log::{Issued, held_tokens, is_revoked, read_allowed, read_signed};
use crate::args::{Args, one};
use crate::i18n::{Lang, R, error_text, fail, msg};
use crate::new::{Network, folders, need_project, networks};
use crate::time::iso_s;
use crate::{Io, p};

const DAY: i64 = 86_400;
/// From this many days before its end on, the list says how long a token still counts.
const SOON: i64 = 14;

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
enum State {
    Until(i64),
    /// Ends in so many days, the last one included.
    Soon(i64),
    Expired,
    Revoked,
}

fn state_of(expires: i64, revoked: bool, now: i64) -> State {
    match expires - now {
        left if left <= 0 => State::Expired,
        _ if revoked => State::Revoked,
        left if left < SOON * DAY => State::Soon((left + DAY - 1) / DAY),
        _ => State::Until(expires),
    }
}

/// A date for people: `23.03.2027` in German, `2027-03-23` in English (UTC).
fn day(lang: Lang, secs: i64) -> String {
    let iso = iso_s(secs * 1000);
    match lang {
        Lang::De => format!("{}.{}.{}", &iso[8..10], &iso[5..7], &iso[..4]),
        Lang::En => iso[..10].to_string(),
    }
}

fn state_text(lang: Lang, s: State) -> String {
    let n = |n: i64| p!("n" => n);
    match s {
        State::Until(t) => msg(lang, "allowLsUntil", &p!("date" => day(lang, t))),
        State::Soon(1) => msg(lang, "allowLsLastDay", &p!()),
        State::Soon(d) => msg(lang, "allowLsSoon", &n(d)),
        State::Expired => msg(lang, "allowLsExpired", &p!()),
        State::Revoked => msg(lang, "allowLsRevoked", &p!()),
    }
}

/// What `access.datalog` allows, one line per group: its methods and prefixes (`x.*`).
fn groups_of(facts: &[AccessFact]) -> BTreeMap<&str, Vec<String>> {
    let mut m: BTreeMap<&str, Vec<String>> = BTreeMap::new();
    for f in facts {
        let what = match f.kind {
            "group_prefix" => format!("{}*", f.value),
            _ => f.value.clone(),
        };
        m.entry(&f.group).or_default().push(what);
    }
    m
}

/// The lines for the `access.datalog` of a service. A file that cannot be read is named, its
/// content not guessed.
fn access_lines(io: &Io, project: &Path, node_json: &Path, c: &NodeConfigFile) -> Vec<String> {
    let Some(rel) = &c.access else {
        return vec![msg(io.lang, "allowLsNoAccess", &p!())];
    };
    let file = node_json.parent().unwrap_or(Path::new(".")).join(rel);
    let facts = (std::fs::read_to_string(&file).map_err(|e| e.to_string()))
        .and_then(|t| parse_access(&t).map_err(|e| e.to_string()));
    match facts {
        Err(e) => vec![msg(
            io.lang,
            "allowLsUnreadable",
            &p!("path" => shown(project, &file), "text" => e),
        )],
        Ok(f) if f.is_empty() => vec![msg(io.lang, "allowLsNoAccess", &p!())],
        Ok(f) => (groups_of(&f).iter())
            .map(|(g, what)| {
                let what = what.join(" ");
                msg(io.lang, "allowLsGroup", &p!("group" => g, "what" => what))
            })
            .collect(),
    }
}

/// The columns of the list, each but the last as wide as its longest entry.
fn aligned(rows: &[Vec<String>], indent: &str) -> Vec<String> {
    let width = |i: usize| rows.iter().map(|r| r[i].chars().count()).max().unwrap_or(0);
    let line = |r: &Vec<String>| {
        let (last, first) = r.split_last().expect("a column");
        let cells: String = (first.iter().enumerate())
            .map(|(i, c)| format!("{c:<w$}   ", w = width(i)))
            .collect();
        format!("{indent}{cells}{last}")
    };
    rows.iter().map(line).collect()
}

/// What the list of one network found: if anything of it can be shown or renewed.
struct Seen {
    named: bool,
    renew: bool,
    guest: Option<String>,
}

fn list_network(
    net: &Network,
    only: Option<&str>,
    a: &Args,
    io: &mut Io,
) -> R<(Vec<String>, Seen)> {
    let project = need_project(io)?;
    let lang = io.lang;
    let now = io.now_ms() / 1000;
    let wanted = |names: [&str; 2]| only.is_none_or(|o| names.contains(&o));
    let services: Vec<String> = (folders(&net.dir).into_iter())
        .filter(|s| net.dir.join(s).join("node.json").is_file())
        .collect();
    let roots: Vec<Vec<u8>> = (net.roots.iter())
        .filter_map(|r| parse_root_id_text(r))
        .collect();

    // the newest token of each pair: the list next to the root, then what is only in held/
    let mut pairs: BTreeMap<(String, String), Issued> = BTreeMap::new();
    let (mut signed, mut notes) = (Vec::new(), Vec::new());
    let file = root_file_of(a, io, &project, net)?;
    let known = read_allowed(&file).and_then(|l| Ok((l, read_signed(&file)?)));
    let mut ids = Vec::new();
    match known {
        Ok((list, revoked)) => {
            signed = revoked;
            for x in list {
                ids.extend(x.tokens.iter().map(|t| t.id.clone()));
                if let Some(t) = x.tokens.last() {
                    pairs.insert((x.caller, x.service), t.clone());
                }
            }
        }
        Err(e) => notes.push(error_text(lang, &e)),
    }
    let mut others = Vec::new();
    for caller in &services {
        let path = net.dir.join(caller).join("node.json");
        let mut n = 0;
        for t in held_tokens(&path, &roots) {
            match t.service {
                Some(s) if !ids.contains(&t.token.id) => {
                    pairs.insert((caller.clone(), s), t.token);
                }
                Some(_) => {}
                None => n += 1,
            }
        }
        if n > 0 && wanted([caller, caller]) {
            let dir = shown(&project, &path.with_file_name("held"));
            let p = p!("caller" => caller, "n" => n, "dir" => dir);
            others.push(msg(lang, "allowLsOthers", &p));
        }
    }

    let mut seen = Seen {
        named: only.is_none_or(|o| services.iter().any(|s| s == o)),
        renew: false,
        guest: None,
    };
    let mut rows = Vec::new();
    for ((caller, service), t) in &pairs {
        if !wanted([caller, service]) {
            continue;
        }
        let s = state_of(t.expires, is_revoked(&signed, &t.id), now);
        seen.named = true;
        seen.renew |= matches!(s, State::Soon(_) | State::Expired);
        rows.push(vec![
            format!("{caller} → {service}"),
            msg(lang, "allowLsAll", &p!()),
            state_text(lang, s),
        ]);
    }

    let mut out = vec![msg(lang, "allowLsNetwork", &p!("network" => net.name))];
    if rows.is_empty() {
        out.push(msg(lang, "allowLsNone", &p!()));
    }
    out.extend(aligned(&rows, "  "));
    out.extend(others.iter().map(|l| format!("  {l}")));
    out.extend(notes.iter().map(|l| format!("  {l}")));
    let mut groups = Vec::new();
    for s in services.iter().filter(|s| wanted([s, s])) {
        let path = net.dir.join(s).join("node.json");
        let lines = match settings(net, s) {
            Ok(x) => {
                if x.config.invite.is_some() {
                    seen.guest = Some(shown(&project, &net.dir.join(s)));
                }
                access_lines(io, &project, &path, &x.config)
            }
            Err(e) => vec![error_text(lang, &e)],
        };
        groups.extend(lines.into_iter().map(|l| vec![s.clone(), l]));
    }
    if !groups.is_empty() {
        out.push(msg(lang, "allowLsGroups", &p!()));
        out.extend(aligned(&groups, "    "));
    }
    Ok((out, seen))
}

/// `allow ls [service]` and `allow` without names.
pub fn allow_ls(a: &Args, io: &mut Io) -> R<()> {
    let only = match a.positional.get(1..).unwrap_or_default() {
        [] => None,
        [one] => Some(one.as_str()),
        _ => return Err(fail("allowLsWhat", p!())),
    };
    let nets = networks(&need_project(io)?)?;
    let chosen: Vec<&Network> = match one(a, "network")? {
        Some(n) => vec![find_network(&nets, &n)?],
        None => nets.iter().collect(),
    };
    let mut lists = Vec::new();
    for net in chosen {
        lists.push(list_network(net, only, a, io)?);
    }
    if let Some(name) = only {
        lists.retain(|(_, seen)| seen.named);
        if lists.is_empty() {
            return Err(fail("allowLsUnknown", p!("name" => name)));
        }
    }
    let (mut renew, mut guest) = (false, None);
    for (i, (lines, seen)) in lists.into_iter().enumerate() {
        if i > 0 {
            io.out("");
        }
        lines.iter().for_each(|l| io.out(l));
        renew |= seen.renew;
        guest = guest.or(seen.guest);
    }
    io.out("");
    if renew {
        io.out(&msg(io.lang, "allowLsRenew", &p!()));
    }
    if let Some(dir) = guest {
        io.out(&msg(io.lang, "allowLsInvites", &p!("dir" => dir)));
    }
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn how_long_a_token_counts() {
        let now = 1_000_000;
        for (left, revoked, want) in [
            (90 * DAY, false, State::Until(now + 90 * DAY)),
            (SOON * DAY, false, State::Until(now + SOON * DAY)),
            (SOON * DAY - 1, false, State::Soon(SOON)),
            (5 * DAY, false, State::Soon(5)),
            (4 * DAY + 1, false, State::Soon(5)),
            (1, false, State::Soon(1)),
            (0, false, State::Expired),
            (90 * DAY, true, State::Revoked),
            // whether it was revoked no longer matters
            (-1, true, State::Expired),
        ] {
            assert_eq!(state_of(now + left, revoked, now), want, "{left}");
        }
    }

    #[test]
    fn dates_and_groups() {
        assert_eq!(day(Lang::De, 1_805_932_800), "25.03.2027");
        assert_eq!(day(Lang::En, 1_805_932_800), "2027-03-25");
        let t = "// x\ngroup_right(\"b\", \"m\");\ngroup_prefix(\"a\", \"splat.\");\ngroup_prefix(\"b\", \"\");";
        let facts = parse_access(t).unwrap();
        let got: Vec<String> = (groups_of(&facts).iter())
            .map(|(g, w)| format!("{g}: {}", w.join(" ")))
            .collect();
        assert_eq!(got, ["a: splat.*", "b: m *"]);
    }
}
