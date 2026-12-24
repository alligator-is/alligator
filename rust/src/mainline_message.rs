//! Messages between a node and the Mainline DHT (SPEC 2.5, PLANUNG DH23), after BEP 5 (`ping`,
//! `find_node`), BEP 44 (`get`, `put`) and BEP 43 (`ro`): the node only asks, says so in every
//! request and reads nothing but answers. Same as `js/src/mainline-message.ts` and
//! `go/mainline_message.go`, checked with vectors/mainline.json.

use std::net::Ipv4Addr;

use crate::bencode::{Bencode, BencodeDict, decode_bencode, encode_bencode};
use crate::mainline_entry::mainline_target;

/// Longest `v` of an entry that is read: with its length in front these are 1000 bytes, the most
/// that BEP 44 allows.
pub const MAINLINE_MAX_VALUE: usize = 996;
/// Nodes in one answer that count.
pub const MAINLINE_MAX_NODES: usize = 8;
/// Longest token for `put` that counts.
pub const MAINLINE_MAX_TOKEN: usize = 128;

/// An ID or a target in Mainline.
pub type MainlineId = [u8; 20];

/// An entry as BEP 44 has it, without `salt`: key, number, signature and value.
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct MainlineEntry {
    pub k: [u8; 32],
    pub seq: u64,
    pub sig: [u8; 64],
    pub v: Vec<u8>,
}

/// What the node asks.
#[derive(Clone, Debug, PartialEq, Eq)]
pub enum MainlineQuery {
    Ping,
    FindNode(MainlineId),
    Get(MainlineId),
    /// `token` is from the answer of the same node to `Get`.
    Put {
        token: Vec<u8>,
        entry: MainlineEntry,
    },
}

/// A node that an answer names.
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct MainlineContact {
    pub id: MainlineId,
    pub ip: Ipv4Addr,
    pub port: u16,
}

/// The content of an answer.
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct MainlineReply {
    pub id: MainlineId,
    pub nodes: Vec<MainlineContact>,
    pub token: Option<Vec<u8>>,
    /// Not checked yet (`open_mainline_entry`).
    pub entry: Option<MainlineEntry>,
}

/// An answer. `None`: the other side reports an error, or its answer is not what it should be.
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct MainlineAnswer {
    pub txid: Vec<u8>,
    pub reply: Option<MainlineReply>,
}

fn dict(list: Vec<(&str, Bencode)>) -> Bencode {
    let own = |(k, v): (&str, Bencode)| (k.as_bytes().to_vec(), v);
    Bencode::Dict(list.into_iter().map(own).collect())
}

fn bytes(b: &[u8]) -> Bencode {
    Bencode::Bytes(b.to_vec())
}

/// Encodes a request: `id` is the ID of the node, `txid` comes back in the answer. `Put` also names
/// the target, which follows from the key: BEP 44 does not have it there, but the library
/// `mainline`, which many nodes use, drops a `put` without it. The others ignore it.
pub fn encode_mainline_query(txid: &[u8], id: &MainlineId, q: &MainlineQuery) -> Vec<u8> {
    let mut a = vec![("id", bytes(id))];
    let kind = match q {
        MainlineQuery::Ping => "ping",
        MainlineQuery::FindNode(target) => {
            a.push(("target", bytes(target)));
            "find_node"
        }
        MainlineQuery::Get(target) => {
            a.push(("target", bytes(target)));
            "get"
        }
        MainlineQuery::Put { token, entry } => {
            a.push(("target", bytes(&mainline_target(&entry.k))));
            a.push(("token", bytes(token)));
            a.push(("k", bytes(&entry.k)));
            a.push(("seq", Bencode::Int(entry.seq as i64)));
            a.push(("sig", bytes(&entry.sig)));
            a.push(("v", bytes(&entry.v)));
            "put"
        }
    };
    encode_bencode(&dict(vec![
        ("a", dict(a)),
        ("q", bytes(kind.as_bytes())),
        ("ro", Bencode::Int(1)),
        ("t", bytes(txid)),
        ("y", bytes(b"q")),
    ]))
}

fn bytes_of<'a>(m: &'a BencodeDict, key: &str) -> Option<&'a [u8]> {
    match m.get(key.as_bytes()) {
        Some(Bencode::Bytes(b)) => Some(b),
        _ => None,
    }
}

fn sized<const N: usize>(m: &BencodeDict, key: &str) -> Option<[u8; N]> {
    bytes_of(m, key)?.try_into().ok()
}

/// Reads a packet. `None`: it is no answer (or none that can be read), nothing happens.
pub fn decode_mainline_answer(packet: &[u8]) -> Option<MainlineAnswer> {
    let Bencode::Dict(m) = decode_bencode(packet)? else {
        return None;
    };
    let txid = bytes_of(&m, "t")?.to_vec();
    let reply = match (bytes_of(&m, "y")?, m.get(b"r".as_slice())) {
        (b"r", Some(Bencode::Dict(r))) => read_reply(r),
        (b"r" | b"e", _) => None,
        _ => return None,
    };
    Some(MainlineAnswer { txid, reply })
}

fn read_reply(r: &BencodeDict) -> Option<MainlineReply> {
    let id = sized(r, "id")?;
    let mut nodes = Vec::new();
    if r.contains_key(b"nodes".as_slice()) {
        let (all, rest) = bytes_of(r, "nodes")?.as_chunks::<26>();
        if !rest.is_empty() {
            return None;
        }
        nodes = (all.iter().take(MAINLINE_MAX_NODES))
            .map(|b| MainlineContact {
                id: b[..20].try_into().expect("20 bytes"),
                ip: Ipv4Addr::new(b[20], b[21], b[22], b[23]),
                port: u16::from_be_bytes([b[24], b[25]]),
            })
            .collect();
    }
    let token = bytes_of(r, "token").filter(|t| (1..=MAINLINE_MAX_TOKEN).contains(&t.len()));
    let entry = match r.contains_key(b"v".as_slice()) {
        false => None,
        true => Some(read_entry(r)?),
    };
    Some(MainlineReply {
        id,
        nodes,
        token: token.map(<[u8]>::to_vec),
        entry,
    })
}

fn read_entry(r: &BencodeDict) -> Option<MainlineEntry> {
    let Some(Bencode::Int(seq)) = r.get(b"seq".as_slice()) else {
        return None;
    };
    Some(MainlineEntry {
        k: sized(r, "k")?,
        seq: u64::try_from(*seq).ok()?,
        sig: sized(r, "sig")?,
        v: (bytes_of(r, "v").filter(|v| v.len() <= MAINLINE_MAX_VALUE))?.to_vec(),
    })
}
