//! Rust part of the desktop app (PLANUNG 9.3b, 61): Tauri commands over the library
//! `alligator`. The React UI only calls these commands and never holds keys; it never talks to
//! the network itself.

pub mod admin;
pub mod autostart;
pub mod backup;
pub mod call_args;
pub mod config_file;
pub mod deeplink;
pub mod editor;
pub mod invites;
pub mod licenses;
mod own_program;
pub mod runner;
pub mod signing;
pub mod tray;
pub mod updater;

use std::sync::{Arc, Mutex};

use admin::{AppError, Connections, TargetInput};
use runner::{InitInput, Runner, StartInput};
use serde::Serialize;
use signing::{IssueInput, Keys};
use tauri::ipc::Channel;
use tauri::{Manager, RunEvent, State, WindowEvent};

/// What `app_info` reports.
#[derive(Serialize)]
pub struct AppInfo {
    pub version: String,
    /// Own peer ID in profile pq, and in profile classic (for tokens in a classic network).
    pub peer: String,
    #[serde(rename = "peerClassic")]
    pub peer_classic: String,
}

/// The app ends after this time even if a node does not answer its goodbye.
const LEAVE: std::time::Duration = std::time::Duration::from_secs(3);

#[tauri::command]
fn app_info(c: State<'_, Connections>) -> AppInfo {
    AppInfo {
        version: env!("CARGO_PKG_VERSION").into(),
        peer: admin::own_peer(&c.seed, alligator::identity::Profile::Pq),
        peer_classic: admin::own_peer(&c.seed, alligator::identity::Profile::Classic),
    }
}

#[tauri::command]
async fn connect(c: State<'_, Connections>, target: TargetInput) -> Result<String, AppError> {
    admin::connect(&c, &target).await
}

#[tauri::command]
async fn disconnect(c: State<'_, Connections>, id: u32) -> Result<(), AppError> {
    admin::disconnect(&c, id).await;
    Ok(())
}

#[tauri::command]
async fn call(
    c: State<'_, Connections>,
    id: u32,
    method: String,
    args: Vec<String>,
) -> Result<String, AppError> {
    admin::call(&c, id, &method, &args).await
}

/// Candidates of a distributed call over all connected nodes (SPEC 12.5, PLANUNG 64).
#[tauri::command]
async fn candidates(
    c: State<'_, Connections>,
    method: String,
    kind: u8,
    needs: Option<String>,
) -> Result<String, AppError> {
    admin::candidates(&c, &method, kind, needs.as_deref()).await
}

/// A distributed call over all connected nodes; the result names the node that answered.
#[tauri::command]
async fn balanced_call(
    c: State<'_, Connections>,
    method: String,
    args: Vec<String>,
    needs: Option<String>,
    mode: Option<String>,
    key: Option<String>,
) -> Result<String, AppError> {
    admin::balanced_call(&c, &method, &args, needs.as_deref(), mode, key).await
}

/// Roots whose tokens confirm the groups and zones of nodes (PLANUNG 4e.6); the number taken.
#[tauri::command]
fn group_roots(c: State<'_, Connections>, roots: Vec<String>) -> usize {
    admin::set_group_roots(&c, &roots)
}

#[tauri::command]
async fn describe(c: State<'_, Connections>, id: u32, lang: String) -> Result<String, AppError> {
    admin::describe(&c, id, &lang).await
}

/// Opens a stream; its events (`{"item"}`, `{"end"}`, `{"error"}` as JSON text) arrive on
/// `on_event` in order.
#[tauri::command]
async fn open_stream(
    c: State<'_, Connections>,
    id: u32,
    method: String,
    args: Vec<String>,
    options: Option<admin::StreamOptions>,
    on_event: Channel<String>,
) -> Result<u32, AppError> {
    admin::open_stream_with(
        &c,
        id,
        &method,
        &args,
        options.unwrap_or_default(),
        move |e| {
            let _ = on_event.send(e);
        },
    )
    .await
}

