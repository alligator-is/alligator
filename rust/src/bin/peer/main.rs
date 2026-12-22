//! Test peer for the interop tests (interop/run.ts), same arguments and same flow
//! as go/cmd/peer (also `--tokens n`, `--measure`, `--phase2`, `--his n` and
//! `--config node.json [--check]`).
//!
//! Access (PLANUNG 3.4): `--root <hex>` switches the server to closed mode with
//! this root (deadline `--admission-ms`); `--token <hex>` makes the client check access
//! and print "ok access" (flow as in js/src/bin/peer.ts).
//!
//! Revocation (PLANUNG 3.5): The server with `--root` polls revocations every `--poll-ms`;
//! the client with `--token`, `--root` and `--revocation <entry>` checks that echo is
//! rejected after the entry, and prints "ok revoked".
//!
//! Audit log (PLANUNG 3.6): The server with `--audit <dir>` writes its audit log there.
//!
//! Phase 3 acceptance (PLANUNG 5.3): The server with `--access <datalog>` takes these local
//! group rights and additionally offers `kontakte.put` (30) and `lb.addrs` (31). The
//! client with `--token` and `--example` checks the example from SPEC 8.9 ("ok example"),
//! with `--measure` only echo("hi") cold and warm with the token in HELLO ("ok token"). With
//! `--closed` (with or without `--token`) it expects the server to send no manifest and
//! to close ("ok closed <ms>").
//!
//! Node from node.json (PLANUNG 3b.0): The server with `--config` takes roots, mode,
//! `access.datalog`, limits and the stores next to the file (`node_from_config`); if
//! the config has local group rights, it also offers `kontakte.put` and `lb.addrs`.
//!
//! Admin API (PLANUNG 3b.1): The server with `--config` offers `admin.status`, `admin.peers`
//! and `admin.log`. The client with `--token` and `--admin` calls all three and prints
//! a line that must be the same in all languages ("ok admin …").
//!
//! Admin API write (PLANUNG 3b.2): The server with `--config` also offers the
//! writing methods. The client with `--token` and `--admin-write` calls a fixed
//! sequence and prints only codes and numbers ("ok write …"), the same in all languages.
//!
//! Local transport (PLANUNG 3b.3): The server with `--config` also listens on the
//! named pipe or Unix socket (`--local <path>`, otherwise the default address); there
//! every call is allowed without a token. The client with `--local <path>`, `--remote` and `--root`
//! adds the root locally, removes it again and prints a line, the same in all
//! languages ("ok local …").

mod phase2;

use alligator::*;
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

/// Offer the methods from the example in SPEC 8.9 (server with `--access`).
static WITH_EXAMPLE: AtomicBool = AtomicBool::new(false);
/// node.json with "mdns": false (mDNS then stays off, even with --mdns).
static MDNS_OFF: AtomicBool = AtomicBool::new(false);
/// pkarr relays from node.json ("pkarr"); `--pkarr` takes precedence.
static PKARR_RELAYS: std::sync::OnceLock<Vec<String>> = std::sync::OnceLock::new();

/// Offer the admin API (server with `--config`).
static ADMIN: std::sync::OnceLock<Arc<AdminState>> = std::sync::OnceLock::new();
/// Node from node.json (server with `--config`), for the writing admin API.
static NODE: std::sync::OnceLock<Arc<NodeSetup>> = std::sync::OnceLock::new();

/// Load balancing (PLANUNG 4e.4): `--work <text>` offers `lb.work`, `--work-fail <code>` makes
/// it answer that error, `--load` offers `node.load.get` and `node.load.watch` (13.5).
static WORK: std::sync::OnceLock<(String, u64)> = std::sync::OnceLock::new();
static LOAD: AtomicBool = AtomicBool::new(false);

/// Number of concurrent calls in the client (below the limit of 64).
const BURST: u64 = 50;

