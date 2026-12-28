//! Links `alligator://invite/ali1…` (SPEC 2, PLANUNG EL8, 68.6): the system starts the app
//! with the link as argument. The app registers the scheme for the user at every start
//! (Windows: `HKCU\Software\Classes\alligator`; Linux: an XDG desktop entry; macOS: not yet).
//! A second start hands its link to the running app and ends; without a link the running app only
//! comes to the front. If no app runs, the start with the link starts the app without it and hands it over
//! ([`start_again`]). The running app listens on 127.0.0.1 (random port), and the file `instance` in
//! the app's local data folder (only for this user) holds port and a random secret. Both sides prove
//! that they know the secret before the link goes over: after the app has ended, somebody else on this
//! computer may listen on its port (PLANUNG RA4). No extra crate (SPEC A.3, like autostart).

use std::io::{BufRead, BufReader, Read, Write};
use std::net::{Ipv4Addr, SocketAddr, TcpListener, TcpStream};
use std::path::Path;
use std::time::Duration;

/// The scheme of the command and the app (EL8).
pub const SCHEME: &str = "alligator";
/// File with port and secret of the running app.
pub const INSTANCE_FILE: &str = "instance";
/// Longest link taken (an invitation has at most 400 characters).
pub const MAX_LINK: usize = 2048;

/// Whether `s` is a link of the scheme (case ignored, also as a QR code gives it). None has a space or
/// a quotation mark: Windows puts the link into a command line (PLANUNG RA14).
pub fn is_link(s: &str) -> bool {
    let s = alligator::trim_text(s);
    s.len() <= MAX_LINK
        && !s.contains(|c: char| c.is_whitespace() || c.is_control() || c == '"')
        && s.len() > SCHEME.len() + 3
        && s[..SCHEME.len() + 3].eq_ignore_ascii_case(&format!("{SCHEME}://"))
}

/// The link among the program arguments (the first is the program itself).
pub fn link_arg(args: impl IntoIterator<Item = String>) -> Option<String> {
    args.into_iter()
        .skip(1)
        .find(|a| is_link(a))
        .map(|a| alligator::trim_text(&a).to_string())
}

/// Argument of the start that gets its link over standard input ([`start_again`]).
pub const LINK_INPUT_ARG: &str = "--link-input";

/// Starts the program once more, without the link among its arguments, and hands the link over its standard
/// input; the caller ends. Otherwise the invitation would stand in the list of programs as long as the
/// app runs, under Linux for every user of the computer (PLANUNG RE7).
pub fn start_again(
    exe: &Path,
    args: impl IntoIterator<Item = String>,
    link: &str,
) -> std::io::Result<()> {
    let rest = args
        .into_iter()
        .skip(1)
        .filter(|a| !is_link(a) && a != LINK_INPUT_ARG);
    let mut child = std::process::Command::new(exe)
        .args(rest)
        .arg(LINK_INPUT_ARG)
        .stdin(std::process::Stdio::piped())
        .spawn()?;
    let mut to = child.stdin.take().ok_or(std::io::ErrorKind::BrokenPipe)?;
    to.write_all(format!("{link}\n").as_bytes())
}

/// The link that [`start_again`] hands over: one line of `input`.
pub fn read_link(input: impl Read) -> Option<String> {
    let mut line = String::new();
    BufReader::new(input.take(MAX_LINK as u64 + 2))
        .read_line(&mut line)
        .ok()?;
    let l = alligator::trim_text(&line);
    is_link(l).then(|| l.to_string())
}

fn hex(b: &[u8]) -> String {
    b.iter().map(|x| format!("{x:02x}")).collect()
}

/// What a second start says without a link: it only wants the running app in front, or nothing.
const SHOW: &str = "show";
const QUIET: &str = "quiet";

/// What a second start wants from the running app.
#[derive(Clone, Debug, PartialEq, Eq)]
pub enum Wish {
    /// Show this link.
    Link(String),
    /// Come to the front.
    Show,
    /// Nothing: started by the system at login while it runs already.
    Quiet,
}

fn wish_line(w: &Wish) -> &str {
    match w {
        Wish::Link(l) => l.trim(),
        Wish::Show => SHOW,
        Wish::Quiet => QUIET,
    }
}

fn wish_of(line: &str) -> Option<Wish> {
    match line.trim() {
        SHOW => Some(Wish::Show),
        QUIET => Some(Wish::Quiet),
        l if is_link(l) => Some(Wish::Link(l.to_string())),
        _ => None,
    }
}

fn random_hex() -> std::io::Result<String> {
    let mut raw = [0u8; 16];
    getrandom::fill(&mut raw).map_err(|e| std::io::Error::other(e.to_string()))?;
    Ok(hex(&raw))
}

/// Proof of knowing the secret, for one side (`who`) and the random numbers of both.
fn proof(secret: &str, who: &str, starter: &str, app: &str) -> String {
    use alligator::update::sha256;
    let inner = sha256(format!("{secret}\n{who}\n{starter}\n{app}").as_bytes());
    hex(&sha256(format!("{secret}\n{}", hex(&inner)).as_bytes()))
}

