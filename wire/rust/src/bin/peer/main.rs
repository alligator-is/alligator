//! Test-Peer für die Interop-Tests (interop/run.ts), gleiche Argumente und gleicher Ablauf
//! wie go/cmd/peer (auch `--tokens n`, `--measure`, `--phase2`, `--his n` und
//! `--config node.json [--check]`).
//!
//! Zugang (PLANUNG 3.4): `--root <hex>` schaltet beim Server den geschlossenen Modus mit
//! diesem Root ein (Frist `--admission-ms`); `--token <hex>` lässt den Client den Zugang
//! prüfen und "ok access" ausgeben (Ablauf wie js/src/bin/peer.ts).
//!
//! Widerruf (PLANUNG 3.5): Der Server mit `--root` fragt alle `--poll-ms` Widerrufe ab;
//! der Client mit `--token`, `--root` und `--revocation <eintrag>` prüft, dass echo nach
//! dem Eintrag abgelehnt wird, und gibt "ok revoked" aus.
//!
//! Audit-Log (PLANUNG 3.6): Der Server mit `--audit <ordner>` schreibt sein Audit-Log dorthin.
//!
//! Abnahme Phase 3 (PLANUNG 5.3): Der Server mit `--access <datalog>` nimmt diese lokalen
//! Gruppenrechte und bietet zusätzlich `kontakte.put` (30) und `lb.addrs` (31) an. Der
//! Client mit `--token` und `--example` prüft das Beispiel aus SPEC 8.9 ("ok example"),
//! mit `--measure` nur echo("hi") kalt und warm mit dem Token im HELLO ("ok token"). Mit
//! `--closed` (mit oder ohne `--token`) erwartet er, dass der Server kein Manifest gibt und
//! schließt ("ok closed <ms>").
//!
//! Knoten aus node.json (PLANUNG 3b.0): Der Server mit `--config` nimmt Roots, Modus,
//! `access.datalog`, Grenzen und die Speicher neben der Datei (`node_from_config`); hat
//! die Konfiguration lokale Gruppenrechte, bietet er auch `kontakte.put` und `lb.addrs` an.
//!
//! Admin-API (PLANUNG 3b.1): Der Server mit `--config` bietet `admin.status`, `admin.peers`
//! und `admin.log` an. Der Client mit `--token` und `--admin` ruft alle drei auf und gibt
//! eine Zeile aus, die in allen Sprachen gleich sein muss ("ok admin …").
//!
//! Admin-API schreiben (PLANUNG 3b.2): Der Server mit `--config` bietet auch die
//! schreibenden Methoden an. Der Client mit `--token` und `--admin-write` ruft einen festen
//! Ablauf auf und gibt nur Codes und Zahlen aus ("ok write …"), gleich in allen Sprachen.
//!
//! Lokaler Transport (PLANUNG 3b.3): Der Server mit `--config` lauscht zusätzlich auf der
//! Named Pipe bzw. dem Unix-Socket (`--local <Pfad>`, sonst die Standardadresse); dort ist
//! jeder Aufruf ohne Token erlaubt. Der Client mit `--local <Pfad>`, `--remote` und `--root`
//! fügt den Root lokal hinzu, entfernt ihn wieder und gibt eine Zeile aus, gleich in allen
//! Sprachen ("ok local …").

mod phase2;

use alligator_wire::*;
use std::process::exit;
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{Arc, Mutex};
use std::time::Duration;
use tokio::net::TcpListener;

fn fail(msg: &str) -> ! {
    eprintln!("{msg}");
    exit(1)
}

fn arg(args: &[String], name: &str) -> Option<String> {
    args.iter()
        .position(|a| a == name || a == &format!("-{name}"))
        .and_then(|i| args.get(i + 1).cloned())
}

fn hex_decode(s: &str) -> Option<Vec<u8>> {
    if !s.len().is_multiple_of(2) {
        return None;
    }
    (0..s.len())
        .step_by(2)
        .map(|i| u8::from_str_radix(&s[i..i + 2], 16).ok())
        .collect()
}

fn text(s: &str) -> Value {
    Value::Text(s.into())
}

/// Methoden aus dem Beispiel in SPEC 8.9 anbieten (Server mit `--access`).
static WITH_EXAMPLE: AtomicBool = AtomicBool::new(false);
/// node.json mit "mdns": false (mDNS bleibt dann aus, auch mit --mdns).
static MDNS_OFF: AtomicBool = AtomicBool::new(false);
/// pkarr-Relays aus node.json ("pkarr"); `--pkarr` geht vor.
static PKARR_RELAYS: std::sync::OnceLock<Vec<String>> = std::sync::OnceLock::new();

/// Admin-API anbieten (Server mit `--config`).
static ADMIN: std::sync::OnceLock<Arc<AdminState>> = std::sync::OnceLock::new();
/// Knoten aus node.json (Server mit `--config`), für die schreibende Admin-API.
static NODE: std::sync::OnceLock<Arc<NodeSetup>> = std::sync::OnceLock::new();

/// Zahl gleichzeitiger Aufrufe im Client (unter der Grenze von 64).
const BURST: u64 = 50;

/// echo (8) gibt das Argument zurück; callback (9) ruft echo beim Aufrufer auf.
fn service() -> Arc<Service> {
    let mut methods = vec![
        ServiceMethod {
            name: "echo".into(),
            id: 8,
            describe: Some(Value::Map(vec![(
                text("desc"),
                text("gibt das Argument zurück"),
            )])),
            handler: handler(|c: Call| async move {
                match c.args.as_slice() {
                    [v] => Ok(v.clone()),
                    _ => Err(call_error(CODE_BAD_REQUEST, Some("ein Argument"))),
                }
            }),
        },
        ServiceMethod {
            name: "callback".into(),
            id: 9,
            describe: None,
            handler: handler(|c: Call| async move { invoke_name(&c.conn, "echo", c.args).await }),
        },
    ];
    methods.extend(phase2::methods());
    if let Some(a) = ADMIN.get() {
        methods.extend(admin_methods(a, ADMIN_IDS));
    }
    if let Some(n) = NODE.get() {
        methods.extend(admin_write_methods(n, ADMIN_WRITE_IDS));
    }
    if let (Some(n), Some(a)) = (NODE.get(), ADMIN.get()) {
        methods.extend(admin_privacy_methods(n, a, ADMIN_PRIVACY_IDS));
    }
    if WITH_EXAMPLE.load(Ordering::Relaxed) {
        methods.push(ServiceMethod {
            name: "kontakte.put".into(),
            id: 30,
            describe: None,
            handler: handler(|_c: Call| async move { Ok(Value::Null) }),
        });
        methods.push(ServiceMethod {
            name: "lb.addrs".into(),
            id: 31,
            describe: None,
            handler: handler(|_c: Call| async move { Ok(Value::Array(vec![])) }),
        });
    }
    create_service(methods).unwrap_or_else(|e| fail(&e.to_string()))
}

