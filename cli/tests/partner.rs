//! `alligator partner …` and `token issue --mandate` (SPEC 8.13, PLANUNG DK): a partner issues tokens for
//! its own people, a node that only knows the own root takes them, and a revocation ends them all.

mod common;

use std::path::{Path, PathBuf};
use std::process::{Command, Stdio};
use std::time::{SystemTime, UNIX_EPOCH};

use alligator::authorizer::{
    AddResult, Authorizer, CallFacts, DEFAULT_AUTHORIZER_LIMITS, RevokedBy, add_token, authorize,
    new_authorizer, revoke_by,
};
use alligator::identity::{Profile, create_identity, peer_id_text};
use alligator::mandate::{parse_mandate_text, read_mandate};
use alligator::revocations::parse_revocation_payload;
use alligator::roots::{parse_root_id_text, parse_token_text};
use alligator::{Value, decode_value};

struct Dir(PathBuf);

impl Drop for Dir {
    fn drop(&mut self) {
        let _ = std::fs::remove_dir_all(&self.0);
    }
}

fn run(cwd: &Path, args: &[&str]) -> (i32, String) {
    let o = Command::new(env!("CARGO_BIN_EXE_alligator"))
        .args(args)
        .current_dir(cwd)
        .env("ALLIGATOR_LANG", "en")
        .env("ALLIGATOR_PASSPHRASE", "a-long-passphrase")
        .stdin(Stdio::null())
        .output()
        .unwrap();
    let all = [o.stdout, o.stderr].concat();
    let all = String::from_utf8_lossy(&all).replace("\r\n", "\n");
    (o.status.code().unwrap_or(-1), all)
}

fn ok(cwd: &Path, args: &[&str]) -> String {
    let (code, out) = run(cwd, args);
    assert_eq!(code, 0, "{args:?}: {out}");
    out
}

/// It fails and says this.
fn fails(cwd: &Path, args: &[&str], says: &str) {
    let (code, out) = run(cwd, args);
    assert!(code == 1 && out.contains(says), "{args:?}: {code} {out}");
}

/// Two folders with a root each: `own` and `partner`.
fn two(profile: Profile) -> (Dir, PathBuf, PathBuf) {
    let mut b = [0u8; 4];
    getrandom::fill(&mut b).unwrap();
    let base = common::base().join(format!("al-partner-{}", hex::encode(b)));
    let (own, partner) = (base.join("own"), base.join("partner"));
    let flag = if profile == Profile::Pq {
        "--pq"
    } else {
        "--classic"
    };
    for d in [&own, &partner] {
        std::fs::create_dir_all(d).unwrap();
        ok(d, &["root", "init", flag]);
    }
    (Dir(base), own, partner)
}

fn text_of(file: &Path) -> String {
    std::fs::read_to_string(file).unwrap()
}

fn root_id(dir: &Path) -> Vec<u8> {
    parse_root_id_text(text_of(&dir.join("root.root.id")).trim()).unwrap()
}

fn peer(profile: Profile, seed: u8) -> Vec<u8> {
    create_identity(&[seed; 32], profile).unwrap().peer_id.0
}

/// A node that trusts only the root in `own`.
fn node(own: &Path, profile: Profile) -> Authorizer {
    let me = peer(profile, 2);
    let roots = [root_id(own)];
    new_authorizer(profile, &me, &roots, &[], DEFAULT_AUTHORIZER_LIMITS, &[]).unwrap()
}

fn may(az: &mut Authorizer, peer: &[u8], method: &str) -> bool {
    let now = SystemTime::now().duration_since(UNIX_EPOCH).unwrap();
    let facts = CallFacts {
        peer,
        method,
        kind: 0,
        args: &[],
        now: now.as_secs() as i64,
    };
    authorize(az, &facts).allow
}

/// The mandate of a `.mandate` file and its ID.
fn mandate(file: &Path) -> alligator::mandate::Mandate {
    read_mandate(&parse_mandate_text(&text_of(file)).unwrap().mandate).unwrap()
}

/// Revocation ID and end from a `.rev` file.
fn revoked(file: &Path) -> (Vec<u8>, u64) {
    let raw = std::fs::read(file).unwrap();
    let Value::Array(a) = decode_value(&raw).unwrap() else {
        panic!("no COSE")
    };
    let Value::Bytes(payload) = &a[2] else {
        panic!("no payload")
    };
    let r = parse_revocation_payload(payload).unwrap();
    (r.revocation_id, r.until)
}

