//! `alligator allow <caller> <service>`: a service of a project may call another one (PLANUNG
//! PN1 step 4, PF2, PF5). The caller gets a token for the methods `<service>.…`, issued with
//! the root of the network, and finds the service by its name: peer ID and address stand under
//! `peers` in its `node.json` (SPEC 11.4).
//!
//! `alligator network add <service> <peer-id|ticket>` notes in `net.json` where a service runs
//! whose key is on another computer (PF8). In `dev` both are known from the project itself.

use std::collections::BTreeMap;
use std::net::TcpListener;
use std::path::{Path, PathBuf};

use alligator::authorizer::token_ref;
use alligator::config::{
    NodeConfigFile, check_node_config, keep_hints, keep_peer, load_node_config_with,
};
use alligator::identity::{PeerId, create_identity, peer_id_profile, peer_id_text};
use alligator::issue::{Grant, Root, inspect_token, issue_token};
use alligator::multiaddr::{multiaddr_text, multiaddr_unspecified, parse_multiaddr};
use alligator::node::{
    HeldFrom, held_dir, load_held, load_held_from, load_held_root, save_held, save_held_from,
    write_atomic,
};
use alligator::roots::root_id_text;
use alligator::ticket::{Ticket, ticket_text};
use serde_json::Value as J;

use crate::args::{Args, many, one};
use crate::i18n::{R, fail, msg, text};
use crate::json_edit::{set_element, set_in};
use crate::new::{
    DEV, FIRST_PORT, Network, need_project, networks, project_name, used_ports, user_dir,
};
use crate::node_target::{PeerArg, peer_arg};
use crate::roots::{MAX_DAYS, expires_arg, fmt_date, iss, open_root_file};
use crate::ticket::{profile_name, profile_of};
use crate::{Io, p, to_hex};

/// The settings of a service in a network.
struct Settings {
    name: String,
    path: PathBuf,
    text: String,
    config: NodeConfigFile,
}

fn find_network<'a>(nets: &'a [Network], name: &str) -> R<&'a Network> {
    nets.iter().find(|n| n.name == name).ok_or_else(|| {
        let list: Vec<&str> = nets.iter().map(|n| n.name.as_str()).collect();
        fail(
            "allowNoNetwork",
            p!("name" => name, "list" => list.join(", ")),
        )
    })
}

fn check_text(path: &Path, t: &str) -> R<NodeConfigFile> {
    let j: J = serde_json::from_str(t)
        .map_err(|_| fail("newFileInvalid", p!("path" => path.display())))?;
    check_node_config(&j).map_err(|issues| {
        let list: Vec<String> = (issues.iter())
            .map(|x| format!("{}: {}", x.path, x.message))
            .collect();
        text(format!("{}: {}", path.display(), list.join("; ")))
    })
}

fn settings(net: &Network, name: &str) -> R<Settings> {
    let path = net.dir.join(name).join("node.json");
    // a name, not a path to somewhere else
    if !crate::new::folders(&net.dir).iter().any(|f| f == name) || !path.is_file() {
        return Err(fail(
            "allowNoService",
            p!("name" => name, "network" => net.name),
        ));
    }
    let text = std::fs::read_to_string(&path).map_err(crate::i18n::text)?;
    Ok(Settings {
        name: name.into(),
        config: check_text(&path, &text)?,
        path,
        text,
    })
}

/// `peers` in `net.json`: where services of this network run, each a peer ID or a ticket.
fn net_peers(net: &Network) -> R<BTreeMap<String, String>> {
    let file = net.dir.join("net.json");
    let read = || -> Option<BTreeMap<String, String>> {
        let j: J = serde_json::from_str(&std::fs::read_to_string(&file).ok()?).ok()?;
        let Some(peers) = j.get("peers") else {
            return Some(BTreeMap::new());
        };
        (peers.as_object()?.iter())
            .map(|(k, v)| {
                let s = v.as_str().filter(|s| keep_peer(s).is_some())?;
                Some((k.clone(), s.to_string()))
            })
            .collect()
    };
    read().ok_or_else(|| fail("newFileInvalid", p!("path" => file.display())))
}

