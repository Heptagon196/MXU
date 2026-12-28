//! P4-7c Independent Streamable HTTP MCP Endpoint (`POST/GET/DELETE /agent/mcp`).
//!
//! Security invariants (Sections 2, 4.1, 9.1 / T24):
//! - Uses ONLY `SessionStore::authenticate_mcp_token` (`Authorization: Bearer <mcpToken>`).
//! - Web/API session tokens are strictly rejected with `401` JSON (ZERO silent inheritance).
//! - Validates `Origin` header when present against `Host`.
//! - Never exposes `game.capture`, `game.click`, AI-6 recovery tools, or Saint Quartz controls.
//! - Tool catalog (`tools/list`) is dynamically trimmed by `(mcp_client.role, capabilities)`.

use std::collections::HashMap;
use std::sync::{Arc, RwLock};

use axum::http::{header, HeaderMap, StatusCode};
use axum::response::IntoResponse;
use axum::Json;
use base64::{engine::general_purpose::STANDARD as BASE64_STANDARD, Engine as _};
use chrono::Utc;
use serde::Deserialize;
use serde_json::{json, Value};
use uuid::Uuid;

use super::arbiter::{
    ControlState, ExternalControlRequest, PreconditionExpectation, RecoveryActionKind,
};
use super::auth::{ActionPermission, AuthenticatedMcpClient, AuthenticatedSession};
use super::batch::DeclarativeBatchRequest;
use super::l10n::{resolve_request_locale, ConsoleLocale};
use super::launcher_options::BattleLauncherOptionsPatch;
use super::mechanics::{fetch_quest_mechanics, list_cached_stress_reports};
use super::server::{
    build_live_snapshot, execute_adjust_active_batch, execute_control_action,
    execute_detect_screen, execute_diagnostics_runtime, execute_fallback_input_value,
    execute_get_global_settings, execute_get_ledger, execute_get_preset_detail,
    execute_launch_game_value, execute_list_presets, execute_offline_simulation,
    execute_recovery_action, execute_release_display, execute_set_screensaver,
    execute_skip_story, execute_start_batch, execute_update_preset_launcher_options,
    execute_validate_patch, resolve_instance_id_with_default, AdjustActiveBatchRequest,
    AgentControlDispatcher, OfflineSimRequest,
};
use super::snapshot::RunLifecycleStatus;
use super::staging::{save_isolated_draft, stage_validated_patch, withdraw_staged_patch};
use super::AgentConsoleRuntime;

const MCP_PROTOCOL_VERSION: &str = "2025-03-26";

#[derive(Default)]
pub struct McpSessionTracker {
    sessions: RwLock<HashMap<String, String>>,
}

impl McpSessionTracker {
    pub fn new() -> Self {
        Self::default()
    }

    pub fn create(&self, client_id: &str) -> String {
        let id = format!("mcpsess-{}", Uuid::new_v4().simple());
        let mut guard = self.sessions.write().unwrap_or_else(|e| e.into_inner());
        guard.insert(id.clone(), client_id.to_string());
        id
    }

    pub fn delete(&self, session_id: &str, client_id: &str) -> bool {
        let mut guard = self.sessions.write().unwrap_or_else(|e| e.into_inner());
        if guard.get(session_id).map(String::as_str) == Some(client_id) {
            guard.remove(session_id);
            return true;
        }
        false
    }
}

#[derive(Debug, Deserialize)]
struct JsonRpcRequest {
    jsonrpc: String,
    #[serde(default)]
    id: Option<Value>,
    method: String,
    #[serde(default)]
    params: Value,
}

fn extract_bearer_token(headers: &HeaderMap) -> Option<&str> {
    let raw = headers.get(header::AUTHORIZATION)?.to_str().ok()?.trim();
    raw.strip_prefix("Bearer ")
        .or_else(|| raw.strip_prefix("bearer "))
        .map(str::trim)
        .filter(|t| !t.is_empty())
}

fn validate_mcp_origin(headers: &HeaderMap) -> Result<(), (StatusCode, Json<Value>)> {
    let Some(origin) = headers.get(header::ORIGIN).and_then(|v| v.to_str().ok()) else {
        return Ok(());
    };
    let host = headers
        .get(header::HOST)
        .and_then(|v| v.to_str().ok())
        .unwrap_or("");
    let parsed = url::Url::parse(origin).map_err(|_| {
        (
            StatusCode::FORBIDDEN,
            Json(json!({ "error": "INVALID_ORIGIN", "message": "Malformed Origin header" })),
        )
    })?;
    let origin_host = parsed.host_str().unwrap_or("");
    let authority = match parsed.port() {
        Some(p) => format!("{origin_host}:{p}"),
        None => origin_host.to_string(),
    };
    if !authority.eq_ignore_ascii_case(host.trim()) {
        return Err((
            StatusCode::FORBIDDEN,
            Json(json!({
                "error": "ORIGIN_MISMATCH",
                "message": "MCP Origin header does not match Host"
            })),
        ));
    }
    Ok(())
}

fn authenticate_mcp(
    runtime: &AgentConsoleRuntime,
    headers: &HeaderMap,
) -> Result<AuthenticatedMcpClient, (StatusCode, Json<Value>)> {
    validate_mcp_origin(headers)?;
    let Some(token) = extract_bearer_token(headers) else {
        return Err((
            StatusCode::UNAUTHORIZED,
            Json(json!({
                "error": "MCP_UNAUTHORIZED",
                "message": "Missing Authorization: Bearer <mcp_token>"
            })),
        ));
    };
    runtime
        .auth
        .authenticate_mcp_token(token, Utc::now())
        .map_err(|err| {
            runtime.audit.record_security_event(
                "mcp_auth",
                "denied",
                err.http_status(),
                None,
                "mcp_client",
                None,
                None,
                &format!("{err:?}"),
            );
            (
                StatusCode::from_u16(err.http_status()).unwrap_or(StatusCode::UNAUTHORIZED),
                Json(json!({
                    "error": "MCP_UNAUTHORIZED",
                    "message": "Invalid, revoked, or non-MCP Bearer token"
                })),
            )
        })
}

fn mcp_as_session(client: &AuthenticatedMcpClient) -> AuthenticatedSession {
    AuthenticatedSession {
        session_id: format!("mcp:{}", client.client_id),
        label: client.label.clone(),
        role: client.role,
        capabilities: client.capabilities,
        csrf_sha256: [0u8; 32],
        is_trusted_peer: false,
        peer_device_id: None,
    }
}

