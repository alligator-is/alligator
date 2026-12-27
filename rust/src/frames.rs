//! Frames of the data phase (SPEC 6.1, Appendix C) as a CBOR sequence.

use crate::cbor::{CborError, Value, decode_sequence, encode_value_into, push_head};

/// Largest value of id, method, code and n (2^53 − 1, so that JS represents it exactly).
pub const MAX_FRAME_UINT: u64 = (1 << 53) - 1;

/// A frame of the data phase (SPEC 6.1): `NOTIFY`, `CALL`, `ITEM`, `DONE`, `ERROR`,
/// `CREDIT` or `PAD`, in that order of type numbers 0 to 6.
#[derive(Clone, Debug, PartialEq)]
pub enum Frame {
    Notify {
        method: u64,
        args: Vec<Value>,
    },
    Call {
        id: u64,
        method: u64,
        args: Vec<Value>,
    },
    Item {
        id: u64,
        value: Value,
    },
    Done {
        id: u64,
        result: Option<Value>,
    },
    Error {
        id: u64,
        code: u64,
        message: Option<String>,
    },
    Credit {
        id: u64,
        n: u64,
    },
    Pad(Vec<u8>),
}

fn u(n: u64) -> Value {
    Value::Int(n as i128)
}

/// Longest text of an ERROR in bytes; sender and receiver cut off the rest (SPEC 6.4).
const MESSAGE_MAX: usize = 1024;

/// At most `MESSAGE_MAX` bytes of `s`, ending at a character boundary.
fn truncate(s: &str) -> String {
    let mut end = s.len().min(MESSAGE_MAX);
    while !s.is_char_boundary(end) {
        end -= 1;
    }
    s[..end].to_string()
}

/// CBOR structure of a frame.
pub fn frame_value(f: &Frame) -> Value {
    Value::Array(match f {
        Frame::Notify { method, args } => vec![u(0), u(*method), Value::Array(args.clone())],
        Frame::Call { id, method, args } => {
            vec![u(1), u(*id), u(*method), Value::Array(args.clone())]
        }
        Frame::Item { id, value } => vec![u(2), u(*id), value.clone()],
        Frame::Done { id, result: None } => vec![u(3), u(*id)],
        Frame::Done {
            id,
            result: Some(r),
        } => vec![u(3), u(*id), r.clone()],
        Frame::Error {
            id,
            code,
            message: None,
        } => vec![u(4), u(*id), u(*code)],
        Frame::Error {
            id,
            code,
            message: Some(m),
        } => vec![u(4), u(*id), u(*code), Value::Text(truncate(m))],
        Frame::Credit { id, n } => vec![u(5), u(*id), u(*n)],
        Frame::Pad(b) => vec![u(6), Value::Bytes(b.clone())],
    })
}

/// Encodes frames as a CBOR sequence (plaintext of a transport message).
pub fn encode_frames(frames: &[Frame]) -> Result<Vec<u8>, CborError> {
    let mut out = Vec::new();
    for f in frames {
        encode_value_into(&mut out, &frame_value(f))?;
    }
    Ok(out)
}

/// Puts another ID into a CALL that was encoded alone with [`MAX_FRAME_UINT`] as its ID, without
/// encoding the arguments again.
pub(crate) fn call_with_id(b: &[u8], id: u64) -> Vec<u8> {
    // array of 4, type 1, then the ID: one byte of head and eight of the number
    let mut out = Vec::with_capacity(b.len());
    out.extend_from_slice(&b[..2]);
    push_head(&mut out, 0, id);
    out.extend_from_slice(&b[11..]);
    out
}

fn uint(v: &Value) -> Result<u64, CborError> {
    match v {
        Value::Int(i) if (0..=MAX_FRAME_UINT as i128).contains(i) => Ok(*i as u64),
        _ => Err(CborError::Invalid),
    }
}

fn args(v: &Value) -> Result<Vec<Value>, CborError> {
    match v {
        Value::Array(a) => Ok(a.clone()),
        _ => Err(CborError::Invalid),
    }
}

fn parse_frame(v: Value) -> Result<Frame, CborError> {
    let Value::Array(a) = v else {
        return Err(CborError::Invalid);
    };
    if a.len() < 2 {
        return Err(CborError::Invalid);
    }
    let bad = Err(CborError::Invalid);
    match (uint(&a[0])?, a.len()) {
        (0, 3) => Ok(Frame::Notify {
            method: uint(&a[1])?,
            args: args(&a[2])?,
        }),
        (1, 4) => Ok(Frame::Call {
            id: uint(&a[1])?,
            method: uint(&a[2])?,
            args: args(&a[3])?,
        }),
        (2, 3) => Ok(Frame::Item {
            id: uint(&a[1])?,
            value: a[2].clone(),
        }),
        (3, 2) => Ok(Frame::Done {
            id: uint(&a[1])?,
            result: None,
        }),
        (3, 3) => Ok(Frame::Done {
            id: uint(&a[1])?,
            result: Some(a[2].clone()),
        }),
        (4, 3) => Ok(Frame::Error {
            id: uint(&a[1])?,
            code: uint(&a[2])?,
            message: None,
        }),
        (4, 4) => match &a[3] {
            Value::Text(m) => Ok(Frame::Error {
                id: uint(&a[1])?,
                code: uint(&a[2])?,
                message: Some(truncate(m)), // the sender should have (6.4)
            }),
            _ => bad,
        },
        (5, 3) => Ok(Frame::Credit {
            id: uint(&a[1])?,
            n: uint(&a[2])?,
        }),
        (6, 2) => match &a[1] {
            Value::Bytes(b) => Ok(Frame::Pad(b.clone())),
            _ => bad,
        },
        _ => bad,
    }
}

/// Reads frames and checks them per Appendix C; every error is a connection error (SPEC 5.1).
pub fn decode_frames(b: &[u8]) -> Result<Vec<Frame>, CborError> {
    decode_sequence(b)?.into_iter().map(parse_frame).collect()
}

#[cfg(test)]
mod tests {
    use super::*;

    /// A CALL encoded with the largest ID and given another one is what encoding it with that ID yields.
    #[test]
    fn call_with_another_id() {
        let call = |id| {
            let args = vec![Value::Text("a".into()), Value::Bytes(vec![1, 2])];
            let method = 300;
            encode_frames(&[Frame::Call { id, method, args }]).unwrap()
        };
        let b = call(MAX_FRAME_UINT);
        for id in [
            0,
            1,
            23,
            24,
            255,
            256,
            65535,
            65536,
            (1 << 32) - 1,
            1 << 32,
            MAX_FRAME_UINT,
        ] {
            assert_eq!(call_with_id(&b, id), call(id), "id {id}");
        }
    }
}
