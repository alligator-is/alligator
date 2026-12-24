//! Routing table of the DHT (SPEC 2.2, PLANUNG DH11, DH12, DH16) as functions without
//! network, clock and randomness: they change the table and return whom the node should ask
//! with `ping` next. Sending, deadlines, limits per second and signatures belong to the
//! caller.
//!
//! - One bucket per number of common prefix bits with the own ID, at most
//!   `DHT_BUCKET_SIZE` contacts and `DHT_REPLACEMENTS` replacements, both in the order of
//!   their last answer (oldest first). The order never depends on the clock.
//! - Old contacts stay: a newcomer to a full bucket waits as replacement until a contact
//!   leaves `DHT_MAX_FAILS` requests in a row unanswered.
//! - The length of the IDs is that of the own ID: 32 bytes in the own DHT, 20 in Mainline.
//!
//! Same as js/src/dht-table.ts and go/dht_table.go, checked with vectors/dht-table.json.

use std::cmp::Ordering;
use std::collections::HashMap;
use std::net::IpAddr;

use crate::identity::PeerId;
use crate::lookup::{SCOPE_LAN, SCOPE_LOOPBACK, SCOPE_PUBLIC, ip_scope};

/// Contacts per bucket (k).
pub const DHT_BUCKET_SIZE: usize = 20;
/// Replacements per bucket.
pub const DHT_REPLACEMENTS: usize = 4;
/// A contact drops out after this many unanswered requests in a row.
pub const DHT_MAX_FAILS: u32 = 3;
/// Default of `per_subnet`: public contacts per /24 (IPv4) or /48 (IPv6) and bucket.
pub const DHT_PER_SUBNET: usize = 2;

/// A node of the DHT under one address.
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct DhtNode {
    /// Node ID, as long as the own one.
    pub id: Vec<u8>,
    /// Empty in Mainline.
    pub peer_id: PeerId,
    /// IPv4 in IPv6 (`::ffff:a.b.c.d`) counts as IPv4.
    pub ip: IpAddr,
    /// UDP port.
    pub port: u16,
    /// `None`: none or not known.
    pub tcp_port: Option<u16>,
}

/// A contact or replacement in the table.
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct DhtTableContact {
    pub node: DhtNode,
    /// Time of the last answer (Unix time in ms); only information, no rule uses it.
    pub last_seen: u64,
    /// Unanswered requests in a row.
    pub fails: u32,
    /// Another address that has answered too; it counts once `node` drops out.
    pub moved: Option<DhtNode>,
}

/// Both lists in the order of the last answer, oldest first; replacements only while
/// `contacts` is full.
#[derive(Clone, Debug, Default, PartialEq, Eq)]
pub struct DhtBucket {
    pub contacts: Vec<DhtTableContact>,
    pub replacements: Vec<DhtTableContact>,
}

/// Which nodes the table takes.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub struct DhtTableOptions {
    /// Public contacts per /24 or /48 and bucket, replacements included; 0 = no limit.
    pub per_subnet: usize,
    /// Take private addresses too (`"scope": "lan"`).
    pub lan: bool,
    /// Take loopback addresses too (only if the node itself listens on nothing else).
    pub loopback: bool,
}

/// The routing table; `buckets[i]` holds the nodes that share exactly i leading bits with
/// `self_id`.
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct DhtTable {
    pub options: DhtTableOptions,
    pub self_id: Vec<u8>,
    pub buckets: Vec<DhtBucket>,
}

/// Creates an empty table for the own node ID; its length is the length of all IDs.
pub fn create_dht_table(self_id: &[u8], options: DhtTableOptions) -> DhtTable {
    DhtTable {
        options,
        self_id: self_id.to_vec(),
        buckets: vec![DhtBucket::default(); self_id.len() * 8],
    }
}

/// Number of leading bits that two IDs share: the bucket of `b` in the table of `a`.
pub fn dht_common_bits(a: &[u8], b: &[u8]) -> usize {
    let differs = a.iter().zip(b).position(|(x, y)| x != y);
    match differs {
        Some(i) => i * 8 + (a[i] ^ b[i]).leading_zeros() as usize,
        None => a.len().min(b.len()) * 8,
    }
}

/// Order by XOR distance to `target`: `Less` if `a` is closer than `b`. All three should have
/// the same length; only what they have in common counts.
pub fn dht_compare_distance(target: &[u8], a: &[u8], b: &[u8]) -> Ordering {
    let to_a = a.iter().zip(target).map(|(x, t)| x ^ t);
    to_a.cmp(b.iter().zip(target).map(|(x, t)| x ^ t))
}

fn same_address(a: &DhtNode, b: &DhtNode) -> bool {
    a.port == b.port && a.ip == b.ip
}

fn index_of(list: &[DhtTableContact], id: &[u8]) -> Option<usize> {
    list.iter().position(|c| c.node.id == id)
}

