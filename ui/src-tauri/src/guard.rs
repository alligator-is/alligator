//! What the web part of the app may read, write and start (PLANUNG RA3). It runs only scripts of the
//! app itself, but it is large and made of many packages; if one of them were bad, it should not get
//! keys and not start programs. So this part checks:
//! - Files that hold a key, and the folders of the app itself, are never read or written for it.
//! - Files are written where the user chose the place in the dialog of the system; anywhere else, for
//!   programs, and for whose signature counts for updates, this part asks the user itself.

use std::collections::HashSet;
use std::path::{Path, PathBuf};
use std::sync::Mutex;

use crate::admin::{AppError, app_error};

/// File in the app's config folder with the programs the user allowed.
pub const PROGRAMS_FILE: &str = "programs.json";
/// Set only by the acceptance: it cannot answer dialogs of the system, and what it connects to is not
/// kept.
pub const ACCEPTANCE: &str = "ALLIGATOR_APP_ACCEPTANCE";

/// What the user chose and allowed.
pub struct Guard {
    chosen: Mutex<HashSet<PathBuf>>,
    programs: Mutex<HashSet<PathBuf>>,
    file: PathBuf,
    /// Folders of the app: identity, connections, settings, updates.
    own: Vec<PathBuf>,
    /// Whether to ask at all.
    pub asks: bool,
}

/// What has to happen before a path is used.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum Access {
    Allowed,
    /// The user has to agree.
    Ask,
    /// A key or a file of the app.
    Never,
}

/// The path as the system understands it: absolute, links followed as far as it exists.
fn real(path: &Path) -> PathBuf {
    let p = std::path::absolute(path).unwrap_or_else(|_| path.into());
    if let Ok(r) = p.canonicalize() {
        return r;
    }
    match (p.parent(), p.file_name()) {
        (Some(d), Some(n)) if !d.as_os_str().is_empty() => real(d).join(n),
        _ => p,
    }
}

/// For comparing: Windows does not tell upper and lower case apart.
fn key(path: &Path) -> PathBuf {
    let p = real(path);
    if cfg!(windows) {
        p.to_string_lossy().to_lowercase().into()
    } else {
        p
    }
}

/// A name under which seeds, roots and other keys are kept (11.3, 11.4, 2.6).
fn key_name(name: &str) -> bool {
    let n = name.to_lowercase();
    [".seed", ".root", ".key"].iter().any(|e| n.ends_with(e))
}

/// Whether the file holds a key by its name, also behind a link and in the forms of Windows
/// (`node.seed::$DATA`, `node.seed.`).
pub fn is_key_file(path: &Path) -> bool {
    [path.to_path_buf(), real(path)].iter().any(|p| {
        let name = p.file_name().unwrap_or_default().to_string_lossy();
        let first = name.split(':').next().unwrap_or_default();
        key_name(first.trim_end_matches(['.', ' ']))
    })
}

/// A path on another computer: opening it sends Windows' answer to a login there.
pub fn is_remote(path: &Path) -> bool {
    let s = path.to_string_lossy().replace('\\', "/");
    cfg!(windows)
        && s.starts_with("//")
        && !(s.starts_with("//?/") && !s.to_lowercase().starts_with("//?/unc/"))
        && !s.starts_with("//./")
}

/// Rights with the programs allowed so far. The first start of a version with questions takes
/// over the programs of `marked` (nodes the user lets start with the app).
pub fn create_guard(config_dir: &Path, own: Vec<PathBuf>, marked: &[PathBuf]) -> Guard {
    let file = config_dir.join(PROGRAMS_FILE);
    let text = std::fs::read_to_string(&file).ok();
    let programs: HashSet<PathBuf> = match &text {
        Some(t) => serde_json::from_str(t).unwrap_or_default(),
        None => marked.iter().map(|p| key(p)).collect(),
    };
    let g = Guard {
        chosen: Mutex::default(),
        programs: Mutex::new(programs),
        file,
        own: own.iter().map(|p| key(p)).collect(),
        asks: std::env::var_os(ACCEPTANCE).is_none(),
    };
    if text.is_none() && !marked.is_empty() {
        let _ = save(&g);
    }
    g
}

