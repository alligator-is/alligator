//! Finding addresses (SPEC 2, 7.1, PLANUNG 4.5): the own address record, `$lookup` from the
//! record store, and filtering addresses when publishing and when dialing.
//! Same as js/src/lookup.ts, checked with vectors/lookup.json.
//!
//! - Own record: addresses from `announce`, otherwise the public ones from `listen`;
//!   `seq = max(now, last + 1)`; renewed after ¾ of the `ttl` and when addresses change.
//! - `$lookup([peer-id])`: every admitted peer gets the own record; foreign ones only
//!   with the right `$lookup`. The node asks a directly connected peer for that peer's own
//!   record (one hop, no further); without a connection it answers with the stored one.

use std::collections::HashMap;
use std::net::IpAddr;
use std::sync::{Arc, Mutex, Weak};
use std::time::Duration;

use crate::addrrecord::{
    AddressBook, AddressRecord, AddressRecordError, PutResult, create_address_record,
    get_address_record, put_address_record, put_address_record_of,
};
use crate::audit::now_ms as now_ms_i64;
use crate::cbor::Value;
use crate::identity::{Identity, PeerId, parse_peer_id};
use crate::multiaddr::{MA_DNS, MA_DNS4, MA_DNS6, MA_IP4, MA_IP6, MA_UNIX, multiaddr_components};

/// Default ttl of the own record in seconds.
pub const OWN_RECORD_TTL: u64 = 3600;
/// So long the record of a connected peer counts after it was asked for it (PLANUNG CI33).
pub const LOOKUP_FRESH: Duration = Duration::from_secs(1);
/// So long `$lookup` waits for a connected peer whose record is already stored.
pub const LOOKUP_ASK: Duration = Duration::from_secs(2);
/// At most this many records in one answer of `$lookup`.
pub const MAX_LOOKUP_RECORDS: usize = 16;

/// Address scope from [`addr_scope`] (SPEC 2): everything in no other scope, also other
/// DNS names, `alg-relay` and `100.64.0.0/10`.
pub const SCOPE_PUBLIC: &str = "public";
/// Scope: `10/8`, `172.16/12`, `192.168/16`, `169.254/16`, `fc00::/7`, `fe80::/10`,
/// `local` and `*.local`.
pub const SCOPE_LAN: &str = "lan";
/// Scope: `127.0.0.0/8`, `::1`, `localhost` and `*.localhost`.
pub const SCOPE_LOOPBACK: &str = "loopback";
/// Scope: `0.0.0.0/8` and `::`.
pub const SCOPE_UNSPECIFIED: &str = "unspecified";
/// Scope: from `224.0.0.0` on (multicast, `240.0.0.0/4`, broadcast) and `ff00::/8`.
pub const SCOPE_MULTICAST: &str = "multicast";
/// Scope: local paths (`unix`).
pub const SCOPE_LOCAL: &str = "local";

fn ip4_scope(a: &[u8]) -> &'static str {
    let (x, y) = (a[0], a[1]);
    if x == 0 {
        SCOPE_UNSPECIFIED
    } else if x == 127 {
        SCOPE_LOOPBACK
    } else if x >= 224 {
        SCOPE_MULTICAST // 224/4 multicast, 240/4 reserved, broadcast
    } else if x == 10
        || (x == 172 && y & 0xf0 == 16)
        || (x == 192 && y == 168)
        || (x == 169 && y == 254)
    {
        SCOPE_LAN
    } else {
        SCOPE_PUBLIC
    }
}

fn ip6_scope(a: &[u8]) -> &'static str {
    if a[..10].iter().all(|&b| b == 0) && a[10] == 0xff && a[11] == 0xff {
        return ip4_scope(&a[12..]);
    }
    if a.iter().all(|&b| b == 0) {
        SCOPE_UNSPECIFIED
    } else if a[..15].iter().all(|&b| b == 0) && a[15] == 1 {
        SCOPE_LOOPBACK
    } else if a[0] == 0xff {
        SCOPE_MULTICAST
    } else if a[0] & 0xfe == 0xfc || (a[0] == 0xfe && a[1] & 0xc0 == 0x80) {
        SCOPE_LAN // ULA, Link-local
    } else {
        SCOPE_PUBLIC
    }
}

fn dns_scope(name: &str) -> &'static str {
    let n = name.to_ascii_lowercase();
    if n == "localhost" || n.ends_with(".localhost") {
        SCOPE_LOOPBACK // RFC 6761
    } else if n == "local" || n.ends_with(".local") {
        SCOPE_LAN // mDNS
    } else {
        SCOPE_PUBLIC
    }
}

/// Kind of an IP address.
pub(crate) fn ip_scope(ip: IpAddr) -> &'static str {
    match ip {
        IpAddr::V4(a) => ip4_scope(&a.octets()),
        IpAddr::V6(a) => ip6_scope(&a.octets()),
    }
}

