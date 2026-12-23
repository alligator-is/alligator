//! Order and end of a search in the DHT (SPEC 2.4, PLANUNG DH16) as functions without network,
//! clock and randomness: they keep the list of the servers a search knows and say whom to ask
//! next. Sending and deadlines belong to the caller (`dht_lookup`).
//!
//! - In play are always the `DHT_SEARCH_WIDTH` nearest servers that have not failed. Those not
//!   asked yet are asked, nearest first, with at most `DHT_ALPHA` open requests.
//! - The search ends when all servers in play have answered: nobody has named a nearer one.
//! - Each server is asked at most once, under the address the search heard first.
//!
//! Same as `js/src/dht-search.ts` and `go/dht_search.go`, checked with vectors/dht-search.json.

use crate::dht_table::{DhtNode, dht_compare_distance};

/// Open requests of one search (α).
pub const DHT_ALPHA: usize = 3;
/// A search looks for this many nearest servers; so many store an entry too.
pub const DHT_SEARCH_WIDTH: usize = 8;
/// Requests of one search at most, against servers that always name nearer ones.
pub const DHT_SEARCH_REQUESTS: usize = 100;

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
enum State {
    New,
    Asked,
    Answered,
    Failed,
}

/// A search: its target, the own node ID, and the known servers, nearest first.
#[derive(Clone, Debug)]
pub struct DhtSearch {
    pub target: Vec<u8>,
    pub self_id: Vec<u8>,
    servers: Vec<(DhtNode, State)>,
    requests: usize,
}

/// Starts a search with contacts from the table.
pub fn create_dht_search(target: &[u8], self_id: &[u8], start: Vec<DhtNode>) -> DhtSearch {
    let mut s = DhtSearch {
        target: target.to_vec(),
        self_id: self_id.to_vec(),
        servers: Vec::new(),
        requests: 0,
    };
    add(&mut s, start);
    s
}

/// Takes named servers into the list, without the node itself and those already known.
fn add(s: &mut DhtSearch, nodes: Vec<DhtNode>) {
    for n in nodes {
        if n.id == s.self_id || s.servers.iter().any(|(x, _)| x.id == n.id) {
            continue;
        }
        let nearer = |x: &DhtNode| dht_compare_distance(&s.target, &n.id, &x.id).is_lt();
        let at = s.servers.iter().position(|(x, _)| nearer(x));
        s.servers
            .insert(at.unwrap_or(s.servers.len()), (n, State::New));
    }
}

/// The nearest servers that have not failed.
fn in_play(s: &mut DhtSearch) -> impl Iterator<Item = &mut (DhtNode, State)> {
    let alive = s.servers.iter_mut().filter(|x| x.1 != State::Failed);
    alive.take(DHT_SEARCH_WIDTH)
}

fn open_requests(s: &DhtSearch) -> usize {
    s.servers.iter().filter(|x| x.1 == State::Asked).count()
}

/// Whom to ask now; they count as asked from here on.
pub fn dht_search_next(s: &mut DhtSearch) -> Vec<DhtNode> {
    let free = DHT_ALPHA.saturating_sub(open_requests(s));
    let free = free.min(DHT_SEARCH_REQUESTS - s.requests);
    let mut out = Vec::new();
    for x in in_play(s).filter(|x| x.1 == State::New).take(free) {
        x.1 = State::Asked;
        out.push(x.0.clone());
    }
    s.requests += out.len();
    out
}

fn asked<'a>(s: &'a mut DhtSearch, id: &[u8]) -> Option<&'a mut State> {
    let mut all = s.servers.iter_mut();
    let x = all.find(|x| x.0.id == id && x.1 == State::Asked)?;
    Some(&mut x.1)
}

/// A server that was asked has answered and named others.
pub fn dht_search_answered(s: &mut DhtSearch, id: &[u8], named: Vec<DhtNode>) {
    if let Some(state) = asked(s, id) {
        *state = State::Answered;
        add(s, named);
    }
}

/// A server that was asked has not answered, or not validly.
pub fn dht_search_failed(s: &mut DhtSearch, id: &[u8]) {
    if let Some(state) = asked(s, id) {
        *state = State::Failed;
    }
}

/// Is the search over? An open request to a server that is no longer in play does not count.
pub fn dht_search_done(s: &mut DhtSearch) -> bool {
    in_play(s).all(|x| x.1 == State::Answered)
        || (s.requests >= DHT_SEARCH_REQUESTS && open_requests(s) == 0)
}

/// The nearest servers that have answered, nearest first.
pub fn dht_search_found(s: &DhtSearch) -> Vec<DhtNode> {
    let answered = s.servers.iter().filter(|x| x.1 == State::Answered);
    let nodes = answered.map(|x| x.0.clone());
    nodes.take(DHT_SEARCH_WIDTH).collect()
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