/// Writes bytes (hex, e.g. a call's result) to a file; the number of bytes.
#[tauri::command]
fn save_bytes(path: String, hex: String) -> Result<usize, AppError> {
    admin::save_bytes(&path, &hex)
}

/// A small file as `hex:…` for a bytes argument (bigger ones go as a stream).
#[tauri::command]
fn load_bytes(path: String) -> Result<String, AppError> {
    admin::load_bytes(&path)
}

#[tauri::command]
fn file_head(path: String) -> Result<String, AppError> {
    admin::file_head(&path)
}

#[tauri::command]
async fn close_stream(c: State<'_, Connections>, stream: u32) -> Result<(), AppError> {
    admin::close_stream(&c, stream).await;
    Ok(())
}

#[tauri::command]
async fn admin(
    c: State<'_, Connections>,
    id: u32,
    op: String,
    args: Vec<String>,
) -> Result<String, AppError> {
    admin::admin_op(&c, id, &op, &args).await
}

/// Runs signing work (Argon2, ML-DSA) off the UI thread.
async fn blocking<T: Send + 'static>(
    keys: &State<'_, Arc<Keys>>,
    f: impl FnOnce(&Keys) -> Result<T, AppError> + Send + 'static,
) -> Result<T, AppError> {
    let keys = keys.inner().clone();
    tauri::async_runtime::spawn_blocking(move || f(&keys))
        .await
        .map_err(|e| admin::app_error("sign", &[("code", "task"), ("text", &e.to_string())]))?
}

#[tauri::command]
async fn root_init(
    keys: State<'_, Arc<Keys>>,
    path: String,
    profile: String,
    passphrase: String,
) -> Result<String, AppError> {
    blocking(&keys, move |k| {
        signing::root_init(k, &path, &profile, &passphrase)
    })
    .await
}

#[tauri::command]
async fn root_unlock(
    keys: State<'_, Arc<Keys>>,
    path: String,
    passphrase: String,
) -> Result<String, AppError> {
    blocking(&keys, move |k| signing::root_unlock(k, &path, &passphrase)).await
}

/// A suggestion for a new folder: `Documents/Alligator/<name>`, with `-2`, `-3` … when that one
/// exists and is not empty. None without a documents folder or with a name that is not plain.
#[tauri::command]
fn suggest_dir(app: tauri::AppHandle, name: String) -> Option<String> {
    if name.is_empty() || name.contains(['/', '\\', ':']) || name.starts_with('.') {
        return None;
    }
    let base = app.path().document_dir().ok()?.join("Alligator");
    (1..100)
        .map(|i| match i {
            1 => base.join(&name),
            _ => base.join(format!("{name}-{i}")),
        })
        .find(|p| {
            !p.exists()
                || p.read_dir()
                    .map(|mut d| d.next().is_none())
                    .unwrap_or(false)
        })
        .map(|p| p.display().to_string())
}

#[tauri::command]
async fn copy_folder(from: String, to: String) -> Result<String, AppError> {
    tauri::async_runtime::spawn_blocking(move || backup::copy_folder(&from, &to))
        .await
        .map_err(|e| admin::app_error("sign", &[("code", "task"), ("text", &e.to_string())]))?
}

#[tauri::command]
async fn root_backup(path: String, dir: String) -> Result<String, AppError> {
    tauri::async_runtime::spawn_blocking(move || signing::root_backup(&path, &dir))
        .await
        .map_err(|e| admin::app_error("sign", &[("code", "task"), ("text", &e.to_string())]))?
}

#[tauri::command]
fn root_lock(keys: State<'_, Arc<Keys>>, path: String) {
    signing::root_lock(&keys, &path)
}

#[tauri::command]
fn root_list(keys: State<'_, Arc<Keys>>) -> String {
    signing::root_list(&keys)
}

#[tauri::command]
async fn token_issue(keys: State<'_, Arc<Keys>>, input: IssueInput) -> Result<String, AppError> {
    blocking(&keys, move |k| signing::token_issue(k, &input)).await
}

