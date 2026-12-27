//! Loading a node from the file system: `node.json` with its seed and `access.datalog`.

use crate::config::{ConfigIssue, NodeConfigFile, RootScope};
use crate::config_access::{AccessFact, parse_access};
use crate::config_check::{MAX_APP_KEY, check_node_config};
use crate::renewals::{KeyRing, RENEWALS_FILE, create_key_ring, load_key_ring};
use crate::roots::parse_root_id_text;
use serde_json::Value as J;
use std::io::{ErrorKind, Write};
use std::path::{Path, PathBuf};

/// Loaded and validated configuration.
#[derive(Clone)]
pub struct LoadedNode {
    pub path: PathBuf,
    pub config: NodeConfigFile,
    pub seed: [u8; 32],
    pub roots: Vec<Vec<u8>>,
    /// Scopes of restricted roots (PLANUNG BR1), with the binary root ID.
    pub scopes: Vec<(Vec<u8>, RootScope)>,
    pub access: Vec<AccessFact>,
    /// `appKey` with its renewals from `renewals.key` (2.6).
    pub ring: KeyRing,
    /// The seed file was missing and has just been created (`run_node`, SPEC 11.4).
    pub new_key: bool,
    /// Other users of this computer may read the seed file (SPEC 11.4); always `false` under Windows.
    pub seed_readable: bool,
}

/// Never shows the seed, nor `config`, which may hold the `appKey`.
impl std::fmt::Debug for LoadedNode {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.debug_struct("LoadedNode")
            .field("path", &self.path)
            .field("new_key", &self.new_key)
            .field("seed_readable", &self.seed_readable)
            .finish_non_exhaustive()
    }
}

/// All findings while loading.
#[derive(Debug, Clone)]
pub struct ConfigError {
    pub path: String,
    pub issues: Vec<ConfigIssue>,
}

impl std::fmt::Display for ConfigError {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        write!(f, "{} is invalid:", self.path)?;
        for x in &self.issues {
            let p = if x.path.is_empty() { "(file)" } else { &x.path };
            write!(f, "\n  {p}: {}", x.message)?;
        }
        Ok(())
    }
}

impl std::error::Error for ConfigError {}

/// Seed file: 64 hex characters, trailing whitespace allowed.
pub fn parse_seed_file(text: &str) -> Option<[u8; 32]> {
    let t = text.trim();
    if t.len() != 64 {
        return None;
    }
    hex_decode(t)?.try_into().ok()
}

