//! Rust part of the desktop app (PLANUNG 9.3b, 61): Tauri commands over the library
//! `alligator`. The React UI only calls these commands and never holds keys; it never talks to
//! the network itself.

pub mod admin;
pub mod runner;
pub mod signing;
pub mod tray;

use std::sync::Arc;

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
    /// Own peer ID (profile pq).
    pub peer: String,
}

#[tauri::command]
fn app_info(c: State<'_, Connections>) -> AppInfo {
    AppInfo {
        version: env!("CARGO_PKG_VERSION").into(),
        peer: admin::own_peer(&c.seed),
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

#[tauri::command]
async fn describe(c: State<'_, Connections>, id: u32) -> Result<String, AppError> {
    admin::describe(&c, id).await
}

/// Opens a stream; its events (`{"item"}`, `{"end"}`, `{"error"}` as JSON text) arrive on
/// `on_event` in order.
#[tauri::command]
async fn open_stream(
    c: State<'_, Connections>,
    id: u32,
    method: String,
    args: Vec<String>,
    on_event: Channel<String>,
) -> Result<u32, AppError> {
    admin::open_stream(&c, id, &method, &args, move |e| {
        let _ = on_event.send(e);
    })
    .await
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
fn config_check(text: String) -> String {
    runner::config_check(&text)
}

#[tauri::command]
fn config_write(path: String, text: String) -> Result<(), AppError> {
    runner::config_write(&path, &text)
}

#[tauri::command]
fn config_schema() -> String {
    runner::config_schema()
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

/// Starts the app: own identity from the app data folder, then the window.
pub fn run() {
    tauri::Builder::default()
        .setup(|app| {
            let dir = app.path().app_data_dir()?;
            let seed =
                admin::load_identity(&dir).map_err(|e| format!("{}: {:?}", e.code, e.params))?;
            app.manage(admin::create_connections(seed));
            app.manage(Arc::new(signing::create_keys()));
            let runner = runner::create_runner();
            let handle = app.handle().clone();
            runner::set_on_change(&runner, move || tray::update_tray(&handle));
            app.manage(runner);
            app.manage(tray::default_texts());
            tray::create_tray(app.handle())?;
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
            open_stream,
            close_stream,
            admin,
            root_init,
            root_unlock,
            root_lock,
            root_list,
            token_issue,
            token_inspect,
            token_attenuate,
            token_revoke,
            ticket_create,
            ticket_inspect,
            node_start,
            node_stop,
            node_list,
            node_output,
            node_forget,
            node_init,
            config_read,
            config_check,
            config_write,
            config_schema,
            set_tray_texts
        ])
        .build(tauri::generate_context!())
        .expect("error while building the Alligator app")
        .run(|app, event| {
            if let RunEvent::Exit = event {
                runner::stop_all(&app.state::<Runner>());
            }
        });
}
