//! Fuzzing of the decoders and the state machine (phase 2, step 2.7) on stable Rust, without
//! an extra crate: a small mutator over the test vectors as the seed corpus. The
//! randomness is seeded; every finding can be reproduced with the same seed.
//!
//!     FUZZ_ITERS=200000 FUZZ_SEED=7 cargo test --release --test fuzz
//!
//! Checked: no `panic`, and whatever a decoder accepts, the encoder encodes back
//! to exactly the same bytes (SPEC 5.4); for HELLO, that it encodes stably (SPEC 4: the
//! receiver ignores content and length of `pad`).

use alligator::*;
use chacha20poly1305::aead::{Aead, Payload};
use chacha20poly1305::{ChaCha20Poly1305, KeyInit};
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

/// xorshift32, seeded (the same sequence as in the TS fuzzer)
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
    let p = format!("{}/../spec/vectors/{file}", env!("CARGO_MANIFEST_DIR"));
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

/// Bytes that often carry meaning in CBOR heads and frames
const INTERESTING: [u8; 26] = [
    0x00, 0x01, 0x17, 0x18, 0x19, 0x1a, 0x1b, 0x1c, 0x1f, 0x40, 0x5f, 0x60, 0x7f, 0x80, 0x9f, 0xa0,
    0xbf, 0xc0, 0xf4, 0xf5, 0xf6, 0xf7, 0xf9, 0xfa, 0xfb, 0xff,
];

/// Applies 1–4 random changes to a copy.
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