fn from_mandate_to_revocation(profile: Profile) {
    let (_d, own, partner) = two(profile);
    let scope = ["--prefix", "shop.", "--group", "org:partner"];
    let allow = ["partner", "allow", "../partner/root.root.id"];
    let out = ok(
        &own,
        &[&allow[..], &scope, &["--out", "m.mandate"]].concat(),
    );
    assert!(
        out.contains("valid until") && out.contains("m.mandate"),
        "{out}"
    );
    let m = mandate(&own.join("m.mandate"));
    assert_eq!(
        (m.until - m.from, m.scope.max_days),
        (90 * 86_400, Some(30))
    );
    let shown = ok(&partner, &["partner", "show", "../own/m.mandate"]);
    assert!(
        shown.contains("methods: shop.; groups: org:partner"),
        "{shown}"
    );

    // the partner issues a token for one of its people: without --expires as long as the mandate lets it
    let holder = peer(profile, 1);
    let id = create_identity(&[1; 32], profile).unwrap().peer_id;
    let issue = [
        "token",
        "issue",
        &peer_id_text(&id),
        "--mandate",
        "../own/m.mandate",
    ];
    let with = |more: &[&'static str]| [&issue[..], more].concat();
    ok(
        &partner,
        &with(&[
            "--right",
            "shop.list",
            "--group",
            "org:partner",
            "--out",
            "t.token",
        ]),
    );
    let t = parse_token_text(&text_of(&partner.join("t.token"))).unwrap();
    assert_eq!(t.mandates.len(), 1);
    let shown = ok(&partner, &["token", "show", "t.token"]);
    assert!(shown.contains("mandate\n  issuer: "), "{shown}");

    // a node that knows only the own root takes it, within the scope
    let mut az = node(&own, profile);
    assert_eq!(add_token(&mut az, &holder, &t), AddResult::Ok);
    assert!(may(&mut az, &holder, "shop.list"));
    assert!(!may(&mut az, &holder, "shop.buy"));
    // what would never count is not issued
    fails(
        &partner,
        &with(&["--right", "other.list"]),
        "“other.list” is not within the mandate",
    );
    fails(
        &partner,
        &with(&["--right", "admin.status"]),
        "“admin.status” is not within",
    );
    fails(
        &partner,
        &with(&["--group", "staff"]),
        "“staff” is not within the mandate",
    );
    fails(
        &partner,
        &with(&["--right", "shop.list", "--expires", "31d"]),
        "at most",
    );
    // and it is for this partner only
    fails(
        &own,
        &[
            "token",
            "issue",
            &peer_id_text(&id),
            "--right",
            "shop.list",
            "--mandate",
            "m.mandate",
        ],
        "another root",
    );

    // the root ID alone ends everything, also a renewed mandate
    ok(
        &own,
        &[&allow[..], &scope, &["--out", "n.mandate", "--days", "120"]].concat(),
    );
    let partner_id = text_of(&partner.join("root.root.id"));
    let out = ok(&own, &["partner", "revoke", partner_id.trim()]);
    assert!(out.contains("mandates revoked: 2"), "{out}");
    let n = mandate(&own.join("n.mandate"));
    let files = ["revocation-1.rev", "revocation-2.rev"].map(|f| revoked(&own.join(f)));
    assert_eq!(files, [(m.id.to_vec(), m.until), (n.id.to_vec(), n.until)]);
    revoke_by(
        &mut az,
        &[RevokedBy {
            root_id: root_id(&own),
            revocation_id: m.id.to_vec(),
        }],
    );
    assert!(!may(&mut az, &holder, "shop.list"));
    let listed = ok(&own, &["partner", "ls"]);
    assert_eq!(listed.matches("  revoked").count(), 2, "{listed}");
    fails(
        &own,
        &["partner", "revoke", partner_id.trim()],
        "already revoked",
    );
}

#[test]
fn from_mandate_to_revocation_classic() {
    from_mandate_to_revocation(Profile::Classic);
}

#[test]
fn from_mandate_to_revocation_pq() {
    from_mandate_to_revocation(Profile::Pq);
}

#[test]
fn what_no_mandate_allows() {
    let (_d, own, partner) = two(Profile::Classic);
    let allow = |more: &[&'static str]| {
        [&["partner", "allow", "../partner/root.root.id"][..], more].concat()
    };
    for never in ["admin", "admin.", "admin.status", ""] {
        fails(
            &own,
            &[&allow(&[])[..], &["--prefix", never]].concat(),
            "never gets",
        );
    }
    fails(&own, &allow(&[]), "at least one --prefix");
    fails(
        &own,
        &allow(&["--prefix", "shop.", "--days", "366"]),
        "from 1 to 365",
    );
    fails(
        &own,
        &allow(&["--prefix", "shop.", "--max-days", "31"]),
        "from 1 to 30",
    );
    fails(
        &own,
        &["partner", "allow", "root.root.id", "--prefix", "shop."],
        "own root",
    );
    fails(
        &own,
        &["partner", "allow", "nobody", "--prefix", "shop."],
        "no root ID",
    );
    ok(&partner, &["root", "init", "--pq", "--file", "pq.root"]);
    fails(
        &own,
        &[
            "partner",
            "allow",
            "../partner/pq.root.id",
            "--prefix",
            "shop.",
        ],
        "another profile",
    );
    assert!(ok(&own, &["partner", "ls"]).contains("not issued any"));
    // methods of the node itself are possible, but it says so
    let out = ok(&own, &allow(&["--prefix", "node.forward.open"]));
    assert!(out.contains("methods of the node itself"), "{out}");
}

#[test]
fn time_for_a_new_one_and_a_lost_list() {
    let (_d, own, _partner) = two(Profile::Classic);
    let allow = |days: &'static str, out: &'static str| {
        let args = [
            "partner",
            "allow",
            "../partner/root.root.id",
            "--group",
            "org:partner",
        ];
        ok(&own, &[&args[..], &["--days", days, "--out", out]].concat())
    };
    allow("20", "a.mandate");
    let listed = ok(&own, &["partner", "ls"]);
    assert!(listed.contains("issue a new one now"), "{listed}");
    allow("90", "b.mandate");
    let listed = ok(&own, &["partner", "ls"]);
    assert!(!listed.contains("issue a new one now"), "{listed}");
    for f in ["c.mandate", "d.mandate"] {
        assert!(!allow("90", f).contains("A node keeps at most"));
    }
    assert!(allow("90", "e.mandate").contains("5 valid mandates. A node keeps at most 4"));
    // an existing file stays as it is
    let b = text_of(&own.join("b.mandate"));
    let args = [
        "partner",
        "allow",
        "../partner/root.root.id",
        "--group",
        "g",
        "--out",
        "b.mandate",
    ];
    assert_eq!(run(&own, &args).0, 1);
    assert_eq!(text_of(&own.join("b.mandate")), b);

    // without the list the file with the mandate still ends it
    std::fs::remove_file(own.join("root.root.mandates")).unwrap();
    let id = text_of(&own.join("../partner/root.root.id"));
    fails(
        &own,
        &["partner", "revoke", id.trim()],
        "no mandate for this partner",
    );
    let out = ok(&own, &["partner", "revoke", "b.mandate"]);
    assert!(out.contains("mandates revoked: 1"), "{out}");
    assert_eq!(
        revoked(&own.join("revocation-1.rev")).0,
        mandate(&own.join("b.mandate")).id
    );
}

#[test]
fn revoked_in_the_folder_of_a_node() {
    let (_d, own, _partner) = two(Profile::Classic);
    ok(
        &own,
        &[
            "node",
            "init",
            "--root",
            "root.root.id",
            "--profile",
            "classic",
            "--dir",
            "n",
        ],
    );
    let args = [
        "partner",
        "allow",
        "../partner/root.root.id",
        "--group",
        "org:partner",
    ];
    ok(&own, &[&args[..], &["--out", "a.mandate"]].concat());
    ok(&own, &["partner", "revoke", "a.mandate", "--node", "n"]);
    let file = own.join("n/revocations").join(hex::encode(root_id(&own)));
    assert!(std::fs::read(file).unwrap().len() > 100);
    assert!(!own.join("revocation-1.rev").exists());
    // once more for another node: nothing new is signed
    ok(
        &own,
        &[
            "node",
            "init",
            "--root",
            "root.root.id",
            "--profile",
            "classic",
            "--dir",
            "o",
        ],
    );
    ok(&own, &["partner", "revoke", "a.mandate", "--node", "o"]);
    assert!(
        own.join("o/revocations")
            .join(hex::encode(root_id(&own)))
            .is_file()
    );
}