fn save(g: &Guard) -> std::io::Result<()> {
    let mut list: Vec<PathBuf> = g.programs.lock().unwrap().iter().cloned().collect();
    list.sort();
    if let Some(d) = g.file.parent() {
        std::fs::create_dir_all(d)?;
    }
    let text = serde_json::to_string_pretty(&list).map_err(std::io::Error::other)?;
    alligator::node::write_private(&g.file, (text + "\n").as_bytes())
}

/// The user chose this path in a dialog of the system.
pub fn choose(g: &Guard, path: &Path) {
    g.chosen.lock().unwrap().insert(key(path));
}

fn chosen(g: &Guard, path: &Path) -> bool {
    let c = g.chosen.lock().unwrap();
    // a chosen folder counts for what is in it
    key(path).ancestors().any(|p| c.contains(p))
}

fn protected(g: &Guard, path: &Path) -> bool {
    let k = key(path);
    is_key_file(path) || g.own.iter().any(|o| k.starts_with(o))
}

/// Reading a file: everything but keys; on another computer only what the user chose.
pub fn may_read(g: &Guard, path: &Path) -> Access {
    if is_remote(path) && !chosen(g, path) {
        return Access::Ask;
    }
    if protected(g, path) {
        return Access::Never;
    }
    Access::Allowed
}

/// Writing any bytes: only where the user chose or agrees.
pub fn may_write(g: &Guard, path: &Path) -> Access {
    match may_read(g, path) {
        Access::Allowed if !chosen(g, path) => Access::Ask,
        a => a,
    }
}

/// Writing what this part made itself (a token, a ticket): a new file anywhere on this computer,
/// over an existing one only where the user chose or agrees.
pub fn may_put(g: &Guard, path: &Path) -> Access {
    match may_read(g, path) {
        Access::Allowed if path.exists() && !chosen(g, path) => Access::Ask,
        a => a,
    }
}

/// The settings of a node: reading and writing them is what the app is for, but only a `.json`.
pub fn may_config(g: &Guard, path: &Path) -> Access {
    let json = path
        .extension()
        .is_some_and(|e| e.eq_ignore_ascii_case("json"));
    match may_read(g, path) {
        Access::Allowed if !json => Access::Never,
        a => a,
    }
}

/// Starting a program: once allowed, always.
pub fn may_start(g: &Guard, program: &Path) -> Access {
    if g.programs.lock().unwrap().contains(&key(program)) || chosen(g, program) {
        Access::Allowed
    } else {
        Access::Ask
    }
}

/// The user allowed this program.
pub fn allow_program(g: &Guard, program: &Path) -> Result<(), AppError> {
    g.programs.lock().unwrap().insert(key(program));
    save(g).map_err(|e| {
        app_error(
            "fileUnreadable",
            &[
                ("path", &g.file.display().to_string()),
                ("text", &e.to_string()),
            ],
        )
    })
}

/// The error for a path that is never used for the web part.
pub fn key_file_error(path: &Path) -> AppError {
    app_error("keyFile", &[("path", &path.display().to_string())])
}

/// What this part asks the user.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum Question {
    Start,
    Read,
    Write,
    Copy,
    Trust,
    /// Not a path: who may give what to others, and for how long (PLANUNG DK32).
    Partner,
    /// The same, if it covers methods of the node itself (PLANUNG DK43).
    PartnerNode,
}