/// Hands a wish to the app running for this user (folder `dir`); false if none answers, or somebody
/// who does not know the secret.
pub fn forward(dir: &Path, wish: &Wish) -> bool {
    hand_over(dir, wish).is_some()
}

fn hand_over(dir: &Path, wish: &Wish) -> Option<()> {
    let text = std::fs::read_to_string(dir.join(INSTANCE_FILE)).ok()?;
    let mut parts = text.split_whitespace();
    let port: u16 = parts.next()?.parse().ok()?;
    let secret = parts.next()?;
    let addr = SocketAddr::from((Ipv4Addr::LOCALHOST, port));
    let mut s = TcpStream::connect_timeout(&addr, Duration::from_secs(1)).ok()?;
    let _ = s.set_read_timeout(Some(Duration::from_secs(5)));
    let _ = s.set_write_timeout(Some(Duration::from_secs(5)));
    let mine = random_hex().ok()?;
    s.write_all(format!("{mine}\n").as_bytes()).ok()?;
    let mut r = BufReader::new(s.try_clone().ok()?.take(1024));
    let mut line = String::new();
    r.read_line(&mut line).ok()?;
    let (theirs, shown) = line.trim().split_once(' ')?;
    if !same(
        shown.as_bytes(),
        proof(secret, "app", &mine, theirs).as_bytes(),
    ) {
        return None;
    }
    let answer = proof(secret, "start", &mine, theirs);
    s.write_all(format!("{answer}\n{}\n", wish_line(wish)).as_bytes())
        .ok()?;
    line.clear();
    r.read_line(&mut line).ok()?;
    (line.trim() == "ok").then_some(())
}

/// Equal in constant time (the secret).
fn same(a: &[u8], b: &[u8]) -> bool {
    a.len() == b.len() && a.iter().zip(b).fold(0u8, |d, (x, y)| d | (x ^ y)) == 0
}

/// One connection of `forward`; `on_wish` gets what the starter wants once it has proved itself.
fn take(s: TcpStream, secret: &str, on_wish: &(dyn Fn(Wish) + Send + Sync)) -> Option<()> {
    let _ = s.set_read_timeout(Some(Duration::from_secs(5)));
    let _ = s.set_write_timeout(Some(Duration::from_secs(5)));
    let mut w = s.try_clone().ok()?;
    let mut r = BufReader::new(s.take((MAX_LINK + 256) as u64));
    let mut line = String::new();
    r.read_line(&mut line).ok()?;
    let theirs = line.trim().to_string();
    let mine = random_hex().ok()?;
    let shown = proof(secret, "app", &theirs, &mine);
    w.write_all(format!("{mine} {shown}\n").as_bytes()).ok()?;
    line.clear();
    r.read_line(&mut line).ok()?;
    let known = same(
        line.trim().as_bytes(),
        proof(secret, "start", &theirs, &mine).as_bytes(),
    );
    line.clear();
    let wish = known
        .then(|| r.read_line(&mut line).ok().and_then(|_| wish_of(&line)))
        .flatten();
    let _ = w.write_all(if wish.is_some() { b"ok\n" } else { b"no\n" });
    on_wish(wish?);
    Some(())
}

/// Listens for later starts and writes port and secret to `dir/instance` (replacing a file left by
/// an app that was killed). `on_wish` runs on the listening thread. The result is what the file holds,
/// for [`ended`].
pub fn serve(
    dir: &Path,
    on_wish: impl Fn(Wish) + Send + Sync + 'static,
) -> std::io::Result<String> {
    let listener = TcpListener::bind((Ipv4Addr::LOCALHOST, 0))?;
    let port = listener.local_addr()?.port();
    let secret = random_hex()?;
    std::fs::create_dir_all(dir)?;
    let text = format!("{port} {secret}\n");
    alligator::node::write_private(&dir.join(INSTANCE_FILE), text.as_bytes())?;
    std::thread::spawn(move || {
        for s in listener.incoming().flatten() {
            take(s, &secret, &on_wish);
        }
    });
    Ok(text)
}

/// Removes the file of this app when it ends, unless a later one has written its own.
pub fn ended(dir: &Path, text: &str) {
    let file = dir.join(INSTANCE_FILE);
    if std::fs::read_to_string(&file).is_ok_and(|t| t == text) {
        let _ = std::fs::remove_file(&file);
    }
}

/// Whether this start may register its program for the scheme (PLANUNG RA14): always if nobody is
/// registered or the program of the entry is gone; a build of a developer never takes it from another.
pub fn may_register(entry: Option<&str>, exe: &Path) -> bool {
    let Some(e) = entry else { return true };
    // Windows: `"<program>" "%1"`; Linux: the path of the entry, which holds the program
    let program = match std::fs::read_to_string(e) {
        Ok(desktop) if e.ends_with(".desktop") => desktop
            .lines()
            .find_map(|l| l.strip_prefix("Exec=\""))
            .and_then(|l| l.split('"').next())
            .map(str::to_string),
        _ => e.split('"').nth(1).map(str::to_string),
    };
    let Some(program) = program else { return true };
    let program = Path::new(&program);
    if program == exe || !program.is_file() {
        return true;
    }
    !exe.components().any(|c| c.as_os_str() == "target")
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
