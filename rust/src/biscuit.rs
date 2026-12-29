//! Biscuit (SPEC 8.2): precheck of a token before the Biscuit library sees it.

/// Limits of the precheck (SPEC 9.2).
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct TokenLimits {
    pub max_size: usize,
    pub max_blocks: usize,
}

/// 4 KB and 8 blocks.
pub const DEFAULT_TOKEN_LIMITS: TokenLimits = TokenLimits {
    max_size: 4096,
    max_blocks: 8,
};

/// Only allowed block version (Datalog v3.0).
pub const BLOCK_VERSION: u64 = 3;

/// Precheck errors.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum TokenError {
    Size,
    Blocks,
    Version,
    Format,
}

impl std::fmt::Display for TokenError {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.write_str(match self {
            TokenError::Size => "token too large",
            TokenError::Blocks => "token has too many blocks",
            TokenError::Version => "block with a version other than 3",
            TokenError::Format => "token is not valid protobuf",
        })
    }
}

impl std::error::Error for TokenError {}

pub(crate) enum Field<'a> {
    Varint(u64, u64),
    Bytes(u64, &'a [u8]),
    Fixed(u64),
}

impl Field<'_> {
    fn no(&self) -> u64 {
        match self {
            Field::Varint(n, _) | Field::Bytes(n, _) | Field::Fixed(n) => *n,
        }
    }
}

pub(crate) fn proto_fields(buf: &[u8]) -> Result<Vec<Field<'_>>, TokenError> {
    let mut out = Vec::new();
    let mut i = 0;
    let varint = |i: &mut usize| -> Result<u64, TokenError> {
        let mut v = 0u64;
        let mut shift = 0;
        loop {
            // int64 comes with up to 10 bytes.
            if *i >= buf.len() || shift > 63 {
                return Err(TokenError::Format);
            }
            let b = buf[*i];
            *i += 1;
            // The tenth byte holds only the highest bit; the libraries refuse more as well.
            if shift == 63 && b > 1 {
                return Err(TokenError::Format);
            }
            v |= u64::from(b & 0x7f) << shift;
            if b < 0x80 {
                return Ok(v);
            }
            shift += 7;
        }
    };
    while i < buf.len() {
        let key = varint(&mut i)?;
        let (no, wt) = (key >> 3, key & 7);
        if no == 0 {
            return Err(TokenError::Format);
        }
        match wt {
            0 => out.push(Field::Varint(no, varint(&mut i)?)),
            2 => {
                let n = varint(&mut i)?;
                if n > (buf.len() - i) as u64 {
                    return Err(TokenError::Format);
                }
                let n = n as usize;
                out.push(Field::Bytes(no, &buf[i..i + n]));
                i += n;
            }
            1 | 5 => {
                let n = if wt == 1 { 8 } else { 4 };
                if n > buf.len() - i {
                    return Err(TokenError::Format);
                }
                out.push(Field::Fixed(no));
                i += n;
            }
            _ => return Err(TokenError::Format),
        }
    }
    Ok(out)
}

/// Checks size, number of blocks and the version of each block (SPEC 8.2), without signatures.
/// Returns the versions (authority first).
pub fn token_precheck(token: &[u8], limits: TokenLimits) -> Result<Vec<u64>, TokenError> {
    if token.len() > limits.max_size {
        return Err(TokenError::Size);
    }
    let top = proto_fields(token)?;
    let mut authority = Vec::new();
    let mut blocks = Vec::new();
    for f in &top {
        match f {
            Field::Bytes(2, b) => authority.push(*b),
            Field::Bytes(3, b) => blocks.push(*b),
            Field::Varint(2 | 3, _) => return Err(TokenError::Format),
            _ => {}
        }
    }
    if authority.len() != 1 {
        return Err(TokenError::Format);
    }
    if 1 + blocks.len() > limits.max_blocks {
        return Err(TokenError::Blocks);
    }
    let versions = authority
        .iter()
        .chain(blocks.iter())
        .map(|signed| {
            let block = proto_fields(signed)?
                .into_iter()
                .find_map(|f| match f {
                    Field::Bytes(1, b) => Some(b),
                    _ => None,
                })
                .ok_or(TokenError::Format)?;
            let version = proto_fields(block)?
                .into_iter()
                .find_map(|f| match f {
                    Field::Varint(3, v) => Some(v),
                    _ => None,
                })
                .unwrap_or(0);
            if version == BLOCK_VERSION {
                Ok(version)
            } else {
                Err(TokenError::Version)
            }
        })
        .collect::<Result<Vec<_>, _>>()?;
    // The version alone is not enough: biscuit-auth writes e.g. arrays ([…], Datalog 3.3)
    // into blocks with version 3. So all fields are checked against v3.0.
    check_v30(token, Msg::Biscuit, &mut |_, _| {})?;
    Ok(versions)
}

