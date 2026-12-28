//! Noise IK (SPEC 4) with `snow`: `Noise_IK_25519_ChaChaPoly_BLAKE2s`. Own X25519 in the
//! resolver, because `snow` does not reject an all-zero DH result (SPEC 4 requires
//! aborting).

use crate::identity::{PeerId, Profile, blake2s, noise_hkdf, peer_id_x25519, x25519_private};
use crate::pq::KeyCache;
use crate::renewals::KeysNow;
use crate::wipe::wipe;
use chacha20poly1305::aead::{Aead, Payload};
use chacha20poly1305::{ChaCha20Poly1305, KeyInit};
use curve25519_dalek::montgomery::MontgomeryPoint;
use snow::params::{CipherChoice, DHChoice, HashChoice};
use snow::resolvers::{CryptoResolver, DefaultResolver};
use snow::types::{Cipher, Dh, Hash, Random};
use snow::{Builder, HandshakeState, TransportState};
use std::sync::Arc;

/// The Noise protocol name, the same in both profiles (SPEC 4).
pub const NOISE_PROTOCOL: &str = "Noise_IK_25519_ChaChaPoly_BLAKE2s";
const MAX_MESSAGE: usize = 65535;

/// Any failure of the handshake; the reasons are not distinguished (SPEC 4).
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub struct HandshakeError;

impl std::fmt::Display for HandshakeError {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.write_str("handshake failed")
    }
}

impl std::error::Error for HandshakeError {}

/// The keys of a network whose `appKey` can be renewed (2.6): which apply now, and who is
/// excluded.
#[derive(Clone)]
pub struct NetworkKeys {
    pub now: Arc<dyn Fn() -> KeysNow + Send + Sync>,
    pub excluded: Arc<dyn Fn(&PeerId) -> bool + Send + Sync>,
    /// Bits of the own HELLO about them (4), asked for each connection.
    pub features: Arc<dyn Fn() -> u64 + Send + Sync>,
}

/// One side of the handshake.
#[derive(Clone, Copy)]
pub struct HandshakeConfig<'a> {
    pub profile: Profile,
    pub app_key: &'a str,
    /// Of a node: the keys that apply at the moment (2.6). Then `app_key` counts only for a single
    /// handshake. `None`: only `app_key`.
    pub net: Option<&'a NetworkKeys>,
    /// Seed of the own identity; the static X25519 key is derived from it.
    pub seed: &'a [u8; 32],
    /// Initiator only: peer ID of the target.
    pub remote: Option<&'a PeerId>,
    /// Test vectors only: fixed private ephemeral key.
    pub ephemeral: Option<&'a [u8]>,
    /// Profile pq only: cache of static ML-KEM keys; `None` = shared cache of the process.
    pub keys: Option<&'a KeyCache>,
    /// Test vectors only: randomness for ML-KEM (64 bytes KeyGen, 32 bytes per Encaps, in the
    /// order of the flow).
    pub kem_random: Option<&'a [u8]>,
}

/// Raw keys instead of seed and peer ID; for tests with third-party vectors (cacophony).
pub struct RawHandshakeConfig<'a> {
    pub initiator: bool,
    pub prologue: &'a [u8],
    pub static_secret: &'a [u8],
    pub remote_static: Option<&'a [u8]>,
    pub ephemeral: Option<&'a [u8]>,
}

/// A running handshake. After an error while writing or reading a message it is over: its state is
/// gone, and nothing goes on with it (SPEC 4, PLANUNG HS4).
#[derive(Debug)]
pub struct Handshake(Option<HandshakeState>);

/// Keys after the handshake. They are overwritten when it is dropped, or already by [`end_transport`].
pub struct Transport {
    pub state: TransportState,
    pub handshake_hash: Vec<u8>,
    /// Noise Split: `k1` Initiator → Responder, `k2` Responder → Initiator. In a box, so that moving
    /// them leaves no copy behind.
    pub k1: Box<[u8; 32]>,
    pub k2: Box<[u8; 32]>,
    over: bool,
}

impl Drop for Transport {
    fn drop(&mut self) {
        end_transport(self);
    }
}

/// The connection has ended: overwrites its keys (SPEC 5.1). Nothing can be encrypted or decrypted any
/// more, above all not with a key of zeros.
pub fn end_transport(t: &mut Transport) {
    t.over = true;
    wipe(&mut t.k1[..]);
    wipe(&mut t.k2[..]);
    t.state.rekey_manually(Some(&t.k1), Some(&t.k2));
}

