//! Profile pq (SPEC 4.1): three ML-KEM-768 exchanges in the HELLO payloads and new
//! transport keys. Plus the cache of checked static keys.

use crate::hello::Hello;
use crate::identity::{Identity, PeerId, noise_hkdf, verify_static_key};
use crate::noise::{HandshakeConfig, Transport};
use crate::wipe::wipe;
use ml_kem::{B32, Decapsulate, DecapsulationKey768, EncapsulationKey768, Key, KeyExport, Seed};
use std::collections::HashMap;
use std::sync::{LazyLock, Mutex};

/// Limit of the static key cache (SPEC 9.2).
pub const DEFAULT_KEY_CACHE_SIZE: usize = 10_000;
const PQ_LABEL: &[u8] = b"alligator/2 pq";

/// Errors in the flow of profile pq.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum PqError {
    /// Invalid key, ciphertext or unexpected field.
    Invalid,
    /// The responder's static key was fetched; reconnect.
    StaticKeyFetched,
    /// The responder does not know the initiator's static key; reconnect
    /// with static-ek-i.
    StaticKeyWanted,
    /// A static key that does not fit the hash in the peer ID.
    StaticKeyHash,
}

struct KeyEntry {
    ek: Vec<u8>,
    used: u64,
    /// A connection with kem-ct-i was established: the peer knows our key.
    knows_us: bool,
}

struct KeyCacheInner {
    tick: u64,
    keys: HashMap<PeerId, KeyEntry>,
}

/// Static keys by peer ID; the least recently used one is evicted.
pub struct KeyCache {
    max: usize,
    inner: Mutex<KeyCacheInner>,
}

/// Creates an empty cache for at most `max` keys; 0 means [`DEFAULT_KEY_CACHE_SIZE`].
pub fn create_key_cache(max: usize) -> KeyCache {
    KeyCache {
        max: if max == 0 {
            DEFAULT_KEY_CACHE_SIZE
        } else {
            max
        },
        inner: Mutex::new(KeyCacheInner {
            tick: 0,
            keys: HashMap::new(),
        }),
    }
}

/// Applies to connections without their own cache in the configuration.
static DEFAULT_KEYS: LazyLock<KeyCache> = LazyLock::new(|| create_key_cache(0));

/// The cache of all connections without their own one in the configuration. A program that ends
/// after each call can fill it with keys it remembers, which saves the fetch (SPEC 4.1).
pub fn default_key_cache() -> &'static KeyCache {
    &DEFAULT_KEYS
}

fn key_cache<'a>(cfg: &HandshakeConfig<'a>) -> &'a KeyCache {
    cfg.keys.unwrap_or(&DEFAULT_KEYS)
}

/// The cache that handshakes with this configuration use.
pub fn key_cache_of<'a>(cfg: &HandshakeConfig<'a>) -> &'a KeyCache {
    key_cache(cfg)
}

/// Static key of a peer, without counting the use (data access, 13.4).
pub fn peek_static_key(c: &KeyCache, p: &PeerId) -> Option<Vec<u8>> {
    c.inner.lock().unwrap().keys.get(p).map(|e| e.ek.clone())
}

/// Removes the static key of a peer (erasure, 13.4); `false` if there was none.
pub fn forget_static_key(c: &KeyCache, p: &PeerId) -> bool {
    c.inner.lock().unwrap().keys.remove(p).is_some()
}

/// Cached static key of a peer.
pub fn cached_static_key(c: &KeyCache, p: &PeerId) -> Option<Vec<u8>> {
    let mut g = c.inner.lock().unwrap();
    g.tick += 1;
    let tick = g.tick;
    g.keys.get_mut(p).map(|e| {
        e.used = tick;
        e.ek.clone()
    })
}

fn encapsulation_key(ek: &[u8]) -> Result<EncapsulationKey768, PqError> {
    let arr = Key::<EncapsulationKey768>::try_from(ek).map_err(|_| PqError::Invalid)?;
    EncapsulationKey768::new(&arr).map_err(|_| PqError::Invalid) // modulus check (FIPS 203)
}

/// Checks a static key against the hash in the peer ID and against FIPS 203 and
/// puts it into the cache.
pub fn store_static_key(c: &KeyCache, p: &PeerId, ek: &[u8]) -> Result<(), PqError> {
    verify_static_key(p, ek).map_err(|_| PqError::StaticKeyHash)?;
    encapsulation_key(ek).map_err(|_| PqError::StaticKeyHash)?;
    let mut g = c.inner.lock().unwrap();
    g.tick += 1;
    let tick = g.tick;
    if let Some(e) = g.keys.get_mut(p) {
        e.used = tick;
        return Ok(());
    }
    if g.keys.len() >= c.max {
        let oldest = g
            .keys
            .iter()
            .min_by_key(|(_, e)| e.used)
            .map(|(k, _)| k.clone());
        if let Some(k) = oldest {
            g.keys.remove(&k);
        }
    }
    g.keys.insert(
        p.clone(),
        KeyEntry {
            ek: ek.to_vec(),
            used: tick,
            knows_us: false,
        },
    );
    Ok(())
}

