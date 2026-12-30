//! The generated code itself is built and used in `interop/types.ts`; here: how schemas become
//! types, that names stay the same, and that nothing gets out of a comment or a literal.

use alligator::admin_client::json_to_value;
use alligator::manifest::Method;
use serde_json::{Value as J, json};

use super::*;

/// The three files for these methods: `(name, ID, kind, describe)`.
fn files(methods: &[(&str, u64, u8, J)], prefix: &str) -> [String; 3] {
    let described = methods
        .iter()
        .map(|(n, _, _, d)| (Value::Text(n.to_string()), json_to_value(d)));
    let offer = Offer {
        node: None,
        described: Value::Map(described.collect()),
        methods: methods
            .iter()
            .map(|(name, id, kind, _)| Method {
                name: name.to_string(),
                id: *id,
                kind: *kind,
            })
            .collect(),
        origin: "// Node x, manifest y.".into(),
    };
    [Code::Ts, Code::Go, Code::Rust].map(|code| {
        let (prefix, all) = (prefix.to_string(), true);
        file_of(&offer, &Wanted { code, prefix, all }, None, None).unwrap()
    })
}

/// The type of an optional argument of this schema, in each language.
fn types_of(schema: J) -> [String; 3] {
    let [ts, go, rust] = files(
        &[(
            "m.f",
            8,
            0,
            json!({"args": {"t": "tuple", "elems": [schema]}}),
        )],
        "m.",
    );
    let between = |s: &str, from: &str, to: &str| {
        let at = s.find(from).unwrap_or_else(|| panic!("{from}: {s}")) + from.len();
        let end = s[at..].find(to).expect("end");
        s[at..at + end].to_string()
    };
    [
        between(&ts, ", arg1", ", options?"),
        between(&go, ", arg1 ", ", o alligator"),
        between(&rust, "    arg1: ", ",\n"),
    ]
}

#[test]
fn every_form_of_a_schema() {
    let point = json!({"t": "struct", "fields": {"x": {"t": "int"}}});
    for (schema, want) in [
        (json!({"t": "str"}), [": string", "string", "&str"]),
        (
            json!({"t": "bytes", "media": "image/png"}),
            [": Uint8Array", "[]byte", "&[u8]"],
        ),
        (json!({"t": "int"}), [": number | bigint", "int64", "i64"]),
        (json!({"t": "uint"}), [": number | bigint", "uint64", "u64"]),
        (
            json!({"t": "int", "min": 0}),
            [": number | bigint", "uint64", "u64"],
        ),
        (
            json!({"t": "int", "min": -5, "max": 9}),
            [": number", "int64", "i64"],
        ),
        (
            json!({"t": "uint", "max": 255}),
            [": number", "uint64", "u64"],
        ),
        (json!({"t": "float"}), [": number", "float64", "f64"]),
        (json!({"t": "bool"}), [": boolean", "bool", "bool"]),
        (json!({"t": "null"}), [": null", "struct{}", "()"]),
        (
            json!({"t": "any"}),
            [": alligator.Value", "any", "alligator::Value"],
        ),
        (
            json!({"t": "peer-id"}),
            [": alligator.PeerId", "alligator.PeerID", "PeerId"],
        ),
        (
            json!({"t": "array", "items": {"t": "str"}}),
            [": Array<string>", "[]string", "Vec<String>"],
        ),
        (
            json!({"t": "array"}),
            [": Array<alligator.Value>", "[]any", "Vec<alligator::Value>"],
        ),
        (
            json!({"t": "map", "values": {"t": "bool"}}),
            [
                ": Map<alligator.MapKey, boolean>",
                "map[any]bool",
                "BTreeMap<MapKey, bool>",
            ],
        ),
        (point.clone(), [": FArg1", "FArg1", "FArg1"]),
        (
            json!({"t": "tuple", "elems": [{"t": "str"}]}),
            [": FArg1", "FArg1", "FArg1"],
        ),
        (
            json!({"t": "enum", "enum": ["a", "b"]}),
            [": FArg1", "FArg1", "FArg1"],
        ),
        (
            json!({"t": "str", "enum": ["a", "b"]}),
            [": FArg1", "FArg1", "FArg1"],
        ),
        (
            json!({"t": "enum", "enum": [1, 2]}),
            [": 1 | 2", "uint64", "u64"],
        ),
        (
            json!({"t": "enum", "enum": [1, "a", null]}),
            [": 1 | \"a\" | null", "any", "alligator::Value"],
        ),
        (
            json!({"t": "union", "elems": [{"t": "str"}, {"t": "uint"}]}),
            [": FArg1", "FArg1", "FArg1"],
        ),
        (
            json!({"t": "union", "elems": [{"t": "str"}, {"t": "null"}]}),
            [": string | null", "*string", "Option<String>"],
        ),
        (
            json!({"t": "union", "elems": [{"t": "null"}, {"t": "bytes"}]}),
            [": Uint8Array | null", "[]byte", "Option<Vec<u8>>"],
        ),
        (
            json!({"t": "union", "elems": [{"t": "str"}, {"t": "any"}]}),
            [": alligator.Value", "any", "alligator::Value"],
        ),
        (
            json!({"t": "str", "opt": true}),
            ["?: string", "*string", "Option<&str>"],
        ),
        (
            json!({"t": "uint", "opt": true}),
            ["?: number | bigint", "*uint64", "Option<u64>"],
        ),
        (
            json!({"t": "array", "items": {"t": "str"}, "opt": true}),
            ["?: Array<string>", "[]string", "Option<Vec<String>>"],
        ),
        // a later version of the protocol, or nonsense
        (
            json!({"t": "date"}),
            [": alligator.Value", "any", "alligator::Value"],
        ),
        (
            json!({"t": "date", "opt": true}),
            ["?: alligator.Value", "any", "Option<alligator::Value>"],
        ),
        (
            json!({"t": "str", "min": "x"}),
            [": alligator.Value", "any", "alligator::Value"],
        ),
        (
            json!("str"),
            [": alligator.Value", "any", "alligator::Value"],
        ),
    ] {
        assert_eq!(types_of(schema.clone()), want, "{schema}");
    }
}