/// `"alligator/2" ‖ 0x00 ‖ UTF-8(profile) ‖ 0x00 ‖ UTF-8(appKey)`.
pub fn prologue(profile: Profile, app_key: &str) -> Vec<u8> {
    let name = match profile {
        Profile::Pq => "pq",
        Profile::Classic => "classic",
    };
    [
        b"alligator/2".as_slice(),
        &[0],
        name.as_bytes(),
        &[0],
        app_key.as_bytes(),
    ]
    .concat()
}

/// Starts a handshake as initiator; the target is determined by its peer ID.
pub fn create_initiator(c: &HandshakeConfig) -> Result<Handshake, HandshakeError> {
    let rs = peer_id_x25519(c.remote.ok_or(HandshakeError)?).ok_or(HandshakeError)?;
    create(c, true, Some(&rs))
}

/// Starts a handshake as responder; the initiator's static key arrives in its first
/// message.
pub fn create_responder(c: &HandshakeConfig) -> Result<Handshake, HandshakeError> {
    create(c, false, None)
}

fn create(
    c: &HandshakeConfig,
    initiator: bool,
    rs: Option<&[u8]>,
) -> Result<Handshake, HandshakeError> {
    let p = prologue(c.profile, c.app_key);
    let s = x25519_private(c.seed);
    create_handshake_raw(&RawHandshakeConfig {
        initiator,
        prologue: &p,
        static_secret: &s,
        remote_static: rs,
        ephemeral: c.ephemeral,
    })
}

/// Starts a handshake from raw keys and prologue; the initiator needs `remote_static`.
pub fn create_handshake_raw(r: &RawHandshakeConfig) -> Result<Handshake, HandshakeError> {
    let params = NOISE_PROTOCOL.parse().map_err(|_| HandshakeError)?;
    let mut b = Builder::with_resolver(params, Box::new(CheckedResolver))
        .local_private_key(r.static_secret)
        .map_err(|_| HandshakeError)?
        .prologue(r.prologue)
        .map_err(|_| HandshakeError)?;
    if let Some(e) = r.ephemeral {
        b = b.fixed_ephemeral_key_for_testing_only(e);
    }
    let state = if r.initiator {
        b.remote_public_key(r.remote_static.ok_or(HandshakeError)?)
            .map_err(|_| HandshakeError)?
            .build_initiator()
    } else {
        b.build_responder()
    };
    Ok(Handshake(Some(state.map_err(|_| HandshakeError)?)))
}

/// One message of the handshake. `snow` puts its state back after an error, so that one could go on;
/// here it is taken out before and only comes back if all went well.
fn next_message(
    hs: &mut Handshake,
    message: impl FnOnce(&mut HandshakeState, &mut [u8]) -> Result<usize, snow::Error>,
) -> Result<Vec<u8>, HandshakeError> {
    let mut state = hs.0.take().ok_or(HandshakeError)?;
    let mut buf = vec![0u8; MAX_MESSAGE];
    let n = message(&mut state, &mut buf).map_err(|_| HandshakeError)?;
    hs.0 = Some(state);
    buf.truncate(n);
    Ok(buf)
}

/// Writes the next handshake message.
pub fn write_handshake(hs: &mut Handshake, payload: &[u8]) -> Result<Vec<u8>, HandshakeError> {
    next_message(hs, |state, buf| state.write_message(payload, buf))
}

/// Reads the next handshake message and returns the payload.
pub fn read_handshake(hs: &mut Handshake, msg: &[u8]) -> Result<Vec<u8>, HandshakeError> {
    next_message(hs, |state, buf| state.read_message(msg, buf))
}

/// Static key of the other side; the responder knows it from message 1 on.
pub fn remote_static(hs: &Handshake) -> Option<&[u8]> {
    hs.0.as_ref()?.get_remote_static()
}

