//! QR code per ISO/IEC 18004, without a library: alphanumeric or byte mode, versions 1
//! to 40, error correction L, M, Q, H, mask by the four penalty rules. Tickets in upper
//! case fit the alphanumeric mode (base32 only uses A–Z, 2–7). Same output as the former
//! TypeScript encoder (vectors/qr.json).

/// Error correction level.
#[derive(Clone, Copy, Debug, PartialEq, Eq, Default)]
pub enum Ecc {
    L,
    #[default]
    M,
    Q,
    H,
}

/// A finished QR code; `modules[y][x]` is true for a dark module.
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct Qr {
    pub version: usize,
    pub ecc: Ecc,
    pub mask: u8,
    pub size: usize,
    pub modules: Vec<Vec<bool>>,
}

/// Version and data codewords (with mode, length, terminator and pad bytes) of a text.
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct QrData {
    pub version: usize,
    pub data: Vec<u8>,
}

/// Text does not fit into a QR code.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum QrError {
    /// Number of characters (alphanumeric mode) or bytes (byte mode).
    TooLong(usize),
}

impl std::fmt::Display for QrError {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        match self {
            QrError::TooLong(count) => write!(f, "too long for a QR code ({count} characters)"),
        }
    }
}

impl std::error::Error for QrError {}

/// Characters of the alphanumeric mode; the index is the character's value.
pub const ALPHANUMERIC: &str = "0123456789ABCDEFGHIJKLMNOPQRSTUVWXYZ $%*+-./:";

fn ecc_row(ecc: Ecc) -> usize {
    match ecc {
        Ecc::L => 0,
        Ecc::M => 1,
        Ecc::Q => 2,
        Ecc::H => 3,
    }
}

/// Error correction bits in the format field.
fn ecc_format(ecc: Ecc) -> u32 {
    match ecc {
        Ecc::L => 1,
        Ecc::M => 0,
        Ecc::Q => 3,
        Ecc::H => 2,
    }
}

/// Error correction codewords per block, [level][version].
const EC_PER_BLOCK: [[i16; 41]; 4] = [
    [
        -1, 7, 10, 15, 20, 26, 18, 20, 24, 30, 18, 20, 24, 26, 30, 22, 24, 28, 30, 28, 28, 28, 28,
        30, 30, 26, 28, 30, 30, 30, 30, 30, 30, 30, 30, 30, 30, 30, 30, 30, 30,
    ],
    [
        -1, 10, 16, 26, 18, 24, 16, 18, 22, 22, 26, 30, 22, 22, 24, 24, 28, 28, 26, 26, 26, 26, 28,
        28, 28, 28, 28, 28, 28, 28, 28, 28, 28, 28, 28, 28, 28, 28, 28, 28, 28,
    ],
    [
        -1, 13, 22, 18, 26, 18, 24, 18, 22, 20, 24, 28, 26, 24, 20, 30, 24, 28, 28, 26, 30, 28, 30,
        30, 30, 30, 28, 30, 30, 30, 30, 30, 30, 30, 30, 30, 30, 30, 30, 30, 30,
    ],
    [
        -1, 17, 28, 22, 16, 22, 28, 26, 26, 24, 28, 24, 28, 22, 24, 24, 30, 28, 28, 26, 28, 30, 24,
        30, 30, 30, 30, 30, 30, 30, 30, 30, 30, 30, 30, 30, 30, 30, 30, 30, 30,
    ],
];

/// Number of blocks, [level][version].
const BLOCKS: [[i16; 41]; 4] = [
    [
        -1, 1, 1, 1, 1, 1, 2, 2, 2, 2, 4, 4, 4, 4, 4, 6, 6, 6, 6, 7, 8, 8, 9, 9, 10, 12, 12, 12,
        13, 14, 15, 16, 17, 18, 19, 19, 20, 21, 22, 24, 25,
    ],
    [
        -1, 1, 1, 1, 2, 2, 4, 4, 4, 5, 5, 5, 8, 9, 9, 10, 10, 11, 13, 14, 16, 17, 17, 18, 20, 21,
        23, 25, 26, 28, 29, 31, 33, 35, 37, 38, 40, 43, 45, 47, 49,
    ],
    [
        -1, 1, 1, 2, 2, 4, 4, 6, 6, 8, 8, 8, 10, 12, 16, 12, 17, 16, 18, 21, 20, 23, 23, 25, 27,
        29, 34, 34, 35, 38, 40, 43, 45, 48, 51, 53, 56, 59, 62, 65, 68,
    ],
    [
        -1, 1, 1, 2, 4, 4, 4, 5, 6, 8, 8, 11, 11, 16, 16, 18, 16, 19, 21, 25, 25, 25, 34, 30, 32,
        35, 37, 40, 42, 45, 48, 51, 54, 57, 60, 63, 66, 70, 74, 77, 81,
    ],
];

