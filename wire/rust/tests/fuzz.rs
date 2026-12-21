//! Fuzzing der Decoder und des Automaten (Phase 2, Schritt 2.7) auf stabilem Rust, ohne
//! zusätzliche Crate: ein kleiner Mutator über die Testvektoren als Startkorpus. Der
//! Zufall ist geseedet, jeder Fund lässt sich mit demselben Seed nachstellen.
//!
//!     FUZZ_ITERS=200000 FUZZ_SEED=7 cargo test --release --test fuzz
//!
//! Geprüft wird: kein `panic`, und was ein Decoder annimmt, codiert der Encoder wieder
//! zu genau denselben Bytes (SPEC 5.4); beim HELLO, dass es stabil codiert (SPEC 4: der
//! Empfänger ignoriert Inhalt und Länge von `pad`).

use alligator_wire::*;
use serde_json::Value as J;
use std::panic::{AssertUnwindSafe, catch_unwind};

fn iters() -> usize {
    std::env::var("FUZZ_ITERS")
        .ok()
        .and_then(|s| s.parse().ok())
        .unwrap_or(20_000)
}

fn seed() -> u32 {
    std::env::var("FUZZ_SEED")
        .ok()
        .and_then(|s| s.parse().ok())
        .unwrap_or(1)
}

/// xorshift32, geseedet (dieselbe Folge wie im TS-Fuzzer)
struct Rng(u32);

impl Rng {
    fn next(&mut self) -> u32 {
        let mut x = self.0;
        x ^= x << 13;
        x ^= x >> 17;
        x ^= x << 5;
        self.0 = x;
        x
    }
    fn below(&mut self, n: usize) -> usize {
        self.next() as usize % n.max(1)
    }
}

fn vector_hex(file: &str, field: &str, lists: &[&str]) -> Vec<Vec<u8>> {
    let p = format!("{}/../vectors/{file}", env!("CARGO_MANIFEST_DIR"));
    let doc: J = serde_json::from_str(&std::fs::read_to_string(p).unwrap()).unwrap();
    let mut out = Vec::new();
    for l in lists {
        for it in doc[l].as_array().unwrap() {
            if let Some(h) = it[field].as_str() {
                out.push(hex::decode(h).unwrap());
            }
        }
    }
    out
}

/// Bytes, die in CBOR-Köpfen und Frames oft eine Bedeutung haben
const INTERESTING: [u8; 26] = [
    0x00, 0x01, 0x17, 0x18, 0x19, 0x1a, 0x1b, 0x1c, 0x1f, 0x40, 0x5f, 0x60, 0x7f, 0x80, 0x9f, 0xa0,
    0xbf, 0xc0, 0xf4, 0xf5, 0xf6, 0xf7, 0xf9, 0xfa, 0xfb, 0xff,
];

/// Wendet 1–4 zufällige Änderungen auf eine Kopie an.
fn mutate(r: &mut Rng, seeds: &[Vec<u8>], b: &[u8]) -> Vec<u8> {
    let mut a = b.to_vec();
    for _ in 0..1 + r.below(4) {
        let pos = r.below(a.len());
        match r.next() % 8 {
            0 if !a.is_empty() => a[pos] ^= 1 << (r.next() % 8),
            1 if !a.is_empty() => a[pos] = INTERESTING[r.below(INTERESTING.len())],
            2 => a.insert(pos.min(a.len()), r.next() as u8),
            3 if !a.is_empty() => {
                let end = (pos + 1 + r.below(4)).min(a.len());
                a.drain(pos..end);
            }
            4 => a.truncate(pos),
            5 => {
                let o = &seeds[r.below(seeds.len())];
                let from = r.below(o.len()).min(o.len());
                let end = (from + 1 + r.below(16)).min(o.len());
                let at = pos.min(a.len());
                a.splice(at..at, o[from..end].iter().copied());
            }
            6 if !a.is_empty() => {
                let end = (pos + 1 + r.below(8)).min(a.len());
                let chunk = a[pos..end].to_vec();
                a.splice(pos..pos, chunk);
            }
            _ if !a.is_empty() => a[pos] = r.next() as u8,
            _ => {}
        }
    }
    a
}