fn check_profile(net: &Network, name: &str, peer: &PeerId) -> R<()> {
    let found = profile_name(peer_id_profile(peer));
    if found == net.profile {
        return Ok(());
    }
    Err(fail(
        "allowProfile",
        p!("name" => name, "found" => found, "profile" => net.profile, "network" => net.name),
    ))
}

/// The peer ID of a service: from `net.json`; in `dev` otherwise from its key, which is created
/// if it is missing (SPEC 11.4).
fn peer_of(net: &Network, s: &Settings, known: &BTreeMap<String, String>) -> R<PeerId> {
    if let Some(peer) = known.get(&s.name).and_then(|e| keep_peer(e)) {
        check_profile(net, &s.name, &peer)?;
        return Ok(peer);
    }
    if net.name != DEV {
        return Err(fail(
            "allowNoPeer",
            p!("name" => s.name, "network" => net.name),
        ));
    }
    let node = load_node_config_with(&s.path, true).map_err(text)?;
    let id = create_identity(&node.seed, profile_of(&node.config.profile)).map_err(text)?;
    Ok(id.peer_id)
}

/// An entry of `listen` as another service on this computer dials it: `0.0.0.0` becomes
/// `127.0.0.1`. `None` without a fixed port and for TLS, whose certificate names another host.
fn local_addr(listen: &str) -> Option<Vec<u8>> {
    let raw = parse_multiaddr(listen).ok()?;
    let t = multiaddr_text(&raw).ok()?;
    let mut parts: Vec<&str> = t.split('/').collect();
    if parts.get(3) != Some(&"tcp") || parts.get(4) == Some(&"0") || parts.contains(&"tls") {
        return None;
    }
    if multiaddr_unspecified(&raw) {
        parts[2] = if parts[1] == "ip6" {
            "::1"
        } else {
            "127.0.0.1"
        };
    }
    parse_multiaddr(&parts.join("/")).ok()
}

/// An entry of `listen` without a fixed port gets one: the first from 4100 that no service of
/// the project has and that is free here. The old and the new entry.
fn fixed_port(nets: &[Network], s: &Settings) -> R<(String, String)> {
    let any = |l: &&String| {
        let parts: Vec<&str> = l.split('/').collect();
        parts.get(3) == Some(&"tcp") && parts.get(4) == Some(&"0") && !parts.contains(&"tls")
    };
    let Some(old) = s.config.listen.iter().find(any) else {
        return Err(fail(
            "allowNoListen",
            p!("name" => s.name, "path" => s.path.display()),
        ));
    };
    let used = used_ports(nets);
    let port = (FIRST_PORT..u16::MAX)
        .find(|p| !used.contains(p) && TcpListener::bind(("127.0.0.1", *p)).is_ok())
        .ok_or_else(|| text("no free port"))?;
    Ok((
        old.clone(),
        old.replacen("/tcp/0", &format!("/tcp/{port}"), 1),
    ))
}

/// Removes what an earlier `allow` for the same service left: tokens of this root with the
/// same rights, bound to a peer (`.from`) and not from an invitation (`.root`). `true` if there
/// was one.
fn remove_older(path: &Path, root: &Root, new: &[u8]) -> bool {
    let rights = |token: &[u8]| -> Option<Vec<String>> {
        let info = inspect_token(token, &root.root_id).ok()?;
        let [block] = info.blocks.as_slice() else {
            return None;
        };
        let lines = block.code.lines().map(str::trim);
        Some(
            lines
                .filter(|l| !l.starts_with("holder(") && !l.starts_with("check if time("))
                .map(str::to_string)
                .collect(),
        )
    };
    let (dir, mine) = (held_dir(path), rights(new));
    let mut found = false;
    for t in load_held(&dir).unwrap_or_default() {
        let r = token_ref(&t.token);
        let bound = load_held_from(path, &r).is_some() && load_held_root(path, &r).is_none();
        if t.token != new && bound && rights(&t.token) == mine {
            found = true;
            for ext in ["", ".from"] {
                let _ = std::fs::remove_file(dir.join(format!("{}{ext}", to_hex(&r))));
            }
        }
    }
    found
}

