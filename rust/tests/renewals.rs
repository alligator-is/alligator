//! Renewing the network key against vectors/renewal.json, which an independent model wrote, and
//! renewal-pq.json (SPEC 2.6).

use alligator::app_key::new_app_key;
use alligator::issue::{Root, create_root};
use alligator::*;
use serde_json::{Value as J, json};
use std::path::PathBuf;

const NOW: u64 = 1_800_000_000_000;
const DAY: u64 = 86_400_000;

fn vectors() -> J {
    serde_json::from_str(include_str!("../../spec/vectors/renewal.json")).unwrap()
}

fn list(v: &J) -> &Vec<J> {
    let l = v.as_array().unwrap();
    assert!(!l.is_empty());
    l
}

fn unhex(v: &J) -> Vec<u8> {
    hex::decode(v.as_str().unwrap()).unwrap()
}

fn id16(v: &J) -> [u8; 16] {
    unhex(v).try_into().unwrap()
}

fn texts(v: &J) -> Vec<String> {
    let text = |x: &J| x.as_str().unwrap().to_string();
    v.as_array().unwrap().iter().map(text).collect()
}

fn note(v: &J) -> RenewalEntry {
    entry(unhex(v))
}

fn entry(note: Vec<u8>) -> RenewalEntry {
    RenewalEntry {
        note,
        ..Default::default()
    }
}

fn classic(seed: &[u8]) -> Root {
    create_root(seed, Profile::Classic).unwrap()
}

fn state(r: &KeyRing, now: u64) -> J {
    let s = ring_at(r, now);
    let next = s.next.map(|(key, from)| json!({"key": key, "from": from}));
    json!({"active": s.active, "accept": s.accept, "next": next})
}

fn kept(r: &KeyRing) -> J {
    let id = |x: &KnownRenewal| hex::encode(renewal_id(&x.entry.note));
    r.renewals.iter().map(id).collect()
}

fn no_change() -> RenewalChange {
    RenewalChange::default()
}

#[test]
fn ids_of_keys_and_marks() {
    let v = vectors();
    for c in list(&v["keyIds"]) {
        let key = c["appKey"].as_str().unwrap();
        assert_eq!(app_key_id(key), id16(&c["id"]), "{key}");
    }
    for c in list(&v["marks"]) {
        assert_eq!(renewal_mark(&unhex(&c["id"])), id16(&c["who"]));
    }
}

#[test]
fn check_renewals() {
    let v = vectors();
    assert!(list(&v["renewals"]).len() >= 59);
    for c in list(&v["renewals"]) {
        let name = &c["name"];
        let mut e = note(&c["note"]);
        if c.get("token").is_some() {
            let bundle = decode_value(&unhex(&c["token"])).unwrap();
            e.token = Some(bundle_from_value(&bundle).unwrap());
        }
        let got = verify_renewal(&e);
        assert_eq!(got.is_some(), c["valid"].as_bool().unwrap(), "{name}");
        let Some(got) = got else { continue };
        let key = |k: &RenewalKey| json!({"id": hex::encode(k.id), "seq": k.seq, "from": k.from});
        let mark = |m: &RenewalMark| {
            let who = hex::encode(m.who);
            json!({"who": who, "at": m.at, "out": m.out, "own": m.own})
        };
        let plain = json!({
            "signer": hex::encode(&got.signer),
            "at": got.at,
            "keys": got.keys.iter().map(key).collect::<Vec<_>>(),
            "marks": got.marks.iter().map(mark).collect::<Vec<_>>(),
        });
        assert_eq!(plain, c["renewal"], "{name}");
        let id = renewal_id(&unhex(&c["note"]));
        assert_eq!(id, id16(&c["id"]), "{name}");
    }
}

#[test]
fn check_renewals_of_pq_roots() {
    let v: J = serde_json::from_str(include_str!("../../spec/vectors/renewal-pq.json")).unwrap();
    assert_eq!(list(&v["cases"]).len(), 17);
    for c in list(&v["cases"]) {
        let mut e = note(&c["note"]);
        e.root_pq_key = c["rootPqKey"].as_str().map(|_| unhex(&c["rootPqKey"]));
        let valid = verify_renewal(&e).is_some();
        assert_eq!(valid, c["valid"].as_bool().unwrap(), "{}", c["name"]);
    }
}

#[test]
fn rings_step_by_step() {
    let v = vectors();
    assert!(list(&v["rings"]).len() >= 146);
    for c in list(&v["rings"]) {
        let start = c["start"].as_str().unwrap();
        let mut r = create_key_ring(start);
        for (i, s) in list(&c["steps"]).iter().enumerate() {
            step(&mut r, s, start, &format!("{}, step {i}", c["name"]));
        }
    }
}

