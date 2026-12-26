//! Autostart and updates of the app (PLANUNG 61, step 5.5), without a window.

use std::collections::BTreeMap;

use alligator::identity::Profile;
use alligator::issue::create_root;
use alligator::roots::root_id_text;
use alligator::update::{Update, UpdateFile, sha256, sign_update, update_target};
use alligator_ui::autostart::{app_autostart_get, app_autostart_set, nodes_read, nodes_set};
use alligator_ui::runner::StartInput;
use alligator_ui::updater::{
    launch_installer, update_check, update_configure, update_download, update_info,
};
use serde_json::Value as J;

fn temp(name: &str) -> std::path::PathBuf {
    let d = std::env::temp_dir().join(format!("alligator-{name}-{}", std::process::id()));
    let _ = std::fs::remove_dir_all(&d);
    std::fs::create_dir_all(&d).unwrap();
    d
}

#[test]
fn app_autostart_on_and_off() {
    // own entry name: the real entry "Alligator" stays untouched
    let name = format!("AlligatorTest{}", std::process::id());
    let exe = std::env::current_exe().unwrap();
    app_autostart_set(&name, true, &exe).unwrap();
    let j: J = serde_json::from_str(&app_autostart_get(&name).unwrap()).unwrap();
    assert_eq!(j["on"], true, "{j}");
    if cfg!(windows) {
        let cmd = j["command"].as_str().unwrap();
        assert!(cmd.ends_with("\" --autostart"), "{cmd}");
        assert!(cmd.contains(&exe.display().to_string()), "{cmd}");
    }
    app_autostart_set(&name, false, &exe).unwrap();
    let j: J = serde_json::from_str(&app_autostart_get(&name).unwrap()).unwrap();
    assert_eq!(j["on"], false);
    app_autostart_set(&name, false, &exe).unwrap();
}

#[test]
fn nodes_marked_for_autostart() {
    let d = temp("autostart-nodes");
    let f = d.join("cfg").join("autostart-nodes.json");
    assert!(nodes_read(&f).is_empty());
    let a = StartInput {
        path: "C:\\a\\node.json".into(),
        engine: Some("rust".into()),
        ..Default::default()
    };
    let b = StartInput {
        path: "C:\\b\\node.json".into(),
        engine: Some("node".into()),
        program: Some("x.ts".into()),
    };
    nodes_set(&f, a.clone(), true).unwrap();
    nodes_set(&f, b.clone(), true).unwrap();
    let mut a2 = a.clone();
    a2.engine = Some("go".into());
    nodes_set(&f, a2.clone(), true).unwrap();
    assert_eq!(nodes_read(&f), vec![b.clone(), a2], "same path: replaced");
    nodes_set(&f, b, false).unwrap();
    assert_eq!(nodes_read(&f).len(), 1);
    let _ = std::fs::remove_dir_all(&d);
}

#[tokio::test]
async fn update_from_a_signed_manifest() {
    for p in [Profile::Pq, Profile::Classic] {
        let d = temp("app-update");
        let cfg = d.join("cfg");
        let root = create_root(&[3; 32], p).unwrap();
        let setup = d.join("Alligator_0.2.0_x64-setup.exe");
        std::fs::write(&setup, b"new version").unwrap();
        let mut files = BTreeMap::new();
        files.insert(
            update_target(),
            UpdateFile {
                url: setup.display().to_string(),
                sha256: sha256(b"new version"),
                size: 11,
            },
        );
        let u = Update {
            root_id: root.root_id.clone(),
            version: "0.2.0".into(),
            date: 1_798_000_000,
            notes: "Neu".into(),
            files,
        };
        let manifest = d.join("update.cbor");
        std::fs::write(&manifest, sign_update(&root, &u).unwrap()).unwrap();
        let mut trust = serde_json::json!({ "root": root_id_text(&root.root_id) });
        if let Some(m) = &root.mldsa {
            trust["rootPqKey"] =
                J::String(m.public_key.iter().map(|b| format!("{b:02x}")).collect());
        }
        let trust_file = d.join("update-trust.json");
        std::fs::write(&trust_file, trust.to_string()).unwrap();

        // not configured yet (no address built in for tests)
        let e = update_check(&cfg, "0.1.0").await.unwrap_err();
        assert_eq!(e.code, "updateNotConfigured");
        let m = manifest.display().to_string();
        assert_eq!(
            update_configure(&cfg, &m, None).unwrap_err().code,
            "updateTrustMissing"
        );
        update_configure(&cfg, &m, Some(trust_file.to_str().unwrap())).unwrap();
        let info: J = serde_json::from_str(&update_info(&cfg, "0.1.0")).unwrap();
        assert_eq!(info["source"], "file");
        assert_eq!(info["root"], root_id_text(&root.root_id));

        let found: J = serde_json::from_str(&update_check(&cfg, "0.1.0").await.unwrap()).unwrap();
        assert_eq!(found["update"]["version"], "0.2.0", "{found}");
        assert_eq!(found["update"]["size"], 11);
        let none: J = serde_json::from_str(&update_check(&cfg, "0.2.0").await.unwrap()).unwrap();
        assert!(none["update"].is_null());

        let mut file = update_download(&cfg, &d.join("dl"), "0.1.0").await.unwrap();
        assert_eq!(std::fs::read(&file.path).unwrap(), b"new version");
        // replaced after the check: it is not started (PLANUNG RA7)
        std::fs::write(&file.path, b"other thing").unwrap();
        assert_eq!(launch_installer(&file).unwrap_err().code, "updateHash");
        file.path = d.join("dl/gone");
        assert_eq!(launch_installer(&file).unwrap_err().code, "updateWrite");
        assert_eq!(
            update_download(&cfg, &d.join("dl"), "0.2.0")
                .await
                .unwrap_err()
                .code,
            "updateNone"
        );

        // the address changes, the trusted root stays
        update_configure(&cfg, &m, None).unwrap();
        // a trust file whose pq key belongs to another root is refused
        if p == Profile::Pq {
            let other = create_root(&[4; 32], p).unwrap();
            let wrong = serde_json::json!({
                "root": root_id_text(&root.root_id),
                "rootPqKey": other.mldsa.unwrap().public_key.iter().map(|b| format!("{b:02x}")).collect::<String>(),
            });
            std::fs::write(&trust_file, wrong.to_string()).unwrap();
            assert_eq!(
                update_configure(&cfg, &m, Some(trust_file.to_str().unwrap()))
                    .unwrap_err()
                    .code,
                "updateTrust"
            );
        }
        // a manifest signed by another root
        let other = create_root(&[5; 32], p).unwrap();
        let mut u2 = u.clone();
        u2.root_id = other.root_id.clone();
        std::fs::write(&manifest, sign_update(&other, &u2).unwrap()).unwrap();
        assert_eq!(
            update_check(&cfg, "0.1.0").await.unwrap_err().code,
            "updateSignature"
        );
        let _ = std::fs::remove_dir_all(&d);
    }
}
