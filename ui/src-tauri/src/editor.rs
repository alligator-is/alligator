//! "Open in VS Code" and "Open in Claude" (PLANUNG PN22): the folder with the code of a node, and
//! opening it there. The folder is always worked out here from the node, never given by the UI. Nodes
//! without code of their own have none: their folder holds only settings and keys.

use std::path::{Path, PathBuf};
use std::process::{Command, Stdio};

use alligator::engine::no_console_window;
use serde_json::json;

use crate::admin::{AppError, app_error};

/// Files that make a folder one with code: TypeScript, Go, Rust.
const CODE_FILES: [&str; 3] = ["package.json", "go.mod", "Cargo.toml"];
/// How far above a program its code may be (`target/<triple>/release/<program>`).
const PROGRAM_UP: usize = 4;

fn has_code(dir: &Path) -> bool {
    CODE_FILES.iter().any(|f| dir.join(f).is_file())
}

/// The project a folder is in: `project.json` next to `networks/` (`alligator new project`).
fn project_of(dir: &Path) -> Option<PathBuf> {
    dir.ancestors()
        .find(|d| d.join("project.json").is_file() && d.join("networks").is_dir())
        .map(Path::to_path_buf)
}

/// The folder with the code of a node: its project, or the service around `node/node.json`, or
/// that of its own program. `home` never counts, a stray `package.json` there is no project.
pub fn code_folder(
    node_json: &Path,
    program: Option<&str>,
    home: Option<&Path>,
) -> Option<PathBuf> {
    let node_json = std::path::absolute(node_json).ok()?;
    let node_dir = node_json.parent()?;
    if !node_json.is_file() {
        return None;
    }
    let fits = |d: &Path| d.parent().is_some() && Some(d) != home && has_code(d);
    let service = || {
        node_dir
            .ancestors()
            .take(2)
            .find(|d| fits(d))
            .map(Path::to_path_buf)
    };
    // only a program given as a path, not `alligator-node` from PATH
    let of_program = || {
        let p = Path::new(program?);
        if !p.is_absolute() || !p.is_file() {
            return None;
        }
        let dir = p.ancestors().skip(1).take(PROGRAM_UP).find(|d| fits(d))?;
        Some(project_of(dir).unwrap_or_else(|| dir.to_path_buf()))
    };
    project_of(node_dir).or_else(service).or_else(of_program)
}

/// VS Code's program, if it is installed.
fn vs_code() -> Option<PathBuf> {
    let var = |n: &str| std::env::var_os(n).map(PathBuf::from);
    let mut places: Vec<PathBuf> = vec![];
    if cfg!(windows) {
        let exe = Path::new("Microsoft VS Code").join("Code.exe");
        places.extend(var("LOCALAPPDATA").map(|d| d.join("Programs").join(&exe)));
        places.extend(var("ProgramFiles").map(|d| d.join(&exe)));
        // elsewhere: `bin` is in PATH, the program one above it
        for d in std::env::split_paths(&var("PATH").unwrap_or_default()) {
            if d.join("code.cmd").is_file() {
                places.extend(d.parent().map(|d| d.join("Code.exe")));
            }
        }
    } else {
        let mac = "Applications/Visual Studio Code.app/Contents/Resources/app/bin/code";
        if cfg!(target_os = "macos") {
            places.push(Path::new("/").join(mac));
            places.extend(var("HOME").map(|d| d.join(mac)));
        }
        places.extend(
            std::env::split_paths(&var("PATH").unwrap_or_default()).map(|d| d.join("code")),
        );
    }
    places.into_iter().find(|p| p.is_file())
}

fn folder_of(node_json: &str, program: Option<&str>) -> Option<PathBuf> {
    code_folder(
        Path::new(node_json),
        program,
        std::env::home_dir().as_deref(),
    )
}

/// `text` for a value in a link: everything but letters, digits and `-._~` as `%XX`.
fn link_value(text: &str) -> String {
    text.bytes()
        .map(|b| match b {
            b'A'..=b'Z' | b'a'..=b'z' | b'0'..=b'9' | b'-' | b'.' | b'_' | b'~' => {
                char::from(b).to_string()
            }
            _ => format!("%{b:02X}"),
        })
        .collect()
}

/// The link that opens `folder` in Claude: in its desktop app, else in Claude Code in a terminal.
/// `handled` says whether a scheme has a program here. Both only fill in the folder; Claude asks
/// before it uses one that came with a link. Network folders are not accepted there.
pub fn claude_link(folder: &Path, handled: impl Fn(&str) -> bool) -> Option<String> {
    let folder = folder.to_str().filter(|f| !f.starts_with(r"\\"))?;
    let value = link_value(folder);
    if handled("claude") {
        Some(format!("claude://code/new?folder={value}"))
    } else if handled("claude-cli") {
        Some(format!("claude-cli://open?cwd={value}"))
    } else {
        None
    }
}

