//! Plays handshakes with the library `snow` for interop/noise.ts, which compares them with the own
//! implementation in TypeScript (PLANUNG ZN), like `go/cmd/noisecheck` with flynn/noise. One JSON object
//! per line in, one out; all bytes as hex. `snow` runs as in this crate, with the own X25519 that refuses
//! an all-zero result; `first` is the search for the fitting `appKey` (SPEC 2.6).

use alligator::identity::Profile;
use alligator::noise::{
    Handshake, HandshakeConfig, HandshakeError, RawHandshakeConfig, create_handshake_raw, encrypt,
    finish_handshake, read_first_message, read_handshake, write_handshake,
};
use curve25519_dalek::montgomery::MontgomeryPoint;
use serde_json::{Value, json};
use std::io::{BufRead, Write};

fn unhex(v: &Value) -> Vec<u8> {
    let s = v.as_str().unwrap_or("");
    let byte = |i| u8::from_str_radix(&s[i..i + 2], 16).expect("hex");
    (0..s.len()).step_by(2).map(byte).collect()
}

fn hex(b: impl AsRef<[u8]>) -> String {
    b.as_ref().iter().map(|x| format!("{x:02x}")).collect()
}

fn bytes(t: &Value, key: &str) -> Vec<u8> {
    unhex(&t[key])
}

fn start(t: &Value, initiator: bool) -> Handshake {
    let [s, e] = if initiator {
        ["si", "ei"]
    } else {
        ["sr", "er"]
    }
    .map(|k| bytes(t, k));
    let sr: [u8; 32] = bytes(t, "sr").try_into().expect("32 bytes");
    let remote = MontgomeryPoint::mul_base_clamped(sr).to_bytes();
    create_handshake_raw(&RawHandshakeConfig {
        initiator,
        prologue: &bytes(t, "prologue"),
        static_secret: &s,
        remote_static: initiator.then_some(&remote[..]),
        ephemeral: Some(&e),
    })
    .expect("start")
}

/// A handshake with both sides here, and the messages after it.
fn whole(t: &Value) -> Result<Value, HandshakeError> {
    let (mut i, mut r) = (start(t, true), start(t, false));
    let m1 = write_handshake(&mut i, &bytes(t, "p1"))?;
    read_handshake(&mut r, &m1)?;
    let m2 = write_handshake(&mut r, &bytes(t, "p2"))?;
    read_handshake(&mut i, &m2)?;
    let (mut i, mut r) = (finish_handshake(i)?, finish_handshake(r)?);
    let mut data = Vec::new();
    for (n, p) in t["data"].as_array().into_iter().flatten().enumerate() {
        let p = unhex(p);
        let from = if n % 2 == 0 { &mut i } else { &mut r };
        data.push(hex(encrypt(from, &p)?));
    }
    Ok(json!({
        "m1": hex(m1), "m2": hex(m2), "h": hex(&r.handshake_hash), "data": data,
    }))
}

fn answer(t: &Value) -> Result<Value, HandshakeError> {
    match t["op"].as_str() {
        Some("whole") => whole(t),
        Some("read1") => {
            let mut r = start(t, false);
            let p = read_handshake(&mut r, &bytes(t, "m1"))?;
            let m2 = write_handshake(&mut r, &bytes(t, "p2"))?;
            let h = finish_handshake(r)?.handshake_hash.clone();
            Ok(json!({"p": hex(p), "m2": hex(m2), "h": hex(h)}))
        }
        Some("read2") => {
            let mut i = start(t, true);
            write_handshake(&mut i, &bytes(t, "p1"))?;
            let p = read_handshake(&mut i, &bytes(t, "m2"))?;
            let h = finish_handshake(i)?.handshake_hash.clone();
            Ok(json!({"p": hex(p), "h": hex(h)}))
        }
        Some("first") => {
            let seed: [u8; 32] = bytes(t, "seed").try_into().expect("32 bytes");
            let keys: Vec<String> = (t["appKeys"].as_array().into_iter().flatten())
                .filter_map(|k| k.as_str().map(String::from))
                .collect();
            let c = HandshakeConfig {
                profile: Profile::Classic,
                app_key: "",
                net: None,
                seed: &seed,
                remote: None,
                ephemeral: None,
                keys: None,
                kem_random: None,
            };
            let (_, p, key) = read_first_message(&c, &keys, &bytes(t, "m1"))?;
            Ok(json!({"p": hex(p), "appKey": key}))
        }
        op => panic!("unknown op {op:?}"),
    }
}

fn main() {
    let (stdin, mut out) = (std::io::stdin().lock(), std::io::stdout().lock());
    for line in stdin.lines() {
        let t: Value = serde_json::from_str(&line.expect("stdin")).expect("JSON");
        let mut a = answer(&t).unwrap_or_else(|_| json!({}));
        a["ok"] = json!(a.as_object().is_some_and(|x| !x.is_empty()));
        writeln!(out, "{a}").expect("stdout");
        out.flush().expect("stdout");
    }
}
