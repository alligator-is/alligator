//! Encryption of the datagrams with fast data (SPEC 5.7). They may get lost and overtake each other, so
//! each one carries its counter, and the receiver remembers which ones it has had. Same behaviour as
//! go/datagram.go (vectors/datagram.json).
use chacha20poly1305::aead::Aead;
use chacha20poly1305::{ChaCha20Poly1305, KeyInit};

use crate::dht_blind::blake2s_keyed;
use crate::frames::{Frame, decode_frames};

const DATAGRAM_LABEL: &[u8] = b"alligator/2 datagram";
/// How many of the last counters a receiver remembers.
pub const DATAGRAM_WINDOW: u64 = 1024;
/// What the encryption adds: the counter and the tag.
pub const DATAGRAM_COST: usize = 8 + 16;

/// The key of all datagrams of one direction: `BLAKE2s-256(key = k, "alligator/2 datagram")`. `k` is the
/// key of the direction after the handshake.
pub fn datagram_key(k: &[u8; 32]) -> [u8; 32] {
    blake2s_keyed(k, &[DATAGRAM_LABEL])
}

fn nonce(n: u64) -> [u8; 12] {
    let mut b = [0; 12];
    b[4..].copy_from_slice(&n.to_le_bytes());
    b
}

/// Encrypts the datagrams of one direction.
pub struct DatagramSealer {
    aead: ChaCha20Poly1305,
    /// counter of the next one
    pub n: u64,
}

/// Begins a direction with the counter at 0.
pub fn datagram_sealer(k: &[u8; 32]) -> DatagramSealer {
    DatagramSealer {
        aead: ChaCha20Poly1305::new(&datagram_key(k).into()),
        n: 0,
    }
}

/// Encrypts the plaintext of the next datagram; `None` once the counters are used up.
pub fn seal_datagram(s: &mut DatagramSealer, plaintext: &[u8]) -> Option<Vec<u8>> {
    if s.n == u64::MAX {
        return None;
    }
    let sealed = s.aead.encrypt(&nonce(s.n).into(), plaintext).ok()?;
    let msg = [&s.n.to_be_bytes()[..], &sealed].concat();
    s.n += 1;
    Some(msg)
}

/// Decrypts the datagrams of the other direction.
pub struct DatagramOpener {
    aead: ChaCha20Poly1305,
    /// the newest counter
    last: Option<u64>,
    /// counter n is bit n % DATAGRAM_WINDOW
    seen: [u64; DATAGRAM_WINDOW as usize / 64],
}

/// Begins without any datagram.
pub fn datagram_opener(k: &[u8; 32]) -> DatagramOpener {
    DatagramOpener {
        aead: ChaCha20Poly1305::new(&datagram_key(k).into()),
        last: None,
        seen: [0; DATAGRAM_WINDOW as usize / 64],
    }
}

/// The plaintext and the counter; `None` for one that is to be ignored: forged, had already or too old.
pub fn open_datagram(o: &mut DatagramOpener, msg: &[u8]) -> Option<(Vec<u8>, u64)> {
    let (n, sealed) = msg.split_first_chunk()?;
    let n = u64::from_be_bytes(*n);
    if n == u64::MAX || !is_fresh(o, n) {
        return None;
    }
    let pt = o.aead.decrypt(&nonce(n).into(), sealed).ok()?;
    remember(o, n); // only now: a forged one must not take the place of a real one
    Some((pt, n))
}

/// Word and bit of a counter.
fn place(n: u64) -> (usize, u64) {
    ((n % DATAGRAM_WINDOW / 64) as usize, 1 << (n % 64))
}

fn is_fresh(o: &DatagramOpener, n: u64) -> bool {
    let (word, bit) = place(n);
    match o.last {
        Some(last) if n <= last => last - n < DATAGRAM_WINDOW && o.seen[word] & bit == 0,
        _ => true,
    }
}

fn remember(o: &mut DatagramOpener, n: u64) {
    let last = o.last.unwrap_or(n);
    if n >= last {
        if n - last >= DATAGRAM_WINDOW {
            o.seen.fill(0);
        } else {
            for i in last + 1..n {
                let (word, bit) = place(i); // those between have not come yet
                o.seen[word] &= !bit;
            }
        }
        o.last = Some(n);
    }
    let (word, bit) = place(n);
    o.seen[word] |= bit;
}

/// Reads the plaintext of a datagram: one ITEM or NOTIFY and then only PADs.
pub fn datagram_frame(pt: &[u8]) -> Option<Frame> {
    let mut frames = decode_frames(pt).ok()?.into_iter();
    let first = frames.next()?;
    let fits = matches!(first, Frame::Item { .. } | Frame::Notify { .. });
    (fits && frames.all(|f| matches!(f, Frame::Pad(_)))).then_some(first)
}
