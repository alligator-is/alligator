//! Access settings of a node: `node roots`, `node groups`, `node tokens` and
//! `node revocations`.

use alligator::cbor::Value;
use alligator::roots::{parse_root_id_text, parse_token_text, root_id_text, token_text};
use alligator::rpc::invoke_name;

use crate::args::{Args, flag, many, one};
use crate::i18n::{R, fail, msg, text};
use crate::node::{invoke, read_arg, with_node};
use crate::p;
use crate::{Io, from_hex, to_hex};

/// Root ID as text or from a file `….id`.
fn root_id_arg(s: Option<&String>, io: &Io) -> R<Vec<u8>> {
    let s = s.ok_or_else(|| fail("rootIdMissingShort", p!()))?;
    parse_root_id_text(&read_arg(s, io)).ok_or_else(|| text("invalid root ID"))
}

/// Scope from `--prefix`, `--group` (PLANUNG BR11) and `--max-days` (MD1); `None` without any. Only
/// `--max-days` would be a scope that allows nothing, so it needs one of the others.
fn scope_args(a: &Args) -> R<Option<Value>> {
    let (prefixes, groups) = (many(a, "prefix"), many(a, "group"));
    let days = one(a, "max-days")?;
    if prefixes.is_empty() && groups.is_empty() {
        return match days {
            Some(_) => Err(fail("usageRoots", p!())),
            None => Ok(None),
        };
    }
    let mut m = vec![
        (Value::Text("prefixes".into()), texts(&prefixes)),
        (Value::Text("groups".into()), texts(&groups)),
    ];
    if let Some(d) = days {
        let d = d.parse::<u16>().map_err(|_| fail("usageRoots", p!()))?;
        m.push((Value::Text("maxDays".into()), Value::Int(d.into())));
    }
    Ok(Some(Value::Map(m)))
}

/// A line of `node roots ls`: the ID, with a scope its prefixes and groups (`-` = none) and the longest
/// lifetime of its tokens, if there is one.
fn root_line(info: &Value) -> Option<String> {
    let Value::Map(m) = info else { return None };
    let get = |k: &str| {
        m.iter()
            .find(|(x, _)| *x == Value::Text(k.into()))
            .map(|(_, v)| v)
    };
    let Some(Value::Bytes(id)) = get("id") else {
        return None;
    };
    let list = |v: Option<&Value>| match v {
        Some(Value::Array(a)) if !a.is_empty() => a
            .iter()
            .map(|x| match x {
                Value::Text(s) if s.is_empty() => "\"\"".to_string(),
                Value::Text(s) => s.clone(),
                _ => String::new(),
            })
            .collect::<Vec<_>>()
            .join(","),
        _ => "-".into(),
    };
    Some(match get("scope") {
        Some(Value::Map(s)) => {
            let sv = |k: &str| {
                s.iter()
                    .find(|(x, _)| *x == Value::Text(k.into()))
                    .map(|(_, v)| v)
            };
            let days = match sv("maxDays") {
                Some(Value::Int(d)) => format!(" max-days={d}"),
                _ => String::new(),
            };
            format!(
                "{}  prefixes={} groups={}{days}",
                root_id_text(id),
                list(sv("prefixes")),
                list(sv("groups"))
            )
        }
        _ => root_id_text(id),
    })
}

pub(crate) fn roots(a: &Args, io: &mut Io) -> R<()> {
    let cmd = a.positional.first().cloned().unwrap_or_default();
    let arg = a.positional.get(1).cloned();
    with_node(a, io, async |c, _, io| {
        match cmd.as_str() {
            "ls" => match invoke_name(c, "admin.roots.info", vec![]).await {
                Ok(Value::Array(rs)) => {
                    for r in &rs {
                        if let Some(line) = root_line(r) {
                            io.out(&line);
                        }
                    }
                }
                // older nodes know only admin.roots.ls (PLANUNG BR12)
                _ => {
                    if let Value::Array(rs) = invoke(c, "admin.roots.ls", vec![]).await? {
                        for r in rs {
                            if let Value::Bytes(b) = r {
                                io.out(&root_id_text(&b));
                            }
                        }
                    }
                }
            },
            "add" => {
                let mut args = vec![Value::Bytes(root_id_arg(arg.as_ref(), io)?)];
                let pq = match one(a, "pq-key")? {
                    Some(pq) => Some(Value::Bytes(
                        from_hex(&read_arg(&pq, io)).ok_or_else(|| text("invalid hex"))?,
                    )),
                    None => None,
                };
                match (pq, scope_args(a)?) {
                    (None, None) => {}
                    (Some(k), None) => args.push(k),
                    (k, Some(s)) => {
                        args.push(k.unwrap_or(Value::Null));
                        args.push(s);
                    }
                }
                invoke(c, "admin.roots.add", args).await?;
                io.err(&msg(io.lang, "rootAdded", &p!()));
            }
            "scope" => {
                let id = root_id_arg(arg.as_ref(), io)?;
                let scope = match (flag(a, "all"), scope_args(a)?) {
                    (true, None) => Value::Null,
                    (false, Some(s)) => s,
                    _ => return Err(fail("usageRoots", p!())),
                };
                invoke(c, "admin.roots.scope", vec![Value::Bytes(id), scope]).await?;
                io.err(&msg(io.lang, "rootScopeSet", &p!()));
            }
            "remove" => {
                let id = root_id_arg(arg.as_ref(), io)?;
                invoke(c, "admin.roots.remove", vec![Value::Bytes(id)]).await?;
                io.err(&msg(io.lang, "rootRemoved", &p!()));
            }
            _ => return Err(fail("usageRoots", p!())),
        }
        Ok(())
    })
}

