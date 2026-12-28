use crate::app_lang::{current_app_lang, AppLang};
use std::sync::{
    atomic::{AtomicBool, Ordering},
    Mutex, OnceLock,
};
use tauri::{
    image::Image,
    menu::{Menu, MenuItem},
    tray::{MouseButton, MouseButtonState, TrayIcon, TrayIconBuilder, TrayIconEvent},
    AppHandle, Emitter, Manager, Wry,
};

/// 全局设置：关闭时是否最小化到托盘
static MINIMIZE_TO_TRAY: AtomicBool = AtomicBool::new(false);

/// 主窗口当前是否处于隐藏到系统托盘状态（用于桌面端后台日志合批节流）
static MAIN_WINDOW_HIDDEN_TO_TRAY: AtomicBool = AtomicBool::new(false);

/// 全局托盘图标引用，用于动态更新图标
static TRAY_ICON: OnceLock<Mutex<Option<TrayIcon>>> = OnceLock::new();

/// 前端宿主窗口可见性同步事件（弥补 Windows WebView2 `SetIsVisible(false)` 不稳定触发 `document.visibilityState` 的限制）
pub(crate) const HOST_VISIBILITY_EVENT: &str = "mxu-host-visibility";

/// 设置最小化到托盘选项
pub fn set_minimize_to_tray(enabled: bool) {
    MINIMIZE_TO_TRAY.store(enabled, Ordering::SeqCst);
}

/// 获取最小化到托盘选项
pub fn get_minimize_to_tray() -> bool {
    MINIMIZE_TO_TRAY.load(Ordering::SeqCst)
}

/// 更新主窗口隐藏到托盘状态
pub(crate) fn set_main_window_hidden_to_tray(hidden: bool) {
    MAIN_WINDOW_HIDDEN_TO_TRAY.store(hidden, Ordering::Release);
}

/// 查询主窗口当前是否隐藏到托盘
pub(crate) fn is_main_window_hidden_to_tray() -> bool {
    MAIN_WINDOW_HIDDEN_TO_TRAY.load(Ordering::Acquire)
}

pub(crate) fn tray_menu_labels(lang: AppLang) -> (&'static str, &'static str, &'static str, &'static str) {
    match lang {
        AppLang::ZhCn => ("显示主窗口", "开始任务", "停止任务", "退出"),
        AppLang::ZhTw => ("顯示主視窗", "開始任務", "停止任務", "結束"),
        AppLang::EnUs => ("Show Main Window", "Start Tasks", "Stop Tasks", "Quit"),
        AppLang::JaJp => ("メインウィンドウを表示", "タスクを開始", "タスクを停止", "終了"),
        AppLang::KoKr => ("메인 창 표시", "작업 시작", "작업 중지", "종료"),
    }
}

fn build_tray_menu(app: &AppHandle, lang: AppLang) -> Result<Menu<Wry>, Box<dyn std::error::Error>> {
    let (show_label, start_label, stop_label, quit_label) = tray_menu_labels(lang);
    let show_i = MenuItem::with_id(app, "show", show_label, true, None::<&str>)?;
    let start_i = MenuItem::with_id(app, "start", start_label, true, None::<&str>)?;
    let stop_i = MenuItem::with_id(app, "stop", stop_label, true, None::<&str>)?;
    let quit_i = MenuItem::with_id(app, "quit", quit_label, true, None::<&str>)?;
    Ok(Menu::with_items(app, &[&show_i, &start_i, &stop_i, &quit_i])?)
}

/// 动态更新托盘菜单语言
pub fn update_tray_language(app: &AppHandle, lang: AppLang) -> Result<(), String> {
    let tray_mutex = TRAY_ICON.get_or_init(|| Mutex::new(None));
    let guard = tray_mutex
        .lock()
        .map_err(|e| format!("Failed to lock tray mutex: {}", e))?;

    if let Some(tray) = guard.as_ref() {
        let menu = build_tray_menu(app, lang)
            .map_err(|e| format!("Failed to build tray menu: {}", e))?;
        tray.set_menu(Some(menu))
            .map_err(|e| format!("Failed to update tray menu: {}", e))?;
        log::info!("Tray menu language updated: {}", lang.code());
        Ok(())
    } else {
        Ok(())
    }
}

