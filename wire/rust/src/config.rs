//! Konfiguration eines Knotens (PLANUNG 3.2): `node.json` und `access.datalog`. Die Prüfung
//! ist in TS, Go und Rust gleich (`vectors/config.json`): unbekannte Schlüssel sind Fehler,
//! fehlende Werte bekommen die Empfehlungen aus SPEC 9.2, alle Fehler kommen auf einmal.

use crate::roots::{parse_root_id_text, root_id_profile, root_id_text};
use serde_json::{Map, Value as J, json};
use std::path::{Path, PathBuf};

/// Konfigurierbare Grenzen (SPEC 9.2), in der Reihenfolge von `LIMITS`.
pub type NodeLimits = [i64; LIMITS.len()];

/// Name, Standard, Minimum, Maximum jeder Grenze (Standard = Empfehlung aus SPEC 9.2).
pub const LIMITS: [(&str, i64, i64, i64); 15] = [
    ("connections", 1024, 1, 1_000_000),
    ("connectionsPerPeer", 4, 1, 1024),
    ("connectionsPerIp", 16, 1, 65_536),
    ("handshakes", 64, 1, 65_536),
    ("handshakeRate", 10, 1, 10_000),
    ("idleTimeoutS", 300, 0, 86_400),
    ("inboundCalls", 64, 1, 4096),
    ("bufferedBytes", 8 << 20, 65_536, 1 << 30),
    ("tokensPerPeer", 8, 1, 64),
    ("tokenSize", 4096, 256, 65_536),
    ("tokenBlocks", 8, 1, 64),
    ("datalogFacts", 1000, 1, 100_000),
    ("datalogIterations", 100, 1, 10_000),
    ("datalogTimeMs", 5, 1, 1000),
    ("admissionS", 10, 1, 60),
];

/// Wert einer Grenze nach Namen.
pub fn limit(l: &NodeLimits, name: &str) -> i64 {
    let i = LIMITS
        .iter()
        .position(|x| x.0 == name)
        .expect("bekannte Grenze");
    l[i]
}

pub fn default_node_limits() -> NodeLimits {
    LIMITS.map(|x| x.1)
}

/// Geprüfte `node.json` mit allen Standardwerten.
#[derive(Debug, Clone, PartialEq)]
pub struct NodeConfigFile {
    pub seed: String,
    pub app_key: String,
    pub profile: String,
    pub listen: Vec<String>,
    /// Adressen des eigenen Records (SPEC 2, 11.4), höchstens 16; `None` = die
    /// öffentlichen Adressen aus `listen`.
    pub announce: Option<Vec<String>>,
    pub roots: Vec<String>,
    pub mode: String,
    pub access: Option<String>,
    pub limits: NodeLimits,
    /// Metadaten-Stufe 0–2 (5.3), Bits 0–1 der Features im HELLO; Standard 1.
    pub metadata: u8,
    /// Lokaler Transport (11.4): `None` = Standardadresse, `Some(None)` = abgeschaltet
    /// (`false`), `Some(Some(pfad))` = Pfad (relativ zu node.json; unter Windows eine
    /// Named Pipe).
    pub local: Option<Option<String>>,
    /// `admin.roots.*` und `admin.config.set` auch über das Netz (11.1).
    pub admin_remote: bool,
    /// mDNS im LAN (SPEC 2): auf Fragen nach der verdeckten ID antworten, Standard `true`.
    pub mdns: bool,
    /// pkarr-Relays (SPEC 2); leer = aus (Standard, 14.2).
    pub pkarr: Vec<String>,
}

impl NodeConfigFile {
    /// Als JSON wie in `vectors/config.json`.
    pub fn to_json(&self) -> J {
        let limits: Map<String, J> = LIMITS
            .iter()
            .zip(self.limits)
            .map(|(l, v)| (l.0.to_string(), json!(v)))
            .collect();
        json!({"v": 1, "seed": self.seed, "appKey": self.app_key, "profile": self.profile,
            "listen": self.listen, "announce": self.announce, "roots": self.roots, "mode": self.mode,
            "access": self.access, "limits": limits, "metadata": self.metadata,
            "local": match &self.local { None => J::Null, Some(None) => J::Bool(false),
                Some(Some(p)) => J::String(p.clone()) },
            "adminRemote": self.admin_remote, "mdns": self.mdns, "pkarr": self.pkarr})
    }
}

