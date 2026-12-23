//! "Open in VS Code" (PLANUNG PN22): the folder with the code of a node, and starting the editor
//! there. The folder is always worked out here from the node, never given by the UI. Nodes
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

/// `{ "folder": … }`: what [`editor_open`] would open; `null` without VS Code or own code.
pub fn editor_info(node_json: &str, program: Option<&str>) -> String {
    let folder = vs_code().and_then(|_| folder_of(node_json, program));
    json!({ "folder": folder.map(|f| f.display().to_string()) }).to_string()
}

/// Opens the folder with the code of this node in VS Code.
pub fn editor_open(node_json: &str, program: Option<&str>) -> Result<(), AppError> {
    let folder = folder_of(node_json, program).ok_or_else(|| app_error("editorNoCode", &[]))?;
    let code = vs_code().ok_or_else(|| app_error("editorMissing", &[]))?;
    let mut cmd = Command::new(code);
    cmd.arg(&folder)
        // set in terminals inside VS Code: its program would then run as plain Node.js
        .env_remove("ELECTRON_RUN_AS_NODE")
        .stdin(Stdio::null())
        .stdout(Stdio::null())
        .stderr(Stdio::null());
    no_console_window(&mut cmd);
    let mut child = cmd
        .spawn()
        .map_err(|e| app_error("editorStart", &[("text", &e.to_string())]))?;
    // waited for, so that it does not stay behind as a zombie
    std::thread::spawn(move || child.wait());
    Ok(())
}