fn ec_per_block(ecc: Ecc, ver: usize) -> usize {
    EC_PER_BLOCK[ecc_row(ecc)][ver] as usize
}

fn blocks(ecc: Ecc, ver: usize) -> usize {
    BLOCKS[ecc_row(ecc)][ver] as usize
}

/// Modules for data and error correction (without function patterns, format, version).
pub fn raw_data_modules(ver: usize) -> usize {
    let mut r = (16 * ver + 128) * ver + 64;
    if ver >= 2 {
        let n = ver / 7 + 2;
        r -= (25 * n - 10) * n - 55;
        if ver >= 7 {
            r -= 36;
        }
    }
    r
}

/// Data codewords of a version (1 to 40) and level.
pub fn data_codewords(ver: usize, ecc: Ecc) -> usize {
    raw_data_modules(ver) / 8 - ec_per_block(ecc, ver) * blocks(ecc, ver)
}

/// Centers of the alignment patterns (rows and columns) of a version.
pub fn alignment_positions(ver: usize) -> Vec<usize> {
    if ver == 1 {
        return Vec::new();
    }
    let n = ver / 7 + 2;
    let step = if ver == 32 {
        26
    } else {
        (ver * 4 + 4).div_ceil(n * 2 - 2) * 2
    };
    let mut out = vec![6];
    let mut pos = ver * 4 + 17 - 7;
    while out.len() < n {
        out.insert(1, pos);
        pos -= step;
    }
    out
}

/// Multiplication in GF(256) with x^8 + x^4 + x^3 + x^2 + 1.
fn gf_mul(a: u8, b: u8) -> u8 {
    let (a, b) = (u32::from(a), u32::from(b));
    let mut r: u32 = 0;
    for i in (0..8).rev() {
        r = (r << 1) ^ ((r >> 7) * 0x11d);
        r ^= ((b >> i) & 1) * a;
    }
    (r & 0xff) as u8
}

/// Remainder of the division by the generator polynomial of degree `degree` (error
/// correction of a block).
pub fn reed_solomon(data: &[u8], degree: usize) -> Vec<u8> {
    // Generator (x − α^0)…(x − α^(degree−1)), highest coefficient (1) omitted
    let mut generator = vec![0u8; degree];
    generator[degree - 1] = 1;
    let mut root = 1u8;
    for _ in 0..degree {
        for j in 0..degree {
            generator[j] = gf_mul(generator[j], root);
            if j + 1 < degree {
                generator[j] ^= generator[j + 1];
            }
        }
        root = gf_mul(root, 2);
    }
    let mut rem = vec![0u8; degree];
    for &b in data {
        let f = b ^ rem.remove(0);
        rem.push(0);
        for (r, &g) in rem.iter_mut().zip(&generator) {
            *r ^= gf_mul(g, f);
        }
    }
    rem
}

fn char_count_bits(alnum: bool, ver: usize) -> usize {
    match (alnum, ver) {
        (true, ..=9) => 9,
        (true, ..=26) => 11,
        (true, _) => 13,
        (false, ..=9) => 8,
        (false, _) => 16,
    }
}

fn alnum_value(c: u8) -> u32 {
    ALPHANUMERIC.bytes().position(|a| a == c).unwrap_or(0) as u32
}

fn put(bits: &mut Vec<u8>, value: u32, n: usize) {
    for i in (0..n).rev() {
        bits.push(((value >> i) & 1) as u8);
    }
}

