//! The file `renewals.key` (SPEC 2.6, 11.4): the ring of network keys next to `node.json`. Same
//! format as in js/src/renewals.ts and go/renewals_file.go.

use crate::cbor::{CborError, Value, decode_value, encode_value};
use crate::issue::IssueError;
use crate::renewals::{
    HeldKey, KeyRing, KnownRenewal, LeftMark, LeftMarks, MAX_LEFT_MARKS, MAX_RENEWAL_MARKS,
    MAX_RENEWALS, RENEWALS_FILE, RenewalKey, app_key_id, create_key_ring, err, id16,
    renewal_entry_from_value, renewal_entry_value, renewal_path_from_value, renewal_path_value,
    ring_key, ring_keys, uint, verify_renewal,
};
use crate::renewals_ring::held_keys;
use std::path::Path;

/// `[2, start: key-id, [* [renewal-entry, renewal-path]], [* [appKey, since]],
/// [* [by, [* [who, at, own]]]], last: [key-id, seq, from] / null]` (appendix C).
pub fn encode_key_ring(r: &KeyRing) -> Result<Vec<u8>, CborError> {
    let entry = |x: &KnownRenewal| {
        Value::Array(vec![
            renewal_entry_value(&x.entry),
            renewal_path_value(&x.by),
        ])
    };
    let entries = r.renewals.iter().map(entry);
    let left = |l: &LeftMarks| {
        let id = |id: [u8; 16]| Value::Bytes(id.to_vec());
        let mark = |m: &LeftMark| {
            Value::Array(vec![id(m.who), Value::Int(m.at.into()), Value::Bool(m.own)])
        };
        let marks = l.marks.iter().map(mark).collect();
        Value::Array(vec![id(l.by), Value::Array(marks)])
    };
    let int = |n: u64| Value::Int(n.into());
    let key = |k: &RenewalKey| {
        let since = r.keys.get(&k.id).map_or(0, |k| k.since);
        let key = ring_key(r, &k.id)?.into();
        Some(Value::Array(vec![Value::Text(key), int(since)]))
    };
    let keys = held_keys(r, ring_keys(r), r.last);
    let last =
        |k: &RenewalKey| Value::Array(vec![Value::Bytes(k.id.to_vec()), int(k.seq), int(k.from)]);
    encode_value(&Value::Array(vec![
        Value::Int(2),
        Value::Bytes(app_key_id(&r.start).to_vec()),
        Value::Array(entries.collect()),
        Value::Array(keys.iter().filter_map(|k| key(&k.0)).collect()),
        Value::Array(r.left.iter().map(left).collect()),
        r.last.as_ref().map_or(Value::Null, last),
    ]))
}

fn left_from_value(v: &Value) -> Option<Vec<LeftMarks>> {
    let list = |v: &Value, max: usize| match v {
        Value::Array(v) if v.len() <= max => Some(v.clone()),
        _ => None,
    };
    let mark = |m: &Value| match list(m, 3)?.as_slice() {
        [who, at, Value::Bool(own)] => Some(LeftMark {
            who: id16(who)?,
            at: uint(at)?,
            own: *own,
        }),
        _ => None,
    };
    let left = |x: &Value| match list(x, 2)?.as_slice() {
        [by, marks] => {
            let marks = list(marks, MAX_RENEWAL_MARKS)?;
            Some(LeftMarks {
                by: id16(by)?,
                marks: marks.iter().map(mark).collect::<Option<_>>()?,
            })
        }
        _ => None,
    };
    list(v, MAX_LEFT_MARKS)?.iter().map(left).collect()
}

/// Reads the content of `renewals.key` for the `appKey` of the settings; a broken file is an error
/// with the code `renewals`. If that `appKey` was replaced by hand by one the file does not know,
/// it belongs to another network: then the renewals no longer count. Without renewals nothing in it
/// counts.
pub fn decode_key_ring(b: &[u8], start: &str) -> Result<KeyRing, IssueError> {
    read_key_ring(b, start).ok_or_else(|| err("renewals", "invalid renewals.key"))
}

fn read_key_ring(b: &[u8], start: &str) -> Option<KeyRing> {
    let Value::Array(v) = decode_value(b).ok()? else {
        return None;
    };
    let [
        Value::Int(2),
        Value::Bytes(of),
        Value::Array(entries),
        Value::Array(keys),
        left,
        last,
    ] = v.as_slice()
    else {
        return None;
    };
    if entries.len() > MAX_RENEWALS {
        return None;
    }
    let mut r = create_key_ring(start);
    for x in entries {
        let Value::Array(x) = x else { return None };
        let [entry, by] = x.as_slice() else {
            return None;
        };
        let entry = renewal_entry_from_value(entry)?;
        r.renewals.push(KnownRenewal {
            renewal: verify_renewal(&entry)?,
            entry,
            by: renewal_path_from_value(by)?,
        });
    }
    for k in keys {
        let Value::Array(k) = k else { return None };
        let [Value::Text(key), since] = k.as_slice() else {
            return None;
        };
        let (id, since) = (app_key_id(key), uint(since)?);
        let key = key.clone();
        r.keys.insert(id, HeldKey { key, since });
    }
    r.left = left_from_value(left)?;
    if *last != Value::Null {
        let Value::Array(k) = last else { return None };
        let [id, seq, from] = k.as_slice() else {
            return None;
        };
        let (id, seq, from) = (id16(id)?, uint(seq)?, uint(from)?);
        r.keys.get(&id)?;
        r.last = Some(RenewalKey { id, seq, from });
    }
    if r.renewals.is_empty() {
        return Some(create_key_ring(start));
    }
    let id = app_key_id(start);
    let names = ring_keys(&r);
    if *of != id && !names.iter().chain(&r.last).any(|k| k.id == id) {
        return Some(create_key_ring(start));
    }
    held_keys(&r, names, r.last).first()?;
    Some(r)
}

/// Reads `renewals.key`; a missing file is a ring without renewals. Errors: `renewals` (broken),
/// `io` (cannot be read).
pub fn load_key_ring(file: &Path, start: &str) -> Result<KeyRing, IssueError> {
    match std::fs::read(file) {
        Ok(b) => decode_key_ring(&b, start),
        Err(e) if e.kind() == std::io::ErrorKind::NotFound => Ok(create_key_ring(start)),
        Err(e) => Err(err("io", format!("{RENEWALS_FILE}: {e}"))),
    }
}

/// Writes `renewals.key` via a temporary file and renaming, readable only for the user.
pub fn save_key_ring(file: &Path, r: &KeyRing) -> std::io::Result<()> {
    let data = encode_key_ring(r).map_err(std::io::Error::other)?;
    crate::node::write_private(file, &data)
}