/// Reads message 1 as responder of a network with several keys (2.6): the first of `app_keys` that
/// fits, which it returns too. If none fits, it fails like any wrong key.
pub fn read_first_message(
    c: &HandshakeConfig,
    app_keys: &[String],
    msg: &[u8],
) -> Result<(Handshake, Vec<u8>, String), HandshakeError> {
    let app_key = match app_keys {
        [one] => one,
        _ => fitting_key(c, app_keys, msg).ok_or(HandshakeError)?,
    };
    let mut hs = create_responder(&HandshakeConfig { app_key, ..*c })?;
    let payload = read_handshake(&mut hs, msg)?;
    Ok((hs, payload, app_key.clone()))
}

/// Ephemeral key, encrypted static key and the tag of an empty payload.
const FIRST_MESSAGE_MIN: usize = 32 + 48 + 16;

/// The `appKey` of message 1. It goes only into the hash (Noise 5.2, 7.5: tokens `e` and `es`, then
/// the encrypted static key) and not into the key of the message, so a further one costs three
/// hashes and a check of 48 bytes, no DH. `snow` does not show its state, therefore this part is
/// computed here; it then reads the message again with the key that fits.
fn fitting_key<'a>(c: &HandshakeConfig, app_keys: &'a [String], msg: &[u8]) -> Option<&'a String> {
    if msg.len() < FIRST_MESSAGE_MIN {
        return None;
    }
    let (re, sealed) = (&msg[..32], &msg[32..80]);
    let mut own = CheckedX25519::default();
    own.set(&x25519_private(c.seed));
    let mut es = [0u8; 32];
    own.dh(re, &mut es).ok()?;
    let h0 = blake2s(NOISE_PROTOCOL.as_bytes()); // longer than 32 bytes, so its hash
    let aead = ChaCha20Poly1305::new(&noise_hkdf(&h0, &es, 2)[1].into());
    wipe(&mut es);
    app_keys.iter().find(|key| {
        let mix = |h: [u8; 32], data: &[u8]| blake2s(&[&h[..], data].concat());
        let h = mix(mix(mix(h0, &prologue(c.profile, key)), own.pubkey()), re);
        let sealed = Payload {
            msg: sealed,
            aad: &h,
        };
        aead.decrypt(&[0u8; 12].into(), sealed).is_ok()
    })
}

/// Finishes the handshake after the last message.
pub fn finish_handshake(hs: Handshake) -> Result<Transport, HandshakeError> {
    let mut hs = hs.0.ok_or(HandshakeError)?;
    if !hs.is_handshake_finished() {
        return Err(HandshakeError);
    }
    let handshake_hash = hs.get_handshake_hash().to_vec();
    let (mut k1, mut k2) = hs.dangerously_get_raw_split();
    let keys = (Box::new(k1), Box::new(k2));
    wipe(&mut k1);
    wipe(&mut k2);
    let state = hs.into_transport_mode().map_err(|_| HandshakeError)?;
    Ok(Transport {
        state,
        handshake_hash,
        k1: keys.0,
        k2: keys.1,
        over: false,
    })
}

/// Encrypts a transport message.
pub fn encrypt(t: &mut Transport, plaintext: &[u8]) -> Result<Vec<u8>, HandshakeError> {
    if t.over {
        return Err(HandshakeError);
    }
    let mut buf = vec![0u8; plaintext.len() + 16];
    let n = t
        .state
        .write_message(plaintext, &mut buf)
        .map_err(|_| HandshakeError)?;
    buf.truncate(n);
    Ok(buf)
}

/// Decrypts a transport message.
pub fn decrypt(t: &mut Transport, ciphertext: &[u8]) -> Result<Vec<u8>, HandshakeError> {
    if t.over {
        return Err(HandshakeError);
    }
    let mut buf = vec![0u8; ciphertext.len()];
    let n = t
        .state
        .read_message(ciphertext, &mut buf)
        .map_err(|_| HandshakeError)?;
    buf.truncate(n);
    Ok(buf)
}

/// Resolver of `snow` with own X25519, otherwise like `DefaultResolver`.
struct CheckedResolver;

impl CryptoResolver for CheckedResolver {
    fn resolve_rng(&self) -> Option<Box<dyn Random>> {
        DefaultResolver.resolve_rng()
    }
    fn resolve_dh(&self, choice: &DHChoice) -> Option<Box<dyn Dh>> {
        match choice {
            DHChoice::Curve25519 => Some(Box::new(CheckedX25519::default())),
            _ => None,
        }
    }
    fn resolve_hash(&self, choice: &HashChoice) -> Option<Box<dyn Hash>> {
        DefaultResolver.resolve_hash(choice)
    }
    fn resolve_cipher(&self, choice: &CipherChoice) -> Option<Box<dyn Cipher>> {
        DefaultResolver.resolve_cipher(choice)
    }
}

