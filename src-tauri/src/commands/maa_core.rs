//! Maa 核心命令
//!
//! 提供 MaaFramework 初始化、版本检查、设备搜索、控制器、资源和任务管理

use log::{debug, error, info, warn};
use std::sync::atomic::{AtomicI64, Ordering};
use std::sync::Arc;
use std::time::{Duration, Instant};

use tauri::State;

use maa_framework::controller::{AdbControllerBuilder, Controller};
use maa_framework::resource::Resource;
use maa_framework::tasker::Tasker;
#[cfg(target_os = "macos")]
use maa_framework::toolkit::MacOSPermission;
use maa_framework::toolkit::Toolkit;
use maa_framework::MaaStatus;

use super::callback_lifecycle::CallbackGuard;
use super::types::{
    AdbDevice, ConnectionStatus, ControllerConfig, GamescopeInstance, MaaState, NativeTaskSnapshot,
    TaskStatus, VersionCheckResult, Win32Window,
};
#[cfg(not(target_os = "android"))]
use super::utils::get_maafw_dir;
use super::utils::{
    dispatch_task_callback, emit_callback_event, normalize_path, resolve_maa_agent_binary_path,
};

/// Desktop `MaaResource` OCR execution provider selection (`FGAA_OCR_PROVIDER`).
/// Defaults to CPU on Desktop to avoid DirectML's ~294 MiB permanent D3D12 leak and
/// slower cold OCR session initialization on Windows.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
#[cfg_attr(target_os = "android", allow(dead_code))]
pub(crate) enum DesktopOcrProvider {
    Cpu,
    Auto,
    DirectMl,
}

#[cfg_attr(target_os = "android", allow(dead_code))]
pub(crate) fn parse_desktop_ocr_provider(raw: Option<&str>) -> DesktopOcrProvider {
    match raw.map(|s| s.trim().to_ascii_lowercase()).as_deref() {
        Some("auto") => DesktopOcrProvider::Auto,
        Some("directml") | Some("dml") => DesktopOcrProvider::DirectMl,
        Some("cpu") | Some("") | None => DesktopOcrProvider::Cpu,
        Some(other) => {
            warn!(
                "Unrecognized FGAA_OCR_PROVIDER='{}'; defaulting desktop MaaResource OCR provider to CPU",
                other
            );
            DesktopOcrProvider::Cpu
        }
    }
}

#[cfg(not(target_os = "android"))]
fn resolve_desktop_ocr_provider() -> DesktopOcrProvider {
    let raw = std::env::var("FGAA_OCR_PROVIDER").ok();
    parse_desktop_ocr_provider(raw.as_deref())
}

/// Configure `MaaResource` OCR inference execution provider before `post_bundle` on Desktop.
/// Leaves Android completely unchanged.
pub(crate) fn configure_desktop_resource_ocr_provider(resource: &Resource) {
    #[cfg(not(target_os = "android"))]
    {
        let provider = resolve_desktop_ocr_provider();
        let result = match provider {
            DesktopOcrProvider::Cpu => resource.use_cpu(),
            DesktopOcrProvider::Auto => resource.use_auto_ep(),
            DesktopOcrProvider::DirectMl => resource.use_directml(0),
        };
        match result {
            Ok(()) => info!(
                "Configured desktop MaaResource OCR execution provider: {:?}",
                provider
            ),
            Err(e) => warn!(
                "Failed to configure desktop MaaResource OCR execution provider {:?} (continuing with default): {}",
                provider, e
            ),
        }
    }
    #[cfg(target_os = "android")]
    {
        let _ = resource;
    }
}

/// MaaFramework 最小支持版本
const MIN_MAAFW_VERSION: &str = "5.12.1";

/// Linux 控制器所需的最小 MaaFramework 版本（libei 输入 / gamescope 发现 / Portal 辅助）
#[cfg(target_os = "linux")]
const MIN_LINUX_MAAFW_VERSION: &str = "5.13.0-beta.3";

#[cfg(any(target_os = "macos", test))]
const MIN_MACOS_MAAFW_VERSION: &str = "5.10.0-beta.1";

#[cfg(any(target_os = "macos", test))]
const MIN_MACOS_VERSION_MAJOR: u64 = 14;

/// ControllerPool 复用时的合成 conn_id（负数，避免与 MaaFramework 正数 ID 冲突）
static SYNTHETIC_CONN_ID: AtomicI64 = AtomicI64::new(-1);

fn next_synthetic_conn_id() -> i64 {
    SYNTHETIC_CONN_ID.fetch_sub(1, Ordering::Relaxed)
}

#[cfg(any(target_os = "macos", test))]
fn macos_window_id(handle: u64) -> Result<u32, String> {
    u32::try_from(handle)
        .map_err(|_| format!("Invalid macOS window handle '{handle}': value exceeds u32::MAX"))
}

#[cfg(any(target_os = "macos", test))]
fn macos_system_version_supported(current: &str) -> Result<bool, String> {
    let normalized = current.trim();
    if normalized.is_empty() {
        return Err("macOS version is empty".to_string());
    }

    let mut components = normalized.split('.');
    let major_component = components
        .next()
        .ok_or_else(|| format!("macOS version has no components: '{normalized}'"))?;
    let major = major_component.parse::<u64>().map_err(|e| {
        format!("invalid macOS major version '{major_component}' in '{normalized}': {e}")
    })?;

    for component in components {
        if component.is_empty() {
            return Err(format!("empty macOS version component in '{normalized}'"));
        }
        component.parse::<u64>().map_err(|e| {
            format!("invalid macOS version component '{component}' in '{normalized}': {e}")
        })?;
    }

    Ok(major >= MIN_MACOS_VERSION_MAJOR)
}

#[cfg(target_os = "macos")]
fn current_macos_system_version() -> Result<String, String> {
    const OS_PRODUCT_VERSION: &[u8] = b"kern.osproductversion\0";
    let mut buffer = [0_u8; 32];
    let mut size = buffer.len();

    // SAFETY: OS_PRODUCT_VERSION is NUL-terminated, buffer is valid for `size` bytes,
    // and this is a read-only sysctl call with no new value supplied.
    let result = unsafe {
        libc::sysctlbyname(
            OS_PRODUCT_VERSION.as_ptr().cast(),
            buffer.as_mut_ptr().cast(),
            &mut size,
            std::ptr::null_mut(),
            0,
        )
    };
    if result != 0 {
        return Err(std::io::Error::last_os_error().to_string());
    }
    if size == 0 || size > buffer.len() {
        return Err(format!("invalid kern.osproductversion size: {size}"));
    }

    let end = buffer[..size]
        .iter()
        .position(|byte| *byte == 0)
        .unwrap_or(size);
    if end == 0 {
        return Err("kern.osproductversion returned an empty value".to_string());
    }

    std::str::from_utf8(&buffer[..end])
        .map(str::to_owned)
        .map_err(|e| format!("invalid kern.osproductversion value: {e}"))
}

#[cfg(target_os = "macos")]
fn ensure_macos_system_version() -> Result<(), String> {
    let current = current_macos_system_version().map_err(|e| {
        format!(
            "MACOS_VERSION_REQUIRED: current=unknown, minimum={MIN_MACOS_VERSION_MAJOR}.0, error={e}"
        )
    })?;

    match macos_system_version_supported(&current) {
        Ok(true) => Ok(()),
        Ok(false) => Err(format!(
            "MACOS_VERSION_REQUIRED: current={current}, minimum={MIN_MACOS_VERSION_MAJOR}.0"
        )),
        Err(e) => {
            warn!("Failed to parse macOS system version '{current}': {e}");
            Err(format!(
                "MACOS_VERSION_DETECTION_FAILED: current={current}, error={e}"
            ))
        }
    }
}

#[cfg(any(target_os = "macos", test))]
fn macos_maafw_version_supported(current: &str) -> bool {
    let Ok(current) = semver::Version::parse(current.trim().trim_start_matches('v')) else {
        return false;
    };
    let Ok(minimum) = semver::Version::parse(MIN_MACOS_MAAFW_VERSION) else {
        return false;
    };

    current >= minimum
}

#[cfg(target_os = "macos")]
fn catch_macos_maafw_ffi<T>(
    api: &str,
    call: impl FnOnce() -> T + std::panic::UnwindSafe,
) -> Result<T, String> {
    std::panic::catch_unwind(call).map_err(|_| {
        format!(
            "MACOS_MAAFW_VERSION_REQUIRED: {api} unavailable, minimum=v{MIN_MACOS_MAAFW_VERSION}"
        )
    })
}

#[cfg(target_os = "macos")]
fn ensure_macos_maafw_version() -> Result<(), String> {
    let current = catch_macos_maafw_ffi("MaaVersion", || maa_framework::maa_version().to_string())?;

    if macos_maafw_version_supported(&current) {
        Ok(())
    } else {
        Err(format!(
            "MACOS_MAAFW_VERSION_REQUIRED: current={current}, minimum=v{MIN_MACOS_MAAFW_VERSION}"
        ))
    }
}

#[cfg(target_os = "linux")]
fn linux_maafw_version_supported(current: &str) -> bool {
    let Ok(current) = semver::Version::parse(current.trim().trim_start_matches('v')) else {
        return false;
    };
    let Ok(minimum) = semver::Version::parse(MIN_LINUX_MAAFW_VERSION) else {
        return false;
    };

    current >= minimum
}

#[cfg(target_os = "linux")]
fn ensure_linux_maafw_version() -> Result<(), String> {
    let current = maa_framework::maa_version().to_string();
    if linux_maafw_version_supported(&current) {
        Ok(())
    } else {
        Err(format!(
            "LINUX_MAAFW_VERSION_REQUIRED: current={current}, minimum=v{MIN_LINUX_MAAFW_VERSION}"
        ))
    }
}

#[cfg(not(target_os = "linux"))]
fn ensure_linux_maafw_version() -> Result<(), String> {
    Ok(())
}

#[cfg(target_os = "macos")]
fn check_macos_permission(
    permission: MacOSPermission,
    name: &str,
    action: &str,
) -> Result<bool, String> {
    catch_macos_maafw_ffi("MaaToolkitMacOSCheckPermission", || {
        Toolkit::macos_check_permission(permission)
    })?
    .map_err(|e| format!("MACOS_PERMISSIONS_REQUIRED: failed to {action} {name}: {e}"))
}

#[cfg(target_os = "macos")]
fn ensure_macos_requirements(require_accessibility: bool) -> Result<(), String> {
    ensure_macos_system_version()?;
    ensure_macos_maafw_version()?;

    let permissions = [
        (MacOSPermission::ScreenCapture, "ScreenCapture", true),
        (
            MacOSPermission::Accessibility,
            "Accessibility",
            require_accessibility,
        ),
    ];
    let mut missing = Vec::new();

    for (permission, name, required) in permissions {
        if !required {
            continue;
        }

        let granted = check_macos_permission(permission, name, "check")?;

        if granted {
            continue;
        }

        let request_error = catch_macos_maafw_ffi("MaaToolkitMacOSRequestPermission", || {
            Toolkit::macos_request_permission(permission)
        })
        .and_then(|result| result.map_err(|e| e.to_string()))
        .err();
        if let Some(e) = &request_error {
            warn!("Failed to request macOS {name} permission: {e}");
        }

        let granted = check_macos_permission(permission, name, "recheck")?;
        if !granted {
            if let Some(e) = request_error {
                if e.starts_with("MACOS_MAAFW_VERSION_REQUIRED") {
                    return Err(e);
                }
            }
            missing.push(name);
        }
    }

    if missing.is_empty() {
        Ok(())
    } else {
        Err(format!("MACOS_PERMISSIONS_REQUIRED: {}", missing.join(",")))
    }
}

fn create_macos_controller(
    handle: u64,
    screencap_method: u64,
    input_method: u64,
) -> Result<Controller, String> {
    #[cfg(target_os = "macos")]
    {
        let window_id = macos_window_id(handle)?;
        ensure_macos_requirements(input_method != 0)?;
        catch_macos_maafw_ffi("MaaMacOSControllerCreate", || {
            Controller::new_macos(window_id, screencap_method, input_method)
        })?
        .map_err(|e| e.to_string())
    }

    #[cfg(not(target_os = "macos"))]
    {
        let _ = (handle, screencap_method, input_method);
        Err("MACOS_UNSUPPORTED_PLATFORM".to_string())
    }
}

/// 构建 Linux 控制器配置（`Controller::new_linux` 所需）
#[allow(clippy::too_many_arguments)]
fn build_linux_controller_config(
    screencap_method: u64,
    input_method: u64,
    wlr_socket_path: Option<&str>,
    weston_socket_path: Option<&str>,
    pw_socket_fd: Option<i32>,
    pw_node_id: Option<u32>,
    uinput_path: Option<&str>,
    uinput_screen_width: Option<i32>,
    uinput_screen_height: Option<i32>,
    eis_socket_path: Option<&str>,
    use_win32_vk_code: Option<bool>,
) -> maa_framework::common::LinuxControllerConfig {
    maa_framework::common::LinuxControllerConfig {
        screencap_method,
        input_method,
        wlr_socket_path: wlr_socket_path.map(str::to_owned),
        weston_socket_path: weston_socket_path.map(str::to_owned),
        pw_socket_fd,
        pw_node_id,
        uinput_screen_width,
        uinput_screen_height,
        uinput_path: uinput_path.map(str::to_owned),
        eis_socket_path: eis_socket_path.map(str::to_owned),
        use_win32_vk_code,
    }
}

