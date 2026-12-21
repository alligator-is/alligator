//! QR encoder (ISO/IEC 18004): values from the standard, an independent decoder and
//! vectors/qr.json from the former TypeScript encoder.
use alligator::qr::*;
use alligator::{Profile, Ticket, create_identity, parse_multiaddr, ticket_text};
use serde_json::Value as J;

#[test]
fn values_from_the_standard() {
    // Format bits (table in ISO/IEC 18004, levels L and M)
    let l = [
        "111011111000100",
        "111001011110011",
        "111110110101010",
        "111100010011101",
        "110011000101111",
        "110001100011000",
        "110110001000001",
        "110100101110110",
    ];
    let m = [
        "101010000010010",
        "101000100100101",
        "101111001111100",
        "101101101001011",
        "100010111111001",
        "100000011001110",
        "100111110010111",
        "100101010100000",
    ];
    for mask in 0..8u8 {
        assert_eq!(
            format!("{:015b}", format_bits(Ecc::L, mask)),
            l[mask as usize]
        );
        assert_eq!(
            format!("{:015b}", format_bits(Ecc::M, mask)),
            m[mask as usize]
        );
    }
    assert_eq!(format!("{:018b}", version_bits(7)), "000111110010010100");
    assert_eq!(alignment_positions(1), Vec::<usize>::new());
    assert_eq!(alignment_positions(2), [6, 18]);
    assert_eq!(alignment_positions(7), [6, 22, 38]);
    assert_eq!(alignment_positions(14), [6, 26, 46, 66]);
    assert_eq!(alignment_positions(20), [6, 34, 62, 90]);
    assert_eq!(alignment_positions(32), [6, 34, 60, 86, 112, 138]);
    assert_eq!(alignment_positions(40), [6, 30, 58, 86, 114, 142, 170]);
    let cap = [
        (1, Ecc::L, 19),
        (1, Ecc::M, 16),
        (1, Ecc::Q, 13),
        (1, Ecc::H, 9),
        (5, Ecc::Q, 62),
        (7, Ecc::L, 156),
        (10, Ecc::M, 216),
        (20, Ecc::M, 669),
        (40, Ecc::L, 2956),
        (40, Ecc::M, 2334),
        (40, Ecc::Q, 1666),
        (40, Ecc::H, 1276),
    ];
    for (v, e, n) in cap {
        assert_eq!(data_codewords(v, e), n, "{v}-{e:?}");
    }
    // Example "HELLO WORLD", 1-Q
    let d = qr_data("HELLO WORLD", Ecc::Q).unwrap();
    assert_eq!(d.version, 1);
    assert_eq!(
        d.data,
        [32, 91, 11, 120, 209, 114, 220, 77, 67, 64, 236, 17, 236]
    );
    assert_eq!(
        reed_solomon(&d.data, 13),
        [168, 72, 22, 82, 217, 54, 156, 0, 46, 15, 180, 122, 16]
    );
    assert_eq!(ALPHANUMERIC.len(), 45);
    assert_eq!(Ecc::default(), Ecc::M);
}

#[test]
fn too_long() {
    let e = qr_encode(&"7".repeat(4297), Ecc::L).unwrap_err();
    assert_eq!(e, QrError::TooLong(4297));
    assert_eq!(e.to_string(), "too long for a QR code (4297 characters)");
    // Byte mode counts bytes: 1274 × "ü" = 2548 bytes > 1273 (byte capacity of 40-H)
    let e = qr_data(&"ü".repeat(1274), Ecc::H).unwrap_err();
    assert_eq!(e, QrError::TooLong(2548));
    assert_eq!(qr_encode(&"7".repeat(4296), Ecc::L).unwrap().version, 40);
}

// ---------------------------------------------------------------------------
// Independent decoder for checking (own GF tables, own function areas)

fn gf_tables() -> ([u8; 255], [u8; 256]) {
    let mut exp = [0u8; 255];
    let mut log = [0u8; 256];
    let mut x: u32 = 1;
    for (i, e) in exp.iter_mut().enumerate() {
        *e = x as u8;
        log[x as usize] = i as u8;
        x <<= 1;
        if x & 0x100 != 0 {
            x ^= 0x11d;
        }
    }
    (exp, log)
}

