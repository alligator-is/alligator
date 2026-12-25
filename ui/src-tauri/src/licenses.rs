//! The licenses of the software of others in the app (PLANUNG LZ2). `ui/scripts/licenses.ts`
//! writes the file, the installer puts it into the resource folder (`tauri.bundle.json`).

use std::io::ErrorKind;
use std::path::Path;

use crate::admin::{AppError, app_error};

/// The text of `licenses/THIRD-PARTY.txt` in the resource folder; `None` when it is not there,
/// as in every build without installer.
pub fn third_party(resources: &Path) -> Result<Option<String>, AppError> {
    // joined piece by piece: under Windows the folder can start with `\\?\`, where `/` does not work
    let file = resources.join("licenses").join("THIRD-PARTY.txt");
    match std::fs::read_to_string(&file) {
        Ok(text) => Ok(Some(text)),
        Err(e) if e.kind() == ErrorKind::NotFound => Ok(None),
        Err(e) => Err(app_error(
            "fileUnreadable",
            &[
                ("path", &file.display().to_string()),
                ("text", &e.to_string()),
            ],
        )),
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn text_when_there_none_without() {
        let dir = std::env::temp_dir().join(format!("alligator-licenses-{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&dir);
        std::fs::create_dir_all(dir.join("licenses")).unwrap();
        assert!(matches!(third_party(&dir), Ok(None)));
        std::fs::write(dir.join("licenses").join("THIRD-PARTY.txt"), "MIT\n").unwrap();
        assert!(matches!(third_party(&dir), Ok(Some(t)) if t == "MIT\n"));
        std::fs::remove_dir_all(&dir).unwrap();
    }
}