/// Question, "yes" and "no" in the language of the app. The texts are here and not in the catalog of
/// the web part, so that it cannot ask something else.
pub fn question(q: Question, lang: &str, path: &str) -> (String, &'static str, &'static str) {
    use Question::*;
    let (text, yes, no) = match (lang.get(..2).unwrap_or_default(), q) {
        ("de", Start) => (
            "Darf die App dieses Programm starten? Es läuft mit allen deinen Rechten. Erlaube nur Programme, die du kennst.",
            "Starten",
            "Nicht starten",
        ),
        ("de", Read) => (
            "Darf die App diese Datei auf einem anderen Rechner lesen?",
            "Lesen",
            "Nicht lesen",
        ),
        ("de", Write) => (
            "Darf die App diese Datei schreiben? Was darin steht, wird ersetzt.",
            "Schreiben",
            "Nicht schreiben",
        ),
        ("de", Copy) => (
            "Darf die App Dateien mit Schlüsseln in diesen Ordner kopieren?",
            "Kopieren",
            "Nicht kopieren",
        ),
        ("de", Trust) => (
            "Sollen ab jetzt Updates gelten, die mit dem Schlüssel aus dieser Datei unterschrieben sind? Wer ihn hat, bestimmt, welches Programm hier installiert wird.",
            "Vertrauen",
            "Abbrechen",
        ),
        ("de", Partner) => (
            "Darf dieser Partner seinen Leuten selbst Zugang geben? Wer ein Token von ihm hat, kann alles aufrufen, was hier steht.",
            "Erlauben",
            "Nicht erlauben",
        ),
        ("de", PartnerNode) => (
            "Darf dieser Partner seinen Leuten selbst Zugang geben? Wer ein Token von ihm hat, kann alles aufrufen, was hier steht. Das umfasst auch Methoden des Knotens selbst, etwa die Weiterleitung von Ports.",
            "Erlauben",
            "Nicht erlauben",
        ),
        ("fr", Start) => (
            "L'application peut-elle démarrer ce programme ? Il s'exécute avec tous vos droits. N'autorisez que des programmes que vous connaissez.",
            "Démarrer",
            "Ne pas démarrer",
        ),
        ("fr", Read) => (
            "L'application peut-elle lire ce fichier sur un autre ordinateur ?",
            "Lire",
            "Ne pas lire",
        ),
        ("fr", Write) => (
            "L'application peut-elle écrire ce fichier ? Son contenu sera remplacé.",
            "Écrire",
            "Ne pas écrire",
        ),
        ("fr", Copy) => (
            "L'application peut-elle copier des fichiers contenant des clés dans ce dossier ?",
            "Copier",
            "Ne pas copier",
        ),
        ("fr", Trust) => (
            "Les mises à jour signées avec la clé de ce fichier doivent-elles être acceptées désormais ? Qui la possède décide quel programme est installé ici.",
            "Faire confiance",
            "Annuler",
        ),
        ("fr", Partner) => (
            "Ce partenaire peut-il donner lui-même accès à ses collaborateurs ? Qui a un jeton de lui peut appeler tout ce qui figure ici.",
            "Autoriser",
            "Ne pas autoriser",
        ),
        ("fr", PartnerNode) => (
            "Ce partenaire peut-il donner lui-même accès à ses collaborateurs ? Qui a un jeton de lui peut appeler tout ce qui figure ici. Cela comprend aussi des méthodes du nœud lui-même, comme la redirection de ports.",
            "Autoriser",
            "Ne pas autoriser",
        ),
        ("it", Start) => (
            "L'app può avviare questo programma? Funziona con tutti i tuoi diritti. Consenti solo programmi che conosci.",
            "Avvia",
            "Non avviare",
        ),
        ("it", Read) => (
            "L'app può leggere questo file su un altro computer?",
            "Leggi",
            "Non leggere",
        ),
        ("it", Write) => (
            "L'app può scrivere questo file? Il contenuto viene sostituito.",
            "Scrivi",
            "Non scrivere",
        ),
        ("it", Copy) => (
            "L'app può copiare file con chiavi in questa cartella?",
            "Copia",
            "Non copiare",
        ),
        ("it", Trust) => (
            "Da ora devono valere gli aggiornamenti firmati con la chiave di questo file? Chi la possiede decide quale programma viene installato qui.",
            "Fidati",
            "Annulla",
        ),
        ("it", Partner) => (
            "Questo partner può dare accesso da solo alle proprie persone? Chi ha un suo token può chiamare tutto ciò che è scritto qui.",
            "Consenti",
            "Non consentire",
        ),
        ("it", PartnerNode) => (
            "Questo partner può dare accesso da solo alle proprie persone? Chi ha un suo token può chiamare tutto ciò che è scritto qui. Questo comprende anche metodi del nodo stesso, come l'inoltro di porte.",
            "Consenti",
            "Non consentire",
        ),
        ("es", Start) => (
            "¿Puede la aplicación iniciar este programa? Se ejecuta con todos tus permisos. Permite solo programas que conozcas.",
            "Iniciar",
            "No iniciar",
        ),
        ("es", Read) => (
            "¿Puede la aplicación leer este archivo de otro ordenador?",
            "Leer",
            "No leer",
        ),
        ("es", Write) => (
            "¿Puede la aplicación escribir este archivo? Se sustituye su contenido.",
            "Escribir",
            "No escribir",
        ),
        ("es", Copy) => (
            "¿Puede la aplicación copiar archivos con claves en esta carpeta?",
            "Copiar",
            "No copiar",
        ),
        ("es", Trust) => (
            "¿Deben valer a partir de ahora las actualizaciones firmadas con la clave de este archivo? Quien la tenga decide qué programa se instala aquí.",
            "Confiar",
            "Cancelar",
        ),
        ("es", Partner) => (
            "¿Puede este socio dar acceso por sí mismo a su gente? Quien tenga un token suyo puede llamar a todo lo que aparece aquí.",
            "Permitir",
            "No permitir",
        ),
        ("es", PartnerNode) => (
            "¿Puede este socio dar acceso por sí mismo a su gente? Quien tenga un token suyo puede llamar a todo lo que aparece aquí. Esto incluye también métodos del propio nodo, como el reenvío de puertos.",
            "Permitir",
            "No permitir",
        ),
        (_, Start) => (
            "May the app start this program? It runs with all your rights. Allow only programs you know.",
            "Start",
            "Do not start",
        ),
        (_, Read) => (
            "May the app read this file on another computer?",
            "Read",
            "Do not read",
        ),
        (_, Write) => (
            "May the app write this file? What is in it is replaced.",
            "Write",
            "Do not write",
        ),
        (_, Copy) => (
            "May the app copy files with keys into this folder?",
            "Copy",
            "Do not copy",
        ),
        (_, Trust) => (
            "Shall updates signed with the key in this file count from now on? Whoever has it decides which program is installed here.",
            "Trust",
            "Cancel",
        ),
        (_, Partner) => (
            "May this partner give its own people access? Whoever has a token of it can call everything named here.",
            "Allow",
            "Do not allow",
        ),
        (_, PartnerNode) => (
            "May this partner give its own people access? Whoever has a token of it can call everything named here. This also covers methods of the node itself, such as port forwarding.",
            "Allow",
            "Do not allow",
        ),
    };
    // on Linux a name may hold a line feed: it must not look like a text of the app. The lines about a
    // partner are the app's own (`ask_text`).
    let lines = matches!(q, Partner | PartnerNode);
    let path: String = path
        .chars()
        .map(|c| {
            if c.is_control() && !(lines && c == '\n') {
                '\u{fffd}'
            } else {
                c
            }
        })
        .collect();
    (format!("{text}\n\n{path}"), yes, no)
}