#[test]
fn the_same_schema_is_the_same_type() {
    let user = |desc: &str| json!({"t": "struct", "desc": desc, "fields": {"name": {"t": "str"}}});
    let methods = [
        (
            "u.get",
            8,
            0,
            json!({"args": {"t": "tuple", "elems": []}, "result": user("a user")}),
        ),
        (
            "u.put",
            9,
            0,
            json!({"args": {"t": "tuple", "elems": [user("user")]}, "result": {"t": "null"}}),
        ),
    ];
    let [ts, go, rust] = files(&methods, "u.");
    assert_eq!(ts.matches("export type ").count(), 3, "{ts}"); // GetResult, Peer, Options
    assert!(ts.contains("export async function put(node: alligator.RunningNode, peer: Peer, user: GetResult, options?: Options): Promise<void> {"), "{ts}");
    assert_eq!(go.matches("\ntype ").count(), 4, "{go}"); // GetResult, fields, Peer, Balanced
    assert_eq!(rust.matches("pub struct ").count(), 1, "{rust}");
}

#[test]
fn a_new_method_leaves_the_old_names() {
    let str_ =
        || json!({"args": {"t": "tuple", "elems": []}, "result": {"t": "enum", "enum": ["a"]}});
    let old = [("s.b-c", 9, 0, str_())];
    // comes first in the manifest (sorted by name) and becomes the same identifier
    let new = [("s.b.c", 12, 0, str_()), ("s.b-c", 9, 0, str_())];
    for (before, after) in files(&old, "s.").iter().zip(files(&new, "s.")) {
        let line = |s: &str| {
            let l = s
                .lines()
                .find(|l| l.contains("fun") && l.to_lowercase().contains("b"));
            l.or(s.lines().find(|l| l.starts_with("pub async fn")))
                .expect("function")
                .to_string()
        };
        assert!(after.contains(&line(before)), "{}\n{after}", line(before));
        assert!(after.contains("_12(") || after.contains("_12["), "{after}");
    }
}

