//! Links `alligator://invite/ali1…` (SPEC 2, PLANUNG EL8, 68.6): the system starts the app
//! with the link as argument. The app registers the scheme for the user at every start
//! (Windows: `HKCU\Software\Classes\alligator`; Linux: an XDG desktop entry; macOS: not yet).
//! A second start with a link hands it to the running app and ends: the running app listens
//! on 127.0.0.1 (random port), and the file `instance` in the app data folder (only for this
//! user) holds port and a random secret. No extra crate (SPEC A.3, like autostart).

use std::io::{BufRead, BufReader, Read, Write};
use std::net::{Ipv4Addr, SocketAddr, TcpListener, TcpStream};
use std::path::Path;
use std::time::Duration;

/// The scheme of the command and the app (EL8).
pub const SCHEME: &str = "alligator";
/// File with port and secret of the running app.
pub const INSTANCE_FILE: &str = "instance";
/// Longest link taken (an invitation has at most 300 characters).
pub const MAX_LINK: usize = 2048;

/// Whether `s` is a link of the scheme (case ignored, also as a QR code gives it).
pub fn is_link(s: &str) -> bool {
    let s = s.trim();
    s.len() <= MAX_LINK
        && s.len() > SCHEME.len() + 3
        && s[..SCHEME.len() + 3].eq_ignore_ascii_case(&format!("{SCHEME}://"))
}

/// The link among the program arguments (the first is the program itself).
pub fn link_arg(args: impl IntoIterator<Item = String>) -> Option<String> {
    args.into_iter()
        .skip(1)
        .find(|a| is_link(a))
        .map(|a| a.trim().to_string())
}

fn hex(b: &[u8]) -> String {
    b.iter().map(|x| format!("{x:02x}")).collect()
}

/// Hands `link` to the app running for this user (data folder `dir`); false if none answers.
pub fn forward(dir: &Path, link: &str) -> bool {
    let Ok(text) = std::fs::read_to_string(dir.join(INSTANCE_FILE)) else {
        return false;
    };
    let mut parts = text.split_whitespace();
    let (Some(port), Some(secret)) = (
        parts.next().and_then(|p| p.parse::<u16>().ok()),
        parts.next(),
    ) else {
        return false;
    };
    let addr = SocketAddr::from((Ipv4Addr::LOCALHOST, port));
    let Ok(mut s) = TcpStream::connect_timeout(&addr, Duration::from_secs(2)) else {
        return false;
    };
    let _ = s.set_read_timeout(Some(Duration::from_secs(5)));
    let _ = s.set_write_timeout(Some(Duration::from_secs(5)));
    if s.write_all(format!("{secret}\n{}\n", link.trim()).as_bytes())
        .is_err()
    {
        return false;
    }
    let mut answer = String::new();
    let _ = BufReader::new(s).read_line(&mut answer);
    answer.trim() == "ok"
}

/// Equal in constant time (the secret).
fn same(a: &[u8], b: &[u8]) -> bool {
    a.len() == b.len() && a.iter().zip(b).fold(0u8, |d, (x, y)| d | (x ^ y)) == 0
}

/// One connection of `forward`: secret, then the link; `on_link` gets a valid link.
fn take(s: TcpStream, secret: &str, on_link: &(dyn Fn(String) + Send + Sync)) {
    let _ = s.set_read_timeout(Some(Duration::from_secs(5)));
    let Ok(mut w) = s.try_clone() else { return };
    let mut r = BufReader::new(s.take((MAX_LINK + 128) as u64));
    let (mut got, mut link) = (String::new(), String::new());
    let ok = r.read_line(&mut got).is_ok()
        && same(got.trim().as_bytes(), secret.as_bytes())
        && r.read_line(&mut link).is_ok()
        && is_link(&link);
    let _ = w.write_all(if ok { b"ok\n" } else { b"no\n" });
    if ok {
        on_link(link.trim().to_string());
    }
}

/// Listens for links of later starts and writes port and secret to `dir/instance` (replacing a
/// file left by an ended app). `on_link` runs on the listening thread.
pub fn serve(dir: &Path, on_link: impl Fn(String) + Send + Sync + 'static) -> std::io::Result<u16> {
    let listener = TcpListener::bind((Ipv4Addr::LOCALHOST, 0))?;
    let port = listener.local_addr()?.port();
    let mut raw = [0u8; 16];
    getrandom::fill(&mut raw).map_err(|e| std::io::Error::other(e.to_string()))?;
    let secret = hex(&raw);
    std::fs::create_dir_all(dir)?;
    let file = dir.join(INSTANCE_FILE);
    let _ = std::fs::remove_file(&file);
    crate::admin::write_secret(&file, format!("{port} {secret}\n").as_bytes())?;
    std::thread::spawn(move || {
        for conn in listener.incoming() {
            if let Ok(s) = conn {
                take(s, &secret, &on_link);
            }
        }
    });
    Ok(port)
}

