use std::sync::atomic::Ordering;
use tauri::Manager;
use tauri::{
    menu::MenuBuilder,
    tray::{MouseButton, TrayIconBuilder, TrayIconEvent},
    Emitter, WindowEvent,
};
use tauri_plugin_dialog::{DialogExt, MessageDialogKind};

use super::desktop_lyric_bounds::{
    persist_desktop_lyric_bounds_now, schedule_desktop_lyric_bounds_save,
    DesktopLyricBoundsSaveState,
};
use super::desktop_lyric_render::DesktopLyricRenderState;
use super::system_commands::{quit_app_inner, show_main_window, AppLifecycleState};
use super::{desktop_lyric_bounds, platform_accounts, updater};

pub(super) fn configure(builder: tauri::Builder<tauri::Wry>) -> tauri::Builder<tauri::Wry> {
    builder
        .plugin(tauri_plugin_dialog::init())
        .plugin(tauri_plugin_updater::Builder::new().build())
        .manage(updater::UpdateState::default())
        .manage(DesktopLyricBoundsSaveState::default())
        .manage(DesktopLyricRenderState::default())
        .manage(platform_accounts::PlatformAccountState::default())
        .on_window_event(handle_desktop_lyric_event)
}

pub(super) fn setup(app: &mut tauri::App) -> tauri::Result<()> {
    app.state::<platform_accounts::PlatformAccountState>()
        .attach_app(app.handle().clone());
    if let Some(window) = app.get_webview_window("desktop-lyric") {
        desktop_lyric_bounds::apply_desktop_lyric_bounds(&window);
    }
    configure_tray(app)
}

fn configure_tray(app: &mut tauri::App) -> tauri::Result<()> {
    let menu = MenuBuilder::new(app)
        .text("show", "显示 TuneFree")
        .separator()
        .text("quit", "退出 TuneFree")
        .build()?;
    let mut tray_builder = TrayIconBuilder::with_id("main")
        .menu(&menu)
        .show_menu_on_left_click(false)
        .tooltip("TuneFree")
        .on_menu_event(|app_handle, event| match event.id().as_ref() {
            "show" => show_main_window(app_handle),
            "quit" => quit_app_inner(app_handle),
            _ => {}
        })
        .on_tray_icon_event(|tray, event| match event {
            TrayIconEvent::Click {
                button: MouseButton::Left,
                ..
            }
            | TrayIconEvent::DoubleClick {
                button: MouseButton::Left,
                ..
            } => {
                show_main_window(tray.app_handle());
            }
            _ => {}
        });
    if let Some(icon) = app.default_window_icon().cloned() {
        tray_builder = tray_builder.icon(icon);
    }
    let _ = tray_builder.build(app)?;
    Ok(())
}

/// Reports a loopback bind failure to the user and exits.
///
/// A bind failure used to panic, which release builds swallowed silently
/// because of `windows_subsystem = "windows"`; a native dialog is the only
/// reliable channel to the user at this point.
pub(super) fn report_bind_failure_and_exit(app: &tauri::App, error: &std::io::Error) -> ! {
    log::error!("绑定本地回环端口失败: {}", error);
    app.dialog()
        .message("无法启动本地服务（回环端口绑定失败）。\n请检查防火墙或安全软件设置后重新启动 TuneFree。")
        .title("TuneFree 启动失败")
        .kind(MessageDialogKind::Error)
        .blocking_show();
    std::process::exit(1);
}

fn handle_desktop_lyric_event(window: &tauri::Window, event: &WindowEvent) {
    if window.label() != "desktop-lyric" {
        return;
    }
    match event {
        WindowEvent::Moved(_) | WindowEvent::Resized(_) => {
            schedule_desktop_lyric_bounds_save(window);
        }
        WindowEvent::CloseRequested { api, .. } => {
            persist_desktop_lyric_bounds_now(window);
            let is_quitting = window
                .try_state::<AppLifecycleState>()
                .is_some_and(|state| state.is_quitting.load(Ordering::SeqCst));
            if !is_quitting {
                api.prevent_close();
                let _ = window.hide();
                let _ = window.emit_to("main", "desktop-lyric-closed", ());
            }
        }
        _ => {}
    }
}
