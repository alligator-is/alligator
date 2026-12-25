//! Encryption of the streams of a transport against vectors/transport-stream.json (PLANUNG QU4).
use alligator::*;
use serde_json::Value as J;
use sha2::Digest;
use tokio::io::AsyncReadExt;

fn vectors() -> J {
    let s = std::fs::read_to_string(concat!(
        env!("CARGO_MANIFEST_DIR"),
        "/../spec/vectors/transport-stream.json"
    ))
    .unwrap();
    serde_json::from_str(&s).unwrap()
}

fn un(x: &J) -> Vec<u8> {
    hex::decode(x.as_str().unwrap()).unwrap()
}

fn list<'a>(v: &'a J, k: &str, min: usize) -> &'a Vec<J> {
    let l = v[k].as_array().unwrap();
    assert!(l.len() >= min, "{k}: vectors missing");
    l
}

/// Key of the direction and stream of a vector.
fn place(x: &J) -> ([u8; 32], u64) {
    let stream = x["stream"].as_str().unwrap().parse().unwrap();
    (un(&x["k"]).try_into().unwrap(), stream)
}

fn cipher(x: &J) -> TransportStreamCipher {
    let (k, stream) = place(x);
    transport_stream_cipher(&k, stream)
}

#[test]
fn keys_and_messages() {
    let v = vectors();
    for x in list(&v, "keys", 18) {
        let (k, stream) = place(x);
        assert_eq!(
            transport_stream_key(&k, stream)[..],
            un(&x["key"]),
            "{stream}"
        );
    }
    for x in list(&v, "sequences", 4) {
        let (mut out, mut inward) = (cipher(x), cipher(x));
        for m in list(x, "messages", 4) {
            let (plain, message) = (un(&m["plaintext"]), un(&m["message"]));
            let got = seal_stream_message(&mut out, &plain).unwrap();
            assert_eq!(got[..2], (message.len() as u16).to_be_bytes());
            assert_eq!(got[2..], message);
            assert_eq!(open_stream_message(&mut inward, &message).unwrap(), plain);
        }
    }
    let l = &v["largest"];
    let mut c = cipher(l);
    let mut plain = vec![un(&l["byte"])[0]; l["length"].as_u64().unwrap() as usize];
    let got = seal_stream_message(&mut c, &plain).unwrap();
    assert_eq!(got.len() as u64 - 2, l["message_length"].as_u64().unwrap());
    let hash = sha2::Sha256::digest(&got[2..]);
    assert_eq!(hash[..], un(&l["message_sha256"]));
    plain.push(0);
    let e = seal_stream_message(&mut c, &plain).unwrap_err();
    assert!(matches!(e, TransportError::MessageTooLarge), "{e}");
}

#[test]
fn rejected_messages() {
    let v = vectors();
    for x in list(&v, "rejected", 11) {
        let name = &x["name"];
        let before = list(x, "before", 0);
        let mut c = cipher(x);
        for m in before {
            open_stream_message(&mut c, &un(m)).unwrap();
        }
        let r = open_stream_message(&mut c, &un(&x["message"]));
        assert!(matches!(r, Err(TransportError::Connection)), "{name}");
        // an error is the end, also for the message that would have been right
        let good = un(&v["sequences"][1]["messages"][before.len()]["message"]);
        let r = open_stream_message(&mut c, &good);
        assert!(matches!(r, Err(TransportError::Connection)), "{name}");
    }
}

#[tokio::test]
async fn ends_of_a_stream() {
    let v = vectors();
    for x in list(&v, "ends", 9) {
        let bytes = un(&x["bytes"]);
        let want = (x["messages"].as_u64().unwrap(), x["end"].as_str().unwrap());
        // at once, and torn apart at each place
        for cut in 0..=bytes.len() {
            let mut r = bytes[..cut].chain(&bytes[cut..]);
            let (mut c, mut n) = (cipher(x), 0);
            let end = loop {
                match read_stream_message(&mut r, &mut c).await {
                    Ok(Some(_)) => n += 1,
                    Ok(None) => break "clean",
                    Err(TransportError::Closed) => break "cut",
                    Err(TransportError::Connection) => break "error",
                    Err(e) => panic!("{e}"),
                }
            };
            assert_eq!((n, end), want, "{}, torn at {cut}", x["name"]);
        }
    }
}