/// Peer `p` knows the own static key (or no longer does); static-ek-i is then
/// not sent along. The key of `p` must be in the cache.
pub fn mark_key_known(c: &KeyCache, p: &PeerId, known: bool) {
    if let Some(e) = c.inner.lock().unwrap().keys.get_mut(p) {
        e.knows_us = known;
    }
}

fn knows_us(c: &KeyCache, p: &PeerId) -> bool {
    c.inner
        .lock()
        .unwrap()
        .keys
        .get(p)
        .is_some_and(|e| e.knows_us)
}

/// Randomness for ML-KEM: from `cfg.kem_random` (test vectors only, in order) or from the system.
pub struct KemRandom<'a> {
    fixed: Option<&'a [u8]>,
    off: usize,
}

/// The randomness source for one handshake: the fixed bytes from `cfg.kem_random` if set,
/// otherwise the system.
pub fn kem_random<'a>(cfg: &HandshakeConfig<'a>) -> KemRandom<'a> {
    KemRandom {
        fixed: cfg.kem_random,
        off: 0,
    }
}

fn take<const N: usize>(r: &mut KemRandom) -> Result<[u8; N], PqError> {
    let mut b = [0u8; N];
    match r.fixed {
        Some(f) => {
            let s = f.get(r.off..r.off + N).ok_or(PqError::Invalid)?;
            b.copy_from_slice(s);
            r.off += N;
        }
        None => getrandom::fill(&mut b).map_err(|_| PqError::Invalid)?,
    }
    Ok(b)
}

/// Encaps per FIPS 203: m random, then Encaps_internal.
fn encapsulate(ek: &[u8], r: &mut KemRandom) -> Result<([u8; 32], Vec<u8>), PqError> {
    let key = encapsulation_key(ek)?;
    let mut m = B32::from(take::<32>(r)?);
    let (ct, ss) = key.encapsulate_deterministic(&m);
    wipe(&mut m); // whoever has it can compute the secret
    Ok((ss.into(), ct.to_vec()))
}

fn decapsulate(dk: &DecapsulationKey768, ct: &[u8]) -> Result<[u8; 32], PqError> {
    dk.decapsulate_slice(ct)
        .map(Into::into)
        .map_err(|_| PqError::Invalid)
}

/// State of the initiator between HELLO_I and HELLO_R. In the end its secrets are overwritten (SPEC 4),
/// `dk` by the library.
pub struct PqInitiator {
    dk: DecapsulationKey768,
    ss_r: Option<[u8; 32]>,
}

impl Drop for PqInitiator {
    fn drop(&mut self) {
        if let Some(ss) = &mut self.ss_r {
            wipe(ss);
        }
    }
}

/// Sets the ML-KEM fields in HELLO_I. `send_own` forces static-ek-i.
pub fn pq_hello_i(
    cfg: &HandshakeConfig,
    id: &Identity,
    h: &mut Hello,
    r: &mut KemRandom,
    send_own: bool,
) -> Result<PqInitiator, PqError> {
    let mut seed = take::<64>(r)?;
    let dk = DecapsulationKey768::from_seed(Seed::from(seed));
    wipe(&mut seed);
    h.kem = Some(dk.encapsulation_key().to_bytes().to_vec());
    let mut st = PqInitiator { dk, ss_r: None };
    let keys = key_cache(cfg);
    let remote = cfg.remote.ok_or(PqError::Invalid)?;
    if let Some(ek_r) = cached_static_key(keys, remote) {
        let (ss, ct) = encapsulate(&ek_r, r)?;
        st.ss_r = Some(ss);
        h.kem_static = Some(ct);
        // Without ek-r it is only a fetch; static-ek-i is of no use then (SPEC 4.1).
        if send_own || !knows_us(keys, remote) {
            h.static_ek = id.mlkem.as_ref().map(|k| k.ek.clone());
        }
    }
    Ok(st)
}

/// Evaluates HELLO_R and derives the transport keys anew.
pub fn pq_finish_initiator(
    cfg: &HandshakeConfig,
    id: &Identity,
    st: PqInitiator,
    r: &Hello,
    t: &mut Transport,
) -> Result<(), PqError> {
    let keys = key_cache(cfg);
    let remote = cfg.remote.ok_or(PqError::Invalid)?;
    let Some(mut ss_r) = st.ss_r else {
        // Fetch: the responder sends its static key and closes.
        let ek = r.static_ek.as_ref().ok_or(PqError::Invalid)?;
        store_static_key(keys, remote, ek)?;
        return Err(PqError::StaticKeyFetched);
    };
    if r.static_ek.is_some() {
        return Err(PqError::Invalid);
    }
    let Some(ct_i) = &r.kem_static else {
        mark_key_known(keys, remote, false);
        return Err(PqError::StaticKeyWanted);
    };
    let mut ss_e = decapsulate(&st.dk, r.kem.as_deref().ok_or(PqError::Invalid)?)?;
    let own = id.mlkem.as_ref().ok_or(PqError::Invalid)?;
    let mut ss_i = decapsulate(&own.dk, ct_i)?;
    rekey(t, &mut ss_e, &mut ss_r, &mut ss_i);
    mark_key_known(keys, remote, true);
    Ok(())
}

