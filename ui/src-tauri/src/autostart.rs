//! Starting with the system (PLANUNG 61, step 5.5): the app starts at login if the user wants
//! (off by default), then only with its tray icon (`--autostart`); and nodes the user marked
//! start with the app. Windows: value in `HKCU\…\Run`; macOS: a LaunchAgent; Linux: an XDG
//! autostart entry.

use std::path::{Path, PathBuf};

use serde_json::json;

use crate::admin::{AppError, app_error};
use crate::runner::StartInput;

/// Argument with which the system starts the app: no window, only the tray icon.
pub const AUTOSTART_ARG: &str = "--autostart";
/// Name of the autostart entry.
pub const ENTRY: &str = "Alligator";
/// File in the app's config folder with the nodes that start with the app.
pub const NODES_FILE: &str = "autostart-nodes.json";

fn io_error(e: impl std::fmt::Display) -> AppError {
    app_error("autostart", &[("text", &e.to_string())])
}

/// Command line the system runs at login.
fn command_line(exe: &Path) -> String {
    format!("\"{}\" {AUTOSTART_ARG}", exe.display())
}

/// Whether the app starts at login, and with which command (`name`: entry name, for tests).
pub fn app_autostart_get(name: &str) -> Result<String, AppError> {
    let cmd = sys::get(name).map_err(io_error)?;
    Ok(json!({ "on": cmd.is_some(), "command": cmd }).to_string())
}

/// Turns starting at login on (with this program) or off.
pub fn app_autostart_set(name: &str, on: bool, exe: &Path) -> Result<(), AppError> {
    if on {
        sys::set(name, &command_line(exe), exe).map_err(io_error)
    } else {
        sys::remove(name).map_err(io_error)
    }
}

/// The nodes that start with the app.
pub fn nodes_read(file: &Path) -> Vec<StartInput> {
    std::fs::read_to_string(file)
        .ok()
        .and_then(|s| serde_json::from_str(&s).ok())
        .unwrap_or_default()
}

/// Marks a node (by the path of its `node.json`) to start with the app, or not; returns the list.
pub fn nodes_set(file: &Path, input: StartInput, on: bool) -> Result<String, AppError> {
    let mut list = nodes_read(file);
    list.retain(|n| n.path != input.path);
    if on {
        list.push(input);
    }
    if let Some(dir) = file.parent() {
        std::fs::create_dir_all(dir).map_err(io_error)?;
    }
    let text = serde_json::to_string_pretty(&list).map_err(io_error)?;
    std::fs::write(file, text + "\n").map_err(io_error)?;
    Ok(serde_json::to_string(&list).unwrap_or_default())
}

/// Path of the nodes file in the config folder.
pub fn nodes_file(config_dir: &Path) -> PathBuf {
    config_dir.join(NODES_FILE)
}

#[cfg(windows)]
mod sys {
    use std::ffi::c_void;
    use std::path::Path;

    #[link(name = "advapi32")]
    unsafe extern "system" {
        fn RegSetKeyValueW(
            key: *mut c_void,
            sub_key: *const u16,
            value: *const u16,
            kind: u32,
            data: *const c_void,
            len: u32,
        ) -> i32;
        fn RegDeleteKeyValueW(key: *mut c_void, sub_key: *const u16, value: *const u16) -> i32;
        fn RegGetValueW(
            key: *mut c_void,
            sub_key: *const u16,
            value: *const u16,
            flags: u32,
            kind: *mut u32,
            data: *mut c_void,
            len: *mut u32,
        ) -> i32;
    }

    const HKEY_CURRENT_USER: usize = 0x8000_0001;
    const RUN: &str = r"Software\Microsoft\Windows\CurrentVersion\Run";
    const REG_SZ: u32 = 1;
    const RRF_RT_REG_SZ: u32 = 0x2;
    const ERROR_FILE_NOT_FOUND: i32 = 2;

    fn wide(s: &str) -> Vec<u16> {
        s.encode_utf16().chain(std::iter::once(0)).collect()
    }

    fn hkcu() -> *mut c_void {
        HKEY_CURRENT_USER as *mut c_void
    }