#[tauri::command]
async fn token_inspect(
    keys: State<'_, Arc<Keys>>,
    token: String,
    root: String,
) -> Result<String, AppError> {
    blocking(&keys, move |_| signing::token_inspect(&token, &root)).await
}

#[tauri::command]
async fn token_attenuate(
    keys: State<'_, Arc<Keys>>,
    token: String,
    root: String,
    only: Vec<String>,
    expires_ms: Option<i64>,
    out: Option<String>,
) -> Result<String, AppError> {
    blocking(&keys, move |_| {
        signing::token_attenuate(&token, &root, &only, expires_ms, &out)
    })
    .await
}

#[tauri::command]
async fn token_revoke(
    keys: State<'_, Arc<Keys>>,
    root: String,
    what: String,
    block: usize,
    until_ms: Option<i64>,
    out: Option<String>,
) -> Result<String, AppError> {
    blocking(&keys, move |k| {
        signing::token_revoke(k, &root, &what, block, until_ms, &out)
    })
    .await
}

#[tauri::command]
async fn network_key_renew(
    keys: State<'_, Arc<Keys>>,
    root: String,
    node: String,
    fast: bool,
    out: Vec<String>,
    back: Vec<String>,
) -> Result<String, AppError> {
    blocking(&keys, move |k| {
        signing::network_key_renew(k, &root, &node, fast, &out, &back)
    })
    .await
}

#[tauri::command]
async fn ticket_create(
    keys: State<'_, Arc<Keys>>,
    node: String,
    addrs: Vec<String>,
    static_ek: bool,
) -> Result<String, AppError> {
    blocking(&keys, move |_| {
        signing::ticket_create(&node, &addrs, static_ek)
    })
    .await
}

#[tauri::command]
async fn ticket_inspect(keys: State<'_, Arc<Keys>>, ticket: String) -> Result<String, AppError> {
    blocking(&keys, move |_| signing::ticket_inspect(&ticket)).await
}

#[tauri::command]
fn qr_text(text: String) -> String {
    signing::qr_text(&text)
}

#[tauri::command]
fn invite_inspect(text: String) -> Result<String, AppError> {
    invites::invite_inspect(&text)
}

#[tauri::command]
fn held_info(node: String, token_ref: String) -> Result<String, AppError> {
    invites::held_info(&node, &token_ref)
}

/// Links `alligator://…` for the UI: one from the start or from a later start (deep link), and
/// where the UI wants them.
#[derive(Default)]
pub struct Links {
    pending: Mutex<Vec<String>>,
    watcher: Mutex<Option<Channel<String>>>,
}

impl Links {
    /// Hands a link to the UI, or keeps it until the UI watches.
    pub fn push(&self, link: String) {
        let w = self.watcher.lock().unwrap();
        match w.as_ref() {
            Some(ch) if ch.send(link.clone()).is_ok() => {}
            _ => self.pending.lock().unwrap().push(link),
        }
    }
}

/// The UI watches for links: kept ones come at once, later ones as they arrive.
#[tauri::command]
fn link_watch(links: State<'_, Arc<Links>>, on_link: Channel<String>) {
    // the same lock order as `push`: no link is lost in between
    let mut w = links.watcher.lock().unwrap();
    for l in std::mem::take(&mut *links.pending.lock().unwrap()) {
        let _ = on_link.send(l);
    }
    *w = Some(on_link);
}

/// The UI brings the window to the front (a redemption waits for the person, PLANUNG 68.6).
#[tauri::command]
fn window_front(app: tauri::AppHandle) {
    bring_to_front(&app);
}

/// Shows the main window in front (a link arrived, a redemption waits).
fn bring_to_front(app: &tauri::AppHandle) {
    if let Some(w) = app.get_webview_window("main") {
        let _ = w.unminimize();
        let _ = w.show();
        let _ = w.set_focus();
    }
}

#[tauri::command]
async fn node_start(runner: State<'_, Runner>, input: StartInput) -> Result<String, AppError> {
    runner::node_start(&runner, input).await
}

#[tauri::command]
fn node_stop(runner: State<'_, Runner>, id: u32) -> Result<(), AppError> {
    runner::node_stop(&runner, id)
}

