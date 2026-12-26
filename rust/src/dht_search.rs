//! Order and end of a search in the DHT (SPEC 2.4, PLANUNG DH14, DH16) as functions without
//! network, clock and randomness: they keep the lists of the servers a search knows and say whom
//! to ask next. Sending and deadlines belong to the caller (`dht_lookup`).
//!
//! - A search has 1 to 4 paths (`"paths"`). The start contacts go to them in turn, the nearest
//!   first. Each path knows only them and whom its own servers have named, and no server is asked
//!   by two paths: whoever leads one path astray does not reach the others.
//! - In play on a path are always the `DHT_SEARCH_WIDTH` nearest servers that have not failed and
//!   that no other path has asked. Those not asked yet are asked, nearest first, with at most
//!   `DHT_ALPHA` open requests per path.
//! - Of one public /24 (IPv4) or /48 (IPv6) only the `per_subnet` nearest are among them as long as
//!   there are servers from elsewhere, and whoever is from a subnet asked less often comes first.
//!   Otherwise attackers with many IDs near the target, but few networks, would take every place.
//! - A path ends when all servers in play have answered: nobody has named a nearer one. The search
//!   ends with its last path.
//! - A server that takes long gives its place to the next one; its answer still counts.
//! - A path asks each server at most once, under the address it heard first. The same server under
//!   another address counts as another one until it has answered: otherwise a path of attackers
//!   could take an honest server away from the others by naming a wrong address for it.
//!
//! Same as `js/src/dht-search.ts` and `go/dht_search.go`, checked with vectors/dht-search.json.

use crate::dht_table::{DhtNode, dht_compare_distance, dht_spread, dht_subnet};
use std::collections::HashMap;

/// Open requests of one path (α).
pub const DHT_ALPHA: usize = 3;
/// A path looks for this many nearest servers; so many store an entry too.
pub const DHT_SEARCH_WIDTH: usize = 8;
/// Requests of one search at most, against servers that always name nearer ones; each path has the
/// same share.
pub const DHT_SEARCH_REQUESTS: usize = 100;

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
enum State {
    New,
    Asked,
    Slow,
    Answered,
    Failed,
}

/// One path of a search: the servers it knows, nearest first, and how many it has asked.
#[derive(Clone, Debug, Default)]
struct Path {
    servers: Vec<(DhtNode, State)>,
    requests: usize,
}

/// A search: its target, the own node ID, how many servers of one subnet come first (0: all), how
/// many requests it may cost (Mainline sets another number) and its paths.
#[derive(Clone, Debug)]
pub struct DhtSearch {
    pub target: Vec<u8>,
    pub self_id: Vec<u8>,
    pub per_subnet: usize,
    pub max_requests: usize,
    paths: Vec<Path>,
}

/// Starts a search with contacts from the table on so many paths (at least one).
pub fn create_dht_search(
    target: &[u8],
    self_id: &[u8],
    start: Vec<DhtNode>,
    paths: usize,
    per_subnet: usize,
) -> DhtSearch {
    let mut s = DhtSearch {
        target: target.to_vec(),
        self_id: self_id.to_vec(),
        per_subnet,
        max_requests: DHT_SEARCH_REQUESTS,
        paths: vec![Path::default()],
    };
    add(&mut s, 0, start);
    let all = std::mem::take(&mut s.paths[0].servers);
    s.paths.resize(paths.max(1), Path::default());
    let n = s.paths.len();
    for (i, x) in all.into_iter().enumerate() {
        s.paths[i % n].servers.push(x);
    }
    s
}

fn state_in(p: &Path, id: &[u8]) -> Option<State> {
    p.servers.iter().find(|x| x.0.id == id).map(|x| x.1)
}

fn same(a: &DhtNode, b: &DhtNode) -> bool {
    a.id == b.id && a.ip == b.ip && a.port == b.port
}

/// Has a path asked this server, at this address or with an answer at another?
fn taken(s: &DhtSearch, n: &DhtNode) -> bool {
    let mut all = s.paths.iter().flat_map(|p| &p.servers);
    all.any(|(x, state)| match state {
        State::New => false,
        State::Answered => x.id == n.id,
        State::Asked | State::Slow | State::Failed => same(x, n),
    })
}