/// echo (8) returns the argument; callback (9) calls echo on the caller.
fn service() -> Arc<Service> {
    let mut methods = vec![
        ServiceMethod {
            name: "echo".into(),
            id: 8,
            describe: Some(Value::Map(vec![(
                text("desc"),
                text("returns the argument"),
            )])),
            handler: handler(|c: Call| async move {
                match c.args.as_slice() {
                    [v] => Ok(v.clone()),
                    _ => Err(call_error(CODE_BAD_REQUEST, Some("one argument"))),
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
        // invitations without .accept (the peer does not dial as a node)
        methods.extend(admin_invite_methods(n, a, ADMIN_INVITE_IDS, None));
    }
    if let Some((name, code)) = WORK.get() {
        let (name, code) = (name.clone(), *code);
        methods.push(ServiceMethod {
            name: "lb.work".into(),
            id: 32,
            describe: None,
            handler: handler(move |_c: Call| {
                let name = name.clone();
                async move {
                    if code != 0 {
                        return Err(call_error(code, None));
                    }
                    Ok(Value::Text(name))
                }
            }),
        });
    }
    if LOAD.load(Ordering::Relaxed) {
        methods.extend(load_methods(Arc::new(LoadMeter::new(None, 64, || 0))));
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
    // --config node.json (PLANUNG 3.2): seed, appKey, profile and address from the file.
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
            .unwrap_or_else(|| fail("seed missing or invalid")),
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
        _ => Profile::Pq, // default (SPEC 1.1)
    };
    // level from node.json (11.4), unless --level is given explicitly
    let level: u64 = arg(&args, "--level")
        .map(|l| l.parse().unwrap_or_else(|_| fail("level invalid")))
        .or_else(|| node.as_ref().map(|n| n.config.metadata as u64))
        .unwrap_or(0);
    let tokens: usize = arg(&args, "--tokens")
        .map(|t| {
            t.parse()
                .unwrap_or_else(|_| fail("number of tokens invalid"))
        })
        .unwrap_or(1);
    let measure = args.iter().any(|a| a == "--measure" || a == "-measure");
    let phase2 = args.iter().any(|a| a == "--phase2" || a == "-phase2");
    let his: Option<u64> =
        arg(&args, "--his").map(|n| n.parse().unwrap_or_else(|_| fail("--his invalid")));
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
    if let Some(w) = arg(&args, "--work") {
        let code = arg(&args, "--work-fail").map_or(0, |c| {
            c.parse().unwrap_or_else(|_| fail("--work-fail invalid"))
        });
        let _ = WORK.set((w, code));
    }
    LOAD.store(
        args.iter().any(|a| a == "--load" || a == "-load"),
        Ordering::Relaxed,
    );
    let listen = arg(&args, "--listen").or_else(|| {
        node.as_ref()
            .and_then(|n| n.config.listen.first())
            .and_then(|m| listen_host_port(m))
    });
    let root_arg =
        arg(&args, "--root").map(|r| hex_decode(&r).unwrap_or_else(|| fail("root invalid")));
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
            .map(|m| m.parse().unwrap_or_else(|_| fail("--admission-ms invalid")))
            .unwrap_or(10_000);
        new_access(&cfg, root, &local, Duration::from_millis(ms), false)
    });
    let poll_ms: u64 = arg(&args, "--poll-ms")
        .map(|m| m.parse().unwrap_or_else(|_| fail("--poll-ms invalid")))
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
                // --held: an own token (e.g. a zone, PLANUNG 4e.6); its ref goes into HELLO_R
                let held: Vec<TokenBundle> = arg(&args, "--held")
                    .map(|t| vec![token_arg(&t)])
                    .unwrap_or_default();
                (
                    Arc::new(move || RpcConfig {
                        access: access.clone(),
                        revocations: revs.clone(),
                        audit: audit.clone(),
                        lookup: Some(l.clone()),
                        tokens: held.clone(),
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
    } else if let Some(list) = arg(&args, "--balance") {
        let calls: usize = arg(&args, "--calls")
            .map_or(9, |n| n.parse().unwrap_or_else(|_| fail("--calls invalid")));
        // with --group only providers that prove one of the groups with a token of --root (4e.6)
        let access = root_arg
            .clone()
            .map(|root| new_access(&cfg, root, &[], Duration::from_secs(10), true));
        // --scoped-root <hex>=<g1,g2>: another root that only confirms these groups (PLANUNG BR9)
        if let (Some(a), Some(s)) = (&access, arg(&args, "--scoped-root")) {
            let (h, g) = s.split_once('=').unwrap_or((&s, ""));
            let id = hex_decode(h).unwrap_or_else(|| fail("--scoped-root invalid"));
            let scope = RootScope {
                prefixes: vec![],
                groups: g
                    .split(',')
                    .filter(|x| !x.is_empty())
                    .map(String::from)
                    .collect(),
            };
            let mut az = a.authorizer.lock().unwrap();
            add_root(&mut az, &id);
            set_root_scope(&mut az, &id, Some(&scope));
        }
        let group = arg(&args, "--group");
        println!(
            "{}",
            balance_client(cfg, hello, &list, calls, access, group).await
        );
    } else if let Some(t) = arg(&args, "--pkarr-find") {
        let target = parse_peer_id_text(&t).unwrap_or_else(|_| fail("peer ID invalid"));
        let relay = arg(&args, "--pkarr-relay").unwrap_or_else(|| fail("--pkarr-relay missing"));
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
        let target = parse_peer_id_text(&t).unwrap_or_else(|_| fail("peer ID invalid"));
        let at = arg(&args, "--mdns-at").map(|a| {
            use std::net::ToSocketAddrs;
            a.to_socket_addrs()
                .ok()
                .and_then(|mut i| i.next())
                .unwrap_or_else(|| fail("--mdns-at invalid"))
        });
        println!("{}", mdns_client(cfg, target, at).await);
    } else if let Some(path) = arg(&args, "--local") {
        let remote = parse_peer_id_text(&arg(&args, "--remote").unwrap_or_default())
            .unwrap_or_else(|_| fail("peer ID invalid"));
        let remote: &'static PeerId = Box::leak(Box::new(remote));
        let root = root_arg.unwrap_or_else(|| fail("--root missing"));
        println!("{}", local_client(&path, cfg, remote, root).await);
    } else if let Some(mut addr) = arg(&args, "--connect") {
        // --connect also as multiaddr /ip4|ip6|dns…/…/tcp/… (SPEC 2)
        if addr.starts_with('/') {
            parse_multiaddr(&addr).unwrap_or_else(|e| fail(&format!("--connect: {}", e.0)));
            addr = listen_host_port(&addr).unwrap_or_else(|| fail("--connect: host:port"));
        }
        let remote = parse_peer_id_text(&arg(&args, "--remote").unwrap_or_default())
            .unwrap_or_else(|_| fail("peer ID invalid"));
        let flag = |n: &str| args.iter().any(|a| a == n || *a == format!("-{n}"));
        // hex (only the token) or the text form `alt1…` with seal and key (11.2)
        let bundles: Vec<TokenBundle> = arg(&args, "--token")
            .map(|t| {
                if t.trim().to_ascii_lowercase().starts_with("alt1") {
                    parse_token_text(&t).unwrap_or_else(|| fail("token invalid"))
                } else {
                    TokenBundle {
                        token: hex_decode(&t).unwrap_or_else(|| fail("token invalid")),
                        seal: None,
                        root_pq_key: None,
                    }
                }
            })
            .into_iter()
            .collect();
        let remote: &'static PeerId = Box::leak(Box::new(remote));
        if let Some(t) = arg(&args, "--find") {
            let target = parse_peer_id_text(&t).unwrap_or_else(|_| fail("peer ID invalid"));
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
                let entry = hex_decode(&e).unwrap_or_else(|| fail("entry invalid"));
                let root = root_arg.unwrap_or_else(|| fail("--root missing"));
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
        fail("specify --listen, --connect or --local")
    }
}

/// Connection with the tokens in HELLO (Phase 3 acceptance, as in js/src/bin/peer.ts).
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

/// Example from SPEC 8.9.
/// Calls admin.status, admin.peers [false] and admin.log [0, false]. The line contains
/// only what must be the same in all languages (as in js/src/bin/peer.ts).
/// Local transport (as in js/src/bin/peer.ts) without a token: roots.ls, roots.add, roots.ls,
/// roots.remove, roots.ls and echo.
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
    let echo = run("echo", vec![text("local")]).await;
    // 3b.4: hash of $describe and a schema violation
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

/// Fixed sequence of the writing admin API (as in js/src/bin/peer.ts); an error prints
/// its code, a success 0 or a number from the result.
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
            let a = get(v, "address");
            let ip = a.split_once(':').is_some_and(|(h, port)| {
                h.split('.').count() == 4 && port.chars().all(|ch| ch.is_ascii_digit())
            });
            format!(
                "{}:{}:{}",
                get(v, "direction"),
                get(v, "open-calls"),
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
        get(&st, "profile"),
        get(&st, "metadata-level"),
        get(&st, "connections"),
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
        fail("callback not 403");
    }
    close_rpc(&c);
}

/// echo("hi") cold (with $manifest) and warm, with the token in HELLO.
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

/// mDNS (PLANUNG 4.6, same as in js/src/bin/peer.ts): find `target`, dial, echo.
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
            .unwrap_or_else(|e| fail(&format!("dial: {e:?}")));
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

/// pkarr (PLANUNG 4.7, same as in js/src/bin/peer.ts): fetch the entry from the relay, open it,
/// filter the addresses like foreign ones, dial and call echo.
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
            .unwrap_or_else(|e| fail(&format!("dial: {e:?}")));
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

/// Find addresses (PLANUNG 4.5, same as in js/src/bin/peer.ts): ask the node for the
/// record of `target`, take it over, filter, dial and call echo.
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
        .unwrap_or_else(|| fail("$lookup: no record"));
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
            .unwrap_or_else(|e| fail(&format!("dial: {e:?}")));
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

/// Closed mode (8.10): no manifest, connection closed; time in ms.
async fn closed_client(
    addr: &str,
    cfg: HandshakeConfig<'static>,
    remote: &'static PeerId,
    tokens: Vec<TokenBundle>,
) -> u128 {
    let c = open_with(addr, cfg, remote, tokens).await;
    let t0 = std::time::Instant::now();
    match remote_manifest(&c).await {
        Ok(_) => fail("manifest received"),
        Err(e) if e.code == CODE_CONNECTION_LOST => {}
        Err(e) => fail(&format!("error {e}")),
    }
    close_rpc(&c);
    t0.elapsed().as_millis()
}

fn new_access(
    cfg: &HandshakeConfig,
    root: Vec<u8>,
    local: &[AccessFact],
    admission: Duration,
    open: bool,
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
    create_access(az, open, store, admission)
}

/// `--held`/`--token`: hex (only the token) or the text form `alt1…` with seal and key (11.2).
fn token_arg(t: &str) -> TokenBundle {
    if t.trim().to_ascii_lowercase().starts_with("alt1") {
        parse_token_text(t).unwrap_or_else(|| fail("token invalid"))
    } else {
        TokenBundle {
            token: hex_decode(t).unwrap_or_else(|| fail("token invalid")),
            seal: None,
            root_pq_key: None,
        }
    }
}

/// Creates the settings of each connection (like `NodeConfig::rpc`).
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
            Arc::new(move |c: RpcConn| track_conn(&a, &c, "in"))
                as Arc<dyn Fn(RpcConn) + Send + Sync>
        }),
    };
    let svc = service();
    if let Some(path) = local_at {
        serve_local(&path, svc.clone(), node())
            .unwrap_or_else(|e| fail(&format!("local transport {path}: {e}")));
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
        // Register with the other node: keep the connection open, one $lookup (SPEC 4)
        let jr = parse_peer_id_text(&arg(&args, "--join-remote").unwrap_or_default())
            .unwrap_or_else(|_| fail("join: peer ID invalid"));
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
    // mDNS (4.6): only with --mdns; can be switched off in node.json with "mdns": false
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
            bind: (m != "multicast").then(|| m.parse().unwrap_or_else(|_| fail("--mdns invalid"))),
        })
        .await
        .unwrap_or_else(|e| fail(&format!("mDNS: {e}")));
        mdns_at = format!(" mdns={}", r.addr.port());
        _mdns = Some(r);
    }
    // pkarr (4.7): only with --pkarr or "pkarr" in node.json; the addresses of the own
    // record, then again every 45 min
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
        fail("HELLO_R does not match");
    }
    let level = sc.level;
    // Phase 2: own limit above 64, so that the 65th call reaches the server (429).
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
        // cold: $manifest and echo; warm: only echo (manifest in the cache)
        for _ in 0..2 {
            check(
                "echo",
                invoke_name(&c, "echo", vec![text("hi")]).await == Ok(text("hi")),
            );
        }
        if cfg.profile == Profile::Pq {
            // profile pq: one more setup with known keys (normal case, SPEC 4.1)
            let sc2 = connect_hello(addr, &cfg, &hello)
                .await
                .unwrap_or_else(|e| fail(&format!("second setup: {e}")));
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
        "unknown method",
        invoke(&c, 99, vec![]).await.err().map(|e| e.code) == Some(CODE_NOT_FOUND),
    );
    check(
        "echo without argument",
        invoke_name(&c, "echo", vec![]).await.err().map(|e| e.code) == Some(CODE_BAD_REQUEST),
    );
    let d = describe(&c).await;
    let want = Value::Map(vec![(
        text("echo"),
        Value::Map(vec![(text("desc"), text("returns the argument"))]),
    )]);
    check(
        &format!("$describe: {d:?}"),
        d.map(|x| encode_value(&x).ok()) == Ok(encode_value(&want).ok()),
    );
    check(
        "callback",
        invoke_name(&c, "callback", vec![text("back")]).await == Ok(text("back")),
    );
    // 50 concurrent calls: go out batched and come back batched.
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
        check("concurrent calls", t.await.unwrap_or(false));
    }
    let (m1, _) = sent_stats(&c);
    check(&format!("batching: {} messages", m1 - m0), m1 - m0 < BURST);
    println!("ok level={level}");
    close_rpc(&c);
}