/// Lässt `check` über Seeds und Mutationen laufen. `check` gibt die neu codierten Bytes
/// zurück (None = abgelehnt); ein `panic` gilt als Fund.
fn fuzz(name: &str, seeds: &[Vec<u8>], check: impl Fn(&[u8], u32) -> Option<Vec<u8>>) {
    let mut r = Rng(seed());
    let mut accepted = 0;
    for i in 0..iters() + seeds.len() {
        let b = if i < seeds.len() {
            seeds[i].clone()
        } else {
            {
                let j = r.below(seeds.len());
                mutate(&mut r, seeds, &seeds[j])
            }
        };
        let extra = r.next();
        let res = catch_unwind(AssertUnwindSafe(|| check(&b, extra)))
            .unwrap_or_else(|_| panic!("{name}: Absturz bei {} (extra {extra})", hex::encode(&b)));
        if let Some(re) = res {
            accepted += 1;
            assert_eq!(
                hex::encode(&re),
                hex::encode(&b),
                "{name}: angenommen, aber anders codiert"
            );
        }
    }
    assert!(
        accepted > 0,
        "{name}: nichts angenommen, Startkorpus prüfen"
    );
}

fn frame_seeds() -> Vec<Vec<u8>> {
    vector_hex(
        "frames.json",
        "hex",
        &["values", "invalid_values", "frames", "invalid_frames"],
    )
}

#[test]
fn fuzz_cbor_wert() {
    fuzz("CBOR-Wert", &frame_seeds(), |b, _| {
        let v = decode_value(b).ok()?;
        Some(encode_value(&v).expect("angenommen, aber nicht codierbar"))
    });
}

#[test]
fn fuzz_frames() {
    fuzz("Frames", &frame_seeds(), |b, _| {
        let f = decode_frames(b).ok()?;
        Some(encode_frames(&f).expect("angenommen, aber nicht codierbar"))
    });
}

#[test]
fn fuzz_hello() {
    fuzz(
        "HELLO",
        &vector_hex("hello.json", "hex", &["valid", "invalid"]),
        |b, x| {
            let initiator = x & 1 != 0;
            let profile = if x & 2 != 0 {
                Profile::Pq
            } else {
                Profile::Classic
            };
            let h = decode_hello(b, initiator, profile).ok()?;
            let once = encode_hello(&h, initiator).expect("angenommen, aber nicht codierbar");
            let h2 = decode_hello(&once, initiator, profile).expect("eigene Codierung abgelehnt");
            let twice = encode_hello(&h2, initiator).unwrap();
            assert_eq!(
                hex::encode(&twice),
                hex::encode(&once),
                "HELLO: nicht stabil codiert"
            );
            Some(b.to_vec())
        },
    );
}

#[test]
fn fuzz_manifest() {
    let seeds = vector_hex("manifest.json", "hex", &["valid", "invalid", "wrong_hash"]);
    fuzz("Manifest", &seeds, |b, _| {
        let m = decode_manifest(b).ok()?;
        Some(encode_manifest(&m).expect("angenommen, aber nicht codierbar"))
    });
}

#[test]
fn fuzz_peer_id() {
    let seeds = vector_hex(
        "identity.json",
        "peer_id",
        &["text_valid", "invalid_peer_ids"],
    );
    fuzz("Peer-ID", &seeds, |b, _| {
        let p = parse_peer_id(b).ok()?;
        Some(
            parse_peer_id_text(&peer_id_text(&p))
                .expect("Textform kommt nicht zurück")
                .0,
        )
    });
}

