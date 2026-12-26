//! Updates of the app (SPEC 11.5, PLANUNG 61 step 5.5): checks a manifest signed by the release
//! root, downloads the installer, checks size and SHA-256 and starts it. Which root and which
//! address count comes from the build (`ALLIGATOR_UPDATE_URL`, `ALLIGATOR_UPDATE_ROOT`,
//! `ALLIGATOR_UPDATE_ROOT_PQ_KEY`) or from `update.json` in the app's config folder, which the user
//! sets from a trust file written by `alligator release trust`.

use std::path::{Path, PathBuf};

use alligator::roots::{parse_root_id_text, root_id_profile, root_id_text, root_pq_key_matches};
use alligator::update::{UpdateError, check_update, download_update, open_checked, update_target};
use serde_json::{Value as J, json};

use crate::admin::{AppError, app_error};

/// File in the app's config folder with address and trusted release root.
pub const CONFIG_FILE: &str = "update.json";

/// Where updates come from and which root signs them.
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct UpdateConfig {
    pub url: String,
    pub root_id: Vec<u8>,
    pub root_pq_key: Option<Vec<u8>>,
    /// `file` or `built-in`.
    pub source: &'static str,
}

fn from_hex(s: &str) -> Option<Vec<u8>> {
    if !s.len().is_multiple_of(2) {
        return None;
    }
    (0..s.len())
        .step_by(2)
        .map(|i| u8::from_str_radix(s.get(i..i + 2)?, 16).ok())
        .collect()
}

fn to_hex(b: &[u8]) -> String {
    b.iter().map(|x| format!("{x:02x}")).collect()
}

/// Checks root ID and pq key: a pq root needs its key, and it must belong to the root ID.
fn trusted(root: &str, pq: Option<&str>) -> Result<(Vec<u8>, Option<Vec<u8>>), AppError> {
    let id = parse_root_id_text(root.trim())
        .ok_or_else(|| app_error("updateTrust", &[("text", "invalid root ID")]))?;
    let key = match pq {
        Some(h) => Some(
            from_hex(h.trim())
                .ok_or_else(|| app_error("updateTrust", &[("text", "invalid hex")]))?,
        ),
        None => None,
    };
    if root_id_profile(&id) == "pq" {
        match &key {
            Some(k) if root_pq_key_matches(&id, k) => {}
            _ => {
                return Err(app_error(
                    "updateTrust",
                    &[("text", "the pq key does not belong to the root ID")],
                ));
            }
        }
    }
    Ok((id, key))
}

fn built_in() -> Option<UpdateConfig> {
    let (url, root) = (
        option_env!("ALLIGATOR_UPDATE_URL")?,
        option_env!("ALLIGATOR_UPDATE_ROOT")?,
    );
    let (root_id, root_pq_key) = trusted(root, option_env!("ALLIGATOR_UPDATE_ROOT_PQ_KEY")).ok()?;
    Some(UpdateConfig {
        url: url.into(),
        root_id,
        root_pq_key,
        source: "built-in",
    })
}

/// The configuration in force: the file in `config_dir`, else the one built in.
pub fn update_config(config_dir: &Path) -> Option<UpdateConfig> {
    let file = std::fs::read_to_string(config_dir.join(CONFIG_FILE))
        .ok()
        .and_then(|s| serde_json::from_str::<J>(&s).ok());
    if let Some(j) = file
        && let (Some(url), Some(root)) = (j["url"].as_str(), j["root"].as_str())
        && let Ok((root_id, root_pq_key)) = trusted(root, j["rootPqKey"].as_str())
    {
        return Some(UpdateConfig {
            url: url.into(),
            root_id,
            root_pq_key,
            source: "file",
        });
    }
    built_in()
}

/// What the UI shows: own version and target, address, root and where they come from.
pub fn update_info(config_dir: &Path, version: &str) -> String {
    let c = update_config(config_dir);
    json!({
        "version": version,
        "target": update_target(),
        "url": c.as_ref().map(|c| c.url.clone()),
        "root": c.as_ref().map(|c| root_id_text(&c.root_id)),
        "source": c.as_ref().map(|c| c.source),
    })
    .to_string()
}

