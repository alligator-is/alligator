//! Encryption of a connection whose transport has several streams, such as QUIC (SPEC 5.5). The
//! streams arrive in any order, so each one has a key and a counter of its own in each direction.
//! Noise stays the encryption of the data; what the transport does itself does not count. Same
//! behaviour as go/transport_stream.go (vectors/transport-stream.json).
use chacha20poly1305::ChaCha20Poly1305;
use chacha20poly1305::aead::Aead;
use tokio::io::{AsyncRead, AsyncReadExt};

use crate::dht_blind::blake2s_keyed;
use crate::transport::{MAX_PLAINTEXT, TransportError};
use crate::wipe::boxed_aead;

const STREAM_LABEL: &[u8] = b"alligator/2 stream";
const TAG: usize = 16;

/// The key of one stream in one direction: `BLAKE2s-256(key = k, "alligator/2 stream" ‖
/// uint64be(stream))`. `k` is the key of the direction after the handshake; with several
/// streams it never encrypts anything itself. `stream` is a number that both sides give the stream
/// and that comes only once in a connection; over QUIC it is the ID of the stream.
pub fn transport_stream_key(k: &[u8; 32], stream: u64) -> [u8; 32] {
    blake2s_keyed(k, &[STREAM_LABEL, &stream.to_be_bytes()])
}

/// Encrypts or decrypts the messages of one stream in one direction.
pub struct TransportStreamCipher {
    aead: Box<ChaCha20Poly1305>,
    n: u64,
    /// Nothing goes any more after an error, it ends the connection (SPEC 5.1).
    failed: bool,
}

/// Begins a stream in one direction, with the counter at 0.
pub fn transport_stream_cipher(k: &[u8; 32], stream: u64) -> TransportStreamCipher {
    TransportStreamCipher {
        aead: boxed_aead(transport_stream_key(k, stream)),
        n: 0,
        failed: false,
    }
}

/// The nonce of the next message, as in Noise: 4 zero bytes ‖ `uint64le(n)`. The last value stays
/// unused.
fn nonce(c: &TransportStreamCipher) -> Result<[u8; 12], TransportError> {
    if c.failed || c.n == u64::MAX {
        return Err(TransportError::Connection);
    }
    let mut n = [0; 12];
    n[4..].copy_from_slice(&c.n.to_le_bytes());
    Ok(n)
}

/// Encrypts a plaintext of at most [`MAX_PLAINTEXT`] bytes and puts the length in front of it, ready
/// for the stream.
pub fn seal_stream_message(
    c: &mut TransportStreamCipher,
    plaintext: &[u8],
) -> Result<Vec<u8>, TransportError> {
    if plaintext.len() > MAX_PLAINTEXT {
        return Err(TransportError::MessageTooLarge);
    }
    let sealed = (c.aead)
        .encrypt(&nonce(c)?.into(), plaintext)
        .map_err(|_| TransportError::Connection)?;
    c.n += 1;
    let mut out = Vec::with_capacity(2 + sealed.len());
    out.extend_from_slice(&(sealed.len() as u16).to_be_bytes());
    out.extend_from_slice(&sealed);
    Ok(out)
}

/// Decrypts the next message, given without its length. After an error the connection is to be closed
/// (SPEC 5.1); `c` gives nothing any more.
pub fn open_stream_message(
    c: &mut TransportStreamCipher,
    msg: &[u8],
) -> Result<Vec<u8>, TransportError> {
    let Ok(plain) = c.aead.decrypt(&nonce(c)?.into(), msg) else {
        c.failed = true;
        return Err(TransportError::Connection);
    };
    c.n += 1;
    Ok(plain)
}

/// Reads and decrypts the next message of a stream. `None` only where a message could begin; a stream
/// that ends within a message gives [`TransportError::Closed`]. The end of a stream is not
/// encrypted, so somebody in the middle can end it at any place: whether a call is complete, only its
/// frames tell.
pub async fn read_stream_message<R: AsyncRead + Unpin>(
    r: &mut R,
    c: &mut TransportStreamCipher,
) -> Result<Option<Vec<u8>>, TransportError> {
    let mut l = [0; 2];
    let first = r.read(&mut l).await.map_err(|_| TransportError::Closed)?;
    if first == 0 {
        return Ok(None);
    }
    if first == 1 {
        r.read_exact(&mut l[1..])
            .await
            .map_err(|_| TransportError::Closed)?;
    }
    let n = usize::from(u16::from_be_bytes(l));
    if n < TAG {
        c.failed = true;
        return Err(TransportError::Connection);
    }
    let msg = read_growing(r, n)
        .await
        .map_err(|_| TransportError::Closed)?;
    open_stream_message(c, &msg).map(Some)
}

/// The room for a message before anything of it has come.
const READ_FIRST: usize = 4 << 10;

/// Reads `n` bytes. The length alone, which costs the other side two bytes, gets it no room for a whole
/// message: the buffer grows with what has come, to four times of it (PLANUNG QU6a).
async fn read_growing<R: AsyncRead + Unpin>(r: &mut R, n: usize) -> std::io::Result<Vec<u8>> {
    let mut msg = vec![0; n.min(READ_FIRST)];
    let mut have = 0;
    loop {
        r.read_exact(&mut msg[have..]).await?;
        have = msg.len();
        if have == n {
            return Ok(msg);
        }
        msg.resize(n.min(4 * have), 0);
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    // A message of any length comes whole, in pieces of any size, and one that is cut off gives an error.
    #[tokio::test]
    async fn growing() {
        for n in [
            0,
            1,
            READ_FIRST - 1,
            READ_FIRST,
            READ_FIRST + 1,
            4 * READ_FIRST,
            4 * READ_FIRST + 1,
            65535,
        ] {
            let all: Vec<u8> = (0..n + 5).map(|i| (i * 7) as u8).collect();
            let (mut a, mut b) = tokio::io::duplex(1000);
            let sent = all.clone();
            let send = tokio::spawn(async move {
                use tokio::io::AsyncWriteExt;
                b.write_all(&sent).await.unwrap();
                b
            });
            let got = read_growing(&mut a, n).await.unwrap();
            assert!(got == all[..n], "{n}");
            drop((a, send));
            if n > 0 {
                let mut short = &all[..n - 1];
                assert!(read_growing(&mut short, n).await.is_err(), "{n}");
            }
        }
    }
}