fn build_allowed_tools(
    client: &AuthenticatedMcpClient,
    screenshot_globally_enabled: bool,
    fallback_input_globally_enabled: bool,
    locale: ConsoleLocale,
) -> Vec<Value> {
    let mut tools = vec![
        json!({
            "name": "fgaa.run.get_status",
            "description": locale.pick(
                "读取宿主权威脱敏运行状态快照（未知或不可观测字段严格返回 null）。",
                "讀取宿主權威脫敏執行狀態快照（未知或不可觀測欄位嚴格回傳 null）。",
                "Read host-authoritative sanitized run snapshot (unknown fields are strictly null).",
                "ホスト正規の匿名化実行状態スナップショットを取得（不明項目は厳密に null）。",
                "호스트 기준 비식별 실행 상태 스냅샷 조회 (미확인 필드는 엄격히 null).",
            ),
            "inputSchema": {
                "type": "object",
                "properties": { "instanceId": { "type": "string" } }
            }
        }),
        json!({
            "name": "fgaa.run.detect_screen",
            "description": locale.pick(
                "检测当前游戏画面状态与实时设备健康信息（空闲且已连接时执行受控只读 FGAA_Detect，运行中则返回缓存状态）。",
                "偵測目前遊戲畫面狀態與即時裝置健康資訊（閒置且已連線時執行受控唯讀 FGAA_Detect，執行中則回傳快取狀態）。",
                "Detect current game screen state and live deviceHealth (runs bounded read-only FGAA_Detect when idle & connected, or returns cached screen info while running).",
                "現在のゲーム画面状態とリアルタイムの deviceHealth を検出（待機・接続時は読み取り専用 FGAA_Detect を実行、実行中はキャッシュ状態を返却）。",
                "현재 게임 화면 상태 및 실시간 deviceHealth 감지 (대기/연결 시 읽기 전용 FGAA_Detect 실행, 실행 중에는 캐시된 상태 반환).",
            ),
            "inputSchema": {
                "type": "object",
                "properties": { "instanceId": { "type": "string" } }
            }
        }),
        json!({
            "name": "fgaa.run.list_incidents",
            "description": locale.pick(
                "分页查询已脱敏的跨场次异常记录。",
                "分頁查詢已脫敏的跨場次異常記錄。",
                "Query paginated sanitized cross-run incidents.",
                "匿名化済みの異常記録をページング取得。",
                "비식별화된 다회차 이상 기록 페이지 조회.",
            ),
            "inputSchema": {
                "type": "object",
                "properties": {
                    "profileId": { "type": "string" },
                    "region": { "type": "string" },
                    "offset": { "type": "integer" },
                    "limit": { "type": "integer" }
                }
            }
        }),
        json!({
            "name": "fgaa.run.get_traces",
            "description": locale.pick(
                "读取最近 10 场纯文本战斗记录摘要（仅含快照元数据句柄 availableSnapshots）。",
                "讀取最近 10 場純文字戰鬥記錄摘要（僅含快照中繼資料控制碼 availableSnapshots）。",
                "Read recent 10-run pure-text battle record summaries with metadata-only availableSnapshots handles.",
                "直近 10 周分の純テキスト戦闘記録サマリーを取得（availableSnapshots はメタデータのみ）。",
                "최근 10회 순수 텍스트 전투 기록 요약 조회 (메타데이터 전용 availableSnapshots 핸들 포함).",
            ),
            "inputSchema": {
                "type": "object",
                "properties": {
                    "limit": { "type": "integer", "minimum": 1, "maximum": 10 }
                }
            }
        }),
        json!({
            "name": "fgaa.run.get_trace_detail",
            "description": locale.pick(
                "按 runId 读取单场纯文本战斗记录详情。",
                "依 runId 讀取單場純文字戰鬥記錄詳情。",
                "Read a single pure-text battle record summary by runId.",
                "runId 指定で単一の純テキスト戦闘記録詳細を取得。",
                "runId로 단일 순수 텍스트 전투 기록 상세 조회.",
            ),
            "inputSchema": {
                "type": "object",
                "properties": {
                    "runId": { "type": "string" }
                },
                "required": ["runId"]
            }
        }),
        json!({
            "name": "fgaa.quest.get_mechanics",
            "description": locale.pick(
                "查询本地离线关卡机制（波次、血条、职阶、特性、开场被动与场地 AI 触发条件）。",
                "查詢本機離線關卡機制（波次、血條、職階、特性、開場被動與場地 AI 觸發條件）。",
                "Offline quest mechanics lookup (waves, HP bars, classes, traits, opening passives, FieldAI triggers).",
                "オフラインのクエストギミック照会（ウェーブ・HP・クラス・特性・開幕パッシブ・FieldAI 条件）。",
                "오프라인 퀘스트 기믹 조회 (웨이브, HP 게이지, 클래스, 특성, 개막 패시브, FieldAI 조건).",
            ),
            "inputSchema": {
                "type": "object",
                "properties": {
                    "questId": { "type": "integer" },
                    "phase": { "type": "integer", "minimum": 1 },
                    "region": { "type": "string" },
                    "enemyHash": { "type": "string" }
                },
                "required": ["questId"]
            }
        }),
        json!({
            "name": "fgaa.sim.list_stress_reports",
            "description": locale.pick(
                "列出本地缓存的战斗压力测试报告。",
                "列出本機快取的戰鬥壓力測試報告。",
                "List cached offline battle stress test reports.",
                "ローカルキャッシュ済みの戦闘ストレステスト報告一覧を取得。",
                "로컬에 캐시된 전투 스트레스 테스트 리포트 목록 조회.",
            ),
            "inputSchema": {
                "type": "object",
                "properties": {
                    "planId": { "type": "string" }
                }
            }
        }),
        json!({
            "name": "fgaa.campaign.get_ledger",
            "description": locale.pick(
                "读取跨重启持久化的多活动刷本统计（支持可选 campaignId 查询累计场次、分资源回体、自动变还、耗时与 batchIds）。",
                "讀取跨重啟持久化的多活動刷本統計（支援選填 campaignId 查詢累計場次、分資源回體、自動變還、耗時與 batchIds）。",
                "Read persistent multi-campaign ledger (optional campaignId for total runs, refills by resource, auto-burns, elapsed seconds, batchIds, and interventions).",
                "再起動後も永続化されるマルチキャンペーン台帳を取得（任意の campaignId で累計周回・資源別回復・自動売却・経過秒・batchIds・介入履歴を参照）。",
                "재시작 후에도 유지되는 다중 캠페인 원장 조회 (선택적 campaignId로 누적 횟수, 자원별 회복, 자동 판매, 경과 시간, batchIds, 개입 이력 조회).",
            ),
            "inputSchema": {
                "type": "object",
                "properties": {
                    "campaignId": { "type": "string" }
                }
            }
        }),
        json!({
            "name": "fgaa.presets.list",
            "description": locale.pick(
                "列出本地 battle-library.json 中的所有战斗预设组（含 contentHash、技能指令、出卡优先级、助战模式、编队、条件战斗标志）及其当前持久化的 10 项悬浮窗启动选项。",
                "列出本機 battle-library.json 中的所有戰鬥預設組（含 contentHash、技能指令、出卡優先級、助戰模式、編隊、條件戰鬥標誌）及其目前持久化的 10 項懸浮窗啟動選項。",
                "List all local battle-library.json presets (including contentHash, skillCommand, cardPriority, supportMode, party, braveChains, rearrangeCards, hasConditionalBattle) with their persisted 10-field launcher options.",
                "ローカル battle-library.json の全戦闘プリセット（contentHash・スキル手順・カード優先度・サポート設定・編成・条件分岐フラグ付き）と 10 項目の起動オプションを一覧取得。",
                "로컬 battle-library.json의 모든 전투 프리셋(contentHash, 스킬 명령, 카드 우선순위, 서포트 모드, 파티, 조건부 전투 플래그 포함)과 10개 실행 옵션을 조회합니다.",
            ),
            "inputSchema": {
                "type": "object",
                "properties": {}
            }
        }),
        json!({
            "name": "fgaa.presets.get",
            "description": locale.pick(
                "按 presetId 读取单个本地战斗预设组的完整脱敏 battleConfig 详情与当前 10 项启动选项。",
                "依 presetId 讀取單個本機戰鬥預設組的完整脫敏 battleConfig 詳情與目前 10 項啟動選項。",
                "Read full sanitized battleConfig detail and persisted launcherOptions for a single local preset by presetId.",
                "presetId 指定で単一のローカル戦闘プリセットの匿名化済み battleConfig 詳細と起動オプションを取得。",
                "presetId로 단일 로컬 전투 프리셋의 비식별 battleConfig 상세와 실행 옵션을 조회합니다.",
            ),
            "inputSchema": {
                "type": "object",
                "properties": {
                    "presetId": { "type": "string" }
                },
                "required": ["presetId"]
            }
        }),
        json!({
            "name": "fgaa.navigation.get_catalog",
            "description": locale.pick(
                "读取统一导航目录快照（精确到 questKey 的已安装路由、可出发起点、诚实验证等级与过期状态）。",
                "讀取統一導航目錄快照（精確到 questKey 的已安裝路由、可出發起點、誠實驗證等級與過期狀態）。",
                "Read unified navigation catalog snapshot (exact questKey routes, verified starts, honest verification tier, expiry).",
                "統一ナビゲーションカタログスナップショットを取得（questKey 単位の経路・検証済み開始点・検証等級・期限）。",
                "통합 내비게이션 카탈로그 스냅샷 조회 (정확한 questKey 경로, 검증된 시작점, 검증 등급, 만료 여부).",
            ),
            "inputSchema": {
                "type": "object",
                "properties": {}
            }
        }),
        json!({
            "name": "fgaa.diagnostics.runtime",
            "description": locale.pick(
                "按需采集宿主运行期自诊断（进程时长、内存 PSS/RSS、CPU 热点线程、取图计数器与脱敏日志尾，限频 1 次/5 秒）。",
                "按需採集宿主執行期自診斷（程序時長、記憶體 PSS/RSS、CPU 熱點執行緒、取圖計數器與脫敏日誌尾，限頻 1 次／5 秒）。",
                "On-demand sanitized runtime diagnostics (uptime, memory PSS/RSS, top CPU threads, capture counters, and sanitized log tail; 1 req / 5s).",
                "オンデマンドで匿名化ランタイム診断を取得（稼働時間・メモリ PSS/RSS・CPU スレッド・キャプチャ統計・ログ末尾、5秒に1回）。",
                "온디맨드 비식별 런타임 진단 조회 (가동 시간, 메모리 PSS/RSS, CPU 스레드, 캡처 카운터, 로그, 5초당 1회).",
            ),
            "inputSchema": {
                "type": "object",
                "properties": {
                    "instanceId": { "type": "string" }
                }
            }
        }),
        json!({
            "name": "fgaa.settings.get_global",
            "description": locale.pick(
                "只读查询严格白名单化的全局自动化配置与 allowSqRefill 只读镜像（严禁透出密钥或本地路径）。",
                "唯讀查詢嚴格白名單化的全域自動化設定與 allowSqRefill 唯讀鏡像（嚴禁透出金鑰或本機路徑）。",
                "Read-only whitelisted global automation settings for the target server plus read-only allowSqRefill mirror (zero secrets or paths).",
                "厳格なホワイトリストのグローバル自動化設定と allowSqRefill ミラーを取得（機密・パス非公開）。",
                "화이트리스트 전역 자동화 설정 및 allowSqRefill 미러 읽기 전용 조회 (비밀키·경로 제외).",
            ),
            "inputSchema": {
                "type": "object",
                "properties": {
                    "instanceId": { "type": "string" },
                    "server": { "type": "string" }
                }
            }
        }),
        json!({
            "name": "fgaa.navigation.inspect_project_frame",
            "description": locale.pick(
                "只读检视本地已脱敏制作工程帧的结构化 OCR 框与证据（未脱敏含 PII 帧自动拒绝，严禁实机抓屏）。",
                "唯讀檢視本機已脫敏製作工程影格的結構化 OCR 框與證據（未脫敏含 PII 影格自動拒絕，嚴禁實機抓圖）。",
                "Read-only inspection of structured OCR boxes & evidence from a sanitized local authoring project frame (blocks unsanitized PII; never captures live game frames).",
                "匿名化済みローカル制作プロジェクトフレームの構造化 OCR 枠と証拠を読み取り専用で参照（未匿名化 PII は拒否、実機撮影不可）。",
                "비식별화된 로컬 제작 프로젝트 프레임의 구조화 OCR 박스 및 증거 읽기 전용 조회 (미비식별 PII 차단, 실시간 게임 캡처 불가).",
            ),
            "inputSchema": {
                "type": "object",
                "properties": {
                    "projectId": { "type": "string" },
                    "frameId": { "type": "string" }
                },
                "required": ["projectId", "frameId"]
            }
        }),
    ];

    if screenshot_globally_enabled
        && client
            .require(ActionPermission::ReadTraceSnapshot)
            .is_ok()
    {
        tools.push(json!({
            "name": "fgaa.run.get_screenshot",
            "description": locale.pick(
                "按需获取实时 PNG 截图（Base64 编码，受全局开关、安全通道检查、虚拟屏防回退与 PNG 元数据清除保护；支持 fresh=true 强制拉取最新帧）。",
                "按需取得即時 PNG 截圖（Base64 編碼，受全域開關、安全通道檢查、虛擬螢幕防回退與 PNG 中繼資料清除保護；支援 fresh=true 強制拉取最新影格）。",
                "On-demand live PNG screenshot (base64, protected by global opt-in, safety channel checks, virtual-display guard, and PNG metadata stripping; supports fresh=true).",
                "ライブ PNG スクリーンショットを取得（Base64、全体スイッチ・安全チェック・仮想ディスプレイ保護・PNG メタデータ除去付き、fresh=true 対応）。",
                "실시간 PNG 스크린샷 온디맨드 조회 (Base64, 전역 스위치·안전 채널 검사·가상 디스플레이 보호·PNG 메타데이터 제거 적용, fresh=true 지원).",
            ),
            "inputSchema": {
                "type": "object",
                "properties": {
                    "instanceId": { "type": "string" },
                    "expectedConnectionGeneration": { "type": "integer" },
                    "fresh": { "type": "boolean" }
                }
            }
        }));
        tools.push(json!({
            "name": "fgaa.run.get_trace_snapshot",
            "description": locale.pick(
                "按需获取指定战斗记录的 PNG 快照（Base64 编码，受全局开关、权限校验与 PNG 元数据清除保护）。",
                "按需取得指定戰鬥記錄的 PNG 快照（Base64 編碼，受全域開關、權限校驗與 PNG 中繼資料清除保護）。",
                "On-demand protected PNG snapshot for a battle record (base64, protected by opt-in, permission check, and PNG metadata stripping).",
                "戦闘記録の保護済み PNG スナップショットを取得（Base64、全体スイッチ・権限検証・PNG メタデータ除去付き）。",
                "전투 기록의 보호된 PNG 스냅샷 온디맨드 조회 (Base64, 전역 스위치·권한 검증·PNG 메타데이터 제거 적용).",
            ),
            "inputSchema": {
                "type": "object",
                "properties": {
                    "runId": { "type": "string" },
                    "snapshotId": { "type": "string" }
                },
                "required": ["runId", "snapshotId"]
            }
        }));
    }

    if client.require(ActionPermission::LaunchGame).is_ok() {
        tools.push(json!({
            "name": "fgaa.run.launch_game",
            "description": locale.pick(
                "自动启动 FGO 游戏并准备自动化运行环境。mode 省略或为 \"auto\" 时优先使用后台虚拟屏，不可用时自动回退至悬浮窗并在主屏幕启动游戏；也可显式指定 \"virtual\"（仅后台虚拟屏）或 \"overlay\"（悬浮窗并在主屏幕启动，兼容别名 \"floating\"）。桌面端通过已连接的 ADB 启动游戏。",
                "自動啟動 FGO 遊戲並準備自動化執行環境。mode 省略或為 \"auto\" 時優先使用背景虛擬螢幕，不可用時自動回退至懸浮窗並在主螢幕啟動遊戲；也可顯式指定 \"virtual\"（僅背景虛擬螢幕）或 \"overlay\"（懸浮窗並在主螢幕啟動，相容別名 \"floating\"）。桌面端透過已連線的 ADB 啟動遊戲。",
                "Auto-launch FGO and prepare the automation environment. Omit mode or pass \"auto\" to prefer a background virtual display and fall back to floating overlay on the main screen; or explicitly choose \"virtual\" (background virtual display only) or \"overlay\" (floating overlay + main screen launch; alias \"floating\"). Desktop launches via connected ADB.",
                "FGO を自動起動して自動化環境を準備します。mode を省略または \"auto\" にするとバックグラウンド仮想ディスプレイを優先し、利用不可時はフローティング操作ボタン付きでメイン画面に起動します。\"virtual\"（仮想ディスプレイ専用）や \"overlay\"（フローティング＋メイン画面、別名 \"floating\"）も明示指定可能です。デスクトップ版は接続済み ADB で起動します。",
                "FGO 게임을 자동 실행하고 자동화 환경을 준비합니다. mode를 생략하거나 \"auto\"로 지정하면 백그라운드 가상 디스플레이를 우선 사용하고 불가 시 플로팅 오버레이와 함께 메인 화면에서 실행합니다. \"virtual\"(가상 디스플레이 전용) 또는 \"overlay\"(플로팅 오버레이+메인 화면, 별칭 \"floating\")도 명시할 수 있으며, 데스크톱에서는 연결된 ADB로 실행합니다.",
            ),
            "inputSchema": {
                "type": "object",
                "properties": {
                    "instanceId": { "type": "string" },
                    "mode": {
                        "type": "string",
                        "enum": ["auto", "virtual", "overlay", "floating"],
                        "default": "auto"
                    },
                    "backend": {
                        "type": "string",
                        "enum": ["auto", "virtual_shizuku", "local_shizuku", "local_accessibility"]
                    },
                    "server": { "type": "string" },
                    "packageName": { "type": "string" },
                    "forceRecreate": { "type": "boolean", "default": false },
                    "autoEnterTerminal": { "type": "boolean", "default": false },
                    "maxWaitSecs": { "type": "integer", "minimum": 1, "maximum": 180 }
                }
            }
        }));
        tools.push(json!({
            "name": "fgaa.run.release_display",
            "description": locale.pick(
                "主动停止采集并释放当前 Android 后台虚拟屏会话（任务运行中将返回 409 TASK_RUNNING）。",
                "主動停止擷取並釋放目前 Android 背景虛擬螢幕工作階段（任務執行中將回傳 409 TASK_RUNNING）。",
                "Stop capture and tear down the active Android virtual display session (returns 409 TASK_RUNNING if a task is active).",
                "キャプチャを停止してアクティブな Android 仮想ディスプレイを解放します（タスク実行中は 409 TASK_RUNNING）。",
                "캡처를 중지하고 활성 Android 가상 디스플레이 세션을 해제합니다 (작업 실행 중이면 409 TASK_RUNNING 반환).",
            ),
            "inputSchema": {
                "type": "object",
                "properties": {
                    "instanceId": { "type": "string" }
                }
            }
        }));
    }

    if client.require(ActionPermission::Pause).is_ok() {
        tools.extend([
            json!({
                "name": "fgaa.run.pause",
                "description": locale.pick(
                    "请求暂停当前运行中的任务（返回 202 与 commandId）。",
                    "請求暫停目前執行中的任務（回傳 202 與 commandId）。",
                    "Request pause on the active run (returns 202 and commandId).",
                    "実行中のタスクの一時停止を要求（202 と commandId を返却）。",
                    "실행 중인 작업 일시정지 요청 (202 및 commandId 반환).",
                ),
                "inputSchema": {
                    "type": "object",
                    "properties": {
                        "instanceId": { "type": "string" },
                        "expectedControlEpoch": { "type": "integer" }
                    }
                }
            }),
            json!({
                "name": "fgaa.run.resume",
                "description": locale.pick(
                    "仅恢复由当前 MCP 客户端发起的暂停（若为本机暂停、安全暂停或自动恢复占用则返回 409）。",
                    "僅恢復由目前 MCP 用戶端發起的暫停（若為本機暫停、安全暫停或自動恢復佔用則回傳 409）。",
                    "Resume ONLY a pause created by this MCP client (409 on local, safety, or auto-recovery pause).",
                    "この MCP クライアントが開始した一時停止のみ解除（ローカル・安全・自動リカバリ中は 409）。",
                    "현재 MCP 클라이언트가 시작한 일시정지만 해제 (로컬/안전/자동 복구 중에는 409).",
                ),
                "inputSchema": {
                    "type": "object",
                    "properties": {
                        "instanceId": { "type": "string" },
                        "expectedControlEpoch": { "type": "integer" }
                    }
                }
            }),
            json!({
                "name": "fgaa.run.finish_current_battle",
                "description": locale.pick(
                    "设置完成当前战斗后自动停止（stopAfterRun）。",
                    "設定完成目前戰鬥後自動停止（stopAfterRun）。",
                    "Request stopAfterRun for the current battle.",
                    "現在の戦闘終了後に自動停止（stopAfterRun）を設定。",
                    "현재 전투 종료 후 자동 중지(stopAfterRun) 요청.",
                ),
                "inputSchema": {
                    "type": "object",
                    "properties": { "instanceId": { "type": "string" } }
                }
            }),
            json!({
                "name": "fgaa.run.stop_queue_after_battle",
                "description": locale.pick(
                    "在当前战斗结束后平稳清空后续队列。",
                    "在目前戰鬥結束後平穩清空後續佇列。",
                    "Cleanly stop remaining queue items after the current battle finishes.",
                    "現在の戦闘終了後に後続キューを正常終了として停止。",
                    "현재 전투 종료 후 남은 대기열을 깔끔하게 중지.",
                ),
                "inputSchema": {
                    "type": "object",
                    "properties": { "instanceId": { "type": "string" } }
                }
            }),
            json!({
                "name": "fgaa.run.recover",
                "description": locale.pick(
                    "发送绑定画面序号（expectedSceneEpoch）的受控枚举恢复指令（dismiss_modal 配合 buttonIndex、retry_support、withdraw_battle 或 continue_without_click），永久禁止原始 x/y 坐标。",
                    "送出綁定畫面序號（expectedSceneEpoch）的受控列舉恢復指令（dismiss_modal 配合 buttonIndex、retry_support、withdraw_battle 或 continue_without_click），永久禁止原始 x/y 座標。",
                    "Dispatch sceneEpoch-bound enum recovery (dismiss_modal with buttonIndex, retry_support, withdraw_battle, or continue_without_click). Raw x/y coordinates are forbidden.",
                    "expectedSceneEpoch に連動した安全な列挙リカバリ（dismiss_modal + buttonIndex、retry_support、withdraw_battle、continue_without_click）を送信。生座標は禁止。",
                    "expectedSceneEpoch에 바인딩된 안전 열거형 복구(dismiss_modal + buttonIndex, retry_support, withdraw_battle, continue_without_click) 전송. 원시 x/y 좌표 금지.",
                ),
                "inputSchema": {
                    "type": "object",
                    "properties": {
                        "instanceId": { "type": "string" },
                        "action": { "type": "string", "enum": ["dismiss_modal", "retry_support", "withdraw_battle", "continue_without_click"] },
                        "buttonIndex": { "type": "integer", "minimum": 0 },
                        "expectedControlEpoch": { "type": "integer" },
                        "expectedSceneEpoch": { "type": "integer" }
                    },
                    "required": ["action", "expectedSceneEpoch"]
                }
            }),
            json!({
                "name": "fgaa.sim.run",
                "description": locale.pick(
                    "构造确定性战斗数据包并运行无头 Laplace 离线模拟（不可用时返回 503 SIMULATOR_UNAVAILABLE 及输入指纹/缓存）。",
                    "建構確定性戰鬥資料包並執行無頭 Laplace 離線模擬（不可用時回傳 503 SIMULATOR_UNAVAILABLE 及輸入指紋／快取）。",
                    "Build deterministic battle bundle & run headless Laplace offline simulation (returns 503 SIMULATOR_UNAVAILABLE with fingerprint/cache if unavailable).",
                    "決定論的バトルバンドルを生成してヘッドレス Laplace オフライン模擬を実行（不可時は指紋・キャッシュ付きで 503 SIMULATOR_UNAVAILABLE）。",
                    "결정론적 전투 번들을 구성해 헤드리스 Laplace 오프라인 시뮬레이션 실행 (불가 시 지문/캐시와 함께 503 SIMULATOR_UNAVAILABLE).",
                ),
                "inputSchema": {
                    "type": "object",
                    "properties": {
                        "region": { "type": "string" },
                        "planId": { "type": "string" },
                        "formation": { "type": "object" },
                        "irPlan": { "type": "object" },
                        "questRef": { "type": "object" },
                        "customQuestPhase": { "type": "object" },
                        "scenarios": { "type": "array" }
                    },
                    "required": ["formation"]
                }
            }),
            json!({
                "name": "fgaa.presets.update_launcher_options",
                "description": locale.pick(
                    "更新指定战斗预设组的持久化 10 项启动选项（回体资源与次数、等待自然回体、场次/素材/礼装上限、自动导航；与 Android 悬浮窗实时共享）。",
                    "更新指定戰鬥預設組的持久化 10 項啟動選項（回體資源與次數、等待自然回體、場次／素材／禮裝上限、自動導覽；與 Android 懸浮窗即時共享）。",
                    "Update persisted 10-field launcher options for a battle preset (refill resource/count, AP regen wait, run/material/CE limits, quest navigation; shared live with Android overlay).",
                    "指定した戦闘プリセットの 10 項目起動オプションを更新（回復資源・回数、AP 回復待機、周回・素材・礼装上限、クエスト移動。Android オーバーレイと即時共有）。",
                    "지정된 전투 프리셋의 10개 실행 옵션을 업데이트합니다 (회복 자원/횟수, AP 자연 회복 대기, 횟수/소재/예장 상한, 퀘스트 이동. Android 오버레이와 실시간 공유).",
                ),
                "inputSchema": {
                    "type": "object",
                    "properties": {
                        "presetId": { "type": "string" },
                        "refillResource": { "type": "string", "enum": ["none", "Copper", "Bronze", "Silver", "Gold", "SQ"] },
                        "refillCount": { "type": "integer", "minimum": 0, "maximum": 999 },
                        "waitForApRegeneration": { "type": "boolean" },
                        "shouldLimitRuns": { "type": "boolean" },
                        "limitRuns": { "type": "integer", "minimum": 1, "maximum": 999 },
                        "shouldLimitMats": { "type": "boolean" },
                        "limitMats": { "type": "integer", "minimum": 1, "maximum": 999 },
                        "shouldLimitCes": { "type": "boolean" },
                        "limitCes": { "type": "integer", "minimum": 1, "maximum": 999 },
                        "navigateQuest": { "type": "boolean" }
                    },
                    "required": ["presetId"]
                }
            }),
            json!({
                "name": "fgaa.config.validate_patch",
                "description": locale.pick(
                    "对白名单内的 battleConfigPatch 执行五层预校验并签发 validationId。",
                    "對白名單內的 battleConfigPatch 執行五層預校驗並簽發 validationId。",
                    "Run 5-layer dry-run validation on a whitelisted battleConfigPatch and issue validationId.",
                    "許可リスト内の battleConfigPatch を 5 段階事前検証して validationId を発行。",
                    "허용 목록 내 battleConfigPatch에 대해 5단계 사전 검증을 실행하고 validationId 발급.",
                ),
                "inputSchema": {
                    "type": "object",
                    "properties": {
                        "instanceId": { "type": "string" },
                        "patchJson": { "type": "string" }
                    },
                    "required": ["patchJson"]
                }
            }),
            json!({
                "name": "fgaa.config.save_draft",
                "description": locale.pick(
                    "将通过预校验的候选配置保存到隔离草稿箱 agent-drafts/。",
                    "將通過預校驗的候選設定儲存到隔離草稿箱 agent-drafts/。",
                    "Save a validated candidate configuration to isolated agent-drafts/.",
                    "検証済みの候補設定を隔離フォルダ agent-drafts/ に保存。",
                    "사전 검증을 통과한 후보 설정을 격리 폴더 agent-drafts/에 저장.",
                ),
                "inputSchema": {
                    "type": "object",
                    "properties": {
                        "validationId": { "type": "string" },
                        "title": { "type": "string" }
                    },
                    "required": ["validationId"]
                }
            }),
            json!({
                "name": "fgaa.config.stage_patch",
                "description": locale.pick(
                    "凭 validationId 暂存局间生效（next_run）的战斗配置补丁。",
                    "憑 validationId 暫存局間生效（next_run）的戰鬥設定補丁。",
                    "Stage a validated next_run battle config patch via validationId.",
                    "validationId を用いて検証済み next_run 戦闘設定パッチをステージング。",
                    "validationId로 검증된 next_run 전투 설정 패치를 다음 전투에 적용 예약.",
                ),
                "inputSchema": {
                    "type": "object",
                    "properties": {
                        "instanceId": { "type": "string" },
                        "validationId": { "type": "string" }
                    },
                    "required": ["validationId"]
                }
            }),
            json!({
                "name": "fgaa.config.withdraw_patch",
                "description": locale.pick(
                    "撤回本客户端尚未生效的局间暂存补丁。",
                    "撤回本用戶端尚未生效的局間暫存補丁。",
                    "Withdraw own pending staged patch.",
                    "このクライアントが予約した未適用パッチを取り消し。",
                    "현재 클라이언트가 예약한 미적용 패치 철회.",
                ),
                "inputSchema": {
                    "type": "object",
                    "properties": {
                        "instanceId": { "type": "string" },
                        "patchId": { "type": "string" }
                    },
                    "required": ["patchId"]
                }
            }),
        ]);
    }

    if fallback_input_globally_enabled
        && client
            .require(ActionPermission::FallbackManualInput)
            .is_ok()
    {
        tools.push(json!({
            "name": "fgaa.run.fallback_input",
            "description": locale.pick(
                "发送受控兜底手动操作（tap / swipe / back，坐标使用 0..1 归一化比例，需提供最新 expectedControlEpoch 与 expectedSceneEpoch，仅在暂停或弹窗/卡死阻塞时可用）。",
                "送出受控備援手動操作（tap / swipe / back，座標使用 0..1 歸一化比例，須提供最新 expectedControlEpoch 與 expectedSceneEpoch，僅在暫停或彈窗／卡死阻塞時可用）。",
                "Dispatch guarded fallback manual input (tap / swipe / back using normalized 0..1 coords; requires expectedControlEpoch and expectedSceneEpoch; only allowed when paused or modal/stalled).",
                "安全保護付きの補助手動操作（tap / swipe / back、正規化座標 0..1、expectedControlEpoch と expectedSceneEpoch 必須、一時停止または停止状態のみ許可）。",
                "안전 보호 보조 수동 입력 전송 (tap / swipe / back, 정규화 좌표 0..1, expectedControlEpoch 및 expectedSceneEpoch 필수, 일시정지 또는 팝업/멈춤 상태에서만 허용).",
            ),
            "inputSchema": {
                "type": "object",
                "properties": {
                    "instanceId": { "type": "string" },
                    "kind": { "type": "string", "enum": ["tap", "swipe", "back"] },
                    "x": { "type": "number", "minimum": 0.0, "maximum": 1.0 },
                    "y": { "type": "number", "minimum": 0.0, "maximum": 1.0 },
                    "x1": { "type": "number", "minimum": 0.0, "maximum": 1.0 },
                    "y1": { "type": "number", "minimum": 0.0, "maximum": 1.0 },
                    "x2": { "type": "number", "minimum": 0.0, "maximum": 1.0 },
                    "y2": { "type": "number", "minimum": 0.0, "maximum": 1.0 },
                    "durationMs": { "type": "integer", "minimum": 50, "maximum": 3000 },
                    "expectedControlEpoch": { "type": "integer" },
                    "expectedSceneEpoch": { "type": "integer" },
                    "expectedConnectionGeneration": { "type": "integer" },
                    "reason": { "type": "string" }
                },
                "required": ["kind", "expectedControlEpoch", "expectedSceneEpoch"]
            }
        }));
    }

    if client.require(ActionPermission::CancelRun).is_ok() {
        tools.push(json!({
            "name": "fgaa.run.cancel",
            "description": locale.pick(
                "安全终止当前实例正在运行的任务（仅限高级操作角色）。",
                "安全終止目前實例正在執行的任務（僅限進階操作角色）。",
                "Safely cancel the active run on this instance (operator only).",
                "このインスタンスで実行中のタスクを安全にキャンセル（オペレーター専用）。",
                "이 인스턴스에서 실행 중인 작업을 안전하게 취소 (고급 제어 역할 전용).",
            ),
            "inputSchema": {
                "type": "object",
                "properties": { "instanceId": { "type": "string" } }
            }
        }));
    }

    if client.require(ActionPermission::ControlDisplay).is_ok() {
        tools.push(json!({
            "name": "fgaa.display.screensaver",
            "description": locale.pick(
                "切换 Android 虚拟屏应用内省电黑屏（仅 Android 虚拟屏活跃时生效，桌面端返回 422 UNSUPPORTED_PLATFORM）。",
                "切換 Android 虛擬螢幕應用內省電黑屏（僅 Android 虛擬螢幕活躍時生效，桌面端回傳 422 UNSUPPORTED_PLATFORM）。",
                "Toggle Android virtual display in-app black screensaver (active Android virtual display only; 422 UNSUPPORTED_PLATFORM on desktop).",
                "Android 仮想ディスプレイのアプリ内省電ブラックスクリーンを切替（デスクトップは 422 UNSUPPORTED_PLATFORM）。",
                "Android 가상 디스플레이 앱 내 절전 화면 전환 (데스크톱은 422 UNSUPPORTED_PLATFORM).",
            ),
            "inputSchema": {
                "type": "object",
                "properties": {
                    "instanceId": { "type": "string" },
                    "enabled": { "type": "boolean" }
                },
                "required": ["enabled"]
            }
        }));
    }

    if client.require(ActionPermission::SkipStory).is_ok() {
        tools.push(json!({
            "name": "fgaa.run.skip_story",
            "description": locale.pick(
                "受控两步跳过剧情（仅空闲态或弹窗/仲裁暂停下生效；强制核验右上角 SKIP 与确认弹窗，未核验零点击并返回 409 SKIP_BUTTON_NOT_FOUND）。",
                "受控兩步跳過劇情（僅閒置態或彈窗／仲裁暫停下生效；強制核驗右上角 SKIP 與確認彈窗，未核驗零點擊並回傳 409 SKIP_BUTTON_NOT_FOUND）。",
                "Controlled 2-step story skip (idle/modal/arbitration-paused only; positively verifies SKIP button and confirm dialog, else 409 SKIP_BUTTON_NOT_FOUND with zero clicks).",
                "安全な 2 段階ストーリースキップ（待機・モーダル・調停一時停止中のみ。SKIP と確認を検証し未確認時はクリックせず 409）。",
                "안전한 2단계 스토리 스킵 (대기/팝업/중재 일시정지 전용. SKIP·확인 검증 실패 시 무클릭 409).",
            ),
            "inputSchema": {
                "type": "object",
                "properties": {
                    "instanceId": { "type": "string" }
                }
            }
        }));
    }

    if client
        .require(ActionPermission::StartDeclarativeBatch)
        .is_ok()
    {
        tools.push(json!({
            "name": "fgaa.batch.start",
            "description": locale.pick(
                "启动已预授权的声明式连续刷本批次（需高级操作角色并开启 allowDeclarativeBatchStart）。",
                "啟動已預授權的宣告式連續刷本批次（需進階操作角色並開啟 allowDeclarativeBatchStart）。",
                "Start a declarative pre-authorized farming batch (requires operator + allowDeclarativeBatchStart).",
                "事前承認済みの宣言的周回バッチを開始（オペレーター権限と allowDeclarativeBatchStart が必要）。",
                "사전 승인된 선언형 연속 파밍 배치 시작 (고급 제어 역할 및 allowDeclarativeBatchStart 필요).",
            ),
            "inputSchema": {
                "type": "object",
                "properties": {
                    "instanceId": { "type": "string" },
                    "campaignId": { "type": "string" },
                    "presetId": { "type": "string" },
                    "profileId": { "type": "string" },
                    "region": { "type": "string" },
                    "refillPriorityQueue": { "type": "array", "items": { "type": "string" } },
                    "resourceLimits": { "type": "object" },
                    "stopConditions": { "type": "object" },
                    "refillResource": { "type": "string", "enum": ["none", "Copper", "Bronze", "Silver", "Gold", "SQ"] },
                    "refillCount": { "type": "integer", "minimum": 0, "maximum": 999 },
                    "waitForApRegeneration": { "type": "boolean" },
                    "shouldLimitRuns": { "type": "boolean" },
                    "limitRuns": { "type": "integer", "minimum": 1, "maximum": 999 },
                    "shouldLimitMats": { "type": "boolean" },
                    "limitMats": { "type": "integer", "minimum": 1, "maximum": 999 },
                    "shouldLimitCes": { "type": "boolean" },
                    "limitCes": { "type": "integer", "minimum": 1, "maximum": 999 },
                    "navigateQuest": { "type": "boolean" },
                    "autoLaunchGame": { "type": "boolean", "default": false },
                    "launchMode": {
                        "type": "string",
                        "enum": ["auto", "virtual", "overlay", "floating"],
                        "default": "auto"
                    },
                    "launchPackageName": { "type": "string" },
                    "overridePatchValidationId": { "type": "string" }
                },
                "required": ["presetId"]
            }
        }));
        tools.push(json!({
            "name": "fgaa.batch.adjust_active",
            "description": locale.pick(
                "在线调整当前活跃批次的 limitRuns 与 refillCount（绑定 expectedControlEpoch，绝不重置已消耗计数，若涉及圣晶石仍强制校验本机 allowSqRefill）。",
                "線上調整目前活躍批次的 limitRuns 與 refillCount（綁定 expectedControlEpoch，絕不重設已消耗計數，若涉及聖晶石仍強制校驗本機 allowSqRefill）。",
                "Online adjust limitRuns / refillCount on the active batch (bound to expectedControlEpoch, never resets consumed, strictly enforces local-UI allowSqRefill).",
                "実行中バッチの limitRuns／refillCount をオンライン調整（expectedControlEpoch 連動・消費数保持・聖晶石ローカルスイッチ厳守）。",
                "실행 중인 배치의 limitRuns/refillCount 온라인 조정 (expectedControlEpoch 검증, 소비 횟수 유지, 로컬 성정석 스위치 엄격 적용).",
            ),
            "inputSchema": {
                "type": "object",
                "properties": {
                    "instanceId": { "type": "string" },
                    "expectedControlEpoch": { "type": "integer" },
                    "limitRuns": { "type": "integer", "minimum": 1, "maximum": 999 },
                    "refillCount": { "type": "integer", "minimum": 0, "maximum": 999 },
                    "reason": { "type": "string" }
                },
                "required": ["expectedControlEpoch"]
            }
        }));
    }

    tools
}

