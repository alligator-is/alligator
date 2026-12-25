//! `alligator network renew`: a new `appKey` for a network of the project (SPEC 2.6, PLANUNG GS.4),
//! signed with its root. Whoever is excluded finds the others no longer once it applies. The note
//! and the key are in `renewals.key`, one next to `net.json` and a copy next to every `node.json`; a
//! running node notices a newer one by itself. The command shows no key, only the paths.

use std::path::Path;

use alligator::app_key::APP_KEY_FILE;
use alligator::config::keep_peer;
use alligator::identity::{PeerId, peer_id_text};
use alligator::renewals::{
    KeyRing, RENEWALS_FILE, RenewalChange, RenewalSigner, RenewalTrust, TakeResult, is_excluded,
    load_key_ring, make_renewal, merge_key_ring, ring_keys, room_for_renewal, save_key_ring,
    take_renewal,
};
use alligator::roots::{parse_root_id_text, root_id_text};

use crate::allow::{
    Settings, find_network, need_root_file, net_peers, own_peer, root_file_of, settings, shown,
};
use crate::app_key::{read_app_key, ready_app_key};
use crate::args::{Args, flag, many, one};
use crate::i18n::{R, fail, msg, text};
use crate::new::{DEV, Network, folders, need_project, networks};
use crate::node_target::peer_arg;
use crate::roots::{fmt_date, iss, open_root_file};
use crate::{Io, p};

/// The ring in a folder of the project; a broken file names its path.
fn ring_in(dir: &Path, start: &str) -> R<KeyRing> {
    let file = dir.join(RENEWALS_FILE);
    load_key_ring(&file, start).map_err(|_| fail("renewalsInvalid", p!("path" => file.display())))
}

/// The `appKey` in the settings of a service: from `app.key` or from `node.json` itself.
fn start_key(s: &Settings) -> R<String> {
    match &s.config.app_key_file {
        Some(f) => read_app_key(&s.path.with_file_name(f)),
        None => Ok(s.config.app_key.clone()),
    }
}

/// The services of a network with settings, sorted by name.
fn services(net: &Network) -> R<Vec<Settings>> {
    (folders(&net.dir).iter())
        .filter(|s| net.dir.join(s).join("node.json").is_file())
        .map(|s| settings(net, s))
        .collect()
}

/// The peer ID of a service or of a peer given as text, ticket or file.
fn who(net: &Network, x: &str, io: &Io) -> R<Vec<u8>> {
    if !folders(&net.dir).iter().any(|f| f == x) {
        return Ok(peer_arg(x, io)?.id.0);
    }
    match peer_of_service(net, x)? {
        Some(id) => Ok(id),
        None => Err(fail("allowNoPeer", p!("name" => x, "network" => net.name))),
    }
}

/// From `net.json` or from the key of the service, if it is on this computer.
fn peer_of_service(net: &Network, name: &str) -> R<Option<Vec<u8>>> {
    if let Some(id) = net_peers(net)?.get(name).and_then(|e| keep_peer(e)) {
        return Ok(Some(id.0));
    }
    Ok(own_peer(&net.dir.join(name).join("node.json")).map(|id| id.0))
}

/// Before a node starts, and for a new service: what the folder of the network knows is in that of
/// the service too, unless it is excluded itself.
pub(crate) fn ready_renewals(net: &Path, node_json: &Path, start: &str, now: u64) -> R<()> {
    if !net.join(RENEWALS_FILE).is_file() {
        return Ok(());
    }
    let known = ring_in(net, start)?;
    if own_peer(node_json).is_some_and(|id| is_excluded(&known, &id.0)) {
        return Ok(());
    }
    let mut own = ring_in(node_json.parent().unwrap_or(Path::new(".")), start)?;
    if merge_key_ring(&mut own, &known, now, &[]) {
        save_key_ring(&node_json.with_file_name(RENEWALS_FILE), &own).map_err(text)?;
    }
    Ok(())
}

