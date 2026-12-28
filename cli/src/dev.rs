//! `alligator dev [name]… [--network dev] [-- args…]` (PLANUNG PN1): builds the services of a
//! project (or the one in this folder) with the tools of their language, starts them with their
//! settings of a network and shows their output with the name in front. After a change of the
//! code or the settings a service is built and started again; if the build fails, the old one
//! keeps running. With exactly one service, everything after `--` goes to its program. Files of
//! `alligator types` in the project that no longer fit a started service are written again (PN21).
//! In the network `dev` the apps of the project run as well, see `dev_app.rs`.

use std::collections::hash_map::DefaultHasher;
use std::ffi::OsString;
use std::hash::{Hash, Hasher};
use std::path::Path;
use std::process::{Child, Command, Stdio};
use std::sync::Arc;
use std::sync::atomic::{AtomicU8, AtomicU64, Ordering};
use std::time::{Duration, Instant};

use alligator::app_key::APP_KEY_FILE;
use alligator::engine::end_with_this_process;

use crate::Io;
use crate::allow::tell_missing;
use crate::app_key::{ready_app_key, warn_weak_with_dht};
use crate::args::{Args, one};
use crate::dev_app::{app_args, app_names, app_unit};
use crate::i18n::{R, error_text, fail, msg, text};
use crate::new::{DEV, project_dir, settings_in_dev};
use crate::new_files::code_name;
use crate::p;
use crate::service::{
    SKIP_DIRS, Show, Unit, app_name, build, code_of, line, pass_on, prepare, say, service_name,
    service_names, unit,
};
use crate::types::keep_types;

/// How often the files are looked at; a change counts once two looks see the same.
const TICK: Duration = Duration::from_millis(300);
/// How long a service may take to stop after Ctrl+C or SIGTERM.
const STOP: Duration = Duration::from_secs(5);
/// Files that the build writes, and `alligator node …` when it is called in the folder of the
/// service.
const SKIP_FILES: &[&str] = &[
    "Cargo.lock",
    "go.sum",
    "package-lock.json",
    "admin.seed",
    "admin.target.json",
    "admin.keys.json",
];
const SETTINGS: &[&str] = &["node.json", "access.datalog", APP_KEY_FILE];

/// States of the stop flag. Ctrl+C reaches the services too, SIGTERM only this process.
const RUN: u8 = 0;
const CTRL_C: u8 = 1;
#[cfg(unix)]
const TERM: u8 = 2;

/// The network `dev` of this computer (PLANUNG SA4): it is not in Git, so after `git clone` it has to be
/// created, a service somebody else added gets its settings, and a missing permission is named.
fn ready_dev(project: &Path, names: &[String], io: &mut Io) -> R<()> {
    let services: Vec<String> = (names.iter())
        .filter_map(|n| service_name(n, project, io))
        .filter(|n| code_of(&project.join("services").join(n)).is_some())
        .collect();
    if services.is_empty() {
        return Ok(()); // the error for what was named comes later
    }
    if !project.join("networks").join(DEV).is_dir() {
        return Err(fail("devNoDev", p!()));
    }
    for s in &services {
        settings_in_dev(project, s, io)?;
    }
    let started: Vec<&str> = services.iter().map(String::as_str).collect();
    tell_missing(project, &started, io)
}

/// The apps to run: those named, otherwise all of the project. They run only in the network `dev`: in
/// any other an app is started as its users do it.
fn apps(a: &Args, project: &Path, in_dev: bool, io: &mut Io) -> R<Vec<Unit>> {
    if a.positional.is_empty() {
        let names = if in_dev { app_names(project) } else { vec![] };
        let mut units = Vec::new();
        for n in names {
            match app_unit(&n, project) {
                Ok(u) => units.push(u),
                Err(e) => io.err(&error_text(io.lang, &e)), // the services run all the same
            }
        }
        return Ok(units);
    }
    (a.positional.iter())
        .filter_map(|n| named_app(n, project, io))
        .map(|n| match in_dev {
            true => app_unit(&n, project),
            false => Err(fail("devAppNetwork", p!("name" => n))),
        })
        .collect()
}