#[derive(Clone, Copy, PartialEq, Eq)]
enum Msg {
    Biscuit,
    SignedBlock,
    PublicKey,
    Block,
    Fact,
    Rule,
    Check,
    Predicate,
    Term,
    Set,
    SetTerm,
    Expression,
    Op,
    Unary,
    Binary,
}

enum Rule {
    Varint,
    VarintMax(u64),
    /// One of these values, one bit each.
    VarintOf(u64),
    Bytes,
    Sub(Msg),
}

/// Binary operations a token may use (SPEC 8.2): comparisons, `contains`, `starts_with`, `ends_with`,
/// `-`, `*`, `/`, `and`, `or`. Not `matches` (8), `+` (9, it also joins strings), `intersection` (15)
/// and `union` (16): each may take any time, and the library counts it as one step (PLANUNG TK7).
const BINARY_OPS: u64 = 0b0111_1100_1111_1111;

/// Allowed fields per message: Datalog v3.0 as in the schema of biscuit-go v2.2.3.
fn v30_rule(m: Msg, no: u64) -> Option<Rule> {
    use Msg as M;
    use Rule::*;
    Some(match (m, no) {
        // Without field 1, rootKeyId: no signature covers it, so anybody could write one token in
        // many ways (PLANUNG TK6).
        (M::Biscuit, 2 | 3) => Sub(M::SignedBlock),
        (M::Biscuit, 4) => Bytes,
        (M::SignedBlock, 1) => Sub(M::Block),
        (M::SignedBlock, 2) => Sub(M::PublicKey),
        (M::SignedBlock, 3) => Bytes,
        (M::PublicKey, 1) => VarintMax(0),
        (M::PublicKey, 2) => Bytes,
        (M::Block, 1 | 2) => Bytes,
        (M::Block, 3) => Varint,
        (M::Block, 4) => Sub(M::Fact),
        (M::Block, 5) => Sub(M::Rule),
        (M::Block, 6) => Sub(M::Check),
        (M::Fact, 1) => Sub(M::Predicate),
        (M::Rule, 1 | 2) => Sub(M::Predicate),
        (M::Rule, 3) => Sub(M::Expression),
        (M::Check, 1) => Sub(M::Rule),
        (M::Predicate, 1) => Varint,
        (M::Predicate, 2) => Sub(M::Term),
        (M::Term | M::SetTerm, 1..=4 | 6) => Varint,
        (M::Term | M::SetTerm, 5) => Bytes,
        (M::Term, 7) => Sub(M::Set),
        (M::Set, 1) => Sub(M::SetTerm),
        (M::Expression, 1) => Sub(M::Op),
        (M::Op, 1) => Sub(M::Term),
        (M::Op, 2) => Sub(M::Unary),
        (M::Op, 3) => Sub(M::Binary),
        (M::Unary, 1) => VarintMax(2),
        (M::Binary, 1) => VarintOf(BINARY_OPS),
        _ => return None,
    })
}

/// Fields that may occur more than once. Every other field occurs at most once: of a repeated one
/// the libraries use the last, and a reader that uses the first would see content that nobody
/// signed.
fn v30_repeated(m: Msg, no: u64) -> bool {
    use Msg as M;
    matches!(
        (m, no),
        (M::Biscuit, 3)
            | (M::Block, 1 | 4 | 5 | 6)
            | (M::Rule, 2 | 3)
            | (M::Check, 1)
            | (M::Predicate, 2)
            | (M::Set, 1)
            | (M::Expression, 1)
    )
}

