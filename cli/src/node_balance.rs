//! `node call --balance` and `--candidates`: one call distributed over several nodes
//! (SPEC 12.5), the groups of the providers checked against the caller's roots (4e.6).

use alligator::cbor::Value;
use alligator::config::load_node_config;
use alligator::identity::{Profile, create_identity, peer_id_text};
use alligator::roots::{parse_root_id_text, root_id_text};
use alligator::rpc::close_rpc_gracefully;
use alligator::text::trim_text;

use crate::Io;
use crate::args::{Args, flag, many, one};
use crate::i18n::{R, fail, msg, text};
use crate::node::{CLOSE_WAIT, block_on, call_failed, parse_value, show};
use crate::node_stream::{Via, kind_of, run_method, stream_input, until_ctrl_c};
use crate::node_target::{
    Target, local_target, network_target, open_with, target, target_from_json,
};
use crate::p;

/// Targets for `node call --balance`: every `--node`, every `--target` file and `--peer …`;
/// without any the remembered one.
fn balance_targets(a: &Args, io: &Io) -> R<Vec<Target>> {
    let mut out = Vec::new();
    for node in many(a, "node") {
        out.push(local_target(node, a, io)?);
    }
    for f in many(a, "target") {
        let s = std::fs::read_to_string(io.path(&f)).map_err(|_| fail("noTarget", p!()))?;
        out.push(target_from_json(&s).ok_or_else(|| fail("noTarget", p!()))?);
    }
    if let Some(t) = network_target(a, io)? {
        out.push(t);
    }
    if out.is_empty() {
        out.push(target(a, io)?);
    }
    Ok(out)
}

fn target_name(t: &Target) -> String {
    match t {
        Target::Local { node, .. } => node.clone(),
        Target::Network { addr, .. } => addr.clone(),
    }
}

/// Root ID in text form or from a file (`root.id`).
fn root_id_of(io: &Io, r: &str) -> R<Vec<u8>> {
    let p = io.path(r);
    let s = if p.is_file() {
        trim_text(&std::fs::read_to_string(p).map_err(text)?).to_string()
    } else {
        r.to_string()
    };
    parse_root_id_text(&s).ok_or_else(|| fail("rootIdArg", p!("root" => r)))
}

/// Roots for the groups of the providers (4e.6, PLANUNG GZ12): every `--root` and the `roots`
/// of every `--node` file. Their `trustGroupsFrom` applies when every such file sets one
/// (together); `--trust-groups-from` narrows down in the balancer.
struct GroupRoots {
    roots: Vec<Vec<u8>>,
    /// Scopes of restricted roots from the `--node` files (PLANUNG BR9).
    scopes: Vec<(Vec<u8>, alligator::config::RootScope)>,
    trust: Option<Vec<Vec<u8>>>,
    narrow: Option<Vec<Vec<u8>>>,
}

fn group_roots(a: &Args, io: &Io) -> R<GroupRoots> {
    let mut roots = Vec::new();
    let mut scopes = Vec::new();
    for r in many(a, "root") {
        roots.push(root_id_of(io, &r)?);
    }
    let mut trust: Option<Vec<Vec<u8>>> = None;
    let mut all_set = true;
    for node in many(a, "node") {
        let n = load_node_config(&io.path(&node)).map_err(text)?;
        roots.extend(n.roots.iter().cloned());
        scopes.extend(n.scopes.iter().cloned());
        match &n.config.trust_groups_from {
            Some(t) => trust
                .get_or_insert_with(Vec::new)
                .extend(t.iter().filter_map(|r| parse_root_id_text(r))),
            None => all_set = false,
        }
    }
    roots.sort();
    roots.dedup();
    let narrow = match many(a, "trust-groups-from") {
        v if v.is_empty() => None,
        v => Some(v.iter().map(|r| root_id_of(io, r)).collect::<R<Vec<_>>>()?),
    };
    Ok(GroupRoots {
        roots,
        scopes,
        trust: trust.filter(|_| all_set),
        narrow,
    })
}

/// Access with the roots of the caller for the connections of the balancer; `None` without a
/// root (then groups cannot be checked).
fn group_access(
    g: &GroupRoots,
    profile: Profile,
    io: &mut Io,
) -> R<Option<std::sync::Arc<alligator::access::Access>>> {
    use alligator::access::{create_access, create_token_store, set_trust_groups_from};
    use alligator::authorizer::{DEFAULT_AUTHORIZER_LIMITS, new_authorizer};
    if g.roots.is_empty() {
        return Ok(None);
    }
    let seed: [u8; 32] = io.random(32).try_into().expect("32 bytes");
    let node = create_identity(&seed, profile).map_err(text)?.peer_id;
    let mut az = new_authorizer(
        profile,
        &node.0,
        &g.roots,
        &[],
        DEFAULT_AUTHORIZER_LIMITS,
        &[],
    )
    .map_err(|e| text(e.0))?;
    for (id, s) in &g.scopes {
        alligator::authorizer::set_root_scope(&mut az, id, Some(s));
    }
    let access = create_access(
        az,
        true,
        create_token_store(None, 0).map_err(text)?,
        std::time::Duration::from_secs(10),
    );
    set_trust_groups_from(&access, g.trust.clone());
    Ok(Some(access))
}

