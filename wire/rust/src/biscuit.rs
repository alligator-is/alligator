//! Biscuit (SPEC 8.2): Vorprüfung eines Tokens, bevor die Biscuit-Bibliothek es sieht.

/// Grenzen der Vorprüfung (SPEC 9.2).
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct TokenLimits {
    pub max_size: usize,
    pub max_blocks: usize,
}

/// 4 KB und 8 Blöcke.
pub const DEFAULT_TOKEN_LIMITS: TokenLimits = TokenLimits {
    max_size: 4096,
    max_blocks: 8,
};

/// Einzige erlaubte Blockversion (Datalog v3.0).
pub const BLOCK_VERSION: u64 = 3;

/// Fehler der Vorprüfung.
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
            TokenError::Size => "Token zu groß",
            TokenError::Blocks => "Token hat zu viele Blöcke",
            TokenError::Version => "Block mit anderer Version als 3",
            TokenError::Format => "Token ist kein gültiges Protobuf",
        })
    }
}

impl std::error::Error for TokenError {}

enum Field<'a> {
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

fn proto_fields(buf: &[u8]) -> Result<Vec<Field<'_>>, TokenError> {
    let mut out = Vec::new();
    let mut i = 0;
    let varint = |i: &mut usize| -> Result<u64, TokenError> {
        let mut v = 0u64;
        let mut shift = 0;
        loop {
            // int64 kommt mit bis zu 10 Byte.
            if *i >= buf.len() || shift > 63 {
                return Err(TokenError::Format);
            }
            let b = buf[*i];
            *i += 1;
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

/// Prüft Größe, Zahl der Blöcke und Version jedes Blocks (SPEC 8.2), ohne Signaturen.
/// Gibt die Versionen zurück (Authority zuerst).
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
    // Die Version allein reicht nicht: biscuit-auth schreibt z. B. Arrays ([…], Datalog 3.3)
    // in Blöcke mit Version 3. Darum werden alle Felder gegen v3.0 geprüft.
    check_v30(token, Msg::Biscuit)?;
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
    Bytes,
    Sub(Msg),
}

/// Erlaubte Felder je Nachricht: Datalog v3.0 wie im Schema von biscuit-go v2.2.3.
fn v30_rule(m: Msg, no: u64) -> Option<Rule> {
    use Msg as M;
    use Rule::*;
    Some(match (m, no) {
        (M::Biscuit, 1) => Varint,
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
        (M::Binary, 1) => VarintMax(16),
        _ => return None,
    })
}

fn check_v30(buf: &[u8], m: Msg) -> Result<(), TokenError> {
    let fields = proto_fields(buf)?;
    if matches!(m, Msg::Term | Msg::SetTerm | Msg::Op) && fields.len() != 1 {
        return Err(TokenError::Format);
    }
    if m == Msg::Set {
        // Wie biscuit-go: nicht leer, alle Elemente vom gleichen Typ.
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
    for f in &fields {
        let rule = v30_rule(m, f.no()).ok_or(TokenError::Version)?;
        match (rule, f) {
            (Rule::Varint, Field::Varint(..)) | (Rule::Bytes, Field::Bytes(..)) => {}
            (Rule::VarintMax(max), Field::Varint(_, v)) => {
                if *v > max {
                    return Err(TokenError::Version);
                }
            }
            (Rule::Sub(sub), Field::Bytes(_, b)) => check_v30(b, sub)?,
            _ => return Err(TokenError::Format),
        }
    }
    Ok(())
}

/// Symbole aller Blöcke (Feld `symbols` im Block-Protobuf), z. B. um zu sehen, ob ein Token
/// das Prädikat `arg` verwendet (SPEC 8.5, Cache). Erwartet ein vorgeprüftes Token.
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

/// Erstes Symbol eines Blocks; 0–27 sind die festen Symbole von Biscuit.
const SYMBOL_OFFSET: u64 = 1024;

fn first_bytes<'a>(fields: &[Field<'a>], no: u64) -> Option<&'a [u8]> {
    fields.iter().find_map(|f| match f {
        Field::Bytes(n, b) if *n == no => Some(*b),
        _ => None,
    })
}

/// Revocation-IDs (8.8) direkt aus dem Protobuf: die Signatur jedes Blocks, Authority
/// zuerst. Ohne Prüfung der Signaturen; für Auskunft und Löschung (14.4).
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

/// Peer-IDs aus den Facts `holder(hex:…)` des Authority-Blocks (SPEC 8.3, 8.10), direkt aus
/// dem Protobuf. Erwartet ein vorgeprüftes Token.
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
