//! Reads the passphrase from the terminal without echo: on Windows with the console mode,
//! elsewhere with `stty -echo`.

use std::io::{BufRead, IsTerminal, Write};

use crate::i18n::{R, fail, text};
use crate::p;

#[cfg(windows)]
mod echo {
    use std::ffi::c_void;

    #[link(name = "kernel32")]
    unsafe extern "system" {
        fn GetStdHandle(n: u32) -> *mut c_void;
        fn GetConsoleMode(h: *mut c_void, mode: *mut u32) -> i32;
        fn SetConsoleMode(h: *mut c_void, mode: u32) -> i32;
    }
    const STD_INPUT_HANDLE: u32 = -10i32 as u32;
    const ENABLE_ECHO_INPUT: u32 = 0x4;

    /// Switches echo off; returns the old mode.
    pub fn off() -> Option<u32> {
        // SAFETY: plain console calls with a valid out pointer.
        unsafe {
            let h = GetStdHandle(STD_INPUT_HANDLE);
            let mut mode = 0u32;
            if GetConsoleMode(h, &mut mode) == 0 {
                return None;
            }
            SetConsoleMode(h, mode & !ENABLE_ECHO_INPUT);
            Some(mode)
        }
    }

    pub fn restore(mode: Option<u32>) {
        if let Some(m) = mode {
            // SAFETY: as above.
            unsafe {
                SetConsoleMode(GetStdHandle(STD_INPUT_HANDLE), m);
            }
        }
    }
}

#[cfg(not(windows))]
mod echo {
    use std::process::{Command, Stdio};

    fn stty(arg: &str) -> bool {
        Command::new("stty")
            .arg(arg)
            .stdin(Stdio::inherit())
            .status()
            .is_ok_and(|s| s.success())
    }

    pub fn off() -> Option<u32> {
        stty("-echo").then_some(0)
    }

    pub fn restore(mode: Option<u32>) {
        if mode.is_some() {
            stty("echo");
        }
    }
}

pub fn prompt_hidden(prompt: &str) -> R<String> {
    if !std::io::stdin().is_terminal() {
        return Err(fail("noTerminal", p!()));
    }
    let mut err = std::io::stderr();
    let _ = write!(err, "{prompt}");
    let _ = err.flush();
    let mode = echo::off();
    let mut line = String::new();
    let r = std::io::stdin().lock().read_line(&mut line);
    echo::restore(mode);
    let _ = writeln!(err);
    r.map_err(text)?;
    if line.is_empty() {
        return Err(fail("aborted", p!()));
    }
    Ok(line.trim_end_matches(['\r', '\n']).to_string())
}
