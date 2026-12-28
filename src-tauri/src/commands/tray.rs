//! 托盘相关命令

#[cfg(desktop)]
use crate::tray;

/// 设置关闭时是否最小化到托盘
#[tauri::command]
pub fn set_minimize_to_tray(enabled: bool) -> Result<(), String> {
    #[cfg(desktop)]
    {
        tray::set_minimize_to_tray(enabled);
        log::info!("Minimize to tray: {}", enabled);
        Ok(())
    }
    #[cfg(mobile)]
    {
        let _ = enabled;
        Err("System tray is unavailable on mobile".into())
    }
}

/// 获取关闭时是否最小化到托盘的设置
#[tauri::command]
pub fn get_minimize_to_tray() -> bool {
    #[cfg(desktop)]
    {
        tray::get_minimize_to_tray()
    }
    #[cfg(mobile)]
    {
        false
    }
}

/// 更新托盘图标
#[tauri::command]
pub fn update_tray_icon(icon_path: String) -> Result<(), String> {
    #[cfg(desktop)]
    {
        tray::update_tray_icon(&icon_path)
    }
    #[cfg(mobile)]
    {
        let _ = icon_path;
        Err("System tray is unavailable on mobile".into())
    }
}

/// 更新窗口大/小图标（Windows 下同时设置 ICON_BIG 与 ICON_SMALL，避免任务栏回退放大 16x16 图标）
#[tauri::command]
pub fn update_window_icon(window: tauri::WebviewWindow, icon_path: String) -> Result<(), String> {
    #[cfg(target_os = "windows")]
    {
        win32_window_icon::update_window_icon(&window, &icon_path)
    }
    #[cfg(all(desktop, not(target_os = "windows")))]
    {
        let canonical_path = tray::resolve_icon_path(&icon_path)?;
        let icon_data = std::fs::read(&canonical_path)
            .map_err(|e| format!("Failed to read icon file {:?}: {}", canonical_path, e))?;
        let icon = tauri::image::Image::from_bytes(&icon_data)
            .map_err(|e| format!("Failed to parse icon: {}", e))?;
        window
            .set_icon(icon)
            .map_err(|e| format!("Failed to set window icon: {}", e))
    }
    #[cfg(mobile)]
    {
        let _ = (window, icon_path);
        Ok(())
    }
}

/// Windows 启动阶段为窗口同时绑定 PE 内嵌图标资源 (ID 32512) 的 ICON_BIG 与 ICON_SMALL
#[cfg(target_os = "windows")]
pub(crate) fn apply_default_win32_window_icons(window: &tauri::WebviewWindow) {
    win32_window_icon::apply_default_window_icons(window);
}

/// 更新托盘 tooltip
#[tauri::command]
pub fn update_tray_tooltip(tooltip: String) -> Result<(), String> {
    #[cfg(desktop)]
    {
        tray::update_tray_tooltip(&tooltip)
    }
    #[cfg(mobile)]
    {
        let _ = tooltip;
        Err("System tray is unavailable on mobile".into())
    }
}

/// 同步全局应用显示语言（同时动态更新桌面端系统托盘菜单与 Agent 控制台语言）
#[tauri::command]
pub fn set_app_language(app: tauri::AppHandle, language: String) -> Result<String, String> {
    use tauri::Manager;
    let resolved = crate::app_lang::set_active_app_lang(&language);
    if let Some(loc) = crate::agent_console::l10n::ConsoleLocale::from_tag(&language) {
        if let Some(host) =
            app.try_state::<std::sync::Arc<crate::agent_console::commands::AgentConsoleHostState>>()
        {
            host.runtime.set_locale(loc);
        }
    }
    #[cfg(desktop)]
    {
        if let Err(err) = tray::update_tray_language(&app, resolved) {
            log::warn!("Failed to update tray language: {}", err);
        }
    }
    Ok(resolved.code().to_string())
}

#[cfg(target_os = "windows")]
mod win32_window_icon {
    use crate::tray;
    use image::imageops::FilterType;
    use std::collections::HashMap;
    use std::sync::{Mutex, OnceLock};
    use windows::core::PCWSTR;
    use windows::Win32::Foundation::{HINSTANCE, HWND, LPARAM, WPARAM};
    use windows::Win32::System::LibraryLoader::GetModuleHandleW;
    use windows::Win32::UI::WindowsAndMessaging::{
        CreateIcon, DestroyIcon, GetSystemMetrics, LoadImageW, SendMessageW, HICON, ICON_BIG,
        ICON_SMALL, IMAGE_ICON, LR_SHARED, SM_CXICON, SM_CXSMICON, SM_CYICON, SM_CYSMICON,
        WM_SETICON,
    };

