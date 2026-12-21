//! `alligator ui`: starts the desktop app (Tauri, PLANUNG 61). The app is its own program
//! `alligator-ui` next to `alligator`, so the command itself needs no Tauri; it starts the app
//! and returns, the app keeps running.

use std::path::PathBuf;
use std::process::Command;

use crate::Io;
use crate::args::{Args, one};
use crate::i18n::{R, fail, msg};
use crate::p;

/// `alligator-ui` in the folder of the running `alligator`.
fn sibling() -> PathBuf {
    let name = format!("alligator-ui{}", std::env::consts::EXE_SUFFIX);
    std::env::current_exe()
        .ok()
        .and_then(|p| p.parent().map(|d| d.join(&name)))
        .unwrap_or_else(|| PathBuf::from(name))
}

pub fn ui_cmd(a: &Args, io: &mut Io) -> R<()> {
    let program = match one(a, "program")? {
        Some(p) => io.path(&p),
        None => sibling(),
    };
    if !program.is_file() {
        return Err(fail("uiMissing", p!("path" => program.display())));
    }
    Command::new(&program).spawn().map_err(|e| {
        fail(
            "engineStart",
            p!("program" => program.display(), "text" => e),
        )
    })?;
    io.err(&msg(
        io.lang,
        "uiStarted",
        &p!("program" => program.display()),
    ));
    Ok(())
}
