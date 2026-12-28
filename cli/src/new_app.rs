//! `alligator new app <name>` (PLANUNG PN1, step 5): a program for the computers of users.
//! Every installation is a node of its own: it creates its key in the data folder of the user
//! and joins a network with an invitation. So a project gets only the code (`apps/<name>`),
//! nothing under `networks/`.

use std::path::Path;

use crate::args::{Args, flag, many};
use crate::dev_app::note_app;
use crate::i18n::{Lang, R, fail, msg};
use crate::new::{
    DEV, GROUP, code_arg, folders, lib_arg, must_be_new, name_arg, project_dir, tool_hints,
};
use crate::new_files::{
    Code, code_name, template, with_library, write, write_cargo_config, write_gitignore,
};
use crate::{Io, p};

/// The names in the templates.
const APP: &str = "my-app";
const SERVICE: &str = "my-service";
/// The service of the examples, for an app without a project or before its first service.
const EXAMPLE_SERVICE: &str = "images";

/// The files of an app, relative to its folder; the package files are those of a service.
fn app_files(c: Code) -> &'static [(&'static str, &'static str)] {
    match c {
        Code::Rust => &[
            ("Cargo.toml", template!("rust/Cargo.toml.txt")),
            ("src/main.rs", template!("app/rust/src/main.rs")),
            ("src/app.rs", template!("app/rust/src/app.rs")),
            ("src/methods.rs", template!("app/rust/src/methods.rs")),
            ("src/tests.rs", template!("app/rust/src/tests.rs")),
        ],
        Code::Ts => &[
            ("package.json", template!("ts/package.json.txt")),
            ("tsconfig.json", template!("ts/tsconfig.json")),
            ("main.ts", template!("app/ts/main.ts")),
            ("app.ts", template!("app/ts/app.ts")),
            ("methods.ts", template!("app/ts/methods.ts")),
            ("app.test.ts", template!("app/ts/app.test.ts")),
        ],
        Code::Go => &[
            ("go.mod", template!("go/go.mod.txt")),
            ("main.go", template!("app/go/main.go")),
            ("app.go", template!("app/go/app.go")),
            ("methods.go", template!("app/go/methods.go")),
            ("app_test.go", template!("app/go/app_test.go")),
        ],
    }
}

/// What the README and the output say for a language.
struct Commands {
    /// Once before the first start; empty if nothing is needed.
    prepare: &'static str,
    run: &'static str,
    with_data: &'static str,
    test: &'static str,
    main: &'static str,
    app: &'static str,
    methods: &'static str,
}

fn commands(c: Code) -> Commands {
    match c {
        Code::Rust => Commands {
            prepare: "",
            run: "cargo run",
            with_data: "cargo run -- --data",
            test: "cargo test",
            main: "src/main.rs",
            app: "src/app.rs",
            methods: "src/methods.rs",
        },
        Code::Ts => Commands {
            prepare: "npm install",
            run: "npm start",
            with_data: "node main.ts --data",
            test: "npm test",
            main: "main.ts",
            app: "app.ts",
            methods: "methods.ts",
        },
        Code::Go => Commands {
            prepare: "go mod tidy",
            run: "go run .",
            with_data: "go run . --data",
            test: "go test",
            main: "main.go",
            app: "app.go",
            methods: "methods.go",
        },
    }
}

struct App<'a> {
    name: &'a str,
    code: Code,
    /// The service whose method `hello` the app calls.
    service: &'a str,
    /// Folder with the settings of that service, for `invite create --node`.
    node: &'a str,
    /// A checkout of the repository instead of the published library (`--lib`).
    lib: Option<&'a Path>,
}

/// Both names at once: one of them may contain the name of the other template.
fn fill(text: &str, name: &str, service: &str) -> String {
    text.replace(APP, "\0")
        .replace(SERVICE, service)
        .replace('\0', name)
}

fn app_file(path: &str, template: &str, a: &App) -> String {
    match path {
        // in the package files `my-service` is the name of the package
        "Cargo.toml" | "go.mod" | "package.json" => {
            let t = with_library(template, a.code, a.lib).replace(" node/node.json", "");
            fill(&t, a.name, a.name)
        }
        _ => fill(template, a.name, a.service),
    }
}

