//! Bündelung und Padding der Datenphase (SPEC 5 und 5.3).

use crate::frames::{Frame, encode_frames};
use crate::transport::MAX_PLAINTEXT;

/// Kleinste Zielgröße in Metadaten-Stufe 1.
pub const MIN_PADDED_SIZE: usize = 64;

fn bit_len(n: usize) -> u32 {
    usize::BITS - n.leading_zeros()
}

/// Rundet n nach Padmé (SPEC 5.3) auf. Für n < 2 bleibt n unverändert.
pub fn padme(n: usize) -> usize {
    if n < 2 {
        return n;
    }
    let e = bit_len(n) - 1; // floor(log2 n)
    let s = bit_len(e as usize); // floor(log2 E) + 1
    let m = (1usize << (e - s)) - 1;
    (n + m) & !m
}

/// Zielgröße Z für L Byte Frames: min(65519, max(64, Padmé(L + 3))).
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

/// Ein PAD-Frame, der codiert genau d Byte lang ist.
fn one_pad(d: usize) -> Option<Vec<u8>> {
    (1..=3).find_map(|h| {
        let k = d.checked_sub(2 + h)?;
        (bstr_header_len(k) == h).then(|| encode_frames(&[Frame::Pad(vec![0; k])]).ok())?
    })
}

/// PAD-Frames mit zusammen genau d Byte (d ≥ 3). Passt ein einzelner nicht genau
/// (d = 27 oder 260), kommt zuerst ein leerer PAD (3 Byte), dann einer mit d − 3.
pub fn pad_frames(d: usize) -> Vec<u8> {
    one_pad(d).unwrap_or_else(|| {
        let mut a = one_pad(3).expect("leerer PAD");
        a.extend(one_pad(d - 3).expect("PAD mit d − 3"));
        a
    })
}

/// Füllt eine Nachricht nach der Metadaten-Stufe auf; fehlen weniger als 3 Byte, bleibt sie, wie sie ist.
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

/// Fasst codierte Frames der Reihe nach zu Nachrichten mit höchstens 65519 Byte zusammen.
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