/// Ereignisfolgen auf dem Automaten (Anhang E). Invarianten wie in Go und TS: nie mehr
/// ITEMs angenommen als Credits vergeben, nie mehr gesendet als Credits da waren, ZU
/// bleibt ZU, alle Frames mit der ID des Aufrufs, Empfangsfenster ≤ 16.
#[test]
fn fuzz_zustandsautomat() {
    let mut r = Rng(seed());
    for _ in 0..iters() {
        let callee = r.next() & 1 == 1;
        let mut s = new_call_state(callee, (r.next() % 4) as u8, 42);
        let (mut granted, mut sendable) = (s.inn, s.out);
        let (mut delivered, mut consumed, mut sent) = (0u64, 0u64, 0u64);
        let mut trace = Vec::new();
        for k in 0..r.below(64) {
            let t = r.next() % 11;
            let n = if r.next().is_multiple_of(4) {
                MAX_FRAME_UINT
            } else {
                (r.next() % 20) as u64
            };
            let v = Value::Int(k as i128);
            let ev = match t {
                0 => CallEvent::SendItem(v),
                1 => CallEvent::SendDone,
                2 => CallEvent::RecvItem(v),
                3 => CallEvent::RecvCredit(n),
                4 => CallEvent::RecvDone(Some(v)),
                5 => CallEvent::RecvError(n),
                6 => CallEvent::Cancel,
                7 if consumed >= delivered => continue, // nur, was die Anwendung bekam
                7 => CallEvent::Consumed,
                8 => CallEvent::ConnLost,
                9 => CallEvent::Finish(v),
                _ => CallEvent::Fail(n),
            };
            trace.push(format!("{ev:?}"));
            let before = s.clone();
            let (next, step) = step_call(s, ev);
            s = next;
            let wo = || {
                format!(
                    "{} kind {}: {}",
                    if callee { "callee" } else { "caller" },
                    s.kind,
                    trace.join(" ")
                )
            };
            if before.phase == CallPhase::Closed {
                assert!(
                    s.phase == CallPhase::Closed && step.send.is_empty(),
                    "ZU verlassen: {}",
                    wo()
                );
            }
            if t == 3 && s.out > before.out {
                sendable = sendable
                    .saturating_add(s.out - before.out)
                    .min(MAX_FRAME_UINT);
            }
            for f in &step.send {
                match f {
                    Frame::Item { id, .. } => {
                        assert_eq!(*id, 42, "falsche ID: {}", wo());
                        sent += 1;
                    }
                    Frame::Credit { id, n } => {
                        assert_eq!(*id, 42, "falsche ID: {}", wo());
                        granted += n;
                    }
                    Frame::Done { id, .. } | Frame::Error { id, .. } => {
                        assert_eq!(*id, 42, "falsche ID: {}", wo())
                    }
                    other => panic!("unerwarteter Frame {other:?}: {}", wo()),
                }
            }
            if matches!(step.app, Some(AppEvent::Item(_))) {
                delivered += 1;
            }
            if t == 7 {
                consumed += 1;
            }
            assert!(
                delivered <= granted,
                "mehr ITEMs angenommen als Credits vergeben: {}",
                wo()
            );
            assert!(
                sent <= sendable,
                "mehr ITEMs gesendet als Credits da waren: {}",
                wo()
            );
            assert!(s.inn <= STREAM_WINDOW, "Empfangsfenster zu groß: {}", wo());
        }
    }
}

/// Gegenprüfung mit dem Go-Fuzzkorpus (vectors/fuzz-corpus.json, erzeugt mit
/// go/cmd/fuzzcorpus): Jede Eingabe wird in Rust gleich angenommen oder abgelehnt, und
/// die neu codierten Bytes stimmen mit Go überein.
#[test]
fn fuzzkorpus_aus_go() {
    let p = concat!(env!("CARGO_MANIFEST_DIR"), "/../vectors/fuzz-corpus.json");
    let doc: J = serde_json::from_str(&std::fs::read_to_string(p).unwrap()).unwrap();
    let mut n = 0;
    for target in ["value", "frames", "manifest", "hello"] {
        for e in doc[target].as_array().unwrap() {
            let b = hex::decode(e["hex"].as_str().unwrap()).unwrap();
            let re: Option<Vec<u8>> = match target {
                "value" => decode_value(&b).ok().map(|v| encode_value(&v).unwrap()),
                "frames" => decode_frames(&b).ok().map(|f| encode_frames(&f).unwrap()),
                "manifest" => decode_manifest(&b)
                    .ok()
                    .map(|m| encode_manifest(&m).unwrap()),
                _ => {
                    let initiator = e["initiator"].as_bool().unwrap();
                    let profile = if e["profile"] == "pq" {
                        Profile::Pq
                    } else {
                        Profile::Classic
                    };
                    decode_hello(&b, initiator, profile)
                        .ok()
                        .map(|h| encode_hello(&h, initiator).unwrap())
                }
            };
            let ok = e["ok"].as_bool().unwrap();
            assert_eq!(
                re.is_some(),
                ok,
                "{target} {}: Go {}",
                e["hex"],
                if ok { "nimmt an" } else { "lehnt ab" }
            );
            if let Some(re) = re {
                assert_eq!(
                    hex::encode(re),
                    e["re"].as_str().unwrap(),
                    "{target} {}: anders codiert als Go",
                    e["hex"]
                );
            }
            n += 1;
        }
    }
    assert!(n > 100, "nur {n} Eingaben");
}

/// Riesige Längenangaben werden sofort abgelehnt (Speicher begrenzt).
#[test]
fn riesige_laengen() {
    for h in [
        "9b000000ffffffffff00",
        "5b000000ffffffffff00",
        "bb000000ffffffffff00",
        "7b000000ffffffffff00",
        "9a7fffffff00",
        "84019a7fffffff",
        "9f00ff",
        "5f00ff",
    ] {
        let b = hex::decode(h).unwrap();
        let t = std::time::Instant::now();
        assert!(decode_value(&b).is_err(), "{h} angenommen");
        assert!(decode_frames(&b).is_err(), "{h} angenommen");
        assert!(
            t.elapsed() < std::time::Duration::from_millis(100),
            "{h} zu langsam"
        );
    }
}
