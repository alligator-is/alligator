//! `alligator privacy report` (SPEC 13.5, PLANUNG LF14, LF15): which personal data the nodes keep,
//! where, for how long and who gets them, from their `node.json` alone. It is the basis for the
//! records of processing (Art. 30 GDPR, Art. 12 Swiss DSG), not a finished document: what only the
//! operator knows is a named gap. Never an `appKey`, a key, a token, a ticket or the name of a peer.

use std::path::{Path, PathBuf};

use alligator::config::{NODE_FILES, NodeConfigFile, check_node_config};
use alligator::key_todo::load_key_todo;
use alligator::renewals::RENEWALS_FILE;
use serde_json::{Value as J, json};

use crate::args::{Args, flag};
use crate::i18n::{Lang, R, fail, msg, text};
use crate::new::{folders, networks, project_dir};
use crate::{Io, p};

/// Everything a node may keep about people, in the order of the report. Texts: `privacy.<id>` (name),
/// `.what`, `.where`, `.keep`. A test compares them with the tables of SPEC 13.1 and 13.3.
const KINDS: &[&str] = &[
    "connections",
    "log",
    "access",
    "tokens",
    "revocations",
    "records",
    "invites",
    "devices",
    "origin",
    "renewals",
    "settings",
    "attempts",
    "counters",
    "staticKeys",
    "dhtContacts",
    "dhtEntries",
    "dhtQueries",
    "dhtVerify",
    "mainline",
    "relay",
    "load",
    "language",
    "contents",
];

/// What only the operator knows (LF15). Texts: `privacy.open.<id>`.
const OPEN: &[&str] = &[
    "controller",
    "purpose",
    "legalBasis",
    "people",
    "contents",
    "recipients",
    "abroad",
    "measures",
];

/// Who gets something from a node; `who` is an address from its settings. Texts:
/// `privacy.to.<id>` (name) and `.what`.
struct Recipient {
    id: &'static str,
    who: Vec<String>,
}

/// A node in the report: its settings and how it is called.
struct Node {
    /// The path as given or relative to the working directory.
    path: String,
    /// Network and service in a project.
    place: Option<(String, String)>,
    dir: PathBuf,
    config: NodeConfigFile,
}

/// Whether a folder or file beside `node.json` has something in it.
fn filled(path: &Path) -> bool {
    path.is_file() || std::fs::read_dir(path).is_ok_and(|mut d| d.next().is_some())
}

/// Entries in `node.json` that name peers: only which and how many, a name may be a person.
fn settings_of(c: &NodeConfigFile) -> Vec<(&'static str, usize)> {
    let keep = c.connect.as_ref().map_or(0, |x| x.keep.len());
    let trust = c.trust_groups_from.as_ref().map_or(0, Vec::len);
    let bootstrap = if c.dht.on { c.dht.bootstrap.len() } else { 0 };
    [
        ("peers", c.peers.len()),
        ("connect.keep", keep),
        ("relay.use", c.relay_use.len()),
        ("dht.bootstrap", bootstrap),
        ("roots", c.roots.len()),
        ("trustGroupsFrom", trust),
    ]
    .into_iter()
    .filter(|x| x.1 > 0)
    .collect()
}

/// Whether this node has data of this kind with its settings, or still has some from before.
fn applies(id: &str, n: &Node) -> bool {
    let c = &n.config;
    match id {
        "access" => c.log.access || filled(&n.dir.join("audit").join("access")),
        "invites" => c.invite.is_some() || filled(&n.dir.join("invites")),
        "devices" => c.invite.is_some() || filled(&n.dir.join("invites").join("devices")),
        "renewals" => {
            filled(&n.dir.join(RENEWALS_FILE))
                || load_key_todo(&n.dir).is_ok_and(|t| !t.peers.is_empty())
        }
        "settings" => !settings_of(c).is_empty(),
        "staticKeys" => c.profile == "pq",
        "dhtContacts" => c.dht.on || filled(&n.dir.join("dht.cache")),
        "dhtQueries" => c.dht.on,
        "dhtEntries" => c.dht.on && c.dht.mode != "client",
        "dhtVerify" => c.dht.on && c.dht.verify,
        "mainline" => c.mainline.on || filled(&n.dir.join("mainline.cache")),
        "relay" => c.relay_serve,
        "load" => c.load,
        _ => true,
    }
}