#[tokio::main]
async fn main() {
    let args: Vec<String> = std::env::args().collect();
    // --config node.json (PLANUNG 3.2): Seed, appKey, Profil und Adresse aus der Datei.
    let node = arg(&args, "--config").map(|p| {
        load_node_config(std::path::Path::new(&p)).unwrap_or_else(|e| {
            eprintln!("{e}");
            exit(2)
        })
    });
    if let Some(n) = &node
        && args.iter().any(|a| a == "--check" || a == "-check")
    {
        println!("{}", config_summary(n));
        return;
    }
    let seed: [u8; 32] = match &node {
        Some(n) => n.seed,
        None => arg(&args, "--seed")
            .and_then(|s| hex_decode(&s))
            .and_then(|b| b.try_into().ok())
            .unwrap_or_else(|| fail("Seed fehlt oder ungültig")),
    };
    let app_key: &'static str = Box::leak(
        node.as_ref()
            .map(|n| n.config.app_key.clone())
            .or_else(|| arg(&args, "--app-key"))
            .unwrap_or_else(|| "interop".into())
            .into_boxed_str(),
    );
    let seed: &'static [u8; 32] = Box::leak(Box::new(seed));
    let profile_arg = node
        .as_ref()
        .map(|n| n.config.profile.clone())
        .or_else(|| arg(&args, "--profile"));
    let profile = match profile_arg.as_deref() {
        Some("classic") => Profile::Classic,
        _ => Profile::Pq, // Standard (SPEC 1.1)
    };
    // Stufe aus node.json (11.4), außer --level steht ausdrücklich da
    let level: u64 = arg(&args, "--level")
        .map(|l| l.parse().unwrap_or_else(|_| fail("Stufe ungültig")))
        .or_else(|| node.as_ref().map(|n| n.config.metadata as u64))
        .unwrap_or(0);
    let tokens: usize = arg(&args, "--tokens")
        .map(|t| {
            t.parse()
                .unwrap_or_else(|_| fail("Zahl der Tokens ungültig"))
        })
        .unwrap_or(1);
    let measure = args.iter().any(|a| a == "--measure" || a == "-measure");
    let phase2 = args.iter().any(|a| a == "--phase2" || a == "-phase2");
    let his: Option<u64> =
        arg(&args, "--his").map(|n| n.parse().unwrap_or_else(|_| fail("--his ungültig")));
    let hello = Hello {
        features: level,
        token_refs: vec![vec![1; HASH_SIZE]; tokens],
        ..Hello::default()
    };
    let cfg = HandshakeConfig {
        profile,
        app_key,
        seed,
        remote: None,
        ephemeral: None,
        keys: None,
        kem_random: None,
    };
    let listen = arg(&args, "--listen").or_else(|| {
        node.as_ref()
            .and_then(|n| n.config.listen.first())
            .and_then(|m| listen_host_port(m))
    });
    let root_arg =
        arg(&args, "--root").map(|r| hex_decode(&r).unwrap_or_else(|| fail("Root ungültig")));
    let local = arg(&args, "--access")
        .map(|t| parse_access(&t).unwrap_or_else(|e| fail(&format!("{e:?}"))))
        .unwrap_or_default();
    let config_access = node.as_ref().is_some_and(|n| !n.access.is_empty());
    MDNS_OFF.store(
        node.as_ref().is_some_and(|n| !n.config.mdns),
        Ordering::Relaxed,
    );
    let _ = PKARR_RELAYS.set(
        node.as_ref()
            .map(|n| n.config.pkarr.clone())
            .unwrap_or_default(),
    );
    WITH_EXAMPLE.store(
        arg(&args, "--access").is_some() || config_access,
        Ordering::Relaxed,
    );
    let access = root_arg.clone().map(|root| {
        let ms: u64 = arg(&args, "--admission-ms")
            .map(|m| {
                m.parse()
                    .unwrap_or_else(|_| fail("--admission-ms ungültig"))
            })
            .unwrap_or(10_000);
        new_access(&cfg, root, &local, Duration::from_millis(ms))
    });
    let poll_ms: u64 = arg(&args, "--poll-ms")
        .map(|m| m.parse().unwrap_or_else(|_| fail("--poll-ms ungültig")))
        .unwrap_or(900_000);
    let revs = root_arg
        .clone()
        .map(|root| new_revocations(root, Duration::from_millis(poll_ms), None));
    if let Some(addr) = listen {
        let audit = arg(&args, "--audit").map(|d| {
            let o = AuditOptions {
                dir: Some(d.into()),
                ..Default::default()
            };
            let l = create_audit_log(o, now_ms()).unwrap_or_else(|e| fail(&e.to_string()));
            Arc::new(Mutex::new(l))
        });
        let mut local_at = None;
        let lookup;
        let (rpc, limits): (RpcFn, Limits) = match &node {
            Some(n) => {
                let setup = Arc::new(node_from_config(n, now_ms()).unwrap_or_else(|e| fail(&e)));
                let config = arg(&args, "--config").unwrap_or_default();
                let dir = std::path::Path::new(&config)
                    .parent()
                    .unwrap_or(std::path::Path::new("."));
                local_at = match arg(&args, "--local") {
                    Some(p) => Some(p),
                    None => config_local_path(&n.config.local, &setup.identity.peer_id, dir)
                        .unwrap_or_else(|e| fail(&e)),
                };
                let limits = setup.limits;
                let _ = ADMIN.set(create_admin(
                    setup.identity.peer_id.clone(),
                    cfg.profile,
                    level as u8,
                    Some(setup.audit.clone()),
                ));
                let _ = NODE.set(setup.clone());
                lookup = Some(setup.lookup.clone());
                (Arc::new(move || node_rpc_config(&setup)), limits)
            }
            None => {
                let id =
                    create_identity(cfg.seed, cfg.profile).unwrap_or_else(|e| fail(&e.to_string()));
                let l = create_lookup(id, create_address_book(0), vec![], 0);
                lookup = Some(l.clone());
                (
                    Arc::new(move || RpcConfig {
                        access: access.clone(),
                        revocations: revs.clone(),
                        audit: audit.clone(),
                        lookup: Some(l.clone()),
                        ..RpcConfig::default()
                    }),
                    DEFAULT_LIMITS,
                )
            }
        };
        let lookup = lookup.expect("lookup");
        if let Some(list) = arg(&args, "--announce") {
            let addrs = list
                .split(',')
                .filter(|x| !x.is_empty())
                .map(|m| parse_multiaddr(m).unwrap_or_else(|e| fail(&e.0)))
                .collect();
            set_announce(&lookup, addrs);
        }
        serve(&addr, cfg, hello, rpc, limits, local_at, lookup).await
    } else if let Some(t) = arg(&args, "--pkarr-find") {
        let target = parse_peer_id_text(&t).unwrap_or_else(|_| fail("Peer-ID ungültig"));
        let relay = arg(&args, "--pkarr-relay").unwrap_or_else(|| fail("--pkarr-relay fehlt"));
        println!(
            "{}",
            pkarr_client(
                cfg,
                target,
                &relay,
                args.iter()
                    .any(|a| a == "--dial-loopback" || a == "-dial-loopback")
            )
            .await
        );
    } else if let Some(t) = arg(&args, "--mdns-find") {
        let target = parse_peer_id_text(&t).unwrap_or_else(|_| fail("Peer-ID ungültig"));
        let at = arg(&args, "--mdns-at").map(|a| {
            use std::net::ToSocketAddrs;
            a.to_socket_addrs()
                .ok()
                .and_then(|mut i| i.next())
                .unwrap_or_else(|| fail("--mdns-at ungültig"))
        });
        println!("{}", mdns_client(cfg, target, at).await);
    } else if let Some(path) = arg(&args, "--local") {
        let remote = parse_peer_id_text(&arg(&args, "--remote").unwrap_or_default())
            .unwrap_or_else(|_| fail("Peer-ID ungültig"));
        let remote: &'static PeerId = Box::leak(Box::new(remote));
        let root = root_arg.unwrap_or_else(|| fail("--root fehlt"));
        println!("{}", local_client(&path, cfg, remote, root).await);
    } else if let Some(mut addr) = arg(&args, "--connect") {
        // --connect auch als Multiaddr /ip4|ip6|dns…/…/tcp/… (SPEC 2)
        if addr.starts_with('/') {
            parse_multiaddr(&addr).unwrap_or_else(|e| fail(&format!("--connect: {}", e.0)));
            addr = listen_host_port(&addr).unwrap_or_else(|| fail("--connect: host:port"));
        }
        let remote = parse_peer_id_text(&arg(&args, "--remote").unwrap_or_default())
            .unwrap_or_else(|_| fail("Peer-ID ungültig"));
        let flag = |n: &str| args.iter().any(|a| a == n || *a == format!("-{n}"));
        // hex (nur das Token) oder die Textform `alt1…` mit Siegel und Schlüssel (11.2)
        let bundles: Vec<TokenBundle> = arg(&args, "--token")
            .map(|t| {
                if t.trim().to_ascii_lowercase().starts_with("alt1") {
                    parse_token_text(&t).unwrap_or_else(|| fail("Token ungültig"))
                } else {
                    TokenBundle {
                        token: hex_decode(&t).unwrap_or_else(|| fail("Token ungültig")),
                        seal: None,
                        root_pq_key: None,
                    }
                }
            })
            .into_iter()
            .collect();
        let remote: &'static PeerId = Box::leak(Box::new(remote));
        if let Some(t) = arg(&args, "--find") {
            let target = parse_peer_id_text(&t).unwrap_or_else(|_| fail("Peer-ID ungültig"));
            println!(
                "{}",
                find_client(&addr, cfg, remote, target, flag("--dial-loopback")).await
            );
            return;
        }
        if flag("--closed") {
            let ms = closed_client(&addr, cfg, remote, bundles).await;
            println!("ok closed {ms}");
            return;
        }
        if let Some(tok) = bundles.first().cloned() {
            if flag("--admin-write") {
                println!("{}", admin_write_client(&addr, cfg, remote, tok).await);
                return;
            }
            if flag("--admin") {
                println!("{}", admin_client(&addr, cfg, remote, tok).await);
                return;
            }
            if flag("--example") {
                example_client(&addr, cfg, remote, tok).await;
                println!("ok example");
                return;
            }
            if measure {
                token_measure(&addr, cfg, remote, tok).await;
                println!("ok token");
                return;
            }
            if let Some(e) = arg(&args, "--revocation") {
                let entry = hex_decode(&e).unwrap_or_else(|| fail("Eintrag ungültig"));
                let root = root_arg.unwrap_or_else(|| fail("--root fehlt"));
                revocation_client(&addr, cfg, remote, tok, root, entry).await;
                println!("ok revoked");
                return;
            }
            access_client(&addr, cfg, remote, tok).await;
            println!("ok access");
            return;
        }
        client(&addr, cfg, remote, hello, measure, phase2, his).await
    } else {
        fail("--listen, --connect oder --local angeben")
    }
}

