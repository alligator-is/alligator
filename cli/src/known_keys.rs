//! Static keys of nodes called over the network (profile pq, SPEC 4.1), remembered in
//! `admin.keys.json` next to `admin.target.json` (PLANUNG PN8). Without it every command would
//! fetch the key anew, over a connection of its own, and a node allows only a few fetches per
//! minute and IP (`keyFetchesPerIp`). The keys are public. A key can never change for a peer ID,
//! which contains its hash; an entry that does not fit is left out and fetched again.

use std::path::PathBuf;

use alligator::identity::{PeerId, Profile, parse_peer_id_text, peer_id_profile, peer_id_text};
use alligator::node::write_atomic;
use alligator::pq::{default_key_cache, peek_static_key, store_static_key};
use serde_json::{Value as J, json};

use crate::{Io, from_hex, to_hex};

pub const KEYS_FILE: &str = "admin.keys.json";
/// Nodes kept in the file; the oldest entry goes first.
const MAX_KEYS: usize = 100;

fn file(io: &Io) -> PathBuf {
    io.path(KEYS_FILE)
}

/// `[[peer ID, key in hex], …]`; an unreadable file counts as empty.
fn read(io: &Io) -> Vec<(String, String)> {
    let list = std::fs::read_to_string(file(io))
        .ok()
        .and_then(|s| serde_json::from_str::<Vec<(String, String)>>(&s).ok());
    list.unwrap_or_default()
}

/// Puts the remembered key of `peer`, or the one from its ticket, into the cache that the
/// connections of this process use.
pub fn load_key(io: &Io, peer: &PeerId, from_ticket: Option<&[u8]>) {
    if peer_id_profile(peer) != Profile::Pq {
        return;
    }
    let id = peer_id_text(peer);
    let known = read(io).into_iter().find(|(p, _)| *p == id);
    let known = known.and_then(|(_, k)| from_hex(&k));
    for k in [from_ticket, known.as_deref()].into_iter().flatten() {
        // checks it against the peer ID
        if store_static_key(default_key_cache(), peer, k).is_ok() {
            return;
        }
    }
}

/// `true` if connecting to `peer` needs no fetch.
pub fn has_key(peer: &PeerId) -> bool {
    peer_id_profile(peer) != Profile::Pq || peek_static_key(default_key_cache(), peer).is_some()
}

/// Remembers the key of `peer` that a connection just used. If the file cannot be written, the
/// next command fetches it again.
pub fn save_key(io: &Io, peer: &PeerId) {
    let Some(key) = peek_static_key(default_key_cache(), peer) else {
        return;
    };
    let entry = (peer_id_text(peer), to_hex(&key));
    let mut list = read(io);
    if list.contains(&entry) {
        return;
    }
    list.retain(|(p, _)| *p != entry.0 && parse_peer_id_text(p).is_ok());
    list.push(entry);
    let from = list.len().saturating_sub(MAX_KEYS);
    let lines: Vec<String> = (list[from..].iter())
        .map(|(p, k)| format!("\t{}", J::to_string(&json!([p, k]))))
        .collect();
    let _ = write_atomic(
        &file(io),
        format!("[\n{}\n]\n", lines.join(",\n")).as_bytes(),
    );
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::i18n::Lang;
    use alligator::identity::create_identity;
    use alligator::pq::forget_static_key;

    #[test]
    fn keys_are_remembered_and_checked() {
        let mut b = [0u8; 4];
        getrandom::fill(&mut b).unwrap();
        let cwd = std::env::temp_dir().join(format!("al-keys-{}", to_hex(&b)));
        std::fs::create_dir_all(&cwd).unwrap();
        let io = Io {
            cwd: cwd.clone(),
            lang: Lang::En,
        };
        let new_node = |seed: u8| {
            let id = create_identity(&[seed; 32], Profile::Pq).unwrap();
            (id.peer_id, id.mlkem.unwrap().ek)
        };
        let ((a, key_a), (b, key_b)) = (new_node(41), new_node(42));
        // unknown: nothing to save, a fetch is needed
        load_key(&io, &a, None);
        save_key(&io, &a);
        assert!(!has_key(&a) && !cwd.join(KEYS_FILE).exists());
        // from a ticket; the key of another node does not count
        load_key(&io, &a, Some(&key_b));
        assert!(!has_key(&a));
        load_key(&io, &a, Some(&key_a));
        load_key(&io, &b, Some(&key_b));
        assert!(has_key(&a) && has_key(&b));
        save_key(&io, &a);
        save_key(&io, &b);
        save_key(&io, &a);
        assert_eq!(read(&io).len(), 2);
        // the next process
        assert!(forget_static_key(default_key_cache(), &a));
        load_key(&io, &a, None);
        assert_eq!(
            peek_static_key(default_key_cache(), &a).as_ref(),
            Some(&key_a)
        );
        // a wrong or broken entry: fetched again, then replaced
        let wrong = json!([[peer_id_text(&a), to_hex(&key_b)]]).to_string();
        for text in [wrong.as_str(), "{", ""] {
            forget_static_key(default_key_cache(), &a);
            std::fs::write(cwd.join(KEYS_FILE), text).unwrap();
            load_key(&io, &a, None);
            assert!(!has_key(&a), "{text}");
            load_key(&io, &a, Some(&key_a));
            save_key(&io, &a);
            assert_eq!(read(&io), [(peer_id_text(&a), to_hex(&key_a))]);
        }
        // classic peer IDs have no such key
        let c = create_identity(&[43; 32], Profile::Classic).unwrap();
        load_key(&io, &c.peer_id, None);
        assert!(has_key(&c.peer_id));
        std::fs::remove_dir_all(&cwd).unwrap();
    }
}