/// `host:port` of an address or URL, without anything else that may be in it.
fn host(address: &str) -> String {
    if let Some((_, rest)) = address.split_once("://") {
        let end = rest.find(['/', '?', '#']).unwrap_or(rest.len());
        return rest[..end].rsplit('@').next().unwrap_or("").to_string();
    }
    let part = |i: usize| address.split('/').nth(i).unwrap_or("");
    match part(1) {
        "ip6" => format!("[{}]:{}", part(2), part(4)),
        _ => format!("{}:{}", part(2), part(4)),
    }
}

fn recipients_of(c: &NodeConfigFile) -> Vec<Recipient> {
    let hosts = |v: &[String]| v.iter().map(|a| host(a)).collect::<Vec<_>>();
    let mut out = vec![Recipient {
        id: "peers",
        who: vec![],
    }];
    let mut add = |on: bool, id: &'static str, who: Vec<String>| {
        if on {
            out.push(Recipient { id, who });
        }
    };
    add(true, "admins", vec![]);
    add(!c.relay_use.is_empty(), "relay", hosts(&c.relay_use));
    add(!c.pkarr.is_empty(), "pkarr", hosts(&c.pkarr));
    add(c.dht.on, "dht", hosts(&c.dht.bootstrap));
    add(c.mainline.on, "mainline", c.mainline.bootstrap.clone());
    add(c.mdns.answer || c.mdns.ask, "mdns", vec![]);
    let proxy = c.proxy.clone().flatten();
    add(
        proxy.is_some(),
        "proxy",
        hosts(&proxy.into_iter().collect::<Vec<_>>()),
    );
    out
}

/// The parts that are switched off, to say so: `privacy.off.<id>`.
fn off_of(c: &NodeConfigFile) -> Vec<&'static str> {
    [
        ("access", c.log.access),
        ("invites", c.invite.is_some()),
        ("relay", c.relay_serve || !c.relay_use.is_empty()),
        ("pkarr", !c.pkarr.is_empty()),
        ("dht", c.dht.on),
        ("mainline", c.mainline.on),
        ("mdns", c.mdns.answer || c.mdns.ask),
        ("load", c.load),
    ]
    .into_iter()
    .filter(|x| !x.1)
    .map(|x| x.0)
    .collect()
}

/// Reads a `node.json`; unlike a node it creates no key and changes nothing.
fn read_node(file: &Path, place: Option<(String, String)>, io: &Io) -> R<Node> {
    let shown = file.strip_prefix(&io.cwd).unwrap_or(file).display();
    let shown = shown.to_string().replace('\\', "/");
    let raw = std::fs::read_to_string(file).map_err(|e| text(format!("{shown}: {e}")))?;
    let raw: J = serde_json::from_str(&raw).map_err(|e| text(format!("{shown}: {e}")))?;
    let config = check_node_config(&raw).map_err(|issues| {
        let list: Vec<String> = (issues.iter())
            .map(|x| format!("{shown}: {}: {}", x.path, x.code))
            .collect();
        text(list.join("\n"))
    })?;
    Ok(Node {
        path: shown,
        place,
        dir: file.parent().unwrap_or(Path::new(".")).to_path_buf(),
        config,
    })
}

/// All nodes of a project, and its apps: these run on the computers of their users.
fn project_nodes(project: &Path, io: &Io) -> R<(Vec<Node>, Vec<String>)> {
    let mut nodes = Vec::new();
    for net in networks(project)? {
        for service in folders(&net.dir) {
            let file = net.dir.join(&service).join(NODE_FILES[1]);
            if file.is_file() {
                nodes.push(read_node(&file, Some((net.name.clone(), service)), io)?);
            }
        }
    }
    Ok((nodes, folders(&project.join("apps"))))
}