    pub(super) fn get(name: &str) -> std::io::Result<Option<String>> {
        let (key, value) = (wide(RUN), wide(name));
        let mut buf = vec![0u16; 2048];
        let mut len = (buf.len() * 2) as u32;
        // SAFETY: all strings are NUL-terminated, `buf` has `len` bytes.
        let r = unsafe {
            RegGetValueW(
                hkcu(),
                key.as_ptr(),
                value.as_ptr(),
                RRF_RT_REG_SZ,
                std::ptr::null_mut(),
                buf.as_mut_ptr().cast(),
                &mut len,
            )
        };
        match r {
            0 => {
                let n = (len as usize / 2).saturating_sub(1);
                Ok(Some(String::from_utf16_lossy(&buf[..n])))
            }
            ERROR_FILE_NOT_FOUND => Ok(None),
            e => Err(std::io::Error::from_raw_os_error(e)),
        }
    }

    pub(super) fn set(name: &str, command: &str, _exe: &Path) -> std::io::Result<()> {
        let (key, value, data) = (wide(RUN), wide(name), wide(command));
        // SAFETY: NUL-terminated strings; `data` has the given number of bytes.
        let r = unsafe {
            RegSetKeyValueW(
                hkcu(),
                key.as_ptr(),
                value.as_ptr(),
                REG_SZ,
                data.as_ptr().cast(),
                (data.len() * 2) as u32,
            )
        };
        if r == 0 {
            Ok(())
        } else {
            Err(std::io::Error::from_raw_os_error(r))
        }
    }

    pub(super) fn remove(name: &str) -> std::io::Result<()> {
        let (key, value) = (wide(RUN), wide(name));
        // SAFETY: NUL-terminated strings.
        let r = unsafe { RegDeleteKeyValueW(hkcu(), key.as_ptr(), value.as_ptr()) };
        match r {
            0 | ERROR_FILE_NOT_FOUND => Ok(()),
            e => Err(std::io::Error::from_raw_os_error(e)),
        }
    }
}

/// macOS (LaunchAgent) and Linux (XDG autostart): one file per entry. Not yet tried there.
#[cfg(not(windows))]
mod sys {
    use std::path::{Path, PathBuf};

    fn home() -> PathBuf {
        std::env::var_os("HOME")
            .map(PathBuf::from)
            .unwrap_or_default()
    }

    fn file(name: &str) -> PathBuf {
        if cfg!(target_os = "macos") {
            home()
                .join("Library/LaunchAgents")
                .join(format!("dev.alligator.{name}.plist"))
        } else {
            home()
                .join(".config/autostart")
                .join(format!("{name}.desktop"))
        }
    }

    pub(super) fn get(name: &str) -> std::io::Result<Option<String>> {
        let f = file(name);
        Ok(f.exists().then(|| f.display().to_string()))
    }

    pub(super) fn set(name: &str, command: &str, exe: &Path) -> std::io::Result<()> {
        let f = file(name);
        if let Some(d) = f.parent() {
            std::fs::create_dir_all(d)?;
        }
        let text = if cfg!(target_os = "macos") {
            format!(
                "<?xml version=\"1.0\" encoding=\"UTF-8\"?>\n<!DOCTYPE plist PUBLIC \"-//Apple//DTD PLIST 1.0//EN\" \"http://www.apple.com/DTDs/PropertyList-1.0.dtd\">\n<plist version=\"1.0\"><dict>\n<key>Label</key><string>dev.alligator.{name}</string>\n<key>ProgramArguments</key><array><string>{}</string><string>{}</string></array>\n<key>RunAtLoad</key><true/>\n</dict></plist>\n",
                exe.display(),
                super::AUTOSTART_ARG
            )
        } else {
            format!(
                "[Desktop Entry]\nType=Application\nName={name}\nExec={command}\nX-GNOME-Autostart-enabled=true\n"
            )
        };
        std::fs::write(f, text)
    }

    pub(super) fn remove(name: &str) -> std::io::Result<()> {
        match std::fs::remove_file(file(name)) {
            Err(e) if e.kind() != std::io::ErrorKind::NotFound => Err(e),
            _ => Ok(()),
        }
    }
}