/// Checks a message and those in it; `look` sees the fields of each one.
fn check_v30(buf: &[u8], m: Msg, look: &mut dyn FnMut(Msg, &[Field])) -> Result<(), TokenError> {
    let fields = proto_fields(buf)?;
    if matches!(m, Msg::Term | Msg::SetTerm | Msg::Op) && fields.len() != 1 {
        return Err(TokenError::Format);
    }
    if m == Msg::Set {
        // Like biscuit-go: not empty, all elements of the same type.
        let mut kinds = Vec::new();
        for f in &fields {
            let inner = match f {
                Field::Bytes(_, b) => proto_fields(b)?,
                _ => Vec::new(),
            };
            let k: Vec<u64> = inner.iter().map(Field::no).collect();
            if !kinds.contains(&k) {
                kinds.push(k);
            }
        }
        if kinds.len() != 1 {
            return Err(TokenError::Version);
        }
    }
    look(m, &fields);
    let mut seen = Vec::new();
    for f in &fields {
        let no = f.no();
        let rule = v30_rule(m, no).ok_or(TokenError::Version)?;
        let once = !v30_repeated(m, no);
        if once && seen.contains(&no) {
            return Err(TokenError::Format);
        }
        if once {
            seen.push(no);
        }
        match (rule, f) {
            (Rule::Varint, Field::Varint(..)) | (Rule::Bytes, Field::Bytes(..)) => {}
            (Rule::VarintMax(max), Field::Varint(_, v)) => {
                if *v > max {
                    return Err(TokenError::Version);
                }
            }
            (Rule::VarintOf(set), Field::Varint(_, v)) => {
                if *v > 63 || (set >> v) & 1 == 0 {
                    return Err(TokenError::Version);
                }
            }
            (Rule::Sub(sub), Field::Bytes(_, b)) => check_v30(b, sub, look)?,
            _ => return Err(TokenError::Format),
        }
    }
    Ok(())
}

/// Symbols of all blocks (field `symbols` in the block protobuf), e.g. to see whether a token
/// uses the predicate `arg` (SPEC 8.5, cache). Expects a prechecked token.
pub fn token_symbols(token: &[u8]) -> Result<Vec<String>, TokenError> {
    let mut out = Vec::new();
    for f in proto_fields(token)? {
        let Field::Bytes(2 | 3, signed) = f else {
            continue;
        };
        let block = proto_fields(signed)?
            .into_iter()
            .find_map(|f| match f {
                Field::Bytes(1, b) => Some(b),
                _ => None,
            })
            .ok_or(TokenError::Format)?;
        for f in proto_fields(block)? {
            match f {
                Field::Bytes(1, b) => {
                    out.push(String::from_utf8(b.to_vec()).map_err(|_| TokenError::Format)?)
                }
                Field::Varint(1, _) | Field::Fixed(1) => return Err(TokenError::Format),
                _ => {}
            }
        }
    }
    Ok(out)
}

/// How much more than an ordinary one a step of the library may cost with this token (SPEC 9.2, PLANUNG
/// TK7): with every fact it looks at, it copies all variables of the rule, and with them the sets they
/// stand for; `contains` reads a string to its end. 1 for an ordinary token. Expects a prechecked
/// token.
pub fn token_weight(token: &[u8]) -> Result<u64, TokenError> {
    let (mut vars, mut elems, mut longest) = (1, 0, 0);
    check_v30(token, Msg::Biscuit, &mut |m, fields| match m {
        Msg::Set => elems += fields.len(),
        Msg::Block => {
            for f in fields {
                if let Field::Bytes(1, b) = f {
                    longest = longest.max(b.len());
                }
            }
        }
        // how often a variable stands in the body
        Msg::Rule => vars = vars.max(fields.iter().map(variables_in).sum()),
        _ => {}
    })?;
    Ok(1 + (vars * vars / 256 + vars * elems / 32 + longest / 512) as u64)
}