/// 初始化系统托盘
pub fn init_tray(app: &AppHandle) -> Result<(), Box<dyn std::error::Error>> {
    let menu = build_tray_menu(app, current_app_lang())?;

    // 获取图标
    let icon = app
        .default_window_icon()
        .cloned()
        .unwrap_or_else(|| Image::from_bytes(include_bytes!("../icons/icon.png")).unwrap());

    // 创建托盘图标
    let tray = TrayIconBuilder::<Wry>::new()
        .icon(icon)
        .tooltip("MXU")
        .menu(&menu)
        .show_menu_on_left_click(false)
        .on_menu_event(|app, event| {
            let id = event.id.as_ref();
            match id {
                "show" => {
                    show_main_window(app);
                }
                "start" => {
                    // 发送开始任务事件到前端
                    if let Some(window) = app.get_webview_window("main") {
                        let _ = window.emit("tray-start-tasks", ());
                    }
                }
                "stop" => {
                    // 发送停止任务事件到前端
                    if let Some(window) = app.get_webview_window("main") {
                        let _ = window.emit("tray-stop-tasks", ());
                    }
                }
                "quit" => {
                    // 真正退出应用
                    app.exit(0);
                }
                _ => {}
            }
        })
        .on_tray_icon_event(|tray, event| {
            // 左键单击显示窗口
            if let TrayIconEvent::Click {
                button: MouseButton::Left,
                button_state: MouseButtonState::Up,
                ..
            } = event
            {
                show_main_window(tray.app_handle());
            }
        })
        .build(app)?;

    // 保存托盘引用，用于后续动态更新图标
    let tray_mutex = TRAY_ICON.get_or_init(|| Mutex::new(None));
    let mut guard = tray_mutex.lock().map_err(|e| {
        log::error!("Failed to lock tray mutex during init: {}", e);
        format!("Failed to initialize tray: {}", e)
    })?;
    *guard = Some(tray);

    Ok(())
}

#[cfg(target_os = "windows")]
pub(crate) fn set_windows_webview_visible(window: &tauri::WebviewWindow, visible: bool) {
    let webview: &tauri::Webview<Wry> = window.as_ref();
    let res = if visible {
        webview.show()
    } else {
        webview.hide()
    };
    if let Err(err) = res {
        log::warn!("[tray] WebView2 set_visible({visible}) failed: {err}");
    }
}

/// 显示主窗口
pub(crate) fn show_main_window(app: &AppHandle) {
    set_main_window_hidden_to_tray(false);
    let Some(window) = app.get_webview_window("main") else {
        log::warn!("Cannot restore main window: window not found");
        return;
    };
    #[cfg(target_os = "windows")]
    set_windows_webview_visible(&window, true);
    // One failed operation must not prevent the remaining restore steps.
    if let Err(error) = window.show() {
        log::warn!("Failed to show main window: {error}");
    }
    if let Err(error) = window.unminimize() {
        log::warn!("Failed to unminimize main window: {error}");
    }
    if let Err(error) = window.set_focus() {
        log::warn!("Failed to focus main window: {error}");
    }
    let _ = window.emit(HOST_VISIBILITY_EVENT, true);
}

/// 处理窗口关闭请求，返回 true 表示应该阻止关闭（最小化到托盘）
pub fn handle_close_requested(app: &AppHandle) -> bool {
    if get_minimize_to_tray() {
        set_main_window_hidden_to_tray(true);
        // 最小化到托盘而不是关闭
        if let Some(window) = app.get_webview_window("main") {
            // PC-#10: On Windows WebView2, Win32 SW_HIDE (and even SetIsVisible(false) alone)
            // does not reliably transition `document.visibilityState` to `"hidden"`.
            // Emit `mxu-host-visibility(false)` first (unsubscribing preview streams, pausing
            // visibility-gated timers & CSS animations while keeping Tauri IPC and
            // `runHistoryService` 100% live), hide the top-level window BEFORE hiding the child
            // WebView2 HWND (hiding the child HWND first shifts Win32 focus back to the parent
            // HWND and triggers a spurious `WindowEvent::Focused(true)`), then hide WebView2.
            let _ = window.emit(HOST_VISIBILITY_EVENT, false);
            let _ = window.hide();
            #[cfg(target_os = "windows")]
            set_windows_webview_visible(&window, false);
        }
        // B3 + PC-#5 + PC-#6: Release idle ~163 MiB Chaldea RawLookupCache and ~15-25 MiB
        // INDEX_STORE/CORE_SECTION_BYTES_STORE off the UI thread when minimized to tray,
        // then trim the Windows working set (rate-limited).
        std::thread::spawn(|| {
            let evicted_lookup =
                crate::chaldea_data::evict_raw_lookup_if_idle("desktop_minimize_to_tray");
            let evicted_index =
                crate::chaldea_data::evict_index_and_core_if_idle("desktop_minimize_to_tray");
            if evicted_lookup || evicted_index {
                log::info!(
                    "[tray] Minimized-to-tray eviction: raw_lookup={evicted_lookup} index_and_core={evicted_index}"
                );
            }
            #[cfg(target_os = "windows")]
            {
                let _ = crate::commands::utils::trim_windows_working_set_if_due();
            }
        });
        true // 阻止关闭
    } else {
        false // 允许关闭
    }
}

