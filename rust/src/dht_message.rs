//! Messages and packets of the own DHT (SPEC 2.1, PLANUNG DH4, DH5, DH6, DH10): four requests and
//! their signed answers as CBOR, encrypted with the network key and padded to one of three sizes.
//! No network, no clock. Same behaviour as go/dht_message.go and js/src/dht-message.ts
//! (vectors/dht.json).

use crate::cbor::{Value, decode_value, encode_value};
use crate::dht_entry::{DhtEntry, DhtError, bytes_of, entry_of, entry_value, pad, uint_of, unpad};
use crate::identity::{Identity, PeerId, parse_peer_id, peer_id_ed25519, verify_ed25519};
use blake2::{Blake2s256, Digest};
use chacha20poly1305::aead::{Aead, Payload};
use chacha20poly1305::{ChaCha20Poly1305, KeyInit};
use ed25519_dalek::{Signer, SigningKey};
use std::net::IpAddr;

/// Size of the packet for `ping`, its answer and the answer to `store`.
pub const DHT_PACKET_SMALL: usize = 256;
/// Size of the packet for `find_node` and `find_value`.
pub const DHT_PACKET_MEDIUM: usize = 416;
/// Size of the packet for their answers and for `store`: never fragmented, and at most three
/// times as large as the request.
pub const DHT_PACKET_LARGE: usize = 1232;
/// Contacts in one answer.
pub const DHT_MAX_CONTACTS: usize = 8;
/// Results of `store`; the number in the answer is the position.
pub const DHT_RESULTS: [&str; 8] = [
    "ok", "known", "old", "expired", "future", "invalid", "far", "full",
];

/// An answer has the type of its request plus this.
const ANSWER: i128 = 128;
const PACKET_AAD: &[u8] = b"alligator/2 dht";
const MESSAGE_LABEL: &[u8] = b"alligator/2 dht msg";
/// Nonce and tag.
const PACKET_HEAD: usize = 12 + 16;

/// Names a server in an answer. It is only a hint until the server has answered itself.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct DhtContact {
    pub peer_id: PeerId,
    /// Never IPv4 in IPv6: IPv4 always has 4 bytes.
    pub ip: IpAddr,
    /// UDP port, not 0.
    pub port: u16,
}

/// What a server says about itself in its requests; a client says nothing.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct DhtSender {
    pub peer_id: PeerId,
    pub tcp_port: Option<u16>,
}

/// What a request asks for.
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum DhtQuery {
    Ping,
    FindNode([u8; 32]),
    FindValue([u8; 32]),
    Store(DhtEntry),
}

/// `[typ, txid, t, body, ? [peer-id, tcp-port / null]]`.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct DhtRequest {
    pub txid: [u8; 8],
    /// Unix time in s.
    pub t: u64,
    pub query: DhtQuery,
    /// `None`: a client.
    pub sender: Option<DhtSender>,
}

/// What an answer says.
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum DhtReply {
    /// The address the `ping` came from, and the TCP port of the answering server.
    Pong {
        observed: (IpAddr, u16),
        tcp_port: Option<u16>,
    },
    /// Answer to `find_node`.
    Nodes(Vec<DhtContact>),
    /// Answer to `find_value`: found.
    Found(DhtEntry),
    /// Answer to `find_value`: not here, but these are closer.
    NotFound(Vec<DhtContact>),
    /// Answer to `store`: one of `DHT_RESULTS`.
    Stored(&'static str),
}

/// `[typ + 128, txid, body, peer-id, sig]`.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct DhtAnswer {
    pub txid: [u8; 8],
    pub reply: DhtReply,
    pub peer_id: PeerId,
    pub sig: [u8; 64],
}

/// A request or an answer.
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum DhtMessage {
    Request(DhtRequest),
    Answer(DhtAnswer),
}

fn port_value(p: Option<u16>) -> Value {
    p.map_or(Value::Null, |p| Value::Int(p.into()))
}

fn ip_value(ip: IpAddr) -> Value {
    Value::Bytes(match ip {
        IpAddr::V4(a) => a.octets().to_vec(),
        IpAddr::V6(a) => a.octets().to_vec(),
    })
}