fn decode(q: &Qr, blocks_of: (usize, usize)) -> String {
    let (exp, log) = gf_tables();
    let n = q.size;
    let v = (n - 17) / 4;
    let at = |x: usize, y: usize| q.modules[y][x];
    // Format from the first copy
    let mut pos: Vec<(usize, usize)> = (0..=5).map(|i| (8, i)).collect();
    pos.extend([(8, 7), (8, 8), (7, 8)]);
    pos.extend((9..15).map(|i| (14 - i, 8)));
    let f = pos
        .iter()
        .enumerate()
        .fold(0u32, |f, (i, &(x, y))| f | (u32::from(at(x, y)) << i));
    let mut found = None;
    for e in [Ecc::L, Ecc::M, Ecc::Q, Ecc::H] {
        for m in 0..8u8 {
            if format_bits(e, m) == f {
                found = Some((e, m));
            }
        }
    }
    let (_ecc, mask) = found.expect("format not readable");
    // Function areas
    let al = alignment_positions(v);
    let last = al.last().copied();
    let is_fn = |x: usize, y: usize| {
        if (x < 9 && y < 9) || (x >= n - 8 && y < 9) || (x < 9 && y >= n - 8) {
            return true;
        }
        if x == 6 || y == 6 {
            return true;
        }
        if v >= 7 && ((x >= n - 11 && x < n - 8 && y < 6) || (y >= n - 11 && y < n - 8 && x < 6)) {
            return true;
        }
        for &ax in &al {
            for &ay in &al {
                if (ax == 6 && ay == 6)
                    || (ax == 6 && Some(ay) == last)
                    || (Some(ax) == last && ay == 6)
                {
                    continue;
                }
                if x.abs_diff(ax) <= 2 && y.abs_diff(ay) <= 2 {
                    return true;
                }
            }
        }
        false
    };
    let mask_fn = |x: usize, y: usize| match mask {
        0 => (x + y).is_multiple_of(2),
        1 => y.is_multiple_of(2),
        2 => x.is_multiple_of(3),
        3 => (x + y).is_multiple_of(3),
        4 => (y / 2 + x / 3).is_multiple_of(2),
        5 => (x * y) % 2 + (x * y) % 3 == 0,
        6 => ((x * y) % 2 + (x * y) % 3).is_multiple_of(2),
        _ => ((x + y) % 2 + (x * y) % 3).is_multiple_of(2),
    };
    // Bits in zigzag: column pairs from the right, alternately upwards and downwards
    let mut bits: Vec<u8> = Vec::new();
    let mut upward = true;
    let mut col = n as isize - 1;
    while col > 0 {
        if col == 6 {
            col -= 1;
        }
        let c = col as usize;
        for k in 0..n {
            let y = if upward { n - 1 - k } else { k };
            for x in [c, c - 1] {
                if !is_fn(x, y) {
                    bits.push(u8::from(at(x, y) != mask_fn(x, y)));
                }
            }
        }
        upward = !upward;
        col -= 2;
    }
    let cw: Vec<u8> = bits
        .as_chunks::<8>()
        .0
        .iter()
        .map(|c| c.iter().fold(0u8, |a, &b| (a << 1) | b))
        .collect();
    // De-interleave blocks and check each with syndromes
    let (nb, ec_len) = blocks_of;
    let total = cw.len();
    let short = nb - total % nb;
    let short_len = total / nb;
    let mut blocks: Vec<Vec<u8>> = vec![Vec::new(); nb];
    let mut k = 0;
    for _ in 0..short_len - ec_len {
        for b in blocks.iter_mut() {
            b.push(cw[k]);
            k += 1;
        }
    }
    for b in blocks.iter_mut().skip(short) {
        b.push(cw[k]);
        k += 1;
    }
    for _ in 0..ec_len {
        for b in blocks.iter_mut() {
            b.push(cw[k]);
            k += 1;
        }
    }
    let mut data: Vec<u8> = Vec::new();
    for blk in &blocks {
        for i in 0..ec_len {
            let mut s = 0u8;
            for &c in blk {
                s = (if s == 0 {
                    0
                } else {
                    exp[(log[s as usize] as usize + i) % 255]
                }) ^ c;
            }
            assert_eq!(s, 0, "syndrome not zero");
        }
        data.extend_from_slice(&blk[..blk.len() - ec_len]);
    }
    // Read the segment
    let db: Vec<u32> = data
        .iter()
        .flat_map(|&b| (0..8).rev().map(move |i| u32::from((b >> i) & 1)))
        .collect();
    let mut p = 0;
    let mut read = |len: usize| {
        let mut x = 0u32;
        for _ in 0..len {
            x = (x << 1) | db[p];
            p += 1;
        }
        x as usize
    };
    let alnum = ALPHANUMERIC.as_bytes();
    let mode_bits = read(4);
    if mode_bits == 0b0010 {
        let count = read(if v < 10 {
            9
        } else if v < 27 {
            11
        } else {
            13
        });
        let mut s = String::new();
        let mut i = 0;
        while i + 1 < count {
            let x = read(11);
            s.push(alnum[x / 45] as char);
            s.push(alnum[x % 45] as char);
            i += 2;
        }
        if count % 2 == 1 {
            s.push(alnum[read(6)] as char);
        }
        return s;
    }
    assert_eq!(mode_bits, 0b0100);
    let count = read(if v < 10 { 8 } else { 16 });
    let bytes: Vec<u8> = (0..count).map(|_| read(8) as u8).collect();
    String::from_utf8(bytes).unwrap()
}