#[tauri::command]
fn node_list(runner: State<'_, Runner>) -> String {
    runner::node_list(&runner)
}

#[tauri::command]
fn node_output(runner: State<'_, Runner>, id: u32, from: usize) -> Result<String, AppError> {
    runner::node_output(&runner, id, from)
}

#[tauri::command]
fn node_forget(runner: State<'_, Runner>) {
    runner::node_forget(&runner)
}

#[tauri::command]
fn node_init(input: InitInput) -> Result<String, AppError> {
    runner::node_init(&input)
}

#[tauri::command]
fn config_read(path: String) -> Result<String, AppError> {
    runner::config_read(&path)
}

#[tauri::command]
fn app_key_read(path: String) -> Result<String, AppError> {
    runner::app_key_read(&path)
}

#[tauri::command]
fn config_check(text: String) -> String {
    runner::config_check(&text)
}

#[tauri::command]
fn config_write(path: String, text: String) -> Result<(), AppError> {
    runner::config_write(&path, &text)
}

/// Changes `listen`, `ws` and `proxy` in a `node.json`; returns the findings (then nothing is changed).
#[tauri::command(async)]
fn config_change(
    path: String,
    changes: serde_json::Map<String, serde_json::Value>,
) -> Result<String, AppError> {
    config_file::config_change(&path, changes)
}

/// The peers a node keeps connected, from its `node.json`.
#[tauri::command(async)]
fn kept_peers(path: String) -> Result<String, AppError> {
    config_file::kept_peers(&path)
}

/// Keeps a peer connected or no longer (`connect.keep` in `node.json`).
#[tauri::command(async)]
fn keep_set(
    path: String,
    peer: String,
    on: bool,
    address: Option<String>,
) -> Result<String, AppError> {
    config_file::keep_set(&path, &peer, on, address.as_deref())
}

#[tauri::command]
fn config_schema() -> String {
    runner::config_schema()
}

/// The folder with the code of this node, if there is one, and the apps that can open it.
#[tauri::command(async)]
fn editor_info(path: String, program: Option<String>) -> String {
    editor::editor_info(&path, program.as_deref())
}

#[tauri::command(async)]
fn editor_open(path: String, program: Option<String>, app: String) -> Result<(), AppError> {
    editor::editor_open(&path, program.as_deref(), &app)
}

/// The app's config folder (update settings, nodes that start with the app).
fn config_dir(app: &tauri::AppHandle) -> Result<std::path::PathBuf, AppError> {
    app.path()
        .app_config_dir()
        .map_err(|e| admin::app_error("configDir", &[("text", &e.to_string())]))
}

#[tauri::command]
fn autostart_get() -> Result<String, AppError> {
    autostart::app_autostart_get(autostart::ENTRY)
}

#[tauri::command]
fn autostart_set(on: bool) -> Result<(), AppError> {
    let exe = std::env::current_exe()
        .map_err(|e| admin::app_error("autostart", &[("text", &e.to_string())]))?;
    autostart::app_autostart_set(autostart::ENTRY, on, &exe)
}

#[tauri::command]
fn node_autostart_list(app: tauri::AppHandle) -> Result<String, AppError> {
    let list = autostart::nodes_read(&autostart::nodes_file(&config_dir(&app)?));
    Ok(serde_json::to_string(&list).unwrap_or_default())
}

#[tauri::command]
fn node_autostart_set(
    app: tauri::AppHandle,
    input: StartInput,
    on: bool,
) -> Result<String, AppError> {
    autostart::nodes_set(&autostart::nodes_file(&config_dir(&app)?), input, on)
}

/// The licenses of the software of others in this app; `None` in a build without installer.
#[tauri::command(async)]
fn third_party_licenses(app: tauri::AppHandle) -> Result<Option<String>, AppError> {
    // without a resource folder there is no file either
    match app.path().resource_dir() {
        Ok(dir) => licenses::third_party(&dir),
        Err(_) => Ok(None),
    }
}

