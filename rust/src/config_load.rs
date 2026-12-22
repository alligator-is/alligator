//! Loading a node from the file system: `node.json` with its seed and `access.datalog`.

use crate::config::{ConfigIssue, NodeConfigFile, RootScope};
use crate::config_access::{AccessFact, parse_access};
use crate::config_check::check_node_config;
use crate::roots::parse_root_id_text;
use serde_json::Value as J;
use std::path::{Path, PathBuf};

/// Loaded and validated configuration.
#[derive(Debug, Clone)]
pub struct LoadedNode {
    pub path: PathBuf,
    pub config: NodeConfigFile,
    pub seed: [u8; 32],
    pub roots: Vec<Vec<u8>>,
    /// Scopes of restricted roots (PLANUNG BR1), with the binary root ID.
    pub scopes: Vec<(Vec<u8>, RootScope)>,
    pub access: Vec<AccessFact>,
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

/// Loads `node.json` together with the seed and `access.datalog`; paths relative to the file.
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
        .map_err(|_| err(vec![issue("", "missing", "file not readable".into())]))?;
    let raw: J = serde_json::from_str(&text)
        .map_err(|e| err(vec![issue("", "format", format!("not valid JSON ({e})"))]))?;
    let config = check_node_config(&raw).map_err(err)?;
    let mut more = Vec::new();
    let mut seed = None;
    match std::fs::read_to_string(rel(&config.seed)) {
        Err(_) => more.push(issue(
            "seed",
            "missing",
            format!("seed file not readable: {}", rel(&config.seed).display()),
        )),
        Ok(t) => match parse_seed_file(&t) {
            Some(s) => seed = Some(s),
            None => more.push(issue(
                "seed",
                "format",
                "seed file must contain exactly 64 hex characters".into(),
            )),
        },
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
    Ok(LoadedNode {
        path: abs,
        config,
        seed: seed.unwrap_or_default(),
        roots,
        scopes,
        access,
    })
}
