//! Precheck of tokens against vectors/token-precheck.json (SPEC 8.2).

use alligator::*;
use serde_json::Value as J;

#[test]
fn precheck_per_the_vectors() {
    let p = concat!(
        env!("CARGO_MANIFEST_DIR"),
        "/../spec/vectors/token-precheck.json"
    );
    let v: J = serde_json::from_str(&std::fs::read_to_string(p).unwrap()).unwrap();
    assert_eq!(
        DEFAULT_TOKEN_LIMITS,
        TokenLimits {
            max_size: v["max_size"].as_u64().unwrap() as usize,
            max_blocks: v["max_blocks"].as_u64().unwrap() as usize,
        }
    );
    for c in v["precheck"].as_array().unwrap() {
        let name = c["name"].as_str().unwrap();
        let token = hex::decode(c["token"].as_str().unwrap()).unwrap();
        let got = token_precheck(&token, DEFAULT_TOKEN_LIMITS);
        match c["error"].as_str() {
            Some(e) => {
                let want = match e {
                    "size" => TokenError::Size,
                    "blocks" => TokenError::Blocks,
                    "version" => TokenError::Version,
                    _ => TokenError::Format,
                };
                assert_eq!(got, Err(want), "{name}");
            }
            None => {
                let want: Vec<u64> = c["versions"]
                    .as_array()
                    .unwrap()
                    .iter()
                    .map(|x| x.as_u64().unwrap())
                    .collect();
                assert_eq!(got, Ok(want), "{name}");
            }
        }
    }
}