fn readme(a: &App, lang: Lang) -> String {
    let t = match lang {
        Lang::De => template!("app/README.de.md"),
        Lang::En => template!("app/README.en.md"),
    };
    let c = commands(a.code);
    let prepare = match c.prepare {
        "" => String::new(),
        x => format!("   {x}\n"),
    };
    let t = t
        .replace("   PREPARE\n", &prepare)
        .replace("NODE_DIR", a.node)
        .replace("WITH_DATA", c.with_data)
        .replace("MAIN_FILE", c.main)
        .replace("APP_FILE", c.app)
        .replace("METHODS_FILE", c.methods)
        .replace("RUN", c.run)
        .replace("TEST", c.test);
    fill(&t, a.name, a.service)
}

fn write_app(dir: &Path, a: &App, lang: Lang) -> R<()> {
    for (path, template) in app_files(a.code) {
        write(&dir.join(path), &app_file(path, template, a))?;
    }
    write(&dir.join("README.md"), &readme(a, lang))
}

pub fn new_app(a: &Args, io: &mut Io) -> R<()> {
    let name = name_arg(a)?;
    // the network, its profile and its roots come with the invitation
    let given = ["app-key", "app-key-file", "profile", "root", "network"]
        .into_iter()
        .find(|o| !many(a, o).is_empty())
        .or_else(|| ["classic", "pq"].into_iter().find(|f| flag(a, f)));
    if let Some(option) = given {
        return Err(fail("newAppNoNetwork", p!("name" => option)));
    }
    let project = project_dir(io);
    let dir = match &project {
        Some(p) => {
            must_be_new(&p.join("services").join(&name))?;
            p.join("apps").join(&name)
        }
        None => io.path(&name),
    };
    must_be_new(&dir)?;
    let code = code_arg(a, io)?;
    let lib = lib_arg(a, code, io)?;
    let services = (project.as_ref()).map_or(Vec::new(), |p| folders(&p.join("services")));
    let service = services.first().map_or(EXAMPLE_SERVICE, |s| s);
    let node = match &project {
        Some(_) => format!("networks/{DEV}/{service}"),
        None => format!("{service}/node"),
    };
    let app = App {
        name: &name,
        code,
        service,
        node: &node,
        lib: lib.as_deref(),
    };
    write_app(&dir, &app, io.lang)?;
    if let (Some(p), false) = (&project, services.is_empty()) {
        note_app(p, &name, service)?;
    }
    match &project {
        Some(p) if code == Code::Rust => write_cargo_config(p)?,
        Some(_) => {}
        None => write_gitignore(&dir, false)?,
    }
    let c = commands(code);
    let prepare = match c.prepare {
        "" => String::new(),
        x => format!("{x}\n  "),
    };
    let dev = match &project {
        Some(_) if !services.is_empty() => msg(io.lang, "newAppDev", &p!()),
        _ => String::new(),
    };
    let shown = match &project {
        Some(_) => format!("apps/{name}"),
        None => name.clone(),
    };
    io.out(&msg(
        io.lang,
        "newApp",
        &p!("name" => name, "code" => code_name(code), "dir" => shown, "service" => service, "dev" => dev,
            "main" => c.main, "group" => GROUP, "node" => node,
            "start" => format!("{prepare}{}", c.run), "test" => c.test),
    ));
    tool_hints(code, io);
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn names_of_the_other_template() {
        let t = fill("my-app calls my-service.hello", "my-service-2", "my-app");
        assert_eq!(t, "my-service-2 calls my-app.hello");
    }

    #[test]
    fn no_placeholder_is_left() {
        for code in [Code::Rust, Code::Ts, Code::Go] {
            let a = App {
                name: "shop",
                code,
                service: "images",
                node: "networks/dev/images",
                lib: None,
            };
            let mut texts: Vec<String> = (app_files(code).iter())
                .map(|(path, t)| app_file(path, t, &a))
                .collect();
            texts.extend([readme(&a, Lang::De), readme(&a, Lang::En)]);
            for t in texts {
                for x in [
                    "my-app",
                    "my-service",
                    "_FILE",
                    "PREPARE",
                    "RUN",
                    "TEST",
                    "NODE_DIR",
                    "WITH_DATA",
                    "ALLIGATOR:",
                    "node/node.json",
                ] {
                    assert!(!t.contains(x), "{code:?}: {x} in\n{t}");
                }
            }
        }
    }
}
