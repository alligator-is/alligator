//! Limits of a container against vectors/cgroup.json (PLANUNG KP2).

use alligator::cgroup::{Cgroup, CgroupCpu, free_cpu_share, read_cgroup};
use serde_json::Value as Json;

fn vectors() -> Json {
    let p = concat!(env!("CARGO_MANIFEST_DIR"), "/../spec/vectors/cgroup.json");
    serde_json::from_str(&std::fs::read_to_string(p).unwrap()).unwrap()
}

fn limits(v: &Json) -> Vec<CgroupCpu> {
    let one = |l: &Json| CgroupCpu {
        cores: l[0].as_f64().unwrap(),
        usage: l[1].as_u64().unwrap(),
    };
    v.as_array().unwrap().iter().map(one).collect()
}

#[test]
fn reads_the_limits() {
    let v = vectors();
    for (i, c) in v["read"].as_array().unwrap().iter().enumerate() {
        let root = std::env::temp_dir().join(format!("alg-cgroup-{i}-{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&root);
        std::fs::create_dir_all(&root).unwrap();
        for (name, text) in c["files"].as_object().unwrap() {
            let file = root.join(name);
            std::fs::create_dir_all(file.parent().unwrap()).unwrap();
            std::fs::write(file, text.as_str().unwrap()).unwrap();
        }
        let got = read_cgroup(&root, c["self"].as_str().unwrap());
        let _ = std::fs::remove_dir_all(&root);
        let want = Cgroup {
            cpu: limits(&c["cpu"]),
            ram: c["ram"].as_u64(),
        };
        assert_eq!(got, want, "{}", c["name"]);
    }
}

#[test]
fn free_cpu_with_limits() {
    let v = vectors();
    for c in v["cpu"].as_array().unwrap() {
        let got = free_cpu_share(
            c["idle"].as_f64().unwrap(),
            c["cores"].as_u64().unwrap() as usize,
            &limits(&c["before"]),
            &limits(&c["after"]),
            c["secs"].as_f64().unwrap(),
        );
        assert_eq!(got, c["free"].as_u64().unwrap(), "{}", c["name"]);
    }
}
