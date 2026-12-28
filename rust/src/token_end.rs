//! The end of a token, read from its checks (SPEC 8.10, PLANUNG RE2). Same in TS (`tokenEndOf` in
//! `biscuit.ts`) and Go (`token_end.go`).

use crate::biscuit::{Field, first_bytes, proto_fields};

/// The symbol `time` among Biscuit's fixed ones.
const TIME_SYMBOL: u64 = 5;
/// Largest second [`token_end_of`] gives, 2^53 - 1 as everywhere.
const MAX_END: u64 = (1 << 53) - 1;

/// The second (since 1970) from which on a token certainly holds no more: the earliest of its checks
/// `check if time($t), $t < …` (or `<=`), in any block, also with more conditions. A check with
/// several alternatives (`or`) does not count, nor does any other form; `None` without one. Directly
/// from the protobuf. Expects a prechecked token.
pub fn token_end_of(token: &[u8]) -> Option<i64> {
    end_in(token, |no| no == 2 || no == 3)
}

/// The same only from the authority block: the end that also holds for a copy without the other blocks.
pub(crate) fn authority_end(token: &[u8]) -> Option<i64> {
    end_in(token, |no| no == 2)
}

fn end_in(token: &[u8], blocks: impl Fn(u64) -> bool) -> Option<i64> {
    let mut end = None;
    for signed in all(token, blocks) {
        let Some(block) = fields(signed).and_then(|f| first_bytes(&f, 1)) else {
            continue;
        };
        for check in all(block, |no| no == 6) {
            if let [query] = all(check, |no| no == 1)[..] {
                end = earlier(end, query_end(query));
            }
        }
    }
    end.map(|e| e as i64)
}

fn query_end(query: &[u8]) -> Option<u64> {
    let times: Vec<u64> = all(query, |no| no == 2)
        .into_iter()
        .filter_map(time_variable)
        .collect();
    let mut end = None;
    for expression in all(query, |no| no == 3) {
        let [a, b, c] = all(expression, |no| no == 1)[..] else {
            continue;
        };
        let (Some(Field::Bytes(1, a)), Some(Field::Bytes(1, b)), Some(Field::Bytes(3, c))) =
            (only(a), only(b), only(c))
        else {
            continue;
        };
        let (Some(Field::Varint(1, var)), Some(Field::Varint(4, date))) = (only(a), only(b)) else {
            continue;
        };
        let at = match only(c) {
            Some(Field::Varint(1, 0)) => date,
            Some(Field::Varint(1, 2)) => date.saturating_add(1),
            _ => continue,
        };
        if times.contains(&var) {
            end = earlier(end, Some(at.min(MAX_END)));
        }
    }
    end
}

/// The variable `$t` of `time($t)`.
fn time_variable(predicate: &[u8]) -> Option<u64> {
    let named = fields(predicate)?
        .iter()
        .any(|f| matches!(f, Field::Varint(1, TIME_SYMBOL)));
    match (named, &all(predicate, |no| no == 2)[..]) {
        (true, [term]) => match only(term) {
            Some(Field::Varint(1, v)) => Some(v),
            _ => None,
        },
        _ => None,
    }
}

fn earlier(a: Option<u64>, b: Option<u64>) -> Option<u64> {
    match (a, b) {
        (Some(a), Some(b)) => Some(a.min(b)),
        _ => a.or(b),
    }
}

fn fields(buf: &[u8]) -> Option<Vec<Field<'_>>> {
    proto_fields(buf).ok()
}

/// The messages in the fields whose number fits.
fn all(buf: &[u8], fits: impl Fn(u64) -> bool) -> Vec<&[u8]> {
    fields(buf)
        .unwrap_or_default()
        .into_iter()
        .filter_map(|f| match f {
            Field::Bytes(no, b) if fits(no) => Some(b),
            _ => None,
        })
        .collect()
}

/// The one field of a message that has just one.
fn only(buf: &[u8]) -> Option<Field<'_>> {
    fields(buf)?.into_iter().next()
}