/// Shared secrets of the responder; `None`: the connection only serves the fetch and
/// is closed after HELLO_R.
pub type PqResponse = Option<([u8; 32], [u8; 32], [u8; 32])>;

/// Checks the ML-KEM fields in HELLO_I and sets them in HELLO_R.
pub fn pq_hello_r(
    cfg: &HandshakeConfig,
    id: &Identity,
    hi: &Hello,
    out: &mut Hello,
    r: &mut KemRandom,
) -> Result<PqResponse, PqError> {
    let keys = key_cache(cfg);
    let peer = hi.peer_id.as_ref().ok_or(PqError::Invalid)?;
    if let Some(ek) = &hi.static_ek {
        store_static_key(keys, peer, ek)?;
    }
    let (ss_e, ct) = encapsulate(hi.kem.as_deref().ok_or(PqError::Invalid)?, r)?; // checks kem-ek
    out.kem = Some(ct);
    let own = id.mlkem.as_ref().ok_or(PqError::Invalid)?;
    let Some(ct_r) = &hi.kem_static else {
        out.static_ek = Some(own.ek.clone()); // fetch of static-ek-r
        return Ok(None);
    };
    let ss_r = decapsulate(&own.dk, ct_r)?;
    let Some(ek_i) = hi
        .static_ek
        .clone()
        .or_else(|| cached_static_key(keys, peer))
    else {
        return Ok(None); // kem-ct-i = null: the initiator reconnects with static-ek-i
    };
    let (ss_i, ct_i) = encapsulate(&ek_i, r)?;
    out.kem_static = Some(ct_i);
    Ok(Some((ss_e, ss_r, ss_i)))
}

/// `(k1', k2') = HKDF(h, "alligator/2 pq" ‖ k1 ‖ k2 ‖ ss-e ‖ ss-r ‖ ss-i, 2)` (SPEC 4.1).
/// `t.k1`/`t.k2` are the new keys afterwards; the nonces are still at 0. The three secrets are
/// overwritten (SPEC 4).
pub fn rekey(t: &mut Transport, ss_e: &mut [u8], ss_r: &mut [u8], ss_i: &mut [u8]) {
    let mut ikm = [PQ_LABEL, &t.k1[..], &t.k2[..], ss_e, ss_r, ss_i].concat();
    let mut out = noise_hkdf(&t.handshake_hash, &ikm, 2);
    *t.k1 = out[0];
    *t.k2 = out[1];
    t.state.rekey_manually(Some(&t.k1), Some(&t.k2));
    for x in [&mut ikm[..], ss_e, ss_r, ss_i] {
        wipe(x);
    }
    out.iter_mut().for_each(|k| wipe(k));
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::identity::{Profile, create_identity};
    use crate::noise::{
        create_initiator, create_responder, finish_handshake, read_handshake, write_handshake,
    };
    use std::mem::ManuallyDrop;

    #[test]
    fn the_shared_secrets_are_overwritten() {
        let (own, other) = ([1; 32], [2; 32]);
        let server = create_identity(&other, Profile::Pq).unwrap();
        let cfg = |seed, remote| HandshakeConfig {
            profile: Profile::Pq,
            app_key: "test",
            net: None,
            seed,
            remote,
            ephemeral: None,
            keys: None,
            kem_random: None,
        };
        let mut hi = create_initiator(&cfg(&own, Some(&server.peer_id))).unwrap();
        let mut hr = create_responder(&cfg(&other, None)).unwrap();
        let m1 = write_handshake(&mut hi, &[]).unwrap();
        read_handshake(&mut hr, &m1).unwrap();
        let m2 = write_handshake(&mut hr, &[]).unwrap();
        read_handshake(&mut hi, &m2).unwrap();

        let mut keys = Vec::new();
        for hs in [hi, hr] {
            let mut t = finish_handshake(hs).unwrap();
            let before = t.k1.clone();
            let (mut e, mut r, mut i) = ([3; 32], [4; 32], [5; 32]);
            rekey(&mut t, &mut e, &mut r, &mut i);
            assert_eq!([e, r, i], [[0; 32]; 3]);
            assert_ne!(t.k1, before);
            keys.push((t.k1.clone(), t.k2.clone()));
        }
        assert_eq!(keys[0], keys[1]);
    }

    #[test]
    fn the_state_of_the_initiator_is_overwritten() {
        let mut st = ManuallyDrop::new(PqInitiator {
            dk: DecapsulationKey768::from_seed(Seed::from([9; 64])),
            ss_r: Some([7; 32]),
        });
        // SAFETY: dropped once; of `ss_r` only bytes are read afterwards, `dk` is not touched.
        unsafe { ManuallyDrop::drop(&mut st) };
        assert_eq!(st.ss_r, Some([0; 32]));
    }
}