/// Version and data codewords (with mode, length, terminator and pad bytes) for a text;
/// the smallest version that fits.
pub fn qr_data(text: &str, ecc: Ecc) -> Result<QrData, QrError> {
    let alnum = text.chars().all(|c| ALPHANUMERIC.contains(c));
    // Alphanumeric text is ASCII, so bytes and characters coincide.
    let bytes = text.as_bytes();
    let count = bytes.len();
    let data_bits = if alnum {
        11 * (count / 2) + 6 * (count % 2)
    } else {
        8 * count
    };
    let version = (1..=40)
        .find(|&v| 4 + char_count_bits(alnum, v) + data_bits <= data_codewords(v, ecc) * 8)
        .ok_or(QrError::TooLong(count))?;
    let mut bits: Vec<u8> = Vec::new();
    put(&mut bits, if alnum { 0b0010 } else { 0b0100 }, 4);
    put(&mut bits, count as u32, char_count_bits(alnum, version));
    if alnum {
        for pair in bytes.chunks(2) {
            match pair {
                [a, b] => put(&mut bits, alnum_value(*a) * 45 + alnum_value(*b), 11),
                [a] => put(&mut bits, alnum_value(*a), 6),
                _ => {}
            }
        }
    } else {
        for &b in bytes {
            put(&mut bits, u32::from(b), 8);
        }
    }
    let cap = data_codewords(version, ecc) * 8;
    let terminator = 4.min(cap - bits.len());
    put(&mut bits, 0, terminator);
    let fill = (8 - bits.len() % 8) % 8;
    put(&mut bits, 0, fill);
    let mut data: Vec<u8> = bits
        .chunks(8)
        .map(|c| c.iter().fold(0u8, |a, &b| (a << 1) | b))
        .collect();
    let mut pad = 0xecu8;
    while data.len() < cap / 8 {
        data.push(pad);
        pad ^= 0xec ^ 0x11;
    }
    Ok(QrData { version, data })
}

/// Splits data codewords into blocks, appends error correction and interleaves.
pub fn interleave(data: &[u8], version: usize, ecc: Ecc) -> Vec<u8> {
    let n = blocks(ecc, version);
    let ec_len = ec_per_block(ecc, version);
    let raw = raw_data_modules(version) / 8;
    let short = n - raw % n;
    let short_len = raw / n - ec_len;
    let mut blks: Vec<(&[u8], Vec<u8>)> = Vec::with_capacity(n);
    let mut k = 0;
    for i in 0..n {
        let len = short_len + usize::from(i >= short);
        let d = &data[k.min(data.len())..(k + len).min(data.len())];
        k += d.len();
        blks.push((d, reed_solomon(d, ec_len)));
    }
    let mut out = Vec::with_capacity(raw);
    for i in 0..=short_len {
        for (d, _) in &blks {
            if i < d.len() {
                out.push(d[i]);
            }
        }
    }
    for i in 0..ec_len {
        for (_, ec) in &blks {
            out.push(ec[i]);
        }
    }
    out
}

/// 15 format bits (level, mask, BCH, XOR 0x5412).
pub fn format_bits(ecc: Ecc, mask: u8) -> u32 {
    let d = (ecc_format(ecc) << 3) | u32::from(mask);
    let mut r = d;
    for _ in 0..10 {
        r = (r << 1) ^ ((r >> 9) * 0x537);
    }
    ((d << 10) | r) ^ 0x5412
}

/// 18 version bits (from version 7).
pub fn version_bits(ver: usize) -> u32 {
    let v = ver as u32;
    let mut r = v;
    for _ in 0..12 {
        r = (r << 1) ^ ((r >> 11) * 0x1f25);
    }
    (v << 12) | r
}

fn mask_bit(mask: u8, x: usize, y: usize) -> bool {
    match mask {
        0 => (x + y).is_multiple_of(2),
        1 => y.is_multiple_of(2),
        2 => x.is_multiple_of(3),
        3 => (x + y).is_multiple_of(3),
        4 => (x / 3 + y / 2).is_multiple_of(2),
        5 => (x * y) % 2 + (x * y) % 3 == 0,
        6 => ((x * y) % 2 + (x * y) % 3).is_multiple_of(2),
        _ => ((x + y) % 2 + (x * y) % 3).is_multiple_of(2),
    }
}

/// Modules under construction; `func` marks function patterns, format and version.
struct Grid {
    size: usize,
    m: Vec<Vec<bool>>,
    func: Vec<Vec<bool>>,
}

fn set_fn(g: &mut Grid, x: usize, y: usize, dark: bool) {
    g.m[y][x] = dark;
    g.func[y][x] = true;
}

