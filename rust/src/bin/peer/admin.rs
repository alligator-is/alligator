//! Admin part of the test peer (PLANUNG 3b.1–3b.3, 5.3): the client flows of the example,
//! the admin API, the local transport and the closed mode.

use crate::{fail, service, text};
use alligator::*;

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
pub(crate) async fn local_client(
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
pub(crate) async fn admin_write_client(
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
                arr(vec![text("contacts.")]),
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

pub(crate) async fn admin_client(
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

pub(crate) async fn example_client(
    addr: &str,
    cfg: HandshakeConfig<'static>,
    remote: &'static PeerId,
    tok: TokenBundle,
) {
    let c = open_with(addr, cfg, remote, vec![tok]).await;
    let r = invoke_name(&c, "contacts.put", vec![text("k"), text("v")]).await;
    if r != Ok(Value::Null) {
        fail(&format!("contacts.put: {r:?}"));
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
pub(crate) async fn token_measure(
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
/// Closed mode (8.10): no manifest, connection closed; time in ms.
pub(crate) async fn closed_client(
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
