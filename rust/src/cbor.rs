//! Canonical CBOR for Alligator v2 (value model: PLANUNG.md section 13). Own small
//! codec so that all three languages have exactly the same rules.

/// Largest nesting depth of a frame (the frame array counts as 1).
pub const MAX_DEPTH: usize = 40;
const U64_MAX: i128 = u64::MAX as i128;
const I64_MIN: i128 = i64::MIN as i128;

/// A value of the value model. Integers from −2^63 to 2^64 − 1; maps as pairs in
/// canonical order, keys only `Int` or `Text`.
#[derive(Clone, Debug, PartialEq)]
pub enum Value {
    Null,
    Bool(bool),
    Int(i128),
    Float(f64),
    Bytes(Vec<u8>),
    Text(String),
    Array(Vec<Value>),
    Map(Vec<(Value, Value)>),
}

/// Error of the CBOR codec.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum CborError {
    /// Invalid or non-canonical CBOR (connection error, SPEC 5.1).
    Invalid,
    /// Value not encodable (integer out of range, key type, depth, duplicate keys).
    Value,
}

impl std::fmt::Display for CborError {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        write!(f, "{self:?}")
    }
}

impl std::error::Error for CborError {}

// --- Encoding ---

pub(crate) fn push_head(out: &mut Vec<u8>, major: u8, n: u64) {
    let m = major << 5;
    if n < 24 {
        out.push(m | n as u8);
    } else if n <= u8::MAX as u64 {
        out.extend_from_slice(&[m | 24, n as u8]);
    } else if n <= u16::MAX as u64 {
        out.push(m | 25);
        out.extend_from_slice(&(n as u16).to_be_bytes());
    } else if n <= u32::MAX as u64 {
        out.push(m | 26);
        out.extend_from_slice(&(n as u32).to_be_bytes());
    } else {
        out.push(m | 27);
        out.extend_from_slice(&n.to_be_bytes());
    }
}

fn push_int(out: &mut Vec<u8>, i: i128) -> Result<(), CborError> {
    if !(I64_MIN..=U64_MAX).contains(&i) {
        return Err(CborError::Value);
    }
    if i >= 0 {
        push_head(out, 0, i as u64);
    } else {
        push_head(out, 1, (-1 - i) as u64);
    }
    Ok(())
}

fn half_from_f32(f: f32) -> Option<u16> {
    let bits = f.to_bits();
    let sign = ((bits >> 16) & 0x8000) as u16;
    let exp = ((bits >> 23) & 0xff) as i32;
    let mant = bits & 0x7fffff;
    if exp == 0xff {
        return (mant == 0).then_some(sign | 0x7c00);
    }
    if exp == 0 {
        return (mant == 0).then_some(sign);
    }
    let e = exp - 127;
    if e > 15 {
        return None;
    }
    if e >= -14 {
        return (mant & 0x1fff == 0)
            .then_some(sign | (((e + 15) as u16) << 10) | (mant >> 13) as u16);
    }
    let full = mant | 1 << 23;
    let shift = (-(e + 1)) as u32;
    if shift >= 32 || full & ((1u32 << shift) - 1) != 0 {
        return None;
    }
    let m = full >> shift;
    (m < 1024).then_some(sign | m as u16)
}

fn push_float(out: &mut Vec<u8>, f: f64) {
    let negative_zero = f == 0.0 && f.is_sign_negative();
    if f.is_finite()
        && f == f.trunc()
        && !negative_zero
        && (-9223372036854775808.0..18446744073709551616.0).contains(&f)
    {
        push_int(out, f as i128).expect("in range");
        return;
    }
    if f.is_nan() {
        out.extend_from_slice(&[0xf9, 0x7e, 0x00]);
        return;
    }
    let f32v = f as f32;
    if f32v as f64 == f {
        if let Some(h) = half_from_f32(f32v) {
            out.push(0xf9);
            out.extend_from_slice(&h.to_be_bytes());
        } else {
            out.push(0xfa);
            out.extend_from_slice(&f32v.to_bits().to_be_bytes());
        }
        return;
    }
    out.push(0xfb);
    out.extend_from_slice(&f.to_bits().to_be_bytes());
}

fn encode_at(out: &mut Vec<u8>, v: &Value, depth: usize) -> Result<(), CborError> {
    if depth > MAX_DEPTH {
        return Err(CborError::Value);
    }
    match v {
        Value::Null => out.push(0xf6),
        Value::Bool(b) => out.push(if *b { 0xf5 } else { 0xf4 }),
        Value::Int(i) => push_int(out, *i)?,
        Value::Float(f) => push_float(out, *f),
        Value::Bytes(b) => {
            push_head(out, 2, b.len() as u64);
            out.extend_from_slice(b);
        }
        Value::Text(s) => {
            push_head(out, 3, s.len() as u64);
            out.extend_from_slice(s.as_bytes());
        }
        Value::Array(a) => {
            push_head(out, 4, a.len() as u64);
            for e in a {
                encode_at(out, e, depth + 1)?;
            }
        }
        Value::Map(m) => {
            let mut enc = Vec::with_capacity(m.len());
            for (k, e) in m {
                if !matches!(k, Value::Int(_) | Value::Text(_)) {
                    return Err(CborError::Value);
                }
                let (mut kb, mut vb) = (Vec::new(), Vec::new());
                encode_at(&mut kb, k, depth + 1)?;
                encode_at(&mut vb, e, depth + 1)?;
                enc.push((kb, vb));
            }
            enc.sort();
            if enc.windows(2).any(|w| w[0].0 == w[1].0) {
                return Err(CborError::Value);
            }
            push_head(out, 5, enc.len() as u64);
            for (k, e) in enc {
                out.extend_from_slice(&k);
                out.extend_from_slice(&e);
            }
        }
    }
    Ok(())
}