fn draw_format(g: &mut Grid, ecc: Ecc, mask: u8) {
    let bits = format_bits(ecc, mask);
    let bit = |i: usize| (bits >> i) & 1 == 1;
    let size = g.size;
    for i in 0..=5 {
        set_fn(g, 8, i, bit(i));
    }
    set_fn(g, 8, 7, bit(6));
    set_fn(g, 8, 8, bit(7));
    set_fn(g, 7, 8, bit(8));
    for i in 9..15 {
        set_fn(g, 14 - i, 8, bit(i));
    }
    for i in 0..8 {
        set_fn(g, size - 1 - i, 8, bit(i));
    }
    for i in 8..15 {
        set_fn(g, 8, size - 15 + i, bit(i));
    }
    set_fn(g, 8, size - 8, true); // dark module
}

fn function_patterns(version: usize) -> Grid {
    let size = version * 4 + 17;
    let mut g = Grid {
        size,
        m: vec![vec![false; size]; size],
        func: vec![vec![false; size]; size],
    };
    for i in 0..size {
        set_fn(&mut g, 6, i, i.is_multiple_of(2));
        set_fn(&mut g, i, 6, i.is_multiple_of(2));
    }
    let s = size as isize;
    for (cx, cy) in [(3, 3), (s - 4, 3), (3, s - 4)] {
        for dy in -4isize..=4 {
            for dx in -4isize..=4 {
                let (x, y) = (cx + dx, cy + dy);
                if x < 0 || y < 0 || x >= s || y >= s {
                    continue;
                }
                let d = dx.abs().max(dy.abs());
                set_fn(&mut g, x as usize, y as usize, d != 2 && d != 4);
            }
        }
    }
    let al = alignment_positions(version);
    let last = al.len().saturating_sub(1);
    for i in 0..al.len() {
        for j in 0..al.len() {
            if (i == 0 && j == 0) || (i == 0 && j == last) || (i == last && j == 0) {
                continue;
            }
            for dy in -2isize..=2 {
                for dx in -2isize..=2 {
                    let x = (al[i] as isize + dx) as usize;
                    let y = (al[j] as isize + dy) as usize;
                    set_fn(&mut g, x, y, dx.abs().max(dy.abs()) != 1);
                }
            }
        }
    }
    draw_format(&mut g, Ecc::L, 0); // reserved; real bits per mask
    if version >= 7 {
        let bits = version_bits(version);
        for i in 0..18 {
            let dark = (bits >> i) & 1 == 1;
            let a = size - 11 + i % 3;
            let b = i / 3;
            set_fn(&mut g, a, b, dark);
            set_fn(&mut g, b, a, dark);
        }
    }
    g
}

fn draw_codewords(g: &mut Grid, cw: &[u8]) {
    let mut i = 0;
    let mut right = g.size as isize - 1;
    while right >= 1 {
        if right == 6 {
            right = 5;
        }
        let r = right as usize;
        for vert in 0..g.size {
            for j in 0..2 {
                let x = r - j;
                let up = (r + 1) & 2 == 0;
                let y = if up { g.size - 1 - vert } else { vert };
                if !g.func[y][x] && i < cw.len() * 8 {
                    g.m[y][x] = (cw[i >> 3] >> (7 - (i & 7))) & 1 == 1;
                    i += 1;
                }
            }
        }
        right -= 2;
    }
}

fn apply_mask(g: &mut Grid, mask: u8) {
    for y in 0..g.size {
        for x in 0..g.size {
            if !g.func[y][x] && mask_bit(mask, x, y) {
                g.m[y][x] = !g.m[y][x];
            }
        }
    }
}