/// 更新实例的 Controller 并清理不再使用的旧 Pool 条目
fn update_instance_controller(
    state: &super::types::MaaState,
    instance_id: &str,
    controller: maa_framework::controller::Controller,
    new_config: super::types::ControllerConfig,
    subscribers: Arc<super::types::ControllerEventSubscribers>,
    request: &CallbackGuard,
    on_event: super::types::ControllerEventCallback,
) -> Result<(), String> {
    let (old_controller, old_tasker) = {
        let mut instances = state.instances.lock().map_err(|e| e.to_string())?;
        let instance = instances
            .get_mut(instance_id)
            .ok_or("CONTROLLER_CONNECTION_SUPERSEDED")?;
        if !instance.controller_request.is_current(request) {
            return Err("CONTROLLER_CONNECTION_SUPERSEDED".to_string());
        }

        instance.ensure_tasker_idle()?;
        let old_config = instance.controller_config.clone();
        if !matches!(new_config, ControllerConfig::AndroidNative { .. }) {
            instance.revoke_native_input();
            instance.android_native_backend = None;
        }
        let old_subscribers = instance
            .controller_subscribers
            .replace(Arc::clone(&subscribers));
        let old_controller = instance.controller.replace(controller);
        instance.cached_png_frame.clear();
        instance.controller_config = Some(new_config.clone());
        let old_tasker = instance.tasker.take();
        instance.needs_cache_clear = false;

        // Subscription changes and instance replacement/destroy share the instances lock.
        if let Some(old_subscribers) = old_subscribers {
            if !Arc::ptr_eq(&old_subscribers, &subscribers) {
                old_subscribers.unsubscribe(instance_id);
            }
        }
        subscribers.subscribe(instance_id, on_event);

        let cleanup_config = old_config.filter(|old| {
            *old != new_config
                && !instances
                    .values()
                    .any(|inst| inst.controller_config.as_ref() == Some(old))
        });
        if let Some(old_cfg) = cleanup_config {
            let mut pool = state.controller_pool.lock().map_err(|e| e.to_string())?;
            pool.remove(&old_cfg);
            info!("ControllerPool: removed unused entry for old config");
        }
        (old_controller, old_tasker)
    };
    // Native handle destruction may wait for callbacks which acquire instances.
    drop(old_tasker);
    drop(old_controller);

    Ok(())
}

fn begin_controller_connection(
    state: &MaaState,
    instance_id: &str,
) -> Result<CallbackGuard, String> {
    let mut instances = state.instances.lock().map_err(|e| e.to_string())?;
    let instance = instances.get_mut(instance_id).ok_or("Instance not found")?;
    instance.controller_request.cancel();
    if let Some(subscribers) = &instance.controller_subscribers {
        subscribers.unsubscribe(instance_id);
    }
    let request = CallbackGuard::default();
    instance.controller_request = request.clone();
    Ok(request)
}

pub(super) fn require_controller_version(minimum: semver::Version) -> Result<(), String> {
    let _ = maa_framework::sys::loaded_library().ok_or("MAAFW_NOT_INITIALIZED")?;
    let current = maa_framework::maa_version();
    if semver::Version::parse(current.trim_start_matches('v')).is_ok_and(|v| v >= minimum) {
        Ok(())
    } else {
        Err(format!("CONTROLLER_MAAFW_VERSION_REQUIRED: v{minimum}"))
    }
}

fn create_win32_controller(
    handle: Option<std::num::NonZeroU64>,
    screencap: u64,
    mouse: u64,
    keyboard: u64,
) -> Result<Controller, String> {
    use maa_framework::common::{Win32InputMethod, Win32ScreencapMethod};
    if keyboard == Win32InputMethod::ANCHORED_TOUCH.bits() {
        return Err("PI_CONTROLLER_METHOD_INVALID: win32.keyboard".into());
    }
    Controller::new_win32(
        handle.map_or(0, std::num::NonZeroU64::get) as *mut std::ffi::c_void,
        Win32ScreencapMethod::from_bits_truncate(screencap).bits(),
        Win32InputMethod::from_bits_truncate(mouse).bits(),
        Win32InputMethod::from_bits_truncate(keyboard).bits(),
    )
    .map_err(|e| e.to_string())
}

fn supports_win32_rebinding() -> bool {
    require_controller_version(semver::Version::new(6, 0, 0)).is_ok()
}

fn can_pool_controller(
    project: &super::AppConfigState,
    config: &ControllerConfig,
) -> Result<bool, String> {
    Ok(match config {
        ControllerConfig::HarmonyOS { name, .. } => {
            // Reuse still requires a matching declaration in the current project.
            super::pi_controller::declaration(project, name, "HarmonyOS")?;
            true
        }
        // A bound window, browser process or child desktop belongs to this instance.
        ControllerConfig::Win32 { .. } => !supports_win32_rebinding(),
        ControllerConfig::AndroidNative { .. }
        | ControllerConfig::Win32Deferred { .. }
        | ControllerConfig::Win32ChildSession { .. }
        | ControllerConfig::Browser { .. } => false,
        _ => true,
    })
}

fn prepare_win32_child_session(
    state: &MaaState,
    instance_id: &str,
    request: &CallbackGuard,
    config: &ControllerConfig,
    on_event: &super::types::ControllerEventCallback,
) -> Result<bool, String> {
    let reusable_controller = {
        let instances = state.instances.lock().map_err(|e| e.to_string())?;
        let instance = instances
            .get(instance_id)
            .filter(|instance| instance.controller_request.is_current(request))
            .ok_or("CONTROLLER_CONNECTION_SUPERSEDED")?;
        if instance.controller_config.as_ref() == Some(config) {
            instance.controller.clone()
        } else {
            None
        }
    };
    // Maa's IPC connected() shares a native mutex with in-flight Provider
    // operations. Do not hold the global instances lock while probing it.
    let can_reuse = reusable_controller.is_some_and(|controller| controller.connected());

    let (old_controller, old_tasker) = {
        let mut instances = state.instances.lock().map_err(|e| e.to_string())?;
        let instance = instances
            .get_mut(instance_id)
            .filter(|instance| instance.controller_request.is_current(request))
            .ok_or("CONTROLLER_CONNECTION_SUPERSEDED")?;
        if !matches!(
            instance.controller_config,
            Some(ControllerConfig::Win32ChildSession { .. })
        ) {
            return Ok(false);
        }

        // Reinstall our subscription without throwing away a Tasker already
        // bound to this controller. The current request still owns this instance.
        if can_reuse {
            if let Some(subscribers) = &instance.controller_subscribers {
                subscribers.subscribe(instance_id, Arc::clone(on_event));
                return Ok(true);
            }
        }

        // StartProvider cannot replace an existing Provider. Release the old controller
        // and its bound Tasker before opening another session, including on retries.
        instance.controller_config = None;
        instance.controller_subscribers = None;
        instance.cached_png_frame.clear();
        instance.needs_cache_clear = false;
        (instance.controller.take(), instance.tasker.take())
    };
    drop(old_tasker);
    drop(old_controller);
    Ok(false)
}

fn wait_for_win32_child_connection(
    request: &CallbackGuard,
    timeout: Duration,
    mut status: impl FnMut() -> MaaStatus,
) -> Result<MaaStatus, String> {
    let deadline = Instant::now() + timeout;
    loop {
        if !request.is_active() {
            return Err("CONTROLLER_CONNECTION_SUPERSEDED".into());
        }
        let current = status();
        match current {
            MaaStatus::SUCCEEDED | MaaStatus::FAILED => return Ok(current),
            MaaStatus::PENDING | MaaStatus::RUNNING => {
                let remaining = deadline.saturating_duration_since(Instant::now());
                if remaining.is_zero() {
                    return Err("WIN32_CHILD_SESSION_CONNECT_TIMEOUT".into());
                }
                std::thread::sleep(remaining.min(Duration::from_millis(25)));
            }
            _ => return Err("WIN32_CHILD_SESSION_START_FAILED".into()),
        }
    }
}

