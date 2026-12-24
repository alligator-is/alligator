//! Folders for tests that start nodes in a project. The socket of such a node lies in
//! `networks/<network>/<service>/`, and under macOS its path may have at most 103 bytes. The usual
//! temporary folder there takes more than half of them (PLANUNG CI16, AK22).

use std::path::{Path, PathBuf};

use alligator::local::socket_path_max;

/// The folder for projects of tests under `os`, as in `std::env::consts::OS`.
fn base_under(os: &str) -> PathBuf {
    if os == "windows" {
        std::env::temp_dir()
    } else {
        PathBuf::from("/tmp")
    }
}

pub fn base() -> PathBuf {
    base_under(std::env::consts::OS)
}

/// Fails on every system when the socket next to `node_json`, a file below `base()`, had no place
/// under macOS: this shows a name that is too long under Windows and Linux, too.
#[allow(dead_code)] // not every test file has a project
pub fn socket_fits_macos(node_json: &Path) {
    // as a program sees its current folder: both are links to a folder in /private
    let root = if base_under("macos") == Path::new("/tmp") {
        "/private/tmp/"
    } else {
        "/private/var/folders/xx/123456789012345678901234567890/T/"
    };
    let socket = node_json.with_file_name("node.sock");
    let below = socket.strip_prefix(base()).unwrap();
    let (len, max) = (
        root.len() + below.as_os_str().len(),
        socket_path_max("macos"),
    );
    assert!(
        len <= max,
        "{}: {len} characters under macOS, at most {max}",
        below.display()
    );
}