fn step(r: &mut KeyRing, s: &J, start: &str, at: &str) {
    let has = |name: &str| s.get(name).is_some();
    let now = || s["now"].as_u64().unwrap();
    let ids = |name: &str| list_of_ids(&s[name]);
    if has("take") {
        let marks = |v: &J| v.as_array().unwrap().iter().map(id16).collect();
        let trusted = s["trusted"].as_bool().unwrap().then(|| RenewalTrust {
            by: marks(&s["by"]),
            firm: ids("firm"),
        });
        let got = take_renewal(r, &note(&s["take"]), &texts(&s["keys"]), now(), |_, _| {
            trusted
        });
        assert_eq!(got.code(), s["expect"], "{at}");
        assert_eq!(kept(r), s["kept"], "{at}");
    } else if has("make") {
        let root = classic(&unhex(&s["seed"]));
        let change = RenewalChange {
            fast: s["fast"].as_bool().unwrap(),
            out: ids("out"),
            back: ids("back"),
            firm: ids("firm"),
        };
        let key = s["make"].as_str().unwrap().to_string();
        let signer = RenewalSigner::Root(&root);
        let (e, got) = make_renewal(r, &signer, now(), &change, Some(key.clone())).unwrap();
        assert_eq!(hex::encode(e.note), s["expect"], "{at}");
        assert_eq!(got, key, "{at}");
    } else if has("resign") {
        let root = classic(&unhex(&s["resign"]));
        let e = resign_renewal(r, &RenewalSigner::Root(&root), now()).unwrap();
        assert_eq!(hex::encode(e.note), s["expect"], "{at}");
    } else if has("at") {
        let now = s["at"].as_u64().unwrap();
        assert_eq!(state(r, now), s["expect"], "{at}");
        let missing = s["missing"].as_bool().unwrap();
        assert_eq!(misses_exclusion(r, now), missing, "{at}");
    } else if has("excluded") {
        let got = is_excluded(r, &unhex(&s["excluded"]));
        assert_eq!(got, s["expect"].as_bool().unwrap(), "{at}");
    } else {
        let file = unhex(&s["file"]);
        assert_eq!(encode_key_ring(r).unwrap(), file, "{at}");
        let again = decode_key_ring(&file, start).unwrap();
        assert_eq!(encode_key_ring(&again).unwrap(), file, "{at}");
    }
}

fn list_of_ids(v: &J) -> Vec<Vec<u8>> {
    v.as_array().unwrap().iter().map(unhex).collect()
}

fn permutations<T: Clone>(a: &[T]) -> Vec<Vec<T>> {
    if a.len() < 2 {
        return vec![a.to_vec()];
    }
    let mut all = Vec::new();
    for (i, x) in a.iter().enumerate() {
        let rest = [&a[..i], &a[i + 1..]].concat();
        for p in permutations(&rest) {
            all.push([vec![x.clone()], p].concat());
        }
    }
    all
}

#[test]
fn the_order_in_which_renewals_arrive_changes_nothing() {
    let v = vectors();
    for c in list(&v["orders"]) {
        for p in permutations(list(&c["renewals"])) {
            let mut r = create_key_ring(c["start"].as_str().unwrap());
            for x in p.iter().cycle().take(p.len() * p.len()) {
                let now = c["now"].as_u64().unwrap();
                take_renewal(
                    &mut r,
                    &note(&x["note"]),
                    &texts(&x["keys"]),
                    now,
                    |_, _| Some(Default::default()),
                );
            }
            for e in list(&c["at"]) {
                let got = state(&r, e["now"].as_u64().unwrap());
                assert_eq!(got, e["expect"], "{}", c["name"]);
            }
            for e in list(&c["excluded"]) {
                let got = is_excluded(&r, &unhex(&e["id"]));
                assert_eq!(got, e["expect"].as_bool().unwrap(), "{}", c["name"]);
            }
            assert_eq!(kept(&r), c["kept"], "{}", c["name"]);
        }
    }
}

#[test]
fn renewals_todo() {
    let v = vectors();
    assert_eq!(list(&v["todos"]).len(), 13);
    for c in list(&v["todos"]) {
        let (name, bytes) = (&c["name"], unhex(&c["hex"]));
        let got = decode_key_todo(&bytes);
        if !c["valid"].as_bool().unwrap() {
            let e = got.err().unwrap_or_else(|| panic!("{name}: accepted"));
            assert!(e.to_string().contains("renewals.todo is broken"), "{name}");
            continue;
        }
        let states = [KeyTodoState::Wait, KeyTodoState::Soon, KeyTodoState::Done];
        let peer = |p: &J| KeyTodoPeer {
            peer: PeerId(unhex(&p["peer"])),
            since: p["since"].as_u64().unwrap(),
            state: states[p["state"].as_u64().unwrap() as usize],
        };
        let want = KeyTodo {
            guest: c["guest"].as_bool().unwrap(),
            peers: c["peers"].as_array().unwrap().iter().map(peer).collect(),
        };
        assert_eq!(got.unwrap(), want, "{name}");
        assert_eq!(encode_key_todo(&want).unwrap(), bytes, "{name}");
    }
}

