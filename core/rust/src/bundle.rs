//! Bundling and padding of the data phase (SPEC 5 and 5.3).

use crate::frames::{Frame, encode_frames};
use crate::transport::MAX_PLAINTEXT;

/// Smallest target size at metadata level 1.
pub const MIN_PADDED_SIZE: usize = 64;

fn bit_len(n: usize) -> u32 {
    usize::BITS - n.leading_zeros()
}

/// Rounds n up per Padmé (SPEC 5.3). For n < 2, n stays unchanged.
pub fn padme(n: usize) -> usize {
    if n < 2 {
        return n;
    }
    let e = bit_len(n) - 1; // floor(log2 n)
    let s = bit_len(e as usize); // floor(log2 E) + 1
    let m = (1usize << (e - s)) - 1;
    (n + m) & !m
}

/// Target size Z for L bytes of frames: min(65519, max(64, Padmé(L + 3))).
pub fn pad_target(l: usize) -> usize {
    padme(l + 3).clamp(MIN_PADDED_SIZE, MAX_PLAINTEXT)
}

fn bstr_header_len(k: usize) -> usize {
    match k {
        0..24 => 1,
        24..256 => 2,
        _ => 3,
    }
}

/// One PAD frame that is exactly d bytes long when encoded.
fn one_pad(d: usize) -> Option<Vec<u8>> {
    (1..=3).find_map(|h| {
        let k = d.checked_sub(2 + h)?;
        (bstr_header_len(k) == h).then(|| encode_frames(&[Frame::Pad(vec![0; k])]).ok())?
    })
}

/// PAD frames totalling exactly d bytes (d ≥ 3). If a single one does not fit exactly
/// (d = 27 or 260), an empty PAD (3 bytes) comes first, then one with d − 3.
pub fn pad_frames(d: usize) -> Vec<u8> {
    one_pad(d).unwrap_or_else(|| {
        let mut a = one_pad(3).expect("empty PAD");
        a.extend(one_pad(d - 3).expect("PAD with d − 3"));
        a
    })
}

/// Pads a message according to the metadata level; if fewer than 3 bytes are missing, it stays as it is.
pub fn pad_message(mut msg: Vec<u8>, level: u8) -> Vec<u8> {
    if level == 0 {
        return msg;
    }
    let d = pad_target(msg.len()) - msg.len().min(pad_target(msg.len()));
    if d >= 3 {
        msg.extend(pad_frames(d));
    }
    msg
}

/// Combines encoded frames in order into messages of at most 65519 bytes.
pub fn bundle(frames: &[Vec<u8>]) -> Vec<Vec<u8>> {
    let mut out = Vec::new();
    let mut cur: Vec<u8> = Vec::new();
    for f in frames {
        if !cur.is_empty() && cur.len() + f.len() > MAX_PLAINTEXT {
            out.push(std::mem::take(&mut cur));
        }
        cur.extend_from_slice(f);
    }
    if !cur.is_empty() {
        out.push(cur);
    }
    out
}