/// The variables among the terms of a predicate in the body of a rule; 0 for its other fields.
fn variables_in(f: &Field) -> usize {
    let Field::Bytes(2, pred) = f else { return 0 };
    let is_variable = |f: &Field| match f {
        Field::Bytes(2, term) => {
            matches!(proto_fields(term).as_deref(), Ok([Field::Varint(1, _), ..]))
        }
        _ => false,
    };
    let terms = proto_fields(pred).unwrap_or_default();
    terms.iter().filter(|f| is_variable(f)).count()
}

/// First symbol of a block; 0–27 are Biscuit's fixed symbols.
const SYMBOL_OFFSET: u64 = 1024;

pub(crate) fn first_bytes<'a>(fields: &[Field<'a>], no: u64) -> Option<&'a [u8]> {
    fields.iter().find_map(|f| match f {
        Field::Bytes(n, b) if *n == no => Some(*b),
        _ => None,
    })
}

/// Revocation IDs (8.8) directly from the protobuf: the signature of each block, authority
/// first. Without checking the signatures; for data access and erasure (13.4).
pub fn token_revocation_ids(token: &[u8]) -> Result<Vec<Vec<u8>>, TokenError> {
    let top = proto_fields(token)?;
    let mut out = Vec::new();
    for no in [2, 3] {
        for f in &top {
            if let Field::Bytes(n, b) = f
                && *n == no
            {
                let sig = first_bytes(&proto_fields(b)?, 3).ok_or(TokenError::Format)?;
                out.push(sig.to_vec());
            }
        }
    }
    Ok(out)
}

/// Peer IDs from the facts `holder(hex:…)` of the authority block (SPEC 8.3, 8.10), directly from
/// the protobuf. Expects a prechecked token.
pub fn token_holders(token: &[u8]) -> Result<Vec<Vec<u8>>, TokenError> {
    let top = proto_fields(token)?;
    let signed = proto_fields(first_bytes(&top, 2).ok_or(TokenError::Format)?)?;
    let fields = proto_fields(first_bytes(&signed, 1).ok_or(TokenError::Format)?)?;
    let Some(idx) = fields
        .iter()
        .filter_map(|f| match f {
            Field::Bytes(1, b) => Some(*b),
            _ => None,
        })
        .position(|s| s == b"holder")
    else {
        return Ok(Vec::new());
    };
    let mut out = Vec::new();
    for f in &fields {
        let Field::Bytes(4, fact) = f else {
            continue;
        };
        let fact = proto_fields(fact)?;
        let Some(pred) = first_bytes(&fact, 1) else {
            continue;
        };
        let pred = proto_fields(pred)?;
        let name = pred.iter().find_map(|x| match x {
            Field::Varint(1, v) => Some(*v),
            _ => None,
        });
        let terms: Vec<&[u8]> = pred
            .iter()
            .filter_map(|x| match x {
                Field::Bytes(2, b) => Some(*b),
                _ => None,
            })
            .collect();
        if name != Some(SYMBOL_OFFSET + idx as u64) || terms.len() != 1 {
            continue;
        }
        if let Some(v) = first_bytes(&proto_fields(terms[0])?, 5) {
            out.push(v.to_vec());
        }
    }
    Ok(out)
}

/// Fixed symbols 0–27 of Biscuit v3: they are not in the symbol table of the block.
const DEFAULT_SYMBOLS: [&str; 28] = [
    "read",
    "write",
    "resource",
    "operation",
    "right",
    "time",
    "role",
    "owner",
    "tenant",
    "namespace",
    "user",
    "team",
    "service",
    "admin",
    "email",
    "group",
    "member",
    "ip_address",
    "client",
    "client_ip",
    "domain",
    "path",
    "version",
    "cluster",
    "node",
    "hostname",
    "nonce",
    "query",
];