/// `--group a,b` (comma = one of them, repeated = and) as inner lists of `must.groups`.
fn group_args(a: &Args) -> R<Vec<Vec<String>>> {
    let lists: Vec<Value> = many(a, "group")
        .iter()
        .map(|g| {
            Value::Array(
                g.split(',')
                    .map(|x| Value::Text(x.trim().to_string()))
                    .collect(),
            )
        })
        .collect();
    if lists.is_empty() {
        return Ok(Vec::new());
    }
    alligator::balance::parse_groups(&Value::Array(lists), "--group")
        .map_err(|e| text(format!("--group: {}", e.0)))
}

/// `node call <method> --balance`: distributes the call over several nodes (SPEC 12.5) with
/// `--mode cost|roundRobin|key`, `--key`, `--needs json`, `--group a,b`, `--idempotent` and
/// `--repeat n`; `--candidates` shows the ranking instead of calling. The connections check the
/// groups of the providers against `--root` and the roots of the `--node` files (4e.6). A node
/// that cannot be reached is reported and left out.
pub(crate) fn balance_cmd(a: &Args, io: &mut Io, m: &str, args: Vec<Value>) -> R<()> {
    use alligator::balance::{Needs, parse_needs};
    use alligator::distribute::{
        BalanceOptions, BalancerOptions, balanced_call, balancer_candidates, close_balancer,
        create_balancer,
    };
    use alligator::manifest::KIND_CALL;
    let mode = one(a, "mode")?;
    if let Some(x) = mode.as_deref()
        && !["cost", "roundRobin", "key"].contains(&x)
    {
        return Err(fail("modeArg", p!()));
    }
    let key = one(a, "key")?;
    if mode.as_deref() == Some("key") && key.is_none() {
        return Err(fail("keyMissing", p!()));
    }
    let mut needs: Option<Needs> = match one(a, "needs")? {
        Some(s) => {
            Some(parse_needs(&parse_value(&s)?).map_err(|e| text(format!("--needs: {}", e.0)))?)
        }
        None => None,
    };
    let extra = group_args(a)?;
    if !extra.is_empty() {
        let n = needs.get_or_insert_with(Needs::default);
        let must = n.must.get_or_insert_with(Default::default);
        must.groups.get_or_insert_with(Vec::new).extend(extra);
    }
    let wants_groups = needs.as_ref().is_some_and(|n| {
        [n.must.as_ref(), n.should.as_ref()]
            .into_iter()
            .flatten()
            .any(|r| r.groups.as_ref().is_some_and(|g| !g.is_empty()))
    });
    let roots = group_roots(a, io)?;
    let repeat: usize = match one(a, "repeat")? {
        Some(n) => n
            .parse()
            .ok()
            .filter(|n| *n > 0)
            .ok_or_else(|| fail("repeatArg", p!()))?,
        None => 1,
    };
    let opts = BalanceOptions {
        needs: needs.clone(),
        mode,
        key,
        idempotent: flag(a, "idempotent").then_some(true),
        ..Default::default()
    };
    let input = stream_input(a)?;
    let out = one(a, "out")?;
    let targets = balance_targets(a, io)?;
    let profile = match targets.first() {
        Some(Target::Local { profile, .. } | Target::Network { profile, .. }) => *profile,
        None => Profile::Pq,
    };
    let access = group_access(&roots, profile, io)?;
    if access.is_none() && wants_groups {
        io.err(&msg(io.lang, "groupsNoRoot", &p!()));
    }
    // several unrestricted roots and no trustGroupsFrom: each of them confirms groups (PLANUNG
    // GZ6, BR9)
    let open: Vec<&Vec<u8>> = roots
        .roots
        .iter()
        .filter(|r| !roots.scopes.iter().any(|(id, _)| id == *r))
        .collect();
    if (wants_groups || flag(a, "candidates"))
        && open.len() > 1
        && roots.trust.is_none()
        && roots.narrow.is_none()
    {
        let ids: Vec<String> = open.iter().map(|r| root_id_text(r)).collect();
        io.err(&msg(
            io.lang,
            "groupsManyRoots",
            &p!("roots" => ids.join(", ")),
        ));
    }
    block_on(async {
        let mut conns = Vec::new();
        for t in &targets {
            match open_with(t, a, io, access.clone()).await {
                Ok(c) => conns.push(c),
                Err(e) => io.err(&msg(
                    io.lang,
                    "balanceSkip",
                    &p!("to" => target_name(t), "text" => crate::i18n::error_text(io.lang, &e)),
                )),
            }
        }
        if conns.is_empty() {
            return Err(fail("balanceNone", p!()));
        }
        let shared = conns.clone();
        let b = create_balancer(BalancerOptions {
            conns: Some(std::sync::Arc::new(move || shared.clone())),
            trust_groups_from: roots.narrow.clone(),
            ..Default::default()
        });
        let r = until_ctrl_c(m, async {
            if flag(a, "candidates") {
                let kind = kind_of(&conns, m).await;
                let (ranked, excluded, _) = balancer_candidates(&b, m, kind, needs.as_ref())
                    .await
                    .map_err(|e| call_failed(m, e))?;
                print_candidates(io, &ranked, &excluded);
                return Ok(());
            }
            let kind = kind_of(&conns, m).await;
            if kind != KIND_CALL {
                if repeat > 1 {
                    return Err(fail("repeatOnlyCall", p!()));
                }
                return run_method(
                    io,
                    Via::Balance(&b, &opts),
                    m,
                    kind,
                    args.clone(),
                    input.clone(),
                    out.clone(),
                )
                .await;
            }
            for _ in 0..repeat {
                let v = balanced_call(&b, m, args.clone(), &opts)
                    .await
                    .map_err(|e| call_failed(m, e))?;
                io.out(&show(&v));
            }
            Ok(())
        })
        .await;
        close_balancer(&b).await;
        for c in &conns {
            close_rpc_gracefully(c, CLOSE_WAIT).await;
        }
        r
    })
}