/// Encodes a value canonically.
pub fn encode_value(v: &Value) -> Result<Vec<u8>, CborError> {
    let mut out = Vec::new();
    encode_at(&mut out, v, 1)?;
    Ok(out)
}

pub(crate) fn encode_value_into(out: &mut Vec<u8>, v: &Value) -> Result<(), CborError> {
    encode_at(out, v, 1)
}

// --- Decoding ---

fn float16(h: u16) -> f64 {
    let sign = if h & 0x8000 != 0 { -1.0 } else { 1.0 };
    let exp = ((h >> 10) & 0x1f) as i32;
    let mant = (h & 0x3ff) as f64;
    match exp {
        0 => sign * mant * 2f64.powi(-24),
        31 if mant == 0.0 => sign * f64::INFINITY,
        31 => f64::NAN,
        _ => sign * (1.0 + mant / 1024.0) * 2f64.powi(exp - 15),
    }
}

struct Reader<'a> {
    b: &'a [u8],
    p: usize,
}

fn read_head(r: &mut Reader) -> Result<(u8, u8, u64), CborError> {
    let ib = *r.b.get(r.p).ok_or(CborError::Invalid)?;
    r.p += 1;
    let (major, ai) = (ib >> 5, ib & 31);
    let size = match ai {
        0..=23 => return Ok((major, ai, ai as u64)),
        24 => 1,
        25 => 2,
        26 => 4,
        27 => 8,
        _ => return Err(CborError::Invalid),
    };
    let s = r.b.get(r.p..r.p + size).ok_or(CborError::Invalid)?;
    r.p += size;
    let n = s.iter().fold(0u64, |a, &x| (a << 8) | x as u64);
    Ok((major, ai, n))
}

/// At most this many entries are allocated for the count a message claims; the rest grows as they
/// come. Otherwise 64 KB of nested counts would ask for about 80 MB before the first error.
const PREALLOC: usize = 256;

fn decode_at(r: &mut Reader, depth: usize) -> Result<Value, CborError> {
    if depth > MAX_DEPTH {
        return Err(CborError::Invalid);
    }
    let (major, ai, n) = read_head(r)?;
    let rest = (r.b.len() - r.p) as u64;
    match major {
        0 => Ok(Value::Int(n as i128)),
        1 if n <= i64::MAX as u64 => Ok(Value::Int(-1 - n as i128)),
        2 | 3 if n <= rest => {
            let s = r.b[r.p..r.p + n as usize].to_vec();
            r.p += n as usize;
            if major == 2 {
                Ok(Value::Bytes(s))
            } else {
                String::from_utf8(s)
                    .map(Value::Text)
                    .map_err(|_| CborError::Invalid)
            }
        }
        4 if n <= rest => {
            let mut a = Vec::with_capacity((n as usize).min(PREALLOC));
            for _ in 0..n {
                a.push(decode_at(r, depth + 1)?);
            }
            Ok(Value::Array(a))
        }
        5 if n <= rest / 2 => {
            let mut m: Vec<(Value, Value)> = Vec::with_capacity((n as usize).min(PREALLOC));
            let mut last: &[u8] = &[];
            for _ in 0..n {
                let start = r.p;
                let k = decode_at(r, depth + 1)?;
                // canonical: ascending by their bytes, so a key that comes twice shows here too
                let key = &r.b[start..r.p];
                if !matches!(k, Value::Int(_) | Value::Text(_)) || key <= last {
                    return Err(CborError::Invalid);
                }
                last = key;
                let e = decode_at(r, depth + 1)?;
                m.push((k, e));
            }
            Ok(Value::Map(m))
        }
        7 => match ai {
            20 => Ok(Value::Bool(false)),
            21 => Ok(Value::Bool(true)),
            22 => Ok(Value::Null),
            25 => Ok(Value::Float(float16(n as u16))),
            26 => Ok(Value::Float(f32::from_bits(n as u32) as f64)),
            27 => Ok(Value::Float(f64::from_bits(n))),
            _ => Err(CborError::Invalid),
        },
        _ => Err(CborError::Invalid),
    }
}

fn decode_canonical(r: &mut Reader, depth: usize) -> Result<Value, CborError> {
    let start = r.p;
    let v = decode_at(r, depth)?;
    let mut re = Vec::new();
    encode_at(&mut re, &v, depth).map_err(|_| CborError::Invalid)?;
    if re != r.b[start..r.p] {
        return Err(CborError::Invalid);
    }
    Ok(v)
}

/// Reads exactly one canonical value; anything else is an error.
pub fn decode_value(b: &[u8]) -> Result<Value, CborError> {
    let mut r = Reader { b, p: 0 };
    let v = decode_canonical(&mut r, 1)?;
    if r.p != b.len() {
        return Err(CborError::Invalid);
    }
    Ok(v)
}

/// Reads a CBOR sequence up to the first value that cannot be read (e.g. written
/// incompletely); the rest is discarded.
pub fn decode_sequence_prefix(b: &[u8]) -> Vec<Value> {
    let mut r = Reader { b, p: 0 };
    let mut out = Vec::new();
    while r.p < b.len() {
        match decode_canonical(&mut r, 1) {
            Ok(v) => out.push(v),
            Err(_) => break,
        }
    }
    out
}

/// Reads a CBOR sequence of canonical values; fails if any of them is invalid or not
/// canonical.
pub fn decode_sequence(b: &[u8]) -> Result<Vec<Value>, CborError> {
    let mut r = Reader { b, p: 0 };
    let mut out = Vec::new();
    while r.p < b.len() {
        out.push(decode_canonical(&mut r, 1)?);
    }
    Ok(out)
}