pub fn network_renew(a: &Args, io: &mut Io) -> R<()> {
    if !a.positional.is_empty() {
        return Err(fail("renewWhat", p!()));
    }
    let project = need_project(io)?;
    let nets = networks(&project)?;
    let net = find_network(&nets, &one(a, "network")?.unwrap_or(DEV.into()))?;
    let now = io.now_ms() as u64;
    let ids = |name: &str, io: &Io| -> R<Vec<Vec<u8>>> {
        many(a, name).iter().map(|x| who(net, x, io)).collect()
    };
    let (out, back) = (ids("exclude", io)?, ids("readmit", io)?);
    if out.iter().any(|x| back.contains(x)) {
        return Err(fail("renewBoth", p!()));
    }

    // what the network and its services know already: a running one may have heard of more
    let services = services(net)?;
    if net.name == DEV {
        for s in &services {
            ready_app_key(&s.path, io)?;
        }
    }
    let app_key = net.dir.join(APP_KEY_FILE);
    let start = match net.app_key() {
        Some(k) => k.to_string(),
        None if app_key.is_file() => read_app_key(&app_key)?,
        None => return Err(fail("appKeyGone", p!("path" => app_key.display()))),
    };
    // what the root of the network has signed stays, whoever excludes it
    let firm: Vec<Vec<u8>> = (net.roots.iter())
        .filter_map(|r| parse_root_id_text(r))
        .collect();
    let mut ring = ring_in(&net.dir, &start)?;
    let mut same = Vec::new();
    for s in &services {
        let dir = net.dir.join(&s.name);
        if start_key(s)? == start {
            merge_key_ring(&mut ring, &ring_in(&dir, &start)?, now, &firm);
            same.push((s, dir));
        } else {
            let paths = p!("path" => s.path.display(), "network" => app_key.display());
            io.err(&msg(io.lang, "appKeyDiffers", &paths));
        }
    }

    // everything is known: only now the passphrase
    let file = root_file_of(a, io, &project, net)?;
    need_root_file(&file, net)?;
    let root = open_root_file(&file, io)?;
    if !net.roots.contains(&root_id_text(&root.root_id)) {
        let names = p!("network" => net.name, "path" => file.display());
        return Err(fail("renewForeignRoot", names));
    }
    // whoever is to be excluded does not wait: a thief could use up the room itself
    if out.is_empty() && !room_for_renewal(&ring, now) {
        return Err(fail("renewTooOften", p!()));
    }
    let change = RenewalChange {
        fast: flag(a, "fast"),
        out: out.clone(),
        back: back.clone(),
        firm: firm.clone(),
    };
    let (entry, key) =
        make_renewal(&ring, &RenewalSigner::Root(&root), now, &change, None).map_err(iss)?;
    let trust = RenewalTrust { by: vec![], firm };
    let r = take_renewal(&mut ring, &entry, &[key], now, |_, _| Some(trust));
    if r != TakeResult::Ok {
        // the last renewal is from the future: one of the clocks is wrong
        return Err(fail("renewClock", p!("path" => shown(&project, &net.dir))));
    }
    let from = ring_keys(&ring)[0].from; // the newest

    // first the network: from there every service gets it again if one of the copies fails
    let own = net.dir.join(RENEWALS_FILE);
    save_key_ring(&own, &ring).map_err(text)?;
    let (mut copies, mut without) = (Vec::new(), Vec::new());
    for (s, dir) in &same {
        if peer_of_service(net, &s.name)?.is_some_and(|id| is_excluded(&ring, &id)) {
            without.push(s.name.clone());
            continue;
        }
        save_key_ring(&dir.join(RENEWALS_FILE), &ring).map_err(text)?;
        copies.push(s.name.clone());
    }

    let list = |v: &[String]| match v {
        [] => "-".to_string(),
        v => v.join(", "),
    };
    let peers = |v: &[Vec<u8>]| -> String {
        let v: Vec<String> = (v.iter())
            .map(|id| peer_id_text(&PeerId(id.clone())))
            .collect();
        v.join(", ")
    };
    let names = p!("network" => net.name, "from" => fmt_date(io, Some((from / 1000) as i64)),
        "path" => shown(&project, &own), "services" => list(&copies),
        "out" => peers(&out), "back" => peers(&back), "without" => list(&without),
        "dir" => shown(&project, &net.dir), "file" => RENEWALS_FILE);
    io.out(&msg(io.lang, "renewDone", &names));
    if !out.is_empty() {
        io.out(&msg(io.lang, "renewOut", &names));
    }
    if !back.is_empty() {
        io.out(&msg(io.lang, "renewBack", &names));
    }
    if !without.is_empty() {
        io.out(&msg(io.lang, "renewWithout", &names));
    }
    let next = if net.name == DEV {
        "renewNextDev"
    } else {
        "renewNextServer"
    };
    io.out(&msg(io.lang, next, &names));
    Ok(())
}