/// Over the wire and back.
fn over(e: &RenewalEntry) -> RenewalEntry {
    let v = renewal_entry_value(e);
    let got = renewal_entry_from_value(&v).unwrap();
    assert_eq!(renewal_entry_value(&got), v);
    got
}

#[test]
fn a_pq_root_and_a_peer_of_profile_pq_sign() {
    let root = create_root(&[1; 32], Profile::Pq).unwrap();
    let id = create_identity(&[2; 32], Profile::Pq).unwrap();
    let token = TokenBundle {
        token: vec![1, 2],
        seal: Some(vec![3]),
        root_pq_key: Some(vec![4]),
    };
    let mut r = create_key_ring("start");
    let change = RenewalChange {
        out: vec![id.peer_id.0.clone(), root.root_id.clone()],
        ..no_change()
    };
    let (a, key) = make_renewal(&r, &RenewalSigner::Root(&root), NOW, &change, None).unwrap();
    assert_eq!(key.len(), new_app_key().len());
    let keys = [key.clone()];
    let got = take_renewal(&mut r, &entry(a.note.clone()), &keys, NOW, |_, _| {
        Some(Default::default())
    });
    assert_eq!(got, TakeResult::Invalid, "without the ML-DSA key");
    let mut with_token = a.clone();
    with_token.token = Some(token.clone());
    let got = take_renewal(&mut r, &with_token, &keys, NOW, |_, _| {
        Some(Default::default())
    });
    assert_eq!(got, TakeResult::Invalid, "a root needs no token");
    let got = take_renewal(&mut r, &over(&a), &keys, NOW, |_, _| {
        Some(Default::default())
    });
    assert_eq!(got, TakeResult::Ok);
    assert!(is_excluded(&r, &id.peer_id.0) && is_excluded(&r, &root.root_id));

    let signer = RenewalSigner::Identity {
        identity: &id,
        token: Some(&token),
    };
    let (b, key) = make_renewal(&r, &signer, NOW + 1, &no_change(), None).unwrap();
    let mut with_key = b.clone();
    with_key.root_pq_key = a.root_pq_key.clone();
    assert!(
        verify_renewal(&with_key).is_none(),
        "a peer has no such key"
    );
    let mut asked = Vec::new();
    let got = take_renewal(&mut r, &over(&b), &[key], NOW + 1, |x, e| {
        asked = x.signer.clone();
        let same = e.token.as_ref().is_some_and(|t| t.token == token.token);
        same.then(Default::default)
    });
    assert_eq!(got, TakeResult::Ok);
    assert_eq!(asked, id.peer_id.0);
}

#[test]
fn entries_that_do_not_fit() {
    let (n, null) = (|| Value::Bytes(vec![1]), || Value::Null);
    let cases = [
        vec![],
        vec![n()],
        vec![n(), null()],
        vec![n(), Value::Array(vec![]), null()],
        vec![n(), null(), Value::Int(1)],
        vec![Value::Text("x".into()), null(), null()],
        vec![n(), null(), null(), null()],
    ];
    assert!(renewal_entry_from_value(&Value::Null).is_none());
    for c in cases {
        let v = Value::Array(c);
        assert!(renewal_entry_from_value(&v).is_none(), "{v:?}");
    }
}

fn first_renewal(r: &KeyRing, out: Vec<Vec<u8>>) -> (RenewalEntry, String) {
    let root = classic(&[7; 32]);
    let change = RenewalChange { out, ..no_change() };
    make_renewal(r, &RenewalSigner::Root(&root), NOW, &change, None).unwrap()
}

#[test]
fn a_changed_byte_anywhere_makes_a_renewal_invalid() {
    let (e, _) = first_renewal(&create_key_ring("start"), vec![vec![1]]);
    assert!(verify_renewal(&e).is_some());
    for i in 0..e.note.len() {
        let mut other = e.note.clone();
        other[i] ^= 1 << (i % 8);
        assert!(verify_renewal(&entry(other)).is_none(), "byte {i}");
        assert!(verify_renewal(&entry(e.note[..i].to_vec())).is_none());
    }
}

/// A stranger chooses the ML-DSA key behind the own root ID and the length of the signature.
#[test]
fn ml_dsa_parts_of_a_wrong_length() {
    use blake2::Digest;
    let root = create_root(&[7; 32], Profile::Pq).unwrap();
    let ring = create_key_ring("start");
    for len in [0, 5, 1951, 1953] {
        let mut other = root.clone();
        let key = vec![1; len];
        other.root_id.truncate(36);
        other.root_id.extend(blake2::Blake2s256::digest(&key));
        other.mldsa.as_mut().unwrap().public_key = key;
        let e = resign_renewal(&ring, &RenewalSigner::Root(&other), NOW).unwrap();
        assert!(verify_renewal(&e).is_none(), "key of {len} bytes");
    }
    let e = resign_renewal(&ring, &RenewalSigner::Root(&root), NOW).unwrap();
    assert!(verify_renewal(&e).is_some());
    for len in [0, 10, 3308, 3310] {
        let Ok(Value::Array(mut v)) = decode_value(&e.note) else {
            panic!()
        };
        let Value::Array(sigs) = &mut v[3] else {
            panic!()
        };
        let Value::Array(pq) = &mut sigs[1] else {
            panic!()
        };
        let Value::Bytes(sig) = &mut pq[2] else {
            panic!()
        };
        sig.resize(len, 0);
        let mut other = e.clone();
        other.note = encode_value(&Value::Array(v)).unwrap();
        assert!(verify_renewal(&other).is_none(), "signature of {len} bytes");
    }
}