/// Blocks and correction length per block, independent of the encoder's tables.
fn blocks_known(version: usize, ecc: Ecc) -> Option<(usize, usize)> {
    Some(match (version, ecc) {
        (1, Ecc::M) => (1, 10),
        (2, Ecc::M) => (1, 16),
        (3, Ecc::M) => (1, 26),
        (4, Ecc::M) => (2, 18),
        (5, Ecc::M) => (2, 24),
        (6, Ecc::M) => (4, 16),
        (7, Ecc::M) => (4, 18),
        (8, Ecc::M) => (4, 22),
        (9, Ecc::M) => (5, 22),
        (10, Ecc::M) => (5, 26),
        (1, Ecc::L) => (1, 7),
        (3, Ecc::L) => (1, 15),
        (5, Ecc::L) => (1, 26),
        (6, Ecc::L) => (2, 18),
        (1, Ecc::Q) => (1, 13),
        (1, Ecc::H) => (1, 17),
        (2, Ecc::H) => (1, 28),
        _ => return None,
    })
}

#[test]
fn encode_and_read_back_independently() {
    let id = create_identity(&[1u8; 32], Profile::Classic).unwrap();
    let ticket = ticket_text(&Ticket {
        peer_id: id.peer_id.clone(),
        addrs: vec![parse_multiaddr("/ip4/203.0.113.7/tcp/4100").unwrap()],
        static_ek: None,
    })
    .unwrap()
    .to_uppercase();
    let cases: Vec<(String, Ecc)> = vec![
        ("HELLO WORLD".into(), Ecc::M),
        ("HELLO WORLD".into(), Ecc::L),
        ("HELLO WORLD".into(), Ecc::Q),
        ("HELLO WORLD".into(), Ecc::H),
        (ticket.clone(), Ecc::M),
        (ticket.to_lowercase(), Ecc::M),
        ("A".repeat(300), Ecc::M),
        ("7".repeat(140), Ecc::L),
        ("Grüezi – ein Ticket".into(), Ecc::M),
    ];
    for (text, ecc) in cases {
        let q = qr_encode(&text, ecc).unwrap();
        assert_eq!(q.ecc, ecc);
        assert_eq!(q.size, q.version * 4 + 17);
        assert_eq!(q.modules.len(), q.size);
        let key = blocks_known(q.version, ecc)
            .unwrap_or_else(|| panic!("block table for {}-{ecc:?} missing in the test", q.version));
        let short: String = text.chars().take(20).collect();
        assert_eq!(decode(&q, key), text, "{short} {}-{ecc:?}", q.version);
    }
}

fn ecc_of(s: &str) -> Ecc {
    match s {
        "L" => Ecc::L,
        "M" => Ecc::M,
        "Q" => Ecc::Q,
        "H" => Ecc::H,
        _ => panic!("unknown ecc {s}"),
    }
}

#[test]
fn vectors_from_typescript() {
    let raw = std::fs::read_to_string(concat!(
        env!("CARGO_MANIFEST_DIR"),
        "/../spec/vectors/qr.json"
    ))
    .unwrap();
    let v: J = serde_json::from_str(&raw).unwrap();
    let vectors = v["vectors"].as_array().unwrap();
    assert!(vectors.len() >= 8);
    for x in vectors {
        let name = x["name"].as_str().unwrap();
        let ecc = ecc_of(x["ecc"].as_str().unwrap());
        let q = qr_encode(x["text"].as_str().unwrap(), ecc).unwrap();
        assert_eq!(q.version as u64, x["version"].as_u64().unwrap(), "{name}");
        assert_eq!(q.size as u64, x["size"].as_u64().unwrap(), "{name}");
        assert_eq!(u64::from(q.mask), x["mask"].as_u64().unwrap(), "{name}");
        let rows: Vec<String> = q
            .modules
            .iter()
            .map(|r| r.iter().map(|&b| if b { '1' } else { '0' }).collect())
            .collect();
        let want: Vec<&str> = x["modules"]
            .as_array()
            .unwrap()
            .iter()
            .map(|r| r.as_str().unwrap())
            .collect();
        assert_eq!(rows, want, "{name}");
        assert_eq!(
            qr_terminal(&q, true),
            x["terminal_dark"].as_str().unwrap(),
            "{name}"
        );
        assert_eq!(
            qr_terminal(&q, false),
            x["terminal_light"].as_str().unwrap(),
            "{name}"
        );
    }
}

#[test]
fn svg_has_every_dark_module_once() {
    let q = qr_encode("ALG1HELLO", Ecc::M).unwrap();
    let svg = qr_svg(&q);
    let n = q.size + 8;
    assert!(svg.starts_with(&format!(
        "<svg xmlns=\"http://www.w3.org/2000/svg\" viewBox=\"0 0 {n} {n}\""
    )));
    // every run "M x y h w v1 h-w z" covers w dark modules of one row
    let path = svg
        .split(" d=\"")
        .nth(1)
        .unwrap()
        .split('"')
        .next()
        .unwrap();
    let mut dark = vec![vec![false; q.size]; q.size];
    for run in path.split('M').filter(|r| !r.is_empty()) {
        let (pos, rest) = run.split_once('h').unwrap();
        let (x, y) = pos.split_once(' ').unwrap();
        let w: usize = rest.split('v').next().unwrap().parse().unwrap();
        let (x, y): (usize, usize) = (x.parse().unwrap(), y.parse().unwrap());
        for i in 0..w {
            assert!(!dark[y - 4][x - 4 + i]);
            dark[y - 4][x - 4 + i] = true;
        }
    }
    assert_eq!(dark, q.modules);
}