/// A copy with IPv4 in IPv6 as IPv4.
fn canonical(node: &DhtNode) -> DhtNode {
    let mut n = node.clone();
    n.ip = n.ip.to_canonical();
    n
}

/// A copy of the node if the table may hold it: another ID of the right length and an
/// allowed address.
pub fn dht_usable(t: &DhtTable, node: &DhtNode) -> Option<DhtNode> {
    if node.id.len() != t.self_id.len() || node.id == t.self_id || node.port == 0 {
        return None;
    }
    let n = canonical(node);
    let allowed = match ip_scope(n.ip) {
        SCOPE_PUBLIC => true,
        SCOPE_LAN => t.options.lan,
        SCOPE_LOOPBACK => t.options.loopback,
        _ => false,
    };
    allowed.then_some(n)
}

/// The node in the table, not as replacement, if it is there under this address.
pub(crate) fn dht_contact_of<'a>(t: &'a DhtTable, node: &DhtNode) -> Option<&'a DhtTableContact> {
    let b = t.buckets.get(dht_common_bits(&t.self_id, &node.id))?;
    let c = &b.contacts[index_of(&b.contacts, &node.id)?];
    same_address(&c.node, &canonical(node)).then_some(c)
}

/// Drops all contacts but those that `keep` names, whatever they have answered before. Who has
/// answered at another address, and replacements, take their place.
pub(crate) fn dht_drop_contacts(t: &mut DhtTable, keep: impl Fn(&DhtNode) -> bool) {
    let all = t.buckets.iter().flat_map(|b| &b.contacts);
    let gone: Vec<DhtNode> = all.map(|c| c.node.clone()).filter(|n| !keep(n)).collect();
    for n in gone {
        for _ in 0..DHT_MAX_FAILS {
            dht_failed(t, &n);
        }
    }
}

/// The /24 (IPv4) or /48 (IPv6) of a public address, for `per_subnet`; `None`: not limited.
pub(crate) fn dht_subnet(ip: IpAddr) -> Option<Vec<u8>> {
    if ip_scope(ip) != SCOPE_PUBLIC {
        return None;
    }
    Some(match ip {
        IpAddr::V4(a) => a.octets()[..3].to_vec(),
        IpAddr::V6(a) => a.octets()[..6].to_vec(),
    })
}

/// Splits a list, nearest first: the second part are those beyond `per_subnet` of one public subnet
/// (0: nobody).
pub(crate) fn dht_spread<T>(
    list: impl IntoIterator<Item = T>,
    ip: impl Fn(&T) -> IpAddr,
    per_subnet: usize,
) -> (Vec<T>, Vec<T>) {
    let mut counts: HashMap<Vec<u8>, usize> = HashMap::new();
    list.into_iter().partition(|x| {
        let subnet = dht_subnet(ip(x)).filter(|_| per_subnet > 0);
        subnet.is_none_or(|subnet| {
            let n = counts.entry(subnet).or_default();
            *n += 1;
            *n <= per_subnet
        })
    })
}

/// Is there room for the address of `n` under `per_subnet`? The node's own ID does not
/// count.
fn subnet_has_room(per_subnet: usize, b: &DhtBucket, n: &DhtNode) -> bool {
    let subnet = dht_subnet(n.ip);
    if per_subnet == 0 || subnet.is_none() {
        return true;
    }
    let all = b.contacts.iter().chain(&b.replacements);
    let others = all.filter(|c| dht_subnet(c.node.ip) == subnet && c.node.id != n.id);
    others.count() < per_subnet
}

/// The answer of `n` counts for `c` too; a TCP port that is not known keeps the old one.
fn seen(c: DhtTableContact, mut n: DhtNode, now_ms: u64) -> DhtTableContact {
    n.tcp_port = n.tcp_port.or(c.node.tcp_port);
    newcomer(n, now_ms)
}

fn newcomer(node: DhtNode, last_seen: u64) -> DhtTableContact {
    DhtTableContact {
        node,
        last_seen,
        fails: 0,
        moved: None,
    }
}

/// Someone names a node as server: in a request of its own or in an answer. That is only a
/// hint, the table stays as it is. Returns the node if it is worth a `ping`.
pub fn dht_candidate(t: &DhtTable, node: &DhtNode) -> Option<DhtNode> {
    let n = dht_usable(t, node)?;
    let b = &t.buckets[dht_common_bits(&t.self_id, &n.id)];
    let mut all = b.contacts.iter().chain(&b.replacements);
    if let Some(known) = all.find(|c| c.node.id == n.id) {
        let moved_there = known.moved.as_ref().is_some_and(|m| same_address(m, &n));
        if same_address(&known.node, &n) || moved_there {
            return None;
        }
    } else if b.contacts.len() >= DHT_BUCKET_SIZE && b.replacements.len() >= DHT_REPLACEMENTS {
        return None;
    }
    subnet_has_room(t.options.per_subnet, b, &n).then_some(n)
}