/// Verbindung mit den Tokens im HELLO (Abnahme Phase 3, wie js/src/bin/peer.ts).
async fn open_with(
    addr: &str,
    mut cfg: HandshakeConfig<'static>,
    remote: &'static PeerId,
    tokens: Vec<TokenBundle>,
) -> RpcConn {
    cfg.remote = Some(remote);
    let svc = service();
    let hello = Hello {
        manifest_hash: svc.manifest_hash.clone(),
        token_refs: token_refs_of(&tokens),
        ..Hello::default()
    };
    let sc = match addr.strip_prefix("local:") {
        Some(path) => connect_hello_local(path, &cfg, &hello).await,
        None => connect_hello(addr, &cfg, &hello).await,
    }
    .unwrap_or_else(|e| fail(&format!("Handshake: {e}")));
    serve_rpc(
        sc,
        Some(svc),
        RpcConfig {
            tokens,
            ..RpcConfig::default()
        },
    )
}

/// Beispiel aus SPEC 8.9.
/// Ruft admin.status, admin.peers [false] und admin.log [0, false] auf. Die Zeile enthält
/// nur, was in allen Sprachen gleich sein muss (wie js/src/bin/peer.ts).
/// Lokaler Transport (wie js/src/bin/peer.ts) ohne Token: roots.ls, roots.add, roots.ls,
/// roots.remove, roots.ls und echo.
async fn local_client(
    path: &str,
    cfg: HandshakeConfig<'static>,
    remote: &'static PeerId,
    root: Vec<u8>,
) -> String {
    let c = open_with(&format!("local:{path}"), cfg, remote, vec![]).await;
    let run = async |m: &str, args: Vec<Value>| match invoke_name(&c, m, args).await {
        Ok(v) => match v {
            Value::Array(a) => a.len().to_string(),
            Value::Null => "0".into(),
            Value::Text(t) => t,
            v => format!("{v:?}"),
        },
        Err(e) => e.code.to_string(),
    };
    let before = run("admin.roots.ls", vec![]).await;
    let add = run("admin.roots.add", vec![Value::Bytes(root.clone())]).await;
    let added = run("admin.roots.ls", vec![]).await;
    let remove = run("admin.roots.remove", vec![Value::Bytes(root)]).await;
    let after = run("admin.roots.ls", vec![]).await;
    let echo = run("echo", vec![text("lokal")]).await;
    // 3b.4: Hash von $describe und ein Verstoß gegen das Schema
    let d = describe(&c)
        .await
        .unwrap_or_else(|e| fail(&format!("$describe: {e:?}")));
    let sum = <sha2::Sha256 as sha2::Digest>::digest(encode_value(&d).unwrap());
    let d: String = sum[..8].iter().map(|b| format!("{b:02x}")).collect();
    let seed = Value::Map(vec![(text("seed"), text("x"))]);
    let bad = match invoke_name(&c, "admin.config.set", vec![seed]).await {
        Ok(_) => "0".to_string(),
        Err(e) => format!("{} {}", e.code, e.message.unwrap_or_default()),
    };
    close_rpc(&c);
    format!(
        "ok local roots={before}/{added}/{after} add={add} remove={remove} echo={echo} describe={d} schema={bad}"
    )
}