/// Shortened peer ID for tables: the first and last 6 characters, like the app.
pub(crate) fn short_peer(id: &[u8]) -> String {
    let t = peer_id_text(&alligator::identity::PeerId(id.to_vec()));
    let n = t.chars().count();
    if n <= 13 {
        return t;
    }
    let head: String = t.chars().take(6).collect();
    let tail: String = t.chars().skip(n - 6).collect();
    format!("{head}…{tail}")
}

/// Rows as columns, each as wide as its widest cell (by characters).
fn aligned(rows: &[Vec<String>]) -> Vec<String> {
    let cols = rows.iter().map(Vec::len).max().unwrap_or(0);
    let w: Vec<usize> = (0..cols)
        .map(|i| {
            rows.iter()
                .filter_map(|r| r.get(i))
                .map(|c| c.chars().count())
                .max()
                .unwrap_or(0)
        })
        .collect();
    rows.iter()
        .map(|r| {
            r.iter()
                .enumerate()
                .map(|(i, c)| format!("{c}{}", " ".repeat(w[i] - c.chars().count())))
                .collect::<Vec<_>>()
                .join("  ")
                .trim_end()
                .to_string()
        })
        .collect()
}

/// Ranking as a table with aligned columns and shortened peer IDs (PLANUNG BA4): peer, tier,
/// cost, f, open/max, the free values and the proven groups (`?` = cannot be checked, 4e.6);
/// then the excluded with their reason.
fn print_candidates(
    io: &mut Io,
    ranked: &[alligator::balance::Ranked],
    excluded: &[alligator::balance::Excluded],
) {
    let peer = short_peer;
    let opt = |v: Option<u64>| v.map_or("–".to_string(), |x| x.to_string());
    let mut rows: Vec<Vec<String>> = vec![
        [
            "peer", "tier", "cost", "f", "open/max", "cpu", "ram", "net", "groups",
        ]
        .iter()
        .map(|s| s.to_string())
        .collect(),
    ];
    for r in ranked {
        let c = &r.candidate;
        let (open, max, cpu, ram, net) = match &c.load {
            Some(l) => (
                l.open.max(c.own_open),
                opt(Some(l.max)),
                opt(l.cpu),
                opt(l.ram),
                opt(l.net),
            ),
            None => (c.own_open, "–".into(), "–".into(), "–".into(), "–".into()),
        };
        let groups = match &c.groups {
            None => "?".to_string(),
            Some(g) if g.is_empty() => "–".to_string(),
            Some(g) => g.join(","),
        };
        rows.push(vec![
            peer(&c.id),
            r.tier.to_string(),
            format!("{:.0}", r.cost),
            format!("{:.2}", r.f),
            format!("{open}/{max}"),
            cpu,
            ram,
            net,
            groups,
        ]);
    }
    for line in aligned(&rows) {
        io.out(&line);
    }
    for e in excluded {
        io.out(&format!("{}  –  {}", peer(&e.id), e.reason));
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn short_ids_and_aligned_columns() {
        let id = alligator::identity::create_identity(&[3; 32], Profile::Classic)
            .unwrap()
            .peer_id;
        let full = peer_id_text(&id);
        let s = short_peer(&id.0);
        assert_eq!(s.chars().count(), 13);
        assert!(full.starts_with(&s[..6]) && full.ends_with(s.split('…').nth(1).unwrap()));
        let rows = vec![
            vec!["peer".to_string(), "f".into(), "groups".into()],
            vec![s.clone(), "0.50".into(), "–".into()],
        ];
        let out = aligned(&rows);
        assert_eq!(out[0], format!("peer{}  f     groups", " ".repeat(9)));
        assert_eq!(out[1], format!("{s}  0.50  –"));
    }
}