fn app_version(app: &tauri::AppHandle) -> String {
    app.package_info().version.to_string()
}

#[tauri::command]
fn update_info(app: tauri::AppHandle) -> Result<String, AppError> {
    Ok(updater::update_info(&config_dir(&app)?, &app_version(&app)))
}

#[tauri::command]
fn update_configure(
    app: tauri::AppHandle,
    url: String,
    trust: Option<String>,
) -> Result<(), AppError> {
    updater::update_configure(&config_dir(&app)?, &url, trust.as_deref())
}

#[tauri::command]
async fn update_check(app: tauri::AppHandle) -> Result<String, AppError> {
    updater::update_check(&config_dir(&app)?, &app_version(&app)).await
}

/// Downloads and checks the update, stops the started nodes, starts the installer and ends the app.
#[tauri::command]
async fn update_install(app: tauri::AppHandle, runner: State<'_, Runner>) -> Result<(), AppError> {
    let downloads = app
        .path()
        .app_cache_dir()
        .map_err(|e| admin::app_error("configDir", &[("text", &e.to_string())]))?
        .join("updates");
    let file = updater::update_download(&config_dir(&app)?, &downloads, &app_version(&app)).await?;
    runner::stop_all(&runner);
    updater::launch_installer(&file)?;
    app.exit(0);
    Ok(())
}

/// Texts of the tray menu in the UI's language.
#[tauri::command]
fn set_tray_texts(
    app: tauri::AppHandle,
    texts: State<'_, tray::TrayTexts>,
    values: std::collections::HashMap<String, String>,
) {
    texts.0.lock().unwrap().extend(values);
    tray::update_tray(&app);
}

/// Kind of a path chooser: a folder, an existing file or a file to save to.
#[derive(serde::Deserialize, Clone, Copy, PartialEq, Eq, Debug)]
#[serde(rename_all = "lowercase")]
enum PickKind {
    Folder,
    Open,
    Save,
}

/// Chooses a path with the dialog of the system (folder, file to open or to save); `None`
/// when the user cancels. `start` is where the dialog opens, `filter` the file types shown.
#[tauri::command]
async fn pick_path(
    window: tauri::WebviewWindow,
    kind: PickKind,
    start: Option<String>,
    filter: Option<(String, Vec<String>)>,
) -> Result<Option<String>, AppError> {
    use tauri_plugin_dialog::DialogExt;
    let mut d = window.dialog().file().set_parent(&window);
    if let Some(s) = start.filter(|s| !s.trim().is_empty()) {
        let p = std::path::PathBuf::from(s.trim());
        // a file opens in its folder, a folder in itself
        let dir = if p.is_dir() {
            Some(p.clone())
        } else {
            p.parent().map(|x| x.to_path_buf())
        };
        if let Some(dir) = dir.filter(|d| d.is_dir()) {
            d = d.set_directory(dir);
        }
        if kind == PickKind::Save
            && let Some(name) = p.file_name()
        {
            d = d.set_file_name(name.to_string_lossy());
        }
    }
    if let Some((name, exts)) = &filter {
        let exts: Vec<&str> = exts.iter().map(String::as_str).collect();
        d = d.add_filter(name, &exts);
    }
    let picked = tauri::async_runtime::spawn_blocking(move || match kind {
        PickKind::Folder => d.blocking_pick_folder(),
        PickKind::Open => d.blocking_pick_file(),
        PickKind::Save => d.blocking_save_file(),
    })
    .await
    .ok()
    .flatten();
    Ok(picked
        .and_then(|p| p.into_path().ok())
        .map(|p| p.to_string_lossy().into_owned()))
}