/// Path within the project, with `/` on every system.
fn shown(project: &Path, path: &Path) -> String {
    let p = path.strip_prefix(project).unwrap_or(path);
    p.display().to_string().replace('\\', "/")
}

pub fn allow_cmd(a: &Args, io: &mut Io) -> R<()> {
    let [caller, service] = a.positional.as_slice() else {
        return Err(fail("allowWho", p!()));
    };
    if caller == service {
        return Err(fail("allowSelf", p!("name" => service)));
    }
    let expires = expires_arg(a, io.now_ms())?;
    let project = need_project(io)?;
    let nets = networks(&project)?;
    let net = find_network(&nets, &one(a, "network")?.unwrap_or(DEV.into()))?;
    let (from, to) = (settings(net, caller)?, settings(net, service)?);
    let known = net_peers(net)?;
    let (holder, peer) = (peer_of(net, &from, &known)?, peer_of(net, &to, &known)?);
    if holder == peer {
        return Err(fail("allowSamePeer", p!("a" => caller, "b" => service)));
    }

    // where the service is: from net.json, in dev otherwise from its `listen`
    let mut listen = None;
    let entry = match known.get(service) {
        Some(e) => e.clone(),
        None => {
            let mut addrs: Vec<Vec<u8>> = (to.config.listen.iter())
                .filter_map(|l| local_addr(l))
                .collect();
            if addrs.is_empty() {
                let (old, new) = fixed_port(&nets, &to)?;
                addrs.extend(local_addr(&new));
                let changed = set_element(&to.text, "listen", &old, &new)
                    .ok_or_else(|| fail("newFileInvalid", p!("path" => to.path.display())))?;
                listen = Some((changed, new));
            }
            let t = Ticket {
                peer_id: peer.clone(),
                addrs,
                static_ek: None,
            };
            ticket_text(&t).map_err(text)?
        }
    };
    let changed = set_in(&from.text, "peers", service, &entry)
        .ok_or_else(|| fail("newFileInvalid", p!("path" => from.path.display())))?;
    check_text(&from.path, &changed)?;

    // everything is known: only now the passphrase
    let file = match one(a, "file")? {
        Some(f) => io.path(&f),
        None => user_dir()?.join(format!("{}-{}.root", project_name(&project)?, net.name)),
    };
    if !file.is_file() {
        return Err(fail(
            "allowNoRoot",
            p!("network" => net.name, "path" => file.display()),
        ));
    }
    let root = open_root_file(&file, io)?;
    let id = root_id_text(&root.root_id);
    if !to.config.roots.iter().any(|r| r.id == id) {
        return Err(fail(
            "allowForeignRoot",
            p!("name" => service, "path" => file.display()),
        ));
    }
    let token = issue_token(
        &root,
        &Grant {
            holder: holder.0.clone(),
            rights: Vec::new(),
            prefixes: vec![format!("{service}.")],
            groups: Vec::new(),
            expires: Some(expires / 1000),
        },
    )
    .map_err(iss)?;

    // bound to the service: the caller shows it to nobody else (11.4). node.json last: `alligator
    // dev` starts the caller again when it changes
    let bound = HeldFrom {
        peer: peer.clone(),
        at: (io.now_ms() / 1000) as u64,
        devices: Vec::new(),
        lost: Vec::new(),
    };
    save_held_from(&from.path, &token_ref(&token.token), &bound).map_err(text)?;
    save_held(&held_dir(&from.path), &token).map_err(text)?;
    let renewed = remove_older(&from.path, &root, &token.token);
    if let Some((t, _)) = &listen {
        write_atomic(&to.path, t.as_bytes()).map_err(text)?;
    }
    if changed != from.text {
        write_atomic(&from.path, changed.as_bytes()).map_err(text)?;
    }

    let key = if renewed { "allowRenewed" } else { "allowDone" };
    io.out(&msg(
        io.lang,
        key,
        &p!("caller" => caller, "service" => service, "network" => net.name,
            "until" => fmt_date(io, Some(expires / 1000)),
            "held" => shown(&project, &held_dir(&from.path)),
            "node" => shown(&project, &from.path), "days" => MAX_DAYS),
    ));
    if let Some((_, new)) = &listen {
        io.out(&msg(
            io.lang,
            "allowPort",
            &p!("service" => service, "addr" => new, "path" => shown(&project, &to.path)),
        ));
    }
    if keep_hints(&entry).is_empty() {
        io.err(&msg(
            io.lang,
            "allowNoAddr",
            &p!("service" => service, "network" => net.name),
        ));
    }
    let next = match (net.name == DEV, changed != from.text) {
        (true, true) => "allowNextDev",
        (true, false) => "allowNextRestart",
        _ => "allowNextServer",
    };
    io.out(&msg(
        io.lang,
        next,
        &p!("caller" => caller, "dir" => shown(&project, &net.dir.join(caller))),
    ));
    Ok(())
}

