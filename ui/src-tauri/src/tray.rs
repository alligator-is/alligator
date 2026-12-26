//! Icon in the notification area (PLANUNG 61, step 5.4; R10): open the app, the running nodes
//! (each can be stopped), stop all, quit. While nodes run, closing the window hides it and the
//! nodes keep running; quitting stops them. Texts come from the UI in its language.

use std::collections::HashMap;
use std::sync::Mutex;

use tauri::menu::{Menu, MenuItem, PredefinedMenuItem};
use tauri::tray::{MouseButton, MouseButtonState, TrayIconBuilder, TrayIconEvent};
use tauri::{AppHandle, Manager, Runtime};

use crate::runner::{Runner, node_stop, running_names, stop_all};

const TRAY: &str = "main";

/// Texts of the menu; `running` contains `{n}`.
pub struct TrayTexts(pub Mutex<HashMap<String, String>>);

pub fn default_texts() -> TrayTexts {
    TrayTexts(Mutex::new(HashMap::from(
        [
            ("open", "Open Alligator"),
            ("stopAll", "Stop all nodes"),
            ("quit", "Quit"),
            ("running", "{n} nodes running"),
            ("none", "No node running"),
            ("stop", "Stop {name}"),
        ]
        .map(|(k, v)| (k.to_string(), v.to_string())),
    )))
}

/// Language of the web part, as it sent it with its texts.
pub fn language<R: Runtime>(app: &AppHandle<R>) -> String {
    text(app, "lang")
}

fn text<R: Runtime>(app: &AppHandle<R>, key: &str) -> String {
    let t = app.state::<TrayTexts>();
    let g = t.0.lock().unwrap();
    g.get(key).cloned().unwrap_or_else(|| key.to_string())
}

/// Shows the window and brings it to the front.
pub fn show_window<R: Runtime>(app: &AppHandle<R>) {
    if let Some(w) = app.get_webview_window("main") {
        let _ = w.unminimize();
        let _ = w.show();
        let _ = w.set_focus();
    }
}

fn menu<R: Runtime>(app: &AppHandle<R>) -> tauri::Result<Menu<R>> {
    let runner = app.state::<Runner>();
    let names = running_names(&runner);
    let m = Menu::new(app)?;
    m.append(&MenuItem::with_id(
        app,
        "open",
        text(app, "open"),
        true,
        None::<&str>,
    )?)?;
    m.append(&PredefinedMenuItem::separator(app)?)?;
    let head = if names.is_empty() {
        text(app, "none")
    } else {
        text(app, "running").replace("{n}", &names.len().to_string())
    };
    m.append(&MenuItem::with_id(app, "head", head, false, None::<&str>)?)?;
    for (id, name) in &names {
        let label = text(app, "stop").replace("{name}", name);
        m.append(&MenuItem::with_id(
            app,
            format!("stop:{id}"),
            label,
            true,
            None::<&str>,
        )?)?;
    }
    m.append(&MenuItem::with_id(
        app,
        "stopAll",
        text(app, "stopAll"),
        !names.is_empty(),
        None::<&str>,
    )?)?;
    m.append(&PredefinedMenuItem::separator(app)?)?;
    m.append(&MenuItem::with_id(
        app,
        "quit",
        text(app, "quit"),
        true,
        None::<&str>,
    )?)?;
    Ok(m)
}

fn tooltip<R: Runtime>(app: &AppHandle<R>) -> String {
    let n = running_names(&app.state::<Runner>()).len();
    if n == 0 {
        format!("Alligator – {}", text(app, "none"))
    } else {
        format!(
            "Alligator – {}",
            text(app, "running").replace("{n}", &n.to_string())
        )
    }
}

/// Creates the icon (at start).
pub fn create_tray<R: Runtime>(app: &AppHandle<R>) -> tauri::Result<()> {
    let mut b = TrayIconBuilder::with_id(TRAY)
        .tooltip(tooltip(app))
        .menu(&menu(app)?)
        .show_menu_on_left_click(false)
        .on_menu_event(|app, ev| {
            let id = ev.id().as_ref().to_string();
            let runner = app.state::<Runner>().inner().clone();
            match id.as_str() {
                "open" => show_window(app),
                "stopAll" => stop_all(&runner),
                "quit" => {
                    stop_all(&runner);
                    app.exit(0);
                }
                _ => {
                    if let Some(n) = id.strip_prefix("stop:").and_then(|n| n.parse().ok()) {
                        let _ = node_stop(&runner, n);
                    }
                }
            }
        })
        .on_tray_icon_event(|tray, ev| {
            if let TrayIconEvent::Click {
                button: MouseButton::Left,
                button_state: MouseButtonState::Up,
                ..
            } = ev
            {
                show_window(tray.app_handle());
            }
        });
    if let Some(icon) = app.default_window_icon() {
        b = b.icon(icon.clone());
    }
    b.build(app)?;
    Ok(())
}

/// Builds menu and tooltip again (after a node changed or the language).
pub fn update_tray<R: Runtime>(app: &AppHandle<R>) {
    let app2 = app.clone();
    let _ = app.run_on_main_thread(move || {
        if let Some(t) = app2.tray_by_id(TRAY) {
            if let Ok(m) = menu(&app2) {
                let _ = t.set_menu(Some(m));
            }
            let _ = t.set_tooltip(Some(tooltip(&app2)));
        }
    });
}