/// App key file (`appKeyFile`): the key in one line, UTF-8 and 1 to 256 bytes. One line end at the
/// end does not belong to it. Control characters, and at the edges a space or a byte order mark, are
/// errors: nobody sees them, and the node would silently be in another network.
pub fn parse_app_key_file(content: &[u8]) -> Option<String> {
    let t = std::str::from_utf8(content).ok()?;
    let t = match t.strip_suffix('\n') {
        Some(s) => s.strip_suffix('\r').unwrap_or(s),
        None => t,
    };
    let bad = t.is_empty()
        || t.len() > MAX_APP_KEY
        || t.chars().any(|c| c.is_ascii_control())
        || t.starts_with([' ', '\u{feff}'])
        || t.ends_with(' ');
    (!bad).then(|| t.to_string())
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

/// Whether a file with this mode can be read by other users: by everyone, or by the group if the
/// file belongs to this user. A file of somebody else that this user reads through its group is
/// meant to be so, e.g. a secret in Kubernetes. Same in TS and Go.
#[cfg(any(unix, test))]
fn others_may_read(mode: u32, own: bool) -> bool {
    mode & 0o004 != 0 || own && mode & 0o040 != 0
}

/// `others_may_read` for a file; `false` when it is gone.
#[cfg(unix)]
fn readable_by_others(path: &Path) -> bool {
    use std::os::unix::fs::MetadataExt;
    // `uid_t`, without an extra crate (the C library is part of the system).
    unsafe extern "C" {
        safe fn getuid() -> u32;
    }
    std::fs::metadata(path).is_ok_and(|m| others_may_read(m.mode(), m.uid() == getuid()))
}

/// Under Windows the mode says nothing about the rights.
#[cfg(not(unix))]
fn readable_by_others(_: &Path) -> bool {
    false
}

/// Creates a seed file (0600) and never overwrites one: if another start was faster, its seed
/// counts. The seed (`None`: that file is no seed file) and whether it is new.
fn create_seed_file(path: &Path) -> std::io::Result<(Option<[u8; 32]>, bool)> {
    let mut seed = [0u8; 32];
    getrandom::fill(&mut seed).map_err(std::io::Error::other)?;
    let mut o = std::fs::OpenOptions::new();
    o.write(true).create_new(true);
    #[cfg(unix)]
    {
        use std::os::unix::fs::OpenOptionsExt;
        o.mode(0o600);
    }
    match o.open(path) {
        Ok(mut f) => {
            let hex: String = seed.iter().map(|b| format!("{b:02x}")).collect();
            f.write_all(format!("{hex}\n").as_bytes())?;
            Ok((Some(seed), true))
        }
        Err(e) if e.kind() == ErrorKind::AlreadyExists => {
            Ok((parse_seed_file(&std::fs::read_to_string(path)?), false))
        }
        Err(e) => Err(e),
    }
}

/// Loads `node.json` together with the seed, the app key file and `access.datalog`; paths relative to
/// the file. A missing app key file is never created: a new key is another network.
pub fn load_node_config(path: &Path) -> Result<LoadedNode, ConfigError> {
    load_node_config_with(path, false)
}

/// [`load_node_config`]; with `create_seed` (`run_node`) a missing seed file is created once
/// everything else is valid, and `new_key` says so.
pub fn load_node_config_with(path: &Path, create_seed: bool) -> Result<LoadedNode, ConfigError> {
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
        .map_err(|_| err(vec![issue("", "missing", "file not readable".into())]))?;
    let raw: J = serde_json::from_str(&text)
        .map_err(|e| err(vec![issue("", "format", format!("not valid JSON ({e})"))]))?;
    let mut config = check_node_config(&raw).map_err(err)?;
    let mut more = Vec::new();
    let mut seed = None;
    let mut new_key = false;
    let bad_seed = || {
        issue(
            "seed",
            "format",
            "seed file must contain exactly 64 hex characters".into(),
        )
    };
    match std::fs::read_to_string(rel(&config.seed)) {
        Err(e) if create_seed && e.kind() == ErrorKind::NotFound => new_key = true,
        Err(e) => {
            let file = rel(&config.seed);
            let text = if e.kind() == ErrorKind::NotFound {
                format!(
                    "seed file missing: {} (the node creates it at its first start)",
                    file.display()
                )
            } else {
                format!("seed file not readable: {}", file.display())
            };
            more.push(issue("seed", "missing", text));
        }
        Ok(t) => match parse_seed_file(&t) {
            Some(s) => seed = Some(s),
            None => more.push(bad_seed()),
        },
    }
    if let Some(f) = &config.app_key_file {
        let file = rel(f);
        match std::fs::read(&file) {
            Err(e) => {
                let text = if e.kind() == ErrorKind::NotFound {
                    format!(
                        "app key file missing: {} (copy it from another node of this network; a new key would be another network)",
                        file.display()
                    )
                } else {
                    format!("app key file not readable: {}", file.display())
                };
                more.push(issue("appKeyFile", "missing", text));
            }
            Ok(b) => match parse_app_key_file(&b) {
                Some(k) => config.app_key = k,
                None => more.push(issue(
                    "appKeyFile",
                    "format",
                    "app key file must contain the app key in one line: UTF-8, 1 to 256 bytes, no space before or after it".into(),
                )),
            },
        }
    }
    let mut ring = create_key_ring(&config.app_key);
    if !config.app_key.is_empty() {
        match load_key_ring(&rel(RENEWALS_FILE), &config.app_key) {
            Ok(r) => ring = r,
            Err(e) if e.code == "renewals" => more.push(issue(
                RENEWALS_FILE,
                "format",
                format!(
                    "{RENEWALS_FILE} is broken: copy it from another node of this network, or delete it and get a new invitation"
                ),
            )),
            Err(_) => more.push(issue(
                RENEWALS_FILE,
                "missing",
                format!("{RENEWALS_FILE} not readable"),
            )),
        }
    }
    let mut access = Vec::new();
    if let Some(a) = &config.access {
        match std::fs::read_to_string(rel(a)) {
            Err(_) => more.push(issue(
                "access",
                "missing",
                format!("access.datalog not readable: {}", rel(a).display()),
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
    if new_key {
        let file = rel(&config.seed);
        let made = create_seed_file(&file).map_err(|e| {
            err(vec![issue(
                "seed",
                "missing",
                format!(
                    "seed file missing and not creatable: {} ({e})",
                    file.display()
                ),
            )])
        })?;
        seed = Some(made.0.ok_or_else(|| err(vec![bad_seed()]))?);
        new_key = made.1;
    }
    let roots: Vec<Vec<u8>> = config
        .roots
        .iter()
        .filter_map(|r| parse_root_id_text(&r.id))
        .collect();
    let scopes = config
        .roots
        .iter()
        .zip(&roots)
        .filter_map(|(r, id)| r.scope.clone().map(|s| (id.clone(), s)))
        .collect();
    let seed_readable = readable_by_others(&rel(&config.seed));
    Ok(LoadedNode {
        path: abs,
        config,
        seed: seed.unwrap_or_default(),
        roots,
        scopes,
        access,
        ring,
        new_key,
        seed_readable,
    })
}

#[cfg(test)]
mod tests {
    use super::others_may_read;

    /// Same cases as in js/src/run.test.ts.
    #[test]
    fn others_may_read_a_file() {
        for (mode, own, want) in [
            (0o600, true, false),
            (0o400, true, false),
            (0o640, true, true),
            (0o644, true, true),
            (0o604, true, true),
            (0o440, false, false),
            (0o444, false, true),
            (0o777, false, true),
            (0o620, true, false),
        ] {
            assert_eq!(
                others_may_read(0o100000 | mode, own),
                want,
                "{mode:o} {own}"
            );
        }
    }
}