/// The nodes a path means: a `node.json`, its folder, a service with its settings in `node/`, or a
/// whole project.
fn nodes_of(path: &Path, io: &Io) -> R<(Vec<Node>, Vec<String>)> {
    if path.is_file() {
        return Ok((vec![read_node(path, None, io)?], vec![]));
    }
    if path.join("project.json").is_file() && path.join("networks").is_dir() {
        return project_nodes(path, io);
    }
    for file in [
        path.join(NODE_FILES[1]),
        path.join("node").join(NODE_FILES[1]),
    ] {
        if file.is_file() {
            return Ok((vec![read_node(&file, None, io)?], vec![]));
        }
    }
    Err(fail("privacy.noNode", p!("path" => path.display())))
}

/// The text `privacy.<key>` with the numbers of this node.
fn words(lang: Lang, key: &str, n: &Node) -> String {
    let log = &n.config.log;
    let list: Vec<String> = (settings_of(&n.config).iter())
        .map(|(k, n)| format!("{k} ({n})"))
        .collect();
    let days = |d: u32| match d {
        1 => msg(lang, "privacy.day", &p!()),
        d => msg(lang, "privacy.days", &p!("n" => d)),
    };
    let key = match (key, log.ip_days) {
        ("log.keep" | "access.keep", 0) => "log.keepShort",
        ("access.keep", _) => "log.keep",
        _ => key,
    };
    let numbers =
        p!("days" => days(log.keep_days), "ip" => days(log.ip_days), "list" => list.join(", "));
    msg(lang, &format!("privacy.{key}"), &numbers)
}

/// The report of one node for programs; the texts are those for people, in their language.
fn node_json(n: &Node, lang: Lang) -> J {
    let t = |key: String| words(lang, &key, n);
    let data: Vec<J> = (KINDS.iter().filter(|id| applies(id, n)))
        .map(|id| {
            let mut o = json!({"id": id, "name": t(id.to_string()), "what": t(format!("{id}.what")),
                "where": t(format!("{id}.where")), "keep": t(format!("{id}.keep"))});
            if matches!(*id, "log" | "access") {
                o["days"] = json!(n.config.log.keep_days);
                o["ipDays"] = json!(n.config.log.ip_days);
            }
            o
        })
        .collect();
    let to: Vec<J> = (recipients_of(&n.config).iter())
        .map(|r| {
            json!({"id": r.id, "name": t(format!("to.{}", r.id)),
                "what": t(format!("to.{}.what", r.id)), "addresses": r.who})
        })
        .collect();
    let mut o = json!({"path": n.path, "mode": n.config.mode, "profile": n.config.profile,
        "data": data, "recipients": to, "off": off_of(&n.config)});
    if let Some((network, service)) = &n.place {
        o["network"] = json!(network);
        o["service"] = json!(service);
    }
    o
}

fn print_node(n: &Node, io: &mut Io) {
    let lang = io.lang;
    let t = |key: String| words(lang, &key, n);
    let name = match &n.place {
        Some((network, service)) => format!("{service} [{network}]  {}", n.path),
        None => n.path.clone(),
    };
    io.out(&format!("\n{name}"));
    let c = &n.config;
    let mode = msg(
        lang,
        &format!("privacy.mode.{}", c.mode),
        &p!("profile" => c.profile),
    );
    io.out(&format!("  {mode}"));
    io.out(&format!("\n  {}", msg(lang, "privacy.data", &p!())));
    for id in KINDS.iter().filter(|id| applies(id, n)) {
        io.out(&format!(
            "    {}: {}",
            t(id.to_string()),
            t(format!("{id}.what"))
        ));
        let (place, keep) = (t(format!("{id}.where")), t(format!("{id}.keep")));
        io.out(&format!(
            "      {}: {place}",
            msg(lang, "privacy.where", &p!())
        ));
        io.out(&format!(
            "      {}: {keep}",
            msg(lang, "privacy.keep", &p!())
        ));
    }
    io.out(&format!("\n  {}", msg(lang, "privacy.to", &p!())));
    for r in recipients_of(c) {
        let who = match r.who.is_empty() {
            true => String::new(),
            false => format!(" ({})", r.who.join(", ")),
        };
        let (name, what) = (t(format!("to.{}", r.id)), t(format!("to.{}.what", r.id)));
        io.out(&format!("    {name}{who}: {what}"));
    }
    let off: Vec<String> = (off_of(c).iter())
        .map(|id| t(format!("off.{id}")))
        .collect();
    if !off.is_empty() {
        let list = p!("list" => off.join(", "));
        io.out(&format!("\n  {}", msg(lang, "privacy.off", &list)));
    }
}

