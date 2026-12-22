//! Noise IK (SPEC 4) with `snow`: `Noise_IK_25519_ChaChaPoly_BLAKE2s`. Own X25519 in the
//! resolver, because `snow` does not reject an all-zero DH result (SPEC 4 requires
//! aborting).

use crate::identity::{PeerId, Profile, peer_id_x25519, x25519_private};
use crate::pq::KeyCache;
use curve25519_dalek::montgomery::MontgomeryPoint;
use snow::params::{CipherChoice, DHChoice, HashChoice};
use snow::resolvers::{CryptoResolver, DefaultResolver};
use snow::types::{Cipher, Dh, Hash, Random};
use snow::{Builder, HandshakeState, TransportState};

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

/// One side of the handshake.
#[derive(Clone, Copy)]
pub struct HandshakeConfig<'a> {
    pub profile: Profile,
    pub app_key: &'a str,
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

/// Keys after the handshake.
pub struct Transport {
    pub state: TransportState,
    pub handshake_hash: Vec<u8>,
    /// Noise Split: `k1` Initiator → Responder, `k2` Responder → Initiator.
    pub k1: [u8; 32],
    pub k2: [u8; 32],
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
pub fn create_initiator(c: &HandshakeConfig) -> Result<HandshakeState, HandshakeError> {
    let rs = peer_id_x25519(c.remote.ok_or(HandshakeError)?).ok_or(HandshakeError)?;
    create(c, true, Some(&rs))
}

/// Starts a handshake as responder; the initiator's static key arrives in its first
/// message.
pub fn create_responder(c: &HandshakeConfig) -> Result<HandshakeState, HandshakeError> {
    create(c, false, None)
}

fn create(
    c: &HandshakeConfig,
    initiator: bool,
    rs: Option<&[u8]>,
) -> Result<HandshakeState, HandshakeError> {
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
pub fn create_handshake_raw(r: &RawHandshakeConfig) -> Result<HandshakeState, HandshakeError> {
    let params = NOISE_PROTOCOL.parse().map_err(|_| HandshakeError)?;
    let mut b = Builder::with_resolver(params, Box::new(CheckedResolver))
        .local_private_key(r.static_secret)
        .map_err(|_| HandshakeError)?
        .prologue(r.prologue)
        .map_err(|_| HandshakeError)?;
    if let Some(e) = r.ephemeral {
        b = b.fixed_ephemeral_key_for_testing_only(e);
    }
    if r.initiator {
        b.remote_public_key(r.remote_static.ok_or(HandshakeError)?)
            .map_err(|_| HandshakeError)?
            .build_initiator()
            .map_err(|_| HandshakeError)
    } else {
        b.build_responder().map_err(|_| HandshakeError)
    }
}

/// Writes the next handshake message.
pub fn write_handshake(hs: &mut HandshakeState, payload: &[u8]) -> Result<Vec<u8>, HandshakeError> {
    let mut buf = vec![0u8; MAX_MESSAGE];
    let n = hs
        .write_message(payload, &mut buf)
        .map_err(|_| HandshakeError)?;
    buf.truncate(n);
    Ok(buf)
}

/// Reads the next handshake message and returns the payload.
pub fn read_handshake(hs: &mut HandshakeState, msg: &[u8]) -> Result<Vec<u8>, HandshakeError> {
    let mut buf = vec![0u8; MAX_MESSAGE];
    let n = hs.read_message(msg, &mut buf).map_err(|_| HandshakeError)?;
    buf.truncate(n);
    Ok(buf)
}

/// Finishes the handshake after the last message.
pub fn finish_handshake(mut hs: HandshakeState) -> Result<Transport, HandshakeError> {
    if !hs.is_handshake_finished() {
        return Err(HandshakeError);
    }
    let handshake_hash = hs.get_handshake_hash().to_vec();
    let (k1, k2) = hs.dangerously_get_raw_split();
    let state = hs.into_transport_mode().map_err(|_| HandshakeError)?;
    Ok(Transport {
        state,
        handshake_hash,
        k1,
        k2,
    })
}

/// Encrypts a transport message.
pub fn encrypt(t: &mut Transport, plaintext: &[u8]) -> Result<Vec<u8>, HandshakeError> {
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

/// X25519 that reports an all-zero result as an error.
#[derive(Default)]
struct CheckedX25519 {
    privkey: [u8; 32],
    pubkey: [u8; 32],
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
        let r = MontgomeryPoint(p).mul_clamped(self.privkey).to_bytes();
        if r.iter().fold(0u8, |a, b| a | b) == 0 {
            return Err(snow::Error::Dh);
        }
        out[..32].copy_from_slice(&r);
        Ok(())
    }
}