/// Sets address and release root: `trust` is the path of a file from `alligator release trust`;
/// without it the root stays as it is.
pub fn update_configure(config_dir: &Path, url: &str, trust: Option<&str>) -> Result<(), AppError> {
    let url = url.trim();
    if url.is_empty() {
        return Err(app_error("updateNotConfigured", &[]));
    }
    let (root, pq) = match trust {
        Some(p) => {
            let text = std::fs::read_to_string(p)
                .map_err(|e| app_error("updateTrust", &[("text", &format!("{p}: {e}"))]))?;
            let j: J = serde_json::from_str(&text)
                .map_err(|e| app_error("updateTrust", &[("text", &e.to_string())]))?;
            let root = j["root"].as_str().unwrap_or_default().to_string();
            let pq = j["rootPqKey"].as_str().map(str::to_string);
            (root, pq)
        }
        None => {
            let c =
                update_config(config_dir).ok_or_else(|| app_error("updateTrustMissing", &[]))?;
            (
                root_id_text(&c.root_id),
                c.root_pq_key.as_deref().map(to_hex),
            )
        }
    };
    trusted(&root, pq.as_deref())?;
    let mut j = json!({ "url": url, "root": root });
    if let Some(k) = pq {
        j["rootPqKey"] = J::String(k);
    }
    std::fs::create_dir_all(config_dir)
        .map_err(|e| app_error("updateWrite", &[("text", &e.to_string())]))?;
    std::fs::write(
        config_dir.join(CONFIG_FILE),
        serde_json::to_string_pretty(&j).unwrap_or_default() + "\n",
    )
    .map_err(|e| app_error("updateWrite", &[("text", &e.to_string())]))
}

fn update_error(e: UpdateError) -> AppError {
    let code = match e.code {
        "fetch" => "updateFetch",
        "signature" => "updateSignature",
        "target" => "updateTarget",
        "size" => "updateSize",
        "hash" => "updateHash",
        _ => "updateWrite",
    };
    app_error(code, &[("text", &e.text)])
}

/// Looks for a newer version: `{"update": null}` or the version with date, notes and size.
pub async fn update_check(config_dir: &Path, version: &str) -> Result<String, AppError> {
    let c = update_config(config_dir).ok_or_else(|| app_error("updateNotConfigured", &[]))?;
    let u = check_update(&c.url, &c.root_id, c.root_pq_key.as_deref(), version)
        .await
        .map_err(update_error)?;
    let target = update_target();
    Ok(match u {
        None => json!({ "update": null }),
        Some(u) => json!({ "update": {
            "version": u.version,
            "date": u.date,
            "notes": u.notes,
            "size": u.files.get(&target).map(|f| f.size),
        }}),
    }
    .to_string())
}

/// A downloaded installer and the hash it must have.
#[derive(Clone, Debug)]
pub struct Installer {
    pub path: PathBuf,
    pub sha256: [u8; 32],
}

/// Checks again and downloads the installer into `download_dir` (what is there from earlier goes);
/// returns it once size and hash fit the signed manifest.
pub async fn update_download(
    config_dir: &Path,
    download_dir: &Path,
    version: &str,
) -> Result<Installer, AppError> {
    let c = update_config(config_dir).ok_or_else(|| app_error("updateNotConfigured", &[]))?;
    let u = check_update(&c.url, &c.root_id, c.root_pq_key.as_deref(), version)
        .await
        .map_err(update_error)?
        .ok_or_else(|| app_error("updateNone", &[]))?;
    let _ = std::fs::remove_dir_all(download_dir);
    let target = update_target();
    let path = download_update(&u, &target, download_dir)
        .await
        .map_err(update_error)?;
    let sha256 = u.files[&target].sha256;
    Ok(Installer { path, sha256 })
}

/// Starts the installer after checking it once more (PLANUNG RA7). Windows: the NSIS installer of the app passive, as an update,
/// and it restarts the app (`/P /UPDATE /R`); the caller ends the app right after. Elsewhere the
/// file is opened for the user.
pub fn launch_installer(i: &Installer) -> Result<(), AppError> {
    let path = &i.path;
    // open until it runs: nobody can put another one in its place
    let _open = open_checked(path, &i.sha256).map_err(update_error)?;
    let r = if cfg!(windows) {
        std::process::Command::new(path)
            .args(["/P", "/UPDATE", "/R"])
            .spawn()
    } else if cfg!(target_os = "macos") {
        std::process::Command::new("open").arg(path).spawn()
    } else {
        std::process::Command::new("xdg-open").arg(path).spawn()
    };
    r.map(|_| ())
        .map_err(|e| app_error("updateLaunch", &[("text", &e.to_string())]))
}