/// Checks access like js/src/bin/peer.ts: first without a token (tokens apply per peer
/// while a connection is open, 8.5), then with the token in HELLO, then with `$present`.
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
    // 1. without a token: the server defers and closes after the deadline
    let c0 = open(vec![], vec![]).await;
    if code(invoke_name(&c0, "echo", vec![text("x")]).await) != CODE_CONNECTION_LOST {
        fail("not closed without token");
    }
    close_rpc(&c0);
    // 2. token in HELLO: echo allowed, callback 403
    let c1 = open(token_refs_of(std::slice::from_ref(&tok)), vec![tok.clone()]).await;
    if invoke_name(&c1, "echo", vec![text("hi")]).await != Ok(text("hi")) {
        fail("echo");
    }
    if code(invoke_name(&c1, "callback", vec![text("x")]).await) != CODE_FORBIDDEN {
        fail("callback not 403");
    }
    close_rpc(&c1);
    tokio::time::sleep(Duration::from_millis(200)).await; // server sees the connection closed
    // 3. supplied later with $present: the deferred call then goes through
    let c2 = open(vec![], vec![]).await;
    let c3 = c2.clone();
    let call = tokio::spawn(async move { invoke_name(&c3, "echo", vec![text("late")]).await });
    tokio::time::sleep(Duration::from_millis(100)).await;
    if let Err(e) = present_tokens(&c2, &[tok]).await {
        fail(&format!("$present: {e}"));
    }
    if call.await.ok() != Some(Ok(text("late"))) {
        fail("echo after $present");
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

/// echo works, entry at the client, echo 403 (as in js/src/bin/peer.ts).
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
        fail(&format!("entry: {}", res.code()));
    }
    let t0 = std::time::Instant::now();
    loop {
        let r = invoke_name(&c, "echo", vec![text("b")]).await;
        if r.as_ref().err().map(|e| e.code) == Some(CODE_FORBIDDEN) {
            break;
        }
        if t0.elapsed() > Duration::from_secs(3) {
            fail(&format!("not rejected after 3 s: {r:?}"));
        }
        tokio::time::sleep(Duration::from_millis(50)).await;
    }
    close_rpc(&c);
}