/// Befund der Prüfung. `code`: missing, type, range, format, unknown, duplicate, profile,
/// conflict.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct ConfigIssue {
    pub path: String,
    pub code: &'static str,
    pub message: String,
}

/// Meldet einen Befund (Pfad, Code, Text).
type AddIssue<'a> = dyn FnMut(&str, &'static str, String) + 'a;

/// Höchstens so viele Adressen in `announce` (wie im Record, SPEC 2).
pub const MAX_ANNOUNCE: usize = 16;

/// Höchstens so viele pkarr-Relays.
pub const MAX_PKARR_RELAYS: usize = 8;

/// URL eines pkarr-Relays: `http://` oder `https://`, danach ein Host, höchstens 256
/// Zeichen, nur sichtbares ASCII, ohne `?` und `#` (gleich in js und go).
pub fn is_relay_url(s: &str) -> bool {
    let Some(rest) = s
        .strip_prefix("https://")
        .or_else(|| s.strip_prefix("http://"))
    else {
        return false;
    };
    s.len() <= 256
        && !rest.is_empty()
        && !rest.starts_with('/')
        && s.bytes()
            .all(|c| (0x21..=0x7e).contains(&c) && c != b'?' && c != b'#')
}

const TOP_KEYS: [&str; 15] = [
    "v",
    "seed",
    "appKey",
    "profile",
    "listen",
    "announce",
    "mdns",
    "pkarr",
    "roots",
    "mode",
    "metadata",
    "local",
    "access",
    "limits",
    "adminRemote",
];

/// Name nach SPEC 8.3: nur ASCII-Buchstaben, Ziffern und `_ . : / -`, höchstens 128 Byte.
pub fn is_name(s: &str) -> bool {
    s.len() <= 128
        && s.bytes()
            .all(|c| c.is_ascii_alphanumeric() || b"_.:/-".contains(&c))
}

/// Multiaddr-Text zum Lauschen: `/ip4|ip6|dns|dns4|dns6/<host>/tcp/<port>` (dieselben
/// Regeln wie `parse_multiaddr`, SPEC 2).
pub fn is_listen_addr(s: &str) -> bool {
    crate::multiaddr::parse_multiaddr(s)
        .and_then(|b| crate::multiaddr::dial_target(&b))
        .is_ok_and(|t| matches!(t, crate::multiaddr::DialTarget::Tcp { .. }))
}

/// Macht aus einer Adresse aus `listen` `host:port` (IPv6 in Klammern).
pub fn listen_host_port(ma: &str) -> Option<String> {
    let p: Vec<&str> = ma.split('/').collect();
    if p.len() != 5 {
        return None;
    }
    Some(if p[1] == "ip6" {
        format!("[{}]:{}", p[2], p[4])
    } else {
        format!("{}:{}", p[2], p[4])
    })
}

/// Eine Zeile zum Bestätigen beim Start (gleich in TS, Go und Rust).
pub fn config_summary(n: &LoadedNode) -> String {
    let c = &n.config;
    let listen = if c.listen.is_empty() {
        "-".to_string()
    } else {
        c.listen.join(",")
    };
    format!(
        "config ok: profil={} modus={} roots={} facts={} listen={listen}",
        c.profile,
        c.mode,
        c.roots.len(),
        n.access.len()
    )
}

/// Ganze Zahl im Bereich; `1.0` und `1e3` gelten als ganze Zahlen.
fn check_int(v: &J, lo: i64, hi: i64) -> Result<i64, &'static str> {
    let f = match v {
        J::Number(n) => n.as_f64().ok_or("type")?,
        _ => return Err("type"),
    };
    if !f.is_finite() || f.trunc() != f {
        return Err("type");
    }
    if f < lo as f64 || f > hi as f64 {
        return Err("range");
    }
    Ok(f as i64)
}