/// 将相对于应用目录（或位于应用目录内的绝对）图标路径解析为规范化的安全路径
pub(crate) fn resolve_icon_path_in_dir(
    icon_path: &str,
    exe_dir: &std::path::Path,
) -> Result<std::path::PathBuf, String> {
    let trimmed = icon_path.trim();
    if trimmed.is_empty() {
        return Err("Invalid icon path: empty path".to_string());
    }
    if trimmed.contains("..") {
        return Err("Invalid icon path: path traversal not allowed".to_string());
    }

    let raw_path = std::path::Path::new(trimmed);
    let full_path = if raw_path.is_absolute() {
        if raw_path.exists() {
            raw_path.to_path_buf()
        } else {
            // 兼容 Unix 下 `basePath === ""` 拼出的 `/resource/...` 相对路径
            let rel = trimmed.trim_start_matches(['/', '\\']);
            if rel.is_empty() {
                return Err("Invalid icon path: empty path".to_string());
            }
            exe_dir.join(rel)
        }
    } else {
        // 清理前导斜杠（避免 Windows 下 `exe_dir.join("/resource/...")` 覆盖盘符与目录）
        let rel = trimmed.trim_start_matches(['/', '\\']);
        if rel.is_empty() {
            return Err("Invalid icon path: empty path".to_string());
        }
        exe_dir.join(rel)
    };

    // 校验最终路径是否在 exe 目录内
    let canonical_path = full_path
        .canonicalize()
        .map_err(|e| format!("Failed to resolve icon path: {}", e))?;
    let canonical_exe_dir = exe_dir
        .canonicalize()
        .map_err(|e| format!("Failed to resolve exe directory: {}", e))?;

    let allowed = canonical_path.starts_with(&canonical_exe_dir);
    #[cfg(target_os = "macos")]
    let allowed = allowed
        || std::env::current_exe()
            .ok()
            .and_then(|exe| crate::commands::utils::get_macos_bundle_resource_dir(&exe))
            .is_some_and(|resources| canonical_path.starts_with(resources));
    if !allowed {
        return Err("Invalid icon path: must be within application directory".to_string());
    }

    Ok(canonical_path)
}

/// 将相对于应用目录的图标路径解析为规范化的安全路径
pub(crate) fn resolve_icon_path(icon_path: &str) -> Result<std::path::PathBuf, String> {
    // 获取运行时项目目录（macOS `.app` 下为应用包所在目录）
    let exe_dir = crate::commands::utils::get_exe_directory()?;
    resolve_icon_path_in_dir(icon_path, &exe_dir)
}

/// 更新托盘图标
/// icon_path: 图标文件的相对路径（相对于 exe 目录）
pub fn update_tray_icon(icon_path: &str) -> Result<(), String> {
    let canonical_path = resolve_icon_path(icon_path)?;

    // 读取图标文件
    let icon_data = std::fs::read(&canonical_path)
        .map_err(|e| format!("Failed to read icon file {:?}: {}", canonical_path, e))?;

    // 创建图标
    let icon = Image::from_bytes(&icon_data).map_err(|e| format!("Failed to parse icon: {}", e))?;

    // 更新托盘图标
    let tray_mutex = TRAY_ICON.get_or_init(|| Mutex::new(None));
    let guard = tray_mutex
        .lock()
        .map_err(|e| format!("Failed to lock tray mutex: {}", e))?;

    if let Some(tray) = guard.as_ref() {
        tray.set_icon(Some(icon))
            .map_err(|e| format!("Failed to set tray icon: {}", e))?;
        log::info!("Tray icon updated: {}", icon_path);
        Ok(())
    } else {
        Err("Tray icon not initialized".to_string())
    }
}

