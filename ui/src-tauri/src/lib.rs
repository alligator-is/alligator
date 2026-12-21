//! Rust part of the desktop app (PLANUNG 9.3b, 61): Tauri commands over the library
//! `alligator`. The React UI only calls these commands and never holds keys; it never talks to
//! the network itself.

pub mod admin;

use admin::{AppError, Connections, TargetInput};
use serde::Serialize;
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

/// Starts the app: own identity from the app data folder, then the window.
pub fn run() {
    tauri::Builder::default()
        .setup(|app| {
            let dir = app.path().app_data_dir()?;
            let seed =
                admin::load_identity(&dir).map_err(|e| format!("{}: {:?}", e.code, e.params))?;
            app.manage(admin::create_connections(seed));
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
            admin
        ])
        .run(tauri::generate_context!())
        .expect("error while running the Alligator app");
}