/// Kind of a multiaddr by its first part; `unix` is `local`, and so is one that cannot be read:
/// nobody dials or publishes it.
pub fn addr_scope(ma: &[u8]) -> &'static str {
    let Ok(cs) = multiaddr_components(ma) else {
        return SCOPE_LOCAL;
    };
    let Some(h) = cs.first() else {
        return SCOPE_LOCAL;
    };
    match h.code {
        MA_IP4 => ip4_scope(h.value),
        MA_IP6 => ip6_scope(h.value),
        MA_DNS | MA_DNS4 | MA_DNS6 => dns_scope(&String::from_utf8_lossy(h.value)),
        MA_UNIX => SCOPE_LOCAL,
        _ => SCOPE_PUBLIC, // alg-relay
    }
}

/// Addresses for a record via `$lookup` or pkarr: only public ones.
pub fn publishable_addrs(addrs: &[Vec<u8>]) -> Vec<Vec<u8>> {
    addrs
        .iter()
        .filter(|a| addr_scope(a) == SCOPE_PUBLIC)
        .cloned()
        .collect()
}

/// Addresses from foreign records that a node may dial: without loopback,
/// unspecified addresses, multicast and local paths.
pub fn dialable_foreign_addrs(addrs: &[Vec<u8>]) -> Vec<Vec<u8>> {
    addrs
        .iter()
        .filter(|a| {
            ![
                SCOPE_LOOPBACK,
                SCOPE_UNSPECIFIED,
                SCOPE_MULTICAST,
                SCOPE_LOCAL,
            ]
            .contains(&addr_scope(a))
        })
        .cloned()
        .collect()
}

struct LookupState {
    announce: Vec<Vec<u8>>,
    own: Option<(Vec<u8>, Vec<Vec<u8>>)>,
    own_seq: u64,
    /// open connections by peer ID, for the one hop
    conns: HashMap<Vec<u8>, Vec<LookupConn>>,
}

/// An open connection and when the last question over it ended (ms).
#[derive(Clone)]
struct LookupConn {
    conn: Weak<crate::rpc::RpcInner>,
    asked: u64,
}

/// State for `$lookup` of a node; shared by all connections.
pub struct Lookup {
    pub identity: Identity,
    pub book: Mutex<AddressBook>,
    pub ttl: u64,
    pub with_static_ek: bool,
    state: Mutex<LookupState>,
}

/// Creates the state; `ttl` 0 means [`OWN_RECORD_TTL`].
pub fn create_lookup(
    identity: Identity,
    book: AddressBook,
    announce: Vec<Vec<u8>>,
    ttl: u64,
) -> Arc<Lookup> {
    Arc::new(Lookup {
        identity,
        book: Mutex::new(book),
        ttl: if ttl == 0 { OWN_RECORD_TTL } else { ttl },
        with_static_ek: false,
        state: Mutex::new(LookupState {
            announce,
            own: None,
            own_seq: 0,
            conns: HashMap::new(),
        }),
    })
}

/// Sets the addresses of the own record; renewed on the next fetch.
pub fn set_announce(l: &Lookup, addrs: Vec<Vec<u8>>) {
    l.state.lock().unwrap().announce = addrs;
}

/// The addresses of the own record.
pub fn announce(l: &Lookup) -> Vec<Vec<u8>> {
    l.state.lock().unwrap().announce.clone()
}

/// The own record and its seq: renewed when there is none, the addresses have changed
/// or ¾ of the ttl have passed; `seq = max(now, last seq + 1)` (SPEC 2). It is also
/// in the record store.
pub fn own_record(l: &Lookup, now_ms: u64) -> Result<(Vec<u8>, u64), AddressRecordError> {
    let mut st = l.state.lock().unwrap();
    if let Some((rec, addrs)) = &st.own
        && *addrs == st.announce
        && now_ms < st.own_seq + l.ttl * 1000 * 3 / 4
    {
        return Ok((rec.clone(), st.own_seq));
    }
    let seq = now_ms.max(st.own_seq + 1);
    let rec = create_address_record(&l.identity, &st.announce, l.ttl, seq, l.with_static_ek)?;
    st.own = Some((rec.clone(), st.announce.clone()));
    st.own_seq = seq;
    put_address_record(&mut l.book.lock().unwrap(), &rec, now_ms.max(seq));
    Ok((rec, seq))
}

/// A new own record at once, with a higher `seq` than the last one, also when the addresses
/// are the same (network change, PLANUNG VM14). It is also in the record store.
pub fn renew_own_record(l: &Lookup, now_ms: u64) -> Result<(Vec<u8>, u64), AddressRecordError> {
    let mut st = l.state.lock().unwrap();
    let seq = now_ms.max(st.own_seq + 1);
    let rec = create_address_record(&l.identity, &st.announce, l.ttl, seq, l.with_static_ek)?;
    st.own = Some((rec.clone(), st.announce.clone()));
    st.own_seq = seq;
    put_address_record(&mut l.book.lock().unwrap(), &rec, now_ms.max(seq));
    Ok((rec, seq))
}

pub(crate) fn lookup_conn_opened(l: &Lookup, peer: &PeerId, c: Weak<crate::rpc::RpcInner>) {
    let mut st = l.state.lock().unwrap();
    let c = LookupConn { conn: c, asked: 0 };
    st.conns.entry(peer.0.clone()).or_default().push(c);
}

