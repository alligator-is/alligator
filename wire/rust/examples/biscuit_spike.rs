//! Spike 3.0 (PLANUNG 5.2): Biscuit-Tokens nach SPEC 8.3 ausstellen und prüfen, gleich wie
//! go/cmd/biscuitspike und js/spike/biscuit.ts.
//!
//! cargo run --example biscuit_spike -- issue <ordner>    # schreibt rust-*.bc
//! cargo run --example biscuit_spike -- verify <ordner>   # prüft alle *.bc

use biscuit_auth::{Algorithm, AuthorizerBuilder, Biscuit, BlockBuilder, PrivateKey, error};
use std::path::Path;

const PEER: &str = "ed01aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa";
const OTHER: &str = "ed01bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb";

fn authority() -> String {
    format!(
        "holder(hex:{PEER});\nright(\"echo\");\nright_prefix(\"kontakte.\");\ngroup(\"admins\");\n\
         check if time($t), $t < 2027-06-30T00:00:00Z;"
    )
}

const ATTENUATION: &str = r#"check if method($m), $m.starts_with("kontakte.");"#;
const V31: &str = r#"check if method($m), $m != "kontakte.geheim";"#;

fn bomb_authority() -> String {
    let mut s = format!("holder(hex:{PEER}); right(\"echo\");\n");
    for i in 0..40 {
        s += &format!("a({i});\n");
    }
    s + "p($x, $y, $z) <- a($x), a($y), a($z);"
}

const CASES: [(&str, &str, &str, &str); 7] = [
    ("echo", PEER, "echo", "2026-12-20T12:00:00Z"),
    (
        "kontakte.list",
        PEER,
        "kontakte.list",
        "2026-12-20T12:00:00Z",
    ),
    ("status-gruppe", PEER, "status", "2026-12-20T12:00:00Z"),
    ("fremd", PEER, "fremd", "2026-12-20T12:00:00Z"),
    ("anderer-peer", OTHER, "echo", "2026-12-20T12:00:00Z"),
    ("abgelaufen", PEER, "kontakte.list", "2027-07-01T00:00:00Z"),
    ("geheim", PEER, "kontakte.geheim", "2026-12-20T12:00:00Z"),
];

fn authorizer_code(peer: &str, method: &str, time: &str) -> String {
    format!(
        r#"peer(hex:{peer}); method("{method}"); time({time});
group_right("admins", "status");
allow if peer($p), holder($p), method($m), right($m);
allow if peer($p), holder($p), method($m), right_prefix($x), $m.starts_with($x);
allow if peer($p), holder($p), method($m), group($g), group_right($g, $m);
allow if peer($p), holder($p), method($m), group($g), group_prefix($g, $x), $m.starts_with($x);
deny if true;"#
    )
}

fn root() -> PrivateKey {
    PrivateKey::from_bytes(&[7u8; 32], Algorithm::Ed25519).unwrap()
}

fn short(e: &error::Token) -> String {
    let s = format!("{e:?}");
    if s.contains("RunLimit") {
        "fehler(grenze)".into()
    } else if s.contains("FailedLogic") {
        "deny".into()
    } else {
        format!("fehler({})", s.chars().take(60).collect::<String>())
    }
}

fn issue(dir: &Path) {
    let kp = root();
    let write = |name: &str, t: Result<Biscuit, error::Token>| match t.and_then(|t| t.to_vec()) {
        Ok(data) => {
            std::fs::write(dir.join(format!("rust-{name}.bc")), &data).unwrap();
            println!("rust-{name}: {} Byte", data.len());
        }
        Err(e) => println!("rust-{name}: nicht ausgestellt: {e}"),
    };
    let basic = Biscuit::builder()
        .code(authority())
        .unwrap()
        .build(&kp)
        .unwrap();
    write("basic", Ok(basic.clone()));
    write(
        "att",
        basic.append(BlockBuilder::new().code(ATTENUATION).unwrap()),
    );
    write(
        "v31",
        BlockBuilder::new().code(V31).and_then(|b| basic.append(b)),
    );
    write(
        "bomb",
        Biscuit::builder()
            .code(bomb_authority())
            .and_then(|b| b.build(&kp)),
    );
}