/// A server has answered an own request (`ping`, `find_node`, `find_value`) with a valid
/// signature; `node` holds the address that was asked. Returns the contact to `ping`: the
/// one longest without an answer if the bucket is full, or the known address of a node that
/// answers from another one.
pub fn dht_answered(t: &mut DhtTable, node: &DhtNode, now_ms: u64) -> Option<DhtNode> {
    let n = dht_usable(t, node)?;
    let per_subnet = t.options.per_subnet;
    let b = &mut t.buckets[dht_common_bits(&t.self_id, &n.id)];
    let known = index_of(&b.contacts, &n.id);
    if let Some(i) = known.filter(|&i| same_address(&b.contacts[i].node, &n)) {
        let c = b.contacts.remove(i);
        b.contacts.push(seen(c, n, now_ms));
        return None;
    }
    if !subnet_has_room(per_subnet, b, &n) {
        return None;
    }
    if let Some(i) = known {
        b.contacts[i].moved = Some(n);
        return Some(b.contacts[i].node.clone());
    }
    if let Some(j) = index_of(&b.replacements, &n.id) {
        let r = b.replacements.remove(j);
        b.replacements.push(seen(r, n, now_ms));
    } else if b.contacts.len() < DHT_BUCKET_SIZE {
        b.contacts.push(newcomer(n, now_ms));
    } else if b.replacements.len() < DHT_REPLACEMENTS {
        b.replacements.push(newcomer(n, now_ms));
        return Some(b.contacts[0].node.clone());
    }
    None
}

/// Puts `moved` or else the latest replacement first in the bucket; returns it for a `ping`.
fn move_up(
    per_subnet: usize,
    b: &mut DhtBucket,
    moved: Option<DhtTableContact>,
) -> Option<DhtNode> {
    let next = moved
        .filter(|m| subnet_has_room(per_subnet, b, &m.node))
        .or_else(|| b.replacements.pop())?;
    b.contacts.insert(0, next);
    Some(b.contacts[0].node.clone())
}

/// A node has not answered an own request in time; `node` holds the address that was asked.
/// Returns the contact to `ping`: the same one again while another waits for its place, or
/// the one that has just moved up.
pub fn dht_failed(t: &mut DhtTable, node: &DhtNode) -> Option<DhtNode> {
    let n = canonical(node);
    let b = t.buckets.get_mut(dht_common_bits(&t.self_id, &n.id))?;
    b.replacements
        .retain(|r| r.node.id != n.id || !same_address(&r.node, &n));
    let i = index_of(&b.contacts, &n.id)?;
    let waiting = !b.replacements.is_empty();
    let c = &mut b.contacts[i];
    if !same_address(&c.node, &n) {
        return None;
    }
    c.fails += 1;
    if c.fails < DHT_MAX_FAILS {
        return (c.moved.is_some() || waiting).then(|| c.node.clone());
    }
    let c = b.contacts.remove(i);
    let moved = c.moved.map(|m| newcomer(m, c.last_seen));
    move_up(t.options.per_subnet, b, moved)
}

/// Removes a node from the table (14.4). Returns the replacement that moved up, for a
/// `ping`.
pub fn dht_remove(t: &mut DhtTable, id: &[u8]) -> Option<DhtNode> {
    let b = t.buckets.get_mut(dht_common_bits(&t.self_id, id))?;
    b.replacements.retain(|r| r.node.id != id);
    let i = index_of(&b.contacts, id)?;
    b.contacts.remove(i);
    move_up(t.options.per_subnet, b, None)
}

/// All contacts, closest to `target` first; replacements do not count.
fn by_distance<'a>(t: &'a DhtTable, target: &[u8]) -> Vec<&'a DhtNode> {
    let contacts = t.buckets.iter().flat_map(|b| &b.contacts);
    let mut all: Vec<&DhtNode> = contacts.map(|c| &c.node).collect();
    all.sort_by(|a, b| dht_compare_distance(target, &a.id, &b.id));
    all
}

/// The up to `n` contacts closest to `target`, closest first, but those beyond `per_subnet` of one
/// public subnet only after all others: `per_subnet` holds per bucket, and near the own ID one
/// subnet could fill many of them.
pub fn dht_nearest(t: &DhtTable, target: &[u8], n: usize) -> Vec<DhtNode> {
    let all = by_distance(t, target);
    let (first, rest) = dht_spread(all, |x| x.ip, t.options.per_subnet);
    first.into_iter().chain(rest).take(n).cloned().collect()
}

/// How many contacts are closer to `target` than the node itself, of one public subnet at most
/// `per_subnet` (for `Far`, dht_store.rs).
pub fn dht_closer_count(t: &DhtTable, target: &[u8]) -> usize {
    let mut all = by_distance(t, target);
    all.retain(|x| dht_compare_distance(target, &x.id, &t.self_id).is_lt());
    dht_spread(all, |x| x.ip, t.options.per_subnet).0.len()
}
