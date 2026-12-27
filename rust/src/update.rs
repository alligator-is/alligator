//! Signed updates of the desktop app (SPEC 11.5, PLANUNG 61 step 5.5). A release root signs an
//! update manifest exactly like a revocation (8.8): profile `classic` as `COSE_Sign1` with
//! Ed25519, profile `pq` as `COSE_Sign` with Ed25519 and ML-DSA-65, here with
//! `external_aad = "alligator/2 update"`. The manifest names a version and, per target
//! (`windows-x86_64`, …), where the installer is, its SHA-256 and size. The app takes an update
//! only if the signature fits the release root it trusts, the version is newer than its own
//! and the downloaded file has exactly that size and hash. Fetched over `http://` or from a
//! local path: integrity comes from the signature, not from the transport.

use std::collections::BTreeMap;
use std::path::{Path, PathBuf};
use std::time::Duration;

use sha2::{Digest, Sha256};

use crate::cbor::{Value, decode_value, encode_value};
use crate::issue::{IssueError, Root, sign_root_cose};
use crate::revocations::verify_root_cose;

/// `external_aad` of update signatures.
pub const UPDATE_AAD: &[u8] = b"alligator/2 update";
/// Largest manifest accepted.
pub const MAX_MANIFEST: usize = 64 * 1024;
/// Largest installer accepted.
pub const MAX_INSTALLER: u64 = 256 * 1024 * 1024;
/// Time limit for fetching the manifest.
pub const MANIFEST_TIMEOUT: Duration = Duration::from_secs(15);
/// Time limit for downloading an installer.
pub const DOWNLOAD_TIMEOUT: Duration = Duration::from_secs(600);
const MAX_UINT: i128 = (1 << 53) - 1;

/// The installer for one target.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct UpdateFile {
    /// `http://…` or a local path.
    pub url: String,
    pub sha256: [u8; 32],
    pub size: u64,
}

/// The content of a signed update manifest.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct Update {
    pub root_id: Vec<u8>,
    /// `MAJOR.MINOR.PATCH`.
    pub version: String,
    /// Unix seconds of the release.
    pub date: u64,
    pub notes: String,
    /// Installer per target (`update_target`).
    pub files: BTreeMap<String, UpdateFile>,
}

/// Why an update was not taken; `code` becomes the UI text `error.update.<code>`.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct UpdateError {
    pub code: &'static str,
    pub text: String,
}

fn fail(code: &'static str, text: impl Into<String>) -> UpdateError {
    UpdateError {
        code,
        text: text.into(),
    }
}

/// The target of this build, e.g. `windows-x86_64`, `macos-aarch64`, `linux-x86_64`.
pub fn update_target() -> String {
    format!("{}-{}", std::env::consts::OS, std::env::consts::ARCH)
}

/// `MAJOR.MINOR.PATCH` with decimal numbers, nothing else.
pub fn parse_version(s: &str) -> Option<(u64, u64, u64)> {
    let mut it = s.split('.');
    let mut n = || -> Option<u64> {
        let p = it.next()?;
        if p.is_empty() || p.len() > 9 || !p.bytes().all(|b| b.is_ascii_digit()) {
            return None;
        }
        if p.len() > 1 && p.starts_with('0') {
            return None;
        }
        p.parse().ok()
    };
    let v = (n()?, n()?, n()?);
    it.next().is_none().then_some(v)
}

/// Whether `candidate` is a later version than `current`; false if either is not a version.
pub fn version_newer(candidate: &str, current: &str) -> bool {
    matches!((parse_version(candidate), parse_version(current)), (Some(a), Some(b)) if a > b)
}