#[test]
fn times_at_the_edge_do_not_overflow() {
    const MAX: u64 = (1 << 53) - 1;
    let root = classic(&[7; 32]);
    let signer = RenewalSigner::Root(&root);
    let mut r = create_key_ring("start");
    let last = RenewalKey {
        id: app_key_id("last"),
        seq: MAX,
        from: MAX,
    };
    let start = ring_keys(&r)[0];
    let mark = RenewalMark {
        who: [1; 16],
        at: MAX,
        out: true,
        own: true,
    };
    let e = sign_renewal(&signer, MAX, vec![last, start], vec![mark]).unwrap();
    let keys = ["last".to_string()];
    let got = take_renewal(&mut r, &e, &keys, NOW, |_, _| Some(Default::default()));
    assert_eq!(got, TakeResult::Time);
    let got = take_renewal(&mut r, &e, &keys, u64::MAX, |_, _| Some(Default::default()));
    assert_eq!(got, TakeResult::Ok);
    for now in [0, 1, NOW, MAX, MAX + 1, u64::MAX] {
        assert!(!ring_at(&r, now).accept.is_empty());
        // the next one would have to be later than the largest time
        for made in [
            make_renewal(&r, &signer, now, &no_change(), None).map(|x| x.0),
            resign_renewal(&r, &signer, now),
        ] {
            assert_eq!(made.unwrap_err().code, "renewal", "{now}");
        }
    }
    let too_late = RenewalKey {
        from: MAX + 1,
        ..last
    };
    for (at, keys) in [(MAX + 1, vec![last]), (MAX, vec![too_late]), (MAX, vec![])] {
        let e = sign_renewal(&signer, at, keys, vec![]);
        assert_eq!(e.unwrap_err().code, "renewal");
    }
}

#[test]
fn debug_output_shows_no_key() {
    let mut r = create_key_ring("start-key");
    let (e, key) = first_renewal(&r, vec![]);
    take_renewal(&mut r, &e, std::slice::from_ref(&key), NOW, |_, _| {
        Some(Default::default())
    });
    for text in [format!("{r:?}"), format!("{:#?}", ring_at(&r, NOW))] {
        assert!(
            !text.contains("start-key") && !text.contains(&key),
            "{text}"
        );
    }
}

/// A folder of its own, removed at the end.
struct Dir(PathBuf);

impl Drop for Dir {
    fn drop(&mut self) {
        let _ = std::fs::remove_dir_all(&self.0);
    }
}

fn temp_dir(name: &str) -> Dir {
    let id = std::process::id();
    let d = std::env::temp_dir().join(format!("alligator-renew-{name}-{id}"));
    std::fs::create_dir_all(&d).unwrap();
    Dir(d)
}

fn is_new(r: &KeyRing, start: &str) -> bool {
    r.start == start && r.renewals.is_empty() && r.keys.is_empty()
}

#[test]
fn renewals_key_written_and_read() {
    let dir = temp_dir("file");
    let file = dir.0.join(RENEWALS_FILE);
    assert!(is_new(&load_key_ring(&file, "start").unwrap(), "start"));
    let mut r = create_key_ring("start");
    let (e, key) = first_renewal(&r, vec![]);
    take_renewal(&mut r, &e, std::slice::from_ref(&key), NOW, |_, _| {
        Some(Default::default())
    });
    // one left over from a crash
    std::fs::write(dir.0.join("renewals.key.tmp"), "old").unwrap();
    save_key_ring(&file, &r).unwrap();
    save_key_ring(&file, &r).unwrap();
    assert_eq!(std::fs::read_dir(&dir.0).unwrap().count(), 1);
    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt;
        let mode = std::fs::metadata(&file).unwrap().permissions().mode();
        assert_eq!(mode & 0o777, 0o600);
    }
    let later = NOW + 8 * DAY;
    let got = load_key_ring(&file, "start").unwrap();
    assert_eq!(state(&got, later), state(&r, later));
    assert_eq!(ring_at(&got, later).active, key);
    // invited later: the appKey of the settings is already the new one
    let got = load_key_ring(&file, &key).unwrap();
    assert_eq!(ring_at(&got, later).active, key);
    // the appKey was replaced by hand: another network, the renewals do not count
    assert!(is_new(&load_key_ring(&file, "other").unwrap(), "other"));
    // nor does the old key in a file without renewals
    save_key_ring(&file, &create_key_ring("start")).unwrap();
    assert!(is_new(&load_key_ring(&file, "other").unwrap(), "other"));
    assert!(is_new(&load_key_ring(&file, "start").unwrap(), "start"));
}

