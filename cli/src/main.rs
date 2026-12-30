//! `alligator`: one command for nodes, roots, tokens and tickets (SPEC 11, A.5). Keys stay
//! in this process; the output for people is German or English (`i18n`).

mod allow;
mod allow_log;
mod allow_ls;
mod app_key;
mod args;
mod cli;
mod deny;
mod dev;
mod dev_app;
mod i18n;
mod invite;
mod invite_device;
mod invite_dial;
mod json_edit;
mod kind_text;
mod known_keys;
mod messages;
mod network_renew;
mod new;
mod new_app;
mod new_files;
mod node;
mod node_access;
mod node_balance;
mod node_forward;
mod node_key;
mod node_stream;
mod node_target;
mod old_method;
mod pairs;
mod partner;
mod passphrase;
mod privacy_report;
mod privacy_texts;
mod release;
mod roots;
mod run;
mod service;
mod shown;
mod ticket;
mod time;
mod types;
mod ui;

use std::io::Write;
use std::path::{Path, PathBuf};
use std::sync::OnceLock;

use i18n::{Lang, R, detect_lang, fail, system_locale, text};

/// The value of `ALLIGATOR_PASSPHRASE`, taken out of the environment at the start.
static GIVEN_PASSPHRASE: OnceLock<Option<String>> = OnceLock::new();

/// Takes the passphrase out of the environment, so that no program the command starts gets it
/// (build tools with scripts of other packages, a service, the app; PLANUNG RA1).
fn take_passphrase() {
    let given = std::env::var("ALLIGATOR_PASSPHRASE").ok();
    // SAFETY: called first in `main`, while there is only this thread.
    unsafe { std::env::remove_var("ALLIGATOR_PASSPHRASE") };
    let _ = GIVEN_PASSPHRASE.set(given);
}

/// Input and output of a command.
pub struct Io {
    pub cwd: PathBuf,
    pub lang: Lang,
}

impl Io {
    pub fn out(&mut self, s: &str) {
        let mut o = std::io::stdout().lock();
        let _ = writeln!(o, "{}", shown::shown(s));
    }
    pub fn err(&mut self, s: &str) {
        let _ = writeln!(std::io::stderr().lock(), "{}", shown::shown(s));
    }
    pub fn flush(&mut self) {
        let _ = std::io::stdout().flush();
    }
    /// Path relative to the working directory.
    pub fn path(&self, p: &str) -> PathBuf {
        let mut out = PathBuf::new();
        for c in self.cwd.join(p).components() {
            match c {
                std::path::Component::CurDir => {}
                std::path::Component::ParentDir if out.parent().is_some() => {
                    out.pop();
                }
                c => out.push(c),
            }
        }
        out
    }
    pub fn now_ms(&self) -> i64 {
        time::now_ms()
    }
    pub fn random(&self, n: usize) -> Vec<u8> {
        let mut b = vec![0u8; n];
        getrandom::fill(&mut b).expect("system random");
        b
    }
    /// The passphrase: `ALLIGATOR_PASSPHRASE` or read hidden from the terminal
    /// (`confirm`: ask twice). It is never printed and never stored.
    pub fn passphrase(&mut self, prompt: &str, confirm: bool) -> R<String> {
        if let Some(Some(p)) = GIVEN_PASSPHRASE.get() {
            return Ok(p.clone());
        }
        let p = passphrase::prompt_hidden(prompt)?;
        if confirm && passphrase::prompt_hidden(&i18n::msg(self.lang, "again", &p!()))? != p {
            return Err(fail("passphraseMismatch", p!()));
        }
        Ok(p)
    }
}

pub fn to_hex(b: &[u8]) -> String {
    b.iter().map(|x| format!("{x:02x}")).collect()
}

pub fn from_hex(s: &str) -> Option<Vec<u8>> {
    if !s.len().is_multiple_of(2) || !s.is_ascii() {
        return None;
    }
    (0..s.len())
        .step_by(2)
        .map(|i| u8::from_str_radix(&s[i..i + 2], 16).ok())
        .collect()
}

/// Writes a new file; fails if it exists. `secret`: readable only by the owner (Unix).
pub fn write_new(path: &Path, data: &[u8], secret: bool) -> R<()> {
    let mut o = std::fs::OpenOptions::new();
    o.write(true).create_new(true);
    #[cfg(unix)]
    if secret {
        use std::os::unix::fs::OpenOptionsExt;
        o.mode(0o600);
    }
    let _ = secret;
    let mut f = o.open(path).map_err(|e| {
        if e.kind() == std::io::ErrorKind::AlreadyExists {
            fail("exists", p!("path" => path.display()))
        } else {
            text(e)
        }
    })?;
    f.write_all(data).map_err(text)
}

fn main() {
    take_passphrase();
    let argv: Vec<String> = std::env::args().skip(1).collect();
    // --lang also for the prompts; cli::run checks the value
    let own = args::split_dashes(&argv).0;
    let given = own.iter().enumerate().find_map(|(i, x)| {
        if x == "--lang" {
            own.get(i + 1).cloned()
        } else {
            x.strip_prefix("--lang=").map(str::to_string)
        }
    });
    let lang = match given.as_deref() {
        Some("de") => Lang::De,
        Some("en") => Lang::En,
        _ => detect_lang(&|k| std::env::var(k).ok(), &system_locale()),
    };
    let mut io = Io {
        cwd: std::env::current_dir().unwrap_or_default(),
        lang,
    };
    let code = cli::run(&argv, &mut io);
    io.flush();
    std::process::exit(code);
}