/// Fester Ablauf der schreibenden Admin-API (wie js/src/bin/peer.ts); ein Fehler gibt
/// seinen Code aus, ein Erfolg 0 oder eine Zahl aus dem Ergebnis.
async fn admin_write_client(
    addr: &str,
    cfg: HandshakeConfig<'static>,
    remote: &'static PeerId,
    tok: TokenBundle,
) -> String {
    let c = open_with(addr, cfg, remote, vec![tok]).await;
    fn get<'a>(v: &'a Value, k: &str) -> &'a Value {
        match v {
            Value::Map(m) => m
                .iter()
                .find(|(x, _)| *x == text(k))
                .map_or(&Value::Null, |(_, v)| v),
            _ => &Value::Null,
        }
    }
    fn count(v: &Value) -> String {
        match v {
            Value::Array(a) => a.len().to_string(),
            _ => "?".into(),
        }
    }
    fn zero(_: &Value) -> String {
        "0".into()
    }
    fn config(v: &Value) -> String {
        let mode = match get(v, "mode") {
            Value::Text(s) => s.clone(),
            _ => "?".into(),
        };
        match get(get(v, "limits"), "admissionS") {
            Value::Int(n) => format!("{mode}/{n}"),
            _ => format!("{mode}/?"),
        }
    }
    let map = |k: &str, v: Value| Value::Map(vec![(text(k), v)]);
    let arr = Value::Array;
    type Step = (&'static str, &'static str, Vec<Value>, fn(&Value) -> String);
    let calls: Vec<Step> = vec![
        ("roots", "admin.roots.ls", vec![], count),
        (
            "config.set",
            "admin.config.set",
            vec![map("limits", map("admissionS", Value::Int(2)))],
            zero,
        ),
        (
            "groups.set",
            "admin.groups.set",
            vec![
                text("ops"),
                arr(vec![text("echo")]),
                arr(vec![text("kontakte.")]),
            ],
            zero,
        ),
        ("groups", "admin.groups.ls", vec![], count),
        ("config", "admin.config.get", vec![], config),
        ("tokens", "admin.tokens.ls", vec![], count),
        (
            "rev",
            "admin.revocations.put",
            vec![Value::Bytes(vec![1, 2, 3])],
            zero,
        ),
    ];
    let mut out = Vec::new();
    for (label, m, args, f) in calls {
        let r = match invoke_name(&c, m, args).await {
            Ok(v) => f(&v),
            Err(e) if e.code != 0 && e.code != CODE_CONNECTION_LOST => e.code.to_string(),
            Err(e) => fail(&format!("{m}: {e}")),
        };
        out.push(format!("{label}={r}"));
    }
    close_rpc(&c);
    format!("ok write {}", out.join(" "))
}

