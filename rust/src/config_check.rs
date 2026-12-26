//! Validation of a parsed `node.json` (same in TS, Go and Rust, `vectors/config.json`).

use crate::config::{
    AddIssue, ConfigIssue, HW_CPU, HW_GPU, HW_NET, HW_TOP, InviteConfig, LIMITS, MAX_ANNOUNCE,
    MAX_PKARR_RELAYS, MAX_RELAY_USE, MAX_TRUSTED_PROXIES, MAX_WS_ORIGINS, MdnsConfig, NatConfig,
    NodeConfigFile, RootEntry, TOP_KEYS, WsConfig, WsTls, check_root_groups, check_root_scope,
    default_node_limits,
};
use crate::config_values::{
    check_int, is_listen_addr, is_origin, is_proxy_url, is_quic_listen, is_relay_url,
    is_trusted_proxy, ws_listen,
};
use crate::roots::{parse_root_id_text, root_id_profile, root_id_text};
use serde_json::Value as J;

/// The parts of `"nat"` (PLANUNG Y1).
pub const NAT_KEYS: [&str; 3] = ["observe", "dialback", "punch"];
/// The parts of `"mdns"` (PLANUNG VM22).
pub const MDNS_KEYS: [&str; 2] = ["answer", "ask"];

/// `true` (all parts), `false` (none) or an object of the parts `keys`; missing: `default`
/// for the key and for each part of an object (`nat`: on; `mdns`: off).
fn bool_parts<const N: usize>(
    v: Option<&J>,
    key: &str,
    keys: [&str; N],
    default: bool,
    add: &mut AddIssue,
) -> [bool; N] {
    let mut out = [default; N];
    match v {
        None => {}
        Some(J::Bool(b)) => out = [*b; N],
        Some(J::Object(m)) => {
            for (k, x) in m {
                let Some(i) = keys.iter().position(|n| n == k) else {
                    add(
                        &format!("{key}.{k}"),
                        "unknown",
                        format!("unknown key \"{k}\""),
                    );
                    continue;
                };
                match x {
                    J::Bool(b) => out[i] = *b,
                    _ => add(
                        &format!("{key}.{k}"),
                        "type",
                        format!("\"{key}.{k}\" must be true or false"),
                    ),
                }
            }
        }
        Some(_) => add(
            key,
            "type",
            format!("\"{key}\" must be true, false or an object"),
        ),
    }
    out
}

/// `"ws"`: object with `origins`, `trustedProxies` and `tls`; missing entries get the
/// default (3.1, 11.4).
fn ws_config(v: Option<&J>, add: &mut AddIssue) -> WsConfig {
    let mut ws = WsConfig::default();
    let m = match v {
        None | Some(J::Null) => return ws,
        Some(J::Object(m)) => m,
        Some(_) => {
            add("ws", "type", "\"ws\" must be an object".into());
            return ws;
        }
    };
    for k in m.keys() {
        if !["origins", "trustedProxies", "tls"].contains(&k.as_str()) {
            add(
                &format!("ws.{k}"),
                "unknown",
                format!("unknown key \"{k}\""),
            );
        }
    }
    let strings = |key: &str,
                   max: usize,
                   ok: fn(&str) -> bool,
                   what: &str,
                   add: &mut AddIssue|
     -> Vec<String> {
        let mut out: Vec<String> = Vec::new();
        let arr = match m.get(key) {
            None => return out,
            Some(J::Array(a)) => a,
            Some(_) => {
                add(
                    &format!("ws.{key}"),
                    "type",
                    format!("\"ws.{key}\" must be a list"),
                );
                return out;
            }
        };
        for (i, e) in arr.iter().enumerate() {
            let path = format!("ws.{key}[{i}]");
            let Some(s) = e.as_str() else {
                add(&path, "type", "entry must be a string".into());
                continue;
            };
            if key == "origins" && s == "*" {
                if arr.len() != 1 {
                    add(&path, "format", "\"*\" only alone".into());
                    continue;
                }
            } else if !ok(s) {
                add(&path, "format", format!("not {what}: {s}"));
                continue;
            }
            if out.iter().any(|x| x == s) {
                add(&path, "duplicate", "entry appears twice in the list".into());
                continue;
            }
            out.push(s.to_string());
        }
        if arr.len() > max {
            add(
                &format!("ws.{key}"),
                "range",
                format!("at most {max} entries"),
            );
        }
        out
    };
    ws.origins = strings(
        "origins",
        MAX_WS_ORIGINS,
        is_origin,
        "an origin (http:// or https://, host, optional port)",
        add,
    );
    ws.trusted_proxies = strings(
        "trustedProxies",
        MAX_TRUSTED_PROXIES,
        is_trusted_proxy,
        "an IP address or prefix",
        add,
    );
    match m.get("tls") {
        None | Some(J::Null) => {}
        Some(J::Object(t)) => {
            // Also with errors in it: then there is no configuration, and listen gets no
            // conflict.
            let mut tls = WsTls::default();
            for k in t.keys() {
                if k != "cert" && k != "key" {
                    add(
                        &format!("ws.tls.{k}"),
                        "unknown",
                        format!("unknown key \"{k}\""),
                    );
                }
            }
            for k in ["cert", "key"] {
                let path = format!("ws.tls.{k}");
                match t.get(k) {
                    None => add(&path, "missing", format!("\"{path}\" is missing")),
                    Some(J::String(s)) if s.is_empty() => {
                        add(&path, "format", "path is empty".into())
                    }
                    Some(J::String(s)) if k == "cert" => tls.cert = s.clone(),
                    Some(J::String(s)) => tls.key = s.clone(),
                    Some(_) => add(&path, "type", format!("\"{path}\" must be a string")),
                }
            }
            ws.tls = Some(tls);
        }
        Some(_) => add(
            "ws.tls",
            "type",
            "\"ws.tls\" must be null or an object".into(),
        ),
    }
    ws
}