/// Penalty points by the four rules (runs, 2×2 blocks, finder-like patterns, ratio).
pub fn penalty(m: &[Vec<bool>]) -> i64 {
    let size = m.len();
    let mut p: i64 = 0;
    let mut lines: Vec<Vec<bool>> = m.to_vec();
    for x in 0..size {
        lines.push(m.iter().map(|r| r[x]).collect());
    }
    const PAT: [bool; 7] = [true, false, true, true, true, false, true];
    for l in &lines {
        let mut run: i64 = 1;
        for i in 1..=size {
            if i < size && l[i] == l[i - 1] {
                run += 1;
            } else {
                if run >= 5 {
                    p += 3 + run - 5;
                }
                run = 1;
            }
        }
        let light = |from: isize| {
            (0..4).all(|k| {
                let i = from + k;
                i < 0 || i >= size as isize || !l[i as usize]
            })
        };
        for i in 0..(size + 1).saturating_sub(7) {
            if PAT.iter().enumerate().any(|(k, &v)| l[i + k] != v) {
                continue;
            }
            if light(i as isize - 4) {
                p += 40;
            }
            if light(i as isize + 7) {
                p += 40;
            }
        }
    }
    for y in 0..size.saturating_sub(1) {
        for x in 0..size - 1 {
            let c = m[y][x];
            if m[y][x + 1] == c && m[y + 1][x] == c && m[y + 1][x + 1] == c {
                p += 3;
            }
        }
    }
    let dark: i64 = m
        .iter()
        .map(|r| r.iter().filter(|&&b| b).count() as i64)
        .sum();
    let total = (size * size) as i64;
    if total > 0 {
        let diff = (dark * 20 - total * 10).abs();
        p += ((diff + total - 1) / total - 1) * 10;
    }
    p
}

/// QR code for a text: the smallest fitting version, the mask with the fewest penalty
/// points (the lowest mask number on a tie).
pub fn qr_encode(text: &str, ecc: Ecc) -> Result<Qr, QrError> {
    let QrData { version, data } = qr_data(text, ecc)?;
    let cw = interleave(&data, version, ecc);
    let mut best: Option<(u8, Vec<Vec<bool>>, i64)> = None;
    for mask in 0..8u8 {
        let mut g = function_patterns(version);
        draw_codewords(&mut g, &cw);
        apply_mask(&mut g, mask);
        draw_format(&mut g, ecc, mask);
        let p = penalty(&g.m);
        if best.as_ref().is_none_or(|b| p < b.2) {
            best = Some((mask, g.m, p));
        }
    }
    let (mask, modules, _) = best.expect("eight masks tried");
    Ok(Qr {
        version,
        ecc,
        mask,
        size: version * 4 + 17,
        modules,
    })
}

/// For the terminal with half blocks (two module rows per line) and a quiet zone of 4
/// modules. `dark_background` = true: light modules are drawn as blocks (default of the
/// CLI); false for a light background (`--light`), dark modules are drawn.
pub fn qr_terminal(q: &Qr, dark_background: bool) -> String {
    let quiet = 4;
    let n = q.size + 2 * quiet;
    let light = |x: usize, y: usize| {
        let d = x >= quiet
            && y >= quiet
            && x - quiet < q.size
            && y - quiet < q.size
            && q.modules[y - quiet][x - quiet];
        if dark_background { !d } else { d }
    };
    let mut rows: Vec<String> = Vec::new();
    for y in (0..n).step_by(2) {
        let mut s = String::new();
        for x in 0..n {
            let top = light(x, y);
            let bottom = y + 1 < n && light(x, y + 1);
            s.push(match (top, bottom) {
                (true, true) => '█',
                (true, false) => '▀',
                (false, true) => '▄',
                (false, false) => ' ',
            });
        }
        rows.push(s);
    }
    rows.join("\n")
}

/// As SVG with a quiet zone of 4 modules: one path of the dark modules, `viewBox` in
/// modules, so it scales without blur. Black on white, as cameras expect.
pub fn qr_svg(q: &Qr) -> String {
    let quiet = 4;
    let n = q.size + 2 * quiet;
    let mut path = String::new();
    for (y, row) in q.modules.iter().enumerate() {
        let mut x = 0;
        while x < row.len() {
            if !row[x] {
                x += 1;
                continue;
            }
            let start = x;
            while x < row.len() && row[x] {
                x += 1;
            }
            path.push_str(&format!(
                "M{} {}h{}v1h-{}z",
                start + quiet,
                y + quiet,
                x - start,
                x - start
            ));
        }
    }
    format!(
        "<svg xmlns=\"http://www.w3.org/2000/svg\" viewBox=\"0 0 {n} {n}\" shape-rendering=\"crispEdges\"><rect width=\"{n}\" height=\"{n}\" fill=\"#fff\"/><path d=\"{path}\" fill=\"#000\"/></svg>"
    )
}
