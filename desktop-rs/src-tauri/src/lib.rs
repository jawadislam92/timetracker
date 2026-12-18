//! SA Track desktop: window, tray and start-up. The tracker itself is in `core`.

mod api;
mod core;
mod queue;
mod session;
mod store;
mod win;

use std::{path::PathBuf, sync::{Arc, Mutex, MutexGuard, PoisonError}, time::Duration};

use serde_json::{json, Value};
use tauri::{
    menu::{Menu, MenuItem, PredefinedMenuItem},
    tray::{MouseButton, MouseButtonState, TrayIconBuilder, TrayIconEvent},
    AppHandle, Emitter, LogicalSize, Manager, PhysicalPosition, PhysicalSize, State, WebviewWindow, WindowEvent, Wry,
};
use tauri_plugin_notification::NotificationExt;
use tauri_plugin_opener::OpenerExt;

use crate::core::{Core, VERSION};

/// Carry on after a panic elsewhere instead of failing every later call.
pub(crate) fn lock<T>(m: &Mutex<T>) -> MutexGuard<'_, T> { m.lock().unwrap_or_else(PoisonError::into_inner) }

/// How long quitting may wait for the server to confirm the final stop.
const QUIT_LIMIT: Duration = Duration::from_secs(4);

/// A timetracker:// link that arrived before the screen was ready.
#[derive(Default)]
struct PendingLink(Mutex<Option<Value>>);

const FULL_MIN: LogicalSize<f64> = LogicalSize::new(400.0, 560.0); // same as tauri.conf.json
const MINI: LogicalSize<f64> = LogicalSize::new(330.0, 96.0);

/// Where the full window was, while the small timer is showing.
#[derive(Default)]
struct Mini(Mutex<Option<Full>>);
struct Full { size: PhysicalSize<u32>, at: PhysicalPosition<i32>, maximized: bool }

/// Swap between the full window and a small timer that stays above other
/// windows, in the corner of the same screen.
fn set_mini(w: &WebviewWindow, state: &Mini, on: bool) -> tauri::Result<()> {
    let mut full = lock(&state.0);
    if on == full.is_some() { return Ok(()); }
    if let Some(f) = full.take() {
        w.set_always_on_top(false)?;
        w.set_resizable(true)?;
        w.set_size(f.size)?;
        w.set_min_size(Some(FULL_MIN))?;
        w.set_position(f.at)?;
        if f.maximized { w.maximize()?; }
        return Ok(());
    }
    let maximized = w.is_maximized()?;
    if maximized { w.unmaximize()?; }
    *full = Some(Full { size: w.inner_size()?, at: w.outer_position()?, maximized });
    w.set_min_size(Some(MINI))?;
    w.set_size(MINI)?;
    w.set_resizable(false)?;
    w.set_always_on_top(true)?;
    if let Some(m) = w.current_monitor()? {
        let (area, size) = (m.work_area(), MINI.to_physical::<i32>(m.scale_factor()));
        let gap = (16.0 * m.scale_factor()) as i32;
        w.set_position(PhysicalPosition::new(
            area.position.x + area.size.width as i32 - size.width - gap,
            area.position.y + area.size.height as i32 - size.height - gap,
        ))?;
    }
    Ok(())
}

/// The tray menu lines that follow the timer.
struct TrayLines { now: MenuItem<Wry>, resume: MenuItem<Wry>, stop: MenuItem<Wry> }

/// Show the timer where it can be seen without opening the app: the taskbar
/// and the tray. The screen sends this once a minute and on every change.
fn glance(app: &AppHandle, a: &Value) {
    let text = a["text"].as_str().unwrap_or("SA Track").to_owned();
    let (resume, stop) = (a["resume"] == true, a["stop"] == true);
    let handle = app.clone();
    let _ = app.run_on_main_thread(move || {
        if let Some(w) = handle.get_webview_window("main") { let _ = w.set_title(&text); }
        // Windows cuts tooltips at 127 characters.
        if let Some(tray) = handle.tray_by_id("main") { let _ = tray.set_tooltip(Some(text.chars().take(120).collect::<String>())); }
        let lines = handle.state::<TrayLines>();
        let _ = lines.now.set_text(text.replace('&', "&&"));
        let _ = lines.resume.set_enabled(resume);
        let _ = lines.stop.set_enabled(stop);
    });
}

/// The one entry point the screen uses. Runs off the main thread, so a slow
/// server can never freeze the window.
#[tauri::command(async)]
fn tt(app: AppHandle, core: State<Arc<Core>>, link: State<PendingLink>, mini: State<Mini>, name: String, args: Option<Value>) -> Result<Value, String> {
    let args = args.unwrap_or_default();
    match name.as_str() {
        "app:version" => Ok(json!(VERSION)),
        "app:link" => Ok(json!(lock(&link.0).take())),
        "app:website" => app.opener().open_url(core.website(), None::<&str>).map(|_| Value::Null).map_err(|e| e.to_string()),
        "app:glance" => { glance(&app, &args); Ok(Value::Null) }
        "app:mini" => {
            let w = app.get_webview_window("main").ok_or("The window is closed")?;
            set_mini(&w, &mini, args == json!(true)).map(|_| Value::Null).map_err(|e| e.to_string())
        }
        "prefs:set" => {
            let prefs = core.handle(&name, &args)?;
            if let Some(tray) = app.tray_by_id("main") { let _ = tray.set_visible(prefs["minimizeToTray"] == true); }
            Ok(prefs)
        }
        _ => core.handle(&name, &args),
    }
}