fn contacts_value(cs: &[DhtContact]) -> Value {
    let one = |c: &DhtContact| {
        Value::Array(vec![
            Value::Bytes(c.peer_id.0.clone()),
            ip_value(c.ip),
            Value::Int(c.port.into()),
        ])
    };
    Value::Array(cs.iter().map(one).collect())
}

/// Returns the bytes of a request; an error if `decode_dht_message` would reject them.
pub fn encode_dht_request(r: &DhtRequest) -> Result<Vec<u8>, DhtError> {
    let (typ, body) = match &r.query {
        DhtQuery::Ping => (0, vec![]),
        DhtQuery::FindNode(t) => (1, vec![Value::Bytes(t.to_vec())]),
        DhtQuery::FindValue(t) => (2, vec![Value::Bytes(t.to_vec())]),
        DhtQuery::Store(e) => (3, vec![entry_value(e)]),
    };
    let mut m = vec![
        Value::Int(typ),
        Value::Bytes(r.txid.to_vec()),
        Value::Int(r.t.into()),
        Value::Array(body),
    ];
    if let Some(s) = &r.sender {
        m.push(Value::Array(vec![
            Value::Bytes(s.peer_id.0.clone()),
            port_value(s.tcp_port),
        ]));
    }
    checked(m)
}

/// `[typ + 128, txid, body]`, the first part of an answer.
fn answer_part(txid: &[u8; 8], r: &DhtReply) -> Result<Vec<Value>, DhtError> {
    let (typ, body) = match r {
        DhtReply::Pong { observed, tcp_port } => (
            0,
            vec![
                Value::Array(vec![ip_value(observed.0), Value::Int(observed.1.into())]),
                port_value(*tcp_port),
            ],
        ),
        DhtReply::Nodes(cs) => (1, vec![contacts_value(cs)]),
        DhtReply::Found(e) => (2, vec![Value::Int(1), entry_value(e)]),
        DhtReply::NotFound(cs) => (2, vec![Value::Int(0), contacts_value(cs)]),
        DhtReply::Stored(result) => {
            let i = DHT_RESULTS.iter().position(|x| x == result);
            (3, vec![Value::Int(i.ok_or(DhtError::Message)? as i128)])
        }
    };
    Ok(vec![
        Value::Int(typ + ANSWER),
        Value::Bytes(txid.to_vec()),
        Value::Array(body),
    ])
}

/// What the signature of an answer covers: also the whole request, as its hash. Otherwise somebody in
/// between could pass on the honest answer to another question.
fn answer_tbs(request: &[u8], txid: &[u8; 8], r: &DhtReply) -> Result<Vec<u8>, DhtError> {
    let mut part = answer_part(txid, r)?;
    part.push(Value::Bytes(Blake2s256::digest(request).to_vec()));
    let b = encode_value(&Value::Array(part)).map_err(|_| DhtError::Message)?;
    Ok([MESSAGE_LABEL, &b].concat())
}

/// Returns the bytes of a signed answer; an error if `decode_dht_message` would reject them.
pub fn encode_dht_answer(a: &DhtAnswer) -> Result<Vec<u8>, DhtError> {
    let mut m = answer_part(&a.txid, &a.reply)?;
    m.push(Value::Bytes(a.peer_id.0.clone()));
    m.push(Value::Bytes(a.sig.to_vec()));
    checked(m)
}

/// Signs an answer to `request`, the message from its packet; `txid` is the one in it. The signature
/// is fresh because the asking node has chosen the `txid`.
pub fn create_dht_answer(
    id: &Identity,
    request: &[u8],
    txid: [u8; 8],
    reply: DhtReply,
) -> Result<DhtAnswer, DhtError> {
    let tbs = answer_tbs(request, &txid, &reply)?;
    Ok(DhtAnswer {
        txid,
        reply,
        peer_id: id.peer_id.clone(),
        sig: SigningKey::from_bytes(&id.seed).sign(&tbs).to_bytes(),
    })
}