#[test]
fn a_broken_renewals_key_is_an_error() {
    let dir = temp_dir("broken");
    let file = dir.0.join(RENEWALS_FILE);
    let mut r = create_key_ring("start");
    let (e, key) = first_renewal(&r, vec![]);
    take_renewal(&mut r, &e, std::slice::from_ref(&key), NOW, |_, _| {
        Some(Default::default())
    });
    let whole = encode_key_ring(&r).unwrap();
    let entry = renewal_entry_value(&e);
    let wrong = renewal_entry_value(&self::entry(vec![1, 2]));
    let text = |s: &str| Value::Text(s.into());
    let whole_of = |version: i128, id: Value, entries: Vec<Value>, keys: Vec<Value>, left| {
        let mut v = vec![
            Value::Int(version),
            id,
            Value::Array(entries),
            Value::Array(keys),
        ];
        v.extend(left);
        encode_value(&Value::Array(v)).unwrap()
    };
    let pack = |version, id, entries, keys| {
        whole_of(version, id, entries, keys, Some(Value::Array(vec![])))
    };
    let id = || Value::Bytes(app_key_id("start").to_vec());
    let on = |e: &Value, path: Value| Value::Array(vec![e.clone(), path]);
    let marks = |n: usize| Value::Array(vec![Value::Bytes(vec![8; 16]); n]);
    let one = || vec![on(&entry, marks(MAX_RENEWAL_PATH))];
    let short = Value::Array(vec![Value::Bytes(vec![8; 15])]);
    let bad_path = |path| pack(1, id(), vec![on(&entry, path)], vec![text(&key)]);
    let cases = [
        ("empty", vec![]),
        ("cut", whole[..whole.len() - 1].to_vec()),
        ("a byte more", [&whole[..], &[0]].concat()),
        ("another version", pack(2, id(), vec![], vec![])),
        ("no ID", pack(1, Value::Null, vec![], vec![])),
        (
            "wrong signature",
            pack(1, id(), vec![on(&wrong, marks(0))], vec![]),
        ),
        (
            "no path",
            pack(1, id(), vec![entry.clone()], vec![text(&key)]),
        ),
        ("path is null", bad_path(Value::Null)),
        ("a short mark in the path", bad_path(short)),
        ("path too long", bad_path(marks(MAX_RENEWAL_PATH + 1))),
        (
            "newest key missing",
            pack(1, id(), one(), vec![text("start")]),
        ),
        (
            "a key is not text",
            pack(1, id(), one(), vec![text(&key), Value::Int(1)]),
        ),
        (
            "too many renewals",
            pack(1, id(), vec![on(&entry, marks(0)); 17], vec![text(&key)]),
        ),
    ];
    let all = |x: &[Value]| Value::Array(x.to_vec());
    let who = |n: usize| Value::Bytes(vec![7; n]);
    let own = Value::Bool(true);
    let mark = |at: i128| all(&[who(16), Value::Int(at), own.clone()]);
    let left = |of: Value| whole_of(1, id(), one(), vec![text(&key)], Some(of));
    let by_one = |marks: Vec<Value>| left(all(&[all(&[who(16), Value::Array(marks)])]));
    let broken_left = [
        (
            "nothing about what is left",
            whole_of(1, id(), one(), vec![text(&key)], None),
        ),
        ("left is null", left(Value::Null)),
        (
            "left by nobody",
            left(all(&[all(&[Value::Null, all(&[])])])),
        ),
        ("left without a time", by_one(vec![all(&[who(16)])])),
        ("left with a negative time", by_one(vec![mark(-1)])),
        (
            "left without whose word it was",
            by_one(vec![all(&[who(16), Value::Int(5)])]),
        ),
        (
            "left with a mark that is too short",
            by_one(vec![all(&[who(15), Value::Int(5), own.clone()])]),
        ),
        (
            "too many left by one",
            by_one(vec![mark(5); MAX_RENEWAL_MARKS + 1]),
        ),
        (
            "left by too many",
            left(all(&vec![all(&[who(16), all(&[])]); MAX_LEFT_MARKS + 1])),
        ),
    ];
    std::fs::write(&file, by_one(vec![mark(5)])).unwrap();
    let r = load_key_ring(&file, "start").unwrap();
    assert_eq!(r.renewals[0].by, [[8; 16]; MAX_RENEWAL_PATH]);
    let marks = vec![LeftMark {
        who: [7; 16],
        at: 5,
        own: true,
    }];
    assert_eq!(r.left, [LeftMarks { by: [7; 16], marks }]);
    for (name, b) in cases.into_iter().chain(broken_left) {
        std::fs::write(&file, b).unwrap();
        let code = load_key_ring(&file, "start").unwrap_err().code;
        assert_eq!(code, "renewals", "{name}");
    }
    // a folder instead of a file cannot be read: not a missing file
    assert_eq!(load_key_ring(&dir.0, "start").unwrap_err().code, "io");
}