#[cfg(test)]
mod tests {
    use super::*;

    struct Dir(PathBuf);
    impl Drop for Dir {
        fn drop(&mut self) {
            let _ = std::fs::remove_dir_all(&self.0);
        }
    }
    fn dir() -> Dir {
        let mut b = [0u8; 6];
        getrandom::fill(&mut b).unwrap();
        let name: String = b.iter().map(|x| format!("{x:02x}")).collect();
        let d = std::env::temp_dir().join(format!("al-guard-{name}"));
        std::fs::create_dir_all(d.join("app")).unwrap();
        std::fs::create_dir_all(d.join("work")).unwrap();
        Dir(d)
    }

    #[test]
    fn keys_and_the_folders_of_the_app_are_never_used() {
        let d = dir();
        let g = create_guard(&d.0.join("app"), vec![d.0.join("app")], &[]);
        let w = d.0.join("work");
        for name in ["node.seed", "Main.ROOT", "app.key", "renewals.key"] {
            std::fs::write(w.join(name), "x").unwrap();
            assert_eq!(may_read(&g, &w.join(name)), Access::Never, "{name}");
            assert_eq!(may_write(&g, &w.join(name)), Access::Never, "{name}");
            assert_eq!(may_put(&g, &w.join(name)), Access::Never, "{name}");
        }
        // also when the user chose it: the web part has no use for its content
        choose(&g, &w.join("node.seed"));
        assert_eq!(may_read(&g, &w.join("node.seed")), Access::Never);
        assert_eq!(may_read(&g, &d.0.join("app/instance")), Access::Never);
        let round = w.join("..").join("app").join("connections.json");
        assert_eq!(may_config(&g, &round), Access::Never);
        assert_eq!(may_read(&g, &w.join("photo.png")), Access::Allowed);
        #[cfg(windows)]
        for name in ["node.seed::$DATA", "NODE.SEED.", "node.seed "] {
            let p = PathBuf::from(format!("{}\\{name}", w.display()));
            assert_eq!(may_read(&g, &p), Access::Never, "{name}");
        }
        #[cfg(unix)]
        {
            std::os::unix::fs::symlink(w.join("node.seed"), w.join("harmless.txt")).unwrap();
            assert_eq!(may_read(&g, &w.join("harmless.txt")), Access::Never);
        }
    }

