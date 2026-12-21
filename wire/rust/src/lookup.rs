//! Adressen finden (SPEC 2, 7.1, PLANUNG 4.5): der eigene Adress-Record, `$lookup` aus dem
//! Record-Speicher und das Filtern von Adressen beim Veröffentlichen und beim Wählen.
//! Gleich wie js/src/lookup.ts, geprüft mit vectors/lookup.json.
//!
//! - Eigener Record: Adressen aus `announce`, sonst die öffentlichen aus `listen`;
//!   `seq = max(jetzt, letzte + 1)`; neu nach ¾ der `ttl` und wenn sich Adressen ändern.
//! - `$lookup([peer-id])`: den eigenen Record bekommt jeder zugelassene Peer; fremde nur
//!   mit Recht `$lookup`. Ohne gespeicherten Record fragt der Knoten einen direkt
//!   verbundenen Peer nach dessen eigenem Record (ein Hop, nicht weiter).

use std::collections::HashMap;
use std::sync::{Arc, Mutex, Weak};

use crate::addrrecord::{
    AddressBook, AddressRecord, AddressRecordError, PutResult, create_address_record,
    get_address_record, put_address_record,
};
use crate::audit::now_ms as now_ms_i64;
use crate::cbor::Value;
use crate::identity::{Identity, PeerId, parse_peer_id};
use crate::multiaddr::{MA_DNS, MA_DNS4, MA_DNS6, MA_IP4, MA_IP6, MA_UNIX, multiaddr_components};

/// Standard-ttl des eigenen Records in Sekunden.
pub const OWN_RECORD_TTL: u64 = 3600;
/// Höchstens so viele Records in einer Antwort von `$lookup`.
pub const MAX_LOOKUP_RECORDS: usize = 16;

pub const SCOPE_PUBLIC: &str = "public";
pub const SCOPE_LAN: &str = "lan";
pub const SCOPE_LOOPBACK: &str = "loopback";
pub const SCOPE_UNSPECIFIED: &str = "unspecified";
pub const SCOPE_MULTICAST: &str = "multicast";
pub const SCOPE_LOCAL: &str = "local";

fn ip4_scope(a: &[u8]) -> &'static str {
    let (x, y) = (a[0], a[1]);
    if x == 0 {
        SCOPE_UNSPECIFIED
    } else if x == 127 {
        SCOPE_LOOPBACK
    } else if x >= 224 {
        SCOPE_MULTICAST // 224/4 Multicast, 240/4 reserviert, Broadcast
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

/// Art einer Multiaddr nach ihrem ersten Teil; `unix` ist `local`.
pub fn addr_scope(ma: &[u8]) -> &'static str {
    let Ok(cs) = multiaddr_components(ma) else {
        return SCOPE_PUBLIC;
    };
    let Some(h) = cs.first() else {
        return SCOPE_PUBLIC;
    };
    match h.code {
        MA_IP4 => ip4_scope(h.value),
        MA_IP6 => ip6_scope(h.value),
        MA_DNS | MA_DNS4 | MA_DNS6 => dns_scope(&String::from_utf8_lossy(h.value)),
        MA_UNIX => SCOPE_LOCAL,
        _ => SCOPE_PUBLIC, // alg-relay
    }
}

/// Adressen für einen Record über `$lookup` oder pkarr: nur öffentliche.
pub fn publishable_addrs(addrs: &[Vec<u8>]) -> Vec<Vec<u8>> {
    addrs
        .iter()
        .filter(|a| addr_scope(a) == SCOPE_PUBLIC)
        .cloned()
        .collect()
}

/// Adressen aus fremden Records, die ein Knoten wählen darf: ohne Loopback,
/// unspezifizierte Adressen, Multicast und lokale Pfade.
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
    /// offene Verbindungen nach Peer-ID, für den einen Hop
    conns: HashMap<Vec<u8>, Vec<Weak<crate::rpc::RpcInner>>>,
}

/// Zustand für `$lookup` eines Knotens; geteilt von allen Verbindungen.
pub struct Lookup {
    pub identity: Identity,
    pub book: Mutex<AddressBook>,
    pub ttl: u64,
    pub with_static_ek: bool,
    state: Mutex<LookupState>,
}