pub async fn handle_mcp_post(
    runtime: Arc<AgentConsoleRuntime>,
    dispatcher: Arc<dyn AgentControlDispatcher>,
    tracker: Arc<McpSessionTracker>,
    default_instance_id: String,
    query_lang: Option<String>,
    headers: HeaderMap,
    body: String,
) -> impl IntoResponse {
    let bearer_token = extract_bearer_token(&headers).unwrap_or("").to_string();
    let client = match authenticate_mcp(&runtime, &headers) {
        Ok(c) => c,
        Err(resp) => return resp.into_response(),
    };

    let req: JsonRpcRequest = match serde_json::from_str::<JsonRpcRequest>(&body) {
        Ok(r) if r.jsonrpc == "2.0" => r,
        _ => {
            return (
                StatusCode::BAD_REQUEST,
                Json(json!({
                    "jsonrpc": "2.0",
                    "id": null,
                    "error": { "code": -32600, "message": "Invalid JSON-RPC 2.0 request" }
                })),
            )
                .into_response();
        }
    };

    let req_id = req.id.clone().unwrap_or(Value::Null);

    match req.method.as_str() {
        "initialize" => {
            let mcp_session_id = tracker.create(&client.client_id);
            let mut resp_headers = HeaderMap::new();
            if let Ok(hv) = mcp_session_id.parse() {
                resp_headers.insert("mcp-session-id", hv);
            }
            (
                StatusCode::OK,
                resp_headers,
                Json(json!({
                    "jsonrpc": "2.0",
                    "id": req_id,
                    "result": {
                        "protocolVersion": MCP_PROTOCOL_VERSION,
                        "capabilities": { "tools": { "listChanged": false } },
                        "serverInfo": {
                            "name": "fgaa-agent-console",
                            "version": "1.0.0"
                        }
                    }
                })),
            )
                .into_response()
        }
        "notifications/initialized" => StatusCode::ACCEPTED.into_response(),
        "ping" => (
            StatusCode::OK,
            Json(json!({ "jsonrpc": "2.0", "id": req_id, "result": {} })),
        )
            .into_response(),
        "tools/list" => {
            let locale = resolve_request_locale(&runtime, query_lang.as_deref(), &headers);
            let tools = build_allowed_tools(
                &client,
                runtime.get_screenshot_settings().enabled,
                runtime.is_fallback_input_enabled(),
                locale,
            );
            (
                StatusCode::OK,
                Json(json!({
                    "jsonrpc": "2.0",
                    "id": req_id,
                    "result": { "tools": tools }
                })),
            )
                .into_response()
        }
        "tools/call" => {
            let tool_name = req
                .params
                .get("name")
                .and_then(|v| v.as_str())
                .unwrap_or("");
            let args = req
                .params
                .get("arguments")
                .cloned()
                .unwrap_or_else(|| json!({}));

            // Explicitly block privileged / AI-6 / raw-input / SQ-policy-relaxation tool names even if probed directly.
            if matches!(
                tool_name,
                "game.capture"
                    | "game.click"
                    | "ai6.recover"
                    | "fgaa.refill.sq"
                    | "fgaa.budget.set_sq_policy"
                    | "fgaa.fallback_input.set_policy"
            ) || tool_name.starts_with("ai6.")
            {
                runtime.audit.record_security_event(
                    "mcp_tool_forbidden",
                    "denied",
                    403,
                    Some(&client.client_id),
                    "mcp_client",
                    None,
                    None,
                    &format!("tool={tool_name}"),
                );
                return (
                    StatusCode::OK,
                    Json(json!({
                        "jsonrpc": "2.0",
                        "id": req_id,
                        "error": {
                            "code": -32003,
                            "message": format!("Tool '{tool_name}' is permanently forbidden for MCP clients")
                        }
                    })),
                )
                    .into_response();
            }

            let requested_instance = args.get("instanceId").and_then(|v| v.as_str());
            let instance_id = resolve_instance_id_with_default(
                dispatcher.as_ref(),
                requested_instance,
                &default_instance_id,
            );
            let session = mcp_as_session(&client);

            let tool_result = dispatch_mcp_tool(
                &runtime,
                &dispatcher,
                &client,
                &session,
                &bearer_token,
                &instance_id,
                tool_name,
                &args,
            )
            .await;

            match tool_result {
                Ok(data) => (
                    StatusCode::OK,
                    Json(json!({
                        "jsonrpc": "2.0",
                        "id": req_id,
                        "result": {
                            "content": [{
                                "type": "text",
                                "text": serde_json::to_string(&data).unwrap_or_default()
                            }],
                            "structuredContent": data,
                            "isError": false
                        }
                    })),
                )
                    .into_response(),
                Err((code, msg)) => (
                    StatusCode::OK,
                    Json(json!({
                        "jsonrpc": "2.0",
                        "id": req_id,
                        "result": {
                            "content": [{
                                "type": "text",
                                "text": format!("{code}: {msg}")
                            }],
                            "isError": true
                        }
                    })),
                )
                    .into_response(),
            }
        }
        other => (
            StatusCode::OK,
            Json(json!({
                "jsonrpc": "2.0",
                "id": req_id,
                "error": { "code": -32601, "message": format!("Method '{other}' not found") }
            })),
        )
            .into_response(),
    }
}

