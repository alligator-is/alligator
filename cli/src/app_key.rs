//! The `appKey` of a network (PLANUNG AK): random by default, in a file `app.key` that does not go
//! into Git. In a project `networks/<network>/app.key` is the one of the network, and every service
//! has a copy next to its `node.json`, because only that folder comes to the server. The command
//! never shows a key, only the path of its file.

use std::io::IsTerminal;
use std::path::{Path, PathBuf};

use alligator::app_key::{
    APP_KEY_FILE, Weak, names_of, new_app_key, place_of, settings_with_key, weak_app_key,
};
use alligator::config::{NODE_FILES, parse_app_key_file};
use serde_json::Value as J;

use crate::args::{Args, one};
use crate::i18n::{Lang, R, fail, msg, text};
use crate::network_renew::ready_renewals;
use crate::new::{DEV, folders};
use crate::{Io, p, write_new};

/// The key from `--app-key` or from the file in `--app-key-file`, which keeps it out of the
/// history of the shell (`--app-key` says so once, to a person at a terminal); both together are an
/// error.
pub fn app_key_arg(a: &Args, io: &Io) -> R<Option<String>> {
    match (one(a, "app-key")?, one(a, "app-key-file")?) {
        (Some(_), Some(_)) => Err(fail("appKeyTwice", p!())),
        (None, Some(f)) => read_app_key(&io.path(&f)).map(Some),
        (k, None) => {
            static SAID: std::sync::Once = std::sync::Once::new();
            if k.is_some() && std::io::stderr().is_terminal() {
                SAID.call_once(|| eprintln!("{}", msg(io.lang, "appKeyShown", &p!())));
            }
            Ok(k)
        }
    }
}

/// The key in a file (SPEC 11.4: one line of 1 to 256 bytes).
pub fn read_app_key(file: &Path) -> R<String> {
    let content = std::fs::read(file).map_err(|e| text(format!("{}: {e}", file.display())))?;
    parse_app_key_file(&content)
        .ok_or_else(|| fail("appKeyFileInvalid", p!("path" => file.display())))
}

/// Writes a key into a new file; one that cannot stand in a file is an error.
pub fn write_app_key(file: &Path, key: &str) -> R<()> {
    check_app_key(key)?;
    if let Some(d) = file.parent() {
        std::fs::create_dir_all(d).map_err(text)?;
    }
    write_new(file, format!("{key}\n").as_bytes(), true)
}

pub fn check_app_key(key: &str) -> R<()> {
    if parse_app_key_file(key.as_bytes()).as_deref() == Some(key) {
        return Ok(());
    }
    Err(fail("appKeyInvalid", p!()))
}

/// The `app.key` of a network. If only services have one, the network gets it from them: it is the
/// same network. `None`: nobody has it on this computer.
fn key_of_network(net: &Path) -> R<Option<String>> {
    let file = net.join(APP_KEY_FILE);
    if file.is_file() {
        return read_app_key(&file).map(Some);
    }
    let copies = folders(net).into_iter().map(|s| net.join(s));
    for copy in copies.map(|d| d.join(APP_KEY_FILE)) {
        if copy.is_file() {
            let key = read_app_key(&copy)?;
            write_app_key(&file, &key)?;
            return Ok(Some(key));
        }
    }
    Ok(None)
}

/// The key of a network of the project. A missing one is made only for `dev`, which runs on this
/// computer alone; anywhere else a new one would be a second network that nobody notices (AK5).
pub fn network_app_key(net: &Path, network: &str, io: &mut Io) -> R<Option<String>> {
    if let Some(key) = key_of_network(net)? {
        return Ok(Some(key));
    }
    if network != DEV {
        return Ok(None);
    }
    let (file, key) = (net.join(APP_KEY_FILE), new_app_key());
    write_app_key(&file, &key)?;
    io.err(&msg(io.lang, "appKeyNew", &p!("path" => file.display())));
    Ok(Some(key))
}

/// `appKeyFile` of a `node.json`, if it names `app.key` in the same folder, which this command
/// looks after. Any other path is up to whoever wrote it.
fn own_file(node_json: &Path) -> Option<PathBuf> {
    let j: J = serde_json::from_str(&std::fs::read_to_string(node_json).ok()?).ok()?;
    let named = j.get("appKeyFile")?.as_str()?;
    let named = named.strip_prefix("./").unwrap_or(named);
    (named == APP_KEY_FILE).then(|| node_json.with_file_name(APP_KEY_FILE))
}

/// Before a node starts: its `app.key` is there, and what the network has renewed. Missing after `git clone`, it comes from the
/// network (for `dev` a new one); if nobody has it here, the error says where it comes from.
pub fn ready_app_key(node_json: &Path, io: &mut Io) -> R<()> {
    let Some(file) = own_file(node_json) else {
        return Ok(());
    };
    let missing = |path: &Path| fail("appKeyGone", p!("path" => path.display()));
    let Some(place) = place_of(node_json) else {
        return match file.is_file() {
            true => Ok(()),
            false => Err(missing(&file)),
        };
    };
    let net = place.project.join("networks").join(&place.network);
    let template = net.join(APP_KEY_FILE);
    if !file.is_file() {
        let key = network_app_key(&net, &place.network, io)?;
        write_app_key(&file, &key.ok_or_else(|| missing(&template))?)?;
    }
    let key = read_app_key(&file)?;
    // e.g. only one of them was changed: this service would find none of the others
    if template.is_file() && read_app_key(&template)? != key {
        let paths = p!("path" => file.display(), "network" => template.display());
        io.err(&msg(io.lang, "appKeyDiffers", &paths));
        return Ok(());
    }
    ready_renewals(&net, node_json, &key, io.now_ms() as u64)
}

/// The warning for a key that can be guessed; `None` for a good one. It is no error: tests and
/// networks only on this computer need no secret.
pub fn weak_app_key_text(key: &str, names: &[String], lang: Lang) -> Option<String> {
    Some(match weak_app_key(key, names)? {
        Weak::Short => msg(lang, "appKeyShort", &p!()),
        Weak::Name(n) => msg(lang, "appKeyName", &p!("name" => n)),
    })
}

/// Warns before a node starts whose key can be guessed, if the DHT is on: there anyone on the
/// internet can try keys (PLANUNG DQ11, AK8). Errors in the settings are for the node to report.
pub fn warn_weak_with_dht(node_json: &Path, io: &mut Io) {
    let Some(c) = settings_with_key(node_json).filter(|c| c.dht.on || c.mainline.on) else {
        return;
    };
    if let Some(t) = weak_app_key_text(&c.app_key, &names_of(node_json), io.lang) {
        io.err(&t);
    }
}

/// `NODE_FILES` and `app.key`: what `node init` writes.
pub fn node_files_with_key(dir: &Path, key: bool) -> Vec<PathBuf> {
    let key = key.then_some(APP_KEY_FILE);
    (NODE_FILES.iter().copied().chain(key))
        .map(|f| dir.join(f))
        .collect()
}