    /// 按窗口 HWND 保存自定义创建的 HICON，替换时安全销毁旧句柄（绝不销毁 LR_SHARED 资源句柄）
    static CUSTOM_WINDOW_ICONS: OnceLock<Mutex<HashMap<isize, (Option<isize>, Option<isize>)>>> =
        OnceLock::new();

    /// 启动时从当前可执行文件 PE 资源 32512 加载系统当前 DPI 所需的 ICON_BIG 与 ICON_SMALL
    pub(crate) fn apply_default_window_icons(window: &tauri::WebviewWindow) {
        let Ok(raw_hwnd) = window.hwnd() else {
            return;
        };
        let hwnd = HWND(raw_hwnd.0);

        unsafe {
            let Ok(hmodule) = GetModuleHandleW(None) else {
                log::warn!("Failed to get module handle for default Win32 window icons");
                return;
            };
            let hinst = HINSTANCE::from(hmodule);
            let res_id = PCWSTR(32512usize as *const u16);

            let big_cx = GetSystemMetrics(SM_CXICON);
            let big_cy = GetSystemMetrics(SM_CYICON);
            match LoadImageW(Some(hinst), res_id, IMAGE_ICON, big_cx, big_cy, LR_SHARED) {
                Ok(handle) if !handle.is_invalid() => {
                    SendMessageW(
                        hwnd,
                        WM_SETICON,
                        Some(WPARAM(ICON_BIG as usize)),
                        Some(LPARAM(handle.0 as isize)),
                    );
                }
                Ok(_) => log::warn!(
                    "LoadImageW returned invalid handle for ICON_BIG ({}x{})",
                    big_cx,
                    big_cy
                ),
                Err(e) => log::warn!(
                    "LoadImageW failed for ICON_BIG ({}x{}): {}",
                    big_cx,
                    big_cy,
                    e
                ),
            }

            let sm_cx = GetSystemMetrics(SM_CXSMICON);
            let sm_cy = GetSystemMetrics(SM_CYSMICON);
            match LoadImageW(Some(hinst), res_id, IMAGE_ICON, sm_cx, sm_cy, LR_SHARED) {
                Ok(handle) if !handle.is_invalid() => {
                    SendMessageW(
                        hwnd,
                        WM_SETICON,
                        Some(WPARAM(ICON_SMALL as usize)),
                        Some(LPARAM(handle.0 as isize)),
                    );
                }
                Ok(_) => log::warn!(
                    "LoadImageW returned invalid handle for ICON_SMALL ({}x{})",
                    sm_cx,
                    sm_cy
                ),
                Err(e) => log::warn!(
                    "LoadImageW failed for ICON_SMALL ({}x{}): {}",
                    sm_cx,
                    sm_cy,
                    e
                ),
            }
        }
    }

    pub(crate) fn update_window_icon(
        window: &tauri::WebviewWindow,
        icon_path: &str,
    ) -> Result<(), String> {
        let canonical_path = tray::resolve_icon_path(icon_path)?;
        let icon_data = std::fs::read(&canonical_path)
            .map_err(|e| format!("Failed to read icon file {:?}: {}", canonical_path, e))?;
        let decoded = image::load_from_memory(&icon_data)
            .map_err(|e| format!("Failed to decode icon image {:?}: {}", canonical_path, e))?;

        let (big_cx, big_cy, sm_cx, sm_cy) = unsafe {
            (
                GetSystemMetrics(SM_CXICON).max(16) as u32,
                GetSystemMetrics(SM_CYICON).max(16) as u32,
                GetSystemMetrics(SM_CXSMICON).max(16) as u32,
                GetSystemMetrics(SM_CYSMICON).max(16) as u32,
            )
        };

        let big_img = decoded
            .resize_exact(big_cx, big_cy, FilterType::Lanczos3)
            .to_rgba8();
        let sm_img = decoded
            .resize_exact(sm_cx, sm_cy, FilterType::Lanczos3)
            .to_rgba8();

        let new_big = create_hicon_from_rgba(&big_img)?;
        let new_small = match create_hicon_from_rgba(&sm_img) {
            Ok(h) => h,
            Err(e) => {
                unsafe {
                    let _ = DestroyIcon(new_big);
                }
                return Err(e);
            }
        };

        let raw_hwnd = match window.hwnd() {
            Ok(hwnd) => hwnd,
            Err(e) => {
                unsafe {
                    let _ = DestroyIcon(new_big);
                    let _ = DestroyIcon(new_small);
                }
                return Err(format!("Failed to get window HWND: {}", e));
            }
        };
        let hwnd = HWND(raw_hwnd.0);
        let hwnd_key = hwnd.0 as isize;

        let map_mutex = CUSTOM_WINDOW_ICONS.get_or_init(|| Mutex::new(HashMap::new()));
        let mut guard = match map_mutex.lock() {
            Ok(g) => g,
            Err(poisoned) => poisoned.into_inner(),
        };

        // 先切换窗口图标，再销毁旧的自定义句柄，确保窗口绝不引用已销毁的 HICON
        unsafe {
            SendMessageW(
                hwnd,
                WM_SETICON,
                Some(WPARAM(ICON_BIG as usize)),
                Some(LPARAM(new_big.0 as isize)),
            );
            SendMessageW(
                hwnd,
                WM_SETICON,
                Some(WPARAM(ICON_SMALL as usize)),
                Some(LPARAM(new_small.0 as isize)),
            );
        }

        let prev = guard.insert(hwnd_key, (Some(new_big.0 as isize), Some(new_small.0 as isize)));
        drop(guard);

        if let Some((old_big, old_small)) = prev {
            unsafe {
                if let Some(h) = old_big {
                    let _ = DestroyIcon(HICON(h as *mut _));
                }
                if let Some(h) = old_small {
                    let _ = DestroyIcon(HICON(h as *mut _));
                }
            }
        }

        log::info!(
            "Win32 window icons updated: {} (big={}x{}, small={}x{})",
            icon_path,
            big_cx,
            big_cy,
            sm_cx,
            sm_cy
        );
        Ok(())
    }