/// Made-up peers by number.
fn made(i: usize) -> Vec<u8> {
    [[(i >> 8) as u8; 17], [i as u8; 17]].concat()
}

fn some(from: usize, count: usize) -> Vec<Vec<u8>> {
    (from..from + count).map(made).collect()
}

fn out(ids: Vec<Vec<u8>>) -> RenewalChange {
    RenewalChange {
        out: ids,
        ..Default::default()
    }
}

/// Makes a renewal with what `of` knows and hands it to `to`.
fn say(of: &KeyRing, to: &mut KeyRing, seed: u8, now: u64, c: &RenewalChange) -> RenewalEntry {
    let root = classic(&[seed; 32]);
    let (e, key) = make_renewal(of, &RenewalSigner::Root(&root), now, c, None).unwrap();
    let got = take_renewal(to, &e, &[key], now, |_, _| Some(Default::default()));
    assert_eq!(got, TakeResult::Ok);
    e
}

/// The same by somebody who knows no other renewal.
fn alone(to: &mut KeyRing, seed: u8, now: u64, ids: Vec<Vec<u8>>) {
    say(&create_key_ring("start"), to, seed, now, &out(ids));
}

fn root_of(seed: u8) -> Vec<u8> {
    classic(&[seed; 32]).root_id
}

#[test]
fn of_one_signer_at_most_1000_exclusions_are_left_first_those_said_last() {
    let mut r = create_key_ring("start");
    alone(&mut r, 0x21, NOW, some(0, 600));
    alone(&mut r, 0x21, NOW + 1, some(600, 600));
    let of = r.clone();
    let e = say(&of, &mut r, 7, NOW + 10, &out(vec![root_of(0x21)]));
    let left: Vec<_> = r.left.iter().map(|l| l.marks.len()).collect();
    assert_eq!((r.renewals.len(), left), (1, vec![1000]));
    let gone = |ids: Vec<Vec<u8>>| ids.iter().filter(|p| is_excluded(&r, p)).count();
    assert_eq!(gone(some(600, 600)), 600, "the last renewal in full");
    assert_eq!(gone(some(0, 600)), 400);
    assert_eq!(verify_renewal(&e).unwrap().marks.len(), MAX_RENEWAL_MARKS);
    let again = decode_key_ring(&encode_key_ring(&r).unwrap(), "start").unwrap();
    assert_eq!(again.left, r.left);
    // the own words of the signers stay, although the copies are newer
    let mark = |i: usize| LeftMark {
        who: renewal_mark(&made(5000 + i)),
        at: if i >= 600 { NOW - 1000 } else { NOW },
        own: i >= 600,
    };
    let by = renewal_mark(&root_of(0x22));
    let marks = (0..1200).map(mark).collect();
    r.left = vec![LeftMarks { by, marks }];
    let of = r.clone();
    say(&of, &mut r, 7, NOW + 20, &no_change());
    let row = &r.left.iter().find(|l| l.by == by).unwrap().marks;
    let own = row.iter().filter(|m| m.own).count();
    assert_eq!((row.len(), own), (1000, 600));
}

#[test]
fn the_key_of_a_thief_goes_with_its_renewal() {
    let mut r = create_key_ring("start");
    alone(&mut r, 0x21, NOW, vec![]);
    let of = create_key_ring("start");
    say(&of, &mut r, 7, NOW + 1, &out(vec![root_of(0x21)]));
    let newest = ring_keys(&r)[0].id;
    let keys: Vec<_> = r.keys.keys().copied().collect();
    assert_eq!(keys, [newest]);
    let thief = classic(&[0x21; 32]);
    let e = make_renewal(
        &r,
        &RenewalSigner::Root(&thief),
        NOW,
        &out(some(0, 1000)),
        None,
    );
    let e = e.unwrap_err();
    assert!(e.message.contains("at most 1000"), "{}", e.message);
    // without its own readmission they fit
    let of = create_key_ring("start");
    make_renewal(
        &of,
        &RenewalSigner::Root(&thief),
        NOW,
        &out(some(0, 1000)),
        None,
    )
    .unwrap();
}