/// Prüft eine geparste `node.json`.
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
            message: "Konfiguration muss ein JSON-Objekt sein".into(),
        }]);
    };
    for k in obj.keys() {
        if !TOP_KEYS.contains(&k.as_str()) {
            add(k, "unknown", format!("unbekannter Schlüssel „{k}“"));
        }
    }
    let str_field = |key: &str, required: bool, add: &mut AddIssue| -> Option<String> {
        match obj.get(key) {
            None => {
                if required {
                    add(key, "missing", format!("„{key}“ fehlt"));
                }
                None
            }
            Some(J::String(s)) => Some(s.clone()),
            Some(_) => {
                add(key, "type", format!("„{key}“ muss ein String sein"));
                None
            }
        }
    };

    match obj.get("v") {
        None => add("v", "missing", "„v“ fehlt (Version der Datei, 1)".into()),
        Some(v) => {
            if let Err(c) = check_int(v, 1, 1) {
                add("v", c, "„v“ muss 1 sein".into());
            }
        }
    }
    let seed = str_field("seed", true, &mut add);
    if seed.as_deref() == Some("") {
        add("seed", "format", "Pfad der Seed-Datei ist leer".into());
    }
    let app_key = str_field("appKey", true, &mut add);
    if app_key
        .as_ref()
        .is_some_and(|a| a.is_empty() || a.len() > 256)
    {
        add(
            "appKey",
            "format",
            "appKey muss 1 bis 256 Byte lang sein".into(),
        );
    }
    let mut profile = "pq".to_string();
    if let Some(p) = str_field("profile", false, &mut add) {
        if p == "pq" || p == "classic" {
            profile = p;
        } else {
            add(
                "profile",
                "format",
                "Profil muss „pq“ oder „classic“ sein".into(),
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
                "Modus muss „closed“ oder „open“ sein".into(),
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
                    "„metadata“ muss eine ganze Zahl von 0 bis 2 sein (SPEC 5.3)".into(),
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
                "Pfad des lokalen Transports ist leer".into(),
            );
            None
        }
        Some(J::String(s)) => Some(Some(s.clone())),
        Some(_) => {
            add(
                "local",
                "type",
                "„local“ muss ein Pfad, false oder null sein".into(),
            );
            None
        }
    };
    let mdns = match obj.get("mdns") {
        None => true,
        Some(J::Bool(b)) => *b,
        Some(_) => {
            add("mdns", "type", "„mdns“ muss true oder false sein".into());
            true
        }
    };
    let admin_remote = match obj.get("adminRemote") {
        None => false,
        Some(J::Bool(b)) => *b,
        Some(_) => {
            add(
                "adminRemote",
                "type",
                "„adminRemote“ muss true oder false sein".into(),
            );
            false
        }
    };
    match obj.get("access") {
        None | Some(J::Null) => {}
        Some(J::String(s)) if s.is_empty() => add(
            "access",
            "format",
            "Pfad von access.datalog ist leer".into(),
        ),
        Some(J::String(s)) => access = Some(s.clone()),
        Some(_) => add(
            "access",
            "type",
            "„access“ muss ein String oder null sein".into(),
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
                        _ => add(&path, "type", "Eintrag muss ein String sein".into()),
                    }
                }
            }
            Some(_) => add(key, "type", format!("„{key}“ muss eine Liste sein")),
        }
        out
    };
    let listen = list("listen", &mut add, &mut |s, path, add| {
        if is_listen_addr(s) {
            Some(s.to_string())
        } else {
            add(
                path,
                "format",
                format!("keine Adresse zum Lauschen: {s} (z. B. /ip4/0.0.0.0/tcp/4100)"),
            );
            None
        }
    });
    let announce = match obj.get("announce") {
        None | Some(J::Null) => None,
        Some(v) => {
            let mut seen_ma: Vec<Vec<u8>> = Vec::new();
            let out = list("announce", &mut add, &mut |s, path, add| {
                let Ok(b) = crate::multiaddr::parse_multiaddr(s) else {
                    add(path, "format", format!("keine gültige Multiaddr: {s}"));
                    return None;
                };
                if seen_ma.contains(&b) {
                    add(
                        path,
                        "duplicate",
                        "Adresse steht doppelt in der Liste".into(),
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
                    format!("höchstens {MAX_ANNOUNCE} Adressen (SPEC 2)"),
                );
            }
            Some(out)
        }
    };
    let mut seen = std::collections::HashSet::new();
    let profile_now = profile.clone();
    let roots = list("roots", &mut add, &mut |s, path, add| {
        let Some(id) = parse_root_id_text(s) else {
            add(path, "format", "keine gültige Root-ID".into());
            return None;
        };
        let text = root_id_text(&id);
        if !seen.insert(text.clone()) {
            add(path, "duplicate", "Root steht doppelt in der Liste".into());
            return None;
        }
        if profile_now == "pq" && root_id_profile(&id) == "classic" {
            add(path, "profile", "Root im Profil classic hat kein PQ-Siegel und gewährt im Profil pq keine Rechte (SPEC 8.11)".into());
            return None;
        }
        Some(text)
    });
    let mut seen_relay = std::collections::HashSet::new();
    let pkarr = list("pkarr", &mut add, &mut |s, path, add| {
        if !is_relay_url(s) {
            add(
                path,
                "format",
                format!("keine URL eines pkarr-Relays: {s} (http:// oder https://)"),
            );
            return None;
        }
        if !seen_relay.insert(s.to_string()) {
            add(path, "duplicate", "Relay steht doppelt in der Liste".into());
            return None;
        }
        Some(s.to_string())
    });
    if let Some(J::Array(arr)) = obj.get("pkarr") {
        if arr.len() > MAX_PKARR_RELAYS {
            add(
                "pkarr",
                "range",
                format!("höchstens {MAX_PKARR_RELAYS} Relays"),
            );
        }
        if metadata == 2 && !arr.is_empty() {
            add(
                "pkarr",
                "conflict",
                "in Metadaten-Stufe 2 ist pkarr aus (SPEC 5.3)".into(),
            );
        }
    }
    let mut limits = default_node_limits();
    match obj.get("limits") {
        None => {}
        Some(J::Object(m)) => {
            for (k, x) in m {
                let Some(i) = LIMITS.iter().position(|l| l.0 == k) else {
                    add(
                        &format!("limits.{k}"),
                        "unknown",
                        format!("unbekannte Grenze „{k}“"),
                    );
                    continue;
                };
                let (_, _, lo, hi) = LIMITS[i];
                match check_int(x, lo, hi) {
                    Ok(n) => limits[i] = n,
                    Err(c) => add(
                        &format!("limits.{k}"),
                        c,
                        format!("{k} muss eine ganze Zahl von {lo} bis {hi} sein"),
                    ),
                }
            }
        }
        Some(_) => add("limits", "type", "„limits“ muss ein Objekt sein".into()),
    }
    issues.sort_by(|a, b| a.path.cmp(&b.path));
    if !issues.is_empty() {
        return Err(issues);
    }
    Ok(NodeConfigFile {
        seed: seed.unwrap_or_default(),
        app_key: app_key.unwrap_or_default(),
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
        mdns,
        pkarr,
    })
}

/// Lokales Gruppenrecht (SPEC 8.4): `group_right` oder `group_prefix`.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct AccessFact {
    pub kind: &'static str,
    pub group: String,
    pub value: String,
}