/// The issuers a token is bound to (SPEC 8.13, PLANUNG DK33): the root IDs from the check
/// `check if mandate(hex:…)` of the authority block, also with several alternatives (`or`). It counts only under
/// a mandate of one of them. `None`: no check of this form. Directly from the protobuf: so a node knows it
/// before it asks the library, also when it admits a peer. Expects a prechecked token.
pub fn token_mandate_from(token: &[u8]) -> Result<Option<Vec<Vec<u8>>>, TokenError> {
    let top = proto_fields(token)?;
    let signed = proto_fields(first_bytes(&top, 2).ok_or(TokenError::Format)?)?;
    let block = first_bytes(&signed, 1).ok_or(TokenError::Format)?;
    let symbols = bytes_of(block, 1)?;
    let Some(idx) = symbols.iter().position(|s| *s == b"mandate") else {
        return Ok(None);
    };
    let mut out: Option<Vec<Vec<u8>>> = None;
    for check in bytes_of(block, 6)? {
        let queries = bytes_of(check, 1)?;
        let ids = queries
            .iter()
            .map(|q| mandate_in(q, SYMBOL_OFFSET + idx as u64));
        // another form: Datalog decides
        let Some(named) = ids.collect::<Result<Option<Vec<_>>, _>>()? else {
            continue;
        };
        out = Some(match out {
            Some(ids) => ids.into_iter().filter(|id| named.contains(id)).collect(),
            None => named,
        });
    }
    Ok(out)
}

/// The ID from a query that is only `mandate(hex:…)`.
fn mandate_in(query: &[u8], symbol: u64) -> Result<Option<Vec<u8>>, TokenError> {
    let ([body], []) = (&bytes_of(query, 2)?[..], &bytes_of(query, 3)?[..]) else {
        return Ok(None);
    };
    let name = proto_fields(body)?.iter().find_map(|x| match x {
        Field::Varint(1, v) => Some(*v),
        _ => None,
    });
    match bytes_of(body, 2)?[..] {
        [term] if name == Some(symbol) => {
            Ok(first_bytes(&proto_fields(term)?, 5).map(<[u8]>::to_vec))
        }
        _ => Ok(None),
    }
}

/// The contents of all fields with this number.
fn bytes_of(msg: &[u8], no: u64) -> Result<Vec<&[u8]>, TokenError> {
    let one = |f| match f {
        Field::Bytes(n, b) if n == no => Some(b),
        _ => None,
    };
    Ok(proto_fields(msg)?.into_iter().filter_map(one).collect())
}

/// Group names from the facts `group("…")` of the authority block (SPEC 8.3, PLANUNG GZ3),
/// directly from the protobuf, sorted and without duplicates. Rules, other blocks and facts
/// with other terms do not count. Expects a prechecked token.
pub fn token_groups(token: &[u8]) -> Result<Vec<String>, TokenError> {
    let top = proto_fields(token)?;
    let signed = proto_fields(first_bytes(&top, 2).ok_or(TokenError::Format)?)?;
    let fields = proto_fields(first_bytes(&signed, 1).ok_or(TokenError::Format)?)?;
    let own: Vec<String> = fields
        .iter()
        .filter_map(|f| match f {
            Field::Bytes(1, b) => Some(String::from_utf8_lossy(b).into_owned()),
            _ => None,
        })
        .collect();
    let symbol = |n: u64| -> Option<String> {
        if n < SYMBOL_OFFSET {
            DEFAULT_SYMBOLS.get(n as usize).map(|s| s.to_string())
        } else {
            own.get((n - SYMBOL_OFFSET) as usize).cloned()
        }
    };
    let mut out = std::collections::BTreeSet::new();
    for f in &fields {
        let Field::Bytes(4, fact) = f else {
            continue;
        };
        let fact = proto_fields(fact)?;
        let Some(pred) = first_bytes(&fact, 1) else {
            continue;
        };
        let pred = proto_fields(pred)?;
        let name = pred.iter().find_map(|x| match x {
            Field::Varint(1, v) => Some(*v),
            _ => None,
        });
        let terms: Vec<&[u8]> = pred
            .iter()
            .filter_map(|x| match x {
                Field::Bytes(2, b) => Some(*b),
                _ => None,
            })
            .collect();
        if name.and_then(symbol).as_deref() != Some("group") || terms.len() != 1 {
            continue;
        }
        let value = proto_fields(terms[0])?.iter().find_map(|x| match x {
            Field::Varint(3, v) => Some(*v),
            _ => None,
        });
        if let Some(s) = value.and_then(symbol) {
            out.insert(s);
        }
    }
    Ok(out.into_iter().collect())
}