/// Runs `check` over seeds and mutations. `check` returns the re-encoded bytes
/// (None = rejected); a `panic` counts as a finding.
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
            .unwrap_or_else(|_| panic!("{name}: panic at {} (extra {extra})", hex::encode(&b)));
        if let Some(re) = res {
            accepted += 1;
            assert_eq!(
                hex::encode(&re),
                hex::encode(&b),
                "{name}: accepted, but encoded differently"
            );
        }
    }
    assert!(
        accepted > 0,
        "{name}: nothing accepted, check the seed corpus"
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
fn fuzz_cbor_value() {
    fuzz("CBOR value", &frame_seeds(), |b, _| {
        let v = decode_value(b).ok()?;
        Some(encode_value(&v).expect("accepted, but not encodable"))
    });
}

#[test]
fn fuzz_frames() {
    fuzz("Frames", &frame_seeds(), |b, _| {
        let f = decode_frames(b).ok()?;
        Some(encode_frames(&f).expect("accepted, but not encodable"))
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
            let once = encode_hello(&h, initiator).expect("accepted, but not encodable");
            let h2 = decode_hello(&once, initiator, profile).expect("own encoding rejected");
            let twice = encode_hello(&h2, initiator).unwrap();
            assert_eq!(
                hex::encode(&twice),
                hex::encode(&once),
                "HELLO: not encoded stably"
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
        Some(encode_manifest(&m).expect("accepted, but not encodable"))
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
                .expect("text form does not round-trip")
                .0,
        )
    });
}

#[test]
fn fuzz_multiaddr() {
    let seeds = vector_hex("multiaddr.json", "hex", &["valid", "invalid_bytes"]);
    fuzz("multiaddr", &seeds, |b, _| {
        let s = multiaddr_text(b).ok()?;
        Some(parse_multiaddr(&s).expect("text form does not round-trip"))
    });
}

fn encode_dht_message(m: &DhtMessage) -> Vec<u8> {
    match m {
        DhtMessage::Request(r) => encode_dht_request(r),
        DhtMessage::Answer(a) => encode_dht_answer(a),
    }
    .expect("accepted, but not encodable")
}

fn dht_seeds() -> Vec<Vec<u8>> {
    let lists = ["messages", "bad_signatures", "bad_messages"];
    vector_hex("dht.json", "hex", &lists)
}

#[test]
fn fuzz_dht_message() {
    fuzz("DHT message", &dht_seeds(), |b, _| {
        let m = decode_dht_message(b).ok()?;
        seal_dht_packet(&[3; 32], b, &[0; 12]).expect("accepted, but fits into no packet");
        Some(encode_dht_message(&m))
    });
}

/// Mainline: sent by anybody. The keys of a dictionary may come in any order, so accepted bytes are
/// not unique; checked is that the result encodes stably.
#[test]
fn fuzz_mainline_answer() {
    let seeds = vector_hex("mainline.json", "hex", &["requests", "answers"]);
    fuzz("Mainline answer", &seeds, |b, _| {
        let answer = decode_mainline_answer(b);
        let Some(v) = decode_bencode(b) else {
            assert!(answer.is_none(), "an answer that is not bencoded");
            return None;
        };
        let once = encode_bencode(&v);
        assert_eq!(once.len(), b.len(), "bencode: another length");
        let again = decode_bencode(&once).expect("bencode: not read again");
        assert_eq!(encode_bencode(&again), once, "bencode: not encoded stably");
        if let Some(r) = answer.and_then(|a| a.reply) {
            assert!(r.nodes.len() <= MAINLINE_MAX_NODES);
            assert!(r.token.is_none_or(|t| t.len() <= MAINLINE_MAX_TOKEN));
            assert!(r.entry.is_none_or(|e| e.v.len() <= MAINLINE_MAX_VALUE));
        }
        Some(b.to_vec()) // accepted
    });
}

#[test]
fn fuzz_dht_entry() {
    let seeds = vector_hex("dht.json", "hex", &["entries", "opened", "bad_entries"]);
    fuzz("DHT entry", &seeds, |b, _| {
        Some(encode_dht_entry(&decode_dht_entry(b).ok()?))
    });
}

/// What the signer of a renewal decides itself; somebody with the right to renew can send anything
/// here.
#[test]
fn fuzz_renewal() {
    let notes = vector_hex("renewal.json", "note", &["renewals"]);
    let seeds: Vec<Vec<u8>> = notes
        .iter()
        .filter_map(|note| match decode_value(note).ok()? {
            Value::Array(mut a) if a.len() > 2 => match a.swap_remove(2) {
                Value::Bytes(payload) => Some(payload),
                _ => None,
            },
            _ => None,
        })
        .collect();
    fuzz("renewal", &seeds, |b, _| {
        let r = parse_renewal_payload(b)?;
        let int = |x: u64| Value::Int(x.into());
        let three = |id: [u8; 16], x, y| Value::Array(vec![Value::Bytes(id.to_vec()), x, y]);
        let keys = r.keys.iter().map(|k| three(k.id, int(k.seq), int(k.from)));
        let marks = r.marks.iter().map(|m| {
            three(
                m.who,
                int(m.at),
                int(if !m.out { 0 } else { 1 + u64::from(m.own) }),
            )
        });
        let all = Value::Array(vec![
            Value::Bytes(r.signer.clone()),
            int(r.at),
            Value::Array(keys.collect()),
            Value::Array(marks.collect()),
        ]);
        Some(encode_value(&all).unwrap())
    });
}

/// What a packet carries: length, message and zero bytes up to one of the three sizes. Without
/// the key nobody gets this far, but the other nodes of the network do.
#[test]
fn fuzz_dht_packet() {
    let with_len = |b: Vec<u8>| [&(b.len() as u16).to_be_bytes()[..], &b].concat();
    let seeds: Vec<Vec<u8>> = dht_seeds().into_iter().map(with_len).collect();
    let (key, nonce) = ([3; 32], [0; 12]);
    fuzz("DHT packet", &seeds, |b, x| {
        let mut plain = vec![0; [256, 416, 1232][x as usize % 3] - 28];
        plain.get_mut(..b.len())?.copy_from_slice(b);
        let payload = Payload {
            msg: &plain,
            aad: b"alligator/2 dht",
        };
        let sealed = ChaCha20Poly1305::new(&key.into())
            .encrypt(&nonce.into(), payload)
            .unwrap();
        let p = [&nonce[..], &sealed].concat();
        let m = open_dht_packet(&key, &p).ok()?;
        assert_eq!(seal_dht_packet(&key, &m, &nonce), Ok(p));
        Some(b.to_vec())
    });
}

/// Event sequences on the state machine (Appendix E). Invariants as in Go and TS: never more
/// ITEMs accepted than credits granted, never more sent than credits available, CLOSED
/// stays CLOSED, all frames with the call's ID, receive window at most 16 and what it was widened by.
#[test]
fn fuzz_state_machine() {
    let mut r = Rng(seed());
    for _ in 0..iters() {
        let callee = r.next() & 1 == 1;
        let mut s = new_call_state(callee, (r.next() % 4) as u8, 42);
        let (mut granted, mut sendable) = (s.inn, s.out);
        let (mut delivered, mut consumed, mut sent) = (0u64, 0u64, 0u64);
        let mut window = STREAM_WINDOW;
        let mut trace = Vec::new();
        for k in 0..r.below(64) {
            let t = r.next() % 12;
            let n = if r.next().is_multiple_of(4) && t != 11 {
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
                7 if consumed >= delivered => continue, // only what the application got
                7 => CallEvent::Consumed,
                8 => CallEvent::ConnLost,
                9 => CallEvent::Finish(v),
                10 => CallEvent::Fail(n),
                _ => CallEvent::Widen(n),
            };
            trace.push(format!("{ev:?}"));
            let before = s.clone();
            let (next, step) = step_call(s, ev);
            s = next;
            let at = || {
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
                    "left CLOSED: {}",
                    at()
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
                        assert_eq!(*id, 42, "wrong ID: {}", at());
                        sent += 1;
                    }
                    Frame::Credit { id, n } => {
                        assert_eq!(*id, 42, "wrong ID: {}", at());
                        granted += n;
                    }
                    Frame::Done { id, .. } | Frame::Error { id, .. } => {
                        assert_eq!(*id, 42, "wrong ID: {}", at())
                    }
                    other => panic!("unexpected frame {other:?}: {}", at()),
                }
            }
            if matches!(step.app, Some(AppEvent::Item(_))) {
                delivered += 1;
            }
            if t == 7 {
                consumed += 1;
            }
            if t == 11 {
                window += n;
            }
            assert!(
                delivered <= granted,
                "more ITEMs accepted than credits granted: {}",
                at()
            );
            assert!(
                sent <= sendable,
                "more ITEMs sent than credits available: {}",
                at()
            );
            assert!(s.inn <= window, "receive window too large: {}", at());
        }
    }
}