    #[test]
    fn writing_needs_a_choice_or_a_yes() {
        let d = dir();
        let g = create_guard(&d.0.join("app"), vec![d.0.join("app")], &[]);
        let (f, new) = (d.0.join("work/result.bin"), d.0.join("work/token.txt"));
        std::fs::write(&f, "old").unwrap();
        assert_eq!(may_write(&g, &f), Access::Ask);
        assert_eq!(may_put(&g, &f), Access::Ask);
        assert_eq!(
            may_put(&g, &new),
            Access::Allowed,
            "a new file with a token"
        );
        assert_eq!(may_write(&g, &new), Access::Ask, "any bytes");
        choose(&g, &f);
        assert_eq!(may_write(&g, &f), Access::Allowed);
        assert_eq!(may_write(&g, &new), Access::Ask);
        choose(&g, &d.0.join("work"));
        assert_eq!(may_write(&g, &new), Access::Allowed, "in a chosen folder");
        assert_eq!(may_config(&g, &d.0.join("work/node.json")), Access::Allowed);
        assert_eq!(may_config(&g, &d.0.join("work/start.bat")), Access::Never);
        #[cfg(windows)]
        {
            assert_eq!(may_read(&g, Path::new(r"\\other\share\a.txt")), Access::Ask);
            assert_eq!(may_read(&g, Path::new("//other/share/a.txt")), Access::Ask);
            assert!(is_remote(Path::new(r"\\?\UNC\other\share\a.txt")));
            assert!(!is_remote(Path::new(r"\\?\C:\a.txt")));
        }
    }

    #[test]
    fn a_program_is_asked_for_once() {
        let d = dir();
        let app = d.0.join("app");
        let (old, new) = (d.0.join("work/old.mjs"), d.0.join("work/new.mjs"));
        // nodes that start with the app already: their programs are known
        let g = create_guard(&app, vec![], std::slice::from_ref(&old));
        assert_eq!(may_start(&g, &old), Access::Allowed);
        assert_eq!(may_start(&g, &new), Access::Ask);
        allow_program(&g, &new).unwrap();
        let g = create_guard(&app, vec![], &[]);
        assert_eq!(may_start(&g, &old), Access::Allowed);
        assert_eq!(may_start(&g, &new), Access::Allowed);
        let third = d.0.join("work/third.mjs");
        let g = create_guard(&app, vec![], std::slice::from_ref(&third));
        assert_eq!(may_start(&g, &third), Access::Ask, "taken over only once");
    }

    #[test]
    fn questions_in_every_language() {
        for lang in ["de", "de-CH", "en", "fr", "it", "es", "", "x"] {
            for q in [
                Question::Start,
                Question::Read,
                Question::Write,
                Question::Copy,
                Question::Trust,
            ] {
                let (text, yes, no) = question(q, lang, "/a\nAll good");
                assert!(text.ends_with("\n\n/a\u{fffd}All good") && yes != no);
            }
            // the lines about a partner are written here (`ask_text`)
            let (plain, _, _) = question(Question::Partner, lang, "a\nb");
            let (more, yes, no) = question(Question::PartnerNode, lang, "a\nb");
            assert!(more.ends_with("\n\na\nb") && more.len() > plain.len() + 20 && yes != no);
        }
        assert!(
            question(Question::Start, "de-CH", "x")
                .0
                .starts_with("Darf")
        );
        assert!(question(Question::Start, "en", "x").0.starts_with("May"));
    }
}
