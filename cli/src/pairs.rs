//! Who may call whom in the network `dev` (PLANUNG SA4): `"allow": {"guests": ["greeter"]}` in
//! `project.json`. The network `dev` itself is not in Git: each developer has one of their own, with
//! its own root and keys. The pairs are in Git, so that `alligator new network dev` can issue the
//! tokens again; they alone give no right.

use std::path::Path;

use alligator::node::write_atomic;
use serde_json::{Value as J, json};

use crate::i18n::{R, fail, text};
use crate::json_edit::{remove_in, set_in};
use crate::p;

/// A caller and the service it may call.
pub type Pair = (String, String);

fn parse(t: &str) -> Option<Vec<Pair>> {
    let j: J = serde_json::from_str(t).ok()?;
    let Some(allow) = j.as_object()?.get("allow") else {
        return Some(Vec::new());
    };
    let mut v = Vec::new();
    for (caller, services) in allow.as_object()? {
        for s in services.as_array()? {
            v.push((caller.clone(), s.as_str()?.to_string()));
        }
    }
    Some(v)
}

fn read(project: &Path) -> R<(String, Vec<Pair>)> {
    let file = project.join("project.json");
    let t = std::fs::read_to_string(&file).map_err(text)?;
    let v = parse(&t).ok_or_else(|| fail("newFileInvalid", p!("path" => file.display())))?;
    Ok((t, v))
}

/// The pairs in `project.json`, sorted by caller; none in a project from before.
pub fn read_pairs(project: &Path) -> R<Vec<Pair>> {
    Ok(read(project)?.1)
}

/// Adds a pair or takes it out; the rest of the file stays as it is. `true` if it changed.
pub fn note_pair(project: &Path, caller: &str, service: &str, may: bool) -> R<bool> {
    let (t, pairs) = read(project)?;
    let mut services: Vec<&str> = (pairs.iter())
        .filter(|(c, _)| c == caller)
        .map(|(_, s)| s.as_str())
        .collect();
    if services.contains(&service) == may {
        return Ok(false);
    }
    services.retain(|s| *s != service);
    if may {
        services.push(service);
        services.sort();
    }
    let new = match services.is_empty() {
        true => remove_in(&t, "allow", caller),
        false => set_in(&t, "allow", caller, &json!(services)),
    };
    let file = project.join("project.json");
    let new = new.ok_or_else(|| fail("newFileInvalid", p!("path" => file.display())))?;
    write_atomic(&file, new.as_bytes()).map_err(text)?;
    Ok(true)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn pairs_come_and_go_and_the_rest_stays() {
        let mut b = [0u8; 4];
        getrandom::fill(&mut b).unwrap();
        let dir = std::env::temp_dir().join(format!("al-pairs-{}", crate::to_hex(&b)));
        std::fs::create_dir_all(&dir).unwrap();
        let file = dir.join("project.json");
        let start = "{\n  \"v\": 1,\n  \"name\": \"stack\"\n}\n";
        std::fs::write(&file, start).unwrap();
        let now = || std::fs::read_to_string(&file).unwrap();
        assert_eq!(read_pairs(&dir).unwrap(), []);
        assert!(note_pair(&dir, "guests", "images", true).unwrap());
        assert!(note_pair(&dir, "guests", "greeter", true).unwrap());
        assert!(!note_pair(&dir, "guests", "greeter", true).unwrap());
        assert!(note_pair(&dir, "greeter", "images", true).unwrap());
        assert!(now().starts_with("{\n  \"v\": 1,\n  \"name\": \"stack\",\n"));
        assert!(
            now().contains("\"guests\": [\"greeter\",\"images\"]"),
            "{}",
            now()
        );
        let pair = |c: &str, s: &str| (c.to_string(), s.to_string());
        let all = [
            pair("greeter", "images"),
            pair("guests", "greeter"),
            pair("guests", "images"),
        ];
        assert_eq!(read_pairs(&dir).unwrap(), all);
        for (c, s) in &all {
            assert!(note_pair(&dir, c, s, false).unwrap());
            assert!(!note_pair(&dir, c, s, false).unwrap());
        }
        assert_eq!(now(), start);
        for bad in [
            "[]",
            "{\"allow\": []}",
            "{\"allow\": {\"a\": \"b\"}}",
            "{\"allow\": {\"a\": [1]}}",
        ] {
            std::fs::write(&file, bad).unwrap();
            assert!(read_pairs(&dir).is_err(), "{bad}");
        }
        std::fs::remove_dir_all(&dir).unwrap();
    }
}
