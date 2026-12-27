//! `alligator network renew`: a new `appKey` for a network of the project (SPEC 2.6, PLANUNG GS.4),
//! signed with its root. Whoever is excluded finds the others no longer once it applies. The note
//! and the key are in `renewals.key`, one next to `net.json` and a copy next to every `node.json`; a
//! running node notices a newer one by itself. The command shows no key, only the paths.

use std::path::{Path, PathBuf};

use alligator::app_key::APP_KEY_FILE;
use alligator::authorizer::{
    Authorizer, AuthorizerLimits, DEFAULT_AUTHORIZER_LIMITS, bundle_allows, new_authorizer,
};
use alligator::config::keep_peer;
use alligator::identity::{PeerId, peer_id_text};
use alligator::key_trust::KEY_RENEW_RIGHT;
use alligator::renewals::{
    KeyRing, RENEWALS_FILE, RenewalChange, RenewalSigner, RenewalTrust, TakeResult, from_future,
    is_excluded, load_key_ring, make_renewal, merge_key_ring, ring_key, ring_keys,
    room_for_renewal, save_key_ring, take_renewal,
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
use crate::ticket::profile_of;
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

/// Takes into the ring what the file of a service says beyond it, as far as every node of the network
/// would take it too: signed by one of its roots, or by a peer whose token from such a root gives it
/// the right to it now. The new note of the root repeats who is excluded: nobody may get something
/// signed by it only because they can write a file (PLANUNG NS8). False if something was left out.
fn take_checked(
    ring: &mut KeyRing,
    file: &KeyRing,
    az: &Authorizer,
    firm: &[Vec<u8>],
    now: u64,
) -> bool {
    let mut news: Vec<_> = file.renewals.iter().collect();
    news.sort_by_key(|x| x.renewal.at);
    let mut all = true;
    for x in news {
        let keys: Vec<String> = (x.renewal.keys.iter())
            .filter_map(|k| ring_key(file, &k.id).map(str::to_string))
            .collect();
        let r = take_renewal(ring, &x.entry, &keys, now, |r, e| {
            let at = (now / 1000) as i64;
            let by_token = |t| bundle_allows(az, &r.signer, t, KEY_RENEW_RIGHT, at, firm);
            let firm = firm.to_vec();
            (firm.contains(&r.signer) || e.token.as_ref().is_some_and(by_token))
                .then_some(RenewalTrust { by: vec![], firm })
        });
        all &= r != TakeResult::Signer;
    }
    all
}

/// What the folder of the network and those of its services say together.
struct Known<'a> {
    ring: KeyRing,
    /// The services with the key of the network, and their folders.
    same: Vec<(&'a Settings, PathBuf)>,
    /// Settings with another key.
    differs: Vec<PathBuf>,
    /// Files with a renewal that counts for nobody.
    left: Vec<PathBuf>,
}

fn known<'a>(
    net: &Network,
    services: &'a [Settings],
    start: &str,
    firm: &[Vec<u8>],
    now: u64,
) -> R<Known<'a>> {
    // as a node of the network, but without its limit in time: this computer may be busy
    let limits = AuthorizerLimits {
        time_ms: 1000,
        ..DEFAULT_AUTHORIZER_LIMITS
    };
    // no node in particular: a right only at one of them counts for nobody else
    let az = new_authorizer(profile_of(&net.profile), &[0], firm, &[], limits, &[])
        .map_err(|e| text(e.to_string()))?;
    let (mut same, mut differs, mut left) = (Vec::new(), Vec::new(), Vec::new());
    let mut ring = ring_in(&net.dir, start)?;
    for s in services {
        let dir = net.dir.join(&s.name);
        if start_key(s)? != start {
            differs.push(s.path.clone());
            continue;
        }
        if !take_checked(&mut ring, &ring_in(&dir, start)?, &az, firm, now) {
            left.push(dir.join(RENEWALS_FILE));
        }
        same.push((s, dir));
    }
    Ok(Known {
        ring,
        same,
        differs,
        left,
    })
}