pub async fn handle_mcp_get(
    runtime: Arc<AgentConsoleRuntime>,
    headers: HeaderMap,
) -> impl IntoResponse {
    match authenticate_mcp(&runtime, &headers) {
        Ok(client) => (
            StatusCode::OK,
            Json(json!({
                "protocol": "mcp-streamable-http",
                "protocolVersion": MCP_PROTOCOL_VERSION,
                "clientId": client.client_id,
                "role": client.role
            })),
        )
            .into_response(),
        Err(resp) => resp.into_response(),
    }
}

pub async fn handle_mcp_delete(
    runtime: Arc<AgentConsoleRuntime>,
    tracker: Arc<McpSessionTracker>,
    headers: HeaderMap,
) -> impl IntoResponse {
    let client = match authenticate_mcp(&runtime, &headers) {
        Ok(c) => c,
        Err(resp) => return resp.into_response(),
    };
    let sid = headers
        .get("mcp-session-id")
        .and_then(|v| v.to_str().ok())
        .unwrap_or("");
    let removed = tracker.delete(sid, &client.client_id);
    (
        StatusCode::OK,
        Json(json!({ "closed": removed, "sessionId": sid })),
    )
        .into_response()
}

#[allow(clippy::too_many_arguments)]
async fn dispatch_mcp_tool(
    runtime: &Arc<AgentConsoleRuntime>,
    dispatcher: &Arc<dyn AgentControlDispatcher>,
    client: &AuthenticatedMcpClient,
    session: &AuthenticatedSession,
    bearer_token: &str,
    instance_id: &str,
    tool_name: &str,
    args: &Value,
) -> Result<Value, (u16, String)> {
    let expected_control_epoch = args.get("expectedControlEpoch").and_then(|v| v.as_u64());
    let preconditions = PreconditionExpectation {
        expected_control_epoch,
        expected_run_config_revision: args.get("expectedRunConfigRevision").and_then(|v| v.as_u64()),
        expected_connection_generation: args
            .get("expectedConnectionGeneration")
            .and_then(|v| v.as_u64()),
    };

    match tool_name {
        "fgaa.run.get_status" => {
            runtime
                .audit
                .record_read_hit(&session.session_id, "mcp:fgaa.run.get_status");
            let (snap, live_current, live_instances) =
                build_live_snapshot(runtime, dispatcher.as_ref(), instance_id);
            let mut val = serde_json::to_value(&snap).unwrap_or_default();
            if let Some(obj) = val.as_object_mut() {
                if let Some(ref live) = live_current {
                    obj.insert("running".into(), json!(live.running));
                    obj.insert("resourceLoaded".into(), json!(live.resource_loaded));
                    obj.insert("controllerKind".into(), json!(live.controller_kind));
                }
                obj.insert(
                    "availableInstances".into(),
                    serde_json::to_value(&live_instances).unwrap_or_else(|_| json!([])),
                );
            }
            Ok(val)
        }
        "fgaa.run.list_incidents" => {
            runtime
                .audit
                .record_read_hit(&session.session_id, "mcp:fgaa.run.list_incidents");
            let page = runtime.snapshots.query_incidents(
                args.get("profileId").and_then(|v| v.as_str()),
                args.get("region").and_then(|v| v.as_str()),
                args.get("offset").and_then(|v| v.as_u64()).unwrap_or(0) as usize,
                args.get("limit").and_then(|v| v.as_u64()).unwrap_or(20) as usize,
            );
            Ok(serde_json::to_value(page).unwrap_or_default())
        }
        "fgaa.run.detect_screen" => {
            execute_detect_screen(runtime, dispatcher, session, instance_id)
                .await
                .map_err(|(s, body)| (s.as_u16(), body.to_string()))
        }
        "fgaa.run.release_display" => {
            execute_release_display(runtime, dispatcher, session, instance_id)
                .await
                .map(|(_, body)| body)
                .map_err(|(s, body)| (s.as_u16(), body.to_string()))
        }
        "fgaa.run.launch_game" => {
            execute_launch_game_value(runtime, dispatcher, session, instance_id, args)
                .await
                .map(|(_, body)| body)
                .map_err(|(s, body)| (s.as_u16(), body.to_string()))
        }
        "fgaa.run.pause" => {
            client
                .require(ActionPermission::Pause)
                .map_err(|e| (e.http_status(), e.to_string()))?;
            execute_control_action(
                runtime,
                dispatcher,
                session,
                instance_id,
                ExternalControlRequest::Pause,
                preconditions,
                None,
            )
            .await
            .map(|(_, body)| body)
            .map_err(|(s, body)| (s.as_u16(), body.to_string()))
        }
        "fgaa.run.resume" => {
            client
                .require(ActionPermission::ResumeOwn)
                .map_err(|e| (e.http_status(), e.to_string()))?;
            execute_control_action(
                runtime,
                dispatcher,
                session,
                instance_id,
                ExternalControlRequest::Resume,
                preconditions,
                None,
            )
            .await
            .map(|(_, body)| body)
            .map_err(|(s, body)| (s.as_u16(), body.to_string()))
        }
        "fgaa.run.finish_current_battle" => {
            client
                .require(ActionPermission::FinishCurrentBattle)
                .map_err(|e| (e.http_status(), e.to_string()))?;
            execute_control_action(
                runtime,
                dispatcher,
                session,
                instance_id,
                ExternalControlRequest::FinishCurrentBattle,
                preconditions,
                None,
            )
            .await
            .map(|(_, body)| body)
            .map_err(|(s, body)| (s.as_u16(), body.to_string()))
        }
        "fgaa.run.stop_queue_after_battle" => {
            client
                .require(ActionPermission::StopQueueAfterBattle)
                .map_err(|e| (e.http_status(), e.to_string()))?;
            execute_control_action(
                runtime,
                dispatcher,
                session,
                instance_id,
                ExternalControlRequest::StopQueueAfterBattle,
                preconditions,
                None,
            )
            .await
            .map(|(_, body)| body)
            .map_err(|(s, body)| (s.as_u16(), body.to_string()))
        }
        "fgaa.run.cancel" => {
            client
                .require(ActionPermission::CancelRun)
                .map_err(|e| (e.http_status(), e.to_string()))?;
            execute_control_action(
                runtime,
                dispatcher,
                session,
                instance_id,
                ExternalControlRequest::CancelRun,
                preconditions,
                None,
            )
            .await
            .map(|(_, body)| body)
            .map_err(|(s, body)| (s.as_u16(), body.to_string()))
        }
        "fgaa.config.validate_patch" => {
            client
                .require(ActionPermission::ValidateAndDraft)
                .map_err(|e| (e.http_status(), e.to_string()))?;
            let raw = args
                .get("patchJson")
                .and_then(|v| v.as_str())
                .ok_or_else(|| (422, "Missing patchJson string".to_string()))?;
            execute_validate_patch(runtime, dispatcher, session, instance_id, raw)
                .await
                .map(|rec| serde_json::to_value(rec).unwrap_or_default())
                .map_err(|(s, body)| (s.as_u16(), body.to_string()))
        }
        "fgaa.config.save_draft" => {
            client
                .require(ActionPermission::ValidateAndDraft)
                .map_err(|e| (e.http_status(), e.to_string()))?;
            let vid = args
                .get("validationId")
                .and_then(|v| v.as_str())
                .ok_or_else(|| (422, "Missing validationId".to_string()))?;
            let title = args.get("title").and_then(|v| v.as_str()).map(String::from);
            save_isolated_draft(runtime, session, vid, title, None, None)
                .map(|d| serde_json::to_value(d).unwrap_or_default())
                .map_err(|e| (e.http_status(), e.message()))
        }
        "fgaa.config.stage_patch" => {
            client
                .require(ActionPermission::StageBattlePatch)
                .map_err(|e| (e.http_status(), e.to_string()))?;
            let vid = args
                .get("validationId")
                .and_then(|v| v.as_str())
                .ok_or_else(|| (422, "Missing validationId".to_string()))?;
            stage_validated_patch(runtime, dispatcher, session, instance_id, vid, None)
                .await
                .map(|(_, body)| body)
                .map_err(|e| (e.http_status(), e.message()))
        }
        "fgaa.config.withdraw_patch" => {
            client
                .require(ActionPermission::StageBattlePatch)
                .map_err(|e| (e.http_status(), e.to_string()))?;
            let pid = args
                .get("patchId")
                .and_then(|v| v.as_str())
                .ok_or_else(|| (422, "Missing patchId".to_string()))?;
            withdraw_staged_patch(runtime, dispatcher, session, instance_id, pid)
                .await
                .map_err(|e| (e.http_status(), e.message()))
        }
        "fgaa.run.get_traces" => {
            runtime
                .audit
                .record_read_hit(&session.session_id, "mcp:fgaa.run.get_traces");
            let limit = args.get("limit").and_then(|v| v.as_u64()).map(|n| n as usize);
            let traces = runtime.traces.list_traces(limit);
            Ok(json!({ "count": traces.len(), "items": traces }))
        }
        "fgaa.run.get_trace_detail" => {
            runtime
                .audit
                .record_read_hit(&session.session_id, "mcp:fgaa.run.get_trace_detail");
            let run_id = args
                .get("runId")
                .and_then(|v| v.as_str())
                .ok_or_else(|| (422, "Missing runId string".to_string()))?;
            match runtime.traces.get_trace(run_id) {
                Some(trace) => Ok(serde_json::to_value(trace).unwrap_or_default()),
                None => Err((404, format!("Trace '{run_id}' not found"))),
            }
        }
        "fgaa.run.get_screenshot" => {
            client
                .require(ActionPermission::ReadSanitizedScreenshot)
                .map_err(|e| (e.http_status(), e.to_string()))?;
            let settings = runtime.get_screenshot_settings();
            let now = Utc::now();
            runtime
                .screenshot_gate
                .precheck(&settings, session, now)
                .map_err(|err| {
                    runtime.audit.record_security_event(
                        "mcp_screenshot_outbound",
                        "denied",
                        err.http_status(),
                        Some(&client.client_id),
                        "mcp_client",
                        Some(instance_id),
                        None,
                        err.code(),
                    );
                    (err.http_status(), format!("{}: {err}", err.code()))
                })?;
            let (snap_pre, live_pre, _) =
                build_live_snapshot(runtime, dispatcher.as_ref(), instance_id);
            let live_running_pre = live_pre
                .as_ref()
                .map(|i| i.running)
                .unwrap_or(matches!(snap_pre.status, RunLifecycleStatus::Running));
            let want_fresh = args
                .get("fresh")
                .and_then(|v| v.as_bool())
                .unwrap_or_else(|| !live_running_pre || snap_pre.active_modal.is_some());
            let frame = dispatcher
                .capture_sanitized_screenshot(instance_id.to_string(), want_fresh)
                .await
                .map_err(|e| (503u16, format!("SCREENSHOT_CAPTURE_UNAVAILABLE: {e}")))?;
            let (snap, live_current, _) =
                build_live_snapshot(runtime, dispatcher.as_ref(), instance_id);
            let expected_connected = live_current
                .as_ref()
                .map(|i| i.connected)
                .or(snap.connected.value)
                .unwrap_or(false);
            let expected_run_id = match snap.control_state {
                ControlState::Idle | ControlState::Finished => None,
                _ => snap.run_id.as_deref(),
            };
            let expected_conn_gen = preconditions
                .expected_connection_generation
                .unwrap_or(snap.epochs.connection_generation);
            let latest_settings = runtime.get_screenshot_settings();
            let sanitized = runtime
                .screenshot_gate
                .evaluate_and_sanitize(
                    &latest_settings,
                    session,
                    &runtime.auth,
                    bearer_token,
                    instance_id,
                    expected_run_id,
                    expected_conn_gen,
                    expected_connected,
                    frame,
                    Utc::now(),
                )
                .map_err(|err| {
                    runtime.audit.record_security_event(
                        "mcp_screenshot_outbound",
                        "denied",
                        err.http_status(),
                        Some(&client.client_id),
                        "mcp_client",
                        Some(instance_id),
                        snap.run_id.as_deref(),
                        err.code(),
                    );
                    (err.http_status(), format!("{}: {err}", err.code()))
                })?;
            runtime.audit.record_security_event(
                "mcp_screenshot_outbound",
                "served",
                200,
                Some(&client.client_id),
                "mcp_client",
                Some(instance_id),
                snap.run_id.as_deref(),
                &format!(
                    "gates={} fresh={} sha256={}",
                    sanitized.gates_passed, want_fresh, sanitized.sha256_hex
                ),
            );
            let age_ms = sanitized.frame_age_ms.map(|a| a.max(0)).unwrap_or_else(|| {
                (Utc::now() - sanitized.captured_at)
                    .num_milliseconds()
                    .max(0)
            });
            Ok(json!({
                "instanceId": instance_id,
                "mimeType": sanitized.mime_type,
                "width": sanitized.width,
                "height": sanitized.height,
                "sha256": sanitized.sha256_hex,
                "gatesPassed": sanitized.gates_passed,
                "frameSequence": sanitized.frame_sequence,
                "frameAgeMs": age_ms,
                "displayId": sanitized.display_id,
                "captureBackend": sanitized.capture_backend,
                "pngBase64": BASE64_STANDARD.encode(&sanitized.png_bytes)
            }))
        }
        "fgaa.run.get_trace_snapshot" => {
            client
                .require(ActionPermission::ReadTraceSnapshot)
                .map_err(|e| (e.http_status(), e.to_string()))?;
            let run_id = args
                .get("runId")
                .and_then(|v| v.as_str())
                .ok_or_else(|| (422, "Missing runId string".to_string()))?;
            let snapshot_id = args
                .get("snapshotId")
                .and_then(|v| v.as_str())
                .ok_or_else(|| (422, "Missing snapshotId string".to_string()))?;
            let settings = runtime.get_screenshot_settings();
            let trace_dir = crate::fgaa_battle_trace::battle_trace_dir(&runtime.paths.storage_root).ok();
            let sanitized = runtime
                .traces
                .load_trace_snapshot_redacted(
                    run_id,
                    snapshot_id,
                    &runtime.screenshot_gate,
                    &settings,
                    session,
                    &runtime.auth,
                    bearer_token,
                    trace_dir.as_deref(),
                    Utc::now(),
                )
                .map_err(|err| (err.http_status(), format!("{}: {err}", err.code())))?;
            Ok(json!({
                "runId": run_id,
                "snapshotId": snapshot_id,
                "mimeType": sanitized.mime_type,
                "width": sanitized.width,
                "height": sanitized.height,
                "sha256": sanitized.sha256_hex,
                "gatesPassed": sanitized.gates_passed,
                "pngBase64": BASE64_STANDARD.encode(&sanitized.png_bytes)
            }))
        }
        "fgaa.run.recover" => {
            client
                .require(ActionPermission::RecoveryAction)
                .map_err(|e| (e.http_status(), e.to_string()))?;
            if args.get("x").is_some()
                || args.get("y").is_some()
                || args.get("coordinates").is_some()
                || args.get("click").is_some()
            {
                return Err((
                    422,
                    "RAW_COORDINATES_FORBIDDEN: Raw x/y coordinates are permanently forbidden"
                        .to_string(),
                ));
            }
            let action_raw = args
                .get("action")
                .and_then(|v| v.as_str())
                .ok_or_else(|| (422, "Missing recovery action enum".to_string()))?;
            let action = RecoveryActionKind::parse(action_raw)
                .ok_or_else(|| (422, format!("Invalid recovery action '{action_raw}'")))?;
            let expected_scene_epoch = args
                .get("expectedSceneEpoch")
                .and_then(|v| v.as_u64())
                .ok_or_else(|| (422, "Missing expectedSceneEpoch".to_string()))?;
            let button_index = args
                .get("buttonIndex")
                .and_then(|v| v.as_u64())
                .map(|n| n as u32);
            execute_recovery_action(
                runtime,
                dispatcher,
                session,
                instance_id,
                action,
                button_index,
                expected_control_epoch,
                expected_scene_epoch,
                preconditions.expected_connection_generation,
            )
            .await
            .map(|(_, body)| body)
            .map_err(|(s, body)| (s.as_u16(), body.to_string()))
        }
        "fgaa.run.fallback_input" => {
            execute_fallback_input_value(runtime, dispatcher, session, instance_id, args)
                .await
                .map(|(_, body)| body)
                .map_err(|(s, body)| (s.as_u16(), body.to_string()))
        }
        "fgaa.quest.get_mechanics" => {
            runtime
                .audit
                .record_read_hit(&session.session_id, "mcp:fgaa.quest.get_mechanics");
            let quest_id = args
                .get("questId")
                .and_then(|v| v.as_i64())
                .ok_or_else(|| (422, "Missing integer questId".to_string()))?;
            let phase = args.get("phase").and_then(|v| v.as_i64()).unwrap_or(1);
            let region = args.get("region").and_then(|v| v.as_str());
            let enemy_hash = args.get("enemyHash").and_then(|v| v.as_str());
            fetch_quest_mechanics(region, quest_id, phase, enemy_hash, false)
                .await
                .map(|m| serde_json::to_value(m).unwrap_or_default())
                .map_err(|err| (503, err))
        }
        "fgaa.sim.run" => {
            client
                .require(ActionPermission::RunOfflineSim)
                .map_err(|e| (e.http_status(), e.to_string()))?;
            let sim_req: OfflineSimRequest = serde_json::from_value(args.clone())
                .map_err(|e| (422, format!("Invalid simulation request: {e}")))?;
            execute_offline_simulation(runtime, dispatcher, session, sim_req)
                .await
                .map_err(|(s, body)| (s.as_u16(), body.to_string()))
        }
        "fgaa.sim.list_stress_reports" => {
            runtime
                .audit
                .record_read_hit(&session.session_id, "mcp:fgaa.sim.list_stress_reports");
            let plan_id = args.get("planId").and_then(|v| v.as_str());
            let items = list_cached_stress_reports(&runtime.paths.storage_root, plan_id)
                .map_err(|e| (500, e))?;
            Ok(json!({ "count": items.len(), "items": items }))
        }
        "fgaa.batch.start" => {
            client
                .require(ActionPermission::StartDeclarativeBatch)
                .map_err(|e| (e.http_status(), e.to_string()))?;
            let batch_req: DeclarativeBatchRequest = serde_json::from_value(args.clone())
                .map_err(|e| (422, format!("Invalid declarative batch request: {e}")))?;
            execute_start_batch(runtime, dispatcher, session, instance_id, batch_req)
                .await
                .map(|(_, body)| body)
                .map_err(|(s, body)| (s.as_u16(), body.to_string()))
        }
        "fgaa.batch.adjust_active" => {
            client
                .require(ActionPermission::StartDeclarativeBatch)
                .map_err(|e| (e.http_status(), e.to_string()))?;
            let adjust_req: AdjustActiveBatchRequest = serde_json::from_value(args.clone())
                .map_err(|e| (422, format!("Invalid adjust active batch request: {e}")))?;
            execute_adjust_active_batch(runtime, dispatcher, session, instance_id, adjust_req)
                .await
                .map(|(_, body)| body)
                .map_err(|(s, body)| (s.as_u16(), body.to_string()))
        }
        "fgaa.diagnostics.runtime" => {
            client
                .require(ActionPermission::ReadStatus)
                .map_err(|e| (e.http_status(), e.to_string()))?;
            execute_diagnostics_runtime(runtime, dispatcher, session, instance_id)
                .await
                .map_err(|(s, body)| (s.as_u16(), body.to_string()))
        }
        "fgaa.settings.get_global" => {
            client
                .require(ActionPermission::ReadConfig)
                .map_err(|e| (e.http_status(), e.to_string()))?;
            let server_override = args.get("server").and_then(|v| v.as_str());
            execute_get_global_settings(runtime, dispatcher, session, instance_id, server_override)
                .map_err(|(s, body)| (s.as_u16(), body.to_string()))
        }
        "fgaa.display.screensaver" => {
            client
                .require(ActionPermission::ControlDisplay)
                .map_err(|e| (e.http_status(), e.to_string()))?;
            let enabled = args
                .get("enabled")
                .and_then(|v| v.as_bool())
                .ok_or_else(|| (422, "Missing boolean enabled".to_string()))?;
            execute_set_screensaver(runtime, dispatcher, session, instance_id, enabled)
                .await
                .map(|(_, body)| body)
                .map_err(|(s, body)| (s.as_u16(), body.to_string()))
        }
        "fgaa.run.skip_story" => {
            client
                .require(ActionPermission::SkipStory)
                .map_err(|e| (e.http_status(), e.to_string()))?;
            execute_skip_story(runtime, dispatcher, session, instance_id)
                .await
                .map(|(_, body)| body)
                .map_err(|(s, body)| (s.as_u16(), body.to_string()))
        }
        "fgaa.campaign.get_ledger" => {
            let cid = args.get("campaignId").and_then(|v| v.as_str());
            execute_get_ledger(runtime, session, cid)
                .map_err(|(s, body)| (s.as_u16(), body.to_string()))
        }
        "fgaa.presets.list" => {
            execute_list_presets(runtime, session)
                .map_err(|(s, body)| (s.as_u16(), body.to_string()))
        }
        "fgaa.presets.get" => {
            let preset_id = args
                .get("presetId")
                .or_else(|| args.get("preset_id"))
                .and_then(|v| v.as_str())
                .ok_or_else(|| (422, "Missing presetId string".to_string()))?;
            execute_get_preset_detail(runtime, session, preset_id)
                .map_err(|(s, body)| (s.as_u16(), body.to_string()))
        }
        "fgaa.presets.update_launcher_options" => {
            let preset_id = args
                .get("presetId")
                .or_else(|| args.get("preset_id"))
                .and_then(|v| v.as_str())
                .ok_or_else(|| (422, "Missing presetId string".to_string()))?;
            let patch: BattleLauncherOptionsPatch = serde_json::from_value(args.clone())
                .map_err(|e| (422, format!("Invalid launcher options patch: {e}")))?;
            execute_update_preset_launcher_options(runtime, session, preset_id, patch)
                .map_err(|(s, body)| (s.as_u16(), body.to_string()))
        }
        "fgaa.navigation.get_catalog" => {
            runtime
                .audit
                .record_read_hit(&session.session_id, "mcp:fgaa.navigation.get_catalog");
            let nav_root = crate::navigation_packs::nav_root_from_app_data(&runtime.paths.storage_root);
            let snap = crate::navigation_packs::catalog::read_active_catalog_from_disk(&nav_root)
                .unwrap_or_else(|| crate::navigation_packs::NavigationCatalogSnapshot::empty(None));
            let proj = crate::navigation_packs::project_catalog_for_agent_console(&snap);
            Ok(serde_json::to_value(proj).unwrap_or_default())
        }
        "fgaa.navigation.inspect_project_frame" => {
            runtime.audit.record_read_hit(
                &session.session_id,
                "mcp:fgaa.navigation.inspect_project_frame",
            );
            let project_id = args
                .get("projectId")
                .and_then(|v| v.as_str())
                .ok_or_else(|| (422, "Missing projectId string".to_string()))?;
            let frame_id = args
                .get("frameId")
                .and_then(|v| v.as_str())
                .ok_or_else(|| (422, "Missing frameId string".to_string()))?;
            let nav_root = crate::navigation_packs::nav_root_from_app_data(&runtime.paths.storage_root);
            let view = crate::navigation_packs::authoring::inspect_sanitized_project_frame(
                &nav_root,
                project_id,
                frame_id,
            )
            .map_err(|err| {
                let status = if err.contains("PRIVACY_UNSANITIZED_FRAME") {
                    403
                } else if err.contains("NOT_FOUND") {
                    404
                } else {
                    422
                };
                (status, err)
            })?;
            Ok(serde_json::to_value(view).unwrap_or_default())
        }
        "nav.captureSessionFrame" | "fgaa.navigation.capture_session_frame" => Err((
            403,
            "PRIVILEGED_GAME_READ_FORBIDDEN_ON_MCP: Live session frame capture is permanently blocked for external MCP clients".to_string(),
        )),
        _ => Err((404, format!("Unknown MCP tool '{tool_name}'"))),
    }
}
