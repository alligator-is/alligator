//! Connections the user made by hand, kept for the next start (PLANUNG RA8): `connections.json` in the
//! app's data folder, only for this user. It holds tickets, permissions and app keys, so the web part
//! gets only peer and kind.

use std::path::{Path, PathBuf};
use std::sync::Mutex;

use serde::{Deserialize, Serialize};

use crate::admin::{AppError, TargetInput, app_error};

pub const CONNECTIONS_FILE: &str = "connections.json";

#[derive(Clone, Debug, Serialize, Deserialize)]
struct Entry {
    target: TargetInput,
    peer: String,
}

/// The kept connections and their file.
pub struct Kept {
    /// `None`: only in memory (the acceptance connects to nodes that are gone afterwards).
    file: Option<PathBuf>,
    list: Mutex<Vec<Entry>>,
}

/// What the web part sees of one.
#[derive(Clone, Debug, PartialEq, Eq, Serialize)]
pub struct KeptInfo {
    pub peer: String,
    pub kind: &'static str,
}

fn kind_of(t: &TargetInput) -> Option<&'static str> {
    match t {
        TargetInput::Local { .. } => Some("local"),
        TargetInput::Network { .. } => Some("network"),
        TargetInput::Kept { .. } => None,
    }
}

pub fn load_kept(dir: &Path) -> Kept {
    let file = std::env::var_os(crate::guard::ACCEPTANCE)
        .is_none()
        .then(|| dir.join(CONNECTIONS_FILE));
    let list = (file.as_ref())
        .and_then(|f| std::fs::read_to_string(f).ok())
        .and_then(|s| serde_json::from_str(&s).ok())
        .unwrap_or_default();
    Kept {
        file,
        list: Mutex::new(list),
    }
}

/// Changes the list and writes it.
fn change(k: &Kept, f: impl FnOnce(&mut Vec<Entry>)) -> Result<(), AppError> {
    let mut list = k.list.lock().unwrap();
    f(&mut list);
    let Some(file) = &k.file else { return Ok(()) };
    let write = || -> std::io::Result<()> {
        let text = serde_json::to_string(&*list).map_err(std::io::Error::other)?;
        if let Some(d) = file.parent() {
            std::fs::create_dir_all(d)?;
        }
        alligator::node::write_private(file, text.as_bytes())
    };
    write().map_err(|e| {
        let path = file.display().to_string();
        app_error(
            "fileUnreadable",
            &[("path", &path), ("text", &e.to_string())],
        )
    })
}

/// Keeps a target; a former one for the same peer and kind is replaced.
pub fn kept_add(k: &Kept, target: TargetInput, peer: &str) -> Result<(), AppError> {
    let Some(kind) = kind_of(&target) else {
        return Ok(()); // kept already
    };
    change(k, |list| {
        list.retain(|e| e.peer != peer || kind_of(&e.target) != Some(kind));
        list.push(Entry {
            target,
            peer: peer.into(),
        });
    })
}

pub fn kept_list(k: &Kept) -> Vec<KeptInfo> {
    let list = k.list.lock().unwrap();
    list.iter()
        .filter_map(|e| {
            Some(KeptInfo {
                peer: e.peer.clone(),
                kind: kind_of(&e.target)?,
            })
        })
        .collect()
}

pub fn kept_remove(k: &Kept, peer: &str, kind: &str) -> Result<(), AppError> {
    if !(kept_list(k).iter()).any(|e| e.peer == peer && e.kind == kind) {
        return Ok(());
    }
    change(k, |list| {
        list.retain(|e| e.peer != peer || kind_of(&e.target) != Some(kind));
    })
}

/// The target to connect to: a kept one from the file, any other as it is.
pub fn kept_target(k: &Kept, target: TargetInput) -> Result<TargetInput, AppError> {
    let TargetInput::Kept { peer, way } = &target else {
        return Ok(target);
    };
    let list = k.list.lock().unwrap();
    list.iter()
        .find(|e| e.peer == *peer && kind_of(&e.target) == Some(way.as_str()))
        .map(|e| e.target.clone())
        .ok_or_else(|| app_error("targetMissing", &[]))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn kept_once_per_peer_and_kind_and_only_for_this_user() {
        let dir = std::env::temp_dir().join(format!("al-kept-{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&dir);
        let k = load_kept(&dir);
        let local = |n: &str| TargetInput::Local { node: n.into() };
        let net: TargetInput = serde_json::from_str(
            r#"{"kind":"network","ticket":"alg1x","appKey":"k","tokens":["alt1y"]}"#,
        )
        .unwrap();
        kept_add(&k, local("a"), "p1").unwrap();
        kept_add(&k, net, "p1").unwrap();
        kept_add(&k, local("b"), "p1").unwrap();
        let info = |peer: &str, kind| KeptInfo {
            peer: peer.into(),
            kind,
        };
        // after the next start
        let k = load_kept(&dir);
        assert_eq!(kept_list(&k), [info("p1", "network"), info("p1", "local")]);
        let shown = serde_json::to_string(&kept_list(&k)).unwrap();
        assert!(
            !shown.contains("alg1x") && !shown.contains("alt1y"),
            "{shown}"
        );
        let kept = |way: &str| TargetInput::Kept {
            peer: "p1".into(),
            way: way.into(),
        };
        let t = kept_target(&k, kept("local")).unwrap();
        assert!(matches!(t, TargetInput::Local { node } if node == "b"));
        kept_remove(&k, "p1", "network").unwrap();
        assert_eq!(
            kept_target(&k, kept("network")).unwrap_err().code,
            "targetMissing"
        );
        assert_eq!(kept_list(&load_kept(&dir)), [info("p1", "local")]);
        #[cfg(unix)]
        {
            use std::os::unix::fs::PermissionsExt;
            let m = std::fs::metadata(dir.join(CONNECTIONS_FILE)).unwrap();
            assert_eq!(m.permissions().mode() & 0o777, 0o600);
        }
        let _ = std::fs::remove_dir_all(&dir);
    }
}