#[test]
fn what_is_left_is_at_most_16000_exclusions_everybody_may_keep_equally_many() {
    let mut r = create_key_ring("start");
    alone(&mut r, 0x21, NOW, vec![]);
    let mark = |i: usize, at: u64| LeftMark {
        who: renewal_mark(&made(i)),
        at,
        own: true,
    };
    // 17 have excluded 1000 each, the later ones with the smaller number, and one only two
    let row = |i: usize| match i {
        5 => vec![mark(5, NOW - 5000), mark(6, NOW - 6000)],
        _ => (0..1000)
            .map(|k| mark(1000 * (i + 1) + k, NOW - k as u64))
            .collect(),
    };
    let by = |i: usize| renewal_mark(&made(100 + i));
    let left = (0..18).map(|i| LeftMarks {
        by: by(i),
        marks: row(i),
    });
    r.left = left.collect();
    let of = r.clone();
    let e = say(&of, &mut r, 7, NOW, &no_change());
    let count = |i: usize| r.left.iter().find(|l| l.by == by(i)).unwrap().marks.len();
    let counts = (r.left.len(), count(5), count(0), count(17));
    assert_eq!(counts, (18, 2, 941, 941), "17 * 941 + 2 = 15999");
    assert!(is_excluded(&r, &made(5)) && is_excluded(&r, &made(6)));
    let own: Vec<_> = verify_renewal(&e).unwrap().marks;
    let gone = |k: usize| {
        let who = renewal_mark(&made(1000 + k));
        is_marked_out(&r, &who) && own.iter().all(|m| m.who != who)
    };
    assert!(gone(940) && !gone(941), "the latest stay");
    let again = decode_key_ring(&encode_key_ring(&r).unwrap(), "start").unwrap();
    assert_eq!(again.left, r.left);
}

#[test]
fn a_full_renewal_is_only_a_reason_if_its_signer_did_not_know_who_says_more() {
    let (mut r, mut other) = (create_key_ring("start"), create_key_ring("start"));
    alone(&mut r, 0x21, NOW, some(0, 700));
    alone(&mut r, 0x22, NOW + 1, some(700, 700));
    assert!(misses_exclusion(&r, NOW), "two that do not know each other");
    // one that knows both cannot name all 1400: that is enough
    let of = r.clone();
    say(&of, &mut r, 7, NOW + 10, &no_change());
    assert!(!misses_exclusion(&r, NOW + 10));
    let what = "nor once the keys of the others no longer apply";
    assert!(!misses_exclusion(&r, NOW + 100 * DAY), "{what}");
    let of = other.clone();
    let late = say(&of, &mut other, 7, NOW + 5, &out(some(5000, 1)));
    let keys: Vec<String> = other.keys.values().cloned().collect();
    let got = take_renewal(&mut r, &late, &keys, NOW + 20, |_, _| {
        Some(Default::default())
    });
    assert_eq!(got, TakeResult::Ok);
    assert!(misses_exclusion(&r, NOW + 20));
    let what = "a new one would not name its key any more either";
    assert!(!misses_exclusion(&r, NOW + 100 * DAY), "{what}");
    let of = r.clone();
    say(&of, &mut r, 7, NOW + 30, &no_change());
    assert!(!misses_exclusion(&r, NOW + 30));
    assert!(is_excluded(&r, &made(5000)));
}

/// Also if it would be its turn now, because somebody has signed again without a new key and copied it.
#[test]
fn a_full_renewal_what_its_signer_knew_and_left_out_is_no_reason() {
    let (mut r, mut other) = (create_key_ring("start"), create_key_ring("start"));
    let of = create_key_ring("start");
    for (seed, now, ids) in [(0x23, NOW - 5, vec![]), (0x22, NOW, some(0, 400))] {
        let root = classic(&[seed; 32]);
        let signer = RenewalSigner::Root(&root);
        let (e, key) = make_renewal(&of, &signer, now, &out(ids), None).unwrap();
        for ring in [&mut r, &mut other] {
            let trust = Some(Default::default());
            let got = take_renewal(ring, &e, std::slice::from_ref(&key), NOW, |_, _| trust);
            assert_eq!(got, TakeResult::Ok);
        }
    }
    alone(&mut r, 0x22, NOW + 1, some(1000, 700));
    alone(&mut r, 0x21, NOW + 2, some(2000, 700));
    let early = renewal_mark(&made(0));
    let has = |marks: &[RenewalMark]| marks.iter().any(|m| m.who == early);
    let of = r.clone();
    let full = verify_renewal(&say(&of, &mut r, 7, NOW + 10, &no_change())).unwrap();
    let state = (
        full.marks.len(),
        has(&full.marks),
        is_excluded(&r, &made(0)),
    );
    assert_eq!(state, (1000, false, true), "full, without the early ones");
    // somebody else says it as well, with a key the full one names: its signer knew
    let root = classic(&[0x23; 32]);
    let again = resign_renewal(&other, &RenewalSigner::Root(&root), NOW + 3).unwrap();
    let got = take_renewal(&mut r, &again, &[], NOW + 20, |_, _| {
        Some(Default::default())
    });
    assert_eq!(got, TakeResult::Ok);
    assert!(!misses_exclusion(&r, NOW + 20));
    let of = r.clone();
    let next = verify_renewal(&say(&of, &mut r, 7, NOW + 30, &no_change())).unwrap();
    assert!(has(&next.marks), "the next renewal names it");
}