/// What is left of code without comments and without what is in string literals.
fn only_code(s: &str) -> String {
    let c: Vec<char> = s.chars().collect();
    let mut out = String::new();
    let mut i = 0;
    while i < c.len() {
        match (c[i], c.get(i + 1)) {
            ('/', Some('/')) => {
                while i < c.len() && !matches!(c[i], '\n' | '\r' | '\u{2028}' | '\u{2029}') {
                    i += 1;
                }
            }
            ('/', Some('*')) => {
                i += 2;
                while i + 1 < c.len() && (c[i], c[i + 1]) != ('*', '/') {
                    i += 1;
                }
                i += 2;
            }
            ('"', _) => {
                i += 1;
                while i < c.len() && c[i] != '"' && c[i] != '\n' {
                    i += if c[i] == '\\' { 2 } else { 1 };
                }
                i += 1;
                out.push_str("\"\"");
            }
            (x, _) => {
                out.push(x);
                i += 1;
            }
        }
    }
    out
}

#[test]
fn nothing_gets_out_of_comments_and_literals() {
    // `evil(` can only come from a text; as part of a name it would have no `(` or other case
    let out = [
        "*/ evil(1) /*",
        "**//evil(1)",
        "*\u{200b}/ evil(1)",
        "\nevil(1)",
        "\revil(1)",
        "\u{2028}evil(1)",
        "\u{85}evil(1)",
        "\" evil(1) \"",
        "\\\" evil(1)",
        "\\",
        "'; evil(1); '",
        "`; evil(1); `",
        "${evil(1)}",
        "```\nevil(1)\n```",
        "~~~\nevil(1)\n~~~",
        "    evil(1)",
        "//\nevil(1)",
        "\0evil(1)",
        "\u{202e}evil(1)",
        "\u{feff}evil(1)",
        "\\u{22} evil(1)",
        "\\x22 evil(1)",
        "]]> evil(1)",
        "{@link evil(1)}",
        "@ts-nocheck",
    ];
    assert!(!files(&[("m.f", 8, 0, json!({"desc": "@ts-nocheck"}))], "m.")[0].contains("@ts-"));
    for text in out {
        let any = json!({"t": "str", "desc": text});
        let form = json!({
            "t": "struct", "desc": text,
            "fields": {text: any, "e": {"t": "enum", "enum": [text], "desc": text}, "u": {"t": "union", "desc": text, "elems": [any, {"t": "int"}]}},
        });
        let d = json!({
            "desc": text, "input": form, "item": form, "result": form,
            "args": {"t": "tuple", "elems": [any, form, {"t": "enum", "enum": [text, 1], "desc": text}]},
        });
        let name = format!("{text}.m");
        let methods: Vec<_> = (0..5)
            .map(|k| (name.clone() + &k.to_string(), 8 + k, k as u8, d.clone()))
            .collect();
        let methods: Vec<_> = methods
            .iter()
            .map(|(n, i, k, d)| (n.as_str(), *i, *k, d.clone()))
            .collect();
        for file in files(&methods, "") {
            let code = only_code(&file);
            assert!(!code.contains("evil(1"), "{text:?}\n{code}");
            assert_eq!(
                code.matches('{').count(),
                code.matches('}').count(),
                "{text:?}\n{code}"
            );
            assert!(!code.contains('\\'), "{text:?}\n{code}");
            assert!(
                file.chars()
                    .all(|c| matches!(c, '\n' | '\t') || !names::invisible(c)),
                "{text:?}"
            );
            // in Rust, code in the documentation would run as a test
            for l in file
                .lines()
                .filter_map(|l| l.trim_start().strip_prefix("/// "))
            {
                let block = ["```", "~~~", "    ", "<"];
                assert!(!block.iter().any(|b| l.starts_with(b)), "{l}");
            }
        }
    }
}

#[test]
fn which_methods() {
    let m = |name: &str| Method {
        name: name.into(),
        id: 8,
        kind: 0,
    };
    let all = ["a.x", "ab.y", "admin.status", "node.load"].map(m).to_vec();
    let names = |prefix: &str, all_: bool| -> Vec<String> {
        let w = wanted(&all, prefix, all_);
        w.into_iter().map(|m| m.name).collect()
    };
    assert_eq!(names("", false), ["a.x", "ab.y"]);
    assert_eq!(names("a.", false), ["a.x"]);
    assert_eq!(names("a", false), ["a.x", "ab.y"]);
    assert_eq!(names("", true).len(), 4);
    assert_eq!(names("admin.", false), ["admin.status"]);
}

#[test]
fn what_counts_as_the_same_file() {
    let file = format!("{MARK}\n// Node a, manifest b.\nx\ny\n");
    assert_eq!(
        content(&file),
        content(&file.replace("Node a", "Node c").replace('\n', "\r\n"))
    );
    assert_ne!(content(&file), content(&file.replace('y', "z")));
}