/// Cross-check with the Go fuzz corpus (vectors/fuzz-corpus.json, generated with
/// go/cmd/fuzzcorpus): every input is accepted or rejected the same way in Rust, and
/// the re-encoded bytes match Go.
#[test]
fn fuzz_corpus_from_go() {
    let p = concat!(
        env!("CARGO_MANIFEST_DIR"),
        "/../spec/vectors/fuzz-corpus.json"
    );
    let doc: J = serde_json::from_str(&std::fs::read_to_string(p).unwrap()).unwrap();
    let mut n = 0;
    for target in [
        "value",
        "frames",
        "manifest",
        "hello",
        "multiaddr",
        "dht_message",
        "dht_entry",
    ] {
        for e in doc[target].as_array().unwrap() {
            let b = hex::decode(e["hex"].as_str().unwrap()).unwrap();
            let re: Option<Vec<u8>> = match target {
                "value" => decode_value(&b).ok().map(|v| encode_value(&v).unwrap()),
                "frames" => decode_frames(&b).ok().map(|f| encode_frames(&f).unwrap()),
                "manifest" => decode_manifest(&b)
                    .ok()
                    .map(|m| encode_manifest(&m).unwrap()),
                "dht_message" => decode_dht_message(&b).ok().map(|m| encode_dht_message(&m)),
                "dht_entry" => decode_dht_entry(&b).ok().map(|e| encode_dht_entry(&e)),
                "multiaddr" => multiaddr_text(&b).ok().map(|s| {
                    assert_eq!(s, e["text"].as_str().unwrap(), "multiaddr {}", e["hex"]);
                    parse_multiaddr(&s).unwrap()
                }),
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
                if ok { "accepts" } else { "rejects" }
            );
            if let Some(re) = re {
                assert_eq!(
                    hex::encode(re),
                    e["re"].as_str().unwrap(),
                    "{target} {}: encoded differently than Go",
                    e["hex"]
                );
            }
            n += 1;
        }
    }
    assert!(n > 100, "only {n} inputs");
}

/// Huge length fields are rejected at once (memory bounded).
#[test]
fn huge_lengths() {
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
        assert!(decode_value(&b).is_err(), "{h} accepted");
        assert!(decode_frames(&b).is_err(), "{h} accepted");
        assert!(
            t.elapsed() < std::time::Duration::from_millis(100),
            "{h} too slow"
        );
    }
}