pub(crate) fn lookup_conn_closed(l: &Lookup, peer: &PeerId, c: *const crate::rpc::RpcInner) {
    let mut st = l.state.lock().unwrap();
    if let Some(v) = st.conns.get_mut(&peer.0) {
        v.retain(|x| x.conn.as_ptr() != c);
        if v.is_empty() {
            st.conns.remove(&peer.0);
        }
    }
}

/// Checks the arguments of `$lookup`: exactly one valid peer ID.
pub fn lookup_args(args: &[Value]) -> Option<PeerId> {
    match args {
        [Value::Bytes(b)] => parse_peer_id(b).ok(),
        _ => None,
    }
}

/// Takes the record of `peer` from an answer into the store and returns it, if it is there and valid.
/// Others in it do not get into the store: nobody has asked for them, and they could push out all
/// honest ones.
pub fn take_lookup_result(
    book: &mut AddressBook,
    peer: &PeerId,
    result: &Value,
    now_ms: u64,
) -> Option<AddressRecord> {
    let Value::Array(list) = result else {
        return None;
    };
    if list.len() > MAX_LOOKUP_RECORDS {
        return None;
    }
    let mut found = false;
    for x in list {
        let Value::Bytes(rec) = x else { continue };
        let (res, _) = put_address_record_of(book, rec, now_ms, Some(peer));
        found |= matches!(res, PutResult::Ok | PutResult::Known | PutResult::Old);
    }
    if !found {
        return None;
    }
    get_address_record(book, peer, now_ms).map(|(_, r)| r)
}

/// Answer to `$lookup(peer)`: the own record; otherwise (only with `may_others`) that of a directly
/// connected peer, asked anew at most once a second, because its addresses change (e.g. once it has
/// a reservation at this relay); without a connection or an answer the stored one.
pub async fn lookup_answer(l: &Lookup, peer: &PeerId, may_others: bool) -> Vec<Value> {
    if *peer == l.identity.peer_id {
        return own_record(l, now_ms())
            .map(|(r, _)| vec![Value::Bytes(r)])
            .unwrap_or_default();
    }
    if !may_others {
        return vec![];
    }
    let stored = || get_address_record(&mut l.book.lock().unwrap(), peer, now_ms());
    let known = stored();
    let conns: Vec<_> = l
        .state
        .lock()
        .unwrap()
        .conns
        .get(&peer.0)
        .cloned()
        .unwrap_or_default();
    // responder's send block: do not wait
    let conns: Vec<_> = conns
        .into_iter()
        .filter_map(|x| Some((x.conn.upgrade()?, x.asked)))
        .filter(|(c, _)| crate::rpc::rpc_may_send(c))
        .collect();
    let (now, fresh) = (now_ms(), LOOKUP_FRESH.as_millis() as u64);
    if known.is_some() && conns.iter().all(|x| now.abs_diff(x.1) < fresh) {
        return known.map(|x| Value::Bytes(x.0)).into_iter().collect();
    }
    let ask = async {
        for (c, _) in &conns {
            let args = vec![Value::Bytes(peer.0.clone())];
            let asked = Asked { l, peer, c };
            let res = crate::rpc::invoke(c, crate::manifest::METHOD_LOOKUP, args).await;
            drop(asked);
            let Ok(res) = res else { continue };
            if take_lookup_result(&mut l.book.lock().unwrap(), peer, &res, now_ms()).is_some() {
                break;
            }
        }
    };
    if known.is_some() {
        let _ = tokio::time::timeout(LOOKUP_ASK, ask).await;
    } else {
        ask.await;
    }
    stored().map(|x| Value::Bytes(x.0)).into_iter().collect()
}

/// A question to a connected peer; notes its end when dropped, also after a timeout.
struct Asked<'a> {
    l: &'a Lookup,
    peer: &'a PeerId,
    c: &'a Arc<crate::rpc::RpcInner>,
}

impl Drop for Asked<'_> {
    fn drop(&mut self) {
        let mut st = self.l.state.lock().unwrap();
        let conns = st.conns.get_mut(&self.peer.0).into_iter().flatten();
        for x in conns.filter(|x| x.conn.as_ptr() == Arc::as_ptr(self.c)) {
            x.asked = now_ms();
        }
    }
}

fn now_ms() -> u64 {
    now_ms_i64().max(0) as u64
}

/// Asks the peer for the record of a peer ID (`$lookup`, 7.1); unchecked.
pub async fn lookup_peer(
    c: &crate::rpc::RpcConn,
    peer: &PeerId,
) -> Result<Vec<Vec<u8>>, crate::rpc::CallError> {
    let r = crate::rpc::invoke(
        c,
        crate::manifest::METHOD_LOOKUP,
        vec![Value::Bytes(peer.0.clone())],
    )
    .await?;
    let bad = || {
        crate::rpc::call_error(
            crate::rpc::CODE_BAD_REQUEST,
            Some("$lookup: expected a list of records"),
        )
    };
    let Value::Array(list) = r else {
        return Err(bad());
    };
    list.into_iter()
        .map(|x| match x {
            Value::Bytes(b) => Ok(b),
            _ => Err(bad()),
        })
        .collect()
}