async fn admin_client(
    addr: &str,
    cfg: HandshakeConfig<'static>,
    remote: &'static PeerId,
    tok: TokenBundle,
) -> String {
    let c = open_with(addr, cfg, remote, vec![tok]).await;
    let st = invoke_name(&c, "admin.status", vec![])
        .await
        .unwrap_or_else(|e| fail(&format!("admin.status: {e}")));
    let get = |v: &Value, k: &str| -> String {
        match v {
            Value::Map(m) => m
                .iter()
                .find(|(x, _)| *x == text(k))
                .map(|(_, v)| match v {
                    Value::Text(s) => s.clone(),
                    Value::Int(i) => i.to_string(),
                    o => format!("{o:?}"),
                })
                .unwrap_or_default(),
            _ => String::new(),
        }
    };
    async fn collect(c: &RpcConn, name: &str, args: Vec<Value>) -> (Vec<Value>, Value) {
        let s = open_stream_name(c, name, args)
            .await
            .unwrap_or_else(|e| fail(&format!("{name}: {e}")));
        let mut items = Vec::new();
        while let Some(v) = stream_recv(&s)
            .await
            .unwrap_or_else(|e| fail(&format!("{name}: {e}")))
        {
            items.push(v);
        }
        let r = stream_result(&s)
            .await
            .unwrap_or_else(|e| fail(&format!("{name}: {e}")));
        (items, r)
    }
    let (peers, np) = collect(&c, "admin.peers", vec![Value::Bool(false)]).await;
    let (log, nl) = collect(&c, "admin.log", vec![Value::Int(0), Value::Bool(false)]).await;
    close_rpc(&c);
    let num = |v: &Value| match v {
        Value::Int(i) => i.to_string(),
        o => format!("{o:?}"),
    };
    let p: Vec<String> = peers
        .iter()
        .map(|v| {
            let a = get(v, "adresse");
            let ip = a.split_once(':').is_some_and(|(h, port)| {
                h.split('.').count() == 4 && port.chars().all(|ch| ch.is_ascii_digit())
            });
            format!(
                "{}:{}:{}",
                get(v, "richtung"),
                get(v, "offene-aufrufe"),
                if ip { "ip" } else { "?" }
            )
        })
        .collect();
    let l: Vec<String> = log
        .iter()
        .map(|v| match v {
            Value::Array(e) => {
                let s = |x: &Value| match x {
                    Value::Text(t) => t.clone(),
                    o => format!("{o:?}"),
                };
                format!("{}:{}", s(&e[1]), s(&e[4]))
            }
            o => format!("{o:?}"),
        })
        .collect();
    format!(
        "ok admin {} {} s{} c{} peers={}[{}] log={}[{}]",
        get(&st, "version"),
        get(&st, "profil"),
        get(&st, "metadaten-stufe"),
        get(&st, "verbindungen"),
        num(&np),
        p.join(","),
        num(&nl),
        l.join(",")
    )
}

async fn example_client(
    addr: &str,
    cfg: HandshakeConfig<'static>,
    remote: &'static PeerId,
    tok: TokenBundle,
) {
    let c = open_with(addr, cfg, remote, vec![tok]).await;
    let r = invoke_name(&c, "kontakte.put", vec![text("k"), text("v")]).await;
    if r != Ok(Value::Null) {
        fail(&format!("kontakte.put: {r:?}"));
    }
    let r = invoke_name(&c, "lb.addrs", vec![]).await;
    if !matches!(r, Ok(Value::Array(_))) {
        fail(&format!("lb.addrs: {r:?}"));
    }
    if invoke_name(&c, "echo", vec![text("hi")]).await != Ok(text("hi")) {
        fail("echo");
    }
    let r = invoke_name(&c, "callback", vec![text("x")]).await;
    if r.err().map(|e| e.code) != Some(CODE_FORBIDDEN) {
        fail("callback nicht 403");
    }
    close_rpc(&c);
}

/// echo("hi") kalt (mit $manifest) und warm, mit dem Token im HELLO.
async fn token_measure(
    addr: &str,
    cfg: HandshakeConfig<'static>,
    remote: &'static PeerId,
    tok: TokenBundle,
) {
    let c = open_with(addr, cfg, remote, vec![tok]).await;
    for _ in 0..2 {
        if invoke_name(&c, "echo", vec![text("hi")]).await != Ok(text("hi")) {
            fail("echo");
        }
    }
    close_rpc(&c);
}

/// mDNS (PLANUNG 4.6, gleich wie in js/src/bin/peer.ts): `target` suchen, wählen, echo.
async fn mdns_client(
    mut cfg: HandshakeConfig<'static>,
    target: PeerId,
    at: Option<std::net::SocketAddr>,
) -> String {
    let addrs = find_mdns(MdnsFindOptions {
        k_net: net_key(cfg.app_key),
        peer: target.clone(),
        to: at,
        timeout: Duration::from_secs(3),
        now_ms: None,
    })
    .await
    .unwrap_or_else(|e| fail(&format!("mDNS: {e}")));
    if !addrs.is_empty() {
        let svc = service();
        let hello = Hello {
            manifest_hash: svc.manifest_hash.clone(),
            ..Hello::default()
        };
        let target: &'static PeerId = Box::leak(Box::new(target));
        cfg.remote = Some(target);
        let sc = connect_addrs(&addrs, &cfg, &hello)
            .await
            .unwrap_or_else(|e| fail(&format!("wählen: {e:?}")));
        let c = serve_rpc(sc, Some(svc), RpcConfig::default());
        let v = invoke_name(&c, "echo", vec![text("hi")])
            .await
            .unwrap_or_else(|e| fail(&format!("echo: {e}")));
        if v != text("hi") {
            fail("echo");
        }
        close_rpc(&c);
    }
    format!("ok mdns addrs={}", addrs.len())
}

/// pkarr (PLANUNG 4.7, gleich wie in js/src/bin/peer.ts): Eintrag vom Relay holen, öffnen,
/// Adressen wie fremde filtern, wählen und echo aufrufen.
async fn pkarr_client(
    mut cfg: HandshakeConfig<'static>,
    target: PeerId,
    relay: &str,
    loopback: bool,
) -> String {
    let Some(payload) = fetch_pkarr(relay, &target)
        .await
        .unwrap_or_else(|e| fail(&format!("pkarr: {e}")))
    else {
        return "ok pkarr none".into();
    };
    let addrs = match open_pkarr(
        &payload,
        &target,
        &net_key(cfg.app_key),
        now_ms() as u64 * 1000,
    ) {
        Ok((a, _)) => a,
        Err(e) => return format!("ok pkarr error={e}"),
    };
    let dialable = if loopback {
        addrs.clone()
    } else {
        dialable_foreign_addrs(&addrs)
    };
    if !dialable.is_empty() {
        let svc = service();
        let hello = Hello {
            manifest_hash: svc.manifest_hash.clone(),
            ..Hello::default()
        };
        let target: &'static PeerId = Box::leak(Box::new(target));
        cfg.remote = Some(target);
        let sc = connect_addrs(&dialable, &cfg, &hello)
            .await
            .unwrap_or_else(|e| fail(&format!("wählen: {e:?}")));
        let c = serve_rpc(sc, Some(svc), RpcConfig::default());
        let v = invoke_name(&c, "echo", vec![text("hi")])
            .await
            .unwrap_or_else(|e| fail(&format!("echo: {e}")));
        if v != text("hi") {
            fail("echo");
        }
        close_rpc(&c);
    }
    format!("ok pkarr addrs={} dialable={}", addrs.len(), dialable.len())
}

