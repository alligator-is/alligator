//! Bencoding (BEP 3) for the packets of the Mainline DHT (SPEC 2.5): integers, byte strings,
//! lists and dictionaries. Whoever sends such a packet is a stranger, so reading has limits: at
//! most `BENCODE_MAX` bytes, `BENCODE_DEPTH` levels, integers up to ±(2^53 − 1) and every number
//! in its only form. Same as `js/src/bencode.ts` and `go/bencode.go`, checked with
//! vectors/mainline.json.

use std::collections::BTreeMap;

/// Longest input when reading: the size of the largest packet that counts.
pub const BENCODE_MAX: usize = 1500;
/// So many lists and dictionaries inside each other at most.
pub const BENCODE_DEPTH: usize = 8;
const MAX_INT: i64 = (1 << 53) - 1;

/// A dictionary: the keys as bytes, sorted.
pub type BencodeDict = BTreeMap<Vec<u8>, Bencode>;

/// A bencoded value.
#[derive(Clone, Debug, PartialEq, Eq)]
pub enum Bencode {
    Int(i64),
    Bytes(Vec<u8>),
    List(Vec<Bencode>),
    Dict(BencodeDict),
}

/// Encodes a value.
pub fn encode_bencode(v: &Bencode) -> Vec<u8> {
    let mut out = Vec::new();
    encode(&mut out, v);
    out
}

fn encode_bytes(out: &mut Vec<u8>, b: &[u8]) {
    out.extend(format!("{}:", b.len()).into_bytes());
    out.extend_from_slice(b);
}

fn encode(out: &mut Vec<u8>, v: &Bencode) {
    match v {
        Bencode::Int(n) => out.extend(format!("i{n}e").into_bytes()),
        Bencode::Bytes(b) => encode_bytes(out, b),
        Bencode::List(l) => {
            out.push(b'l');
            l.iter().for_each(|x| encode(out, x));
            out.push(b'e');
        }
        Bencode::Dict(d) => {
            out.push(b'd');
            for (k, x) in d {
                encode_bytes(out, k);
                encode(out, x);
            }
            out.push(b'e');
        }
    }
}

/// Reads exactly one value; `None` for anything else. The keys of a dictionary may come in any
/// order, because some programs do not sort them, but none twice.
pub fn decode_bencode(b: &[u8]) -> Option<Bencode> {
    if b.len() > BENCODE_MAX {
        return None;
    }
    let mut rest = b;
    let v = read(&mut rest, 0)?;
    rest.is_empty().then_some(v)
}

/// The digits up to `end`, at most 16, without a zero in front.
fn digits(b: &mut &[u8], end: u8) -> Option<i64> {
    let n = b.iter().take_while(|c| c.is_ascii_digit()).count();
    if n == 0 || n > 16 || (n > 1 && b[0] == b'0') || b.get(n) != Some(&end) {
        return None;
    }
    let v: i64 = std::str::from_utf8(&b[..n]).ok()?.parse().ok()?;
    *b = &b[n + 1..];
    (v <= MAX_INT).then_some(v)
}

fn bytes(b: &mut &[u8]) -> Option<Vec<u8>> {
    let n = usize::try_from(digits(b, b':')?).ok()?;
    let out = b.get(..n)?.to_vec();
    *b = &b[n..];
    Some(out)
}

fn read(b: &mut &[u8], depth: usize) -> Option<Bencode> {
    let first = *b.first()?;
    match first {
        b'i' => {
            *b = &b[1..];
            let minus = b.first() == Some(&b'-');
            if minus {
                *b = &b[1..];
            }
            let n = digits(b, b'e')?;
            match minus {
                true if n == 0 => None,
                true => Some(Bencode::Int(-n)),
                false => Some(Bencode::Int(n)),
            }
        }
        b'l' | b'd' if depth == BENCODE_DEPTH => None,
        b'l' => {
            *b = &b[1..];
            let mut out = Vec::new();
            while *b.first()? != b'e' {
                out.push(read(b, depth + 1)?);
            }
            *b = &b[1..];
            Some(Bencode::List(out))
        }
        b'd' => {
            *b = &b[1..];
            let mut out = BencodeDict::new();
            while *b.first()? != b'e' {
                let key = bytes(b)?;
                if out.contains_key(&key) {
                    return None;
                }
                let v = read(b, depth + 1)?;
                out.insert(key, v);
            }
            *b = &b[1..];
            Some(Bencode::Dict(out))
        }
        _ => bytes(b).map(Bencode::Bytes),
    }
}