/// Takes named servers into the list of a path, without the node itself, those it knows and those
/// another path has asked.
fn add(s: &mut DhtSearch, path: usize, nodes: Vec<DhtNode>) {
    for n in nodes {
        let known = state_in(&s.paths[path], &n.id).is_some();
        if n.id == s.self_id || known || taken(s, &n) {
            continue;
        }
        let nearer = |x: &DhtNode| dht_compare_distance(&s.target, &n.id, &x.id).is_lt();
        let servers = &mut s.paths[path].servers;
        let at = servers.iter().position(|(x, _)| nearer(x));
        servers.insert(at.unwrap_or(servers.len()), (n, State::New));
    }
}

/// The subnet whose servers are limited; `None`: this one counts for itself.
fn subnet_of(s: &DhtSearch, n: &DhtNode) -> Option<Vec<u8>> {
    (s.per_subnet > 0).then(|| dht_subnet(n.ip)).flatten()
}

/// The first `DHT_SEARCH_WIDTH` servers of a path that take part, nearest first: those beyond
/// `per_subnet` of a subnet come after all others.
fn best<'a>(s: &DhtSearch, p: &'a Path, takes: fn(State) -> bool) -> Vec<&'a (DhtNode, State)> {
    let servers = p.servers.iter().filter(|x| takes(x.1));
    let (mut first, mut rest) = dht_spread(servers, |x| x.0.ip, s.per_subnet);
    first.append(&mut rest);
    first.truncate(DHT_SEARCH_WIDTH);
    first
}

/// The nearest 8 that count at the moment: a slow server has given its place to the next one.
fn in_play<'a>(s: &DhtSearch, p: &'a Path) -> Vec<&'a (DhtNode, State)> {
    best(s, p, |x| !matches!(x, State::Failed | State::Slow))
}

/// The nearest 8 with the slow ones: the search does not end before one of these has answered or
/// failed.
fn awaited<'a>(s: &DhtSearch, p: &'a Path) -> Vec<&'a (DhtNode, State)> {
    best(s, p, |x| x != State::Failed)
}

/// The server a path asks next: from the subnet it has asked least often, then the nearest.
fn choose<'a>(s: &DhtSearch, p: &'a Path) -> Option<&'a DhtNode> {
    let mut asked: HashMap<Vec<u8>, usize> = HashMap::new();
    for x in p.servers.iter().filter(|x| x.1 != State::New) {
        if let Some(subnet) = subnet_of(s, &x.0) {
            *asked.entry(subnet).or_default() += 1;
        }
    }
    let times = |n| subnet_of(s, n).and_then(|subnet| asked.get(&subnet).copied());
    let new = in_play(s, p).into_iter().filter(|x| x.1 == State::New);
    new.map(|x| &x.0).min_by(|a, b| {
        let order = times(a).unwrap_or(0).cmp(&times(b).unwrap_or(0));
        order.then_with(|| dht_compare_distance(&s.target, &a.id, &b.id))
    })
}

fn open_requests(p: &Path) -> usize {
    p.servers.iter().filter(|x| x.1 == State::Asked).count()
}

fn spent(s: &DhtSearch, p: &Path) -> bool {
    p.requests >= s.max_requests / s.paths.len()
}

/// The next server a path may ask now.
fn path_next(s: &mut DhtSearch, path: usize) -> Option<DhtNode> {
    let p = &s.paths[path];
    if open_requests(p) >= DHT_ALPHA || spent(s, p) {
        return None;
    }
    let node = choose(s, p)?.clone();
    for (i, p) in s.paths.iter_mut().enumerate() {
        if i != path {
            p.servers.retain(|x| !same(&x.0, &node)); // from now on it belongs to this path alone
            continue;
        }
        p.requests += 1;
        for x in p.servers.iter_mut().filter(|x| x.0.id == node.id) {
            x.1 = State::Asked;
        }
    }
    Some(node)
}