/// Starts the app: own identity from the app data folder, then the window.
pub fn run() {
    tauri::Builder::default()
        .plugin(tauri_plugin_dialog::init())
        .setup(|app| {
            let dir = app.path().app_data_dir()?;
            // a link (deep link): to the app already running for this user, if there is one
            let link = deeplink::link_arg(std::env::args());
            if let Some(l) = &link
                && deeplink::forward(&dir, l)
            {
                std::process::exit(0);
            }
            let links = Arc::new(Links::default());
            if let Some(l) = link {
                links.push(l);
            }
            let (handle, keep) = (app.handle().clone(), links.clone());
            if let Err(e) = deeplink::serve(&dir, move |l| {
                keep.push(l);
                bring_to_front(&handle);
            }) {
                eprintln!("links: {e}");
            }
            if let Ok(exe) = std::env::current_exe()
                && let Err(e) = deeplink::register(deeplink::SCHEME, &exe)
            {
                eprintln!("scheme {}: {e}", deeplink::SCHEME);
            }
            app.manage(links);
            let seed =
                admin::load_identity(&dir).map_err(|e| format!("{}: {:?}", e.code, e.params))?;
            app.manage(admin::create_connections(seed));
            app.manage(Arc::new(signing::create_keys()));
            let runner = runner::create_runner();
            let handle = app.handle().clone();
            runner::set_on_change(&runner, move || tray::update_tray(&handle));
            app.manage(runner);
            app.manage(tray::default_texts());
            // the window only now ("create": false): a second start that hands over its link must
            // not open a web view, the running app stopped answering then (RF21)
            let windows = app.config().app.windows.clone();
            for w in windows.iter().filter(|w| !w.create) {
                tauri::WebviewWindowBuilder::from_config(app.handle(), w)?.build()?;
            }
            tray::create_tray(app.handle())?;
            // started by the system at login: only the tray icon, no window
            let hidden = std::env::args().any(|a| a == autostart::AUTOSTART_ARG);
            if !hidden && let Some(w) = app.get_webview_window("main") {
                let _ = w.show();
            }
            // nodes the user marked start with the app
            let marked = app
                .path()
                .app_config_dir()
                .map(|d| autostart::nodes_read(&autostart::nodes_file(&d)))
                .unwrap_or_default();
            let runner = app.state::<Runner>().inner().clone();
            tauri::async_runtime::spawn(async move {
                for input in marked {
                    if let Err(e) = runner::node_start(&runner, input.clone()).await {
                        eprintln!("autostart {}: {} {:?}", input.path, e.code, e.params);
                    }
                }
            });
            Ok(())
        })
        .on_window_event(|window, event| {
            // while nodes run, closing hides the window; the tray icon brings it back
            if let WindowEvent::CloseRequested { api, .. } = event
                && runner::running_count(&window.state::<Runner>()) > 0
            {
                api.prevent_close();
                let _ = window.hide();
            }
        })
        .invoke_handler(tauri::generate_handler![
            app_info,
            connect,
            disconnect,
            call,
            describe,
            candidates,
            balanced_call,
            group_roots,
            open_stream,
            close_stream,
            save_bytes,
            load_bytes,
            file_head,
            admin,
            root_init,
            root_unlock,
            root_lock,
            root_backup,
            suggest_dir,
            copy_folder,
            root_list,
            token_issue,
            token_inspect,
            token_attenuate,
            token_revoke,
            network_key_renew,
            ticket_create,
            ticket_inspect,
            qr_text,
            invite_inspect,
            held_info,
            link_watch,
            window_front,
            node_start,
            node_stop,
            node_list,
            node_output,
            node_forget,
            node_init,
            config_read,
            app_key_read,
            config_check,
            config_write,
            config_schema,
            config_change,
            kept_peers,
            keep_set,
            set_tray_texts,
            autostart_get,
            autostart_set,
            node_autostart_list,
            node_autostart_set,
            third_party_licenses,
            update_info,
            update_configure,
            update_check,
            update_install,
            pick_path,
            editor_info,
            editor_open
        ])
        .build(tauri::generate_context!())
        .expect("error while building the Alligator app")
        .run(|app, event| {
            if let RunEvent::Exit = event {
                let open = app.state::<Connections>();
                let leave = async { tokio::time::timeout(LEAVE, admin::close_all(&open)).await };
                let _ = tauri::async_runtime::block_on(leave);
                runner::stop_all(&app.state::<Runner>());
            }
        });
}