/// Checks the signature of an answer to `request` with the key from the peer ID in it (strictly,
/// SPEC 1). It costs more than everything before it: only for an answer to an own open `txid`.
pub fn verify_dht_answer(request: &[u8], a: &DhtAnswer) -> bool {
    answer_tbs(request, &a.txid, &a.reply)
        .is_ok_and(|tbs| verify_ed25519(&a.sig, &tbs, peer_id_ed25519(&a.peer_id)))
}

/// Encodes a message and reads it again, so that nothing goes out that others reject.
fn checked(m: Vec<Value>) -> Result<Vec<u8>, DhtError> {
    let b = encode_value(&Value::Array(m)).map_err(|_| DhtError::Message)?;
    decode_dht_message(&b)?;
    Ok(b)
}

fn list(v: &Value) -> Option<&[Value]> {
    match v {
        Value::Array(a) => Some(a),
        _ => None,
    }
}

/// 4 or 16 bytes; IPv4 in IPv6 (`::ffff:a.b.c.d`) is not allowed, it has 4 bytes.
fn ip_of(v: &Value) -> Option<IpAddr> {
    if let Some(b) = bytes_of::<4>(v) {
        return Some(IpAddr::from(b));
    }
    let ip = std::net::Ipv6Addr::from(bytes_of::<16>(v)?);
    ip.to_ipv4_mapped().is_none().then_some(IpAddr::V6(ip))
}

fn port_of(v: &Value) -> Option<u16> {
    let n = u16::try_from(uint_of(v)?).ok()?;
    (n > 0).then_some(n)
}

/// A port or null.
fn opt_port_of(v: &Value) -> Option<Option<u16>> {
    match v {
        Value::Null => Some(None),
        v => port_of(v).map(Some),
    }
}

fn peer_of(v: &Value) -> Option<PeerId> {
    match v {
        Value::Bytes(b) => parse_peer_id(b).ok(),
        _ => None,
    }
}

fn contacts_of(v: &Value) -> Option<Vec<DhtContact>> {
    let l = list(v)?;
    if l.len() > DHT_MAX_CONTACTS {
        return None;
    }
    let one = |x: &Value| {
        let [peer, ip, port] = list(x)? else {
            return None;
        };
        Some(DhtContact {
            peer_id: peer_of(peer)?,
            ip: ip_of(ip)?,
            port: port_of(port)?,
        })
    };
    l.iter().map(one).collect()
}

fn query_of(typ: i128, body: &Value) -> Option<DhtQuery> {
    match (typ, list(body)?) {
        (0, []) => Some(DhtQuery::Ping),
        (1, [t]) => Some(DhtQuery::FindNode(bytes_of(t)?)),
        (2, [t]) => Some(DhtQuery::FindValue(bytes_of(t)?)),
        (3, [e]) => Some(DhtQuery::Store(entry_of(e)?)),
        _ => None,
    }
}

fn reply_of(typ: i128, body: &Value) -> Option<DhtReply> {
    match (typ, list(body)?) {
        (0, [observed, tcp]) => {
            let [ip, port] = list(observed)? else {
                return None;
            };
            Some(DhtReply::Pong {
                observed: (ip_of(ip)?, port_of(port)?),
                tcp_port: opt_port_of(tcp)?,
            })
        }
        (1, [cs]) => Some(DhtReply::Nodes(contacts_of(cs)?)),
        (2, [Value::Int(0), cs]) => Some(DhtReply::NotFound(contacts_of(cs)?)),
        (2, [Value::Int(1), e]) => Some(DhtReply::Found(entry_of(e)?)),
        (3, [n]) => {
            let i = usize::try_from(uint_of(n)?).ok()?;
            Some(DhtReply::Stored(DHT_RESULTS.get(i)?))
        }
        _ => None,
    }
}

