//! Signed updates of the app (SPEC 11.5): manifest, signature, version, download checks.

use std::collections::BTreeMap;

use alligator::issue::{create_root, sign_revocation};
use alligator::update::*;
use alligator::*;

fn root(profile: Profile) -> alligator::issue::Root {
    create_root(&[7; 32], profile).unwrap()
}

fn manifest(r: &alligator::issue::Root, version: &str, url: &str, bytes: &[u8]) -> Update {
    let mut files = BTreeMap::new();
    files.insert(
        update_target(),
        UpdateFile {
            url: url.to_string(),
            sha256: sha256(bytes),
            size: bytes.len() as u64,
        },
    );
    Update {
        root_id: r.root_id.clone(),
        version: version.into(),
        date: 1_798_000_000,
        notes: "Fixes".into(),
        files,
    }
}

#[test]
fn versions() {
    assert_eq!(parse_version("1.2.3"), Some((1, 2, 3)));
    for bad in [
        "1.2",
        "1.2.3.4",
        "01.2.3",
        "1.2.x",
        "",
        "1..3",
        "-1.2.3",
        "1.2.3-beta",
    ] {
        assert_eq!(parse_version(bad), None, "{bad}");
    }
    assert!(version_newer("0.2.0", "0.1.9"));
    assert!(version_newer("0.1.10", "0.1.9"), "numbers, not text");
    assert!(!version_newer("0.1.0", "0.1.0"));
    assert!(!version_newer("0.0.9", "0.1.0"));
    assert!(!version_newer("x", "0.1.0"));
    assert!(update_target().contains('-'));
}

#[test]
fn signed_by_the_release_root_in_both_profiles() {
    for p in [Profile::Classic, Profile::Pq] {
        let r = root(p);
        let pq = r.mldsa.as_ref().map(|m| m.public_key.clone());
        let u = manifest(&r, "0.2.0", "http://127.0.0.1/setup.exe", b"installer");
        let signed = sign_update(&r, &u).unwrap();
        assert_eq!(
            verify_update(&signed, &r.root_id, pq.as_deref()),
            Some(u.clone())
        );

        // another root, no or a wrong pq key, a changed byte: rejected
        let other = create_root(&[8; 32], p).unwrap();
        assert_eq!(verify_update(&signed, &other.root_id, pq.as_deref()), None);
        if p == Profile::Pq {
            assert_eq!(verify_update(&signed, &r.root_id, None), None);
            let wrong = other.mldsa.as_ref().unwrap().public_key.clone();
            assert_eq!(verify_update(&signed, &r.root_id, Some(&wrong)), None);
        }
        let i = signed.len() / 2;
        let mut bad = signed.clone();
        bad[i] ^= 1;
        assert_eq!(verify_update(&bad, &r.root_id, pq.as_deref()), None);

        // a revocation of the same root is no update (other external_aad)
        let rev = sign_revocation(&r, 1, &[1; 64], 0).unwrap();
        assert_eq!(verify_update(&rev, &r.root_id, pq.as_deref()), None);
        assert!(
            alligator::revocations::verify_revocation(&signed, &r.root_id, pq.as_deref()).is_none()
        );

        // a manifest for another root is not signed
        let mut foreign = u.clone();
        foreign.root_id = other.root_id.clone();
        assert_eq!(sign_update(&r, &foreign).unwrap_err().code, "root");
    }
}

#[test]
fn payload_is_strict() {
    let r = root(Profile::Classic);
    let u = manifest(&r, "1.0.0", "x", b"abc");
    let p = update_payload(&u).unwrap();
    assert_eq!(parse_update_payload(&p), Some(u.clone()));
    let mut v = u.clone();
    v.version = "1.0".into();
    assert!(update_payload(&v).is_err());
    let mut e = u.clone();
    e.files.clear();
    assert!(update_payload(&e).is_err());
    assert_eq!(parse_update_payload(b"\x80"), None);
}

#[tokio::test]
async fn check_and_download_from_a_local_path() {
    let dir = std::env::temp_dir().join(format!("alligator-update-{}", std::process::id()));
    std::fs::create_dir_all(&dir).unwrap();
    let r = root(Profile::Pq);
    let pq = r.mldsa.as_ref().map(|m| m.public_key.clone());
    let setup = dir.join("Alligator_0.2.0_x64-setup.exe");
    std::fs::write(&setup, b"new installer").unwrap();
    let u = manifest(&r, "0.2.0", setup.to_str().unwrap(), b"new installer");
    let m = dir.join("update.cbor");
    std::fs::write(&m, sign_update(&r, &u).unwrap()).unwrap();
    let source = m.to_str().unwrap();

    let found = check_update(source, &r.root_id, pq.as_deref(), "0.1.0")
        .await
        .unwrap()
        .expect("newer");
    assert_eq!(found.version, "0.2.0");
    assert_eq!(
        check_update(source, &r.root_id, pq.as_deref(), "0.2.0").await,
        Ok(None),
        "same version: nothing to do"
    );
    let other = create_root(&[9; 32], Profile::Pq).unwrap();
    let wrong = check_update(source, &other.root_id, pq.as_deref(), "0.1.0").await;
    assert_eq!(wrong.unwrap_err().code, "signature");
    assert_eq!(
        check_update("https://example.org/u", &r.root_id, None, "0.1.0")
            .await
            .unwrap_err()
            .code,
        "fetch"
    );

    let out = dir.join("dl");
    let path = download_update(&found, &update_target(), &out)
        .await
        .unwrap();
    assert_eq!(std::fs::read(&path).unwrap(), b"new installer");
    assert_eq!(path.file_name().unwrap(), "Alligator_0.2.0_x64-setup.exe");
    assert_eq!(
        download_update(&found, "plan9-mips", &out)
            .await
            .unwrap_err()
            .code,
        "target"
    );
    // the file on the server was swapped after signing
    std::fs::write(&setup, b"bad installer").unwrap();
    assert_eq!(b"bad installer".len(), b"new installer".len());
    assert_eq!(
        download_update(&found, &update_target(), &out)
            .await
            .unwrap_err()
            .code,
        "hash"
    );
    std::fs::write(&setup, b"evil").unwrap();
    assert_eq!(
        download_update(&found, &update_target(), &out)
            .await
            .unwrap_err()
            .code,
        "size"
    );
    let _ = std::fs::remove_dir_all(&dir);
}
