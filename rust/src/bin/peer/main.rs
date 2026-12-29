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
//! group rights and additionally offers `contacts.put` (30) and `lb.addrs` (31). The
//! client with `--token` and `--example` checks the example from SPEC 8.9 ("ok example"),
//! with `--measure` only echo("hi") cold and warm with the token in HELLO ("ok token"). With
//! `--closed` (with or without `--token`) it expects the server to send no manifest and
//! to close ("ok closed <ms>").
//!
//! Node from node.json (PLANUNG 3b.0): The server with `--config` takes roots, mode,
//! `access.datalog`, limits and the stores next to the file (`node_from_config`); if
//! the config has local group rights, it also offers `contacts.put` and `lb.addrs`.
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

mod access;
mod admin;
mod describe;
mod discovery;
mod fast;
mod phase2;
mod quic;
mod serve;

use crate::access::{
    access_client, balance_client, new_access, new_revocations, revocation_client, token_arg,
};
use crate::admin::{
    admin_client, admin_write_client, closed_client, example_client, local_client, token_measure,
};
use crate::discovery::{find_client, mdns_client, pkarr_client};
use crate::serve::{Flow, RpcFn, client, serve};
use alligator::*;
use std::process::exit;
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{Arc, Mutex};
use std::time::Duration;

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
/// node.json without `mdns.answer` (mDNS then stays off, even with --mdns).
static MDNS_OFF: AtomicBool = AtomicBool::new(false);
/// pkarr relays from node.json ("pkarr"); `--pkarr` takes precedence.
static PKARR_RELAYS: std::sync::OnceLock<Vec<String>> = std::sync::OnceLock::new();

/// Offer the admin API (server with `--config`).
static ADMIN: std::sync::OnceLock<Arc<AdminState>> = std::sync::OnceLock::new();
/// Node from node.json (server with `--config`), for the writing admin API.
static NODE: std::sync::OnceLock<Arc<NodeSetup>> = std::sync::OnceLock::new();

/// Load balancing (PLANUNG 4e.4): `--work <text>` offers `lb.work`, `--work-fail <code>` makes
/// it answer that error, `--load` offers `node.load.get` and `node.load.watch` (12.5).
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
            describe: Some(json_value(&serde_json::json!({"desc": {
                "en": "returns the argument",
                "de": "gibt das Argument zurück",
                "fr": "renvoie l'argument",
            }}))),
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
    methods.extend(fast::methods());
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
            name: "contacts.put".into(),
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
    let fast = args.iter().any(|a| a == "--fast");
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
        net: None,
    };
    // QUIC without RPC (interop/quic.ts)
    if let Some(at) = arg(&args, "--quic-listen") {
        return quic::quic_server(&at, cfg, hello).await;
    }
    if let Some(to) = arg(&args, "--quic-connect") {
        let remote = arg(&args, "--remote").and_then(|r| parse_peer_id_text(&r).ok());
        let remote = remote.unwrap_or_else(|| fail("--remote missing or invalid"));
        let cfg = HandshakeConfig {
            remote: Some(Box::leak(Box::new(remote))),
            ..cfg
        };
        return match arg(&args, "--quic-half-open").and_then(|n| n.parse().ok()) {
            Some(n) => quic::quic_half_open(&to, n, cfg, hello).await,
            None => quic::quic_client(&to, cfg, hello).await,
        };
    }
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
        node.as_ref().is_some_and(|n| !n.config.mdns.answer),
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
                    // without node.json: the interop clients fetch the static key many times
                    // in a row from 127.0.0.1 (Q9)
                    Limits {
                        key_fetches_per_ip: 1_000_000,
                        ..DEFAULT_LIMITS
                    },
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
                max_days: None,
            };
            let mut az = a.authorizer.lock().unwrap();
            add_root(&mut az, &id);
            set_root_scope(&mut az, &id, Some(&scope));
        }
        let group = arg(&args, "--group");
        let paused = arg(&args, "--until-paused");
        println!(
            "{}",
            balance_client(cfg, hello, &list, calls, access, group, paused).await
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
                if lower_text(trim_text(&t)).starts_with("alt1") {
                    parse_token_text(&t).unwrap_or_else(|| fail("token invalid"))
                } else {
                    TokenBundle {
                        token: hex_decode(&t).unwrap_or_else(|| fail("token invalid")),
                        seal: None,
                        root_pq_key: None,
                        mandates: Vec::new(),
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
        if let Some(langs) = arg(&args, "--describe") {
            println!("{}", describe::client(&addr, cfg, remote, &langs).await);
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
        let flow = if fast {
            Flow::Fast
        } else if phase2 {
            Flow::Phase2
        } else {
            Flow::Calls { measure, his }
        };
        client(&addr, cfg, remote, hello, flow).await
    } else {
        fail("specify --listen, --connect or --local")
    }
}