/// Legt den Zustand an; `ttl` 0 heißt [`OWN_RECORD_TTL`].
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

/// Setzt die Adressen des eigenen Records; neu beim nächsten Abruf.
pub fn set_announce(l: &Lookup, addrs: Vec<Vec<u8>>) {
    l.state.lock().unwrap().announce = addrs;
}

/// Die Adressen des eigenen Records.
pub fn announce(l: &Lookup) -> Vec<Vec<u8>> {
    l.state.lock().unwrap().announce.clone()
}

/// Der eigene Record und seine seq: neu, wenn keiner da ist, sich die Adressen geändert
/// haben oder ¾ der ttl vorbei sind; `seq = max(jetzt, letzte seq + 1)` (SPEC 2). Er steht
/// auch im Record-Speicher.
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

pub(crate) fn lookup_conn_opened(l: &Lookup, peer: &PeerId, c: Weak<crate::rpc::RpcInner>) {
    let mut st = l.state.lock().unwrap();
    st.conns.entry(peer.0.clone()).or_default().push(c);
}

pub(crate) fn lookup_conn_closed(l: &Lookup, peer: &PeerId, c: *const crate::rpc::RpcInner) {
    let mut st = l.state.lock().unwrap();
    if let Some(v) = st.conns.get_mut(&peer.0) {
        v.retain(|w| w.as_ptr() != c);
        if v.is_empty() {
            st.conns.remove(&peer.0);
        }
    }
}

/// Prüft die Argumente von `$lookup`: genau eine gültige Peer-ID.
pub fn lookup_args(args: &[Value]) -> Option<PeerId> {
    match args {
        [Value::Bytes(b)] => parse_peer_id(b).ok(),
        _ => None,
    }
}

/// Übernimmt Records aus einer Antwort in den Speicher; liefert den gültigen Record von
/// `peer`, falls dabei.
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
        let (res, r) = put_address_record(book, rec, now_ms);
        if matches!(res, PutResult::Ok | PutResult::Known | PutResult::Old)
            && r.is_some_and(|r| r.peer_id == *peer)
        {
            found = true;
        }
    }
    if !found {
        return None;
    }
    get_address_record(book, peer, now_ms).map(|(_, r)| r)
}

/// Antwort auf `$lookup(peer)`: der eigene Record; sonst (nur mit `may_others`) der
/// gespeicherte, und ohne einen solchen der eigene Record eines direkt verbundenen Peers.
pub async fn lookup_answer(l: &Lookup, peer: &PeerId, may_others: bool) -> Vec<Value> {
    if *peer == l.identity.peer_id {
        return own_record(l, now_ms())
            .map(|(r, _)| vec![Value::Bytes(r)])
            .unwrap_or_default();
    }
    if !may_others {
        return vec![];
    }
    if let Some((rec, _)) = get_address_record(&mut l.book.lock().unwrap(), peer, now_ms()) {
        return vec![Value::Bytes(rec)];
    }
    let conns: Vec<_> = l
        .state
        .lock()
        .unwrap()
        .conns
        .get(&peer.0)
        .cloned()
        .unwrap_or_default();
    for w in conns {
        let Some(c) = w.upgrade() else { continue };
        if !crate::rpc::rpc_may_send(&c) {
            continue; // Sendesperre des Responders: nicht warten
        }
        let Ok(res) = crate::rpc::invoke(
            &c,
            crate::manifest::METHOD_LOOKUP,
            vec![Value::Bytes(peer.0.clone())],
        )
        .await
        else {
            continue;
        };
        let mut book = l.book.lock().unwrap();
        take_lookup_result(&mut book, peer, &res, now_ms());
        if let Some((rec, _)) = get_address_record(&mut book, peer, now_ms()) {
            return vec![Value::Bytes(rec)];
        }
    }
    vec![]
}

fn now_ms() -> u64 {
    now_ms_i64().max(0) as u64
}

/// Fragt den Peer nach dem Record einer Peer-ID (`$lookup`, 7.1); ungeprüft.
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
            Some("$lookup: Liste von Records erwartet"),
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