/// The signed payload: `[root-id, version, date, notes, {target => [url, sha256, size]}]`.
pub fn update_payload(u: &Update) -> Result<Vec<u8>, String> {
    if parse_version(&u.version).is_none() {
        return Err(format!("{}: version must be MAJOR.MINOR.PATCH", u.version));
    }
    if u.files.is_empty() {
        return Err("an update needs at least one installer".into());
    }
    if i128::from(u.date) > MAX_UINT {
        return Err("date too large".into());
    }
    let mut files = Vec::new();
    for (target, f) in &u.files {
        if f.size == 0 || f.size > MAX_INSTALLER {
            return Err(format!("{target}: size must be 1..={MAX_INSTALLER}"));
        }
        files.push((
            Value::Text(target.clone()),
            Value::Array(vec![
                Value::Text(f.url.clone()),
                Value::Bytes(f.sha256.to_vec()),
                Value::Int(f.size.into()),
            ]),
        ));
    }
    encode_value(&Value::Array(vec![
        Value::Bytes(u.root_id.clone()),
        Value::Text(u.version.clone()),
        Value::Int(u.date.into()),
        Value::Text(u.notes.clone()),
        Value::Map(files),
    ]))
    .map_err(|e| e.to_string())
}

/// Reads the payload strictly; `None` for anything else.
pub fn parse_update_payload(payload: &[u8]) -> Option<Update> {
    let Ok(Value::Array(a)) = decode_value(payload) else {
        return None;
    };
    let [
        Value::Bytes(root_id),
        Value::Text(version),
        Value::Int(date),
        Value::Text(notes),
        Value::Map(m),
    ] = a.as_slice()
    else {
        return None;
    };
    parse_version(version)?;
    if !(0..=MAX_UINT).contains(date) || m.is_empty() {
        return None;
    }
    let mut files = BTreeMap::new();
    for (k, v) in m {
        let (Value::Text(target), Value::Array(f)) = (k, v) else {
            return None;
        };
        let [Value::Text(url), Value::Bytes(hash), Value::Int(size)] = f.as_slice() else {
            return None;
        };
        if *size < 1 || *size > i128::from(MAX_INSTALLER) {
            return None;
        }
        files.insert(
            target.clone(),
            UpdateFile {
                url: url.clone(),
                sha256: hash.as_slice().try_into().ok()?,
                size: *size as u64,
            },
        );
    }
    Some(Update {
        root_id: root_id.clone(),
        version: version.clone(),
        date: *date as u64,
        notes: notes.clone(),
        files,
    })
}

/// Signs a manifest with the release root (same form as a revocation, other `external_aad`).
pub fn sign_update(root: &Root, u: &Update) -> Result<Vec<u8>, IssueError> {
    if u.root_id != root.root_id {
        return Err(IssueError {
            code: "root",
            message: "the manifest names another root".into(),
        });
    }
    let payload = update_payload(u).map_err(|message| IssueError {
        code: "update",
        message,
    })?;
    sign_root_cose(root, payload, UPDATE_AAD)
}

/// Checks a signed manifest against the trusted release root; `root_pq_key` is needed for a
/// root of profile `pq`.
pub fn verify_update(signed: &[u8], root_id: &[u8], root_pq_key: Option<&[u8]>) -> Option<Update> {
    let payload = verify_root_cose(signed, root_id, root_pq_key, UPDATE_AAD)?;
    let u = parse_update_payload(&payload)?;
    (u.root_id == root_id).then_some(u)
}

/// SHA-256 of a file's bytes.
pub fn sha256(b: &[u8]) -> [u8; 32] {
    Sha256::digest(b).into()
}

/// Bytes from `http://…` or a local path (`file://` allowed in front), at most `max`. The proxy is
/// the one of the environment (SPEC 3.1).
pub async fn fetch(source: &str, max: usize, timeout: Duration) -> Result<Vec<u8>, String> {
    if source.starts_with("http://") {
        let (status, body) =
            crate::http::http_request("GET", source, &[], max, timeout, &None).await?;
        if status != 200 {
            return Err(format!("{source}: HTTP {status}"));
        }
        return Ok(body);
    }
    if source.contains("://") && !source.starts_with("file://") {
        return Err(format!(
            "{source}: only http:// or a local path (https with TLS later)"
        ));
    }
    let path = source.strip_prefix("file://").unwrap_or(source);
    let meta = std::fs::metadata(path).map_err(|e| format!("{path}: {e}"))?;
    if meta.len() > max as u64 {
        return Err(format!("{path}: larger than {max} bytes"));
    }
    std::fs::read(path).map_err(|e| format!("{path}: {e}"))
}