/// X25519 that reports an all-zero result as an error. The private key is overwritten in the end, the
/// one-time key therefore after the last message of the handshake (SPEC 4). `snow` keeps its chaining
/// key to itself; in profile pq it is not enough for the keys (4.1).
#[derive(Default)]
struct CheckedX25519 {
    privkey: [u8; 32],
    pubkey: [u8; 32],
}

impl Drop for CheckedX25519 {
    fn drop(&mut self) {
        wipe(&mut self.privkey);
    }
}

impl Dh for CheckedX25519 {
    fn name(&self) -> &'static str {
        "25519"
    }
    fn pub_len(&self) -> usize {
        32
    }
    fn priv_len(&self) -> usize {
        32
    }
    fn set(&mut self, privkey: &[u8]) {
        self.privkey.copy_from_slice(&privkey[..32]);
        self.pubkey = MontgomeryPoint::mul_base_clamped(self.privkey).to_bytes();
    }
    fn generate(&mut self, rng: &mut dyn Random) -> Result<(), snow::Error> {
        let mut k = [0u8; 32];
        rng.try_fill_bytes(&mut k)?;
        self.set(&k);
        wipe(&mut k);
        Ok(())
    }
    fn pubkey(&self) -> &[u8] {
        &self.pubkey
    }
    fn privkey(&self) -> &[u8] {
        &self.privkey
    }
    fn dh(&self, pubkey: &[u8], out: &mut [u8]) -> Result<(), snow::Error> {
        let p: [u8; 32] = pubkey
            .get(..32)
            .and_then(|s| s.try_into().ok())
            .ok_or(snow::Error::Dh)?;
        let mut r = MontgomeryPoint(p).mul_clamped(self.privkey).to_bytes();
        if r.iter().fold(0u8, |a, b| a | b) == 0 {
            return Err(snow::Error::Dh);
        }
        out[..32].copy_from_slice(&r);
        wipe(&mut r);
        Ok(())
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::identity::create_identity;
    use std::mem::ManuallyDrop;

    #[test]
    fn the_keys_of_a_connection_that_has_ended_are_overwritten() {
        let server = create_identity(&[2; 32], Profile::Classic).unwrap();
        let cfg = |seed, remote| HandshakeConfig {
            profile: Profile::Classic,
            app_key: "test",
            net: None,
            seed,
            remote,
            ephemeral: None,
            keys: None,
            kem_random: None,
        };
        let mut hi = create_initiator(&cfg(&[1; 32], Some(&server.peer_id))).unwrap();
        let mut hr = create_responder(&cfg(&[2; 32], None)).unwrap();
        let m1 = write_handshake(&mut hi, &[]).unwrap();
        read_handshake(&mut hr, &m1).unwrap();
        let m2 = write_handshake(&mut hr, &[]).unwrap();
        read_handshake(&mut hi, &m2).unwrap();
        let mut i = finish_handshake(hi).unwrap();
        let mut r = finish_handshake(hr).unwrap();
        let ct = encrypt(&mut r, b"hi").unwrap();

        end_transport(&mut i);
        assert_eq!((*i.k1, *i.k2), ([0; 32], [0; 32]));
        assert!(encrypt(&mut i, b"hi").is_err(), "with a key of zeros");
        assert!(decrypt(&mut i, &ct).is_err());
        // what snow holds is overwritten, too: it would work with a key of zeros
        i.over = false;
        let zeros = ChaCha20Poly1305::new(&[0; 32].into());
        let sealed = encrypt(&mut i, b"hi").unwrap();
        assert!(zeros.decrypt(&[0; 12].into(), &sealed[..]).is_ok());
    }

    #[test]
    fn the_private_key_is_overwritten_in_the_end() {
        let mut own = ManuallyDrop::new(CheckedX25519::default());
        own.set(&[7; 32]);
        assert_eq!(own.privkey, [7; 32]);
        // SAFETY: dropped once; it consists only of bytes, which can still be read.
        unsafe { ManuallyDrop::drop(&mut own) };
        assert_eq!(own.privkey, [0; 32]);
    }
}
