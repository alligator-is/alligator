//! Backup and restore of a network folder: the folder of the wizard "First network" holds the
//! encrypted root file and the node folders with `node.seed`, `node.json`, `access.datalog` and
//! `held/`; `node.json` names its files relative to itself, so a copy works in any place. The
//! passphrase is never part of it.

use std::path::{Path, PathBuf};

use serde_json::json;

use crate::admin::{AppError, app_error, write_secret};

/// At most this many files in a folder to copy (a network folder has a handful).
const MAX_FILES: usize = 10_000;

fn file_error(path: &Path, e: std::io::Error) -> AppError {
    app_error(
        "fileUnreadable",
        &[
            ("path", &path.display().to_string()),
            ("text", &e.to_string()),
        ],
    )
}

/// The regular files below `dir` as paths relative to it, sorted; links are left out.
fn files_below(dir: &Path) -> Result<Vec<PathBuf>, AppError> {
    let mut out = Vec::new();
    let mut todo = vec![PathBuf::new()];
    while let Some(rel) = todo.pop() {
        let here = dir.join(&rel);
        for entry in std::fs::read_dir(&here).map_err(|e| file_error(&here, e))? {
            let entry = entry.map_err(|e| file_error(&here, e))?;
            let kind = entry
                .file_type()
                .map_err(|e| file_error(&entry.path(), e))?;
            let rel = rel.join(entry.file_name());
            if kind.is_dir() {
                todo.push(rel);
            } else if kind.is_file() {
                out.push(rel);
            }
            if out.len() > MAX_FILES {
                return Err(app_error(
                    "tooManyFiles",
                    &[("path", &dir.display().to_string())],
                ));
            }
        }
    }
    out.sort();
    Ok(out)
}

/// True for a missing folder or an empty one.
fn free(dir: &Path) -> bool {
    !dir.exists()
        || dir
            .read_dir()
            .map(|mut d| d.next().is_none())
            .unwrap_or(false)
}

/// Copies every file of `from` into `to` (missing or empty; never overwrites), each one only
/// readable by the user, and reads every copy back to compare it. Returns the target folder and
/// the copied files relative to it (with `/`).
pub fn copy_folder(from: &str, to: &str) -> Result<String, AppError> {
    let from = PathBuf::from(from.trim());
    let to = PathBuf::from(to.trim());
    if from.as_os_str().is_empty() || to.as_os_str().is_empty() {
        return Err(app_error("pathMissing", &[]));
    }
    if !from.is_dir() {
        return Err(app_error(
            "folderMissing",
            &[("path", &from.display().to_string())],
        ));
    }
    if to.starts_with(&from) {
        return Err(app_error(
            "folderInside",
            &[("path", &to.display().to_string())],
        ));
    }
    if !free(&to) {
        return Err(app_error(
            "folderNotEmpty",
            &[("path", &to.display().to_string())],
        ));
    }
    let files = files_below(&from)?;
    if files.is_empty() {
        return Err(app_error(
            "folderEmpty",
            &[("path", &from.display().to_string())],
        ));
    }
    for rel in &files {
        let (src, dst) = (from.join(rel), to.join(rel));
        if let Some(dir) = dst.parent() {
            std::fs::create_dir_all(dir).map_err(|e| file_error(dir, e))?;
        }
        let data = std::fs::read(&src).map_err(|e| file_error(&src, e))?;
        write_secret(&dst, &data).map_err(|e| file_error(&dst, e))?;
        if std::fs::read(&dst).map_err(|e| file_error(&dst, e))? != data {
            return Err(app_error(
                "backupDiffers",
                &[("path", &dst.display().to_string())],
            ));
        }
    }
    let names: Vec<String> = files
        .iter()
        .map(|p| p.to_string_lossy().replace('\\', "/"))
        .collect();
    Ok(json!({ "dir": to.display().to_string(), "files": names }).to_string())
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::Value as J;

    fn temp(name: &str) -> PathBuf {
        let d = std::env::temp_dir().join(format!("alligator-copy-{name}-{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&d);
        d
    }

    #[test]
    fn copies_a_network_folder_and_refuses_to_overwrite() {
        let src = temp("src");
        std::fs::create_dir_all(src.join("knoten-1/held")).unwrap();
        std::fs::write(src.join("root-pq.root"), b"enc").unwrap();
        std::fs::write(src.join("knoten-1/node.json"), b"{}").unwrap();
        std::fs::write(src.join("knoten-1/held/t.token"), b"t").unwrap();
        let to = temp("to");
        let out: J = serde_json::from_str(
            &copy_folder(src.to_str().unwrap(), to.to_str().unwrap()).unwrap(),
        )
        .unwrap();
        assert_eq!(
            out["files"],
            json!([
                "knoten-1/held/t.token",
                "knoten-1/node.json",
                "root-pq.root"
            ])
        );
        assert_eq!(std::fs::read(to.join("knoten-1/node.json")).unwrap(), b"{}");
        let again = copy_folder(src.to_str().unwrap(), to.to_str().unwrap()).unwrap_err();
        assert_eq!(again.code, "folderNotEmpty");
        let inside =
            copy_folder(src.to_str().unwrap(), src.join("x").to_str().unwrap()).unwrap_err();
        assert_eq!(inside.code, "folderInside");
        std::fs::remove_dir_all(&src).unwrap();
        std::fs::remove_dir_all(&to).unwrap();
    }
}