/// Höchstzahl der Facts in `access.datalog`.
pub const MAX_ACCESS_FACTS: usize = 10_000;

/// Fehler in `access.datalog` mit der Zeile (ab 1).
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct AccessError {
    pub line: usize,
    pub message: String,
}

impl std::fmt::Display for AccessError {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        write!(f, "access.datalog, Zeile {}: {}", self.line, self.message)
    }
}

impl std::error::Error for AccessError {}

/// Liest `access.datalog`: nur `group_right("g", "m");` und `group_prefix("g", "p");` mit
/// Namen nach SPEC 8.3 sowie Kommentare `// …`.
pub fn parse_access(text: &str) -> Result<Vec<AccessFact>, AccessError> {
    let b = text.as_bytes();
    let mut facts = Vec::new();
    let (mut i, mut line) = (0usize, 1usize);
    let fail = |line: usize, m: String| AccessError { line, message: m };
    let skip = |i: &mut usize, line: &mut usize| {
        while *i < b.len() {
            match b[*i] {
                b'\n' => {
                    *line += 1;
                    *i += 1;
                }
                b' ' | b'\t' | b'\r' => *i += 1,
                b'/' if b.get(*i + 1) == Some(&b'/') => {
                    while *i < b.len() && b[*i] != b'\n' {
                        *i += 1;
                    }
                }
                _ => return,
            }
        }
    };
    let expect = |i: &mut usize, line: &mut usize, ch: u8| -> Result<(), AccessError> {
        skip(i, line);
        if b.get(*i) != Some(&ch) {
            return Err(fail(*line, format!("„{}“ erwartet", ch as char)));
        }
        *i += 1;
        Ok(())
    };
    let string = |i: &mut usize, line: &mut usize| -> Result<String, AccessError> {
        skip(i, line);
        if b.get(*i) != Some(&b'"') {
            return Err(fail(*line, "String erwartet".into()));
        }
        let rest = &text[*i + 1..];
        let end = rest.find('"');
        let nl = rest.find('\n');
        let Some(end) = end.filter(|e| nl.is_none_or(|n| n > *e)) else {
            return Err(fail(*line, "String nicht abgeschlossen".into()));
        };
        let s = &rest[..end];
        if !is_name(s) {
            return Err(fail(
                *line,
                format!(
                    "Name nicht erlaubt: {s:?} (nur A–Z, a–z, 0–9 und _ . : / -, höchstens 128 Byte)"
                ),
            ));
        }
        *i += end + 2;
        Ok(s.to_string())
    };
    loop {
        skip(&mut i, &mut line);
        if i >= b.len() {
            return Ok(facts);
        }
        let start = i;
        while i < b.len() && i - start < 32 && (b[i] == b'_' || b[i].is_ascii_lowercase()) {
            i += 1;
        }
        if i == start {
            return Err(fail(
                line,
                "Fact erwartet (group_right oder group_prefix)".into(),
            ));
        }
        let kind: &'static str = match &text[start..i] {
            "group_right" => "group_right",
            "group_prefix" => "group_prefix",
            other => {
                return Err(fail(
                    line,
                    format!(
                        "unbekannter Fact „{other}“; erlaubt sind group_right und group_prefix"
                    ),
                ));
            }
        };
        expect(&mut i, &mut line, b'(')?;
        let group = string(&mut i, &mut line)?;
        if group.is_empty() {
            return Err(fail(line, "Gruppenname ist leer".into()));
        }
        expect(&mut i, &mut line, b',')?;
        let value = string(&mut i, &mut line)?;
        if value.is_empty() && kind == "group_right" {
            return Err(fail(line, "Methodenname ist leer".into()));
        }
        expect(&mut i, &mut line, b')')?;
        expect(&mut i, &mut line, b';')?;
        if facts.len() >= MAX_ACCESS_FACTS {
            return Err(fail(line, format!("mehr als {MAX_ACCESS_FACTS} Facts")));
        }
        facts.push(AccessFact { kind, group, value });
    }
}

