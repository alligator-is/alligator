//! The app's node: its data folder, joining a network with an invitation, and the start. No
//! input or output here, so a window (Tauri, …) can use these functions as they are.

use crate::methods::methods;
use alligator::run::{RunOptions, RunningNode, accept_invite, node_call, run_node, stop_node};
use alligator::*;
use serde_json::{Value as Json, json};
use std::env;
use std::error::Error;
use std::fs;
use std::path::{Path, PathBuf};

const NAME: &str = "my-app";
/// The group a service that invites this app gets here.
const GROUP: &str = "services";

/// `access.datalog` of a new installation.
const ACCESS: &str = r#"// Who may call the methods of this app? At first nobody. To allow it to the service that
// invites the app:
//   1. Remove the two slashes in front of group_prefix below.
//   2. Create the invitation with --mutual: alligator invite create --group users --net --mutual
//      With --confirm as well, somebody at the service first compares the number the app shows.

// group_prefix("services", "my-app.");
"#;

pub type Outcome<T> = Result<T, Box<dyn Error>>;

pub struct App {
    pub node: RunningNode,
    /// The service that invited this app: its peer ID and addresses.
    pub service: Ticket,
}

/// The folder for the data of this user: settings, key and rights of this installation.
pub fn data_dir() -> Outcome<PathBuf> {
    let home = env::home_dir().ok_or("no home folder")?;
    let from = |var: &str| {
        env::var_os(var)
            .filter(|v| !v.is_empty())
            .map(PathBuf::from)
    };
    let base = match env::consts::OS {
        "windows" => from("LOCALAPPDATA").unwrap_or(home.join("AppData/Local")),
        "macos" => home.join("Library/Application Support"),
        _ => from("XDG_DATA_HOME").unwrap_or(home.join(".local/share")),
    };
    Ok(base.join(NAME))
}

/// Has this installation accepted an invitation already?
pub fn has_joined(dir: &Path) -> bool {
    dir.join("node.json").is_file()
}

/// The node settings: the network, and the service the app stays connected to. No open port.
fn settings(i: &Invite) -> Outcome<Json> {
    let service = Ticket {
        peer_id: i.peer_id.clone(),
        addrs: i.addrs.clone(),
        static_ek: None,
    };
    let profile = match peer_id_profile(&i.peer_id) {
        Profile::Classic => "classic",
        Profile::Pq => "pq",
    };
    Ok(json!({
        "v": 1,
        "seed": "node.seed",
        "appKey": i.net,
        "profile": profile,
        "access": "access.datalog",
        "invite": {"groups": [GROUP]},
        "connect": {"keep": [ticket_text(&service)?]},
    }))
}

fn write_json(file: &Path, value: &Json) -> Outcome<()> {
    Ok(fs::write(
        file,
        format!("{}\n", serde_json::to_string_pretty(value)?),
    )?)
}

/// Joins the network of an invitation (`ali1…`) and remembers it in `dir`; the key of this
/// installation is created there, too. `show` gets the number to compare with the service.
pub async fn join_network(dir: &Path, invitation: &str, show: impl Fn(&str)) -> Outcome<()> {
    let invite = parse_invite(invitation)?;
    if invite.net.is_none() {
        return Err("the invitation does not name its network: create it with --net".into());
    }
    let settings = settings(&invite)?;
    fs::create_dir_all(dir)?;
    let access = dir.join("access.datalog");
    if !access.exists() {
        fs::write(access, ACCESS)?;
    }
    // a node only for joining: node.json is written once the service has accepted
    let file = dir.join("join.json");
    let mut joining = settings.clone();
    joining["local"] = json!(false);
    joining["connect"] = json!(false);
    write_json(&file, &joining)?;
    let accepted = accept(&file, &invite, invitation, show).await;
    fs::remove_file(&file)?;
    accepted?;
    write_json(&dir.join("node.json"), &settings)
}

async fn accept(file: &Path, i: &Invite, invitation: &str, show: impl Fn(&str)) -> Outcome<()> {
    let node = run_node(file, RunOptions::default()).await?;
    show(&invite_sas_text(invite_sas(
        &i.code,
        &i.peer_id,
        &node.peer_id,
    )));
    let accepted = accept_invite(&node, invitation, Some(vec![GROUP.into()])).await;
    stop_node(&node).await;
    match accepted {
        Ok(_) => Ok(()),
        Err(e) if e.code == CODE_FORBIDDEN => {
            Err("the invitation was refused: used, expired or declined".into())
        }
        Err(e) => Err(e.into()),
    }
}

/// Starts the node with what `join_network` remembered in `dir`.
pub async fn start_app(dir: &Path) -> Outcome<App> {
    let file = dir.join("node.json");
    let options = RunOptions {
        methods: methods(),
        ..RunOptions::default()
    };
    let node = run_node(&file, options).await?;
    let connect = load_node_config(&file)?.config.connect;
    let kept = connect.and_then(|c| c.keep.first().cloned());
    let service = parse_ticket(&kept.unwrap_or_default())?;
    Ok(App { node, service })
}

/// Calls a method of the service by its name.
pub async fn call_service(a: &App, method: &str, args: Vec<Value>) -> Result<Value, CallError> {
    let to = ConnectOptions {
        addrs: a.service.addrs.clone(),
        timeout: None,
    };
    node_call(&a.node, &a.service.peer_id, method, args, &to).await
}

#[cfg(test)]
#[path = "tests.rs"]
mod tests;