/// The network of `network add`: the one from `--network`, otherwise the only one besides `dev`.
fn other_network<'a>(nets: &'a [Network], a: &Args) -> R<&'a Network> {
    if let Some(name) = one(a, "network")? {
        return find_network(nets, &name);
    }
    let others: Vec<&Network> = nets.iter().filter(|n| n.name != DEV).collect();
    match others.as_slice() {
        [n] => Ok(n),
        [] => Err(fail("networkNone", p!())),
        list => {
            let names: Vec<&str> = list.iter().map(|n| n.name.as_str()).collect();
            Err(fail("networkWhich", p!("list" => names.join(", "))))
        }
    }
}

pub fn network_add(a: &Args, io: &mut Io) -> R<()> {
    let [service, peer] = a.positional.as_slice() else {
        return Err(fail("networkAddWhat", p!()));
    };
    let project = need_project(io)?;
    let nets = networks(&project)?;
    let net = other_network(&nets, a)?;
    settings(net, service)?;
    net_peers(net)?;
    let PeerArg {
        id: peer_id,
        mut addrs,
        ..
    } = peer_arg(peer, io)?;
    check_profile(net, service, &peer_id)?;
    for x in many(a, "addr") {
        if !addrs.contains(&x) {
            addrs.push(x);
        }
    }
    let raw = (addrs.iter())
        .map(|x| {
            parse_multiaddr(x)
                .ok()
                .filter(|m| !multiaddr_unspecified(m))
                .ok_or_else(|| fail("networkAddr", p!("addr" => x)))
        })
        .collect::<R<Vec<_>>>()?;
    let entry = if raw.is_empty() {
        peer_id_text(&peer_id)
    } else {
        let t = Ticket {
            peer_id: peer_id.clone(),
            addrs: raw,
            static_ek: None,
        };
        ticket_text(&t).map_err(text)?
    };
    let file = net.dir.join("net.json");
    let old = std::fs::read_to_string(&file).map_err(text)?;
    let new = set_in(&old, "peers", service, &entry)
        .ok_or_else(|| fail("newFileInvalid", p!("path" => file.display())))?;
    write_atomic(&file, new.as_bytes()).map_err(text)?;
    let addrs = if addrs.is_empty() {
        "-".into()
    } else {
        addrs.join(", ")
    };
    io.out(&msg(
        io.lang,
        "networkAdded",
        &p!("service" => service, "network" => net.name, "peer" => peer_id_text(&peer_id),
            "addrs" => addrs, "path" => shown(&project, &file)),
    ));
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn addresses_for_this_computer() {
        for (listen, want) in [
            ("/ip4/127.0.0.1/tcp/4100", Some("/ip4/127.0.0.1/tcp/4100")),
            ("/ip4/0.0.0.0/tcp/4100", Some("/ip4/127.0.0.1/tcp/4100")),
            ("/ip6/::/tcp/4100", Some("/ip6/::1/tcp/4100")),
            (
                "/ip4/0.0.0.0/tcp/4100/ws",
                Some("/ip4/127.0.0.1/tcp/4100/ws"),
            ),
            ("/ip4/127.0.0.1/tcp/0", None),
            ("/ip4/0.0.0.0/tcp/0", None),
            ("/ip4/0.0.0.0/tcp/443/tls/ws", None),
            ("nothing", None),
        ] {
            let got = local_addr(listen).map(|m| multiaddr_text(&m).unwrap());
            assert_eq!(got.as_deref(), want, "{listen}");
        }
    }
}