/// `alligator privacy report [<folder>…] [--json]`.
pub fn report_cmd(a: &Args, io: &mut Io) -> R<()> {
    let mut paths: Vec<PathBuf> = a.positional.iter().map(|x| io.path(x)).collect();
    if paths.is_empty() {
        // inside a project all of it, unless this folder is a node
        let here = io.cwd.clone();
        let project = project_dir(io).filter(|_| !here.join(NODE_FILES[1]).is_file());
        paths.push(project.unwrap_or(here));
    }
    let (mut nodes, mut apps) = (Vec::<Node>::new(), Vec::new());
    for path in &paths {
        let (found, users) = nodes_of(path, io)?;
        for n in found {
            if !nodes.iter().any(|x| x.dir == n.dir) {
                nodes.push(n);
            }
        }
        apps.extend(users);
    }
    let lang = io.lang;
    let open = |id: &'static str| (id, msg(lang, &format!("privacy.open.{id}"), &p!()));
    if flag(a, "json") {
        let open: Vec<J> = (OPEN.iter().map(|id| open(id)))
            .map(|(id, t)| json!({"id": id, "text": t}))
            .collect();
        let nodes: Vec<J> = nodes.iter().map(|n| node_json(n, lang)).collect();
        let all = json!({"v": 1, "nodes": nodes, "apps": apps, "open": open});
        io.out(&serde_json::to_string_pretty(&all).map_err(text)?);
        return Ok(());
    }
    io.out(&msg(lang, "privacy.title", &p!("n" => nodes.len())));
    io.out(&format!("\n{}", msg(lang, "privacy.open", &p!())));
    for (_, t) in OPEN.iter().map(|id| open(id)) {
        io.out(&format!("  {t}"));
    }
    for n in &nodes {
        print_node(n, io);
    }
    if !apps.is_empty() {
        let list = p!("list" => apps.join(", "));
        io.out(&format!("\n{}", msg(lang, "privacy.apps", &list)));
    }
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;

    /// The rows of SPEC 13.1 and of 13.3 every kind stands for.
    type Rows = (
        &'static str,
        &'static [&'static str],
        &'static [&'static str],
    );
    const ROWS: &[Rows] = &[
        ("connections", &["Peer-ID", "IP-Adressen"], &[]),
        ("log", &["Audit-Log"], &["Audit-Log"]),
        ("access", &["Audit-Log: Zugriffe"], &["Audit-Log: Zugriffe"]),
        ("tokens", &["Tokens"], &["Token-Cache"]),
        (
            "revocations",
            &["Widerrufe"],
            &["Widerrufe", "Wen der Knoten nach Widerrufen gefragt hat"],
        ),
        ("records", &["Adress-Records"], &["Adress-Records"]),
        (
            "invites",
            &["Einlösungen von Einladungen"],
            &["Einlösungen von Einladungen"],
        ),
        (
            "devices",
            &["Eigene Geräte"],
            &["Eigene Geräte", "Wartende Meldungen"],
        ),
        (
            "origin",
            &["Herkunft eigener Tokens"],
            &["Herkunft eigener Tokens"],
        ),
        (
            "renewals",
            &["Ausschlüsse aus dem Netz", "Wer ausgeschlossen wird"],
            &["Ausschlüsse aus dem Netz", "Wer ausgeschlossen wird"],
        ),
        (
            "settings",
            &["Einstellungen"],
            &["Einstellungen in `node.json`"],
        ),
        (
            "attempts",
            &["Gescheiterte Verbindungen"],
            &["Gescheiterte Verbindungen"],
        ),
        ("counters", &["Zähler für Grenzen"], &["Zähler für Grenzen"]),
        ("staticKeys", &[], &["Cache statischer ML-KEM-Schlüssel"]),
        ("dhtContacts", &["DHT: Kontakte"], &["DHT: Kontakte"]),
        (
            "dhtEntries",
            &["DHT: Einträge für andere"],
            &["DHT: Einträge für andere"],
        ),
        ("dhtQueries", &["DHT: Anfragen"], &["DHT: Anfragen"]),
        (
            "dhtVerify",
            &["DHT: Prüfungen mit `verify`"],
            &["DHT: geprüfte Peers mit `verify`"],
        ),
        (
            "mainline",
            &["Mainline-DHT", "Mainline-DHT: Kontakte"],
            &["Mainline-DHT"],
        ),
        ("relay", &["Relay"], &["Relay"]),
        ("load", &["Lastmeldungen"], &["Lastmeldungen"]),
        ("language", &["Sprache bei `$describe`"], &[]),
        ("contents", &["Inhalte der Aufrufe"], &[]),
    ];

    /// First column of the table below a heading of `spec/SPEC.md`, without `(seit …)` and the like.
    fn rows(spec: &str, heading: &str) -> Vec<String> {
        let (_, part) = spec.split_once(&format!("\n### {heading}")).unwrap();
        let part = part.split("\n### ").next().unwrap();
        (part.lines().filter_map(|l| l.strip_prefix("| ")).skip(1))
            .map(|l| l.split(" | ").next().unwrap())
            .map(|l| match l.rfind(" (") {
                Some(i) if l[i..].contains("seit ") => l[..i].to_string(),
                _ => l.to_string(),
            })
            .collect()
    }

    /// PLANUNG LF14: red if 13.1 or 13.3 has a row that is missing in the report, or the other way round.
    #[test]
    fn every_kind_of_data_of_the_spec_is_in_the_report() {
        let file = Path::new(env!("CARGO_MANIFEST_DIR")).join("../spec/SPEC.md");
        let spec = std::fs::read_to_string(file).unwrap().replace("\r\n", "\n");
        let ids: Vec<&str> = ROWS.iter().map(|r| r.0).collect();
        assert_eq!(ids, KINDS);
        let sorted = |mut v: Vec<String>| {
            v.sort();
            v
        };
        let of = |f: fn(&Rows) -> &'static [&'static str]| {
            sorted(ROWS.iter().flat_map(f).map(|x| x.to_string()).collect())
        };
        assert_eq!(sorted(rows(&spec, "13.1 ")), of(|r| r.1));
        let mut kept = rows(&spec, "13.3 ");
        // the only thing stored that says nothing about people
        kept.retain(|r| r != "Manifeste");
        assert_eq!(sorted(kept), of(|r| r.2));
    }

    #[test]
    fn only_host_and_port_of_an_address() {
        for (address, expected) in [
            ("/ip4/192.0.2.7/tcp/4100/alg-relay/x", "192.0.2.7:4100"),
            ("/ip6/2001:db8::1/udp/4100", "[2001:db8::1]:4100"),
            ("/dns4/a.example.org/tcp/443/tls/ws", "a.example.org:443"),
            ("https://user:word@a.example.org/x?y=z", "a.example.org"),
            ("http://a.example.org:8080", "a.example.org:8080"),
        ] {
            assert_eq!(host(address), expected, "{address}");
        }
    }
}