/// The app that `what` names; a service comes first.
fn named_app(what: &str, project: &Path, io: &Io) -> Option<String> {
    match service_name(what, project, io) {
        Some(_) => None,
        None => app_name(what, project, io),
    }
}

/// What to run: the services and apps named, otherwise all of the project; without a project the
/// service in this folder.
fn units(a: &Args, io: &mut Io) -> R<Vec<Unit>> {
    let network = one(a, "network")?;
    let project = project_dir(io);
    let in_dev = network.as_deref().unwrap_or(DEV) == DEV;
    let apps = match &project {
        Some(p) => apps(a, p, in_dev, io)?,
        None => vec![],
    };
    let names = if !a.positional.is_empty() {
        let mut names = a.positional.clone();
        names.retain(|n| (project.as_ref()).is_none_or(|p| named_app(n, p, io).is_none()));
        names
    } else if project.is_some() {
        service_names(io)
    } else if code_of(&io.cwd).is_some() {
        vec![".".into()]
    } else {
        return Err(fail("newNoProject", p!()));
    };
    if let Some(project) = &project
        && in_dev
    {
        // also the service that an app calls, when only the app is named
        let mut services = names.clone();
        for s in apps.iter().flat_map(|u| &u.app).map(|of| &of.service) {
            if !services.contains(s) {
                services.push(s.clone());
            }
        }
        ready_dev(project, &services, io)?;
    }
    let mut units = (names.iter())
        .map(|n| unit(n, network.as_deref(), io))
        .collect::<R<Vec<_>>>()?;
    units.extend(apps);
    match units.as_mut_slice() {
        [] => return Err(fail("devNoServices", p!())),
        [u] => u.args = a.after.clone(),
        _ if a.after.is_empty() => {}
        _ => return Err(fail("argsOneService", p!())),
    }
    Ok(units)
}

/// A value that changes with the names, sizes and times of the files.
fn stamp(u: &Unit) -> u64 {
    fn walk(dir: &Path, settings: &Path, h: &mut DefaultHasher) {
        let Ok(list) = std::fs::read_dir(dir) else {
            return;
        };
        let mut entries: Vec<_> = list.flatten().collect();
        entries.sort_by_key(|e| e.file_name());
        for e in entries {
            let name = e.file_name().to_string_lossy().into_owned();
            let Ok(meta) = e.metadata() else { continue };
            if name.starts_with('.') || SKIP_FILES.contains(&name.as_str()) {
                continue;
            }
            if !meta.is_dir() {
                (&name, meta.len(), meta.modified().ok()).hash(h);
            } else if !SKIP_DIRS.contains(&name.as_str()) && e.path() != settings {
                name.hash(h);
                walk(&e.path(), settings, h);
            }
        }
    }
    let mut h = DefaultHasher::new();
    let settings = u.node_json.parent().unwrap_or(Path::new(""));
    walk(&u.dir, settings, &mut h);
    if u.app.is_some() {
        return h.finish(); // the app writes its settings itself
    }
    for f in SETTINGS {
        // the node may write these itself: the content counts, not the time
        std::fs::read(settings.join(f)).ok().hash(&mut h);
    }
    h.finish()
}

fn start(mut c: Command, s: &Show) -> R<Child> {
    let mut child = c
        .stdout(Stdio::piped())
        .stderr(Stdio::piped())
        .spawn()
        .map_err(text)?;
    let _ = end_with_this_process(&child);
    if let Some(o) = child.stdout.take() {
        pass_on(o, s);
    }
    if let Some(e) = child.stderr.take() {
        pass_on(e, s);
    }
    Ok(child)
}