/// Whom to ask now, one per path in turn; they count as asked from here on.
pub fn dht_search_next(s: &mut DhtSearch) -> Vec<DhtNode> {
    let mut out = Vec::new();
    loop {
        let before = out.len();
        for path in 0..s.paths.len() {
            out.extend(path_next(s, path));
        }
        if out.len() == before {
            return out;
        }
    }
}

/// The path that waits for the answer of this server, and its place there.
fn waiting(s: &DhtSearch, n: &DhtNode) -> Option<(usize, usize)> {
    let waits = |x: State| matches!(x, State::Asked | State::Slow);
    let at = |p: &Path| (p.servers.iter()).position(|x| waits(x.1) && same(&x.0, n));
    let mut all = s.paths.iter().enumerate();
    all.find_map(|(i, p)| Some((i, at(p)?)))
}

/// A server that was asked has answered and named others: they are news only for its path. If it
/// has answered another path before, from another address, it counts as failed here.
pub fn dht_search_answered(s: &mut DhtSearch, node: &DhtNode, named: Vec<DhtNode>) {
    let Some((path, at)) = waiting(s, node) else {
        return;
    };
    let before = |p: &Path| state_in(p, &node.id) == Some(State::Answered);
    if s.paths.iter().any(before) {
        s.paths[path].servers[at].1 = State::Failed;
        return;
    }
    s.paths[path].servers[at].1 = State::Answered;
    for (i, p) in s.paths.iter_mut().enumerate() {
        let keep = |x: &(DhtNode, State)| i == path || x.1 != State::New || x.0.id != node.id;
        p.servers.retain(keep);
    }
    add(s, path, named);
}

/// A server that was asked has not answered, or not validly.
pub fn dht_search_failed(s: &mut DhtSearch, node: &DhtNode) {
    if let Some((path, at)) = waiting(s, node) {
        s.paths[path].servers[at].1 = State::Failed;
    }
}

/// A server has not answered for `DHT_SLOW`: its answer still counts, but the search asks others
/// meanwhile. Otherwise a few invented servers near the target would use up its whole time.
pub fn dht_search_slow(s: &mut DhtSearch, node: &DhtNode) {
    if let Some((path, at)) = waiting(s, node) {
        s.paths[path].servers[at].1 = State::Slow;
    }
}

/// Is the search over? An open request to a server that is no longer in play does not count.
pub fn dht_search_done(s: &DhtSearch) -> bool {
    s.paths.iter().all(|p| {
        let slow = |x: &(DhtNode, State)| x.1 == State::Slow;
        if spent(s, p) && open_requests(p) == 0 && !p.servers.iter().any(slow) {
            return true;
        }
        let mut servers = in_play(s, p).into_iter();
        servers.all(|x| x.1 == State::Answered) && !awaited(s, p).into_iter().any(slow)
    })
}

/// The servers that have answered, of each path the 8 nearest (with the same rule for subnets);
/// nearest first. All of them store an entry: with the 8 nearest over all paths, a path of
/// attackers could take every place.
pub fn dht_search_found(s: &DhtSearch) -> Vec<DhtNode> {
    let found = |p| best(s, p, |x| x == State::Answered);
    let mut out: Vec<_> = (s.paths.iter().flat_map(found))
        .map(|x| x.0.clone())
        .collect();
    out.sort_by(|a, b| dht_compare_distance(&s.target, &a.id, &b.id));
    out
}

/// A target in the range of a bucket: `bucket` bits like the own ID, the next one different, the
/// rest from `random`.
pub fn dht_bucket_target(self_id: &[u8], bucket: usize, random: &[u8]) -> Vec<u8> {
    let mut out = self_id.to_vec();
    for (i, b) in out.iter_mut().enumerate() {
        let same = bucket.saturating_sub(i * 8).min(8); // leading bits of this byte that stay
        if same == 8 {
            continue;
        }
        let mask = 0xffu8 >> same;
        let own = *b;
        *b = (own & !mask) | (random[i] & mask);
        if bucket >= i * 8 {
            let bit = 0x80u8 >> same;
            *b = (*b & !bit) | (!own & bit);
        }
    }
    out
}
