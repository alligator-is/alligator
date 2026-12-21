//! Rust part of the desktop app (PLANUNG 9.3b, 61): Tauri commands over the library
//! `alligator`. The React UI only calls these commands and never holds keys; it never talks to
//! the network itself.

pub mod admin;
pub mod signing;

use std::sync::Arc;

use admin::{AppError, Connections, TargetInput};
use serde::Serialize;
use signing::{IssueInput, Keys};
use tauri::ipc::Channel;
use tauri::{Manager, State};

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

/// Starts the app: own identity from the app data folder, then the window.
pub fn run() {
    tauri::Builder::default()
        .setup(|app| {
            let dir = app.path().app_data_dir()?;
            let seed =
                admin::load_identity(&dir).map_err(|e| format!("{}: {:?}", e.code, e.params))?;
            app.manage(admin::create_connections(seed));
            app.manage(Arc::new(signing::create_keys()));
            Ok(())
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
            ticket_inspect
        ])
        .run(tauri::generate_context!())
        .expect("error while running the Alligator app");
}