/// Adressen finden (PLANUNG 4.5, gleich wie in js/src/bin/peer.ts): den Knoten nach dem
/// Record von `target` fragen, übernehmen, filtern, wählen und echo aufrufen.
async fn find_client(
    addr: &str,
    mut cfg: HandshakeConfig<'static>,
    remote: &'static PeerId,
    target: PeerId,
    loopback: bool,
) -> String {
    let svc = service();
    let hello = Hello {
        manifest_hash: svc.manifest_hash.clone(),
        ..Hello::default()
    };
    cfg.remote = Some(remote);
    let sc = connect_hello(addr, &cfg, &hello)
        .await
        .unwrap_or_else(|e| fail(&format!("Handshake: {e}")));
    let c = serve_rpc(sc, Some(svc.clone()), RpcConfig::default());
    let recs = lookup_peer(&c, &target)
        .await
        .unwrap_or_else(|e| fail(&format!("$lookup: {e}")));
    let list = Value::Array(recs.into_iter().map(Value::Bytes).collect());
    let r = take_lookup_result(&mut create_address_book(0), &target, &list, now_ms() as u64)
        .unwrap_or_else(|| fail("$lookup: kein Record"));
    close_rpc(&c);
    let dialable = if loopback {
        r.addrs.clone()
    } else {
        dialable_foreign_addrs(&r.addrs)
    };
    if !dialable.is_empty() {
        let target: &'static PeerId = Box::leak(Box::new(target));
        cfg.remote = Some(target);
        let sc2 = connect_addrs(&dialable, &cfg, &hello)
            .await
            .unwrap_or_else(|e| fail(&format!("wählen: {e:?}")));
        let c2 = serve_rpc(sc2, Some(svc), RpcConfig::default());
        let v = invoke_name(&c2, "echo", vec![text("hi")])
            .await
            .unwrap_or_else(|e| fail(&format!("echo: {e}")));
        if v != text("hi") {
            fail("echo");
        }
        close_rpc(&c2);
    }
    format!(
        "ok find addrs={} dialable={}",
        r.addrs.len(),
        dialable.len()
    )
}

/// Geschlossener Modus (8.10): kein Manifest, Verbindung zu; Zeit in ms.
async fn closed_client(
    addr: &str,
    cfg: HandshakeConfig<'static>,
    remote: &'static PeerId,
    tokens: Vec<TokenBundle>,
) -> u128 {
    let c = open_with(addr, cfg, remote, tokens).await;
    let t0 = std::time::Instant::now();
    match remote_manifest(&c).await {
        Ok(_) => fail("Manifest erhalten"),
        Err(e) if e.code == CODE_CONNECTION_LOST => {}
        Err(e) => fail(&format!("Fehler {e}")),
    }
    close_rpc(&c);
    t0.elapsed().as_millis()
}

fn new_access(
    cfg: &HandshakeConfig,
    root: Vec<u8>,
    local: &[AccessFact],
    admission: Duration,
) -> Arc<Access> {
    let id = create_identity(cfg.seed, cfg.profile).unwrap_or_else(|e| fail(&e.to_string()));
    let az = new_authorizer(
        cfg.profile,
        &id.peer_id.0,
        &[root],
        local,
        DEFAULT_AUTHORIZER_LIMITS,
        &[],
    )
    .unwrap_or_else(|e| fail(&e.0));
    let store =
        create_token_store(None, DEFAULT_TOKEN_STORE_SIZE).unwrap_or_else(|e| fail(&e.to_string()));
    create_access(az, false, store, admission)
}

/// Erzeugt die Einstellungen jeder Verbindung (wie `NodeConfig::rpc`).
type RpcFn = Arc<dyn Fn() -> RpcConfig + Send + Sync>;

async fn serve(
    addr: &str,
    cfg: HandshakeConfig<'static>,
    hello: Hello,
    rpc: RpcFn,
    limits: Limits,
    local_at: Option<String>,
    lookup: Arc<Lookup>,
) {
    let args: Vec<String> = std::env::args().collect();
    let id = create_identity(cfg.seed, cfg.profile).unwrap_or_else(|e| fail(&e.to_string()));
    let ln = TcpListener::bind(addr)
        .await
        .unwrap_or_else(|e| fail(&e.to_string()));
    let node = || NodeConfig {
        handshake: cfg,
        accept: AcceptOptions::default(),
        hello: hello.clone(),
        limits,
        rpc: rpc.clone(),
        on_conn: ADMIN.get().map(|a| {
            let a = a.clone();
            Arc::new(move |c: RpcConn| track_conn(&a, &c, "ein"))
                as Arc<dyn Fn(RpcConn) + Send + Sync>
        }),
    };
    let svc = service();
    if let Some(path) = local_at {
        serve_local(&path, svc.clone(), node())
            .unwrap_or_else(|e| fail(&format!("lokaler Transport {path}: {e}")));
    }
    let bound = ln.local_addr().unwrap();
    if args
        .iter()
        .any(|a| a == "--announce-self" || a == "-announce-self")
    {
        let proto = if bound.is_ipv4() { "ip4" } else { "ip6" };
        let m = format!("/{proto}/{}/tcp/{}", bound.ip(), bound.port());
        set_announce(
            &lookup,
            vec![parse_multiaddr(&m).unwrap_or_else(|e| fail(&e.0))],
        );
    }
    let mut _join = None;
    if let Some(join) = arg(&args, "--join") {
        // Beim anderen Knoten anmelden: Verbindung offen lassen, einmal $lookup (SPEC 4)
        let jr = parse_peer_id_text(&arg(&args, "--join-remote").unwrap_or_default())
            .unwrap_or_else(|_| fail("join: Peer-ID ungültig"));
        let jr: &'static PeerId = Box::leak(Box::new(jr));
        let mut jc = cfg;
        jc.remote = Some(jr);
        let h = Hello {
            features: hello.features,
            manifest_hash: svc.manifest_hash.clone(),
            ..Hello::default()
        };
        let sc = connect_hello(&join, &jc, &h)
            .await
            .unwrap_or_else(|e| fail(&format!("join: {e}")));
        let j = serve_rpc(sc, Some(svc.clone()), rpc());
        lookup_peer(&j, jr)
            .await
            .unwrap_or_else(|e| fail(&format!("join: {e}")));
        _join = Some(j);
    }
    // mDNS (4.6): nur mit --mdns; in node.json abschaltbar mit "mdns": false
    let mut mdns_at = String::new();
    let mut _mdns = None;
    if let Some(m) = arg(&args, "--mdns")
        && !MDNS_OFF.load(Ordering::Relaxed)
    {
        let ip = bound.ip().to_string();
        let r = serve_mdns(MdnsServeOptions {
            k_net: net_key(cfg.app_key),
            peer: id.peer_id.clone(),
            tcp_port: bound.port(),
            ips: Arc::new(move || local_ips(&ip)),
            bind: (m != "multicast").then(|| m.parse().unwrap_or_else(|_| fail("--mdns ungültig"))),
        })
        .await
        .unwrap_or_else(|e| fail(&format!("mDNS: {e}")));
        mdns_at = format!(" mdns={}", r.addr.port());
        _mdns = Some(r);
    }
    // pkarr (4.7): nur mit --pkarr oder "pkarr" in node.json; die Adressen des eigenen
    // Records, danach alle 45 min neu
    let relays = arg(&args, "--pkarr")
        .map(|r| vec![r])
        .unwrap_or_else(|| PKARR_RELAYS.get().cloned().unwrap_or_default());
    let mut pkarr_at = String::new();
    if !relays.is_empty() {
        let publish = {
            let id = Arc::new(
                create_identity(cfg.seed, cfg.profile).unwrap_or_else(|e| fail(&e.to_string())),
            );
            let (lookup, relays) = (lookup.clone(), relays.clone());
            let k_net = net_key(cfg.app_key);
            move || {
                let (lookup, id, relays, k_net) =
                    (lookup.clone(), id.clone(), relays.clone(), k_net.clone());
                async move {
                    let mut nonce = [0u8; 12];
                    getrandom::fill(&mut nonce).map_err(|e| e.to_string())?;
                    let payload = create_pkarr(
                        &id,
                        &k_net,
                        &announce(&lookup),
                        now_ms() as u64 * 1000,
                        &nonce,
                    )?;
                    for r in &relays {
                        publish_pkarr(r, &id.peer_id, &payload).await?;
                    }
                    Ok::<(), String>(())
                }
            }
        };
        publish()
            .await
            .unwrap_or_else(|e| fail(&format!("pkarr: {e}")));
        tokio::spawn(async move {
            loop {
                tokio::time::sleep(PKARR_REPUBLISH).await;
                let _ = publish().await;
            }
        });
        pkarr_at = format!(" pkarr={}", relays.len());
    }
    println!(
        "listening {} {}{}{}",
        bound,
        peer_id_text(&id.peer_id),
        mdns_at,
        pkarr_at
    );
    serve_listener(ln, svc, node()).await
}