/// Kanonischer Datalog-Text für den Authorizer: ein Fact pro Zeile.
pub fn access_code(facts: &[AccessFact]) -> String {
    facts
        .iter()
        .map(|f| format!("{}(\"{}\", \"{}\");", f.kind, f.group, f.value))
        .collect::<Vec<_>>()
        .join("\n")
}

/// Geladene und geprüfte Konfiguration.
#[derive(Debug, Clone)]
pub struct LoadedNode {
    pub path: PathBuf,
    pub config: NodeConfigFile,
    pub seed: [u8; 32],
    pub roots: Vec<Vec<u8>>,
    pub access: Vec<AccessFact>,
}

/// Alle Befunde beim Laden.
#[derive(Debug, Clone)]
pub struct ConfigError {
    pub path: String,
    pub issues: Vec<ConfigIssue>,
}

impl std::fmt::Display for ConfigError {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        write!(f, "{} ist ungültig:", self.path)?;
        for x in &self.issues {
            let p = if x.path.is_empty() {
                "(Datei)"
            } else {
                &x.path
            };
            write!(f, "\n  {p}: {}", x.message)?;
        }
        Ok(())
    }
}

impl std::error::Error for ConfigError {}

/// Seed-Datei: 64 Hex-Zeichen, Leerraum am Ende erlaubt.
pub fn parse_seed_file(text: &str) -> Option<[u8; 32]> {
    let t = text.trim();
    if t.len() != 64 {
        return None;
    }
    hex_decode(t)?.try_into().ok()
}