/// An `appKey` has at most this many bytes (4).
pub(crate) const MAX_APP_KEY: usize = 256;

/// Validates a parsed `node.json`.
pub fn check_node_config(raw: &J) -> Result<NodeConfigFile, Vec<ConfigIssue>> {
    let mut issues: Vec<ConfigIssue> = Vec::new();
    let mut add = |path: &str, code: &'static str, message: String| {
        issues.push(ConfigIssue {
            path: path.to_string(),
            code,
            message,
        })
    };
    let Some(obj) = raw.as_object() else {
        return Err(vec![ConfigIssue {
            path: String::new(),
            code: "type",
            message: "configuration must be a JSON object".into(),
        }]);
    };
    for k in obj.keys() {
        if !TOP_KEYS.contains(&k.as_str()) {
            add(k, "unknown", format!("unknown key \"{k}\""));
        }
    }
    let str_field = |key: &str, required: bool, add: &mut AddIssue| -> Option<String> {
        match obj.get(key) {
            None => {
                if required {
                    add(key, "missing", format!("\"{key}\" is missing"));
                }
                None
            }
            Some(J::String(s)) => Some(s.clone()),
            Some(_) => {
                add(key, "type", format!("\"{key}\" must be a string"));
                None
            }
        }
    };

    match obj.get("v") {
        None => add("v", "missing", "\"v\" is missing (file version, 1)".into()),
        Some(v) => {
            if let Err(c) = check_int(v, 1, 1) {
                add("v", c, "\"v\" must be 1".into());
            }
        }
    }
    let seed = str_field("seed", true, &mut add);
    if seed.as_deref() == Some("") {
        add("seed", "format", "path of the seed file is empty".into());
    }
    // exactly one of appKey and appKeyFile (PLANUNG AK3)
    let app_key = str_field("appKey", false, &mut add);
    if app_key
        .as_ref()
        .is_some_and(|a| a.is_empty() || a.len() > MAX_APP_KEY)
    {
        add(
            "appKey",
            "format",
            "appKey must be 1 to 256 bytes long".into(),
        );
    }
    let app_key_file = str_field("appKeyFile", false, &mut add);
    match (obj.get("appKey"), obj.get("appKeyFile"), &app_key_file) {
        (None, None, _) => add(
            "appKey",
            "missing",
            "\"appKey\" or \"appKeyFile\" is missing".into(),
        ),
        (_, _, Some(f)) if f.is_empty() => add(
            "appKeyFile",
            "format",
            "path of the app key file is empty".into(),
        ),
        (Some(_), _, Some(_)) => add(
            "appKeyFile",
            "conflict",
            "only one of \"appKey\" and \"appKeyFile\"".into(),
        ),
        _ => {}
    }
    let mut profile = "pq".to_string();
    if let Some(p) = str_field("profile", false, &mut add) {
        if p == "pq" || p == "classic" {
            profile = p;
        } else {
            add(
                "profile",
                "format",
                "profile must be \"pq\" or \"classic\"".into(),
            );
        }
    }
    let mut mode = "closed".to_string();
    if let Some(m) = str_field("mode", false, &mut add) {
        if m == "closed" || m == "open" {
            mode = m;
        } else {
            add(
                "mode",
                "format",
                "mode must be \"closed\" or \"open\"".into(),
            );
        }
    }
    let mut access = None;
    let metadata = match obj.get("metadata") {
        None => 1,
        Some(v) => match check_int(v, 0, crate::hello::MAX_METADATA_LEVEL as i64) {
            Ok(n) => n as u8,
            Err(code) => {
                add(
                    "metadata",
                    code,
                    "\"metadata\" must be an integer from 0 to 2 (SPEC 5.3)".into(),
                );
                1
            }
        },
    };
    let local = match obj.get("local") {
        None | Some(J::Null) => None,
        Some(J::Bool(false)) => Some(None),
        Some(J::String(s)) if s.is_empty() => {
            add(
                "local",
                "format",
                "path of the local transport is empty".into(),
            );
            None
        }
        Some(J::String(s)) => Some(Some(s.clone())),
        Some(_) => {
            add(
                "local",
                "type",
                "\"local\" must be a path, false or null".into(),
            );
            None
        }
    };
    let [answer, ask] = bool_parts(obj.get("mdns"), "mdns", MDNS_KEYS, false, &mut add);
    let mdns = MdnsConfig { answer, ask };
    if metadata == 2 && mdns.ask {
        add(
            "mdns",
            "conflict",
            "in metadata level 2 the node does not ask via mDNS (SPEC 5.3)".into(),
        );
    }
    let connect = crate::config_connect::connect_config(obj.get("connect"), &mut add);
    let peers = crate::peers::peers_config(obj.get("peers"), &mut add);
    let forward = crate::config_forward::forward_config(obj.get("forward"), &mut add);
    let load = match obj.get("load") {
        None => false,
        Some(J::Bool(b)) => *b,
        Some(_) => {
            add("load", "type", "\"load\" must be true or false".into());
            false
        }
    };
    let [observe, dialback, punch] = bool_parts(obj.get("nat"), "nat", NAT_KEYS, true, &mut add);
    let nat = NatConfig {
        observe,
        dialback,
        punch,
    };
    let ws = ws_config(obj.get("ws"), &mut add);
    let proxy = match obj.get("proxy") {
        None | Some(J::Null) => None,
        Some(J::Bool(false)) => Some(None),
        Some(J::String(s)) if is_proxy_url(s) => Some(Some(s.clone())),
        Some(J::String(s)) => {
            add(
                "proxy",
                "format",
                format!("not a proxy URL: {s} (http://host:port)"),
            );
            None
        }
        Some(_) => {
            add(
                "proxy",
                "type",
                "\"proxy\" must be null, false or a URL".into(),
            );
            None
        }
    };
    let port_mapping = match obj.get("portMapping") {
        None => false,
        Some(J::Bool(b)) => *b,
        Some(_) => {
            add(
                "portMapping",
                "type",
                "\"portMapping\" must be true or false".into(),
            );
            false
        }
    };
    let mut relay_use = Vec::new();
    let mut relay_guests = false;
    let relay_serve = match obj.get("relay") {
        None | Some(J::Null) => false,
        Some(J::Object(r)) => {
            match r.get("use") {
                None | Some(J::Null) => {}
                Some(J::Array(list)) => {
                    let mut seen: Vec<Vec<u8>> = Vec::new();
                    for (i, v) in list.iter().enumerate() {
                        let path = format!("relay.use[{i}]");
                        let Some(t) = v.as_str() else {
                            add(&path, "type", "entry must be a string".into());
                            continue;
                        };
                        let b = crate::multiaddr::parse_multiaddr(t)
                            .ok()
                            .filter(|b| crate::multiaddr::relay_base(b).is_some());
                        let Some(b) = b else {
                            add(
                                &path,
                                "format",
                                format!(
                                    "not a relay address: {t} (…/tcp/<port>/alg-relay/<peer-id> or …/udp/<port>/quic-v1/alg-relay/<peer-id>)"
                                ),
                            );
                            continue;
                        };
                        if seen.contains(&b) {
                            add(&path, "duplicate", "relay appears twice in the list".into());
                            continue;
                        }
                        seen.push(b);
                        relay_use.push(t.to_string());
                    }
                    if list.len() > MAX_RELAY_USE {
                        add(
                            "relay.use",
                            "range",
                            format!("at most {MAX_RELAY_USE} relays"),
                        );
                    }
                }
                Some(_) => add("relay.use", "type", "\"relay.use\" must be a list".into()),
            }
            for k in r
                .keys()
                .filter(|k| !matches!(k.as_str(), "serve" | "guests" | "use"))
            {
                add(
                    &format!("relay.{k}"),
                    "unknown",
                    format!("unknown key \"{k}\""),
                );
            }
            let mut flag = |name: &str| match r.get(name) {
                None => false,
                Some(J::Bool(b)) => *b,
                Some(_) => {
                    add(
                        &format!("relay.{name}"),
                        "type",
                        format!("\"relay.{name}\" must be true or false"),
                    );
                    false
                }
            };
            let serve = flag("serve");
            relay_guests = flag("guests");
            if relay_guests && !serve {
                add(
                    "relay.guests",
                    "conflict",
                    "\"relay.guests\" needs \"serve\": true".into(),
                );
            }
            serve
        }
        Some(_) => {
            add("relay", "type", "\"relay\" must be an object".into());
            false
        }
    };
    let hw = match obj.get("hw") {
        None | Some(J::Null) => None,
        Some(J::Object(h)) => {
            let mut unknown_in = |v: Option<&J>, allowed: &[&str], path: &str| {
                if let Some(J::Object(m)) = v {
                    for k in m.keys() {
                        if !allowed.contains(&k.as_str()) {
                            add(
                                &format!("{path}.{k}"),
                                "unknown",
                                format!("unknown key \"{k}\""),
                            );
                        }
                    }
                }
            };
            let whole = J::Object(h.clone());
            unknown_in(Some(&whole), &HW_TOP, "hw");
            unknown_in(h.get("cpu"), &HW_CPU, "hw.cpu");
            unknown_in(h.get("net"), &HW_NET, "hw.net");
            if let Some(J::Array(list)) = h.get("gpu") {
                for (i, g) in list.iter().enumerate() {
                    unknown_in(Some(g), &HW_GPU, &format!("hw.gpu[{i}]"));
                }
            }
            match crate::balance::parse_hw(&crate::schema::json_value(&whole)) {
                Ok(h) => Some(h),
                Err(e) => {
                    add("hw", "format", e.to_string());
                    None
                }
            }
        }
        Some(_) => {
            add("hw", "type", "\"hw\" must be an object or null".into());
            None
        }
    };
    let invite = match obj.get("invite") {
        None | Some(J::Null) => None,
        Some(J::Object(m)) => {
            for k in m.keys() {
                if k != "groups" && k != "confirm" {
                    add(
                        &format!("invite.{k}"),
                        "unknown",
                        format!("unknown key \"{k}\""),
                    );
                }
            }
            let groups = check_root_groups(m.get("groups"), "invite.groups", &mut add);
            let confirm = match m.get("confirm") {
                None => false,
                Some(J::Bool(b)) => *b,
                Some(_) => {
                    add(
                        "invite.confirm",
                        "type",
                        "\"invite.confirm\" must be true or false".into(),
                    );
                    false
                }
            };
            groups.map(|groups| InviteConfig { groups, confirm })
        }
        Some(_) => {
            add(
                "invite",
                "type",
                "\"invite\" must be an object or null".into(),
            );
            None
        }
    };
    let admin_remote = match obj.get("adminRemote") {
        None => false,
        Some(J::Bool(b)) => *b,
        Some(_) => {
            add(
                "adminRemote",
                "type",
                "\"adminRemote\" must be true or false".into(),
            );
            false
        }
    };
    match obj.get("access") {
        None | Some(J::Null) => {}
        Some(J::String(s)) if s.is_empty() => {
            add("access", "format", "path of access.datalog is empty".into())
        }
        Some(J::String(s)) => access = Some(s.clone()),
        Some(_) => add(
            "access",
            "type",
            "\"access\" must be a string or null".into(),
        ),
    }

    let list = |key: &str,
                add: &mut AddIssue,
                each: &mut dyn FnMut(&str, &str, &mut AddIssue) -> Option<String>|
     -> Vec<String> {
        let mut out = Vec::new();
        match obj.get(key) {
            None => {}
            Some(J::Array(arr)) => {
                for (i, x) in arr.iter().enumerate() {
                    let path = format!("{key}[{i}]");
                    match x {
                        J::String(s) => {
                            if let Some(r) = each(s, &path, add) {
                                out.push(r);
                            }
                        }
                        _ => add(&path, "type", "entry must be a string".into()),
                    }
                }
            }
            Some(_) => add(key, "type", format!("\"{key}\" must be a list")),
        }
        out
    };
    let ws_tls = ws.tls.is_some();
    let listen = list("listen", &mut add, &mut |s, path, add| {
        if is_listen_addr(s) {
            if !ws_tls && ws_listen(s).is_some_and(|t| t.tls) {
                add(
                    path,
                    "conflict",
                    format!("{s} needs \"ws.tls\" (certificate and key)"),
                );
            }
            if metadata == 2 && is_quic_listen(s) {
                let text =
                    format!("in metadata level 2 the node does not use QUIC (SPEC 5.3): {s}");
                add(path, "conflict", text);
            }
            Some(s.to_string())
        } else {
            add(
                path,
                "format",
                format!("not an address to listen on: {s} (e.g. /ip4/0.0.0.0/tcp/4100)"),
            );
            None
        }
    });
    let announce = match obj.get("announce") {
        None | Some(J::Null) => None,
        Some(v) => {
            let mut seen_ma: Vec<Vec<u8>> = Vec::new();
            let out = list("announce", &mut add, &mut |s, path, add| {
                let addr = crate::multiaddr::parse_multiaddr(s)
                    .and_then(|b| crate::multiaddr::check_peer_addr(&b).map(|()| b));
                let Ok(b) = addr else {
                    add(path, "format", format!("not a valid multiaddr: {s}"));
                    return None;
                };
                if seen_ma.contains(&b) {
                    add(
                        path,
                        "duplicate",
                        "address appears twice in the list".into(),
                    );
                    return None;
                }
                seen_ma.push(b);
                Some(s.to_string())
            });
            if let J::Array(arr) = v
                && arr.len() > MAX_ANNOUNCE
            {
                add(
                    "announce",
                    "range",
                    format!("at most {MAX_ANNOUNCE} addresses (SPEC 2)"),
                );
            }
            Some(out)
        }
    };
    let profile_now = profile.clone();
    let root_check = |seen: &mut std::collections::HashSet<String>,
                      s: &str,
                      path: &str,
                      add: &mut AddIssue|
     -> Option<String> {
        let Some(id) = parse_root_id_text(s) else {
            add(path, "format", "not a valid root ID".into());
            return None;
        };
        let text = root_id_text(&id);
        if !seen.insert(text.clone()) {
            add(path, "duplicate", "root appears twice in the list".into());
            return None;
        }
        if profile_now == "pq" && root_id_profile(&id) == "classic" {
            add(path, "profile", "root in profile classic has no PQ seal and grants no rights in profile pq (SPEC 8.11)".into());
            return None;
        }
        Some(text)
    };
    // PLANUNG BR1: a root ID or {id, scope}; unrestricted roots always as text.
    let mut roots: Vec<RootEntry> = Vec::new();
    match obj.get("roots") {
        None => {}
        Some(J::Array(arr)) => {
            let mut seen = std::collections::HashSet::new();
            for (i, x) in arr.iter().enumerate() {
                let path = format!("roots[{i}]");
                match x {
                    J::String(s) => {
                        if let Some(id) = root_check(&mut seen, s, &path, &mut add) {
                            roots.push(RootEntry { id, scope: None });
                        }
                    }
                    J::Object(m) => {
                        for k in m.keys() {
                            if k != "id" && k != "scope" {
                                add(
                                    &format!("{path}.{k}"),
                                    "unknown",
                                    format!("unknown key \"{k}\""),
                                );
                            }
                        }
                        let id_path = format!("{path}.id");
                        let id = match m.get("id") {
                            None => {
                                add(&id_path, "missing", "\"id\" is missing".into());
                                None
                            }
                            Some(J::String(s)) => root_check(&mut seen, s, &id_path, &mut add),
                            Some(_) => {
                                add(&id_path, "type", "\"id\" must be a string".into());
                                None
                            }
                        };
                        let scope =
                            check_root_scope(m.get("scope"), &format!("{path}.scope"), &mut add);
                        if let (Some(id), Ok(scope)) = (id, scope) {
                            roots.push(RootEntry { id, scope });
                        }
                    }
                    _ => add(
                        &path,
                        "type",
                        "entry must be a root ID or an object with id and scope".into(),
                    ),
                }
            }
        }
        Some(_) => add("roots", "type", "\"roots\" must be a list".into()),
    }
    // PLANUNG GZ6: None = all roots; same rules as for roots.
    let trust_groups_from = match obj.get("trustGroupsFrom") {
        None | Some(J::Null) => None,
        Some(_) => {
            let mut seen = std::collections::HashSet::new();
            Some(list("trustGroupsFrom", &mut add, &mut |s, path, add| {
                root_check(&mut seen, s, path, add)
            }))
        }
    };
    let mut seen_relay = std::collections::HashSet::new();
    let pkarr = list("pkarr", &mut add, &mut |s, path, add| {
        if !is_relay_url(s) {
            add(
                path,
                "format",
                format!("not a pkarr relay URL: {s} (http:// or https://)"),
            );
            return None;
        }
        if !seen_relay.insert(s.to_string()) {
            add(path, "duplicate", "relay appears twice in the list".into());
            return None;
        }
        Some(s.to_string())
    });
    if let Some(J::Array(arr)) = obj.get("pkarr") {
        if arr.len() > MAX_PKARR_RELAYS {
            add(
                "pkarr",
                "range",
                format!("at most {MAX_PKARR_RELAYS} relays"),
            );
        }
        if metadata == 2 && !arr.is_empty() {
            add(
                "pkarr",
                "conflict",
                "pkarr is off at metadata level 2 (SPEC 5.3)".into(),
            );
        }
    }
    let dht = crate::config_dht::dht_config(obj.get("dht"), &mut add);
    if metadata == 2 && dht.on {
        let text = "the DHT is off at metadata level 2 (SPEC 5.3)";
        add("dht", "conflict", text.into());
    }
    let mainline = crate::config_mainline::mainline_config(obj.get("mainline"), &mut add);
    if metadata == 2 && mainline.on {
        let text = "the Mainline DHT is off at metadata level 2 (SPEC 5.3)";
        add("mainline", "conflict", text.into());
    }
    let log = crate::config_log::log_config(obj.get("log"), &mut add);
    let mut limits = default_node_limits();
    match obj.get("limits") {
        None => {}
        Some(J::Object(m)) => {
            for (k, x) in m {
                let Some(i) = LIMITS.iter().position(|l| l.0 == k) else {
                    add(
                        &format!("limits.{k}"),
                        "unknown",
                        format!("unknown limit \"{k}\""),
                    );
                    continue;
                };
                let (_, _, lo, hi) = LIMITS[i];
                match check_int(x, lo, hi) {
                    Ok(n) => limits[i] = n,
                    Err(c) => add(
                        &format!("limits.{k}"),
                        c,
                        format!("{k} must be an integer from {lo} to {hi}"),
                    ),
                }
            }
        }
        Some(_) => add("limits", "type", "\"limits\" must be an object".into()),
    }
    issues.sort_by(|a, b| a.path.cmp(&b.path));
    if !issues.is_empty() {
        return Err(issues);
    }
    Ok(NodeConfigFile {
        seed: seed.unwrap_or_default(),
        app_key: app_key.unwrap_or_default(),
        app_key_file,
        profile,
        listen,
        announce,
        roots,
        mode,
        access,
        limits,
        metadata,
        local,
        admin_remote,
        trust_groups_from,
        mdns,
        connect,
        peers,
        pkarr,
        dht,
        mainline,
        log,
        load,
        nat,
        port_mapping,
        relay_serve,
        relay_guests,
        relay_use,
        forward,
        hw,
        invite,
        ws,
        proxy,
    })
}