fn report_reused_connection(on_event: &super::types::ControllerEventCallback) -> i64 {
    let conn_id = next_synthetic_conn_id();
    let details = format!(r#"{{"ctrl_id":{},"action":"Connect"}}"#, conn_id);
    on_event("Controller.Action.Starting", &details);
    on_event("Controller.Action.Succeeded", &details);
    conn_id
}

fn publish_controller_connection(
    state: &MaaState,
    instance_id: &str,
    request: &CallbackGuard,
    config: ControllerConfig,
    controller: Controller,
    subscribers: Arc<super::types::ControllerEventSubscribers>,
    connection_id: i64,
) -> Result<(), String> {
    // Same lock order as replace/destroy. Never publish a removed or superseded attempt.
    let instances = state.instances.lock().map_err(|e| e.to_string())?;
    let instance = instances
        .get(instance_id)
        .ok_or("CONTROLLER_CONNECTION_SUPERSEDED")?;
    if !instance.controller_request.is_current(request) {
        return Err("CONTROLLER_CONNECTION_SUPERSEDED".to_string());
    }
    let mut pool = state.controller_pool.lock().map_err(|e| e.to_string())?;
    pool.insert(
        config,
        super::types::ControllerPoolEntry {
            controller,
            subscribers,
            connection_id,
        },
    );
    Ok(())
}

// ============================================================================
// 初始化和版本命令
// ============================================================================

/// Single-flight lock so lazy preheat and explicit connect/run never race on `maa_init`.
static MAA_INIT_LOCK: tokio::sync::Mutex<()> = tokio::sync::Mutex::const_new(());

/// 初始化 MaaFramework 的内部可复用实现（幂等，受 `MAA_INIT_LOCK` 保护，供冷启动自动初始化调用）
pub(crate) async fn maa_init_impl(
    app: &tauri::AppHandle,
    state: Arc<MaaState>,
    lib_dir: Option<String>,
) -> Result<String, String> {
    let _init_guard = MAA_INIT_LOCK.lock().await;
    let init_start = Instant::now();
    crate::startup_metrics::mark("maa_init_start", None);
    info!("maa_init called, lib_dir: {:?}", lib_dir);

    #[cfg(target_os = "android")]
    let default_directory = match crate::automation_component::resolve_active_maafw_dir() {
        Some(dir) => dir,
        None => crate::fgaa_android_runtime::library_directory(app).await?,
    };
    #[cfg(not(target_os = "android"))]
    let default_directory = match crate::automation_component::resolve_active_maafw_dir() {
        Some(dir) => dir,
        None => get_maafw_dir()?,
    };
    let lib_path = match lib_dir {
        Some(dir) if !dir.is_empty() => std::path::PathBuf::from(&dir),
        _ => default_directory,
    };

    info!("maa_init using path: {:?}", lib_path);

    if !lib_path.exists() {
        let err = format!(
            "MaaFramework library directory not found: {}",
            lib_path.display()
        );
        error!("{}", err);
        crate::host_readiness::set_maa_state(Some(app), "missing", Some(err.clone()));
        return Err(err);
    }

    // Windows: 将 lib_dir 添加到 DLL 搜索路径，确保依赖 DLL 能被找到
    #[cfg(windows)]
    {
        let dll_dir = if lib_path.is_file() {
            lib_path.parent().unwrap_or(&lib_path)
        } else {
            &lib_path
        };

        debug!("SetDllDirectoryW set to {:?}", dll_dir);
        let result = winsafe::SetDllDirectory(Some(&dll_dir.to_string_lossy()));
        if result.is_err() {
            warn!("SetDllDirectoryW failed");
        }
    }

    let effective_dir = if lib_path.is_file() {
        lib_path
            .parent()
            .unwrap_or(lib_path.as_path())
            .to_path_buf()
    } else {
        lib_path.clone()
    };
    *state.lib_dir.lock().map_err(|e| e.to_string())? = Some(effective_dir.clone());

    // 加载库
    // 允许用户指定具体的文件路径，或者只指定目录
    let dll_path = if lib_path.is_file() {
        lib_path.clone()
    } else {
        #[cfg(windows)]
        let name = "MaaFramework.dll";
        #[cfg(target_os = "macos")]
        let name = "libMaaFramework.dylib";
        #[cfg(any(target_os = "linux", target_os = "android"))]
        let name = "libMaaFramework.so";
        lib_path.join(name)
    };

    if !dll_path.exists() {
        let err = format!(
            "AUTOMATION_COMPONENT_REQUIRED: MaaFramework library not found: {}",
            dll_path.display()
        );
        error!("{}", err);
        crate::host_readiness::set_maa_state(Some(app), "missing", Some(err.clone()));
        crate::startup_metrics::record_span(
            "maa_init_done",
            init_start.elapsed().as_millis() as u64,
            Some("status=missing".into()),
        );
        return Err(err);
    }

    // Android: pre-load Maa's DT_NEEDED dependencies with RTLD_NOW | RTLD_GLOBAL from the
    // verified component directory and inform NativeFgaBridge before dlopen'ing libMaaFramework.so.
    #[cfg(target_os = "android")]
    {
        if effective_dir.join("libopencv_world4.so").is_file() {
            if let Err(err) = crate::automation_component::preload_android_maa_dependencies(&effective_dir) {
                error!("{}", err);
                crate::host_readiness::set_maa_state(Some(app), "error", Some(err.clone()));
                return Err(err);
            }
        }
        if let Err(err) = crate::fgaa_android_host::set_maa_library_directory(&effective_dir) {
            warn!("Failed to propagate Maa library directory to NativeFgaBridge: {}", err);
        }
    }

    crate::host_readiness::set_maa_state(Some(app), "loading", None);
    let load_start = Instant::now();
    let already_loaded = match maa_framework::load_library(&dll_path) {
        Ok(()) => {
            info!("maa_init library loaded successfully");
            false
        }
        Err(e) if e.contains("already loaded") => {
            info!("maa_init library already loaded, skipping");
            true
        }
        Err(e) => {
            #[cfg(windows)]
            if dll_path.exists() {
                warn!(
                    "DLLs exist but failed to load, possibly missing VC++ runtime: {}",
                    e
                );
                crate::commands::system::set_vcredist_missing(true);
            }
            crate::host_readiness::set_maa_state(Some(app), "error", Some(e.clone()));
            crate::startup_metrics::record_span(
                "maa_init_done",
                init_start.elapsed().as_millis() as u64,
                Some("status=err".into()),
            );
            return Err(e);
        }
    };
    let load_ms = load_start.elapsed().as_millis() as u64;

    // 初始化 Toolkit
    // 初始化 Toolkit 配置，user_path 指向应用数据目录
    let toolkit_start = Instant::now();
    let data_dir = crate::commands::utils::get_app_data_dir()
        .unwrap_or_else(|_| std::path::PathBuf::from("."));
    let user_path_str = data_dir.to_string_lossy();
    // 确保数据目录存在
    let _ = std::fs::create_dir_all(&data_dir);

    if let Err(e) = Toolkit::init_option(&user_path_str, "{}") {
        warn!("Failed to init toolkit option: {}", e);
    }
    // P0-0: Disable encoded recognition image caching in MaaFramework Tasker history.
    // All recognition detail callers pass raw=null/draws=null; warn and continue for older binaries.
    if let Err(e) = maa_framework::set_reco_image_cache_bytes(0) {
        warn!(
            "Failed to disable MaaFramework recognition image cache bytes (continuing for older binaries): {}",
            e
        );
    }
    // P1: Asynchronously prune closed rotated MaaFW log archives (rate-limited).
    super::file_ops::maybe_schedule_maafw_log_prune_async();
    let toolkit_ms = toolkit_start.elapsed().as_millis() as u64;

    let version = maa_framework::maa_version().to_string();
    crate::host_readiness::set_maa_state(Some(app), "ready", None);
    crate::startup_metrics::record_span(
        "maa_init_done",
        init_start.elapsed().as_millis() as u64,
        Some(format!(
            "status=ok already_loaded={already_loaded} load_ms={load_ms} toolkit_ms={toolkit_ms} version={version}"
        )),
    );
    info!("maa_init success, version: {}", version);

    Ok(version)
}

/// 初始化 MaaFramework
/// 如果提供 lib_dir 则使用该路径，否则自动从 exe 目录/maafw 加载
#[tauri::command]
pub async fn maa_init(
    app: tauri::AppHandle,
    state: State<'_, Arc<MaaState>>,
    lib_dir: Option<String>,
) -> Result<String, String> {
    maa_init_impl(&app, Arc::clone(state.inner()), lib_dir).await
}

/// 设置资源目录
#[tauri::command]
pub fn maa_set_resource_dir(
    state: State<Arc<MaaState>>,
    resource_dir: String,
) -> Result<(), String> {
    info!(
        "maa_set_resource_dir called, resource_dir: {}",
        resource_dir
    );
    *state.resource_dir.lock().map_err(|e| e.to_string())? =
        Some(std::path::PathBuf::from(&resource_dir));
    info!("maa_set_resource_dir success");
    Ok(())
}

fn read_loaded_maa_version() -> Result<String, String> {
    if maa_framework::sys::loaded_library().is_none() {
        return Err("MaaFramework library not loaded".to_string());
    }
    std::panic::catch_unwind(|| maa_framework::maa_version().to_string())
        .map_err(|_| "MaaFramework library not loaded".to_string())
}

/// 获取 MaaFramework 版本
#[tauri::command]
pub fn maa_get_version() -> Result<String, String> {
    debug!("maa_get_version called");
    let version = read_loaded_maa_version()?;
    info!("maa_get_version result: {}", version);
    Ok(version)
}

/// 检查 MaaFramework 版本是否满足最小要求
#[tauri::command]
pub fn maa_check_version(state: State<Arc<MaaState>>) -> Result<VersionCheckResult, String> {
    debug!("maa_check_version called");

    let lib_dir = state.lib_dir.lock().map_err(|e| e.to_string())?.clone();

    if let Some(dir) = lib_dir {
        #[cfg(windows)]
        let dll_path = dir.join("MaaFramework.dll");
        #[cfg(target_os = "macos")]
        let dll_path = dir.join("libMaaFramework.dylib");
        #[cfg(any(target_os = "linux", target_os = "android"))]
        let dll_path = dir.join("libMaaFramework.so");

        if let Err(e) = maa_framework::load_library(&dll_path) {
            if !e.contains("already loaded") {
                error!(
                    "Failed to load MaaFramework library from {:?}: {:?}",
                    dll_path, e
                );
                return Err(format!("MaaFramework library failed to load: {}", e));
            }
        }
    }

    let current_str = read_loaded_maa_version()?;

    if current_str == "unknown" || current_str.is_empty() {
        return Err("MaaFramework not initialized".to_string());
    }

    // 去掉版本号前缀 'v'（如 "v5.12.1" -> "5.12.1"）
    let current_clean = current_str.trim_start_matches('v');
    let min_clean = MIN_MAAFW_VERSION.trim_start_matches('v');

    // 解析最小版本（这个应该总是成功的）
    let minimum = semver::Version::parse(min_clean)
        .map_err(|e| format!("Failed to parse minimum version '{}': {}", min_clean, e))?;

    // 尝试解析当前版本，如果解析失败（如 "DEBUG_VERSION"），视为不兼容
    let is_compatible = semver::Version::parse(current_clean).is_ok_and(|v| v >= minimum);

    Ok(VersionCheckResult {
        current: current_str,
        minimum: format!("v{}", MIN_MAAFW_VERSION),
        is_compatible,
    })
}

// ============================================================================
// 设备搜索命令
// ============================================================================

/// Guard execution/discovery commands so deferred or missing MaaFramework can never panic or misfire.
pub(crate) fn ensure_maa_loaded() -> Result<(), String> {
    if maa_framework::sys::loaded_library().is_none() {
        return Err("MAAFW_NOT_INITIALIZED".to_string());
    }
    Ok(())
}

/// 查找 ADB 设备（结果会缓存到 MaaState）
/// 查找 ADB 设备的内部实现（可从 Tauri 命令和 HTTP 处理器共享调用）
pub async fn find_adb_devices_impl(state: Arc<MaaState>) -> Result<Vec<AdbDevice>, String> {
    ensure_maa_loaded()?;
    tokio::task::spawn_blocking(move || {
        let devices = Toolkit::find_adb_devices().map_err(|e| e.to_string())?;

        let result_devices: Vec<AdbDevice> = devices
            .into_iter()
            .map(|d| AdbDevice {
                name: d.name,
                adb_path: d.adb_path.to_string_lossy().to_string(),
                address: d.address,
                screencap_methods: d.screencap_methods,
                input_methods: d.input_methods,
                config: d.config.to_string(),
            })
            .collect();

        if let Ok(mut cached) = state.cached_adb_devices.lock() {
            *cached = result_devices.clone();
        }

        info!("find_adb_devices_impl: {} device(s)", result_devices.len());
        Ok(result_devices)
    })
    .await
    .map_err(|e| e.to_string())?
}

#[tauri::command]
pub async fn maa_find_adb_devices(
    state: State<'_, Arc<MaaState>>,
) -> Result<Vec<AdbDevice>, String> {
    info!("maa_find_adb_devices called");
    find_adb_devices_impl(state.inner().clone()).await
}

fn compile_window_filter(pattern: Option<&str>) -> Result<Option<regex::Regex>, String> {
    pattern
        .map(regex::Regex::new)
        .transpose()
        .map_err(|_| "WINDOW_REGEX_INVALID".to_string())
}

/// 查找桌面窗口的内部实现（可从 Tauri 命令和 HTTP 处理器共享调用）
pub async fn find_win32_windows_impl(
    state: Arc<MaaState>,
    class_regex: Option<String>,
    window_regex: Option<String>,
) -> Result<Vec<Win32Window>, String> {
    ensure_maa_loaded()?;
    tokio::task::spawn_blocking(move || {
        let class_re = compile_window_filter(class_regex.as_deref())?;
        let window_re = compile_window_filter(window_regex.as_deref())?;

        #[cfg(target_os = "macos")]
        ensure_macos_requirements(false)?;

        #[cfg(target_os = "macos")]
        let windows = catch_macos_maafw_ffi("MaaToolkitDesktopWindowFindAll", || {
            Toolkit::find_desktop_windows()
        })?
        .map_err(|e| e.to_string())?;
        #[cfg(not(target_os = "macos"))]
        let windows = Toolkit::find_desktop_windows().map_err(|e| e.to_string())?;

        let mut result_windows = Vec::new();

        for w in windows {
            if let Some(re) = &class_re {
                if !re.is_match(&w.class_name) {
                    continue;
                }
            }
            if let Some(re) = &window_re {
                if !re.is_match(&w.window_name) {
                    continue;
                }
            }

            result_windows.push(Win32Window {
                handle: w.hwnd as u64,
                class_name: w.class_name,
                window_name: w.window_name,
            });
        }

        if let Ok(mut cached) = state.cached_win32_windows.lock() {
            *cached = result_windows.clone();
        }

        info!(
            "find_win32_windows_impl: {} window(s)",
            result_windows.len()
        );
        Ok(result_windows)
    })
    .await
    .map_err(|e| e.to_string())?
}

/// 查找 WlRoots 可用的 Wayland socket（结果会缓存到 MaaState）
/// 内部实现（可从 Tauri 命令和 HTTP 处理器共享调用）
pub async fn find_wlroots_sockets_impl(state: Arc<MaaState>) -> Result<Vec<String>, String> {
    tokio::task::spawn_blocking(move || {
        // Linux 平台上，Toolkit::find_desktop_windows 返回项中的 window_name
        // 即为可用的 wayland socket 名称。
        let windows = Toolkit::find_desktop_windows().map_err(|e| e.to_string())?;

        let mut result_sockets = Vec::new();
        for w in windows {
            let socket = w.window_name.trim();
            if !socket.is_empty() {
                result_sockets.push(socket.to_string());
            }
        }

        if let Ok(mut cached) = state.cached_wlroots_sockets.lock() {
            *cached = result_sockets.clone();
        }

        info!(
            "find_wlroots_sockets_impl: {} wlroots socket(s)",
            result_sockets.len()
        );
        Ok(result_sockets)
    })
    .await
    .map_err(|e| e.to_string())?
}

/// 查找 Win32 窗口（结果会缓存到 MaaState）
#[tauri::command]
pub async fn maa_find_win32_windows(
    state: State<'_, Arc<MaaState>>,
    class_regex: Option<String>,
    window_regex: Option<String>,
) -> Result<Vec<Win32Window>, String> {
    info!(
        "maa_find_win32_windows called, class_regex: {:?}, window_regex: {:?}",
        class_regex, window_regex
    );
    find_win32_windows_impl(state.inner().clone(), class_regex, window_regex).await
}

/// 查找 WlRoots 可用的 Wayland socket（结果会缓存到 MaaState）
#[tauri::command]
pub async fn maa_find_wlroots_sockets(
    state: State<'_, Arc<MaaState>>,
) -> Result<Vec<String>, String> {
    info!("maa_find_wlroots_sockets called");
    find_wlroots_sockets_impl(state.inner().clone()).await
}

/// 查找 gamescope 实例（同一 display 上的 PipeWire 截图节点 + libei EIS socket）
/// 内部实现（可从 Tauri 命令和 HTTP 处理器共享调用）
pub async fn find_gamescope_instances_impl(
    state: Arc<MaaState>,
) -> Result<Vec<GamescopeInstance>, String> {
    tokio::task::spawn_blocking(move || {
        ensure_linux_maafw_version()?;
        let instances = Toolkit::find_gamescope_instances().map_err(|e| e.to_string())?;

        let result_instances: Vec<GamescopeInstance> = instances
            .into_iter()
            .map(|i| GamescopeInstance {
                display_no: i.display_no,
                pipewire_node_id: i.pipewire_node_id,
                eis_socket_path: i.eis_socket_path,
            })
            .collect();

        if let Ok(mut cached) = state.cached_gamescope_instances.lock() {
            *cached = result_instances.clone();
        }

        info!(
            "find_gamescope_instances_impl: {} instance(s)",
            result_instances.len()
        );
        Ok(result_instances)
    })
    .await
    .map_err(|e| e.to_string())?
}

/// 查找 gamescope 实例
#[tauri::command]
pub async fn maa_find_gamescope_instances(
    state: State<'_, Arc<MaaState>>,
) -> Result<Vec<GamescopeInstance>, String> {
    info!("maa_find_gamescope_instances called");
    find_gamescope_instances_impl(state.inner().clone()).await
}

// ============================================================================
// 实例管理命令
// ============================================================================

/// 幂等确保 `state.instances` 中存在 `instance_id` 条目（冷启动或外部 Agent 访问时避免 `Instance not found`）
pub(crate) fn ensure_instance_exists(state: &MaaState, instance_id: &str) -> Result<(), String> {
    let mut instances = state.instances.lock().map_err(|e| e.to_string())?;
    if !instances.contains_key(instance_id) {
        instances.insert(
            instance_id.to_string(),
            super::types::InstanceRuntime::default(),
        );
        info!("ensure_instance_exists: created instance '{}'", instance_id);
    }
    Ok(())
}

/// 冷启动保障：按需初始化 MaaFramework 动态库，并幂等确保 `instance_id` 存在于 `state.instances` 中。
pub(crate) async fn ensure_maa_ready_and_instance(
    app: &tauri::AppHandle,
    state: &Arc<MaaState>,
    instance_id: &str,
) -> Result<(), String> {
    if ensure_maa_loaded().is_err() {
        maa_init_impl(app, Arc::clone(state), None).await?;
    }
    ensure_instance_exists(state, instance_id)?;
    Ok(())
}

/// 创建实例（幂等操作，实例已存在时直接返回成功）
#[tauri::command]
pub fn maa_create_instance(state: State<Arc<MaaState>>, instance_id: String) -> Result<(), String> {
    info!("maa_create_instance called, instance_id: {}", instance_id);
    ensure_instance_exists(&state, &instance_id)?;
    info!("maa_create_instance success, instance_id: {}", instance_id);
    Ok(())
}

/// 子桌面和浏览器析构可能需要等待子进程退出。
pub async fn destroy_instance_impl(
    state: Arc<MaaState>,
    instance_id: String,
) -> Result<(), String> {
    tokio::task::spawn_blocking(move || destroy_instance(&state, &instance_id))
        .await
        .map_err(|e| e.to_string())?
}

fn destroy_instance(state: &MaaState, instance_id: &str) -> Result<(), String> {
    info!("destroy_instance_impl called, instance_id: {}", instance_id);

    let removed = {
        let mut instances = state.instances.lock().map_err(|e| e.to_string())?;
        let removed = instances.remove(instance_id);
        if let Some(instance) = &removed {
            instance.cached_png_frame.clear();
            state.screenshot_service.remove_instance(instance_id);
            // Retire the old completion worker before this ID can be reused.
            instance.run_completion.retire();
            // Cancel before allowing the same ID to be created again. A callback snapshot
            // captured before unsubscribe still checks its own cancelled lifetime.
            instance.callback_lifetime.cancel();
            instance.controller_request.cancel();
            if let Some(subscribers) = &instance.controller_subscribers {
                subscribers.unsubscribe(instance_id);
            }
            if let Some(config) = &instance.controller_config {
                if !instances
                    .values()
                    .any(|inst| inst.controller_config.as_ref() == Some(config))
                {
                    let mut pool = state.controller_pool.lock().map_err(|e| e.to_string())?;
                    pool.remove(config);
                }
            }
        }
        // Cancel focus only after invalidating the old lifetime, before a
        // replacement with the same instance ID can begin another run.
        super::focus::cancel_instance(instance_id);
        if let Some(tasker) = removed
            .as_ref()
            .and_then(|instance| instance.tasker.as_ref())
        {
            // A completion worker can retain another Tasker Arc. Dropping the
            // runtime alone would then leave an admitted append executing.
            if tasker.running() {
                if let Err(error) = tasker.post_stop() {
                    warn!(
                        "Failed to stop destroyed instance {}: {}",
                        instance_id, error
                    );
                }
            }
        }
        if let Ok(mut log_buffer) = state.log_buffer.lock() {
            log_buffer.clear_instance(instance_id);
        }
        removed
    };
    // Drop Tasker/Controller outside instances: their worker callbacks also use this lock.
    drop(removed);

    Ok(())
}

pub(crate) fn close_controller_sessions(state: &MaaState) {
    let ids: Vec<_> = match state.instances.lock() {
        Ok(instances) => instances
            .iter()
            .filter(|(_, instance)| {
                matches!(
                    instance.controller_config,
                    Some(
                        ControllerConfig::Win32ChildSession { .. }
                            | ControllerConfig::Browser { .. }
                    )
                )
            })
            .map(|(id, _)| id.clone())
            .collect(),
        Err(err) => {
            warn!("Could not list controller sessions for shutdown: {err}");
            return;
        }
    };
    for id in ids {
        if let Err(err) = destroy_instance(state, &id) {
            warn!("Could not close controller session for instance {id}: {err}");
        }
    }
}

/// 销毁实例
#[tauri::command]
pub async fn maa_destroy_instance(
    state: State<'_, Arc<MaaState>>,
    instance_id: String,
) -> Result<(), String> {
    info!("maa_destroy_instance called, instance_id: {}", instance_id);
    destroy_instance_impl(state.inner().clone(), instance_id).await
}

// ============================================================================
// 控制器命令
// ============================================================================

/// 连接控制器的内部实现（可从 Tauri 命令和 HTTP 处理器共享调用）
///
/// `on_event(message, details)` 用于向客户端推送 Maa 回调事件。
pub async fn connect_controller_impl(
    state_arc: Arc<MaaState>,
    app_config: Arc<super::AppConfigState>,
    instance_id: String,
    config: ControllerConfig,
    on_event: Arc<dyn Fn(&str, &str) + Send + Sync + 'static>,
) -> Result<i64, String> {
    let is_child_session = matches!(config, ControllerConfig::Win32ChildSession { .. });
    let child_session_guard = if is_child_session {
        if !cfg!(windows) {
            return Err("WIN32_CHILD_SESSION_UNSUPPORTED_PLATFORM".into());
        }
        // StartProvider owns its Windows sign-in dialog. Do not queue more
        // attempts behind it or cancel the active request when this one is busy.
        Some(
            Arc::clone(&state_arc.win32_child_session_gate)
                .try_lock_owned()
                .map_err(|_| "WIN32_CHILD_SESSION_BUSY")?,
        )
    } else {
        None
    };
    // Establish identity before spawning: destroy/recreate or a later request must
    // invalidate this attempt even if its blocking worker has not started yet.
    let controller_actually_changed = state_arc
        .instances
        .lock()
        .ok()
        .map_or(true, |instances| {
            let Some(inst) = instances.get(&instance_id) else {
                return true;
            };
            !inst.controller_connected() || inst.controller_config.as_ref() != Some(&config)
        });
    let request = begin_controller_connection(&state_arc, &instance_id)?;
    if controller_actually_changed {
        if let Some(rt) = crate::agent_console::shared_runtime() {
            rt.arbiter.on_connection_generation_changed(&instance_id);
        }
    }
    let connection_gate = if is_child_session {
        None
    } else {
        Some(state_arc.controller_connection_gates.for_config(&config)?)
    };
    let callback_request = request.clone();
    let on_event: super::types::ControllerEventCallback = Arc::new(move |message, details| {
        if callback_request.is_active() {
            on_event(message, details);
        }
    });
    let cleanup_state = state_arc.clone();
    let cleanup_instance_id = instance_id.clone();
    let cleanup_request = request.clone();
    let result = tokio::task::spawn_blocking(move || {
        let _child_session = child_session_guard;
        let _connection = connection_gate
            .as_ref()
            .map(|gate| gate.lock())
            .transpose()
            .map_err(|e| e.to_string())?;
        if !request.is_active() {
            return Err("CONTROLLER_CONNECTION_SUPERSEDED".to_string());
        }
        #[cfg(target_os = "android")]
        let _native_connection_guard = {
            static CONNECTIONS: std::sync::Mutex<()> = std::sync::Mutex::new(());
            CONNECTIONS.lock().map_err(|e| e.to_string())?
        };
        #[cfg(target_os = "android")]
        let native_config = if let ControllerConfig::AndroidNative { capture_session, .. } = &config {
            // Android configurations share one native device. Transfer its idle
            // controller instead of creating concurrent owners of the global ABI.
            let mut instances = state_arc.instances.lock().map_err(|e| e.to_string())?;
            let owner = instances.iter().find(|(_, instance)|
                matches!(instance.controller_config, Some(ControllerConfig::AndroidNative { .. }))
            ).map(|(id, _)| id.clone());
            if let Some(owner_id) = &owner {
                instances.get(owner_id).ok_or("Instance not found")?.ensure_tasker_idle()?;
            }
            instances.get(&instance_id).ok_or("Instance not found")?.ensure_tasker_idle()?;
            let old = owner.as_ref().and_then(|id| instances.get(id)).and_then(|instance| match &instance.controller_config {
                Some(ControllerConfig::AndroidNative { capture_session, .. }) =>
                    instance.controller.clone().map(|controller| (controller, *capture_session)),
                _ => None,
            });
            if let Some(owner_id) = &owner {
                if owner_id != &instance_id {
                    let previous = instances.get_mut(owner_id).ok_or("Instance not found")?;
                    previous.tasker = None;
                    previous.needs_cache_clear = false;
                    previous.controller = None;
                    previous.cached_png_frame.clear();
                    previous.controller_config = None;
                    previous.android_native_backend = None;
                }
            }
            drop(instances);
            if let Some((controller, old_session)) = old {
                let generation = crate::fgaa_android_runtime::revoke_input(old_session);
                // Inactive is queued behind earlier controller actions, fencing old ABI calls.
                let fence = controller.post_inactive().map_err(|error| error.to_string())?;
                if controller.wait(fence) != MaaStatus::SUCCEEDED {
                    return Err("Could not drain the previous Android controller".into());
                }
                if let Some(generation) = generation {
                    crate::fgaa_android_runtime::release_input(generation)?;
                }
            }
            Some(crate::fgaa_android_runtime::controller_config(*capture_session)?)
        } else { None };
        if matches!(
            config,
            ControllerConfig::Win32Deferred { .. }
                | ControllerConfig::Win32ChildSession { .. }
                | ControllerConfig::Browser { .. }
                | ControllerConfig::HarmonyOS { .. }
        ) {
            require_controller_version(semver::Version::parse("6.1.0-rc.1").unwrap())?;
        }
        if let ControllerConfig::Win32ChildSession { name, .. } = &config {
            super::pi_controller::declaration(&app_config, name, "Win32ChildSession")?;
            config.display_options().validate()?;
            if prepare_win32_child_session(&state_arc, &instance_id, &request, &config, &on_event)?
            {
                return Ok(report_reused_connection(&on_event));
            }
        }

        let poolable = can_pool_controller(&app_config, &config)?;
        // ControllerPool: 检查是否有可复用的已连接控制器
        let pooled = if poolable {
            let pool = state_arc
                .controller_pool
                .lock()
                .map_err(|e| e.to_string())?;
            pool.get(&config)
                .filter(|entry| {
                    entry.controller.connected()
                        || matches!(
                            entry.controller.status(entry.connection_id),
                            MaaStatus::PENDING | MaaStatus::RUNNING
                        )
                })
                .cloned()
        } else {
            None
        };

        if let Some(pooled_ctrl) = pooled {
            info!(
                "ControllerPool hit: reusing connected controller for {:?}",
                config
            );

            update_instance_controller(
                &state_arc,
                &instance_id,
                pooled_ctrl.controller.clone(),
                config.clone(),
                Arc::clone(&pooled_ctrl.subscribers),
                &request,
                on_event.clone(),
            )?;

            if pooled_ctrl.controller.connected() {
                return Ok(report_reused_connection(&on_event));
            }

            // A simultaneous miss may find the first controller still connecting.
            // Reuse that handle, with a distinct native action ID for each caller.
            let conn_id = pooled_ctrl
                .controller
                .post_connection()
                .map_err(|e| e.to_string())?;
            publish_controller_connection(
                &state_arc,
                &instance_id,
                &request,
                config,
                pooled_ctrl.controller,
                pooled_ctrl.subscribers,
                conn_id,
            )?;
            return Ok(conn_id);
        }

        info!(
            "ControllerPool miss: creating new controller for {}",
            instance_id
        );
        let controller = match &config {
            ControllerConfig::AndroidNative { .. } => {
                #[cfg(target_os = "android")]
                { Controller::new_android_native(
                    native_config
                        .as_ref()
                        .map(|(cfg, _)| cfg)
                        .ok_or("Native controller configuration unavailable")?,
                )
                    .map_err(|error| error.to_string())? }
                #[cfg(not(target_os = "android"))]
                { return Err("Android native controller requires Android".into()); }
            }
            ControllerConfig::Adb {
                adb_path,
                address,
                screencap_methods,
                input_methods,
                config,
                ..
            } => {
                let screencap = screencap_methods.parse::<u64>().map_err(|e| {
                    format!("Invalid screencap_methods '{}': {}", screencap_methods, e)
                })?;
                let input = input_methods
                    .parse::<u64>()
                    .map_err(|e| format!("Invalid input_methods '{}': {}", input_methods, e))?;
                let loaded_lib_dir = state_arc.lib_dir.lock().ok().and_then(|g| g.clone());
                let agent_path = resolve_maa_agent_binary_path(loaded_lib_dir.as_deref());

                AdbControllerBuilder::new(adb_path, address)
                    .screencap_methods(
                        maa_framework::common::AdbScreencapMethod::from_bits_truncate(screencap)
                            .bits(),
                    )
                    .input_methods(
                        maa_framework::common::AdbInputMethod::from_bits_truncate(input).bits(),
                    )
                    .config(config)
                    .agent_path(&agent_path)
                    .build()
                    .map_err(|e| e.to_string())?
            }
            ControllerConfig::HarmonyOS {
                hdc_path,
                hdc_serial,
                ..
            } => super::pi_controller::harmonyos(hdc_path, hdc_serial)?,
            ControllerConfig::Browser {
                name,
                target_id,
                endpoint,
                executable,
                user_data_dir,
                ..
            } => super::pi_controller::browser(
                &app_config,
                name,
                target_id,
                endpoint.as_deref(),
                executable.clone(),
                user_data_dir.clone(),
            )?,
            ControllerConfig::Win32ChildSession { .. } => {
                #[cfg(windows)]
                {
                    let unavailable = "WIN32_CHILD_SESSION_START_FAILED";
                    let session = maa_framework::toolkit::Win32ChildSession::start()
                        .map_err(|_| unavailable)?;
                    // The controller keeps the Provider alive, including while a Tasker retains it.
                    // Do not log the connection descriptor or pass it to the frontend.
                    Controller::from_win32_child_session(session).map_err(|_| unavailable)?
                }
                #[cfg(not(windows))]
                return Err("WIN32_CHILD_SESSION_UNSUPPORTED_PLATFORM".into());
            }
            ControllerConfig::Win32Deferred {
                name,
                screencap_method,
                mouse_method,
                keyboard_method,
                ..
            } => {
                super::pi_controller::check_deferred(&app_config, name)?;
                create_win32_controller(None, *screencap_method, *mouse_method, *keyboard_method)?
            }
            ControllerConfig::Win32 {
                handle,
                screencap_method,
                mouse_method,
                keyboard_method,
                ..
            } => create_win32_controller(
                Some(*handle),
                *screencap_method,
                *mouse_method,
                *keyboard_method,
            )?,
            ControllerConfig::MacOS {
                handle,
                screencap_method,
                input_method,
                ..
            } => create_macos_controller(*handle, *screencap_method, *input_method)?,
            ControllerConfig::Ios {
                udid,
                connection,
                screencap,
                config,
                ..
            } => super::ios::create(udid, *connection, screencap.as_deref(), config)?,
            ControllerConfig::PlayCover { address, uuid, .. } => {
                let uuid_str = uuid.as_deref().unwrap_or("");
                Controller::new_playcover(address, uuid_str).map_err(|e| e.to_string())?
            }
            ControllerConfig::Gamepad {
                handle,
                gamepad_type,
                screencap_method,
                ..
            } => {
                let hwnd = *handle as *mut std::ffi::c_void;
                let gp_type = match gamepad_type.as_deref() {
                    Some("DualShock4") | Some("DS4") => {
                        maa_framework::common::GamepadType::DualShock4
                    }
                    _ => maa_framework::common::GamepadType::Xbox360,
                };
                let screencap = screencap_method
                    .map(|v| maa_framework::common::Win32ScreencapMethod::from_bits_truncate(v))
                    .unwrap_or(maa_framework::common::Win32ScreencapMethod::DXGI_DESKTOP_DUP);

                Controller::new_gamepad(hwnd, gp_type, screencap).map_err(|e| e.to_string())?
            }
            ControllerConfig::Custom { name, .. } => {
                require_controller_version(semver::Version::new(6, 0, 0))?;
                let (path, options) = super::custom_controller::resolve(&app_config, name)?;
                // The user selected this installed project. Only its local PI declaration
                // supplies the bundled library and its settings, including for Web clients.
                unsafe { Controller::new_custom_from_library(&path, &options) }
                    .map_err(|e| e.to_string())?
            }
            ControllerConfig::Linux {
                screencap_method,
                input_method,
                pipewire_source,
                wlr_socket_path,
                weston_socket_path,
                pw_socket_fd,
                pw_node_id,
                uinput_path,
                uinput_screen_width,
                uinput_screen_height,
                eis_socket_path,
                use_win32_vk_code,
                ..
            } => {
                ensure_linux_maafw_version()?;
                if *screencap_method
                    == maa_framework::common::LinuxScreencapMethod::EXT_IMAGE.bits()
                    || *screencap_method
                        == maa_framework::common::LinuxScreencapMethod::WESTON.bits()
                {
                    require_controller_version(semver::Version::new(6, 0, 0))?;
                }
                let mut pw_fd = *pw_socket_fd;
                let mut pw_node = *pw_node_id;

                // Portal 截图：在后端打开 ScreenCast 门户，FD 不离开后端进程
                if *screencap_method == maa_framework::common::LinuxScreencapMethod::PIPEWIRE.bits()
                    && pipewire_source.as_deref() == Some("Portal")
                {
                    let token = {
                        let guard = state_arc
                            .portal_restore_token
                            .lock()
                            .map_err(|e| e.to_string())?;
                        guard.clone()
                    };

                    let helper =
                        maa_framework::toolkit::PortalHelper::new().map_err(|e| e.to_string())?;

                    if let Some(t) = token.as_deref() {
                        if !t.is_empty() {
                            helper.set_restore_token(t).map_err(|e| e.to_string())?;
                        }
                    }
                    helper.set_persist(true);
                    helper.open_stream().map_err(|e| e.to_string())?;

                    pw_fd = Some(helper.get_pipewire_fd());
                    pw_node = Some(helper.get_pipewire_node_id());

                    let new_token = helper.get_restore_token();
                    if !new_token.is_empty() {
                        if let Ok(mut guard) = state_arc.portal_restore_token.lock() {
                            *guard = Some(new_token);
                        }
                    }
                }

                let linux_config = build_linux_controller_config(
                    *screencap_method,
                    *input_method,
                    wlr_socket_path.as_deref(),
                    weston_socket_path.as_deref(),
                    pw_fd,
                    pw_node,
                    uinput_path.as_deref(),
                    *uinput_screen_width,
                    *uinput_screen_height,
                    eis_socket_path.as_deref(),
                    *use_win32_vk_code,
                );
                Controller::new_linux(&linux_config).map_err(|e| e.to_string())?
            }
        };

        // 共享控制器的事件通知所有当前持有者；每个订阅者保留自己的实例来源。
        let subscribers = Arc::new(super::types::ControllerEventSubscribers::default());
        let sink_subscribers = Arc::clone(&subscribers);
        controller
            .add_sink(move |msg, detail| {
                sink_subscribers.emit(msg, detail);
            })
            .map_err(|e| e.to_string())?;

        config.display_options().apply(&controller)?;

        if is_child_session {
            if !request.is_active() {
                return Err("CONTROLLER_CONNECTION_SUPERSEDED".into());
            }
            // Keep ownership local until the native handshake finishes. A failed attempt
            // must drop the Provider before the next attempt acquires the session gate.
            subscribers.subscribe(&instance_id, on_event.clone());
            let conn_id = controller.post_connection().map_err(|e| e.to_string())?;
            // The transport itself bounds its connect exchange to five seconds.
            // Poll the native job so instance closure can cancel this wait as well.
            // Toolkit's earlier modal sign-in has no cancellation handle until StartProvider returns.
            let status =
                wait_for_win32_child_connection(&request, Duration::from_secs(10), || {
                    controller.status(conn_id)
                })?;
            if status == MaaStatus::SUCCEEDED {
                update_instance_controller(
                    &state_arc,
                    &instance_id,
                    controller,
                    config,
                    subscribers,
                    &request,
                    on_event,
                )?;
            }
            return Ok(conn_id);
        }

        // Install the subscription before posting, so fast callbacks cannot be lost.
        update_instance_controller(
            &state_arc,
            &instance_id,
            controller.clone(),
            config.clone(),
            Arc::clone(&subscribers),
            &request,
            on_event,
        )?;
        #[cfg(target_os = "android")]
        if let Some((_, backend)) = native_config {
            if let Ok(mut instances) = state_arc.instances.lock() {
                if let Some(instance) = instances.get_mut(&instance_id) {
                    if matches!(
                        instance.controller_config,
                        Some(ControllerConfig::AndroidNative { .. })
                    ) {
                        instance.android_native_backend = backend;
                    }
                }
            }
        }
        let conn_id = controller.post_connection().map_err(|e| e.to_string())?;
        if poolable {
            publish_controller_connection(
                &state_arc,
                &instance_id,
                &request,
                config,
                controller,
                subscribers,
                conn_id,
            )?;
        }

        Ok(conn_id)
    })
    .await
    .map_err(|e| e.to_string())
    .and_then(|result| result);
    if result.is_err() {
        if let Ok(mut instances) = cleanup_state.instances.lock() {
            if let Some(instance) = instances.get_mut(&cleanup_instance_id) {
                if instance.controller_request.is_current(&cleanup_request) {
                    cleanup_request.cancel();
                    if let Some(subscribers) = instance.controller_subscribers.take() {
                        subscribers.unsubscribe(&cleanup_instance_id);
                    }
                    instance.cached_png_frame.clear();
                }
            }
        }
    }
    result
}

#[cfg(test)]
mod tests {
    use super::{
        begin_controller_connection, destroy_instance, macos_maafw_version_supported,
        macos_system_version_supported, macos_window_id,
    };
    use crate::commands::types::{
        ControllerConfig, ControllerEventSubscribers, InstanceRuntime, MaaState,
    };
    use std::sync::{
        atomic::{AtomicUsize, Ordering},
        Arc,
    };

    #[test]
    fn ensure_instance_exists_is_idempotent_on_cold_empty_state() {
        let state = MaaState::default();
        assert!(state.instances.lock().unwrap().is_empty());

        super::ensure_instance_exists(&state, "default").unwrap();
        assert!(state.instances.lock().unwrap().contains_key("default"));

        // Mutate existing instance state and verify a second call does not overwrite it.
        state
            .instances
            .lock()
            .unwrap()
            .get_mut("default")
            .unwrap()
            .controller_config = Some(ControllerConfig::AndroidNative {
            capture_session: 7,
            display_short_side: None,
        });

        super::ensure_instance_exists(&state, "default").unwrap();
        assert_eq!(
            state
                .instances
                .lock()
                .unwrap()
                .get("default")
                .unwrap()
                .controller_config,
            Some(ControllerConfig::AndroidNative {
                capture_session: 7,
                display_short_side: None,
            })
        );
    }

    #[test]
    fn new_controller_request_unsubscribes_and_cancels_previous_request() {
        let state = MaaState::default();
        state
            .instances
            .lock()
            .unwrap()
            .insert("same-id".into(), InstanceRuntime::default());
        let first = begin_controller_connection(&state, "same-id").unwrap();
        let subscribers = Arc::new(ControllerEventSubscribers::default());
        let calls = Arc::new(AtomicUsize::new(0));
        let callback_calls = calls.clone();
        subscribers.subscribe(
            "same-id",
            Arc::new(move |_, _| {
                callback_calls.fetch_add(1, Ordering::SeqCst);
            }),
        );
        state
            .instances
            .lock()
            .unwrap()
            .get_mut("same-id")
            .unwrap()
            .controller_subscribers = Some(subscribers.clone());
        let latest = begin_controller_connection(&state, "same-id").unwrap();
        subscribers.emit("Controller.Action.Succeeded", "{}");
        assert_eq!(calls.load(Ordering::SeqCst), 0);
        assert!(!first.is_active());
        assert!(latest.is_active());
    }

    #[test]
    fn invalid_window_filters_do_not_fall_back_to_all_windows() {
        assert!(super::compile_window_filter(None).unwrap().is_none());
        assert!(super::compile_window_filter(Some("[")).is_err());
        let filter = super::compile_window_filter(Some("^Endfield$"))
            .unwrap()
            .unwrap();
        assert!(filter.is_match("Endfield"));
        assert!(!filter.is_match("Other"));
    }

    #[test]
    fn win32_child_handshake_reports_completion_timeout_and_cancellation() {
        use super::{wait_for_win32_child_connection, CallbackGuard, Duration, MaaStatus};
        let request = CallbackGuard::default();
        assert_eq!(
            wait_for_win32_child_connection(&request, Duration::ZERO, || MaaStatus::FAILED),
            Ok(MaaStatus::FAILED)
        );
        assert_eq!(
            wait_for_win32_child_connection(&request, Duration::ZERO, || MaaStatus::RUNNING),
            Err("WIN32_CHILD_SESSION_CONNECT_TIMEOUT".into())
        );
        request.cancel();
        assert_eq!(
            wait_for_win32_child_connection(&request, Duration::ZERO, || panic!(
                "cancelled request must not poll the controller"
            )),
            Err("CONTROLLER_CONNECTION_SUPERSEDED".into())
        );
    }

    #[test]
    fn controller_requests_require_native_targets() {
        let win32 = |handle: u64| {
            serde_json::from_value::<ControllerConfig>(serde_json::json!({
                "type": "Win32", "handle": handle, "screencap_method": 1,
                "mouse_method": 1, "keyboard_method": 1
            }))
        };
        assert!(win32(42).is_ok());
        assert!(win32(0).is_err());
        for kind in ["Win32ChildSession", "HarmonyOS"] {
            assert!(
                serde_json::from_value::<ControllerConfig>(serde_json::json!({
                    "type": kind
                }))
                .is_err()
            );
        }
    }

    #[test]
    fn harmonyos_reuse_requires_a_matching_pi_declaration() {
        let project = crate::commands::AppConfigState::default();
        let config = serde_json::from_value(serde_json::json!({
            "type": "HarmonyOS", "name": "phone", "hdc_path": "hdc", "hdc_serial": "serial"
        }))
        .unwrap();
        for kind in ["HarmonyOS", "Adb"] {
            *project.project_interface.lock().unwrap() = Some(serde_json::json!({
                "controller": [{"name": "phone", "type": kind}]
            }));
            let allowed = super::can_pool_controller(&project, &config);
            if kind == "HarmonyOS" {
                assert_eq!(allowed, Ok(true));
            } else {
                assert_eq!(allowed, Err("PI_CONTROLLER_NOT_DECLARED".into()));
            }
        }
    }

    #[test]
    fn shutdown_releases_browser_and_child_sessions() {
        let state = MaaState::default();
        for kind in ["Browser", "Win32ChildSession", "HarmonyOS"] {
            let config = serde_json::from_value(serde_json::json!({
                "type": kind, "name": kind, "target_id": "", "hdc_path": "hdc", "hdc_serial": "serial"
            })).unwrap();
            state
                .instances
                .lock()
                .unwrap()
                .entry(kind.into())
                .or_default()
                .controller_config = Some(config);
        }
        super::close_controller_sessions(&state);
        let instances = state.instances.lock().unwrap();
        assert_eq!(instances.len(), 1);
        assert!(instances.contains_key("HarmonyOS"));
    }

    #[test]
    fn destroyed_then_recreated_instance_rejects_old_request_and_callbacks() {
        let state = Arc::new(MaaState::default());
        state
            .instances
            .lock()
            .unwrap()
            .insert("same-id".into(), InstanceRuntime::default());
        let old_lifetime = state.instances.lock().unwrap()["same-id"]
            .callback_lifetime
            .clone();
        let old_completion = Arc::clone(&state.instances.lock().unwrap()["same-id"].run_completion);
        assert!(old_completion.begin());
        let old_request = begin_controller_connection(&state, "same-id").unwrap();
        destroy_instance(&state, "same-id").unwrap();
        state
            .instances
            .lock()
            .unwrap()
            .insert("same-id".into(), InstanceRuntime::default());
        let instances = state.instances.lock().unwrap();
        let replacement = &instances["same-id"];
        assert!(!old_request.is_active());
        assert!(!old_lifetime.is_active());
        assert!(!replacement.controller_request.is_current(&old_request));
        assert!(!replacement.callback_lifetime.is_current(&old_lifetime));
        assert!(replacement.callback_lifetime.is_active());
        drop(instances);
        let notified = std::sync::atomic::AtomicBool::new(false);
        old_completion.finish_when_idle(|| false, || {}, || notified.store(true, Ordering::SeqCst));
        assert!(!notified.load(Ordering::SeqCst));
    }

    #[test]
    fn macos_system_version_requires_14() {
        assert_eq!(macos_system_version_supported("13.6.9"), Ok(false));
        assert_eq!(macos_system_version_supported("14.0"), Ok(true));
        assert_eq!(macos_system_version_supported("14.0.1"), Ok(true));
        assert_eq!(macos_system_version_supported("15.0"), Ok(true));
    }

    #[test]
    fn macos_system_version_reports_malformed_values() {
        assert!(macos_system_version_supported("14.invalid").is_err());
        assert!(macos_system_version_supported("14..1").is_err());
        assert!(macos_system_version_supported("unknown").is_err());
        assert!(macos_system_version_supported("").is_err());
    }

    #[test]
    fn macos_maafw_version_requires_first_supported_release() {
        assert!(!macos_maafw_version_supported("v5.10.0-beta.0"));
        assert!(macos_maafw_version_supported("v5.10.0-beta.1"));
        assert!(macos_maafw_version_supported("5.10.0"));
        assert!(!macos_maafw_version_supported("unknown"));
    }

    #[test]
    fn macos_window_id_accepts_u32_boundary() {
        assert_eq!(macos_window_id(u64::from(u32::MAX)), Ok(u32::MAX));
    }

    #[test]
    fn macos_window_id_rejects_values_above_u32_boundary() {
        assert!(macos_window_id(u64::from(u32::MAX) + 1).is_err());
        assert!(macos_window_id(u64::MAX).is_err());
    }

    #[test]
    fn maa_get_version_returns_err_without_panicking_before_library_load() {
        assert!(
            maa_framework::sys::loaded_library().is_none(),
            "test expects MaaFramework dynamic library not to be loaded yet"
        );
        assert_eq!(
            super::maa_get_version(),
            Err("MaaFramework library not loaded".to_string())
        );
    }

    #[test]
    fn desktop_ocr_provider_parsing_defaults_to_cpu_and_handles_overrides() {
        use super::{parse_desktop_ocr_provider, DesktopOcrProvider};

        assert_eq!(parse_desktop_ocr_provider(None), DesktopOcrProvider::Cpu);
        assert_eq!(parse_desktop_ocr_provider(Some("")), DesktopOcrProvider::Cpu);
        assert_eq!(
            parse_desktop_ocr_provider(Some("   ")),
            DesktopOcrProvider::Cpu
        );
        assert_eq!(
            parse_desktop_ocr_provider(Some("cpu")),
            DesktopOcrProvider::Cpu
        );
        assert_eq!(
            parse_desktop_ocr_provider(Some("CPU")),
            DesktopOcrProvider::Cpu
        );
        assert_eq!(
            parse_desktop_ocr_provider(Some("auto")),
            DesktopOcrProvider::Auto
        );
        assert_eq!(
            parse_desktop_ocr_provider(Some(" Auto ")),
            DesktopOcrProvider::Auto
        );
        assert_eq!(
            parse_desktop_ocr_provider(Some("directml")),
            DesktopOcrProvider::DirectMl
        );
        assert_eq!(
            parse_desktop_ocr_provider(Some("DirectML")),
            DesktopOcrProvider::DirectMl
        );
        assert_eq!(
            parse_desktop_ocr_provider(Some("dml")),
            DesktopOcrProvider::DirectMl
        );
        assert_eq!(
            parse_desktop_ocr_provider(Some("unknown_provider")),
            DesktopOcrProvider::Cpu
        );
    }

    #[test]
    fn cached_png_slot_hits_on_unchanged_frame_misses_on_change_and_clears_on_destroy() {
        use crate::commands::types::CachedPngSlot;

        let slot = CachedPngSlot::default();
        let encode_calls = AtomicUsize::new(0);
        let mut frame = vec![0x11u8; 4 * 3 * 3]; // 4x3 CV_8UC3 (type 16)

        // First call encodes and caches.
        let png1 = slot
            .get_or_encode_with(Some((4, 3, 3, 16, &frame)), || {
                let n = encode_calls.fetch_add(1, Ordering::SeqCst) + 1;
                Ok(vec![0x89, b'P', b'N', b'G', n as u8])
            })
            .unwrap();
        assert_eq!(png1, vec![0x89, b'P', b'N', b'G', 1]);
        assert_eq!(encode_calls.load(Ordering::SeqCst), 1);
        assert!(slot.is_populated());

        // Second call with identical raw pixels hits cache without invoking encoder.
        let png2 = slot
            .get_or_encode_with(Some((4, 3, 3, 16, &frame)), || {
                encode_calls.fetch_add(1, Ordering::SeqCst);
                Ok(vec![0x89, b'P', b'N', b'G', 99])
            })
            .unwrap();
        assert_eq!(png2, png1);
        assert_eq!(encode_calls.load(Ordering::SeqCst), 1);

        // Mutating a single byte invalidates fingerprint and triggers re-encode (replacing the single slot).
        frame[17] ^= 0x01;
        let png3 = slot
            .get_or_encode_with(Some((4, 3, 3, 16, &frame)), || {
                let n = encode_calls.fetch_add(1, Ordering::SeqCst) + 1;
                Ok(vec![0x89, b'P', b'N', b'G', n as u8])
            })
            .unwrap();
        assert_eq!(png3, vec![0x89, b'P', b'N', b'G', 2]);
        assert_eq!(encode_calls.load(Ordering::SeqCst), 2);

        // Changing dimensions/type with same bytes also triggers a miss.
        let png4 = slot
            .get_or_encode_with(Some((3, 4, 3, 16, &frame)), || {
                let n = encode_calls.fetch_add(1, Ordering::SeqCst) + 1;
                Ok(vec![0x89, b'P', b'N', b'G', n as u8])
            })
            .unwrap();
        assert_eq!(png4, vec![0x89, b'P', b'N', b'G', 3]);
        assert_eq!(encode_calls.load(Ordering::SeqCst), 3);

        // Raw buffer unavailable falls back cleanly to encoder and clears stale entry.
        let png5 = slot
            .get_or_encode_with(None, || {
                let n = encode_calls.fetch_add(1, Ordering::SeqCst) + 1;
                Ok(vec![0x89, b'P', b'N', b'G', n as u8])
            })
            .unwrap();
        assert_eq!(png5, vec![0x89, b'P', b'N', b'G', 4]);
        assert_eq!(encode_calls.load(Ordering::SeqCst), 4);
        assert!(!slot.is_populated());

        // Clearing via destroy_instance removes cached PNG for that instance.
        let state = MaaState::default();
        state
            .instances
            .lock()
            .unwrap()
            .insert("inst-png".into(), InstanceRuntime::default());
        let instance_slot = Arc::clone(&state.instances.lock().unwrap()["inst-png"].cached_png_frame);
        let _ = instance_slot
            .get_or_encode_with(Some((4, 3, 3, 16, &frame)), || Ok(vec![1, 2, 3]))
            .unwrap();
        assert!(instance_slot.is_populated());
        destroy_instance(&state, "inst-png").unwrap();
        assert!(!instance_slot.is_populated());
    }
}

/// 连接控制器（异步，通过回调通知完成状态）
/// 返回连接请求 ID，前端通过监听 maa-callback 事件获取完成状态
#[tauri::command]
pub async fn maa_connect_controller(
    app: tauri::AppHandle,
    app_config: State<'_, Arc<super::AppConfigState>>,
    state: State<'_, Arc<MaaState>>,
    instance_id: String,
    config: ControllerConfig,
) -> Result<i64, String> {
    info!(
        "maa_connect_controller called, instance_id: {}",
        instance_id
    );

    let app_clone = app.clone();
    let callback_instance_id = instance_id.clone();
    let result = connect_controller_impl(
        state.inner().clone(),
        app_config.inner().clone(),
        instance_id.clone(),
        config,
        Arc::new(move |msg, detail| emit_callback_event(&app, &callback_instance_id, msg, detail)),
    )
    .await;
    if result.is_ok() {
        super::utils::emit_state_changed(&app_clone, &instance_id, "connected");
    }
    result
}

/// 获取连接状态（通过 MaaControllerConnected API 查询）
#[tauri::command]
pub async fn maa_get_connection_status(
    app: tauri::AppHandle,
    state: State<'_, Arc<MaaState>>,
    instance_id: String,
) -> Result<ConnectionStatus, String> {
    #[cfg(target_os = "android")]
    {
        if let Err(error) = crate::fgaa_android_host::maybe_rebind_rotated_android_native(
            &app,
            state.inner(),
            &instance_id,
        )
        .await
        {
            debug!(
                "Android rotated native capture rebind deferred for {}: {}",
                instance_id, error
            );
        }
    }
    #[cfg(not(target_os = "android"))]
    let _ = app;

    let state = Arc::clone(state.inner());
    tokio::task::spawn_blocking(move || {
        let instances = state.instances.lock().map_err(|e| e.to_string())?;
        let instance = instances.get(&instance_id).ok_or("Instance not found")?;

        if instance.controller_connected() {
            Ok(ConnectionStatus::Connected)
        } else {
            instance.cached_png_frame.clear();
            Ok(ConnectionStatus::Disconnected)
        }
    })
    .await
    .map_err(|e| e.to_string())?
}

// ============================================================================
// 资源命令
// ============================================================================

/// 加载资源的内部实现（可从 Tauri 命令和 HTTP 处理器共享调用）
pub fn load_resource_impl(
    state: &MaaState,
    instance_id: &str,
    paths: &[String],
    on_event: Arc<dyn Fn(&str, &str) + Send + Sync + 'static>,
    app: Option<&tauri::AppHandle>,
) -> Result<Vec<i64>, String> {
    info!(
        "load_resource_impl called, instance: {}, paths: {:?}",
        instance_id, paths
    );

    let mut instances = state.instances.lock().map_err(|e| e.to_string())?;
    let instance = instances.get_mut(instance_id).ok_or("Instance not found")?;

    // 创建或获取资源
    if instance.resource.is_none() {
        let res = Resource::new().map_err(|e| e.to_string())?;
        configure_desktop_resource_ocr_provider(&res);

        // 注册回调
        let on_event_clone = on_event.clone();
        let lifetime = instance.callback_lifetime.clone();
        let suppress_reload_events = Arc::clone(&instance.suppress_resource_reload_events);
        res.add_sink(move |msg, detail| {
            if lifetime.is_active() {
                if suppress_reload_events.load(Ordering::Acquire)
                    && msg.starts_with("Resource.Loading.")
                {
                    return;
                }
                on_event_clone(msg, detail);
            }
        })
        .map_err(|e| e.to_string())?;

        // 注册 MXU Custom Actions
        if let Some(app_handle) = app {
            #[cfg(target_os = "android")]
            crate::fgaa_android_host::register(&res, app_handle, instance_id)?;
            if let Err(e) =
                crate::mxu_actions::register_all_mxu_actions(&res, app_handle, instance_id)
            {
                warn!("Failed to register MXU custom actions: {}", e);
            }
        }

        instance.resource = Some(res);
    }

    let resource = instance.resource.as_ref().unwrap();
    let mut res_ids = Vec::new();
    let mut posted_paths = Vec::new();
    let mut ocr_already_present = false;

    for path in paths {
        let normalized_path = normalize_path(path);
        if crate::automation_component::resource_dir_has_valid_ocr(&normalized_path) {
            ocr_already_present = true;
        }
        let normalized = normalized_path.to_string_lossy().to_string();
        match resource.post_bundle(&normalized) {
            Ok(job) => {
                info!("Posted resource bundle: {} -> id: {}", normalized, job.id);
                res_ids.push(job.id);
                if job.id != 0 {
                    posted_paths.push(normalized);
                }
            }
            Err(e) => {
                warn!("Failed to post resource bundle {}: {}", normalized, e);
            }
        }
    }

    if !ocr_already_present {
        let ocr_overlay = crate::automation_component::resolve_active_ocr_resource_dir().ok_or_else(
            || {
                let msg = crate::app_lang::current_app_lang().pick(
                    "AUTOMATION_COMPONENT_REQUIRED: 缺少已校验的中英文 OCR 模型组件，请先安装或修复自动化组件",
                    "AUTOMATION_COMPONENT_REQUIRED: 缺少已驗證的中英文 OCR 模型元件，請先安裝或修復自動化元件",
                    "AUTOMATION_COMPONENT_REQUIRED: Verified base OCR models are missing; install or repair the automation component first",
                    "AUTOMATION_COMPONENT_REQUIRED: 検証済みの基本 OCR モデルが不足しています。先に自動化コンポーネントをインストールまたは修復してください",
                    "AUTOMATION_COMPONENT_REQUIRED: 검증된 기본 OCR 모델이 없습니다. 먼저 자동화 구성 요소를 설치하거나 복구하세요",
                );
                msg.to_string()
            },
        )?;
        let ocr_str = ocr_overlay.to_string_lossy().to_string();
        let job = resource
            .post_bundle(&ocr_str)
            .map_err(|e| format!("Failed to load Automation Component OCR overlay ({ocr_str}): {e}"))?;
        info!(
            "Posted Automation Component OCR overlay bundle: {} -> id: {}",
            ocr_str, job.id
        );
        res_ids.push(job.id);
        if job.id != 0 {
            posted_paths.push(ocr_str);
        }
    }

    // Layer any installed optional regional OCR models (ja_jp, ko_kr, zh_tw, en_us) on top.
    if let Some(regional_overlay) = crate::automation_component::resolve_regional_ocr_overlay_dir() {
        let regional_str = regional_overlay.to_string_lossy().to_string();
        match resource.post_bundle(&regional_str) {
            Ok(job) => {
                info!(
                    "Posted regional OCR overlay bundle: {} -> id: {}",
                    regional_str, job.id
                );
                res_ids.push(job.id);
                if job.id != 0 {
                    posted_paths.push(regional_str);
                }
            }
            Err(e) => {
                warn!(
                    "Failed to post optional regional OCR overlay bundle {}: {}",
                    regional_str, e
                );
            }
        }
    }

    instance.record_loaded_resource_bundles(&posted_paths);

    Ok(res_ids)
}

/// 加载资源（异步，通过回调通知完成状态）
/// 返回资源加载请求 ID 列表，前端通过监听 maa-callback 事件获取完成状态
#[tauri::command]
pub fn maa_load_resource(
    app: tauri::AppHandle,
    state: State<Arc<MaaState>>,
    instance_id: String,
    paths: Vec<String>,
) -> Result<Vec<i64>, String> {
    ensure_maa_loaded()?;
    let res_ids = load_resource_impl(
        &state,
        &instance_id,
        &paths,
        Arc::new({
            let app = app.clone();
            let instance_id = instance_id.clone();
            move |msg, detail| emit_callback_event(&app, &instance_id, msg, detail)
        }),
        Some(&app),
    )?;

    super::utils::emit_state_changed(&app, &instance_id, "resource-loading");

    Ok(res_ids)
}

/// 检查资源是否已加载（通过 MaaResourceLoaded API 查询）
#[tauri::command]
pub fn maa_is_resource_loaded(
    state: State<Arc<MaaState>>,
    instance_id: String,
) -> Result<bool, String> {
    let instances = state.instances.lock().map_err(|e| e.to_string())?;
    let instance = instances.get(&instance_id).ok_or("Instance not found")?;

    Ok(instance.resource.as_ref().is_some_and(|r| r.loaded()))
}

/// 获取已加载资源的 hash 值（用于完整性校验）
#[tauri::command]
pub fn maa_get_resource_hash(
    state: State<Arc<MaaState>>,
    instance_id: String,
) -> Result<Option<String>, String> {
    let instances = state.instances.lock().map_err(|e| e.to_string())?;
    let instance = instances.get(&instance_id).ok_or("Instance not found")?;

    match instance.resource.as_ref() {
        Some(r) => match r.hash() {
            Ok(h) => Ok(Some(h)),
            Err(e) => {
                warn!("Failed to get resource hash for {}: {}", instance_id, e);
                Ok(None)
            }
        },
        None => Ok(None),
    }
}

/// 销毁资源（用于切换资源时重新创建）
#[tauri::command]
pub fn maa_destroy_resource(
    state: State<Arc<MaaState>>,
    instance_id: String,
) -> Result<(), String> {
    let mut instances = state.instances.lock().map_err(|e| e.to_string())?;
    let instance = instances
        .get_mut(&instance_id)
        .ok_or("Instance not found")?;

    // 销毁旧的资源
    instance.ensure_tasker_idle()?;
    instance.tasker = None;
    instance.needs_cache_clear = false;
    instance.needs_ocr_eviction = false;
    instance.resource = None;
    instance.loaded_resource_bundle_paths.clear();

    Ok(())
}

// ============================================================================
// 任务命令
// ============================================================================

/// Return only jobs accepted by the native queue.
pub(super) fn post_task_id(tasker: &Tasker, entry: &str, pipeline: &str) -> Result<i64, String> {
    // The Rust binding wraps MaaInvalidId in Ok(TaskJob). Such a job has no callback.
    let id = tasker
        .post_task(entry, pipeline)
        .map_err(|e| e.to_string())?
        .id;
    if id != 0 {
        return Ok(id);
    }
    if tasker.stopping() {
        Err("TASKER_STOPPING".into())
    } else {
        Err(maa_framework::MaaError::TaskFailed.to_string())
    }
}

/// 运行单个任务的内部实现（可从 Tauri 命令和 HTTP 处理器共享调用）
pub fn run_task_impl(
    app: &tauri::AppHandle,
    state: &Arc<MaaState>,
    instance_id: &str,
    entry: &str,
    pipeline_override: &str,
    selected_task_id: Option<&str>,
) -> Result<i64, String> {
    run_task_with_policy(
        app,
        state,
        instance_id,
        entry,
        pipeline_override,
        selected_task_id,
        false,
    )
}

/// An overlay click may only start an idle instance; the check and submission share the lock.
pub(crate) fn run_task_with_policy(
    app: &tauri::AppHandle,
    state: &Arc<MaaState>,
    instance_id: &str,
    entry: &str,
    pipeline_override: &str,
    selected_task_id: Option<&str>,
    require_idle: bool,
) -> Result<i64, String> {
    let (completion, resource_loaded) = {
        let instances = state.instances.lock().map_err(|e| e.to_string())?;
        let instance = instances.get(instance_id).ok_or("Instance not found")?;
        (
            Arc::clone(&instance.run_completion),
            instance.resource.as_ref().is_some_and(|r| r.loaded()),
        )
    };
    if !resource_loaded {
        // Issue #23: Auto lazy-load MAA Resource Bundle when an instance has connected
        // (e.g. cold-start Android overlay connect) without loading resources yet.
        super::maa_agent::auto_prewarm_resource_for_instance(app, state, instance_id, None)?;
    }
    loop {
        let start_permit =
            super::utils::acquire_task_start(state, app, instance_id, &completion, require_idle)?;

        let mut instances = state.instances.lock().map_err(|e| e.to_string())?;
        let instance = instances.get_mut(instance_id).ok_or("INSTANCE_REPLACED")?;
        if !Arc::ptr_eq(&instance.run_completion, &completion) {
            return Err("INSTANCE_REPLACED".to_string());
        }
        if instance.stop_in_progress || completion.submission_cancelled() {
            return Err("TASKER_STOPPING".to_string());
        }
        if instance.has_abandoned_queue() {
            let finishing = instance.begin_stop();
            drop(instances);
            drop(start_permit);
            if let Some((tasker, finishing)) = finishing {
                super::utils::schedule_run_completion(state, app, instance_id, tasker, finishing);
            }
            continue;
        }
        if require_idle {
            instance.ensure_tasker_idle()?;
        }
        instance.validate_native_capture()?;

        let resource = instance.resource.as_ref().ok_or("Resource not loaded")?;
        let controller = instance
            .controller
            .as_ref()
            .ok_or("Controller not connected")?;

        // 创建或获取 tasker
        let needs_new_tasker = match instance.tasker.as_ref() {
            None => true,
            Some(t) => !t.inited(),
        };
        if needs_new_tasker {
            if instance.tasker.is_some() {
                instance.ensure_tasker_idle()?;
                warn!(
                    "[run_task] Existing tasker is not initialized, discarding and rebuilding..."
                );
                instance.tasker = None;
                instance.needs_cache_clear = false;
            }

            let tasker = Tasker::new().map_err(|e| e.to_string())?;

            let app_for_sink = app.clone();
            let maa_state_for_sink = Arc::clone(state);
            let instance_id_for_sink = instance_id.to_string();
            let lifetime = instance.callback_lifetime.clone();
            tasker
                .add_sink(move |msg, detail| {
                    dispatch_task_callback(
                        &maa_state_for_sink,
                        &app_for_sink,
                        &instance_id_for_sink,
                        &lifetime,
                        msg,
                        detail,
                    );
                })
                .map_err(|e| e.to_string())?;

            let app_for_context_sink = app.clone();
            let instance_id_for_context_sink = instance_id.to_string();
            let lifetime = instance.callback_lifetime.clone();
            tasker
                .add_context_sink(move |msg, detail| {
                    if !lifetime.is_active() {
                        return;
                    }
                    // 遥测：把失败节点挂到任务 Span 下，形成失败链路
                    super::telemetry::on_node_event(&instance_id_for_context_sink, msg, detail);
                    super::focus::emit_context(
                        &app_for_context_sink,
                        &instance_id_for_context_sink,
                        msg,
                        detail,
                        &lifetime,
                    );
                })
                .map_err(|e| e.to_string())?;

            tasker
                .bind(resource, controller)
                .map_err(|e| e.to_string())?;

            instance.tasker = Some(tasker);
        }

        let tasker = instance.tasker.as_ref().unwrap();

        if !tasker.inited() {
            return Err("Tasker not initialized even after rebuild".to_string());
        }

        let task_id = post_task_id(tasker, entry, pipeline_override)?;

        // An idle overlay launch is a new standalone run, not a continuation of
        // the previous queue's failures, cancellations or saved-row mappings.
        if require_idle {
            let previous = std::mem::take(&mut instance.task_run_state);
            instance.task_run_state.fgaa_cancelled_ids = previous.fgaa_cancelled_ids;
            instance.task_run_state.user_cancelled_ids = previous.user_cancelled_ids;
            instance.task_run_state.trim_cancelled_ids();
            instance.task_ids.clear();
            instance.task_entries.clear();
        }
        instance.record_task_submitted(task_id, entry);
        if !instance.task_ids.contains(&task_id) {
            instance.task_ids.push(task_id);
        }

        let task_run_state = &mut instance.task_run_state;
        if !task_run_state.pending_task_ids.contains(&task_id) {
            task_run_state.pending_task_ids.push(task_id);
        }
        task_run_state.overall_status = Some("Running".to_string());
        if let Some(selected_task_id) = selected_task_id {
            task_run_state
                .mappings
                .insert(task_id, selected_task_id.to_string());
            task_run_state
                .statuses
                .insert(selected_task_id.to_string(), "pending".to_string());
        }

        let observer = completion.begin_idle_observer();
        drop(instances);
        if let Some(generation) = observer {
            super::utils::schedule_idle_observer(
                state,
                app,
                instance_id,
                Arc::clone(&completion),
                generation,
            );
        }

        return Ok(task_id);
    }
}

/// 运行单个任务
/// 返回任务 ID，前端通过监听 maa-callback 事件获取完成状态
#[tauri::command]
pub async fn maa_run_task(
    app: tauri::AppHandle,
    state: State<'_, Arc<MaaState>>,
    instance_id: String,
    entry: String,
    pipeline_override: String,
    selected_task_id: Option<String>,
) -> Result<i64, String> {
    ensure_maa_loaded()?;
    info!("maa_run_task called, entry: {}", entry);
    #[cfg(target_os = "android")]
    {
        if let Err(error) = crate::fgaa_android_host::maybe_rebind_rotated_android_native(
            &app,
            state.inner(),
            &instance_id,
        )
        .await
        {
            debug!(
                "Android rotated native capture rebind before run_task deferred for {}: {}",
                instance_id, error
            );
        }
    }
    let state = Arc::clone(state.inner());
    let app_clone = app.clone();
    let emit_instance_id = instance_id.clone();
    let result = tokio::task::spawn_blocking(move || {
        run_task_impl(
            &app,
            &state,
            &instance_id,
            &entry,
            &pipeline_override,
            selected_task_id.as_deref(),
        )
    })
    .await
    .map_err(|e| e.to_string())?;
    if result.is_ok() {
        super::utils::emit_state_changed(&app_clone, &emit_instance_id, "task-started");
    }
    result
}

/// 获取任务状态
#[tauri::command]
pub fn maa_get_task_status(
    state: State<Arc<MaaState>>,
    instance_id: String,
    task_id: i64,
) -> Result<TaskStatus, String> {
    let instances = state.instances.lock().map_err(|e| e.to_string())?;
    let instance = instances.get(&instance_id).ok_or("Instance not found")?;
    instance.resolve_task_status_with(task_id, || {
        let tasker = instance.tasker.as_ref().ok_or("Tasker not created")?;
        let detail = tasker
            .get_task_detail(task_id)
            .map_err(|e| e.to_string())?;
        Ok(detail.as_ref().map(NativeTaskSnapshot::from_detail))
    })
}

/// 停止任务的内部实现（可从 Tauri 命令、外部 Agent cancel-run 与 HTTP 处理器共享调用）。
/// `is_local_emergency`: 本地 UI 紧急停止时传 `true`（触发 T14 `local_emergency_stop`）；
/// 外部 Agent `cancel-run` 已在 `arbiter.admit_external_control` 完成仲裁与 epoch 递增，传 `false` 避免双重递增。
pub fn stop_task_internal(
    app: &tauri::AppHandle,
    state: &Arc<MaaState>,
    instance_id: &str,
    is_local_emergency: bool,
) -> Result<(), String> {
    // P4-7 T14: unconditional local emergency stop revokes external agent leases
    // BEFORE acquiring the Maa instances lock or posting framework stop (<100ms).
    if is_local_emergency {
        if let Some(rt) = crate::agent_console::shared_runtime() {
            let _ = rt.local_emergency_stop(instance_id);
        }
    }
    crate::fgaa_queue::clear_stop_queue_after_battle(instance_id);

    let completion = {
        let mut instances = state.instances.lock().map_err(|e| e.to_string())?;
        let instance = instances.get_mut(instance_id).ok_or("Instance not found")?;
        instance.fence_native_input();
        // Serialize focus reopening and cancellation with queue admission. Always
        // release a modal waiter before posting the framework stop operation.
        super::focus::cancel_instance(instance_id);
        let submitting = instance.run_completion.cancel_submission();
        let tasker = instance.tasker.as_ref();
        let running = tasker.is_some_and(|tasker| tasker.running());

        // Cleanup counts as running for UI queries, but must not post a new
        // framework stop job once its Tasker is idle.
        if !running && !submitting {
            if tasker.is_none() {
                return Err("Tasker not created".to_string());
            }
            return Ok(());
        }

        if instance.stop_in_progress {
            let elapsed = instance
                .stop_started_at
                .map(|t| t.elapsed())
                .unwrap_or(Duration::from_secs(0));
            if elapsed < Duration::from_millis(500) {
                return Ok(());
            }
        }

        // Schedule cleanup even when all queued jobs are cancelled before they
        // start, since that path need not emit a Tasker.Task terminal callback.
        if running {
            tasker.unwrap().post_stop().map_err(|e| e.to_string())?;
        }
        let newly_cancelled = crate::task_cancellation::mark_requested_with_results(
            &mut instance.task_run_state,
            &instance.task_results,
        );
        for cancelled_id in newly_cancelled {
            instance.record_terminal_task(
                cancelled_id,
                TaskStatus::Stopped,
                None,
                Some("user_stop"),
                None,
            );
        }
        instance.begin_stop()
    };

    // Telemetry and Agent cleanup run after the submission permit is released.
    if let Some((tasker, completion)) = completion {
        super::utils::schedule_run_completion(state, app, instance_id, tasker, completion);
    }
    Ok(())
}

/// 停止任务（默认本地紧急停止语义，保持既有调用方 T14 行为不变）
pub fn stop_task_impl(
    app: &tauri::AppHandle,
    state: &Arc<MaaState>,
    instance_id: &str,
) -> Result<(), String> {
    stop_task_internal(app, state, instance_id, true)
}

#[tauri::command]
pub fn maa_stop_task(
    app: tauri::AppHandle,
    state: State<Arc<MaaState>>,
    instance_id: String,
) -> Result<(), String> {
    let result = stop_task_impl(&app, &state, &instance_id);
    if result.is_ok() {
        super::utils::emit_state_changed(&app, &instance_id, "task-stopped");
    }
    result
}

/// 覆盖已提交任务的 Pipeline 配置（用于运行中修改尚未执行的任务选项）
/// 内部实现（可从 Tauri 命令和 HTTP 处理器共享调用）
pub fn override_pipeline_impl(
    state: &Arc<MaaState>,
    instance_id: &str,
    task_id: i64,
    pipeline_override: &str,
) -> Result<bool, String> {
    let instances = state.instances.lock().map_err(|e| e.to_string())?;
    let instance = instances.get(instance_id).ok_or("Instance not found")?;
    let tasker = instance.tasker.as_ref().ok_or("Tasker not created")?;

    tasker
        .override_pipeline(task_id, pipeline_override)
        .map_err(|e| e.to_string())
}

/// 覆盖已提交任务的 Pipeline 配置（用于运行中修改尚未执行的任务选项）
#[tauri::command]
pub fn maa_override_pipeline(
    state: State<Arc<MaaState>>,
    instance_id: String,
    task_id: i64,
    pipeline_override: String,
) -> Result<bool, String> {
    override_pipeline_impl(&state, &instance_id, task_id, &pipeline_override)
}

/// 检查是否正在运行
#[tauri::command]
pub fn maa_is_running(state: State<Arc<MaaState>>, instance_id: String) -> Result<bool, String> {
    let instances = state.instances.lock().map_err(|e| e.to_string())?;
    let instance = instances.get(&instance_id).ok_or("Instance not found")?;

    Ok(instance.is_running())
}

// ============================================================================
// 控制器输入命令
// ============================================================================

/// 发起点击请求（内部实现）
pub fn post_click_impl(state: &MaaState, instance_id: &str, x: i32, y: i32) -> Result<i64, String> {
    let instances = state.instances.lock().map_err(|e| e.to_string())?;
    let instance = instances.get(instance_id).ok_or("Instance not found")?;
    instance.validate_native_capture()?;
    let controller = instance
        .controller
        .as_ref()
        .ok_or("Controller not connected")?;
    controller.post_click(x, y).map_err(|e| e.to_string())
}

/// 发起点击请求
#[tauri::command]
pub async fn maa_post_click(
    app: tauri::AppHandle,
    state: State<'_, Arc<MaaState>>,
    instance_id: String,
    x: i32,
    y: i32,
) -> Result<i64, String> {
    #[cfg(target_os = "android")]
    {
        let _ = crate::fgaa_android_host::maybe_rebind_rotated_android_native(
            &app,
            state.inner(),
            &instance_id,
        )
        .await;
    }
    #[cfg(not(target_os = "android"))]
    let _ = app;
    let state = Arc::clone(state.inner());
    tokio::task::spawn_blocking(move || post_click_impl(&state, &instance_id, x, y))
        .await
        .map_err(|e| e.to_string())?
}

// ============================================================================
// 截图命令
// ============================================================================

/// 发起截图请求（内部实现）
pub fn post_screencap_impl(state: &MaaState, instance_id: &str) -> Result<i64, String> {
    let instances = state.instances.lock().map_err(|e| e.to_string())?;
    let instance = instances.get(instance_id).ok_or("Instance not found")?;
    instance.validate_native_capture()?;
    #[cfg(target_os = "android")]
    crate::fgaa_android_host::nudge_local_shizuku_preview(5_000);
    let controller = instance
        .controller
        .as_ref()
        .ok_or("Controller not connected")?;
    controller.post_screencap().map_err(|e| e.to_string())
}

/// 发起截图请求
#[tauri::command]
pub async fn maa_post_screencap(
    app: tauri::AppHandle,
    state: State<'_, Arc<MaaState>>,
    instance_id: String,
) -> Result<i64, String> {
    #[cfg(target_os = "android")]
    {
        let _ = crate::fgaa_android_host::maybe_rebind_rotated_android_native(
            &app,
            state.inner(),
            &instance_id,
        )
        .await;
    }
    #[cfg(not(target_os = "android"))]
    let _ = app;
    let state = Arc::clone(state.inner());
    tokio::task::spawn_blocking(move || post_screencap_impl(&state, &instance_id))
        .await
        .map_err(|e| e.to_string())?
}

fn encode_image_buffer_cached(
    buffer: &maa_framework::buffer::MaaImageBuffer,
    cache: &super::types::CachedPngSlot,
) -> Result<Vec<u8>, String> {
    let width = buffer.width();
    let height = buffer.height();
    let channels = buffer.channels();
    let image_type = buffer.image_type();
    // `MaaImageBuffer::raw_data()` uses byte length `width * height * channels`,
    // matching OpenCV 8-bit unsigned mats (`CV_8U`, depth bits == 0).
    let raw_frame = if width > 0 && height > 0 && channels > 0 && (image_type & 7) == 0 {
        buffer
            .raw_data()
            .map(|bytes| (width, height, channels, image_type, bytes))
    } else {
        None
    };
    cache.get_or_encode_with(raw_frame, || {
        buffer
            .to_vec()
            .ok_or_else(|| "Failed to convert image buffer".to_string())
    })
}

/// 获取缓存的截图（内部实现，直接返回 PNG 原始字节，避免不必要的 Base64 往返编码）
pub fn get_cached_image_png_bytes_impl(state: &MaaState, instance_id: &str) -> Result<Vec<u8>, String> {
    let (controller, is_android_native_connected, png_cache) = {
        let instances = state.instances.lock().map_err(|e| e.to_string())?;
        let instance = instances.get(instance_id).ok_or("Instance not found")?;
        instance.validate_native_capture()?;
        #[cfg(target_os = "android")]
        crate::fgaa_android_host::nudge_local_shizuku_preview(5_000);
        let controller = instance
            .controller
            .as_ref()
            .ok_or("Controller not connected")?
            .clone();
        let is_android_native_connected = matches!(
            instance.controller_config,
            Some(ControllerConfig::AndroidNative { .. })
        ) && controller.connected();
        let png_cache = Arc::clone(&instance.cached_png_frame);
        (controller, is_android_native_connected, png_cache)
    };

    let mut data = match controller.cached_image() {
        Ok(buffer) => encode_image_buffer_cached(&buffer, &png_cache)?,
        Err(e) if is_android_native_connected => {
            debug!("cached_image unavailable on connected AndroidNative controller, capturing fallback frame: {e}");
            png_cache.clear();
            Vec::new()
        }
        Err(e) => {
            png_cache.clear();
            return Err(e.to_string());
        }
    };

    if data.is_empty() && is_android_native_connected {
        if let Ok(cap_id) = controller.post_screencap() {
            let _ = controller.wait(cap_id);
        }
        let buffer = controller.cached_image().map_err(|e| {
            png_cache.clear();
            e.to_string()
        })?;
        data = encode_image_buffer_cached(&buffer, &png_cache)?;
    }

    if data.is_empty() {
        png_cache.clear();
        return Err("No image data available".to_string());
    }

    Ok(data)
}

/// 获取缓存的截图（兼容包装，返回 base64 编码的 PNG data URL）
#[allow(dead_code)]
pub fn get_cached_image_impl(state: &MaaState, instance_id: &str) -> Result<String, String> {
    let data = get_cached_image_png_bytes_impl(state, instance_id)?;
    use base64::{engine::general_purpose::STANDARD, Engine as _};
    let base64_str = STANDARD.encode(&data);
    Ok(format!("data:image/png;base64,{}", base64_str))
}

/// 获取缓存的截图（直接返回原始 PNG 二进制 `tauri::ipc::Response`，跳过 Base64/JSON 往返）
#[tauri::command]
pub async fn maa_get_cached_image(
    app: tauri::AppHandle,
    state: State<'_, Arc<MaaState>>,
    instance_id: String,
) -> Result<tauri::ipc::Response, String> {
    #[cfg(target_os = "android")]
    {
        let _ = crate::fgaa_android_host::maybe_rebind_rotated_android_native(
            &app,
            state.inner(),
            &instance_id,
        )
        .await;
    }
    #[cfg(not(target_os = "android"))]
    let _ = app;
    let state = Arc::clone(state.inner());
    let bytes = tokio::task::spawn_blocking(move || get_cached_image_png_bytes_impl(&state, &instance_id))
        .await
        .map_err(|e| e.to_string())??;
    Ok(tauri::ipc::Response::new(bytes))
}

/// 订阅实例的实时截图（后端统一驱动截图循环）
///
/// 多个客户端可同时订阅同一实例，后端按最快订阅者的帧率驱动唯一一份截图循环。
/// 前端通过 `maa_get_cached_image` 获取最新缓存截图，无需自行调用 `maa_post_screencap`。
///
/// 必须为 async command：确保在 tokio 上下文中运行，以便获取 Handle 用于 spawn 截图循环。
#[tauri::command]
pub async fn maa_screenshot_subscribe(
    state: State<'_, Arc<MaaState>>,
    instance_id: String,
    subscriber_id: String,
    interval_ms: u64,
) -> Result<(), String> {
    let handle = tokio::runtime::Handle::current();
    state.screenshot_service.subscribe(
        state.inner().clone(),
        instance_id,
        subscriber_id,
        interval_ms,
        false, // Local WebView may be suspended; explicit unsubscribe owns its lifetime.
        handle,
    )
}

/// 取消实例的实时截图订阅
#[tauri::command]
pub async fn maa_screenshot_unsubscribe(
    state: State<'_, Arc<MaaState>>,
    instance_id: String,
    subscriber_id: String,
) -> Result<(), String> {
    state
        .screenshot_service
        .unsubscribe(&instance_id, &subscriber_id);
    Ok(())
}