#[test]
fn excluded_and_readmitted_at_the_same_time_is_excluded_later_it_counts_again() {
    let (of, mut r) = (create_key_ring("start"), create_key_ring("start"));
    let nine = root_of(0x29);
    let back = |ids: Vec<Vec<u8>>, out| RenewalChange {
        out,
        back: ids,
        ..no_change()
    };
    let first = back(vec![made(2)], vec![made(1)]);
    say(&of, &mut r, 0x29, NOW - 10, &first);
    say(&of, &mut r, 0x21, NOW, &back(vec![nine.clone()], vec![]));
    say(&of, &mut r, 0x22, NOW, &out(vec![nine.clone()]));
    let left: Vec<_> = r.left.iter().map(|l| l.marks.len()).collect();
    let state = (is_excluded(&r, &nine), r.renewals.len(), left);
    assert_eq!(state, (true, 2, vec![1]));
    // what is taken last stays in any case
    say(&of, &mut r, 0x29, NOW + 1, &no_change());
    say(
        &of,
        &mut r,
        0x21,
        NOW + 2,
        &back(vec![nine.clone()], vec![]),
    );
    say(&of, &mut r, 0x29, NOW + 3, &no_change());
    assert_eq!((is_excluded(&r, &nine), r.renewals.len()), (false, 5));
}

#[test]
fn the_own_word_of_a_signer_stays_although_its_later_renewal_has_it_as_a_copy() {
    let [mut r, mut second, mut third] = [(); 3].map(|_| create_key_ring("start"));
    let one = classic(&[0x21; 32]);
    let signer = RenewalSigner::Root(&one);
    let change = out(vec![made(72)]);
    let (first, key) = make_renewal(&r, &signer, NOW, &change, None).unwrap();
    for ring in [&mut r, &mut second] {
        let trust = Some(Default::default());
        let got = take_renewal(ring, &first, std::slice::from_ref(&key), NOW, |_, _| trust);
        assert_eq!(got, TakeResult::Ok);
    }
    say(&second, &mut third, 0x22, NOW + 1, &no_change());
    // it no longer knows that the word is its own, e.g. after its folder was lost
    say(&third, &mut r, 0x21, NOW + 2, &no_change());
    let who = renewal_mark(&made(72));
    let copy = RenewalMark {
        who,
        at: NOW,
        out: true,
        own: false,
    };
    let marks: Vec<_> = r.renewals.iter().map(|x| &x.renewal.marks[..]).collect();
    assert_eq!(marks, [[copy]]);
    let own = LeftMark {
        who,
        at: NOW,
        own: true,
    };
    let by = renewal_mark(&one.root_id);
    let marks = vec![own];
    assert_eq!(r.left, [LeftMarks { by, marks }]);
}

/// A stolen device that nobody has reported yet can neither push out what others have said with many
/// renewals nor with many invented exclusions, also not with signers it has made up itself.
#[test]
fn a_thief_cannot_make_the_others_forget_an_exclusion() {
    let (owner, device, thief) = (1, 2, 3);
    let honest = some(7, 3);
    // renewals, exclusions in each, and whether each one has a signer of its own
    let floods = [
        (16, 1, false),
        (40, 1, false),
        (1, 1000, false),
        (32, 1, true),
        (100, 1, true),
        (40, 1000, true),
    ];
    for flood in floods {
        let (renewals, marks, invented) = flood;
        let mut r = create_key_ring("start");
        let of = r.clone();
        say(&of, &mut r, device, NOW, &out(honest.clone()));
        for i in 0..renewals {
            let (at, ids) = (NOW + 1 + i as u64, some(1000 * (i + 1), marks));
            if !invented {
                alone(&mut r, thief, at, ids);
                continue;
            }
            let root = classic(&[[(i + 1) as u8; 16], [77; 16]].concat());
            let of = create_key_ring("start");
            let signer = RenewalSigner::Root(&root);
            let (e, key) = make_renewal(&of, &signer, at, &out(ids), None).unwrap();
            let trust = RenewalTrust {
                by: vec![renewal_mark(&root_of(thief))],
                firm: vec![],
            };
            take_renewal(&mut r, &e, &[key], at, |_, _| Some(trust));
        }
        let out_still = |r: &KeyRing| honest.iter().all(|p| is_excluded(r, p));
        assert!(out_still(&r), "{flood:?}");
        assert!(r.renewals.len() <= MAX_RENEWALS);
        for (now, lost) in [(NOW + 1000, thief), (NOW + 2000, device)] {
            let of = r.clone();
            say(&of, &mut r, owner, now, &out(vec![root_of(lost)]));
            assert!(out_still(&r), "{flood:?}, {lost} is lost");
        }
        // also for somebody who hears only of the last renewal
        let last: Vec<_> = r.renewals[0]
            .renewal
            .marks
            .iter()
            .filter(|m| m.out)
            .collect();
        let names = |p: &Vec<u8>| last.iter().any(|m| m.who == renewal_mark(p));
        assert!(honest.iter().all(names), "{flood:?}");
        assert!(encode_key_ring(&r).is_ok_and(|b| decode_key_ring(&b, "start").is_ok()));
    }
}