async fn client(
    addr: &str,
    mut cfg: HandshakeConfig<'static>,
    remote: &PeerId,
    mut hello: Hello,
    measure: bool,
    phase2: bool,
    his: Option<u64>,
) {
    let remote: &'static PeerId = Box::leak(Box::new(remote.clone()));
    cfg.remote = Some(remote);
    let svc = service();
    hello.manifest_hash = svc.manifest_hash.clone();
    let sc = connect_hello(addr, &cfg, &hello)
        .await
        .unwrap_or_else(|e| fail(&format!("Handshake: {e}")));
    let rh = sc.remote_hello.clone().unwrap_or_default();
    if rh.token_refs.len() != hello.token_refs.len() || rh.manifest_hash != svc.manifest_hash {
        fail("HELLO_R passt nicht");
    }
    let level = sc.level;
    // Phase 2: eigene Grenze über 64, damit der 65. Aufruf beim Server ankommt (429).
    let c = serve_rpc(
        sc,
        Some(svc),
        RpcConfig {
            max_outbound: 128,
            ..RpcConfig::default()
        },
    );
    if phase2 {
        phase2::client(&c)
            .await
            .unwrap_or_else(|e| fail(&format!("Phase 2: {e}")));
        println!("ok phase2");
        close_rpc(&c);
        return;
    }
    if let Some(n) = his {
        phase2::his(&c, n).await.unwrap_or_else(|e| fail(&e));
        println!("ok his");
        close_rpc(&c);
        return;
    }
    let check = |what: &str, ok: bool| {
        if !ok {
            fail(what)
        }
    };
    if measure {
        // kalt: $manifest und echo; warm: nur echo (Manifest im Cache)
        for _ in 0..2 {
            check(
                "echo",
                invoke_name(&c, "echo", vec![text("hi")]).await == Ok(text("hi")),
            );
        }
        if cfg.profile == Profile::Pq {
            // Profil pq: noch ein Aufbau mit bekannten Schlüsseln (Normalfall, SPEC 4.1)
            let sc2 = connect_hello(addr, &cfg, &hello)
                .await
                .unwrap_or_else(|e| fail(&format!("zweiter Aufbau: {e}")));
            drop(sc2);
        }
        println!("ok level={level}");
        close_rpc(&c);
        return;
    }
    for i in 0..100 {
        check(
            &format!("echo {i}"),
            invoke(&c, 8, vec![text("hi")]).await == Ok(text("hi")),
        );
    }
    let values = vec![
        text("hi"),
        Value::Map(vec![
            (Value::Int(7), Value::Bool(false)),
            (
                text("a"),
                Value::Array(vec![
                    Value::Int(1),
                    Value::Int(-2),
                    Value::Float(1.5),
                    Value::Null,
                    Value::Bool(true),
                    Value::Bytes(vec![1, 2, 3]),
                ]),
            ),
            (text("b"), text("ü")),
        ]),
        Value::Bytes(vec![0xab; 60000]),
    ];
    for v in values {
        let r = invoke_name(&c, "echo", vec![v.clone()]).await;
        check(
            &format!("echo: {r:?}"),
            r.map(|x| encode_value(&x).ok()) == Ok(encode_value(&v).ok()),
        );
    }
    check(
        "unbekannte Methode",
        invoke(&c, 99, vec![]).await.err().map(|e| e.code) == Some(CODE_NOT_FOUND),
    );
    check(
        "echo ohne Argument",
        invoke_name(&c, "echo", vec![]).await.err().map(|e| e.code) == Some(CODE_BAD_REQUEST),
    );
    let d = describe(&c).await;
    let want = Value::Map(vec![(
        text("echo"),
        Value::Map(vec![(text("desc"), text("gibt das Argument zurück"))]),
    )]);
    check(
        &format!("$describe: {d:?}"),
        d.map(|x| encode_value(&x).ok()) == Ok(encode_value(&want).ok()),
    );
    check(
        "callback",
        invoke_name(&c, "callback", vec![text("zurück")]).await == Ok(text("zurück")),
    );
    // 50 gleichzeitige Aufrufe: gehen gebündelt hinaus und kommen gebündelt zurück.
    let (m0, _) = sent_stats(&c);
    let tasks: Vec<_> = (0..BURST)
        .map(|i| {
            let c = c.clone();
            tokio::spawn(async move {
                invoke(&c, 8, vec![Value::Int(i as i128)]).await == Ok(Value::Int(i as i128))
            })
        })
        .collect();
    for t in tasks {
        check("gleichzeitige Aufrufe", t.await.unwrap_or(false));
    }
    let (m1, _) = sent_stats(&c);
    check(
        &format!("Bündelung: {} Nachrichten", m1 - m0),
        m1 - m0 < BURST,
    );
    println!("ok level={level}");
    close_rpc(&c);
}