    fn create_hicon_from_rgba(rgba_img: &image::RgbaImage) -> Result<HICON, String> {
        let width = rgba_img.width();
        let height = rgba_img.height();
        let w_i32 = i32::try_from(width).map_err(|_| "Icon width overflow".to_string())?;
        let h_i32 = i32::try_from(height).map_err(|_| "Icon height overflow".to_string())?;

        // CreateIcon 内部通过 CreateBitmap 构建彩色位图与单色掩码：
        // - XOR 位图为 top-down 32bpp BGRA
        // - AND 掩码为 top-down 1bpp，按 WORD（2 字节）行对齐
        let mut bgra = Vec::with_capacity((width * height * 4) as usize);
        let and_stride = ((width as usize) + 15) / 16 * 2;
        let mut and_mask = vec![0u8; and_stride * (height as usize)];

        for y in 0..height {
            let row_offset = (y as usize) * and_stride;
            for x in 0..width {
                let px = rgba_img.get_pixel(x, y).0;
                bgra.extend_from_slice(&[px[2], px[1], px[0], px[3]]);
                if px[3] == 0 {
                    and_mask[row_offset + ((x as usize) >> 3)] |= 1u8 << (7 - (x & 7));
                }
            }
        }

        unsafe {
            CreateIcon(
                None,
                w_i32,
                h_i32,
                1,
                32,
                and_mask.as_ptr(),
                bgra.as_ptr(),
            )
            .map_err(|e| format!("CreateIcon({}x{}) failed: {}", width, height, e))
        }
    }

    #[cfg(test)]
    mod tests {
        use super::*;
        use windows::Win32::Graphics::Gdi::{DeleteObject, GetObjectW, BITMAP};
        use windows::Win32::UI::WindowsAndMessaging::{GetIconInfo, ICONINFO};

        #[test]
        fn create_hicon_from_rgba_succeeds_for_multi_dpi_sizes() {
            for size in [16u32, 20, 24, 32, 40, 48, 64] {
                let img = image::RgbaImage::from_fn(size, size, |x, y| {
                    if (x + y) % 2 == 0 {
                        image::Rgba([0x1D, 0x74, 0xE8, 0xFF])
                    } else {
                        image::Rgba([0, 0, 0, 0])
                    }
                });
                let hicon = create_hicon_from_rgba(&img).expect("CreateIcon must succeed");
                unsafe {
                    let mut info = ICONINFO::default();
                    GetIconInfo(hicon, &mut info).expect("GetIconInfo must succeed");
                    let mut bmp = BITMAP::default();
                    let written = GetObjectW(
                        info.hbmColor.into(),
                        std::mem::size_of::<BITMAP>() as i32,
                        Some((&mut bmp as *mut BITMAP).cast()),
                    );
                    assert!(written > 0);
                    assert_eq!(bmp.bmWidth, size as i32);
                    assert_eq!(bmp.bmHeight, size as i32);
                    assert_eq!(bmp.bmBitsPixel, 32);
                    let _ = DeleteObject(info.hbmColor.into());
                    let _ = DeleteObject(info.hbmMask.into());
                    DestroyIcon(hicon).expect("DestroyIcon must succeed");
                }
            }
        }
    }
}
