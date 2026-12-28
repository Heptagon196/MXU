pub mod agent_console;
pub mod app_lang;
pub mod atlas_cache;
pub mod automation_component;
pub mod avatar_vision_ota;
pub mod battle_bundle;
pub mod chaldea_account;
pub mod chaldea_data;
pub mod chaldea_teams;
pub mod commands;
pub mod early_log;
pub mod host_readiness;
pub mod models_dev_catalog;
pub mod navigation_ota;
pub mod navigation_packs;
pub mod pinned_downloader;
pub mod startup_metrics;
#[cfg(windows)]
pub mod elevation;
#[cfg(any(target_os = "android", test))]
mod fgaa_bundle;
mod fgaa_android_runtime;
#[cfg(target_os = "android")]
mod fgaa_android_host;
#[cfg(any(target_os = "android", test))]
mod fgaa_android_frames;
#[cfg(any(target_os = "android", test))]
mod fgaa_android_input;
mod fgaa_ai;
mod fgaa_ai_store;
mod fgaa_web_tools;
mod fgaa_display;
mod fgaa_overlay_launcher;
mod fgaa_overlay_options;
mod fgaa_output;
mod fgaa_queue;
mod task_cancellation;
mod fgaa_storage;
mod fgaa_stress_store;
mod fgaa_telemetry_store;
mod fgaa_skill_validation;
mod fgaa_recordings;
mod fgaa_battle_trace;
#[cfg(desktop)]
mod fgaa_data_location;
mod fgaa_support;
mod fgaa_export;
mod fgaa_document_storage;
mod mxu_actions;
pub mod screenshot_service;
#[cfg(windows)]
pub mod single_instance;
#[cfg(windows)]
mod sleep_inhibitor;
#[cfg(desktop)]
mod tray;
pub mod ugc;
pub mod voice_asr;
mod web_server;
pub mod webdav;
pub mod ws_broadcast;

use commands::{AppConfigState, MaaState};
use std::sync::{Arc, OnceLock};
use std::time::Instant;
use tauri::Manager;
use tauri_plugin_log::{RotationStrategy, Target, TargetKind, TimezoneStrategy};
use ws_broadcast::WsBroadcast;

/// Tauri 应用构建完成的时刻，用于统计主 WebView 创建耗时
static BUILD_DONE_AT: OnceLock<Instant> = OnceLock::new();

#[cfg(target_os = "android")]
static ANDROID_RUN_SERIALIZER: std::sync::Mutex<()> = std::sync::Mutex::new(());
#[cfg(target_os = "android")]
static ANDROID_LOGGER_ATTACHED: std::sync::atomic::AtomicBool =
    std::sync::atomic::AtomicBool::new(false);
#[cfg(target_os = "android")]
static ANDROID_WEB_SERVER_STARTED: std::sync::atomic::AtomicBool =
    std::sync::atomic::AtomicBool::new(false);
#[cfg(target_os = "android")]
static SHARED_MAA_STATE: OnceLock<Arc<MaaState>> = OnceLock::new();
#[cfg(target_os = "android")]
static SHARED_APP_CONFIG: OnceLock<Arc<AppConfigState>> = OnceLock::new();
#[cfg(target_os = "android")]
static SHARED_WS_BROADCAST: OnceLock<Arc<WsBroadcast>> = OnceLock::new();

#[cfg(target_os = "android")]
pub(crate) fn shared_maa_state() -> Option<Arc<MaaState>> {
    SHARED_MAA_STATE.get().cloned()
}

/// Decide whether Android `RunEvent::Exit` (triggered by `MainActivity.onDestroy()`) should keep
/// process-wide background runtime state intact instead of tearing down active sessions.
#[cfg_attr(not(target_os = "android"), allow(dead_code))]
fn should_preserve_android_background_on_exit(
    explicit_exit_code: Option<i32>,
    has_active_background_session: bool,
    intentional_webview_reclaim: bool,
) -> bool {
    explicit_exit_code.is_none() && (has_active_background_session || intentional_webview_reclaim)
}

#[cfg(target_os = "android")]
fn has_running_android_maa_task(state: &MaaState) -> bool {
    state
        .instances
        .lock()
        .map(|instances| {
            instances
                .values()
                .any(|runtime| runtime.tasker.as_ref().is_some_and(|tasker| tasker.running()))
        })
        .unwrap_or(false)
}