/// `{ "folder": …, "apps": [ "vscode", "claude" ] }`: what [`editor_open`] can open and with what;
/// without own code `null` and no apps.
pub fn editor_info(node_json: &str, program: Option<&str>) -> String {
    let folder = folder_of(node_json, program);
    let mut apps = vec![];
    if let Some(f) = &folder {
        if vs_code().is_some() {
            apps.push("vscode");
        }
        if claude_link(f, sys::handled).is_some() {
            apps.push("claude");
        }
    }
    json!({ "folder": folder.map(|f| f.display().to_string()), "apps": apps }).to_string()
}

/// Opens the folder with the code of this node in `app` (`vscode` or `claude`).
pub fn editor_open(node_json: &str, program: Option<&str>, app: &str) -> Result<(), AppError> {
    let folder = folder_of(node_json, program).ok_or_else(|| app_error("editorNoCode", &[]))?;
    let (name, cmd) = match app {
        "vscode" => {
            let cmd = vs_code().map(|code| {
                let mut cmd = Command::new(code);
                // set in terminals inside VS Code: its program would then run as plain Node.js
                cmd.arg(&folder).env_remove("ELECTRON_RUN_AS_NODE");
                cmd
            });
            ("VS Code", cmd)
        }
        "claude" => {
            let link = claude_link(&folder, sys::handled);
            ("Claude", link.map(|l| sys::open_link(&l)))
        }
        _ => return Err(app_error("invalidArg", &[("text", app)])),
    };
    let mut cmd = cmd.ok_or_else(|| app_error("editorMissing", &[("app", name)]))?;
    cmd.stdin(Stdio::null())
        .stdout(Stdio::null())
        .stderr(Stdio::null());
    no_console_window(&mut cmd);
    let mut child = cmd
        .spawn()
        .map_err(|e| app_error("editorStart", &[("app", name), ("text", &e.to_string())]))?;
    // waited for, so that it does not stay behind as a zombie
    std::thread::spawn(move || child.wait());
    Ok(())
}

#[cfg(windows)]
mod sys {
    use std::process::Command;

    #[link(name = "shlwapi")]
    unsafe extern "system" {
        fn AssocQueryStringW(
            flags: u32,
            what: u32,
            assoc: *const u16,
            extra: *const u16,
            out: *mut u16,
            len: *mut u32,
        ) -> i32;
    }

    const ASSOCF_IS_PROTOCOL: u32 = 0x1000;
    const ASSOCSTR_FRIENDLYAPPNAME: u32 = 4;

    /// Whether a program is there for links of this scheme, also one from the Microsoft Store
    /// (it is not in the registry like others).
    pub(super) fn handled(scheme: &str) -> bool {
        let scheme: Vec<u16> = scheme.encode_utf16().chain(std::iter::once(0)).collect();
        let mut buf = [0u16; 512];
        let mut len = buf.len() as u32;
        // SAFETY: NUL-terminated string, no extra, `buf` holds `len` characters.
        let r = unsafe {
            AssocQueryStringW(
                ASSOCF_IS_PROTOCOL,
                ASSOCSTR_FRIENDLYAPPNAME,
                scheme.as_ptr(),
                std::ptr::null(),
                buf.as_mut_ptr(),
                &mut len,
            )
        };
        r == 0
    }

    pub(super) fn open_link(link: &str) -> Command {
        let mut cmd = Command::new("rundll32.exe");
        cmd.args(["url.dll,FileProtocolHandler", link]);
        cmd
    }
}

/// macOS and Linux. Not yet tried there.
#[cfg(not(windows))]
mod sys {
    use std::path::{Path, PathBuf};
    use std::process::{Command, Stdio};

    pub(super) fn handled(scheme: &str) -> bool {
        if cfg!(target_os = "macos") {
            let home = std::env::home_dir().unwrap_or_default();
            let places: Vec<PathBuf> = match scheme {
                "claude" => vec![
                    Path::new("/Applications/Claude.app").into(),
                    home.join("Applications/Claude.app"),
                ],
                _ => vec![home.join("Applications/Claude Code URL Handler.app")],
            };
            return places.iter().any(|p| p.exists());
        }
        Command::new("xdg-mime")
            .args(["query", "default", &format!("x-scheme-handler/{scheme}")])
            .stdin(Stdio::null())
            .output()
            .is_ok_and(|o| o.status.success() && !o.stdout.trim_ascii().is_empty())
    }

    pub(super) fn open_link(link: &str) -> Command {
        let mut cmd = Command::new(if cfg!(target_os = "macos") {
            "open"
        } else {
            "xdg-open"
        });
        cmd.arg(link);
        cmd
    }
}