fn message_of(a: &[Value]) -> Option<DhtMessage> {
    match a {
        [Value::Int(typ), txid, body, peer, sig] if *typ >= ANSWER => {
            Some(DhtMessage::Answer(DhtAnswer {
                txid: bytes_of(txid)?,
                reply: reply_of(typ - ANSWER, body)?,
                peer_id: peer_of(peer)?,
                sig: bytes_of(sig)?,
            }))
        }
        [Value::Int(typ), txid, t, body, rest @ ..] => Some(DhtMessage::Request(DhtRequest {
            txid: bytes_of(txid)?,
            t: uint_of(t)?,
            query: query_of(*typ, body)?,
            sender: match rest {
                [] => None,
                [s] => {
                    let [peer, tcp] = list(s)? else {
                        return None;
                    };
                    Some(DhtSender {
                        peer_id: peer_of(peer)?,
                        tcp_port: opt_port_of(tcp)?,
                    })
                }
                _ => return None,
            },
        })),
        _ => None,
    }
}

/// Reads a request or an answer strictly: known type, exact form, deterministic CBOR, nothing
/// after it. It checks no signature: neither that of an answer (`verify_dht_answer`) nor that of
/// an entry (`verify_dht_entry`), and not the time `t`.
pub fn decode_dht_message(b: &[u8]) -> Result<DhtMessage, DhtError> {
    let v = decode_value(b).map_err(|_| DhtError::Message)?;
    list(&v).and_then(message_of).ok_or(DhtError::Message)
}

/// Size of the packet for a message, by its type; `None` for an unknown one.
pub fn dht_packet_size(message: &[u8]) -> Option<usize> {
    // behind the head of the array: 0 to 3, or 0x18 and 128 to 131
    match message {
        [_, 0, _, ..] | [_, 0x18, 128 | 131, ..] => Some(DHT_PACKET_SMALL),
        [_, 1 | 2, _, ..] => Some(DHT_PACKET_MEDIUM),
        [_, 3, _, ..] | [_, 0x18, 129 | 130, ..] => Some(DHT_PACKET_LARGE),
        _ => None,
    }
}

/// The nonce of a packet that is sent: 12 random bytes, the two highest bits 0, so that other
/// protocols can share the UDP port (SPEC 2.1). Whoever receives accepts any nonce.
pub fn dht_packet_nonce(mut random: [u8; 12]) -> [u8; 12] {
    random[0] &= 0x3f;
    random
}

/// Makes the packet: `nonce ‖ ChaCha20-Poly1305(k_dht, nonce, uint16be(n) ‖ message ‖ zero bytes,
/// "alligator/2 dht")`, padded to the size of its type. `nonce`: see `dht_packet_nonce`.
pub fn seal_dht_packet(
    k_dht: &[u8; 32],
    message: &[u8],
    nonce: &[u8; 12],
) -> Result<Vec<u8>, DhtError> {
    let size = dht_packet_size(message).ok_or(DhtError::Packet)?;
    if message.len() > size - PACKET_HEAD - 2 {
        return Err(DhtError::Packet);
    }
    let payload = Payload {
        msg: &pad(message, size - PACKET_HEAD),
        aad: PACKET_AAD,
    };
    let sealed = ChaCha20Poly1305::new(&(*k_dht).into())
        .encrypt(&(*nonce).into(), payload)
        .map_err(|_| DhtError::Packet)?;
    Ok([nonce.as_slice(), &sealed].concat())
}

/// Decrypts a packet and returns the message in it (for `decode_dht_message`). An error if the
/// size is none of the three or not that of the type, if it comes from another network or if the
/// padding is not zero; there is never an answer to such a packet.
pub fn open_dht_packet(k_dht: &[u8; 32], packet: &[u8]) -> Result<Vec<u8>, DhtError> {
    if ![DHT_PACKET_SMALL, DHT_PACKET_MEDIUM, DHT_PACKET_LARGE].contains(&packet.len()) {
        return Err(DhtError::Packet);
    }
    let (nonce, sealed) = packet.split_first_chunk::<12>().ok_or(DhtError::Packet)?;
    let payload = Payload {
        msg: sealed,
        aad: PACKET_AAD,
    };
    let plain = ChaCha20Poly1305::new(&(*k_dht).into())
        .decrypt(&(*nonce).into(), payload)
        .map_err(|_| DhtError::Packet)?;
    let message = unpad(&plain).ok_or(DhtError::Packet)?;
    if dht_packet_size(message) != Some(packet.len()) {
        return Err(DhtError::Packet);
    }
    Ok(message.to_vec())
}