/// The services of a network with settings, sorted by name.
fn services(net: &Network) -> R<Vec<Settings>> {
    (folders(&net.dir).iter())
        .filter(|s| net.dir.join(s).join("node.json").is_file())
        .map(|s| settings(net, s))
        .collect()
}

/// The peer IDs of a service, of all its instances, or of a peer given as text, ticket or file.
fn who(net: &Network, x: &str, io: &Io) -> R<Vec<Vec<u8>>> {
    if !folders(&net.dir).iter().any(|f| f == x) {
        return Ok(vec![peer_arg(x, io)?.id.0]);
    }
    let ids = peers_of_service(net, x)?;
    match ids.is_empty() {
        false => Ok(ids),
        true => Err(fail("allowNoPeer", p!("name" => x, "network" => net.name))),
    }
}

/// From `net.json` or from the key of the service, if it is on this computer.
fn peers_of_service(net: &Network, name: &str) -> R<Vec<Vec<u8>>> {
    if let Some(list) = net_peers(net)?.get(name) {
        return Ok((list.iter().filter_map(|e| keep_peer(e)))
            .map(|id| id.0)
            .collect());
    }
    let own = own_peer(&net.dir.join(name).join("node.json"));
    Ok(own.map(|id| id.0).into_iter().collect())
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
        let all: R<Vec<_>> = many(a, name).iter().map(|x| who(net, x, io)).collect();
        Ok(all?.concat())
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
    let before = known(net, &services, &start, &firm, now)?;
    for path in &before.differs {
        let paths = p!("path" => path.display(), "network" => app_key.display());
        io.err(&msg(io.lang, "appKeyDiffers", &paths));
    }
    for path in &before.left {
        io.err(&msg(
            io.lang,
            "renewLeft",
            &p!("path" => shown(&project, path)),
        ));
    }

    // everything is known: only now the passphrase
    let file = root_file_of(a, io, &project, net)?;
    need_root_file(&file, net)?;
    let root = open_root_file(&file, io)?;
    if !net.roots.contains(&root_id_text(&root.root_id)) {
        let names = p!("network" => net.name, "path" => file.display());
        return Err(fail("renewForeignRoot", names));
    }
    // once more: a running node may have written something while the passphrase was typed
    let Known { mut ring, same, .. } = known(net, &services, &start, &firm, now)?;
    // one of the clocks is wrong: until then no other renewal counts
    if from_future(&ring, now).is_some() {
        return Err(fail("renewClock", p!("path" => shown(&project, &net.dir))));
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
        return Err(text(format!("own renewal: {}", r.code())));
    }
    let from = ring_keys(&ring)[0].from; // the newest

    // first the network: from there every service gets it again if one of the copies fails
    let own = net.dir.join(RENEWALS_FILE);
    save_key_ring(&own, &ring).map_err(text)?;
    let (mut copies, mut without, mut failed) = (Vec::new(), Vec::new(), Vec::new());
    for (s, dir) in &same {
        // it stays as long as one of its instances does
        let ids = peers_of_service(net, &s.name)?;
        if !ids.is_empty() && ids.iter().all(|id| is_excluded(&ring, id)) {
            without.push(s.name.clone());
            continue;
        }
        // the new key exists: whatever happens to one copy, the others get it
        match save_key_ring(&dir.join(RENEWALS_FILE), &ring) {
            Ok(()) => copies.push(s.name.clone()),
            Err(e) => failed.push(
                p!("path" => shown(&project, &dir.join(RENEWALS_FILE)), "error" => e,
                "from" => shown(&project, &own)),
            ),
        }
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
    let last = failed.pop();
    for names in &failed {
        io.err(&msg(io.lang, "renewNoCopy", names));
    }
    last.map_or(Ok(()), |names| Err(fail("renewNoCopy", names)))
}
