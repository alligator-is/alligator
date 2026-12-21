//! Profil pq (SPEC 4.1): drei ML-KEM-768-Austausche in den HELLO-Payloads und neue
//! Transport-Schlüssel. Dazu der Cache geprüfter statischer Schlüssel.

use crate::hello::Hello;
use crate::identity::{Identity, PeerId, noise_hkdf, verify_static_key};
use crate::noise::{HandshakeConfig, Transport};
use ml_kem::{B32, Decapsulate, DecapsulationKey768, EncapsulationKey768, Key, KeyExport, Seed};
use std::collections::HashMap;
use std::sync::{LazyLock, Mutex};

/// Grenze des Caches statischer Schlüssel (SPEC 9.2).
pub const DEFAULT_KEY_CACHE_SIZE: usize = 10_000;
const PQ_LABEL: &[u8] = b"alligator-wire/2 pq";

/// Fehler im Ablauf des Profils pq.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum PqError {
    /// Ungültiger Schlüssel, Chiffretext oder unerwartetes Feld.
    Invalid,
    /// Der statische Schlüssel des Responders wurde abgerufen; neu verbinden.
    StaticKeyFetched,
    /// Der Responder kennt den statischen Schlüssel des Initiators nicht; mit
    /// static-ek-i neu verbinden.
    StaticKeyWanted,
}

struct KeyEntry {
    ek: Vec<u8>,
    used: u64,
    /// Eine Verbindung mit kem-ct-i kam zustande: der Peer kennt unseren Schlüssel.
    knows_us: bool,
}

struct KeyCacheInner {
    tick: u64,
    keys: HashMap<PeerId, KeyEntry>,
}

/// Statische Schlüssel nach Peer-ID; verdrängt wird der am längsten nicht benutzte.
pub struct KeyCache {
    max: usize,
    inner: Mutex<KeyCacheInner>,
}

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

/// Gilt für Verbindungen ohne eigenen Cache in der Konfiguration.
static DEFAULT_KEYS: LazyLock<KeyCache> = LazyLock::new(|| create_key_cache(0));

fn key_cache<'a>(cfg: &HandshakeConfig<'a>) -> &'a KeyCache {
    cfg.keys.unwrap_or(&DEFAULT_KEYS)
}

/// Der Cache, den Handshakes mit dieser Konfiguration benutzen.
pub fn key_cache_of<'a>(cfg: &HandshakeConfig<'a>) -> &'a KeyCache {
    key_cache(cfg)
}

/// Statischer Schlüssel eines Peers, ohne die Benutzung zu zählen (Auskunft, 14.4).
pub fn peek_static_key(c: &KeyCache, p: &PeerId) -> Option<Vec<u8>> {
    c.inner.lock().unwrap().keys.get(p).map(|e| e.ek.clone())
}

/// Entfernt den statischen Schlüssel eines Peers (Löschung, 14.4); `false`, wenn keiner da war.
pub fn forget_static_key(c: &KeyCache, p: &PeerId) -> bool {
    c.inner.lock().unwrap().keys.remove(p).is_some()
}

/// Gecachter statischer Schlüssel eines Peers.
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
    EncapsulationKey768::new(&arr).map_err(|_| PqError::Invalid) // Modulus-Prüfung (FIPS 203)
}

/// Prüft einen statischen Schlüssel gegen den Hash in der Peer-ID und gegen FIPS 203 und
/// legt ihn in den Cache.
pub fn store_static_key(c: &KeyCache, p: &PeerId, ek: &[u8]) -> Result<(), PqError> {
    verify_static_key(p, ek).map_err(|_| PqError::Invalid)?;
    encapsulation_key(ek)?;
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

/// Peer `p` kennt den eigenen statischen Schlüssel (oder nicht mehr); static-ek-i wird dann
/// nicht mitgesendet. Der Schlüssel von `p` muss im Cache sein.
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

/// Zufall für ML-KEM: aus `cfg.kem_random` (nur Testvektoren, der Reihe nach) oder vom System.
pub struct KemRandom<'a> {
    fixed: Option<&'a [u8]>,
    off: usize,
}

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

/// Encaps nach FIPS 203: m zufällig, dann Encaps_internal.
fn encapsulate(ek: &[u8], r: &mut KemRandom) -> Result<([u8; 32], Vec<u8>), PqError> {
    let key = encapsulation_key(ek)?;
    let m = B32::from(take::<32>(r)?);
    let (ct, ss) = key.encapsulate_deterministic(&m);
    Ok((ss.into(), ct.to_vec()))
}

