//! Rules for the `appKey` of a network that the command `alligator` and the app share (PLANUNG AK):
//! a random one, its file in a project, and whether one can be guessed. A node needs none of this;
//! it only reads `appKey` or `appKeyFile` (SPEC 11.4).

use std::path::{Path, PathBuf};

use crate::config::{NodeConfigFile, check_node_config, parse_app_key_file};
use crate::config_mainline::is_weak_app_key;
use crate::identity::base32_encode;

/// Name of the file, in the folder of the network and next to `node.json`.
pub const APP_KEY_FILE: &str = "app.key";
/// Random bytes of a new key: 26 characters in base32 (PLANUNG AK2).
const KEY_BYTES: usize = 16;
const KEY_CHARS: usize = 26;
/// A shorter name is in too many keys by chance.
const MIN_NAME: usize = 3;

/// A new random key: base32 in lower case like a peer ID, 26 characters.
pub fn new_app_key() -> String {
    let mut b = [0u8; KEY_BYTES];
    getrandom::fill(&mut b).expect("system random");
    base32_encode(&b)
}

/// The settings in a `node.json` with the key in `app_key`, also from its `appKeyFile`; unlike
/// `load_node_config` also before the first start, without a seed. `None`: the node would not start.
pub fn settings_with_key(node_json: &Path) -> Option<NodeConfigFile> {
    let raw = serde_json::from_str(&std::fs::read_to_string(node_json).ok()?).ok()?;
    let mut c = check_node_config(&raw).ok()?;
    if let Some(f) = &c.app_key_file {
        let content = std::fs::read(node_json.parent()?.join(f)).ok()?;
        c.app_key = parse_app_key_file(&content)?;
    }
    Some(c)
}

/// Where a `node.json` is in a project: `<project>/networks/<network>/<service>/node.json`.
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct Place {
    pub project: PathBuf,
    pub network: String,
    pub service: String,
}

pub fn place_of(node_json: &Path) -> Option<Place> {
    let dir = node_json.parent()?;
    let network = dir.parent()?;
    let networks = network.parent()?;
    let project = networks.parent()?;
    let name = |p: &Path| p.file_name().map(|n| n.to_string_lossy().into_owned());
    (name(networks)? == "networks" && project.join("project.json").is_file()).then_some(Place {
        project: project.into(),
        network: name(network)?,
        service: name(dir)?,
    })
}

/// Why a key can be guessed (PLANUNG AK8).
#[derive(Clone, Debug, PartialEq, Eq)]
pub enum Weak {
    /// fewer than 20 characters
    Short,
    /// the name of the project, the network or the service is in it
    Name(String),
}

/// A key as `new_app_key` makes it: a name in it is chance (PLANUNG AK13).
fn looks_random(key: &str) -> bool {
    key.len() == KEY_CHARS
        && key.bytes().all(|c| matches!(c, b'a'..=b'z' | b'2'..=b'7'))
        && key.bytes().any(|c| c.is_ascii_digit())
}

pub fn weak_app_key(key: &str, names: &[String]) -> Option<Weak> {
    let lower = key.to_lowercase();
    let guessed = |n: &&String| n.chars().count() >= MIN_NAME && lower.contains(&n.to_lowercase());
    if let Some(n) = names.iter().find(guessed).filter(|_| !looks_random(key)) {
        return Some(Weak::Name(n.clone()));
    }
    is_weak_app_key(key).then_some(Weak::Short)
}

/// The names somebody would try first for the node of this `node.json`: project, network and
/// service, for a service on its own (`<service>/node/node.json`) that of its folder.
pub fn names_of(node_json: &Path) -> Vec<String> {
    if let Some(p) = place_of(node_json) {
        let project = std::fs::read_to_string(p.project.join("project.json")).ok();
        let project = project
            .and_then(|t| serde_json::from_str::<serde_json::Value>(&t).ok())
            .and_then(|j| j.get("name")?.as_str().map(str::to_string));
        return project.into_iter().chain([p.network, p.service]).collect();
    }
    let alone = || {
        let node = node_json.parent()?;
        let dir = node.parent()?;
        let code = ["Cargo.toml", "package.json", "go.mod"];
        let service = node.ends_with("node") && code.iter().any(|f| dir.join(f).is_file());
        service.then(|| dir.file_name().map(|n| n.to_string_lossy().into_owned()))?
    };
    alone().into_iter().collect()
}

#[cfg(test)]
mod tests {
    use super::*;

    fn names(v: &[&str]) -> Vec<String> {
        v.iter().map(|s| s.to_string()).collect()
    }

    #[test]
    fn random_keys() {
        let (a, b) = (new_app_key(), new_app_key());
        assert_ne!(a, b);
        for k in [a, b] {
            assert_eq!(k.len(), 26);
            assert!(k.bytes().all(|c| matches!(c, b'a'..=b'z' | b'2'..=b'7')));
            // 128 bits: 25 characters and 3 bits
            assert!("aeimquy4".contains(k.chars().last().unwrap()), "{k}");
            assert_eq!(weak_app_key(&k, &names(&["ab", "x"])), None);
        }
    }

    #[test]
    fn keys_that_can_be_guessed() {
        let n = names(&["my-stack", "prod", "greeter"]);
        let name = |s: &str| Some(Weak::Name(s.into()));
        for (key, want) in [
            ("my-stack-prod", name("my-stack")),
            ("a-long-key-for-PROD-2026-12", name("prod")),
            ("the key of the Greeter, version 2", name("greeter")),
            ("test", Some(Weak::Short)),
            ("nineteen characters", Some(Weak::Short)),
            ("twenty characters!!!", None),
            // chance: 26 characters of base32
            ("k7m2x5prodvtd6hn4wpzc2ryjb", None),
            ("abcdefghprodabcdefghabcdef", name("prod")),
        ] {
            assert_eq!(weak_app_key(key, &n), want, "{key}");
        }
        // two letters are in too many keys
        assert_eq!(
            weak_app_key("something quite long here", &names(&["it"])),
            None
        );
    }
}