/// Distributes `calls` calls of `lb.work` round robin over exactly the given providers
/// (`host:port=peer,…`, dialed when needed) and prints the answers and each provider's state.
async fn balance_client(
    cfg: HandshakeConfig<'static>,
    hello: Hello,
    list: &str,
    calls: usize,
    access: Option<Arc<Access>>,
    group: Option<String>,
) -> String {
    let provs: Vec<(String, PeerId)> = list
        .split(',')
        .map(|x| {
            let (addr, peer) = x
                .split_once('=')
                .unwrap_or_else(|| fail("--balance: host:port=peer"));
            (
                addr.to_string(),
                parse_peer_id_text(peer).unwrap_or_else(|_| fail("peer ID invalid")),
            )
        })
        .collect();
    let table = Arc::new(provs.clone());
    let dial: DialFn = Arc::new(move |peer: PeerId| {
        let (table, hello, access) = (table.clone(), hello.clone(), access.clone());
        Box::pin(async move {
            let addr = table
                .iter()
                .find(|(_, p)| *p == peer)
                .map(|(a, _)| a.clone())
                .ok_or(PoolError::NoConn)?;
            let remote: &'static PeerId = Box::leak(Box::new(peer));
            let hs = HandshakeConfig {
                remote: Some(remote),
                ..cfg
            };
            let sc = connect_hello(addr.as_str(), &hs, &hello)
                .await
                .map_err(|e| PoolError::Dial(Arc::new(e)))?;
            Ok(serve_rpc(
                sc,
                None,
                RpcConfig {
                    access,
                    ..RpcConfig::default()
                },
            ))
        })
    });
    let b = create_balancer(BalancerOptions {
        providers: provs.iter().map(|(_, p)| p.clone()).collect(),
        only: true,
        dial: Some(dial),
        ..Default::default()
    });
    let rr = BalanceOptions {
        mode: Some("roundRobin".into()),
        needs: group.map(|g| Needs {
            must: Some(Requirement {
                groups: Some(vec![g.split(',').map(String::from).collect()]),
                ..Default::default()
            }),
            ..Default::default()
        }),
        ..Default::default()
    };
    let mut names = std::collections::BTreeSet::new();
    let mut ok = 0;
    for _ in 0..calls {
        match balanced_call(&b, "lb.work", vec![], &rr).await {
            Ok(Value::Text(t)) => {
                names.insert(t);
                ok += 1;
            }
            Ok(v) => fail(&format!("lb.work: {v:?}")),
            Err(e) => fail(&format!("lb.work: {}", e.code)),
        }
    }
    let mut states: Vec<String> = provs
        .iter()
        .map(|(_, p)| format!("{}:{}", peer_id_text(p), provider_state(&b, p)))
        .collect();
    states.sort();
    close_balancer(&b).await;
    format!(
        "balance ok={ok} answered={} states={}",
        names.into_iter().collect::<Vec<_>>().join(","),
        states.join(",")
    )
}