/// 更新托盘 tooltip
pub fn update_tray_tooltip(tooltip: &str) -> Result<(), String> {
    let tray_mutex = TRAY_ICON.get_or_init(|| Mutex::new(None));
    let guard = tray_mutex
        .lock()
        .map_err(|e| format!("Failed to lock tray mutex: {}", e))?;

    if let Some(tray) = guard.as_ref() {
        tray.set_tooltip(Some(tooltip))
            .map_err(|e| format!("Failed to set tray tooltip: {}", e))?;
        log::info!("Tray tooltip updated: {}", tooltip);
        Ok(())
    } else {
        Err("Tray icon not initialized".to_string())
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn tray_labels_cover_all_five_languages() {
        assert_eq!(tray_menu_labels(AppLang::ZhCn).0, "显示主窗口");
        assert_eq!(tray_menu_labels(AppLang::ZhTw).0, "顯示主視窗");
        assert_eq!(tray_menu_labels(AppLang::EnUs).0, "Show Main Window");
        assert_eq!(tray_menu_labels(AppLang::JaJp).0, "メインウィンドウを表示");
        assert_eq!(tray_menu_labels(AppLang::KoKr).0, "메인 창 표시");
    }

    #[test]
    fn resolve_icon_path_in_dir_handles_relative_leading_slash_and_in_dir_absolute() {
        let tmp = tempfile::tempdir().expect("tempdir");
        let icon_file = tmp.path().join("resource/image/FGAA/icon.png");
        std::fs::create_dir_all(icon_file.parent().unwrap()).expect("mkdir");
        std::fs::write(&icon_file, b"png").expect("write");
        let expected = icon_file.canonicalize().expect("canonicalize");

        assert_eq!(
            resolve_icon_path_in_dir("resource/image/FGAA/icon.png", tmp.path()).unwrap(),
            expected
        );
        assert_eq!(
            resolve_icon_path_in_dir("/resource/image/FGAA/icon.png", tmp.path()).unwrap(),
            expected
        );
        assert_eq!(
            resolve_icon_path_in_dir("\\resource\\image\\FGAA\\icon.png", tmp.path()).unwrap(),
            expected
        );
        let abs_inside = format!("{}/resource/image/FGAA/icon.png", tmp.path().display());
        assert_eq!(
            resolve_icon_path_in_dir(&abs_inside, tmp.path()).unwrap(),
            expected
        );

        assert!(resolve_icon_path_in_dir("", tmp.path()).is_err());
        assert!(resolve_icon_path_in_dir("///", tmp.path()).is_err());
        assert!(resolve_icon_path_in_dir("../secret.png", tmp.path()).is_err());
        assert!(resolve_icon_path_in_dir("resource/../secret.png", tmp.path()).is_err());

        // Outside exe_dir must be rejected even if the file exists
        let outside = tempfile::tempdir().expect("outside tempdir");
        let outside_file = outside.path().join("outside.png");
        std::fs::write(&outside_file, b"png").expect("write outside");
        assert!(resolve_icon_path_in_dir(outside_file.to_str().unwrap(), tmp.path()).is_err());
    }

    #[test]
    fn bundled_icon_ico_has_256px_first_entry_and_nine_dpi_frames() {
        let data = include_bytes!("../icons/icon.ico");
        assert!(data.len() >= 6 + 16 * 9);
        let reserved = u16::from_le_bytes([data[0], data[1]]);
        let icon_type = u16::from_le_bytes([data[2], data[3]]);
        let count = u16::from_le_bytes([data[4], data[5]]);
        assert_eq!(reserved, 0);
        assert_eq!(icon_type, 1);
        assert_eq!(count, 9);

        let mut dims = Vec::with_capacity(9);
        for i in 0..9usize {
            let base = 6 + i * 16;
            let w = if data[base] == 0 { 256u32 } else { data[base] as u32 };
            let h = if data[base + 1] == 0 { 256u32 } else { data[base + 1] as u32 };
            let offset = u32::from_le_bytes([
                data[base + 12],
                data[base + 13],
                data[base + 14],
                data[base + 15],
            ]) as usize;
            assert_eq!(w, h);
            if i == 0 {
                assert_eq!(&data[offset..offset + 4], b"\x89PNG");
            } else {
                let dib_hdr_size = u32::from_le_bytes([
                    data[offset],
                    data[offset + 1],
                    data[offset + 2],
                    data[offset + 3],
                ]);
                assert_eq!(dib_hdr_size, 40);
            }
            dims.push(w);
        }
        assert_eq!(dims, vec![256, 128, 64, 48, 40, 32, 24, 20, 16]);

        // tauri::image::Image::from_bytes (backed by the same ico crate used by tauri-codegen)
        // picks entry[0], so it must decode as 256x256 rather than 16x16.
        let parsed = Image::from_bytes(data).expect("icon.ico must parse via tauri::image::Image");
        assert_eq!(parsed.width(), 256);
        assert_eq!(parsed.height(), 256);
    }
}