fn hex_decode(s: &str) -> Option<Vec<u8>> {
    let b = s.as_bytes();
    if !b.len().is_multiple_of(2) {
        return None;
    }
    let v = |c: u8| (c as char).to_digit(16).map(|d| d as u8);
    b.chunks(2)
        .map(|p| Some(v(p[0])? << 4 | v(p[1])?))
        .collect()
}

/// Lädt `node.json` samt Seed und `access.datalog`; Pfade relativ zur Datei.
pub fn load_node_config(path: &Path) -> Result<LoadedNode, ConfigError> {
    let shown = path.display().to_string();
    let err = |issues: Vec<ConfigIssue>| ConfigError {
        path: shown.clone(),
        issues,
    };
    let issue = |path: &str, code: &'static str, message: String| ConfigIssue {
        path: path.into(),
        code,
        message,
    };
    let abs =
        std::path::absolute(path).map_err(|e| err(vec![issue("", "missing", e.to_string())]))?;
    let dir = abs.parent().map(Path::to_path_buf).unwrap_or_default();
    let rel = |p: &str| dir.join(p);
    let text = std::fs::read_to_string(&abs)
        .map_err(|_| err(vec![issue("", "missing", "Datei nicht lesbar".into())]))?;
    let raw: J = serde_json::from_str(&text).map_err(|e| {
        err(vec![issue(
            "",
            "format",
            format!("kein gültiges JSON ({e})"),
        )])
    })?;
    let config = check_node_config(&raw).map_err(err)?;
    let mut more = Vec::new();
    let mut seed = None;
    match std::fs::read_to_string(rel(&config.seed)) {
        Err(_) => more.push(issue(
            "seed",
            "missing",
            format!("Seed-Datei nicht lesbar: {}", rel(&config.seed).display()),
        )),
        Ok(t) => match parse_seed_file(&t) {
            Some(s) => seed = Some(s),
            None => more.push(issue(
                "seed",
                "format",
                "Seed-Datei muss genau 64 Hex-Zeichen enthalten".into(),
            )),
        },
    }
    let mut access = Vec::new();
    if let Some(a) = &config.access {
        match std::fs::read_to_string(rel(a)) {
            Err(_) => more.push(issue(
                "access",
                "missing",
                format!("access.datalog nicht lesbar: {}", rel(a).display()),
            )),
            Ok(t) => match parse_access(&t) {
                Ok(f) => access = f,
                Err(e) => more.push(issue("access", "format", e.to_string())),
            },
        }
    }
    if !more.is_empty() {
        return Err(err(more));
    }
    let roots = config
        .roots
        .iter()
        .filter_map(|r| parse_root_id_text(r))
        .collect();
    Ok(LoadedNode {
        path: abs,
        config,
        seed: seed.unwrap_or_default(),
        roots,
        access,
    })
}