pub(crate) fn texts(v: &[String]) -> Value {
    Value::Array(v.iter().map(|s| Value::Text(s.clone())).collect())
}

pub(crate) fn groups(a: &Args, io: &mut Io) -> R<()> {
    let cmd = a.positional.first().cloned().unwrap_or_default();
    let name = a.positional.get(1).cloned();
    with_node(a, io, async |c, _, io| {
        match cmd.as_str() {
            "ls" => {
                if let Value::Array(gs) = invoke(c, "admin.groups.ls", vec![]).await? {
                    for g in gs {
                        let Value::Array(g) = g else { continue };
                        let list = |i: usize| -> Vec<String> {
                            match g.get(i) {
                                Some(Value::Array(x)) => x
                                    .iter()
                                    .filter_map(|v| match v {
                                        Value::Text(s) => Some(s.clone()),
                                        _ => None,
                                    })
                                    .collect(),
                                _ => vec![],
                            }
                        };
                        let name = match g.first() {
                            Some(Value::Text(s)) => s.clone(),
                            _ => String::new(),
                        };
                        let mut all = list(1);
                        all.extend(list(2).into_iter().map(|p| format!("{p}*")));
                        io.out(&format!("{name}: {}", all.join(" ")));
                    }
                }
            }
            "set" => {
                let name = name.ok_or_else(|| fail("groupNameMissing", p!()))?;
                let args = vec![
                    Value::Text(name.clone()),
                    texts(&many(a, "right")),
                    texts(&many(a, "prefix")),
                ];
                invoke(c, "admin.groups.set", args).await?;
                io.err(&msg(io.lang, "groupSet", &p!("name" => name)));
            }
            "remove" => {
                let name = name.ok_or_else(|| fail("groupNameMissing", p!()))?;
                invoke(c, "admin.groups.remove", vec![Value::Text(name.clone())]).await?;
                io.err(&msg(io.lang, "groupRemoved", &p!("name" => name)));
            }
            _ => return Err(fail("usageGroups", p!())),
        }
        Ok(())
    })
}

pub(crate) fn tokens(a: &Args, io: &mut Io) -> R<()> {
    let cmd = a.positional.first().cloned().unwrap_or_default();
    let arg = a.positional.get(1).cloned();
    with_node(a, io, async |c, _, io| {
        match cmd.as_str() {
            "ls" => {
                if let Value::Array(rs) = invoke(c, "admin.tokens.ls", vec![]).await? {
                    for r in rs {
                        if let Value::Bytes(b) = r {
                            io.out(&to_hex(&b));
                        }
                    }
                }
            }
            "put" => {
                let f = arg.ok_or_else(|| fail("tokenFileMissing", p!()))?;
                let s = std::fs::read_to_string(io.path(&f)).map_err(text)?;
                let t = parse_token_text(&s).ok_or_else(|| text("invalid token file"))?;
                let r = invoke(c, "admin.tokens.put", vec![Value::Text(token_text(&t))]).await?;
                if let Value::Bytes(b) = r {
                    io.out(&to_hex(&b));
                }
            }
            "remove" => {
                let r = arg.ok_or_else(|| fail("tokenRefMissing", p!()))?;
                let r = from_hex(&r).ok_or_else(|| text("invalid hex"))?;
                invoke(c, "admin.tokens.remove", vec![Value::Bytes(r)]).await?;
                io.err(&msg(io.lang, "tokenRemoved", &p!()));
            }
            _ => return Err(fail("usageTokens", p!())),
        }
        Ok(())
    })
}

pub(crate) fn revocations(a: &Args, io: &mut Io) -> R<()> {
    let (Some("put"), Some(file)) = (
        a.positional.first().map(|s| s.as_str()),
        a.positional.get(1),
    ) else {
        return Err(fail("usageRevocations", p!()));
    };
    let entry = std::fs::read(io.path(file)).map_err(text)?;
    with_node(a, io, async |c, _, io| {
        invoke(c, "admin.revocations.put", vec![Value::Bytes(entry)]).await?;
        io.err(&msg(io.lang, "revocationAdded", &p!()));
        Ok(())
    })
}