#[cfg_attr(mobile, tauri::mobile_entry_point)]
pub fn run() {
    // Install the single shared ring crypto provider before sentry/reqwest initialize TLS,
    // avoiding a second aws-lc-rs crypto stack in the binary.
    let _ = rustls::crypto::ring::default_provider().install_default();

    // Serialize Android Activity destroy -> recreate so the exiting tao thread always finishes
    // releasing its event loop before a recreated MainActivity starts a new Tauri run_return loop.
    #[cfg(target_os = "android")]
    let _android_run_guard = ANDROID_RUN_SERIALIZER
        .lock()
        .unwrap_or_else(|e| e.into_inner());
    // 日志目录：exe 目录/debug/logs（与前端日志同目录）
    #[cfg(desktop)]
    let logs_dir = commands::utils::get_logs_dir();

    // 确保日志目录存在
    #[cfg(desktop)]
    let _ = std::fs::create_dir_all(&logs_dir);

    let startup_gen = startup_metrics::begin_startup_generation();
    #[cfg(target_os = "android")]
    host_readiness::begin_generation(startup_gen, SHARED_MAA_STATE.get().is_some());
    #[cfg(not(target_os = "android"))]
    host_readiness::begin_generation(startup_gen, false);
    early_log::info("mxu_lib", "[startup] 开始构建 Tauri 应用");
    let build_start = Instant::now();

    let builder = tauri::Builder::default();
    #[cfg(target_os = "android")]
    let builder = builder.plugin(fgaa_display::init()).plugin(fgaa_android_runtime::init()).plugin(fgaa_export::init()).plugin(fgaa_document_storage::init());
    #[cfg(desktop)]
    let builder = builder
        .plugin(tauri_plugin_global_shortcut::Builder::new().build())
        .plugin(tauri_plugin_autostart::init(
            tauri_plugin_autostart::MacosLauncher::LaunchAgent,
            Some(vec!["--autostart".into()]),
        ));

    let app = builder
        .plugin(tauri_plugin_opener::init())
        .plugin(tauri_plugin_fs::init())
        .plugin(tauri_plugin_dialog::init())
        .plugin(tauri_plugin_http::init())
        .plugin(tauri_plugin_process::init())
        .plugin(tauri_plugin_notification::init())
        .plugin({
            let log_builder = tauri_plugin_log::Builder::new()
                // 默认约 40KB + KeepOne 会整文件删除，不便排查；改为单文件更大且保留多份轮转档
                .max_file_size(1 * 1024 * 1024)
                .rotation_strategy(RotationStrategy::KeepSome(8))
                .targets({
                    #[allow(unused_mut)]
                    #[cfg(desktop)]
                    let mut targets = vec![Target::new(TargetKind::Folder {
                        path: logs_dir,
                        file_name: Some("mxu-tauri".into()),
                    })];
                    #[cfg(mobile)]
                    let mut targets = vec![Target::new(TargetKind::LogDir {
                        file_name: Some("mxu-tauri".into()),
                    })];
                    // debug 构建额外输出到标准流便于开发调试
                    #[cfg(debug_assertions)]
                    targets.push(Target::new(TargetKind::Stdout));
                    targets
                })
                .timezone_strategy(TimezoneStrategy::UseLocal)
                .level(log::LevelFilter::Debug)
                .format(|out, message, record| {
                    out.finish(format_args!("[{}][{}][{}] {}",
                        chrono::Local::now().format("%Y-%m-%d %H:%M:%S"),
                        record.level(), record.target(), commands::log_secrets::redact(&message.to_string())));
                });
            #[cfg(target_os = "android")]
            let log_builder = if ANDROID_LOGGER_ATTACHED.swap(true, std::sync::atomic::Ordering::SeqCst) {
                log_builder.skip_logger()
            } else {
                log_builder
            };
            log_builder.build()
        })
        .register_uri_scheme_protocol("fgaa-res", |_ctx, request| {
            let raw_path = request.uri().path();
            let trimmed = raw_path.trim_start_matches('/');
            if let Some(rest) = trimmed.strip_prefix("materials/") {
                if let Some(id) = rest.strip_suffix(".png") {
                    match fgaa_support::read_bundled_material_png(id) {
                        Ok(bytes) => {
                            return tauri::http::Response::builder()
                                .status(200)
                                .header("Content-Type", "image/png")
                                .header("Cache-Control", "public, max-age=31536000, immutable")
                                .header("Access-Control-Allow-Origin", "*")
                                .body(bytes)
                                .unwrap_or_else(|_| tauri::http::Response::new(Vec::new()));
                        }
                        Err(_) => {
                            return tauri::http::Response::builder()
                                .status(404)
                                .header("Access-Control-Allow-Origin", "*")
                                .body(Vec::new())
                                .unwrap_or_else(|_| tauri::http::Response::new(Vec::new()));
                        }
                    }
                }
            }
            tauri::http::Response::builder()
                .status(404)
                .header("Access-Control-Allow-Origin", "*")
                .body(Vec::new())
                .unwrap_or_else(|_| tauri::http::Response::new(Vec::new()))
        })
        .setup(|app| {
            let setup_start = Instant::now();
            #[cfg(mobile)]
            {
                let mobile_paths_start = Instant::now();
                if let Err(err) = commands::utils::init_mobile_paths(app.handle()) {
                    host_readiness::mark_paths_error(Some(app.handle()), err.clone());
                    return Err(err.into());
                }
                let data_dir = commands::utils::get_app_data_dir()
                    .ok()
                    .map(|p| p.to_string_lossy().to_string());
                host_readiness::mark_paths_ready(Some(app.handle()), data_dir);
                startup_metrics::record_span(
                    "mobile_paths_done",
                    mobile_paths_start.elapsed().as_millis() as u64,
                    None,
                );
            }
            #[cfg(not(mobile))]
            {
                let data_dir = commands::utils::get_app_data_dir()
                    .ok()
                    .map(|p| p.to_string_lossy().to_string());
                host_readiness::mark_paths_ready(Some(app.handle()), data_dir);
            }
            // Tauri 可能在 WebView 创建失败后仍注册逻辑窗口并执行 setup。
            // 此时 HWND 不可用，必须先退出，避免留下托盘和后台服务。
            #[cfg(windows)]
            if app
                .get_webview_window("main")
                .and_then(|window| window.hwnd().ok())
                .is_none()
            {
                log::error!(
                    "Main WebView creation failed (pid={}); aborting startup before initializing backend services and tray",
                    std::process::id()
                );
                app.handle().exit(1);
                return Ok(());
            }

            // Paths are ready — immediately pre-warm native Rust Chaldea binary index + core
            // section in parallel with webview version lookup, interface/config loading, etc.
            chaldea_data::prewarm_async(app.handle().clone());

            let webview_ms = BUILD_DONE_AT
                .get()
                .map_or(0, |at| at.elapsed().as_millis()) as u64;
            let webview_ver = tauri::webview_version().unwrap_or_else(|e| format!("获取失败: {e}"));
            startup_metrics::record_span(
                "webview_created",
                webview_ms,
                Some(format!("version={webview_ver}")),
            );
            log::info!(
                "[startup] 主 WebView 已创建，耗时 {}ms，WebView2 运行时版本: {}",
                webview_ms,
                webview_ver
            );

            // 创建接收重复启动唤起消息的窗口
            #[cfg(windows)]
            single_instance::create_message_window(app.handle());

            // 创建或复用 MaaState / AppConfigState / WsBroadcast（Android Activity 重建时保留运行中状态）
            #[cfg(target_os = "android")]
            let (maa_state, app_config, ws_broadcast, first_process_init) = {
                let first = SHARED_MAA_STATE.get().is_none();
                let maa = SHARED_MAA_STATE
                    .get_or_init(|| Arc::new(MaaState::default()))
                    .clone();
                let cfg = SHARED_APP_CONFIG
                    .get_or_init(|| Arc::new(AppConfigState::default()))
                    .clone();
                let ws = SHARED_WS_BROADCAST
                    .get_or_init(|| Arc::new(WsBroadcast::new(256)))
                    .clone();
                fgaa_android_host::attach_app(app.handle());
                (maa, cfg, ws, first)
            };
            #[cfg(not(target_os = "android"))]
            let (maa_state, app_config, ws_broadcast, first_process_init) = (
                Arc::new(MaaState::default()),
                Arc::new(AppConfigState::default()),
                Arc::new(WsBroadcast::new(256)),
                true,
            );

            if first_process_init {
                #[cfg(target_os = "android")]
                {
                    let _ = commands::utils::init_android_native_heap_decay();
                }
                // 加载 interface.json（含 import 处理和翻译）
                let iface_start = Instant::now();
                match commands::utils::get_exe_directory() {
                    Ok(exe_dir) => {
                        app_config.load_interface(&exe_dir);
                        startup_metrics::record_span(
                            "interface_loaded",
                            iface_start.elapsed().as_millis() as u64,
                            None,
                        );

                        // 确定自启动计划任务名并迁移旧版自启动配置（依赖 interface 中的项目名）
                        // 在后台线程执行，避免 schtasks / 注册表检查阻塞 setup() 返回到 WebView
                        #[cfg(windows)]
                        {
                            let project_name = app_config.project_name.lock().unwrap().clone();
                            std::thread::spawn(move || {
                                commands::system::migrate_legacy_autostart(project_name.as_deref());
                            });
                        }
                    }
                    Err(e) => {
                        log::warn!("AppConfigState: could not get exe dir: {}", e);
                    }
                }

                // 加载配置文件
                let cfg_start = Instant::now();
                match commands::utils::get_app_data_dir() {
                    Ok(data_dir) => {
                        app_config.load_config(&data_dir);
                        startup_metrics::record_span(
                            "config_loaded",
                            cfg_start.elapsed().as_millis() as u64,
                            None,
                        );
                    }
                    Err(e) => {
                        log::warn!("AppConfigState: could not get data dir: {}", e);
                    }
                }

                // 在后台线程初始化遥测，避免 machine_id 探测 / SDK 初始化阻塞 setup() 返回到 WebView
                let telemetry_cfg = app_config.clone();
                std::thread::spawn(move || {
                    let telemetry_start = Instant::now();
                    commands::telemetry::init_at_startup(&telemetry_cfg);
                    startup_metrics::record_span(
                        "telemetry_init",
                        telemetry_start.elapsed().as_millis() as u64,
                        None,
                    );
                });
            }
            host_readiness::mark_config_ready(Some(app.handle()));

            // 先注册共享状态，再启动依赖这些状态的后台任务，避免启动竞态
            app.manage(ws_broadcast.clone());
            app.manage(app_config.clone());

            // 启动 HTTP Web 服务器（后台 tokio 任务，不阻塞 Tauri 启动；Android Activity 重建时仅启动一次）
            let should_start_web_server = {
                #[cfg(target_os = "android")]
                {
                    !ANDROID_WEB_SERVER_STARTED.swap(true, std::sync::atomic::Ordering::SeqCst)
                }
                #[cfg(not(target_os = "android"))]
                {
                    true
                }
            };
            if should_start_web_server {
                let maa_clone = maa_state.clone();
                let cfg_clone = app_config.clone();
                let ws_clone = ws_broadcast.clone();
                let app_handle = app.handle().clone();

                let settings = app_config
                    .config
                    .lock()
                    .unwrap();
                let settings_obj = settings.get("settings");

                let web_server_enabled = settings_obj
                    .and_then(|s| s.get("webServerEnabled"))
                    .and_then(|v| v.as_bool())
                    .unwrap_or(true);

                let allow_lan_access = settings_obj
                    .and_then(|s| s.get("allowLanAccess"))
                    .and_then(|v| v.as_bool())
                    .unwrap_or(false);

                let web_port = settings_obj
                    .and_then(|s| s.get("webServerPort"))
                    .and_then(|v| v.as_u64())
                    .and_then(|v| u16::try_from(v).ok())
                    .filter(|&p| p > 0)
                    .unwrap_or(web_server::DEFAULT_PORT);

                web_server::set_web_server_enabled(web_server_enabled);

                drop(settings);

                if web_server_enabled {
                    tauri::async_runtime::spawn(async move {
                        web_server::start_web_server(
                            cfg_clone,
                            maa_clone,
                            app_handle,
                            ws_clone,
                            web_port,
                            allow_lan_access,
                        )
                            .await;
                    });
                }
            }

            // Windows 下移除系统标题栏（使用自定义标题栏），并显式绑定大/小窗口图标
            // macOS/Linux 保留完整的原生标题栏
            #[cfg(target_os = "windows")]
            {
                if let Some(window) = app.get_webview_window("main") {
                    let _ = window.set_decorations(false);
                    commands::tray::apply_default_win32_window_icons(&window);
                }
            }

            // 启动时异步清理 cache/old 目录（安装目录旧文件与数据目录的更新包归档），
            // 不阻塞应用启动
            let mut old_dirs: Vec<_> = [
                commands::update::get_old_dir(),
                commands::update::get_data_old_dir(),
            ]
            .into_iter()
            .flatten()
            .filter(|dir| dir.exists())
            .collect();
            old_dirs.sort();
            old_dirs.dedup();
            if !old_dirs.is_empty() {
                std::thread::spawn(move || {
                    // 与全量更新互斥：更新期间安装目录 cache/old 中是回滚备份
                    let _guard = commands::update::OLD_DIR_LOCK
                        .lock()
                        .unwrap_or_else(|e| e.into_inner());
                    for old_dir in old_dirs {
                        let (deleted, failed) = commands::cleanup_dir_contents(&old_dir);
                        if deleted > 0 || failed > 0 {
                            if failed == 0 {
                                log::info!(
                                    "Cleaned up {}: {} items deleted",
                                    old_dir.display(),
                                    deleted
                                );
                            } else {
                                log::warn!(
                                    "Cleaned up {}: {} deleted, {} failed",
                                    old_dir.display(),
                                    deleted,
                                    failed
                                );
                            }
                        }
                    }
                });
            }

            // Batch 2: MaaFramework 延迟加载，移出同步 setup() 首屏路径。
            // 仅检查是否已加载（Android Activity 重建复用）或桌面目录是否存在，不阻塞首屏。
            let maa_already_loaded = maa_state.lib_dir.lock().unwrap().is_some();
            if maa_already_loaded {
                host_readiness::set_maa_state(Some(app.handle()), "ready", None);
                startup_metrics::record_span(
                    "setup_maa_autoload",
                    0,
                    Some("branch=already_loaded".into()),
                );
            } else {
                #[cfg(not(target_os = "android"))]
                {
                    let candidate_dir = automation_component::resolve_active_maafw_dir()
                        .or_else(|| commands::get_maafw_dir().ok());
                    match candidate_dir {
                        Some(maafw_dir) => {
                            #[cfg(windows)]
                            let dll_path = maafw_dir.join("MaaFramework.dll");
                            #[cfg(target_os = "macos")]
                            let dll_path = maafw_dir.join("libMaaFramework.dylib");
                            #[cfg(target_os = "linux")]
                            let dll_path = maafw_dir.join("libMaaFramework.so");

                            if dll_path.exists() {
                                host_readiness::set_maa_state(Some(app.handle()), "not_loaded", None);
                                startup_metrics::record_span(
                                    "setup_maa_autoload",
                                    0,
                                    Some("branch=deferred_lazy".into()),
                                );
                            } else {
                                let msg = format!("AUTOMATION_COMPONENT_REQUIRED: MaaFramework library not found: {}", dll_path.display());
                                log::warn!("{}", msg);
                                host_readiness::set_maa_state(Some(app.handle()), "missing", Some(msg));
                                startup_metrics::record_span(
                                    "setup_maa_autoload",
                                    0,
                                    Some("branch=deferred_missing".into()),
                                );
                            }
                        }
                        None => {
                            let msg = app_lang::current_app_lang()
                                .pick(
                                    "AUTOMATION_COMPONENT_REQUIRED: 尚未安装自动化组件（MaaFramework + OCR）",
                                    "AUTOMATION_COMPONENT_REQUIRED: 尚未安裝自動化元件（MaaFramework + OCR）",
                                    "AUTOMATION_COMPONENT_REQUIRED: Automation component (MaaFramework + OCR) is not installed",
                                    "AUTOMATION_COMPONENT_REQUIRED: 自動化コンポーネント（MaaFramework + OCR）が未インストールです",
                                    "AUTOMATION_COMPONENT_REQUIRED: 자동화 구성 요소(MaaFramework + OCR)가 설치되지 않았습니다",
                                )
                                .to_string();
                            host_readiness::set_maa_state(Some(app.handle()), "missing", Some(msg));
                            startup_metrics::record_span(
                                "setup_maa_autoload",
                                0,
                                Some("branch=deferred_missing".into()),
                            );
                        }
                    }
                }
                #[cfg(target_os = "android")]
                {
                    let has_component = automation_component::resolve_active_maafw_dir().is_some();
                    if has_component {
                        host_readiness::set_maa_state(Some(app.handle()), "not_loaded", None);
                    } else {
                        let msg = app_lang::current_app_lang()
                            .pick(
                                "AUTOMATION_COMPONENT_REQUIRED: 尚未安装自动化组件（MaaFramework + OCR）",
                                "AUTOMATION_COMPONENT_REQUIRED: 尚未安裝自動化元件（MaaFramework + OCR）",
                                "AUTOMATION_COMPONENT_REQUIRED: Automation component (MaaFramework + OCR) is not installed",
                                "AUTOMATION_COMPONENT_REQUIRED: 自動化コンポーネント（MaaFramework + OCR）が未インストールです",
                                "AUTOMATION_COMPONENT_REQUIRED: 자동화 구성 요소(MaaFramework + OCR)가 설치되지 않았습니다",
                            )
                            .to_string();
                        host_readiness::set_maa_state(
                            Some(app.handle()),
                            "missing",
                            Some(msg),
                        );
                    }
                    startup_metrics::record_span(
                        "setup_maa_autoload",
                        0,
                        Some(format!("branch=deferred_android component={has_component}")),
                    );
                }
            }

            // 任务运行期间阻止系统休眠与息屏
            #[cfg(windows)]
            sleep_inhibitor::spawn_monitor(maa_state.clone());

            // DLL 加载完成后再注册 maa_state（确保 lib_dir 已设置）
            app.manage(maa_state.clone());

            // 初始化 P4-7 局域网外部 Agent 控制台共享宿主运行时（OnceLock 跨 Android Activity 重建保活）
            let agent_storage_root = commands::utils::get_app_data_dir()
                .unwrap_or_else(|_| std::env::temp_dir().join("fgaa-agent-console"));
            let agent_runtime = agent_console::init_shared_runtime(agent_storage_root)
                .expect("failed to initialize AgentConsoleRuntime");
            let agent_host = agent_console::commands::AgentConsoleHostState::init_shared(
                agent_runtime.clone(),
            )
            .expect("failed to initialize AgentConsoleHostState");
            agent_host.attach_app(app.handle().clone());
            app.manage(agent_runtime.clone());
            app.manage(agent_host.clone());
            if agent_runtime.get_settings().enabled && !agent_runtime.is_listener_running() {
                let host_clone = agent_host.clone();
                let app_handle = app.handle().clone();
                let maa_clone = maa_state.clone();
                tauri::async_runtime::spawn(async move {
                    if let Err(err) = host_clone.start_or_restart(app_handle, maa_clone).await {
                        log::warn!("Agent Console auto-start failed: {err}");
                    }
                });
            }

            // 初始化系统托盘
            #[cfg(desktop)]
            if let Err(e) = tray::init_tray(app.handle()) {
                log::error!("Failed to initialize system tray: {}", e);
            }

            // B3 + PC-#5: Periodically evict idle ~163 MiB Chaldea RawLookupCache (and ~15-25 MiB
            // INDEX_STORE/CORE_SECTION_BYTES_STORE when hidden/minimized) during long desktop
            // farming runs or while the main window is hidden/minimized.
            #[cfg(desktop)]
            {
                let idle_app = app.handle().clone();
                let idle_maa = maa_state.clone();
                tauri::async_runtime::spawn(async move {
                    let mut interval = tokio::time::interval(std::time::Duration::from_secs(60));
                    interval.set_missed_tick_behavior(tokio::time::MissedTickBehavior::Delay);
                    interval.tick().await; // skip immediate tick at t=0
                    loop {
                        interval.tick().await;
                        let (window_hidden, window_hidden_or_minimized) = idle_app
                            .get_webview_window("main")
                            .map(|w| {
                                let visible = w.is_visible().unwrap_or(true);
                                let minimized = w.is_minimized().unwrap_or(false);
                                (!visible, !visible || minimized)
                            })
                            .unwrap_or((false, false));
                        tray::set_main_window_hidden_to_tray(window_hidden);

                        let has_lookup = chaldea_data::is_raw_lookup_loaded();
                        let has_index = chaldea_data::is_index_or_core_loaded();
                        if !has_lookup && !(window_hidden_or_minimized && has_index) {
                            continue;
                        }
                        let any_running = idle_maa
                            .instances
                            .lock()
                            .map(|map| map.values().any(|rt| rt.is_running()))
                            .unwrap_or(false);
                        let decision = if window_hidden_or_minimized {
                            Some((60u64, "desktop_window_hidden_idle", true))
                        } else if any_running && has_lookup {
                            Some((180u64, "desktop_farming_idle", false))
                        } else {
                            None
                        };
                        if let Some((idle_secs, reason, evict_index)) = decision {
                            let _ = tokio::task::spawn_blocking(move || {
                                if has_lookup {
                                    let _ = chaldea_data::evict_raw_lookup_if_stale(
                                        idle_secs, reason,
                                    );
                                }
                                if evict_index && has_index {
                                    let _ = chaldea_data::evict_index_and_core_if_idle(reason);
                                }
                            })
                            .await;
                        }
                    }
                });
            }

            #[cfg(target_os = "macos")]
            if let Err(e) = commands::notification::initialize_macos_notifications(app.handle()) {
                log::warn!("[MXU_NOTIFY] Failed to initialize badge synchronization: {}", e);
            }

            startup_metrics::record_span(
                "setup_done",
                setup_start.elapsed().as_millis() as u64,
                Some(format!("first_process_init={first_process_init}")),
            );
            Ok(())
        })
        .invoke_handler(tauri::generate_handler![
            host_readiness::get_host_readiness,
            startup_metrics::get_startup_metrics,
            startup_metrics::record_frontend_startup_mark,
            fgaa_display::fgaa_enter_skill_display,
            fgaa_display::fgaa_display_cutout,
            fgaa_display::fgaa_overlay_burn_in_settings,
            fgaa_overlay_launcher::fgaa_set_overlay_presets,
            fgaa_display::fgaa_leave_skill_display,
            fgaa_support::fgaa_support_storage_info,
            fgaa_support::fgaa_list_support_images,
            fgaa_support::fgaa_extract_support_images,
            fgaa_support::fgaa_import_support_image,
            fgaa_support::fgaa_preview_support_image,
            fgaa_support::fgaa_list_support_image_files,
            fgaa_support::fgaa_list_captured_support_images,
            fgaa_support::fgaa_preview_captured_support_image,
            fgaa_support::fgaa_preview_navigation_evidence,
            fgaa_support::fgaa_save_captured_support_image,
            fgaa_support::fgaa_pending_support_captures,
            fgaa_export::fgaa_export_battles,
            fgaa_document_storage::fgaa_choose_data_directory,
            fgaa_recordings::fgaa_list_recordings,
            fgaa_recordings::fgaa_open_recording,
            fgaa_battle_trace::fgaa_get_battle_trace_stats,
            fgaa_battle_trace::fgaa_clear_battle_trace_logs,
            fgaa_storage::fgaa_read_document,
            fgaa_storage::fgaa_save_document,
            fgaa_stress_store::fgaa_stress_report_save,
            fgaa_stress_store::fgaa_stress_report_load,
            fgaa_stress_store::fgaa_stress_report_list,
            fgaa_stress_store::fgaa_stress_report_delete,
            fgaa_telemetry_store::fgaa_telemetry_append_run,
            fgaa_telemetry_store::fgaa_telemetry_query_runs,
            fgaa_telemetry_store::fgaa_telemetry_load_liquidity,
            fgaa_telemetry_store::fgaa_telemetry_save_liquidity,
            fgaa_telemetry_store::fgaa_telemetry_get_storage_stats,
            fgaa_telemetry_store::fgaa_telemetry_clear,
            fgaa_skill_validation::fgaa_validate_skill,
            fgaa_ai::fgaa_ai_load_config,
            fgaa_ai::fgaa_ai_save_config,
            fgaa_ai::fgaa_ai_set_provider_secret,
            fgaa_ai::fgaa_ai_delete_provider_secret,
            fgaa_ai::fgaa_ai_test_connection,
            fgaa_ai::fgaa_ai_list_models,
            fgaa_ai::fgaa_ai_proxy_chat,
            fgaa_ai::fgaa_ai_proxy_chat_stream,
            fgaa_ai::fgaa_ai_proxy_cancel,
            fgaa_ai::fgaa_ai_usage_stats,
            fgaa_ai::fgaa_ai_notify_recovery_state,
            fgaa_ai::fgaa_ai_runtime_capabilities,
            models_dev_catalog::fgaa_ai_load_models_catalog_cache,
            models_dev_catalog::fgaa_ai_check_models_catalog,
            models_dev_catalog::fgaa_ai_update_models_catalog,
            fgaa_ai_store::fgaa_ai_store_load,
            fgaa_ai_store::fgaa_ai_store_save,
            fgaa_ai_store::fgaa_ai_store_commit_job,
            fgaa_ai_store::fgaa_ai_store_delete_namespace,
            fgaa_web_tools::fgaa_web_search,
            fgaa_web_tools::fgaa_web_read,
            fgaa_web_tools::fgaa_web_find,
            fgaa_web_tools::fgaa_web_browser_action,
            commands::log_secrets::register_log_secrets,
            #[cfg(target_os = "macos")]
            commands::system::wait_for_schedule_minute,
            commands::focus::pending_focus,
            commands::focus::acknowledge_focus,
            // Maa 核心命令
            fgaa_android_runtime::fgaa_android_input_status,
            fgaa_android_runtime::fgaa_android_shizuku_status,
            fgaa_android_runtime::fgaa_android_shizuku_request,
            fgaa_android_runtime::fgaa_android_open_shizuku_app,
            fgaa_android_runtime::fgaa_android_local_shizuku_status,
            fgaa_android_runtime::fgaa_android_local_shizuku_start,
            fgaa_android_runtime::fgaa_android_local_shizuku_stop,
            fgaa_android_runtime::fgaa_android_overlay_permission_status,
            fgaa_android_runtime::fgaa_android_open_overlay_settings,
            fgaa_android_runtime::fgaa_android_grant_overlay_via_shizuku,
            fgaa_android_runtime::fgaa_android_virtual_status,
            fgaa_android_runtime::fgaa_android_virtual_connect,
            fgaa_android_runtime::fgaa_android_virtual_disconnect,
            fgaa_android_runtime::fgaa_android_virtual_create,
            fgaa_android_runtime::fgaa_android_virtual_release,
            fgaa_android_runtime::fgaa_android_virtual_frame,
            fgaa_android_runtime::fgaa_android_virtual_touch,
            fgaa_android_runtime::fgaa_android_virtual_cancel_touches,
            fgaa_android_runtime::fgaa_android_virtual_capture_start,
            fgaa_android_runtime::fgaa_android_virtual_capture_stop,
            fgaa_android_runtime::fgaa_android_virtual_capture_status,
            fgaa_android_runtime::fgaa_android_virtual_games,
            fgaa_android_runtime::fgaa_android_virtual_launch_game,
            fgaa_android_runtime::fgaa_android_input_settings,
            fgaa_android_runtime::fgaa_android_gesture,
            fgaa_android_runtime::fgaa_android_touch,
            fgaa_android_runtime::fgaa_android_release_touches,
            fgaa_android_runtime::fgaa_android_system_theme,
            fgaa_android_runtime::fgaa_android_capture_status,
            fgaa_android_runtime::fgaa_android_capture_start,
            fgaa_android_runtime::fgaa_android_capture_stop,
            fgaa_android_runtime::fgaa_android_capture_preview,
            fgaa_android_runtime::fgaa_android_tap_telemetry_status,
            fgaa_android_runtime::fgaa_android_set_tap_timing_experiment,
            fgaa_android_runtime::fgaa_android_reset_tap_telemetry,
            fgaa_android_runtime::fgaa_android_screensaver_status,
            fgaa_android_runtime::fgaa_android_screensaver_start,
            fgaa_android_runtime::fgaa_android_screensaver_stop,
            fgaa_android_runtime::fgaa_android_webview_reclaim_status,
            fgaa_android_runtime::fgaa_android_set_webview_reclaim_enabled,
            fgaa_android_runtime::fgaa_android_set_webview_reclaim_blocked,
            fgaa_android_runtime::fgaa_android_export_diagnostics,
            fgaa_android_runtime::fgaa_android_component_versions,
            fgaa_android_runtime::fgaa_android_repair_automation_resources,
            fgaa_android_runtime::fgaa_android_rollback_automation_resources,
            fgaa_android_runtime::fgaa_android_check_automation_resource_update,
            fgaa_android_runtime::fgaa_android_task_supervisor_status,
            fgaa_android_runtime::fgaa_android_task_supervisor_cancel,
            fgaa_android_runtime::fgaa_android_get_overlay_server,
            fgaa_android_runtime::fgaa_android_set_overlay_server,
            fgaa_android_runtime::fgaa_android_set_overlay_appearance,
            fgaa_android_runtime::fgaa_android_pi_capabilities,
            fgaa_android_runtime::fgaa_android_pi_recovery_status,
            fgaa_android_runtime::fgaa_android_pi_trigger_recovery,
            fgaa_android_runtime::fgaa_android_pi_cancel_recovery,
            fgaa_android_runtime::fgaa_network_status,
            commands::maa_core::maa_init,
            commands::maa_core::maa_set_resource_dir,
            commands::maa_core::maa_get_version,
            commands::maa_core::maa_check_version,
            commands::maa_core::maa_find_adb_devices,
            commands::ios::maa_find_ios_devices,
            commands::pi_controller::maa_find_controller_targets,
            commands::maa_core::maa_find_win32_windows,
            commands::maa_core::maa_find_wlroots_sockets,
            commands::maa_core::maa_find_gamescope_instances,
            commands::maa_core::maa_create_instance,
            commands::maa_core::maa_destroy_instance,
            commands::maa_core::maa_connect_controller,
            commands::maa_core::maa_get_connection_status,
            commands::maa_core::maa_load_resource,
            commands::maa_core::maa_is_resource_loaded,
            commands::maa_core::maa_get_resource_hash,
            commands::maa_core::maa_destroy_resource,
            commands::maa_core::maa_run_task,
            commands::maa_core::maa_get_task_status,
            commands::maa_core::maa_stop_task,
            commands::maa_core::maa_override_pipeline,
            commands::maa_core::maa_is_running,
            commands::maa_core::maa_post_click,
            commands::maa_core::maa_post_screencap,
            commands::maa_core::maa_get_cached_image,
            commands::maa_core::maa_screenshot_subscribe,
            commands::maa_core::maa_screenshot_unsubscribe,
            // Agent 命令
            commands::maa_agent::maa_start_tasks,
            commands::maa_agent::maa_stop_agent,
            commands::maa_agent::fgaa_set_paused,
            commands::maa_agent::fgaa_set_stop_after_run,
            // 文件操作命令
            commands::file_ops::read_local_file,
            commands::file_ops::read_local_file_base64,
            commands::file_ops::local_file_exists,
            commands::file_ops::get_exe_dir,
            commands::file_ops::get_data_dir,
            commands::file_ops::clear_log_files,
            commands::file_ops::get_cwd,
            commands::file_ops::check_exe_path,
            commands::file_ops::set_executable,
            commands::file_ops::export_logs,
            // 状态查询命令
            commands::state::maa_get_instance_state,
            commands::state::maa_get_all_states,
            commands::state::maa_get_cached_adb_devices,
            commands::state::maa_get_cached_win32_windows,
            commands::state::maa_get_cached_wlroots_sockets,
            commands::state::maa_get_cached_gamescope_instances,
            commands::state::log_to_stdout,
            commands::state::push_log,
            commands::state::push_logs,
            commands::state::get_all_logs,
            commands::state::clear_instance_logs,
            // 运行历史记录
            commands::run_history::get_run_history,
            commands::run_history::save_run_history,
            commands::run_history::clear_run_history,
            // 更新安装命令
            commands::update::extract_zip,
            commands::update::validate_update_target,
            commands::update::check_changes_json,
            commands::update::apply_incremental_update,
            commands::update::apply_full_update,
            commands::update::cleanup_extract_dir,
            commands::update::fallback_update,
            commands::update::move_update_package_to_old,
            commands::update::cleanup_update_artifacts,
            commands::update::current_exe_exists,
            // 下载命令
            commands::download::get_github_release_by_version,
            commands::download::download_file,
            commands::download::cancel_download,
            // 系统相关命令
            commands::system::is_elevated,
            commands::system::is_workstation_locked,
            commands::system::is_autostart,
            commands::system::get_start_instance,
            commands::system::has_quit_after_run_flag,
            commands::system::should_skip_startup_tasks,
            commands::system::restart_as_admin,
            commands::system::maa_set_save_draw,
            commands::system::open_file,
            commands::system::run_and_wait,
            commands::system::set_pre_action_stop,
            commands::system::run_action,
            commands::system::run_pretask,
            commands::system::is_process_running,
            commands::system::get_process_path_from_hwnd,
            commands::system::retry_load_maa_library,
            commands::system::check_vcredist_missing,
            commands::system::autostart_enable,
            commands::system::autostart_disable,
            commands::system::autostart_is_enabled,
            commands::system::get_arch,
            commands::system::get_os,
            commands::system::get_system_info,
            commands::system::get_web_server_port,
            commands::system::get_local_lan_ip,
            commands::system::get_webview2_dir,
            // 托盘相关命令
            commands::tray::set_minimize_to_tray,
            commands::tray::get_minimize_to_tray,
            commands::tray::update_tray_icon,
            commands::tray::update_window_icon,
            commands::tray::update_tray_tooltip,
            commands::tray::set_app_language,
            // 配置同步命令（WebUI 实时同步）
            commands::app_config::get_config_snapshot,
            commands::app_config::save_config_snapshot,
            commands::app_config::take_config_recovery_notice,
            // 系统通知命令
            commands::notification::send_system_notification,
            // 匿名遥测命令
            commands::telemetry::telemetry_init,
            commands::telemetry::telemetry_set_enabled,
            // 自动化组件（MaaFramework + OCR）与 GitHub 加速命令
            automation_component::automation_component_status,
            automation_component::automation_component_install,
            automation_component::automation_component_install_regional_ocr,
            automation_component::automation_component_cancel,
            automation_component::automation_component_import_offline,
            automation_component::automation_component_verify,
            automation_component::automation_component_rollback,
            automation_component::github_accelerator_get_config,
            automation_component::github_accelerator_set_config,
            automation_component::github_accelerator_test,
            // Phase 3 M5 Independent Navigation Resource OTA commands
            navigation_ota::navigation_ota_status,
            navigation_ota::navigation_ota_check_only,
            navigation_ota::navigation_ota_check_and_install,
            navigation_ota::navigation_ota_rollback,
            // Phase 4 P4-6c Unified Quest Navigation Packs & Authoring commands
            navigation_packs::commands::nav_catalog_get,
            navigation_packs::commands::nav_pack_list,
            navigation_packs::commands::nav_pack_preview_file,
            navigation_packs::commands::nav_pack_install_file,
            navigation_packs::commands::nav_pack_set_enabled,
            navigation_packs::commands::nav_pack_remove,
            navigation_packs::commands::nav_pack_select_source,
            navigation_packs::commands::nav_pack_rollback,
            navigation_packs::commands::nav_authoring_list_projects,
            navigation_packs::commands::nav_authoring_create_project,
            navigation_packs::commands::nav_authoring_get_project,
            navigation_packs::commands::nav_authoring_delete_project,
            navigation_packs::commands::nav_authoring_seed,
            navigation_packs::commands::nav_authoring_import_frames,
            navigation_packs::commands::nav_authoring_capture_session_frame,
            navigation_packs::commands::nav_authoring_inspect_project_frame,
            navigation_packs::commands::nav_authoring_calibrate,
            navigation_packs::commands::nav_authoring_replay,
            navigation_packs::commands::nav_authoring_export,
            navigation_packs::commands::nav_authoring_export_sanitized_project,
            // Phase 2 Avatar Vision v2 OTA commands
            avatar_vision_ota::avatar_vision_ota_status,
            avatar_vision_ota::avatar_vision_ota_check_only,
            avatar_vision_ota::avatar_vision_ota_check_and_install,
            avatar_vision_ota::avatar_vision_ota_rollback,
            // Native Rust Chaldea Wiki & Data Engine commands
            chaldea_data::chaldea_data_status,
            chaldea_data::chaldea_check_update,
            chaldea_data::chaldea_sync_data,
            chaldea_data::chaldea_cancel_sync,
            chaldea_data::chaldea_clear_cache,
            chaldea_data::chaldea_get_settings,
            chaldea_data::chaldea_save_settings,
            chaldea_data::chaldea_get_wiki_index,
            chaldea_data::chaldea_get_wiki_section,
            chaldea_data::chaldea_get_servant_detail,
            chaldea_data::chaldea_get_ce_detail,
            chaldea_data::chaldea_get_item_detail,
            chaldea_data::chaldea_get_mystic_code_detail,
            chaldea_data::chaldea_get_command_code_detail,
            chaldea_data::chaldea_get_skill_detail,
            chaldea_data::chaldea_query_catalog,
            chaldea_data::chaldea_get_ai_planner_dataset,
            chaldea_data::chaldea_get_local_readiness,
            chaldea_data::chaldea_get_servant_lore,
            chaldea_data::chaldea_get_ai_translation,
            chaldea_data::chaldea_save_ai_translation,
            chaldea_data::chaldea_set_ai_translation_enabled,
            chaldea_data::chaldea_delete_ai_translation,
            // Phase 3 Laplace Data Slicing, Online Team Search & Chaldea Account Sync commands
            atlas_cache::chaldea_fetch_quest_phase,
            atlas_cache::chaldea_fetch_atlas_resource,
            battle_bundle::chaldea_build_battle_bundle,
            chaldea_teams::chaldea_search_teams,
            chaldea_teams::chaldea_decode_team_share,
            chaldea_teams::chaldea_upload_team,
            chaldea_teams::chaldea_delete_own_team,
            chaldea_account::chaldea_account_status,
            chaldea_account::chaldea_account_login,
            chaldea_account::chaldea_account_logout,
            chaldea_account::chaldea_account_list_backups,
            chaldea_account::chaldea_account_pull_backup,
            chaldea_account::chaldea_account_import_local_userdata,
            chaldea_account::chaldea_account_preview_patch,
            chaldea_account::chaldea_account_push_backup,
            chaldea_account::chaldea_account_export_local_userdata,
            // WebDAV Sync commands
            webdav::commands::webdav_get_config,
            webdav::commands::webdav_save_config,
            webdav::commands::webdav_test_connection,
            webdav::commands::webdav_init_or_join_space,
            webdav::commands::webdav_fetch_remote_manifest,
            webdav::commands::webdav_put_objects_and_commit,
            webdav::commands::webdav_pull_staging_bundle,
            webdav::commands::webdav_list_recovery_points,
            webdav::commands::webdav_create_recovery_point,
            webdav::commands::webdav_restore_recovery_point,
            webdav::commands::webdav_unbind,
            webdav::commands::webdav_upload_backup_snapshot,
            webdav::commands::webdav_list_backup_snapshots,
            webdav::commands::webdav_download_backup_snapshot,
            // Phase 3 Community UGC commands
            ugc::github::fgaa_ugc_get_settings,
            ugc::github::fgaa_ugc_save_settings,
            ugc::github::fgaa_ugc_token_status,
            ugc::github::fgaa_ugc_save_token,
            ugc::github::fgaa_ugc_clear_token,
            ugc::github::fgaa_ugc_test_source,
            ugc::discussions::fgaa_ugc_list_discussions,
            ugc::discussions::fgaa_ugc_load_discussion,
            ugc::discussions::fgaa_ugc_load_discussion_by_url,
            ugc::discussions::fgaa_ugc_publish_discussion,
            ugc::discussions::fgaa_ugc_build_manual_submission,
            ugc::discussions::fgaa_ugc_delete_discussion,
            ugc::collections::fgaa_ugc_inspect_github_repo,
            ugc::collections::fgaa_ugc_fetch_github_collection,
            ugc::collections::fgaa_ugc_check_github_collection_update,
            ugc::collections::fgaa_ugc_load_collections,
            ugc::collections::fgaa_ugc_save_collections,
            ugc::collections::fgaa_ugc_export_collection_repo_bundle,
            ugc::skills::fgaa_ugc_fetch_github_skills,
            ugc::skills::fgaa_ugc_check_github_skill_update,
            ugc::skills::fgaa_ugc_list_external_skills,
            ugc::skills::fgaa_ugc_install_external_skill,
            ugc::skills::fgaa_ugc_apply_external_skill_update,
            ugc::skills::fgaa_ugc_set_external_skill_enabled,
            ugc::skills::fgaa_ugc_uninstall_external_skill,
            // Phase 3 Wiki Localization & Voice Transcript UGC commands
            ugc::localization::fgaa_wiki_loc_get_config,
            ugc::localization::fgaa_wiki_loc_save_config,
            ugc::localization::fgaa_wiki_loc_get_merged_index,
            ugc::localization::fgaa_wiki_loc_resolve_servant,
            ugc::localization::fgaa_wiki_loc_resolve_entity,
            ugc::localization::fgaa_wiki_loc_set_servant_override,
            ugc::localization::fgaa_wiki_loc_save_manual_field,
            ugc::localization::fgaa_wiki_loc_import_single_pack,
            ugc::localization::fgaa_wiki_loc_remove_single_pack,
            ugc::localization::fgaa_wiki_loc_subscribe_repo,
            ugc::localization::fgaa_wiki_loc_update_subscription,
            ugc::localization::fgaa_wiki_loc_unsubscribe_repo,
            ugc::localization::fgaa_wiki_loc_sync_repo,
            ugc::localization::fgaa_wiki_loc_sync_all_repos,
            ugc::localization::fgaa_wiki_loc_build_servant_pack,
            ugc::localization::fgaa_wiki_loc_export_repo_bundle,
            // Phase 4 P4-6c Community UGC Navigation Pack & Collection commands
            ugc::navigation::ugc_nav_pack_install_from_discussion,
            ugc::navigation::ugc_nav_pack_publish_file,
            ugc::navigation::ugc_nav_collection_inspect,
            ugc::navigation::ugc_nav_collection_install_pack,
            ugc::navigation::ugc_nav_collection_subscribe,
            ugc::navigation::ugc_nav_collection_list,
            ugc::navigation::ugc_nav_collection_check_updates,
            ugc::navigation::ugc_nav_collection_unsubscribe,
            // Phase 4 Servant Voice Transcription (whisper.cpp) commands
            voice_asr::commands::fgaa_voice_get_status,
            voice_asr::commands::fgaa_voice_get_download_source,
            voice_asr::commands::fgaa_voice_set_download_source,
            voice_asr::commands::fgaa_voice_update_settings,
            voice_asr::commands::fgaa_voice_download_model,
            voice_asr::commands::fgaa_voice_pause_download,
            voice_asr::commands::fgaa_voice_cancel_download,
            voice_asr::commands::fgaa_voice_import_model,
            voice_asr::commands::fgaa_voice_select_model,
            voice_asr::commands::fgaa_voice_delete_model,
            voice_asr::commands::fgaa_voice_unload_model,
            voice_asr::commands::fgaa_voice_prepare_audio,
            voice_asr::commands::fgaa_voice_build_prompt,
            voice_asr::commands::fgaa_voice_transcribe_line,
            voice_asr::commands::fgaa_voice_benchmark,
            voice_asr::commands::fgaa_voice_cancel_transcription,
            voice_asr::commands::fgaa_voice_list_transcripts,
            voice_asr::commands::fgaa_voice_save_revision,
            voice_asr::commands::fgaa_voice_restore_original,
            voice_asr::commands::fgaa_voice_delete_transcript,
            voice_asr::commands::fgaa_voice_export_sync_payload,
            voice_asr::commands::fgaa_voice_import_sync_payload,
            // Phase 4 P4-7 LAN Self-Describing Agent Console & Peer Bridge commands
            agent_console::commands::fgaa_agent_console_status,
            agent_console::commands::fgaa_agent_console_set_active_instance,
            agent_console::commands::fgaa_agent_console_set_locale,
            agent_console::commands::fgaa_agent_console_get_settings,
            agent_console::commands::fgaa_agent_console_update_settings,
            agent_console::commands::fgaa_agent_console_update_screenshot_settings,
            agent_console::commands::fgaa_agent_console_update_sq_policy,
            agent_console::commands::fgaa_agent_console_update_fallback_input_policy,
            agent_console::commands::fgaa_agent_console_update_local_webhook,
            agent_console::commands::fgaa_agent_console_get_recent_traces,
            agent_console::commands::fgaa_agent_console_get_campaign_ledger,
            agent_console::commands::fgaa_agent_console_reset_campaign_ledger,
            agent_console::commands::fgaa_agent_console_sim_reply,
            agent_console::commands::fgaa_agent_console_start,
            agent_console::commands::fgaa_agent_console_stop,
            agent_console::commands::fgaa_agent_console_restart,
            agent_console::commands::fgaa_agent_console_local_interfaces,
            agent_console::commands::fgaa_agent_console_list_sessions,
            agent_console::commands::fgaa_agent_console_create_session,
            agent_console::commands::fgaa_agent_console_rotate_session,
            agent_console::commands::fgaa_agent_console_revoke_session,
            agent_console::commands::fgaa_agent_console_revoke_all_sessions,
            agent_console::commands::fgaa_agent_console_list_mcp_clients,
            agent_console::commands::fgaa_agent_console_create_mcp_client,
            agent_console::commands::fgaa_agent_console_revoke_mcp_client,
            agent_console::commands::fgaa_agent_console_update_authorization,
            agent_console::commands::fgaa_agent_console_local_takeover,
            agent_console::commands::fgaa_agent_console_local_emergency_stop,
            agent_console::commands::fgaa_agent_console_get_runtime_snapshot,
            agent_console::commands::fgaa_agent_console_list_drafts,
            agent_console::commands::fgaa_agent_console_get_draft,
            agent_console::commands::fgaa_agent_console_reject_draft,
            agent_console::commands::fgaa_agent_console_promote_draft,
            agent_console::commands::fgaa_agent_console_get_audit_summary,
            agent_console::commands::fgaa_agent_console_scan_lan_peers,
            agent_console::commands::fgaa_agent_console_list_inbound_trusted_peers,
            agent_console::commands::fgaa_agent_console_approve_pair_challenge,
            agent_console::commands::fgaa_agent_console_deny_pair_challenge,
            agent_console::commands::fgaa_agent_console_revoke_inbound_peer,
            agent_console::commands::fgaa_agent_console_list_remote_peers,
            agent_console::commands::fgaa_agent_console_pair_remote_peer,
            agent_console::commands::fgaa_agent_console_poll_remote_pair,
            agent_console::commands::fgaa_agent_console_remove_remote_peer,
            agent_console::commands::fgaa_agent_console_remote_proxy_status,
            agent_console::commands::fgaa_agent_console_remote_proxy_action,
            agent_console::commands::fgaa_agent_console_remote_proxy_validate_patch,
            agent_console::commands::fgaa_agent_console_remote_proxy_stage_patch,
            agent_console::commands::fgaa_agent_console_remote_proxy_save_draft,
            agent_console::commands::fgaa_agent_console_remote_proxy_traces,
            agent_console::commands::fgaa_agent_console_remote_proxy_ledger,
            agent_console::commands::fgaa_agent_console_remote_proxy_recovery,
        ])
        .on_window_event(|window, event| {
            match event {
                #[cfg(desktop)]
                tauri::WindowEvent::Focused(true) => {
                    if window.label() == "main"
                        && tray::is_main_window_hidden_to_tray()
                        && window.is_visible().unwrap_or(false)
                    {
                        tray::set_main_window_hidden_to_tray(false);
                        if let Some(webview_window) = window.app_handle().get_webview_window("main")
                        {
                            #[cfg(target_os = "windows")]
                            tray::set_windows_webview_visible(&webview_window, true);
                            let _ = tauri::Emitter::emit(
                                &webview_window,
                                tray::HOST_VISIBILITY_EVENT,
                                true,
                            );
                        }
                    }
                    #[cfg(target_os = "macos")]
                    commands::notification::mark_macos_notifications_read();
                }
                // 窗口关闭请求：检查是否最小化到托盘
                #[cfg(desktop)]
                tauri::WindowEvent::CloseRequested { api, .. } => {
                    let minimize_to_tray = tray::handle_close_requested(window.app_handle());
                    log::info!(
                        "[exit] Window '{}' close requested, minimize_to_tray={}",
                        window.label(),
                        minimize_to_tray
                    );
                    if minimize_to_tray {
                        api.prevent_close();
                    }
                }
                // 窗口销毁时清理所有 agent 子进程（Android 无子进程，且 Activity 销毁不得中断后台会话）
                tauri::WindowEvent::Destroyed => {
                    #[cfg(not(target_os = "android"))]
                    {
                        log::info!(
                            "[exit] Window '{}' destroyed, cleaning up agent children",
                            window.label()
                        );
                        let start = std::time::Instant::now();
                        if let Some(state) = window.try_state::<Arc<MaaState>>() {
                            state.cleanup_all_agent_children();
                        }
                        log::info!(
                            "[exit] Window '{}' cleanup finished in {}ms",
                            window.label(),
                            start.elapsed().as_millis()
                        );
                    }
                    #[cfg(target_os = "android")]
                    {
                        commands::utils::on_android_activity_destroyed();
                        fgaa_android_host::on_webview_detached_or_reclaimed();
                        log::info!(
                            "[exit] Android window '{}' destroyed; leaving background services and MaaState untouched",
                            window.label()
                        );
                    }
                }
                _ => {}
            }
        })
        .build(tauri::generate_context!())
        .expect("error while building tauri application");

    let _ = BUILD_DONE_AT.set(Instant::now());
    let build_ms = build_start.elapsed().as_millis() as u64;
    startup_metrics::record_span("tauri_build_done", build_ms, None);
    log::info!(
        "[startup] Tauri 应用构建完成，耗时 {}ms，开始创建主 WebView",
        build_ms
    );

    #[cfg(any(windows, target_os = "android"))]
    let requested_exit_code = std::rc::Rc::new(std::cell::Cell::new(None));
    #[cfg(any(windows, target_os = "android"))]
    let final_exit_code = requested_exit_code.clone();

    let on_event = move |_app_handle: &tauri::AppHandle, event: tauri::RunEvent| {
        // 关闭到托盘后主窗口仍在，点击 Dock 图标时复用托盘的恢复逻辑。
        #[cfg(target_os = "macos")]
        if let tauri::RunEvent::Reopen {
            has_visible_windows: false,
            ..
        } = &event
        {
            tray::show_main_window(_app_handle);
        }

        if let tauri::RunEvent::ExitRequested { code, .. } = &event {
            log::info!("[exit] Exit requested, code={:?}", code);
            #[cfg(any(windows, target_os = "android"))]
            requested_exit_code.set(*code);
        }

        // 退出前收尾遥测（结束 Session 与悬挂 Transaction 并 flush）
        if matches!(event, tauri::RunEvent::Exit) {
            #[cfg(target_os = "android")]
            {
                commands::utils::on_android_activity_destroyed();
                fgaa_android_host::on_webview_detached_or_reclaimed();
                let has_bg = fgaa_android_host::has_active_background_session()
                    || _app_handle
                        .try_state::<Arc<MaaState>>()
                        .is_some_and(|state| has_running_android_maa_task(&state));
                let intentional_reclaim = commands::utils::is_android_reclaim_intentional();
                if should_preserve_android_background_on_exit(
                    requested_exit_code.get(),
                    has_bg,
                    intentional_reclaim,
                ) {
                    log::info!(
                        "[exit] Android Activity event loop exiting (has_bg={}, intentional_reclaim={}); preserving MaaState and foreground services",
                        has_bg,
                        intentional_reclaim
                    );
                    return;
                }
            }
            log::info!("[exit] Event loop exiting, running final cleanup");
            commands::focus::cancel_all();
            if let Some(state) = _app_handle.try_state::<Arc<MaaState>>() {
                commands::maa_core::close_controller_sessions(&state);
            }
            #[cfg(target_os = "macos")]
            commands::notification::shutdown_macos_notifications();
            commands::telemetry::on_app_exit();
            // 更新后重启会在 Exit 回调之后拉起新进程，须先释放单实例锁
            #[cfg(windows)]
            single_instance::release();
        }
    };

    #[cfg(windows)]
    {
        // tauri-runtime-wry 2.9.3 的 ControlFlow::Exit 丢失请求的退出码。
        // 先让事件循环完成退出回调和框架清理，再向操作系统报告该退出码。
        let runtime_exit_code = app.run_return(on_event);
        let exit_code = final_exit_code.get().unwrap_or(runtime_exit_code);
        log::info!(
            "[exit] Event loop returned, exiting process with code {}",
            exit_code
        );
        std::process::exit(exit_code);
    }
    #[cfg(target_os = "android")]
    {
        // Decouple Android process lifetime from MainActivity.onDestroy():
        // use run_return() so closing/reclaiming MainActivity ends only the Activity's
        // event-loop thread while foreground services, MaaState, and NativeTaskSupervisor
        // stay alive in-process and reattach cleanly when MainActivity is recreated.
        let runtime_exit_code = app.run_return(on_event);
        if let Some(exit_code) = final_exit_code.get() {
            log::info!(
                "[exit] Explicit Android exit requested; terminating process with code {}",
                exit_code
            );
            std::process::exit(exit_code);
        }
        log::info!(
            "[exit] Android Tauri event loop returned (code={}); process kept alive for Android lifecycle",
            runtime_exit_code
        );
    }
    #[cfg(not(any(windows, target_os = "android")))]
    app.run(on_event);
}

#[cfg(test)]
mod android_lifecycle_tests {
    use super::should_preserve_android_background_on_exit;

    #[test]
    fn preserves_background_session_when_activity_destroyed_without_explicit_exit() {
        assert!(should_preserve_android_background_on_exit(None, true, false));
        assert!(should_preserve_android_background_on_exit(None, true, true));
        // Intentional Item 6 reclaim preserves runtime even in the narrow window where a battle
        // finished right before RunEvent::Exit executed.
        assert!(should_preserve_android_background_on_exit(None, false, true));
        assert!(!should_preserve_android_background_on_exit(None, false, false));
        assert!(!should_preserve_android_background_on_exit(Some(0), true, false));
        assert!(!should_preserve_android_background_on_exit(Some(0), true, true));
        assert!(!should_preserve_android_background_on_exit(Some(1), false, true));
    }
}