#[test]
fn the_line_of_the_service() {
    let of = |prefix: &str, all| Source {
        service: "my-greeter".into(),
        wanted: Wanted {
            code: Code::Go,
            prefix: prefix.into(),
            all,
        },
    };
    let line = source_line(&of("greeter.", false)).unwrap();
    assert_eq!(
        line,
        "// Service my-greeter, --lang go --prefix greeter. (alligator dev keeps this file up to date)"
    );
    for s in [of("greeter.", false), of("", false), of("a.b_c-", true)] {
        assert_eq!(read_line(&source_line(&s).unwrap()), Some(s));
    }
    // what does not fit into the line
    for prefix in ["a b", "a)", "a\nb", "ä."] {
        assert_eq!(source_line(&of(prefix, false)), None, "{prefix:?}");
    }
    // cut off, an unknown language, an option of a later version, without a language
    for (a, b) in [
        (" keeps this", ""),
        ("--lang go", "--lang de"),
        ("--lang go", "--lang go --new x"),
        ("--lang go ", ""),
    ] {
        assert_eq!(read_line(&line.replace(a, b)), None, "{b:?}");
    }
    // only as the third line of a file of this command; for --check it does not count
    let file = format!("{MARK}\n// Node a.\n{line}\nx\n");
    assert_eq!(source_in(&file), Some(of("greeter.", false)));
    assert_eq!(source_in(&file.replace('\n', "\r\n")), source_in(&file));
    assert_eq!(source_in(&file.replacen("Code", "code", 1)), None);
    assert_eq!(source_in(&format!("{MARK}\n{line}\nx\n")), None);
    assert_eq!(content(&file), content(&format!("{MARK}\n// Node b.\nx\n")));
}

#[test]
fn the_go_package() {
    assert_eq!(go_package(None, "my-service."), "myservice");
    assert_eq!(go_package(None, ""), "client");
    assert_eq!(
        go_package(Some(Path::new("no-such/My-Greeter/x.go")), ""),
        "mygreeter"
    );
    // reserved, or not a name at all
    assert_eq!(
        go_package(Some(Path::new("no-such/func/x.go")), "2d."),
        "client"
    );
    assert_eq!(
        package_line("// package a\npackage main // x\n"),
        Some("main")
    );
}

/// Old methods (SPEC 7.3): the editor shows the function crossed out and says what to use.
#[test]
fn old_methods_are_deprecated() {
    let args =
        json!({"t": "tuple", "elems": [{"t": "str", "desc": "which one, if there are several"}]});
    let methods = [
        (
            "shop.order",
            8,
            0,
            json!({"desc": "orders", "args": args, "replacedBy": "shop.order.v2"}),
        ),
        ("shop.order.v2", 9, 0, json!({"desc": "orders"})),
        ("shop.price", 10, 0, json!({"replacedBy": "price.now"})),
        ("price.now", 11, 0, json!({})),
        ("shop.gone", 12, 0, json!({"deprecated": true})),
        ("shop.bad", 13, 0, json!({"replacedBy": "*/ x"})),
    ];
    let [ts, go, rust] = files(&methods, "shop.");
    for (code, marks) in [
        (
            &ts,
            [
                "/**\n * orders\n * @deprecated use orderV2, which calls shop.order.v2\n * @param arg1 which one, if there are several",
                " * @deprecated use the method price.now\n */\nexport async function price(",
                " * @deprecated the node is going to take this method away\n */\n",
            ],
        ),
        (
            &go,
            [
                "//\n// Deprecated: use OrderV2, which calls shop.order.v2.\nfunc Order",
                "//\n// Deprecated: use the method price.now.\nfunc Price",
                "//\n// Deprecated: the node is going to take this method away.\n",
            ],
        ),
        (
            &rust,
            [
                "#[deprecated(note = \"use order_v2, which calls shop.order.v2\")]\npub async fn order(",
                "#[deprecated(note = \"use the method price.now\")]\npub async fn price(",
                "#[deprecated(note = \"the node is going to take this method away\")]\n",
            ],
        ),
    ] {
        for mark in marks {
            assert!(code.contains(mark), "{mark}: {code}");
        }
        let count = code.to_lowercase().matches("deprecated").count();
        assert_eq!(count, 3, "only the old ones: {code}");
    }
}
