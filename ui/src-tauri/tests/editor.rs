//! The folder with the code of a node (PLANUNG PN22); neither VS Code nor Claude is started here.

use std::path::{Path, PathBuf};

use alligator_ui::editor::{claude_link, code_folder, editor_info, editor_open};

fn temp(name: &str) -> PathBuf {
    let d = std::env::temp_dir().join(format!("alligator-editor-{name}-{}", std::process::id()));
    let _ = std::fs::remove_dir_all(&d);
    std::fs::create_dir_all(&d).unwrap();
    d
}

fn file(p: PathBuf) -> PathBuf {
    std::fs::create_dir_all(p.parent().unwrap()).unwrap();
    std::fs::write(&p, "{}").unwrap();
    p
}

fn folder(node: &Path, program: Option<&Path>) -> Option<PathBuf> {
    code_folder(node, program.map(|p| p.to_str().unwrap()), None)
}

#[test]
fn service_project_and_own_program() {
    let d = temp("found");
    // `alligator new service`: node/ in the service
    for (name, marker) in [
        ("ts", "package.json"),
        ("go", "go.mod"),
        ("rust", "Cargo.toml"),
    ] {
        let service = d.join(name);
        file(service.join(marker));
        let node = file(service.join("node").join("node.json"));
        assert_eq!(folder(&node, None), Some(service), "{name}");
    }
    // `alligator new project`: the whole project, not one service
    let project = d.join("my-stack");
    file(project.join("project.json"));
    file(project.join("services").join("cam").join("package.json"));
    let node = file(
        project
            .join("networks")
            .join("dev")
            .join("cam")
            .join("node.json"),
    );
    assert_eq!(folder(&node, None), Some(project.clone()));
    // settings elsewhere, the program says where the code is
    let far = file(d.join("far").join("cam").join("node.json"));
    let release = d.join("rust").join("target").join("x").join("release");
    let program = file(release.join("cam.exe"));
    assert_eq!(folder(&far, Some(&program)), Some(d.join("rust")));
    let main = file(project.join("services").join("cam").join("main.ts"));
    assert_eq!(folder(&far, Some(&main)), Some(project));
    let _ = std::fs::remove_dir_all(&d);
}

#[test]
fn nodes_without_code_have_no_folder() {
    let d = temp("none");
    let node = file(d.join("Alligator").join("my-node").join("node.json"));
    assert_eq!(folder(&node, None), None, "only settings and keys");
    assert_eq!(
        folder(&node, Some(Path::new("alligator-node"))),
        None,
        "engine from PATH"
    );
    assert_eq!(
        folder(&node, Some(&d.join("gone.ts"))),
        None,
        "program is gone"
    );
    // a stray package.json in the home folder is no project
    file(d.join("Alligator").join("package.json"));
    let home = d.join("Alligator");
    assert_eq!(code_folder(&node, None, Some(&home)), None);
    assert!(
        folder(&node, None).is_some(),
        "the same folder, not the home folder"
    );
    // a node.json that is not there, and what the UI gets for a node without code
    assert_eq!(folder(&home.join("gone").join("node.json"), None), None);
    let plain = file(d.join("plain").join("node").join("node.json"));
    let plain = plain.to_str().unwrap();
    for app in ["vscode", "claude"] {
        let e = editor_open(plain, None, app).unwrap_err();
        assert_eq!(e.code, "editorNoCode");
    }
    let info: serde_json::Value = serde_json::from_str(&editor_info(plain, None)).unwrap();
    assert_eq!(info, serde_json::json!({ "folder": null, "apps": [] }));
    let _ = std::fs::remove_dir_all(&d);
}

#[test]
fn link_to_claude() {
    let link =
        |folder: &str, schemes: &[&str]| claude_link(Path::new(folder), |s| schemes.contains(&s));
    let both = ["claude", "claude-cli"];
    assert_eq!(
        link(r"C:\my code\käse&q=x", &both).unwrap(),
        "claude://code/new?folder=C%3A%5Cmy%20code%5Ck%C3%A4se%26q%3Dx",
        "nothing in a folder's name becomes a part of the link"
    );
    assert_eq!(
        link("/srv/cam", &["claude-cli"]).unwrap(),
        "claude-cli://open?cwd=%2Fsrv%2Fcam",
        "without the desktop app"
    );
    assert_eq!(link("/srv/cam", &[]), None, "Claude is not installed");
    assert_eq!(link(r"\\server\share\cam", &both), None, "network folder");
}