/// Registers the scheme `scheme` for the user: the system starts `exe` with the link.
pub fn register(scheme: &str, exe: &Path) -> std::io::Result<()> {
    sys::register(scheme, exe)
}

/// Removes the registration again (tests, or when the user wants none).
pub fn unregister(scheme: &str) -> std::io::Result<()> {
    sys::unregister(scheme)
}

/// The program the system starts for `scheme`, if registered (Windows; elsewhere the entry).
pub fn registered(scheme: &str) -> std::io::Result<Option<String>> {
    sys::registered(scheme)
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
        fn RegDeleteTreeW(key: *mut c_void, sub_key: *const u16) -> i32;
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
    const REG_SZ: u32 = 1;
    const RRF_RT_REG_SZ: u32 = 0x2;
    const ERROR_FILE_NOT_FOUND: i32 = 2;

    fn wide(s: &str) -> Vec<u16> {
        s.encode_utf16().chain(std::iter::once(0)).collect()
    }

    fn hkcu() -> *mut c_void {
        HKEY_CURRENT_USER as *mut c_void
    }

    fn key(scheme: &str) -> String {
        format!(r"Software\Classes\{scheme}")
    }

    fn set(sub: &str, value: Option<&str>, data: &str) -> std::io::Result<()> {
        let (sub, data) = (wide(sub), wide(data));
        let value = value.map(wide);
        // SAFETY: NUL-terminated strings (or no value name: the default value); `data` has the
        // given number of bytes.
        let r = unsafe {
            RegSetKeyValueW(
                hkcu(),
                sub.as_ptr(),
                value.as_ref().map_or(std::ptr::null(), |v| v.as_ptr()),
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

    pub(super) fn register(scheme: &str, exe: &Path) -> std::io::Result<()> {
        let k = key(scheme);
        set(&k, None, "URL:Alligator")?;
        set(&k, Some("URL Protocol"), "")?;
        set(
            &format!(r"{k}\DefaultIcon"),
            None,
            &format!("\"{}\",0", exe.display()),
        )?;
        set(
            &format!(r"{k}\shell\open\command"),
            None,
            &format!("\"{}\" \"%1\"", exe.display()),
        )
    }

    pub(super) fn unregister(scheme: &str) -> std::io::Result<()> {
        let k = wide(&key(scheme));
        // SAFETY: NUL-terminated string.
        match unsafe { RegDeleteTreeW(hkcu(), k.as_ptr()) } {
            0 | ERROR_FILE_NOT_FOUND => Ok(()),
            e => Err(std::io::Error::from_raw_os_error(e)),
        }
    }

    pub(super) fn registered(scheme: &str) -> std::io::Result<Option<String>> {
        let sub = wide(&format!(r"{}\shell\open\command", key(scheme)));
        let mut buf = vec![0u16; 2048];
        let mut len = (buf.len() * 2) as u32;
        // SAFETY: NUL-terminated string, no value name (the default value), `buf` has `len` bytes.
        let r = unsafe {
            RegGetValueW(
                hkcu(),
                sub.as_ptr(),
                std::ptr::null(),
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
}

/// Linux: a desktop entry for `x-scheme-handler/<scheme>` (made the default with `xdg-mime`
/// when it exists). macOS needs the scheme in the bundle (`CFBundleURLTypes`): not yet.
#[cfg(not(windows))]
mod sys {
    use std::path::{Path, PathBuf};

    fn file(scheme: &str) -> PathBuf {
        let data = std::env::var_os("XDG_DATA_HOME")
            .map(PathBuf::from)
            .unwrap_or_else(|| {
                std::env::var_os("HOME")
                    .map(PathBuf::from)
                    .unwrap_or_default()
                    .join(".local/share")
            });
        data.join("applications")
            .join(format!("{scheme}-link.desktop"))
    }

    pub(super) fn register(scheme: &str, exe: &Path) -> std::io::Result<()> {
        if cfg!(target_os = "macos") {
            return Ok(());
        }
        let f = file(scheme);
        if let Some(d) = f.parent() {
            std::fs::create_dir_all(d)?;
        }
        std::fs::write(
            &f,
            format!(
                "[Desktop Entry]\nType=Application\nName=Alligator\nExec=\"{}\" %u\nNoDisplay=true\nMimeType=x-scheme-handler/{scheme};\n",
                exe.display()
            ),
        )?;
        let name = f.file_name().and_then(|n| n.to_str()).unwrap_or_default();
        let _ = std::process::Command::new("xdg-mime")
            .args(["default", name, &format!("x-scheme-handler/{scheme}")])
            .status();
        Ok(())
    }

    pub(super) fn unregister(scheme: &str) -> std::io::Result<()> {
        match std::fs::remove_file(file(scheme)) {
            Err(e) if e.kind() != std::io::ErrorKind::NotFound => Err(e),
            _ => Ok(()),
        }
    }

    pub(super) fn registered(scheme: &str) -> std::io::Result<Option<String>> {
        let f = file(scheme);
        Ok(f.exists().then(|| f.display().to_string()))
    }
}