fn data_dir() -> PathBuf {
    std::env::var_os("SATRACK_DATA_DIR").map(PathBuf::from).unwrap_or_else(|| {
        PathBuf::from(std::env::var_os("APPDATA").unwrap_or_default()).join("SA Track Desktop")
    })
}

fn default_url() -> String {
    std::env::var("SATRACK_URL").unwrap_or_else(|_| {
        if cfg!(debug_assertions) { "http://127.0.0.1:8095" } else { "https://timetracker.sparkingasia.com" }.into()
    })
}

fn show(app: &AppHandle) {
    if let Some(w) = app.get_webview_window("main") {
        let _ = w.show();
        let _ = w.unminimize();
        let _ = w.set_focus();
    }
}

/// timetracker://start?client_id=12&note=Design
fn parse_link(args: &[String]) -> Option<Value> {
    let url = url::Url::parse(args.iter().find(|a| a.starts_with("timetracker://"))?).ok()?;
    let param = |k: &str| url.query_pairs().find(|(n, _)| n == k).map(|(_, v)| v.into_owned());
    Some(json!({ "client_id": param("client_id").and_then(|v| v.parse::<i64>().ok()), "task_note": param("note") }))
}

/// Finish the session, then leave. The window goes at once so quitting feels
/// instant even on a slow connection.
fn quit(app: &AppHandle) {
    if let Some(w) = app.get_webview_window("main") { let _ = w.hide(); }
    let app = app.clone();
    std::thread::spawn(move || {
        app.state::<Arc<Core>>().inner().stop_within(QUIT_LIMIT);
        app.exit(0);
    });
}

pub fn run() {
    tauri::Builder::default()
        .plugin(tauri_plugin_single_instance::init(|app, args, _| {
            if let Some(link) = parse_link(&args) { let _ = app.emit("deeplink", link); }
            show(app);
        }))
        .plugin(tauri_plugin_notification::init())
        .plugin(tauri_plugin_opener::init())
        .manage(PendingLink(Mutex::new(parse_link(&std::env::args().collect::<Vec<_>>()))))
        .manage(Mini::default())
        .invoke_handler(tauri::generate_handler![tt])
        .setup(|app| {
            let handle = app.handle().clone();
            let core = Core::new(data_dir(), default_url(), Box::new(move |name, payload| {
                if name == "notify" {
                    let _ = handle.notification().builder().title("SA Track").body(payload.as_str().unwrap_or_default()).show();
                } else {
                    let _ = handle.emit(name, payload);
                }
            }))?;
            app.manage(core.clone());

            let on_shutdown = core.clone();
            win::input::init(move || on_shutdown.stop_within(QUIT_LIMIT));
            build_tray(app.handle(), core.store.prefs()["minimizeToTray"] == true)?;
            core.run();
            Ok(())
        })
        .on_window_event(|window, event| {
            let app = window.app_handle();
            match event {
                WindowEvent::CloseRequested { api, .. } => {
                    api.prevent_close();
                    quit(app);
                }
                WindowEvent::Resized(_) if window.is_minimized().unwrap_or(false)
                    && app.state::<Arc<Core>>().store.prefs()["minimizeToTray"] == true => { let _ = window.hide(); }
                _ => {}
            }
        })
        .run(tauri::generate_context!())
        .expect("SA Track could not start");
}

fn build_tray(app: &AppHandle, visible: bool) -> tauri::Result<()> {
    let line = |id: &str, text: &str| MenuItem::with_id(app, id, text, false, None::<&str>);
    let lines = TrayLines { now: line("now", "SA Track")?, resume: line("resume", "Resume tracking")?, stop: line("stop", "Stop tracking")? };
    let menu = Menu::with_items(app, &[
        &lines.now, &PredefinedMenuItem::separator(app)?, &lines.resume, &lines.stop, &PredefinedMenuItem::separator(app)?,
        &MenuItem::with_id(app, "open", "Open SA Track", true, None::<&str>)?,
        &MenuItem::with_id(app, "quit", "Quit", true, None::<&str>)?,
    ])?;
    app.manage(lines);
    let mut tray = TrayIconBuilder::with_id("main").tooltip("SA Track").menu(&menu).show_menu_on_left_click(false)
        .on_menu_event(|app, e| {
            let core = app.state::<Arc<Core>>().inner().clone();
            match e.id().as_ref() {
                "quit" => quit(app),
                // Off the main thread: stopping talks to the server.
                "stop" => { std::thread::spawn(move || core.stop(None)); }
                "resume" => core.resume(),
                _ => show(app),
            }
        })
        .on_tray_icon_event(|tray, e| {
            if let TrayIconEvent::Click { button: MouseButton::Left, button_state: MouseButtonState::Up, .. } = e { show(tray.app_handle()); }
        });
    if let Some(icon) = app.default_window_icon() { tray = tray.icon(icon.clone()); }
    tray.build(app)?.set_visible(visible)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn web_links_prefill_the_form() {
        let args = ["app.exe".to_string(), "timetracker://start?client_id=12&note=Logo%20work".to_string()];
        assert_eq!(parse_link(&args), Some(json!({ "client_id": 12, "task_note": "Logo work" })));
        assert_eq!(parse_link(&["app.exe".to_string()]), None);
    }
}