/// Fetches and checks the manifest at `source`: the update if it is signed by the release root
/// and newer than `current`, `None` if there is nothing newer.
pub async fn check_update(
    source: &str,
    root_id: &[u8],
    root_pq_key: Option<&[u8]>,
    current: &str,
) -> Result<Option<Update>, UpdateError> {
    let signed = fetch(source, MAX_MANIFEST, MANIFEST_TIMEOUT)
        .await
        .map_err(|e| fail("fetch", e))?;
    let u = verify_update(&signed, root_id, root_pq_key)
        .ok_or_else(|| fail("signature", source.to_string()))?;
    Ok(version_newer(&u.version, current).then_some(u))
}

/// Names that Windows gives to devices, with any ending (`NUL.exe`).
fn device_name(name: &str) -> bool {
    let stem = name.split('.').next().unwrap_or("").to_ascii_uppercase();
    let numbered = |p: &str| {
        stem.strip_prefix(p)
            .is_some_and(|n| n.len() == 1 && n.bytes().all(|b| b.is_ascii_digit()))
    };
    matches!(stem.as_str(), "CON" | "PRN" | "AUX" | "NUL") || numbered("COM") || numbered("LPT")
}

/// File name for a downloaded installer: the last part of the URL, only safe characters.
fn file_name(url: &str, version: &str) -> String {
    let last = url.rsplit(['/', '\\']).next().unwrap_or("");
    let clean: String = last
        .chars()
        .filter(|c| c.is_ascii_alphanumeric() || matches!(c, '.' | '-' | '_'))
        .collect();
    if clean.is_empty() || clean.starts_with('.') || device_name(&clean) {
        format!("alligator-{version}-setup")
    } else {
        clean
    }
}

/// Downloads the installer for `target` into a new folder in `dir` and checks size and SHA-256
/// against the signed manifest; returns the path of the checked file. Who starts it checks it once
/// more ([`open_checked`]).
pub async fn download_update(u: &Update, target: &str, dir: &Path) -> Result<PathBuf, UpdateError> {
    let f = u
        .files
        .get(target)
        .ok_or_else(|| fail("target", target.to_string()))?;
    let bytes = fetch(&f.url, MAX_INSTALLER as usize, DOWNLOAD_TIMEOUT)
        .await
        .map_err(|e| fail("fetch", e))?;
    if bytes.len() as u64 != f.size {
        return Err(fail(
            "size",
            format!("{} instead of {} bytes", bytes.len(), f.size),
        ));
    }
    if sha256(&bytes) != f.sha256 {
        return Err(fail("hash", f.url.clone()));
    }
    let write = || -> std::io::Result<PathBuf> {
        // a folder nobody could prepare: nothing in it is taken over or followed (PLANUNG RA7)
        let mut b = [0u8; 8];
        getrandom::fill(&mut b).map_err(std::io::Error::other)?;
        let name: String = b.iter().map(|x| format!("{x:02x}")).collect();
        std::fs::create_dir_all(dir)?;
        let own = dir.join(name);
        std::fs::create_dir(&own)?;
        let path = own.join(file_name(&f.url, &u.version));
        let mut o = std::fs::OpenOptions::new()
            .write(true)
            .create_new(true)
            .open(&path)?;
        std::io::Write::write_all(&mut o, &bytes)?;
        o.sync_all()?;
        Ok(path)
    };
    write().map_err(|e| fail("write", e.to_string()))
}

/// Opens the downloaded installer and checks its SHA-256 again. As long as the file stays open,
/// nobody can change or replace it on Windows, so what was checked is what gets started.
pub fn open_checked(path: &Path, sha: &[u8; 32]) -> Result<std::fs::File, UpdateError> {
    let read = || -> std::io::Result<(std::fs::File, Vec<u8>)> {
        let mut o = std::fs::OpenOptions::new();
        o.read(true);
        #[cfg(windows)]
        {
            use std::os::windows::fs::OpenOptionsExt;
            const FILE_SHARE_READ: u32 = 1;
            o.share_mode(FILE_SHARE_READ);
        }
        let mut f = o.open(path)?;
        let mut bytes = Vec::new();
        std::io::Read::read_to_end(&mut f, &mut bytes)?;
        Ok((f, bytes))
    };
    let (f, bytes) = read().map_err(|e| fail("write", e.to_string()))?;
    if sha256(&bytes) != *sha {
        return Err(fail("hash", path.display().to_string()));
    }
    Ok(f)
}
