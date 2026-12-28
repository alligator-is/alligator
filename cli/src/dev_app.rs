//! Apps in `alligator dev` (PLANUNG DA): an app of a project (`apps/<name>`, from `alligator new app`)
//! runs together with the services and starts again after a change, like them. An installation of an
//! app needs a data folder and an invitation. In `dev` the folder is `networks/dev/.apps/<name>`, which
//! is not in Git, and at the first start `dev` gets the invitation from the service that the app calls.
//! Which one that is stands in `project.json`: `"apps": {"shop": "images"}`.

use std::ffi::OsString;
use std::path::Path;
use std::time::{Duration, Instant};

use alligator::cbor::Value;
use alligator::node::write_atomic;
use alligator::rpc::invoke_name;
use serde_json::{Value as J, json};

use crate::Io;
use crate::args::Args;
use crate::i18n::{R, error_text, fail, text};
use crate::invite::{call, get, text_of};
use crate::json_edit::set_in;
use crate::new::{DEV, GROUP, folders};
use crate::new_files::Code;
use crate::node::with_node;
use crate::p;
use crate::service::{Show, Unit, code_of, say};

/// Data of the apps in a network; a name with a dot is no service.
const DATA: &str = ".apps";
/// How often the service is asked, and after how long `dev` says what the app waits for.
const TICK: Duration = Duration::from_millis(300);
const WAIT: Duration = Duration::from_secs(10);
/// The invitation is used at once.
const EXPIRES_S: i128 = 600;

/// The service that an app calls.
#[derive(Clone, Debug)]
pub struct AppOf {
    pub service: String,
    /// `node.json` of the service, to reach it on this computer.
    pub node: String,
}

/// Notes in `project.json` which service the app calls; the rest of the file stays as it is.
pub fn note_app(project: &Path, app: &str, service: &str) -> R<()> {
    let file = project.join("project.json");
    let old = std::fs::read_to_string(&file).map_err(text)?;
    let new = set_in(&old, "apps", app, &json!(service))
        .ok_or_else(|| fail("newFileInvalid", p!("path" => file.display())))?;
    write_atomic(&file, new.as_bytes()).map_err(text)
}

/// The service the app calls: from `project.json`, otherwise the only one of the project.
fn service_of(project: &Path, app: &str) -> R<String> {
    let services = folders(&project.join("services"));
    let noted = std::fs::read_to_string(project.join("project.json"))
        .ok()
        .and_then(|t| serde_json::from_str::<J>(&t).ok())
        .and_then(|j| Some(j.get("apps")?.get(app)?.as_str()?.to_string()));
    match (noted, services.as_slice()) {
        (Some(s), all) if all.contains(&s) => Ok(s),
        (None, [only]) => Ok(only.clone()),
        (_, all) => Err(fail(
            "devAppWhich",
            p!("name" => app, "services" => all.join(", ")),
        )),
    }
}

/// The apps of the project that have code.
pub fn app_names(project: &Path) -> Vec<String> {
    let apps = project.join("apps");
    let mut names = folders(&apps);
    names.retain(|n| code_of(&apps.join(n)).is_some());
    names
}

/// The app `name` of the project, with its data folder in `dev`.
pub fn app_unit(name: &str, project: &Path) -> R<Unit> {
    let service = service_of(project, name)?;
    let dir = project.join("apps").join(name);
    let net = project.join("networks").join(DEV);
    let code: Code = code_of(&dir)
        .ok_or_else(|| fail("devNoCode", p!("name" => name, "path" => dir.display())))?;
    Ok(Unit {
        name: name.into(),
        dir,
        code,
        node_json: net.join(DATA).join(name).join("node.json"),
        out: project.join("target"),
        network: Some(DEV.into()),
        args: Vec::new(),
        app: Some(AppOf {
            node: net.join(&service).join("node.json").display().to_string(),
            service,
        }),
    })
}

/// Whether the service answers; for an app without data an invitation as well.
fn ask(of: &AppOf, app: &str, joined: bool, io: &mut Io) -> R<Option<String>> {
    let a = Args {
        options: vec![("node".into(), of.node.clone())],
        ..Args::default()
    };
    let mut invitation = None;
    with_node(&a, io, async |c, _, _| {
        if joined {
            invoke_name(c, "admin.status", vec![]).await.map_err(text)?;
            return Ok(());
        }
        let t = |s: &str| Value::Text(s.into());
        let wish = Value::Map(vec![
            (t("groups"), Value::Array(vec![t(GROUP)])),
            (t("net"), Value::Bool(true)),
            (t("expiresS"), Value::Int(EXPIRES_S)),
            (t("label"), t(app)),
        ]);
        let made = call(c, "admin.invites.create", vec![wish]).await?;
        invitation = Some(text_of(get(&made, "text")));
        Ok(())
    })?;
    Ok(invitation)
}

/// What the program of an app gets: its data folder, what was given after `--`, and at its first
/// start an invitation. Waits until the service answers; `None` once `current` says no.
pub fn app_args(
    u: &Unit,
    of: &AppOf,
    s: &Show,
    current: impl Fn() -> bool,
) -> R<Option<Vec<OsString>>> {
    let data = u.node_json.parent().unwrap_or(&u.dir);
    let mut io = Io {
        cwd: u.dir.clone(),
        lang: s.lang,
    };
    let (since, mut told) = (Instant::now(), false);
    let invitation = loop {
        if !current() {
            return Ok(None);
        }
        // the app writes node.json once it has joined
        match ask(of, &u.name, u.node_json.is_file(), &mut io) {
            Ok(i) => break i,
            Err(e) if !told && since.elapsed() > WAIT => {
                told = true;
                let e = error_text(s.lang, &e);
                say(s, "devAppWaits", p!("service" => of.service, "text" => e));
            }
            Err(_) => {}
        }
        std::thread::sleep(TICK);
    };
    if invitation.is_some() {
        say(s, "devAppJoins", p!("service" => of.service));
    }
    let mut args: Vec<OsString> = vec!["--data".into(), data.into()];
    args.extend(u.args.iter().map(OsString::from));
    args.extend(invitation.map(OsString::from));
    Ok(Some(args))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn the_service_of_an_app() {
        let mut b = [0u8; 4];
        getrandom::fill(&mut b).unwrap();
        let dir = std::env::temp_dir().join(format!("al-apps-{}", crate::to_hex(&b)));
        for d in ["services/images", "apps/shop", "apps/empty"] {
            std::fs::create_dir_all(dir.join(d)).unwrap();
        }
        std::fs::write(dir.join("apps/shop/go.mod"), "module shop\n").unwrap();
        let file = dir.join("project.json");
        std::fs::write(&file, "{\n  \"v\": 1\n}\n").unwrap();
        assert_eq!(app_names(&dir), ["shop"]);
        // the only one, also in a project from before
        assert_eq!(service_of(&dir, "shop").unwrap(), "images");
        std::fs::create_dir_all(dir.join("services/greeter")).unwrap();
        assert!(service_of(&dir, "shop").is_err());
        note_app(&dir, "shop", "images").unwrap();
        assert_eq!(service_of(&dir, "shop").unwrap(), "images");
        let u = app_unit("shop", &dir).unwrap();
        let end = Path::new("networks/dev/.apps/shop/node.json");
        assert!(u.node_json.ends_with(end), "{u:?}");
        // a service that is gone
        note_app(&dir, "shop", "old").unwrap();
        assert!(service_of(&dir, "shop").is_err());
        std::fs::remove_dir_all(&dir).unwrap();
    }
}