fn verify(dir: &Path) {
    let public = root().public();
    let mut files: Vec<_> = std::fs::read_dir(dir)
        .unwrap()
        .filter_map(|e| e.ok().map(|e| e.path()))
        .filter(|p| p.extension().is_some_and(|x| x == "bc"))
        .collect();
    files.sort();
    for f in files {
        let name = f.file_stem().unwrap().to_string_lossy().to_string();
        let data = std::fs::read(&f).unwrap();
        let t = match Biscuit::from(&data, public) {
            Ok(t) => t,
            Err(e) => {
                println!("{name}: abgelehnt beim Lesen: {}", short(&e));
                continue;
            }
        };
        let versions: Vec<u32> = (0..t.block_count())
            .map(|i| t.block_version(i).unwrap_or(0))
            .collect();
        let out: Vec<String> = CASES
            .iter()
            .map(|(case, peer, method, time)| {
                let r = AuthorizerBuilder::new()
                    .code(authorizer_code(peer, method, time))
                    .and_then(|b| b.build(&t))
                    .and_then(|mut a| a.authorize());
                match r {
                    Ok(_) => format!("{case}=allow"),
                    Err(e) => format!("{case}={}", short(&e)),
                }
            })
            .collect();
        let ids: Vec<String> = t
            .revocation_identifiers()
            .iter()
            .map(|id| id[..6].iter().map(|b| format!("{b:02x}")).collect())
            .collect();
        println!(
            "{name}: {} Byte, {} Blöcke, Versionen {versions:?} | {} | widerruf {}",
            data.len(),
            t.block_count(),
            out.join(" "),
            ids.join(",")
        );
    }
}

fn local_rights(n: usize) -> String {
    (0..n)
        .map(|i| format!("group_right(\"g{i}\", \"m{i}\");\n"))
        .collect()
}

fn bench(dir: &Path) {
    let data = std::fs::read(dir.join("rust-basic.bc")).unwrap();
    let t = Biscuit::from(&data, root().public()).unwrap();
    let limits = biscuit_auth::AuthorizerLimits {
        max_facts: 1000,
        max_iterations: 100,
        max_time: std::time::Duration::from_millis(5),
        ..Default::default()
    };
    let run = |code: &str| {
        let start = std::time::Instant::now();
        let r = AuthorizerBuilder::new()
            .set_limits(limits.clone())
            .code(code)
            .and_then(|b| b.build(&t))
            .and_then(|mut a| a.authorize());
        (start.elapsed(), r)
    };
    let (_, peer, method, time) = CASES[0];
    let code = authorizer_code(peer, method, time);
    let n = 2000;
    let (mut sum, mut max) = (std::time::Duration::ZERO, std::time::Duration::ZERO);
    for _ in 0..n {
        let (d, r) = run(&code);
        r.unwrap();
        sum += d;
        max = max.max(d);
    }
    println!(
        "rust: Prüfung inkl. Parsen der Policies {} µs im Mittel, max {} µs ({n} Läufe)",
        (sum / n).as_micros(),
        max.as_micros()
    );
    for k in [900, 1200] {
        let code = local_rights(k) + &authorizer_code(PEER, "status", "2026-12-20T12:00:00Z");
        let r = match run(&code).1 {
            Ok(_) => "allow".into(),
            Err(e) => short(&e),
        };
        println!("rust: {k} lokale group_right-Facts → {r}");
    }
}

fn main() {
    let args: Vec<String> = std::env::args().collect();
    let dir = Path::new(args.get(2).expect("issue|verify <ordner>"));
    match args[1].as_str() {
        "issue" => issue(dir),
        "bench" => bench(dir),
        _ => verify(dir),
    }
}