/// Waits until the program ends, at most `STOP`, then ends it.
fn wait_or_kill(c: &mut Child) {
    let since = Instant::now();
    while since.elapsed() < STOP {
        if !matches!(c.try_wait(), Ok(None)) {
            return;
        }
        std::thread::sleep(Duration::from_millis(20));
    }
    let _ = c.kill();
    let _ = c.wait();
}

/// Stops a service: SIGTERM, on Windows (which has none) at once.
fn stop_child(c: &mut Child) {
    if cfg!(unix) {
        let _ = Command::new("kill")
            .args(["-TERM", &c.id().to_string()])
            .status();
        wait_or_kill(c);
    } else {
        let _ = c.kill();
        let _ = c.wait();
    }
}

/// What the program gets. An app waits here for its service; `None` once `current` says no.
fn arguments(u: &Unit, s: &Show, current: impl Fn() -> bool) -> R<Option<Vec<OsString>>> {
    if let Some(of) = &u.app {
        return app_args(u, of, s, current);
    }
    let mut args = vec![u.node_json.clone().into()];
    args.extend(u.args.iter().map(OsString::from));
    Ok(Some(args))
}

/// Builds, starts and watches one service until `stop`; `project`: where files with its types may be.
fn supervise(u: &Unit, project: Option<&Path>, s: &Show, stop: &AtomicU8) {
    // counts the starts and ends: who still asks an earlier program gives up
    let runs = Arc::new(AtomicU64::new(0));
    let mut child: Option<Child> = None;
    let (mut built, mut last) = (None, None);
    // the program has two names in turn: a running one cannot be overwritten on Windows
    let mut slot = 0;
    while stop.load(Ordering::SeqCst) == RUN {
        let now = Some(stamp(u));
        if built.is_none() || (now != built && now == last) {
            if built.is_some() {
                say(s, "devChanged", p!());
            } else {
                say(s, "devBuild", p!("code" => code_name(u.code)));
            }
            let ready = prepare(u, s);
            // before the build: what changes during it counts as the next change
            built = Some(stamp(u));
            let ready = ready.and_then(|()| build(u, &format!("dev/{}-{slot}", u.name), false, s));
            if stop.load(Ordering::SeqCst) != RUN {
                break;
            }
            let started = ready.and_then(|mut c| {
                let Some(args) = arguments(u, s, || stop.load(Ordering::SeqCst) == RUN)? else {
                    return Ok(None);
                };
                if let Some(mut old) = child.take() {
                    stop_child(&mut old);
                }
                c.args(args);
                start(c, s).map(Some)
            });
            match started {
                Ok(None) => break,
                Ok(Some(c)) => {
                    child = Some(c);
                    slot = 1 - slot;
                    let run = runs.fetch_add(1, Ordering::SeqCst) + 1;
                    if let Some(p) = project {
                        let (u, p, s, runs) = (u.clone(), p.to_path_buf(), s.clone(), runs.clone());
                        std::thread::spawn(move || {
                            keep_types(&u, &p, &s, || runs.load(Ordering::SeqCst) == run)
                        });
                    }
                }
                Err(e) => {
                    line(s, &error_text(s.lang, &e));
                    let next = if child.is_some() {
                        "devOldRuns"
                    } else {
                        "devWaits"
                    };
                    say(s, next, p!());
                }
            }
        }
        if let Some(c) = &mut child
            && let Ok(Some(st)) = c.try_wait()
            && stop.load(Ordering::SeqCst) == RUN
        {
            child = None;
            runs.fetch_add(1, Ordering::SeqCst);
            let code = st.code().map_or("-".into(), |c| c.to_string());
            say(s, "devEnded", p!("code" => code));
        }
        last = now;
        std::thread::sleep(TICK);
    }
    runs.fetch_add(1, Ordering::SeqCst);
    if let Some(mut c) = child {
        if stop.load(Ordering::SeqCst) == CTRL_C {
            wait_or_kill(&mut c);
        } else {
            stop_child(&mut c);
        }
    }
}

