//! `renewals.todo` next to node.json (SPEC 2.6, 11.4): whether this node came into the network as a
//! guest, and whom it is to exclude or has excluded. Same bytes as js/src/key-todo.ts and
//! go/key_todo.go.

use std::io;
use std::path::Path;

use crate::cbor::{Value, decode_value, encode_value};
use crate::identity::{PeerId, parse_peer_id};
use crate::node::write_private;
use crate::renewals::MAX_RENEWAL_MARKS;

pub const KEY_TODO_FILE: &str = "renewals.todo";

/// Limit as in JS (`Number.MAX_SAFE_INTEGER`), so that all three decide the same.
const MAX_UINT: i128 = (1 << 53) - 1;

/// What is to be done with a peer, or is done.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum KeyTodoState {
    /// It is excluded with the next renewal.
    Wait,
    /// One of the own devices is lost.
    Soon,
    /// It is excluded; only its peer ID is kept, because the renewal has a hash.
    Done,
}

/// A peer to exclude or excluded by this node.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct KeyTodoPeer {
    pub peer: PeerId,
    /// Unix time in ms.
    pub since: u64,
    pub state: KeyTodoState,
}

/// Content of the file.
#[derive(Debug, Clone, Default, PartialEq, Eq)]
pub struct KeyTodo {
    /// Somebody else renews the key: this node or the device that brought it in was invited.
    pub guest: bool,
    /// In the order they came, no peer twice.
    pub peers: Vec<KeyTodoPeer>,
}

/// The peers that are still to be excluded.
pub(crate) fn waiting_of(t: &KeyTodo) -> impl Iterator<Item = &KeyTodoPeer> {
    t.peers.iter().filter(|x| x.state != KeyTodoState::Done)
}

/// `[1, guest, [* [peer-id, since, state]]]` (appendix C).
pub fn encode_key_todo(t: &KeyTodo) -> io::Result<Vec<u8>> {
    let peer = |p: &KeyTodoPeer| {
        Value::Array(vec![
            Value::Bytes(p.peer.0.clone()),
            Value::Int(p.since.into()),
            Value::Int(p.state as i128),
        ])
    };
    let v = Value::Array(vec![
        Value::Int(1),
        Value::Bool(t.guest),
        Value::Array(t.peers.iter().map(peer).collect()),
    ]);
    encode_value(&v).map_err(io::Error::other)
}

/// Reads the content of `renewals.todo`; an error if it is broken.
pub fn decode_key_todo(b: &[u8]) -> io::Result<KeyTodo> {
    read_key_todo(b).ok_or_else(|| {
        let text = format!("{KEY_TODO_FILE} is broken");
        io::Error::new(io::ErrorKind::InvalidData, text)
    })
}

fn read_key_todo(b: &[u8]) -> Option<KeyTodo> {
    let Value::Array(v) = decode_value(b).ok()? else {
        return None;
    };
    let [Value::Int(1), Value::Bool(guest), Value::Array(peers)] = v.as_slice() else {
        return None;
    };
    if peers.len() > MAX_RENEWAL_MARKS {
        return None;
    }
    let peers = peers.iter().map(read_peer).collect::<Option<_>>()?;
    Some(KeyTodo {
        guest: *guest,
        peers,
    })
}

fn read_peer(v: &Value) -> Option<KeyTodoPeer> {
    let Value::Array(v) = v else { return None };
    let [Value::Bytes(peer), Value::Int(since), Value::Int(state)] = v.as_slice() else {
        return None;
    };
    Some(KeyTodoPeer {
        peer: parse_peer_id(peer).ok()?,
        since: (0..=MAX_UINT).contains(since).then_some(*since as u64)?,
        state: match state {
            0 => KeyTodoState::Wait,
            1 => KeyTodoState::Soon,
            2 => KeyTodoState::Done,
            _ => return None,
        },
    })
}

/// The file in the folder of node.json; without one nobody is waiting, and the node is no guest.
pub fn load_key_todo(dir: &Path) -> io::Result<KeyTodo> {
    match std::fs::read(dir.join(KEY_TODO_FILE)) {
        Ok(b) => decode_key_todo(&b),
        Err(e) if e.kind() == io::ErrorKind::NotFound => Ok(KeyTodo::default()),
        Err(e) => Err(io::Error::new(e.kind(), format!("{KEY_TODO_FILE}: {e}"))),
    }
}

/// Writes the file, readable only for the user.
pub fn save_key_todo(dir: &Path, t: &KeyTodo) -> io::Result<()> {
    write_private(&dir.join(KEY_TODO_FILE), &encode_key_todo(t)?)
}

/// Enters a peer or changes its entry; the oldest `Done` ones go first when there are too many.
pub fn put_key_todo(t: &mut KeyTodo, p: KeyTodoPeer) {
    t.peers.retain(|x| x.peer != p.peer);
    t.peers.push(p);
    while t.peers.len() > MAX_RENEWAL_MARKS {
        let done = t.peers.iter().position(|x| x.state == KeyTodoState::Done);
        t.peers.remove(done.unwrap_or(0));
    }
}

/// Takes a peer out; `false` if it was not there.
pub fn drop_key_todo(t: &mut KeyTodo, peer: &PeerId) -> bool {
    let n = t.peers.len();
    t.peers.retain(|x| x.peer != *peer);
    t.peers.len() < n
}