fn decapsulate(dk: &DecapsulationKey768, ct: &[u8]) -> Result<[u8; 32], PqError> {
    dk.decapsulate_slice(ct)
        .map(Into::into)
        .map_err(|_| PqError::Invalid)
}

/// Zustand des Initiators zwischen HELLO_I und HELLO_R.
pub struct PqInitiator {
    dk: DecapsulationKey768,
    ss_r: Option<[u8; 32]>,
}

/// Setzt die ML-KEM-Felder in HELLO_I. `send_own` erzwingt static-ek-i.
pub fn pq_hello_i(
    cfg: &HandshakeConfig,
    id: &Identity,
    h: &mut Hello,
    r: &mut KemRandom,
    send_own: bool,
) -> Result<PqInitiator, PqError> {
    let dk = DecapsulationKey768::from_seed(Seed::from(take::<64>(r)?));
    h.kem = Some(dk.encapsulation_key().to_bytes().to_vec());
    let mut st = PqInitiator { dk, ss_r: None };
    let keys = key_cache(cfg);
    let remote = cfg.remote.ok_or(PqError::Invalid)?;
    if let Some(ek_r) = cached_static_key(keys, remote) {
        let (ss, ct) = encapsulate(&ek_r, r)?;
        st.ss_r = Some(ss);
        h.kem_static = Some(ct);
        // Ohne ek-r ist es nur ein Abruf; static-ek-i nützt dann nichts (SPEC 4.1).
        if send_own || !knows_us(keys, remote) {
            h.static_ek = id.mlkem.as_ref().map(|k| k.ek.clone());
        }
    }
    Ok(st)
}

/// Wertet HELLO_R aus und leitet die Transport-Schlüssel neu ab.
pub fn pq_finish_initiator(
    cfg: &HandshakeConfig,
    id: &Identity,
    st: PqInitiator,
    r: &Hello,
    t: &mut Transport,
) -> Result<(), PqError> {
    let keys = key_cache(cfg);
    let remote = cfg.remote.ok_or(PqError::Invalid)?;
    let Some(ss_r) = st.ss_r else {
        // Abruf: der Responder schickt seinen statischen Schlüssel und schließt.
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
    let ss_e = decapsulate(&st.dk, r.kem.as_deref().ok_or(PqError::Invalid)?)?;
    let own = id.mlkem.as_ref().ok_or(PqError::Invalid)?;
    let ss_i = decapsulate(&own.dk, ct_i)?;
    rekey(t, &ss_e, &ss_r, &ss_i);
    mark_key_known(keys, remote, true);
    Ok(())
}

/// Gemeinsame Geheimnisse des Responders; `None`: die Verbindung dient nur dem Abruf und
/// wird nach HELLO_R geschlossen.
pub type PqResponse = Option<([u8; 32], [u8; 32], [u8; 32])>;

/// Prüft die ML-KEM-Felder in HELLO_I und setzt sie in HELLO_R.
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
    let (ss_e, ct) = encapsulate(hi.kem.as_deref().ok_or(PqError::Invalid)?, r)?; // prüft kem-ek
    out.kem = Some(ct);
    let own = id.mlkem.as_ref().ok_or(PqError::Invalid)?;
    let Some(ct_r) = &hi.kem_static else {
        out.static_ek = Some(own.ek.clone()); // Abruf von static-ek-r
        return Ok(None);
    };
    let ss_r = decapsulate(&own.dk, ct_r)?;
    let Some(ek_i) = hi
        .static_ek
        .clone()
        .or_else(|| cached_static_key(keys, peer))
    else {
        return Ok(None); // kem-ct-i = null: der Initiator baut mit static-ek-i neu auf
    };
    let (ss_i, ct_i) = encapsulate(&ek_i, r)?;
    out.kem_static = Some(ct_i);
    Ok(Some((ss_e, ss_r, ss_i)))
}

/// `(k1', k2') = HKDF(h, "alligator-wire/2 pq" ‖ k1 ‖ k2 ‖ ss-e ‖ ss-r ‖ ss-i, 2)` (SPEC 4.1).
/// `t.k1`/`t.k2` sind danach die neuen Schlüssel; die Nonces stehen noch auf 0.
pub fn rekey(t: &mut Transport, ss_e: &[u8], ss_r: &[u8], ss_i: &[u8]) {
    let mut ikm = [PQ_LABEL, &t.k1, &t.k2, ss_e, ss_r, ss_i].concat();
    let out = noise_hkdf(&t.handshake_hash, &ikm, 2);
    ikm.fill(0);
    t.k1 = out[0];
    t.k2 = out[1];
    t.state.rekey_manually(Some(&t.k1), Some(&t.k2));
}