/// Ctrl+C, on Linux and macOS also SIGTERM; which one it was.
pub(crate) async fn stop_signal() -> u8 {
    #[cfg(unix)]
    {
        use tokio::signal::unix::{SignalKind, signal};
        if let Ok(mut term) = signal(SignalKind::terminate()) {
            return tokio::select! {
                _ = tokio::signal::ctrl_c() => CTRL_C,
                _ = term.recv() => TERM,
            };
        }
    }
    let _ = tokio::signal::ctrl_c().await;
    CTRL_C
}

/// A flag that says when to stop; a second Ctrl+C ends this process at once.
fn stop_flag() -> R<Arc<AtomicU8>> {
    let flag = Arc::new(AtomicU8::new(RUN));
    let set = flag.clone();
    let rt = tokio::runtime::Builder::new_current_thread()
        .enable_all()
        .build()
        .map_err(text)?;
    std::thread::spawn(move || {
        set.store(rt.block_on(stop_signal()), Ordering::SeqCst);
        rt.block_on(stop_signal());
        std::process::exit(130);
    });
    Ok(flag)
}

pub fn dev_cmd(a: &Args, io: &mut Io) -> R<()> {
    let units = units(a, io)?;
    // before the first start, so that a new key is the same for all
    for u in units.iter().filter(|u| u.app.is_none()) {
        ready_app_key(&u.node_json, io)?;
        warn_weak_with_dht(&u.node_json, io);
    }
    let stop = stop_flag()?;
    let width = units.iter().map(|u| u.name.len()).max().unwrap_or(0);
    let apps = units.iter().filter(|u| u.app.is_some()).count();
    let n = units.len() - apps;
    let start = if apps == 0 {
        "devStart"
    } else {
        "devStartApps"
    };
    io.err(&msg(io.lang, start, &p!("n" => n, "apps" => apps)));
    let lang = io.lang;
    let project = project_dir(io);
    std::thread::scope(|scope| {
        for u in &units {
            let s = Show {
                label: Some(format!("{:<width$}", u.name)),
                lang,
            };
            // files with types come from a service
            let (stop, project) = (&stop, project.as_deref().filter(|_| u.app.is_none()));
            scope.spawn(move || supervise(u, project, &s, stop));
        }
    });
    io.err(&msg(io.lang, "devStopped", &p!()));
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::new_files::Code;

    #[test]
    fn a_stamp_changes_with_code_and_settings_only() {
        let mut b = [0u8; 4];
        getrandom::fill(&mut b).unwrap();
        let dir = std::env::temp_dir().join(format!("al-dev-{}", crate::to_hex(&b)));
        let write = |f: &str, t: &str| {
            let p = dir.join(f);
            std::fs::create_dir_all(p.parent().unwrap()).unwrap();
            std::fs::write(p, t).unwrap();
        };
        write("go.mod", "module x\n");
        write("node/node.json", "{}");
        let u = Unit {
            name: "x".into(),
            code: code_of(&dir).unwrap(),
            node_json: dir.join("node/node.json"),
            out: dir.join("target"),
            dir: dir.clone(),
            network: None,
            args: Vec::new(),
            app: None,
        };
        assert_eq!(u.code, Code::Go);
        let mut last = stamp(&u);
        let mut changed = |what: &str, want: bool| {
            let now = stamp(&u);
            assert_eq!(now != last, want, "{what}");
            last = now;
        };
        changed("nothing", false);
        write("sub/a.go", "package sub");
        changed("a new file", true);
        write("sub/a.go", "package sub2");
        changed("a longer file", true);
        for f in [
            "go.sum",
            "target/dev/x",
            "node_modules/a/b.js",
            "node/node.seed",
            "admin.seed",
            "admin.target.json",
            "admin.keys.json",
            ".git/x",
        ] {
            write(f, "x");
        }
        changed("files of the build, of the node or of the command", false);
        write("node/node.json", "{}");
        changed("the same settings written again", false);
        write("node/access.datalog", "// x");
        changed("the settings", true);
        std::fs::remove_dir_all(&dir).unwrap();
    }
}