/// Prüft den Zugang wie js/src/bin/peer.ts: zuerst ohne Token (Tokens gelten pro Peer,
/// solange eine Verbindung offen ist, 8.5), dann mit Token im HELLO, dann mit `$present`.
async fn access_client(
    addr: &str,
    mut cfg: HandshakeConfig<'static>,
    remote: &PeerId,
    tok: TokenBundle,
) {
    let remote: &'static PeerId = Box::leak(Box::new(remote.clone()));
    cfg.remote = Some(remote);
    let svc = service();
    let open = |refs: Vec<Vec<u8>>, tokens: Vec<TokenBundle>| {
        let (cfg, svc) = (&cfg, svc.clone());
        async move {
            let hello = Hello {
                manifest_hash: svc.manifest_hash.clone(),
                token_refs: refs,
                ..Hello::default()
            };
            let sc = connect_hello(addr, cfg, &hello)
                .await
                .unwrap_or_else(|e| fail(&format!("Handshake: {e}")));
            serve_rpc(
                sc,
                Some(svc),
                RpcConfig {
                    tokens,
                    ..RpcConfig::default()
                },
            )
        }
    };
    let code = |r: Result<Value, CallError>| r.err().map_or(0, |e| e.code);
    // 1. ohne Token: der Server stellt zurück und schließt nach der Frist
    let c0 = open(vec![], vec![]).await;
    if code(invoke_name(&c0, "echo", vec![text("x")]).await) != CODE_CONNECTION_LOST {
        fail("ohne Token nicht geschlossen");
    }
    close_rpc(&c0);
    // 2. Token im HELLO: echo erlaubt, callback 403
    let c1 = open(token_refs_of(std::slice::from_ref(&tok)), vec![tok.clone()]).await;
    if invoke_name(&c1, "echo", vec![text("hi")]).await != Ok(text("hi")) {
        fail("echo");
    }
    if code(invoke_name(&c1, "callback", vec![text("x")]).await) != CODE_FORBIDDEN {
        fail("callback nicht 403");
    }
    close_rpc(&c1);
    tokio::time::sleep(Duration::from_millis(200)).await; // Server sieht die Verbindung zu
    // 3. nachgereicht mit $present: der zurückgestellte Aufruf kommt danach durch
    let c2 = open(vec![], vec![]).await;
    let c3 = c2.clone();
    let call = tokio::spawn(async move { invoke_name(&c3, "echo", vec![text("spät")]).await });
    tokio::time::sleep(Duration::from_millis(100)).await;
    if let Err(e) = present_tokens(&c2, &[tok]).await {
        fail(&format!("$present: {e}"));
    }
    if call.await.ok() != Some(Ok(text("spät"))) {
        fail("echo nach $present");
    }
    close_rpc(&c2);
}

fn new_revocations(
    root: Vec<u8>,
    poll: Duration,
    pq_key: Option<Vec<u8>>,
) -> Arc<Mutex<RevocationStore>> {
    let cfg = vec![RevocationRootConfig {
        root_id: root,
        root_pq_key: pq_key,
    }];
    let s = create_revocation_store(cfg, None, poll, 0).unwrap_or_else(|e| fail(&e.to_string()));
    Arc::new(Mutex::new(s))
}

fn now_secs() -> i64 {
    std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .map_or(0, |d| d.as_secs() as i64)
}

/// echo geht, Eintrag beim Client, echo 403 (wie js/src/bin/peer.ts).
async fn revocation_client(
    addr: &str,
    mut cfg: HandshakeConfig<'static>,
    remote: &PeerId,
    tok: TokenBundle,
    root: Vec<u8>,
    entry: Vec<u8>,
) {
    let remote: &'static PeerId = Box::leak(Box::new(remote.clone()));
    cfg.remote = Some(remote);
    let svc = service();
    let store = new_revocations(root, Duration::from_secs(3600), tok.root_pq_key.clone());
    let hello = Hello {
        manifest_hash: svc.manifest_hash.clone(),
        token_refs: token_refs_of(std::slice::from_ref(&tok)),
        ..Hello::default()
    };
    let sc = connect_hello(addr, &cfg, &hello)
        .await
        .unwrap_or_else(|e| fail(&format!("Handshake: {e}")));
    let c = serve_rpc(
        sc,
        Some(svc),
        RpcConfig {
            tokens: vec![tok],
            revocations: Some(store.clone()),
            ..RpcConfig::default()
        },
    );
    if invoke_name(&c, "echo", vec![text("a")]).await != Ok(text("a")) {
        fail("echo");
    }
    let (res, _) = add_revocation(&mut store.lock().unwrap(), &entry, now_secs());
    if res != RevocationResult::Ok {
        fail(&format!("Eintrag: {}", res.code()));
    }
    let t0 = std::time::Instant::now();
    loop {
        let r = invoke_name(&c, "echo", vec![text("b")]).await;
        if r.as_ref().err().map(|e| e.code) == Some(CODE_FORBIDDEN) {
            break;
        }
        if t0.elapsed() > Duration::from_secs(3) {
            fail(&format!("nach 3 s nicht abgelehnt: {r:?}"));
        }
        tokio::time::sleep(Duration::from_millis(50)).await;
    }
    close_rpc(&c);
}
