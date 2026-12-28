//! Dynamically permission-trimmed OpenAPI 3.1.0 generator (`GET /openapi.json`)
//! with 5-language dynamic localization (`zh-CN`, `zh-TW`, `en-US`, `ja-JP`, `ko-KR`).
//!
//! Security invariant: an `observer` session receives ONLY read-only paths and schemas —
//! zero write/control/stage/draft paths are exposed in its OpenAPI document.

use serde_json::{json, Map, Value};

use super::auth::{ActionPermission, AuthenticatedSession};
use super::l10n::ConsoleLocale;

pub fn build_openapi_spec(
    locale: ConsoleLocale,
    session: &AuthenticatedSession,
    api_prefix: &str,
    screenshot_globally_enabled: bool,
    fallback_input_globally_enabled: bool,
) -> Value {
    let mut paths = Map::new();

    paths.insert(
        format!("{api_prefix}/status"),
        json!({
            "get": {
                "operationId": "getRunStatus",
                "summary": locale.pick(
                    "读取宿主权威脱敏运行状态快照",
                    "讀取宿主權威脫敏執行狀態快照",
                    "Read host-authoritative sanitized run snapshot",
                    "ホスト正規の匿名化実行状態スナップショットを取得",
                    "호스트 기준 비식별 실행 상태 스냅샷 조회",
                ),
                "responses": {
                    "200": { "description": locale.pick(
                        "脱敏运行状态快照（未知字段严格为 null）",
                        "脫敏執行狀態快照（未知欄位嚴格為 null）",
                        "Sanitized run snapshot with honest null fields",
                        "匿名化実行状態スナップショット（不明項目は厳密に null）",
                        "비식별 실행 상태 스냅샷 (미확인 값은 엄격히 null)",
                    ) },
                    "401": { "description": locale.pick(
                        "未认证或令牌已失效（JSON 错误）",
                        "未驗證或權杖已失效（JSON 錯誤）",
                        "Unauthenticated JSON error",
                        "未認証または無効なトークン（JSON エラー）",
                        "미인증 또는 만료된 토큰 (JSON 오류)",
                    ) }
                }
            }
        }),
    );

    paths.insert(
        format!("{api_prefix}/diagnostics/runtime"),
        json!({
            "get": {
                "operationId": "getRuntimeDiagnostics",
                "summary": locale.pick(
                    "按需采集宿主运行期自诊断（内存、CPU 热点、取图计数器与脱敏日志尾，限频 1 次/5 秒）",
                    "按需採集宿主執行期自診斷（記憶體、CPU 熱點、取圖計數器與脫敏日誌尾，限頻 1 次／5 秒）",
                    "On-demand sanitized runtime diagnostics (memory, CPU threads, capture counters, log tail; 1 req / 5s)",
                    "オンデマンドの匿名化ランタイム診断を取得（メモリ・CPU・キャプチャ統計・ログ末尾、5秒に1回制限）",
                    "온디맨드 비식별 런타임 진단 조회 (메모리, CPU 스레드, 캡처 카운터, 로그, 5초당 1회 제한)",
                ),
                "responses": {
                    "200": { "description": locale.pick("运行期诊断快照", "執行期診斷快照", "Runtime diagnostics snapshot", "ランタイム診断スナップショット", "런타임 진단 스냅샷") },
                    "429": { "description": locale.pick("触发 1 次/5 秒限频", "觸發 1 次／5 秒限頻", "Rate limited (1 req / 5s)", "レート制限（5秒に1回）", "요청 제한 초과 (5초당 1회)") }
                }
            }
        }),
    );

    paths.insert(
        format!("{api_prefix}/settings/global"),
        json!({
            "get": {
                "operationId": "getGlobalSettings",
                "summary": locale.pick(
                    "只读查询严格白名单化的全局自动化配置与 allowSqRefill 只读镜像",
                    "唯讀查詢嚴格白名單化的全域自動化設定與 allowSqRefill 唯讀鏡像",
                    "Read-only whitelisted global automation settings and allowSqRefill mirror",
                    "厳格なホワイトリストによるグローバル自動化設定と allowSqRefill ミラーを取得",
                    "엄격한 화이트리스트 전역 자동화 설정 및 allowSqRefill 미러 읽기 전용 조회",
                ),
                "parameters": [
                    { "name": "server", "in": "query", "schema": { "type": "string" } },
                    { "name": "instanceId", "in": "query", "schema": { "type": "string" } }
                ],
                "responses": {
                    "200": { "description": locale.pick("白名单全局设置", "白名單全域設定", "Whitelisted global settings", "許可済みグローバル設定", "화이트리스트 전역 설정") }
                }
            }
        }),
    );

    paths.insert(
        format!("{api_prefix}/events/poll"),
        json!({
            "get": {
                "operationId": "pollEvents",
                "summary": locale.pick(
                    "游标式有界长轮询事件接口（最长 30 秒，支持 types 筛选与设备健康告警）",
                    "游標式有界長輪詢事件介面（最長 30 秒，支援 types 篩選與裝置健康告警）",
                    "Bounded cursor long-poll event endpoint (max 30s timeout, optional types filter & device health alerts)",
                    "カーソル式有界ロングポーリング（最大 30 秒、types フィルタ・デバイス健全性アラート対応）",
                    "커서 기반 유한 롱폴링 이벤트 조회 (최대 30초, types 필터 및 기기 상태 알림 지원)",
                ),
                "parameters": [
                    { "name": "afterSequence", "in": "query", "schema": { "type": "integer", "minimum": 0 } },
                    { "name": "timeoutSecs", "in": "query", "schema": { "type": "integer", "minimum": 0, "maximum": 30 } },
                    { "name": "types", "in": "query", "schema": { "type": "string" } },
                    { "name": "instanceId", "in": "query", "schema": { "type": "string" } }
                ],
                "responses": {
                    "200": { "description": locale.pick("事件批次与最新游标", "事件批次與最新游標", "Events batch and latest sequence cursor", "イベント配列と最新シーケンス", "이벤트 목록 및 최신 시퀀스") }
                }
            }
        }),
    );

    paths.insert(
        format!("{api_prefix}/screen"),
        json!({
            "get": {
                "operationId": "detectGameScreen",
                "summary": locale.pick(
                    "检测当前游戏画面状态与实时 deviceHealth（空闲且已连接时执行只读 FGAA_Detect，运行中返回缓存信息）",
                    "偵測目前遊戲畫面狀態與即時 deviceHealth（閒置且已連線時執行唯讀 FGAA_Detect，執行中回傳快取資訊）",
                    "Detect current game screen state and live deviceHealth (bounded read-only FGAA_Detect when idle, cached when running)",
                    "現在のゲーム画面状態とリアルタイム deviceHealth を検出（待機時は読み取り専用 FGAA_Detect、実行中はキャッシュ返却）",
                    "현재 게임 화면 상태 및 실시간 deviceHealth 감지 (대기 시 읽기 전용 FGAA_Detect, 실행 중 캐시 반환)",
                ),
                "responses": {
                    "200": { "description": locale.pick("画面检测与设备健康结果", "畫面偵測與裝置健康結果", "Screen detection and device health result", "画面検出・デバイス状態結果", "화면 감지 및 기기 상태 결과") }
                }
            }
        }),
    );

    paths.insert(
        format!("{api_prefix}/presets"),
        json!({
            "get": {
                "operationId": "listBattlePresets",
                "summary": locale.pick(
                    "列出本地 battle-library.json 战斗预设组（含摘要字段）及其当前 10 项持久化启动选项",
                    "列出本機 battle-library.json 戰鬥預設組（含摘要欄位）及其目前 10 項持久化啟動選項",
                    "List local battle-library.json presets (with summary fields) and their persisted 10-field launcher options",
                    "ローカル battle-library.json の戦闘プリセット（要約フィールド付き）と 10 項目の永続化起動オプションを一覧取得",
                    "로컬 battle-library.json 전투 프리셋(요약 필드 포함) 및 10개 영구 실행 옵션 목록 조회",
                ),
                "responses": {
                    "200": { "description": locale.pick("战斗预设组与启动选项列表", "戰鬥預設組與啟動選項清單", "Battle presets and launcher options", "戦闘プリセットと起動オプション一覧", "전투 프리셋 및 실행 옵션 목록") }
                }
            }
        }),
    );

    paths.insert(
        format!("{api_prefix}/presets/{{presetId}}"),
        json!({
            "get": {
                "operationId": "getBattlePresetDetail",
                "summary": locale.pick(
                    "按 presetId 读取单个战斗预设组的完整脱敏 battleConfig 与启动选项",
                    "依 presetId 讀取單個戰鬥預設組的完整脫敏 battleConfig 與啟動選項",
                    "Read full sanitized battleConfig detail and launcherOptions for one battle preset",
                    "presetId 指定で単一の戦闘プリセット詳細（battleConfig・launcherOptions）を取得",
                    "presetId로 단일 전투 프리셋의 비식별 battleConfig 상세 및 실행 옵션 조회",
                ),
                "responses": {
                    "200": { "description": locale.pick("预设组完整脱敏详情", "預設組完整脫敏詳情", "Full sanitized preset detail", "プリセット匿名化詳細", "프리셋 비식별 상세") },
                    "404": { "description": locale.pick("未找到预设组 (PRESET_NOT_FOUND)", "找不到預設組 (PRESET_NOT_FOUND)", "Preset not found (PRESET_NOT_FOUND)", "プリセットが見つかりません (PRESET_NOT_FOUND)", "프리셋을 찾을 수 없음 (PRESET_NOT_FOUND)") }
                }
            }
        }),
    );

    paths.insert(
        format!("{api_prefix}/incidents"),
        json!({
            "get": {
                "operationId": "listSanitizedIncidents",
                "summary": locale.pick(
                    "分页查询已脱敏的跨场次异常记录",
                    "分頁查詢已脫敏的跨場次異常記錄",
                    "Query paginated sanitized cross-run incidents",
                    "匿名化済みの異常記録をページング取得",
                    "비식별화된 다회차 이상 기록 페이지 조회",
                ),
                "parameters": [
                    { "name": "profileId", "in": "query", "schema": { "type": "string" } },
                    { "name": "region", "in": "query", "schema": { "type": "string" } },
                    { "name": "offset", "in": "query", "schema": { "type": "integer", "minimum": 0 } },
                    { "name": "limit", "in": "query", "schema": { "type": "integer", "minimum": 1, "maximum": 100 } }
                ],
                "responses": { "200": { "description": locale.pick(
                    "异常记录分页列表",
                    "異常記錄分頁清單",
                    "Paginated incident list",
                    "異常記録のページ一覧",
                    "이상 기록 페이지 목록",
                ) } }
            }
        }),
    );

    paths.insert(
        format!("{api_prefix}/events"),
        json!({
            "get": {
                "operationId": "streamRunEvents",
                "summary": locale.pick(
                    "订阅 SSE 实时事件流（含初始快照、Last-Event-ID 断点补发与 resync_required 提示）",
                    "訂閱 SSE 即時事件串流（含初始快照、Last-Event-ID 斷點補發與 resync_required 提示）",
                    "Subscribe to SSE stream with initial snapshot, Last-Event-ID replay, and resync_required",
                    "SSE イベントストリームを購読（初期スナップショット・Last-Event-ID 再送・resync_required 対応）",
                    "SSE 실시간 이벤트 스트림 구독 (초기 스냅샷, Last-Event-ID 재전송, resync_required 지원)",
                ),
                "responses": {
                    "200": { "description": "text/event-stream" },
                    "429": { "description": locale.pick(
                        "已达到 SSE 并发连接上限",
                        "已達到 SSE 並發連線上限",
                        "SSE concurrent connection limit reached",
                        "SSE 同時接続上限に到達",
                        "SSE 동시 연결 한도 도달",
                    ) }
                }
            }
        }),
    );

    paths.insert(
        format!("{api_prefix}/receipts/{{commandId}}"),
        json!({
            "get": {
                "operationId": "getCommandReceipt",
                "summary": locale.pick(
                    "查询已提交控制指令的引擎确认回执状态",
                    "查詢已提交控制指令的引擎確認回執狀態",
                    "Query engine acknowledgement receipt for a submitted command",
                    "送信済み制御コマンドのエンジン受理状況を取得",
                    "제출된 제어 명령의 엔진 처리 영수증 조회",
                ),
                "responses": {
                    "200": { "description": locale.pick("指令回执详情", "指令回執詳情", "Command receipt", "コマンド回執詳細", "명령 영수증 상세") },
                    "404": { "description": locale.pick("未找到对应的 commandId", "找不到對應的 commandId", "Unknown commandId", "該当する commandId が見つかりません", "해당 commandId를 찾을 수 없음") }
                }
            }
        }),
    );

    paths.insert(
        format!("{api_prefix}/traces"),
        json!({
            "get": {
                "operationId": "listRecentBattleTraces",
                "summary": locale.pick(
                    "读取最近 10 场纯文本战斗记录摘要（仅含快照元数据句柄）",
                    "讀取最近 10 場純文字戰鬥記錄摘要（僅含快照中繼資料控制碼）",
                    "Read recent 10-run pure-text battle record summaries with metadata-only snapshot handles",
                    "直近 10 周分の純テキスト戦闘記録サマリーを取得（スナップショットはメタデータのみ）",
                    "최근 10회 순수 텍스트 전투 기록 요약 조회 (메타데이터 전용 스냅샷 핸들 포함)",
                ),
                "parameters": [
                    { "name": "limit", "in": "query", "schema": { "type": "integer", "minimum": 1, "maximum": 10 } }
                ],
                "responses": {
                    "200": { "description": locale.pick(
                        "近期纯文本战斗记录列表",
                        "近期純文字戰鬥記錄清單",
                        "Recent text battle record list",
                        "直近の純テキスト戦闘記録一覧",
                        "최근 순수 텍스트 전투 기록 목록",
                    ) }
                }
            }
        }),
    );

    paths.insert(
        format!("{api_prefix}/traces/{{runId}}"),
        json!({
            "get": {
                "operationId": "getBattleTraceDetail",
                "summary": locale.pick(
                    "按 runId 读取单场纯文本战斗记录详情",
                    "依 runId 讀取單場純文字戰鬥記錄詳情",
                    "Read a single pure-text battle record summary by runId",
                    "runId 指定で単一の純テキスト戦闘記録詳細を取得",
                    "runId로 단일 순수 텍스트 전투 기록 상세 조회",
                ),
                "responses": {
                    "200": { "description": locale.pick("单场战斗记录摘要", "單場戰鬥記錄摘要", "Single battle record summary", "単一の戦闘記録サマリー", "단일 전투 기록 요약") },
                    "404": { "description": locale.pick("未找到对应战斗记录", "找不到對應戰鬥記錄", "Record not found", "該当する戦闘記録が見つかりません", "전투 기록을 찾을 수 없음") }
                }
            }
        }),
    );

    paths.insert(
        format!("{api_prefix}/quests/{{questId}}/mechanics"),
        json!({
            "get": {
                "operationId": "getQuestMechanics",
                "summary": locale.pick(
                    "查询本地离线关卡机制（波次、血条、职阶、特性与场地 AI）",
                    "查詢本機離線關卡機制（波次、血條、職階、特性與場地 AI）",
                    "Offline quest mechanics lookup (waves, HP bars, classes, traits, and FieldAI)",
                    "オフラインのクエストギミック照会（ウェーブ・HP・クラス・特性・FieldAI）",
                    "오프라인 퀘스트 기믹 조회 (웨이브, HP 게이지, 클래스, 특성, FieldAI)",
                ),
                "parameters": [
                    { "name": "region", "in": "query", "schema": { "type": "string" } },
                    { "name": "phase", "in": "query", "schema": { "type": "integer", "minimum": 1 } },
                    { "name": "enemyHash", "in": "query", "schema": { "type": "string" } }
                ],
                "responses": {
                    "200": { "description": locale.pick("结构化关卡机制摘要", "結構化關卡機制摘要", "Structured quest mechanics summary", "構造化クエストギミックサマリー", "구조화된 퀘스트 기믹 요약") },
                    "503": { "description": locale.pick("本地离线关卡数据不可用", "本機離線關卡資料不可用", "Offline quest resource unavailable", "オフラインクエストデータ利用不可", "오프라인 퀘스트 데이터 사용 불가") }
                }
            }
        }),
    );

    paths.insert(
        format!("{api_prefix}/stress-reports"),
        json!({
            "get": {
                "operationId": "listCachedStressReports",
                "summary": locale.pick(
                    "列出本地缓存的战斗压力测试报告",
                    "列出本機快取的戰鬥壓力測試報告",
                    "List cached offline battle stress test reports",
                    "キャッシュ済みの戦闘ストレステスト報告一覧を取得",
                    "캐시된 전투 스트레스 테스트 리포트 목록 조회",
                ),
                "parameters": [
                    { "name": "planId", "in": "query", "schema": { "type": "string" } }
                ],
                "responses": {
                    "200": { "description": locale.pick("缓存压力测试报告摘要列表", "快取壓力測試報告摘要清單", "Cached stress report summaries", "キャッシュ済みストレステスト報告サマリー", "캐시된 스트레스 테스트 리포트 요약") }
                }
            }
        }),
    );

    paths.insert(
        format!("{api_prefix}/ledger"),
        json!({
            "get": {
                "operationId": "getCampaignLedger",
                "summary": locale.pick(
                    "读取跨重启持久化的周期刷本统计（场次、苹果/圣晶石消耗、羁绊变化、掉落与异常介入）",
                    "讀取跨重啟持久化的週期刷本統計（場次、蘋果／聖晶石消耗、羈絆變化、掉落與異常介入）",
                    "Read persistent campaign ledger (runs, apples/SQ used, bond deltas, drops, and interventions)",
                    "永続化周回統計を取得（周回数・林檎／聖晶石消費・絆増分・ドロップ・介入履歴）",
                    "영구 파밍 통계 조회 (횟수, 사과/성정석 소비, 인연 변화, 드롭, 개입 이력)",
                ),
                "responses": {
                    "200": { "description": locale.pick("周期刷本统计快照", "週期刷本統計快照", "Campaign ledger snapshot", "周回統計スナップショット", "파밍 통계 스냅샷") }
                }
            }
        }),
    );

    paths.insert(
        format!("{api_prefix}/navigation/catalog"),
        json!({
            "get": {
                "operationId": "getNavigationCatalog",
                "summary": locale.pick(
                    "读取统一导航目录快照（已安装路由、可出发起点、验证等级与过期状态）",
                    "讀取統一導航目錄快照（已安裝路由、可出發起點、驗證等級與過期狀態）",
                    "Read unified navigation catalog snapshot (installed routes, verified starts, verification tier, expiry)",
                    "統一ナビゲーションカタログスナップショットを取得",
                    "통합 내비게이션 카탈로그 스냅샷 조회",
                ),
                "responses": {
                    "200": { "description": locale.pick("统一导航目录投影", "統一導航目錄投影", "Unified navigation catalog projection", "統一ナビゲーションカタログ投影", "통합 내비게이션 카탈로그 프로젝션") }
                }
            }
        }),
    );

    if screenshot_globally_enabled
        && session
            .require(ActionPermission::ReadSanitizedScreenshot)
            .is_ok()
    {
        paths.insert(
            format!("{api_prefix}/screenshot"),
            json!({
                "get": {
                    "operationId": "getLiveScreenshot",
                    "summary": locale.pick(
                        "获取实时 PNG 截图（受安全通道检查与 PNG 元数据清除保护，支持 fresh=true 与 X-Frame-* 响应头）",
                        "取得即時 PNG 截圖（受安全通道檢查與 PNG 中繼資料清除保護，支援 fresh=true 與 X-Frame-* 回應標頭）",
                        "Read live PNG screenshot (safety-checked & PNG metadata stripped; supports fresh=true and X-Frame-* headers)",
                        "ライブ PNG スクリーンショットを取得（安全チェック・PNG メタデータ除去済み、fresh=true および X-Frame-* ヘッダー対応）",
                        "실시간 PNG 스크린샷 조회 (안전 채널 검사 및 PNG 메타데이터 제거 적용, fresh=true 및 X-Frame-* 헤더 지원)",
                    ),
                    "parameters": [
                        { "name": "fresh", "in": "query", "schema": { "type": "boolean" } },
                        { "name": "instanceId", "in": "query", "schema": { "type": "string" } }
                    ],
                    "responses": {
                        "200": { "description": "image/png" },
                        "403": { "description": locale.pick("未开启截图共享开关或缺少权限", "未開啟截圖共享開關或缺少權限", "Screenshot sharing disabled or unauthorized", "スクリーンショット共有無効または権限不足", "스크린샷 공유 비활성화 또는 권한 없음") },
                        "409": { "description": locale.pick("当前画面环境不安全或帧已过期", "目前畫面環境不安全或影格已過期", "Unsafe capture context or stale frame", "安全でない撮影環境または古いフレーム", "안전하지 않은 캡처 환경 또는 만료된 프레임") }
                    }
                }
            }),
        );
        paths.insert(
            format!("{api_prefix}/traces/{{runId}}/snapshots/{{snapshotId}}"),
            json!({
                "get": {
                    "operationId": "getTraceSnapshot",
                    "summary": locale.pick(
                        "按需获取受保护的战斗记录 PNG 快照（已清除图片元数据）",
                        "按需取得受保護的戰鬥記錄 PNG 快照（已清除圖片中繼資料）",
                        "On-demand protected PNG snapshot for a battle record (metadata stripped)",
                        "保護された戦闘記録の PNG スナップショットを取得（メタデータ除去済み）",
                        "보호된 전투 기록 PNG 스냅샷 온디맨드 조회 (메타데이터 제거 적용)",
                    ),
                    "responses": {
                        "200": { "description": "image/png" },
                        "403": { "description": locale.pick("未开启截图共享开关或缺少权限", "未開啟截圖共享開關或缺少權限", "Opt-in disabled or capability missing", "共有スイッチ無効または権限不足", "옵션 비활성화 또는 권한 없음") },
                        "404": { "description": locale.pick("未找到对应快照", "找不到對應快照", "Snapshot not found", "スナップショットが見つかりません", "스냅샷을 찾을 수 없음") }
                    }
                }
            }),
        );
    }

    if session.require(ActionPermission::LaunchGame).is_ok() {
        paths.insert(
            format!("{api_prefix}/launch-game"),
            json!({
                "post": {
                    "operationId": "launchGame",
                    "summary": locale.pick(
                        "自动启动 FGO 游戏并准备自动化控制连接（支持 auto / virtual / overlay 模式与 15 个 FGO 官方/渠道包名白名单）",
                        "自動啟動 FGO 遊戲並準備自動化控制連線（支援 auto / virtual / overlay 模式與 15 個 FGO 官方／管道套件白名單）",
                        "Auto-launch FGO and connect the automation controller (supports auto / virtual / overlay modes and strict 15-package FGO whitelist)",
                        "FGO を自動起動して制御接続を準備（auto / virtual / overlay モードおよび 15 種の FGO パッケージ許可リスト対応）",
                        "FGO 자동 실행 및 자동화 제어 연결 준비 (auto / virtual / overlay 모드 및 15개 FGO 패키지 화이트리스트 지원)",
                    ),
                    "requestBody": {
                        "required": false,
                        "content": {
                            "application/json": {
                                "schema": {
                                    "type": "object",
                                    "properties": {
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
                                        "instanceId": { "type": "string" },
                                        "forceRecreate": { "type": "boolean", "default": false },
                                        "autoEnterTerminal": { "type": "boolean", "default": false },
                                        "maxWaitSecs": { "type": "integer", "minimum": 1, "maximum": 180 }
                                    }
                                }
                            }
                        }
                    },
                    "responses": {
                        "200": { "description": locale.pick("游戏已启动并准备就绪", "遊戲已啟動並準備就緒", "Game launched and ready", "ゲーム起動完了", "게임 실행 완료") },
                        "403": { "description": locale.pick("当前会话角色无权启动游戏", "目前工作階段角色無權啟動遊戲", "Insufficient role to launch game", "起動権限が不足しています", "게임 실행 권한 부족") },
                        "409": { "description": locale.pick("已有运行中的任务导致模式冲突", "已有執行中的任務導致模式衝突", "Active task conflict", "実行中タスクとの競合", "실행 중인 작업과의 충돌") },
                        "422": { "description": locale.pick("启动模式不受支持或包名不在 FGO 白名单中", "啟動模式不受支援或套件名稱不在 FGO 白名單中", "Unsupported mode or non-FGO packageName", "未対応モードまたは許可対象外のパッケージ名", "지원하지 않는 모드 또는 허용되지 않은 패키지명") },
                        "503": { "description": locale.pick("缺少所需权限、未安装 FGO、设备未连接或启动失败", "缺少所需權限、未安裝 FGO、裝置未連線或啟動失敗", "Missing permissions, FGO not installed, controller disconnected, or launch failed", "権限不足・FGO 未インストール・未接続または起動失敗", "권한 부족, FGO 미설치, 컨트롤러 미연결 또는 실행 실패") }
                    }
                }
            }),
        );
        paths.insert(
            format!("{api_prefix}/release-display"),
            json!({
                "post": {
                    "operationId": "releaseVirtualDisplay",
                    "summary": locale.pick(
                        "停止采集并释放当前 Android 后台虚拟屏会话（任务运行中返回 409 TASK_RUNNING）",
                        "停止擷取並釋放目前 Android 背景虛擬螢幕工作階段（任務執行中回傳 409 TASK_RUNNING）",
                        "Stop capture and release the active Android virtual display session (409 TASK_RUNNING if active)",
                        "キャプチャを停止してアクティブな Android 仮想ディスプレイを解放（実行中は 409 TASK_RUNNING）",
                        "캡처 중지 및 활성 Android 가상 디스플레이 세션 해제 (실행 중 409 TASK_RUNNING)",
                    ),
                    "responses": {
                        "200": { "description": locale.pick("虚拟屏已释放", "虛擬螢幕已釋放", "Display released", "仮想ディスプレイを解放しました", "가상 디스플레이 해제됨") },
                        "403": { "description": locale.pick("权限不足", "權限不足", "Insufficient permission", "権限不足", "권한 부족") },
                        "409": { "description": locale.pick("存在运行中任务 (TASK_RUNNING)", "存在執行中任務 (TASK_RUNNING)", "Active task running (TASK_RUNNING)", "タスク実行中 (TASK_RUNNING)", "작업 실행 중 (TASK_RUNNING)") }
                    }
                }
            }),
        );
    }

    if session.require(ActionPermission::Pause).is_ok() {
        paths.insert(
            format!("{api_prefix}/presets/{{presetId}}/launcher-options"),
            json!({
                "put": {
                    "operationId": "updatePresetLauncherOptions",
                    "summary": locale.pick(
                        "更新指定战斗预设组的 10 项持久化启动选项（与 Android 悬浮窗共享）",
                        "更新指定戰鬥預設組的 10 項持久化啟動選項（與 Android 懸浮窗共享）",
                        "Update persisted 10-field launcher options for a battle preset (shared with Android overlay)",
                        "指定プリセットの 10 項目起動オプションを更新（Android オーバーレイと共有）",
                        "지정 전투 프리셋의 10개 실행 옵션 업데이트 (Android 오버레이와 공유)",
                    ),
                    "requestBody": {
                        "required": true,
                        "content": {
                            "application/json": {
                                "schema": {
                                    "type": "object",
                                    "properties": {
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
                                    }
                                }
                            }
                        }
                    },
                    "responses": {
                        "200": { "description": locale.pick("已更新的 10 项启动选项", "已更新的 10 項啟動選項", "Updated 10-field launcher options", "更新済み 10 項目起動オプション", "업데이트된 10개 실행 옵션") },
                        "403": { "description": locale.pick("权限不足或 SQ_POLICY_LOCAL_UI_ONLY", "權限不足或 SQ_POLICY_LOCAL_UI_ONLY", "Forbidden or SQ_POLICY_LOCAL_UI_ONLY", "権限不足または SQ_POLICY_LOCAL_UI_ONLY", "권한 부족 또는 SQ_POLICY_LOCAL_UI_ONLY") },
                        "404": { "description": locale.pick("未找到预设组", "找不到預設組", "Preset not found", "プリセットが見つかりません", "프리셋을 찾을 수 없음") },
                        "422": { "description": locale.pick("参数越界或非法", "參數越界或非法", "Invalid launcher options", "不正なオプション値", "잘못된 실행 옵션") }
                    }
                }
            }),
        );

        let tuner_ops = [
            (
                "actions/pause",
                "pauseRun",
                locale.pick(
                    "请求暂停当前运行中的任务",
                    "請求暫停目前執行中的任務",
                    "Request pause on active run",
                    "実行中のタスクの一時停止を要求",
                    "실행 중인 작업 일시정지 요청",
                ),
            ),
            (
                "actions/resume",
                "resumeOwnPause",
                locale.pick(
                    "仅恢复本会话发起的暂停（本机暂停、安全暂停或自动恢复占用时返回 409）",
                    "僅恢復本工作階段發起的暫停（本機暫停、安全暫停或自動恢復佔用時回傳 409）",
                    "Resume ONLY a pause created by this session (409 on local/safety/auto-recovery pause)",
                    "このセッションが開始した一時停止のみ解除（ローカル・安全・自動リカバリ中は 409）",
                    "현재 세션이 시작한 일시정지만 해제 (로컬/안전/자동 복구 중에는 409)",
                ),
            ),
            (
                "actions/finish-current-battle",
                "finishCurrentBattle",
                locale.pick(
                    "设置打完当前战斗后自动停止（stopAfterRun）",
                    "設定打完目前戰鬥後自動停止（stopAfterRun）",
                    "Request stopAfterRun for the active battle",
                    "現在の戦闘終了後に自動停止（stopAfterRun）を設定",
                    "현재 전투 종료 후 자동 중지(stopAfterRun) 설정",
                ),
            ),
            (
                "actions/stop-queue-after-battle",
                "stopQueueAfterBattle",
                locale.pick(
                    "在当前战斗结束后平稳清空后续任务队列",
                    "在目前戰鬥結束後平穩清空後續任務佇列",
                    "Cleanly stop remaining queue after current battle completes",
                    "現在の戦闘終了後に後続キューを正常停止",
                    "현재 전투 종료 후 남은 대기열을 깔끔하게 중지",
                ),
            ),
            (
                "recovery",
                "dispatchRecoveryAction",
                locale.pick(
                    "发送绑定画面序号的受控枚举恢复指令（dismiss_modal / retry_support / withdraw_battle / continue_without_click），严禁原始坐标",
                    "送出綁定畫面序號的受控列舉恢復指令（dismiss_modal / retry_support / withdraw_battle / continue_without_click），嚴禁原始座標",
                    "Dispatch sceneEpoch-bound enum recovery (dismiss_modal / retry_support / withdraw_battle / continue_without_click); rejects raw x/y",
                    "sceneEpoch 連動の列挙リカバリ（dismiss_modal / retry_support / withdraw_battle / continue_without_click）を送信（生座標禁止）",
                    "sceneEpoch 연동 열거형 복구(dismiss_modal / retry_support / withdraw_battle / continue_without_click) 전송 (원시 좌표 금지)",
                ),
            ),
            (
                "simulate",
                "runOfflineSimulation",
                locale.pick(
                    "构造确定性战斗数据并运行无头 Laplace 离线模拟（不可用时返回 503 SIMULATOR_UNAVAILABLE）",
                    "建構確定性戰鬥資料並執行無頭 Laplace 離線模擬（不可用時回傳 503 SIMULATOR_UNAVAILABLE）",
                    "Build deterministic battle bundle & run headless Laplace offline simulation (503 SIMULATOR_UNAVAILABLE if unavailable)",
                    "決定論的バンドルを生成しヘッドレス Laplace オフライン模擬を実行（不可時は 503 SIMULATOR_UNAVAILABLE）",
                    "결정론적 번들 구성 및 헤드리스 Laplace 오프라인 시뮬레이션 실행 (불가 시 503 SIMULATOR_UNAVAILABLE)",
                ),
            ),
            (
                "battle-config/validate",
                "validateBattleConfigPatch",
                locale.pick(
                    "对战斗配置补丁执行五层预校验并签发不可变 validationId",
                    "對戰鬥設定補丁執行五層預校驗並簽發不可變 validationId",
                    "Run 5-layer dry-run validation issuing immutable validationId",
                    "5 段階の事前検証を実行し不変の validationId を発行",
                    "5단계 사전 검증 수행 및 불변 validationId 발급",
                ),
            ),
            (
                "drafts",
                "saveIsolatedDraft",
                locale.pick(
                    "将通过校验的候选配置保存到隔离草稿箱 agent-drafts/",
                    "將通過校驗的候選設定儲存到隔離草稿箱 agent-drafts/",
                    "Save validated candidate into isolated agent-drafts/",
                    "検証済み候補を隔離フォルダ agent-drafts/ に保存",
                    "검증된 후보 설정을 격리 폴더 agent-drafts/에 저장",
                ),
            ),
            (
                "battle-config/stage",
                "stageBattleConfigPatch",
                locale.pick(
                    "凭 validationId 暂存局间生效（next_run）的战斗配置补丁",
                    "憑 validationId 暫存局間生效（next_run）的戰鬥設定補丁",
                    "Stage validated next_run battle config patch via validationId",
                    "validationId を用いて next_run パッチをステージング",
                    "validationId로 next_run 전투 설정 패치 예약",
                ),
            ),
            (
                "battle-config/stage/withdraw",
                "withdrawStagedPatch",
                locale.pick(
                    "撤回本会话尚未生效的局间暂存补丁",
                    "撤回本工作階段尚未生效的局間暫存補丁",
                    "Withdraw own pending staged patch",
                    "自身の未適用ステージングパッチを取り消し",
                    "현재 세션의 미적용 예약 패치 철회",
                ),
            ),
        ];

        for (suffix, op_id, summary) in tuner_ops {
            paths.insert(
                format!("{api_prefix}/{suffix}"),
                json!({
                    "post": {
                        "operationId": op_id,
                        "summary": summary,
                        "responses": {
                            "200": { "description": locale.pick("校验或模拟结果", "校驗或模擬結果", "Validation or simulation result", "検証またはシミュレーション結果", "검증 또는 시뮬레이션 결과") },
                            "202": { "description": locale.pick("指令已受理并返回 commandId", "指令已受理並回傳 commandId", "Accepted with commandId", "commandId 付きで受理", "commandId와 함께 접수됨") },
                            "409": { "description": locale.pick("控制权、并发或幂等性冲突", "控制權、並發或冪等性衝突", "Control, concurrency, or idempotency conflict", "制御・同時実行・冪等性競合", "제어·동시성·멱등성 충돌") },
                            "412": { "description": locale.pick("状态序号或配置版本前置条件不匹配", "狀態序號或設定版本前置條件不符", "Sequence or config revision precondition failed", "シーケンスまたは設定版の前提条件不一致", "시퀀스 또는 설정 버전 사전 조건 불일치") },
                            "422": { "description": locale.pick("参数或配置校验失败（附 JSON Pointer 诊断）", "參數或設定校驗失敗（附 JSON Pointer 診斷）", "Validation failed with JSON Pointer diagnostics", "JSON Pointer 診断付きの検証エラー", "JSON Pointer 진단 포함 검증 실패") },
                            "503": { "description": locale.pick("引擎通道或离线模拟器暂不可用", "引擎通道或離線模擬器暫不可用", "Engine channel or offline simulator unavailable", "エンジンまたはオフラインシミュレーター利用不可", "엔진 채널 또는 오프라인 시뮬레이터 사용 불가") }
                        }
                    }
                }),
            );
        }
    }

    if fallback_input_globally_enabled
        && session
            .require(ActionPermission::FallbackManualInput)
            .is_ok()
    {
        paths.insert(
            format!("{api_prefix}/fallback-input"),
            json!({
                "post": {
                    "operationId": "dispatchFallbackInput",
                    "summary": locale.pick(
                        "发送受控兜底手动操作（tap / swipe / back，归一化坐标 0..1，需匹配控制与画面序号且处于暂停或阻塞状态）",
                        "送出受控備援手動操作（tap / swipe / back，歸一化座標 0..1，須符合控制與畫面序號且處於暫停或阻塞狀態）",
                        "Dispatch guarded fallback manual input (tap / swipe / back with normalized 0..1 coords; requires matching epochs and paused/stalled state)",
                        "安全保護付きの補助手動操作（tap / swipe / back、正規化座標 0..1、制御・画面シーケンス一致と一時停止・停止状態が必須）",
                        "안전 보호 보조 수동 입력 전송 (tap / swipe / back, 정규화 좌표 0..1, 제어/화면 시퀀스 일치 및 일시정지/멈춤 상태 필수)",
                    ),
                    "responses": {
                        "202": { "description": locale.pick("辅助手动操作已受理", "輔助手動操作已受理", "Fallback input accepted", "補助手動操作を受理", "보조 수동 입력 접수됨") },
                        "403": { "description": locale.pick("本机开关未开启或会话缺少授权", "本機開關未開啟或工作階段缺少授權", "Local UI switch disabled or capability missing", "ローカル設定無効または権限不足", "로컬 스위치 비활성화 또는 권한 부족") },
                        "409": { "description": locale.pick("当前非暂停/阻塞状态或目标窗口不安全", "目前非暫停／阻塞狀態或目標視窗不安全", "Run not paused/stalled or unsafe target context", "一時停止・停止中でないか操作先が不安全", "일시정지/멈춤 상태가 아니거나 안전하지 않은 입력 대상") },
                        "412": { "description": locale.pick("控制或画面序号前置条件不匹配", "控制或畫面序號前置條件不符", "Control or scene epoch precondition failed", "制御または画面シーケンス不一致", "제어 또는 화면 시퀀스 불일치") },
                        "422": { "description": locale.pick("坐标、类型或时长参数非法", "座標、類型或時長參數非法", "Invalid input kind, coordinates, or duration", "操作種別・座標・時間が不正", "잘못된 입력 유형, 좌표 또는 시간") },
                        "429": { "description": locale.pick("触发写入频率限制", "觸發寫入頻率限制", "Write rate limit exceeded", "書き込みレート制限超過", "쓰기 빈도 제한 초과") },
                        "503": { "description": locale.pick("输入通道暂不可用", "輸入通道暫不可用", "Input dispatch channel unavailable", "入力チャネル利用不可", "입력 채널 사용 불가") }
                    }
                }
            }),
        );
    }

    if session.require(ActionPermission::ControlDisplay).is_ok() {
        paths.insert(
            format!("{api_prefix}/display/screensaver"),
            json!({
                "post": {
                    "operationId": "setDisplayScreensaver",
                    "summary": locale.pick(
                        "切换 Android 虚拟屏应用内省电黑屏开关（仅 Android 虚拟屏活跃时生效）",
                        "切換 Android 虛擬螢幕應用內省電黑屏開關（僅 Android 虛擬螢幕活躍時生效）",
                        "Toggle Android virtual display in-app black screensaver (active Android virtual display only)",
                        "Android 仮想ディスプレイのアプリ内省電ブラックスクリーンを切替",
                        "Android 가상 디스플레이 앱 내 절전 화면 전환",
                    ),
                    "requestBody": {
                        "required": true,
                        "content": {
                            "application/json": {
                                "schema": {
                                    "type": "object",
                                    "required": ["enabled"],
                                    "properties": {
                                        "instanceId": { "type": "string" },
                                        "enabled": { "type": "boolean" }
                                    }
                                }
                            }
                        }
                    },
                    "responses": {
                        "200": { "description": locale.pick("省电黑屏状态已更新", "省電黑屏狀態已更新", "Screensaver updated", "省電画面を更新しました", "절전 화면 업데이트됨") },
                        "409": { "description": locale.pick("虚拟屏未激活 (VIRTUAL_DISPLAY_NOT_ACTIVE)", "虛擬螢幕未啟動 (VIRTUAL_DISPLAY_NOT_ACTIVE)", "Virtual display not active (VIRTUAL_DISPLAY_NOT_ACTIVE)", "仮想ディスプレイ非稼働 (VIRTUAL_DISPLAY_NOT_ACTIVE)", "가상 디스플레이 비활성 (VIRTUAL_DISPLAY_NOT_ACTIVE)") },
                        "422": { "description": locale.pick("非 Android 平台不支持 (UNSUPPORTED_PLATFORM)", "非 Android 平台不支援 (UNSUPPORTED_PLATFORM)", "Unsupported platform (UNSUPPORTED_PLATFORM)", "未対応プラットフォーム (UNSUPPORTED_PLATFORM)", "지원되지 않는 플랫폼 (UNSUPPORTED_PLATFORM)") }
                    }
                }
            }),
        );
    }

    if session.require(ActionPermission::SkipStory).is_ok() {
        paths.insert(
            format!("{api_prefix}/actions/skip-story"),
            json!({
                "post": {
                    "operationId": "skipStoryCutscene",
                    "summary": locale.pick(
                        "受控两步跳过剧情（严格门控与右上角 SKIP 核验，未核验零点击并返回 409 SKIP_BUTTON_NOT_FOUND）",
                        "受控兩步跳過劇情（嚴格門控與右上角 SKIP 核驗，未核驗零點擊並回傳 409 SKIP_BUTTON_NOT_FOUND）",
                        "Controlled 2-step story skip (verifies SKIP button and confirm dialog; 409 SKIP_BUTTON_NOT_FOUND with zero clicks if absent)",
                        "安全な 2 段階ストーリースキップ（SKIP・確認検証付き、未確認時は無クリックで 409 SKIP_BUTTON_NOT_FOUND）",
                        "안전한 2단계 스토리 스킵 (SKIP·확인 검증, 미검증 시 무클릭 409 SKIP_BUTTON_NOT_FOUND)",
                    ),
                    "responses": {
                        "200": { "description": locale.pick("剧情已跳过并返回新画面分类", "劇情已跳過並回傳新畫面分類", "Story skipped and new screenKind detected", "スキップ完了および新 screenKind を返却", "스토리 스킵 완료 및 새 screenKind 반환") },
                        "409": { "description": locale.pick("非允许状态或未核验到 SKIP 按钮", "非允許狀態或未核驗到 SKIP 按鈕", "Not in idle/modal state or SKIP_BUTTON_NOT_FOUND", "状態不適合または SKIP_BUTTON_NOT_FOUND", "허용되지 않은 상태 또는 SKIP_BUTTON_NOT_FOUND") }
                    }
                }
            }),
        );
    }

    if session.require(ActionPermission::CancelRun).is_ok() {
        paths.insert(
            format!("{api_prefix}/actions/cancel-run"),
            json!({
                "post": {
                    "operationId": "cancelRun",
                    "summary": locale.pick(
                        "安全终止当前实例正在运行的任务",
                        "安全終止目前實例正在執行的任務",
                        "Safely cancel the active run on this instance",
                        "このインスタンスで実行中のタスクを安全にキャンセル",
                        "이 인스턴스에서 실행 중인 작업을 안전하게 취소",
                    ),
                    "responses": {
                        "202": { "description": locale.pick("终止请求已受理", "終止請求已受理", "Cancellation accepted", "キャンセル要求を受理", "취소 요청 접수됨") },
                        "409": { "description": locale.pick("控制权冲突", "控制權衝突", "Control conflict", "制御競合", "제어 충돌") }
                    }
                }
            }),
        );
    }

    if session
        .require(ActionPermission::TogglePreAuthorizedApple)
        .is_ok()
    {
        paths.insert(
            format!("{api_prefix}/budget/apple"),
            json!({
                "post": {
                    "operationId": "adjustPreAuthorizedAppleBudget",
                    "summary": locale.pick(
                        "在原始任务上限内开关或收紧预授权非圣晶石苹果回体预算",
                        "在原始任務上限內開關或收緊預授權非聖晶石蘋果回體預算",
                        "Toggle or tighten pre-authorized non-SQ apple refill within original task cap",
                        "元の上限内で事前承認済み林檎（非聖晶石）回復予算を切り替えまたは引き締め",
                        "원래 상한 내에서 사전 승인된 비-성정석 사과 회복 예산 전환 또는 축소",
                    ),
                    "responses": {
                        "200": { "description": locale.pick("更新后的预算快照", "更新後的預算快照", "Updated budget snapshot", "更新後の予算スナップショット", "업데이트된 예산 스냅샷") },
                        "403": { "description": locale.pick("触发 SQ_POLICY_LOCAL_UI_ONLY 或禁止扩大预算上限", "觸發 SQ_POLICY_LOCAL_UI_ONLY 或禁止擴大預算上限", "SQ_POLICY_LOCAL_UI_ONLY or budget expansion forbidden", "SQ_POLICY_LOCAL_UI_ONLY または予算上限拡大禁止", "SQ_POLICY_LOCAL_UI_ONLY 또는 예산 상한 확대 금지") }
                    }
                }
            }),
        );
    }

    if session
        .require(ActionPermission::SwitchPreVerifiedPlan)
        .is_ok()
    {
        paths.insert(
            format!("{api_prefix}/battle-config/pre-verified"),
            json!({
                "post": {
                    "operationId": "switchPreVerifiedPlan",
                    "summary": locale.pick(
                        "切换至本机预先校验并锁定的备用战斗方案",
                        "切換至本機預先校驗並鎖定的備用戰鬥方案",
                        "Switch to a locally pre-verified immutable backup plan",
                        "ローカルで事前検証済みの予備戦闘プランへ切り替え",
                        "로컬에서 사전 검증된 예비 전투 플랜으로 전환",
                    ),
                    "responses": {
                        "202": { "description": locale.pick("切换备用方案请求已受理", "切換備用方案請求已受理", "Pre-verified plan switch accepted", "予備プラン切替を受理", "예비 플랜 전환 접수됨") },
                        "409": { "description": locale.pick("方案完整性校验失败或控制权冲突", "方案完整性校驗失敗或控制權衝突", "Plan integrity check failed or control conflict", "プラン改ざん検知または制御競合", "플랜 무결성 실패 또는 제어 충돌") }
                    }
                }
            }),
        );
    }

    if session
        .require(ActionPermission::StartDeclarativeBatch)
        .is_ok()
    {
        paths.insert(
            format!("{api_prefix}/batches/start"),
            json!({
                "post": {
                    "operationId": "startDeclarativeBatch",
                    "summary": locale.pick(
                        "启动预授权声明式连续刷本批次（校验磁盘配置、自动预热资源、合并持久化 10 项悬浮窗启动参数并实时自动扣减、执行圣晶石本机开关保护与组合停止条件）",
                        "啟動預授權宣告式連續刷本批次（校驗磁碟設定、自動預熱資源、合併持久化 10 項懸浮窗啟動參數並即時自動扣減、執行聖晶石本機開關保護與組合停止條件）",
                        "Start a pre-authorized declarative batch with disk check, resource auto-prewarm, full 10-param launcher options persistence & live auto-decrement, SQ protection, and composite stop conditions",
                        "事前承認済みの宣言的周回バッチを開始（ディスク検証・リソース準備・10 項目起動オプション永続化＆自動減算・聖晶石保護・複合停止条件）",
                        "사전 승인된 선언형 연속 파밍 배치 시작 (디스크 검증, 리소스 예열, 10개 실행 옵션 저장 및 실시간 차감, 성정석 보호, 복합 중지 조건)",
                    ),
                    "requestBody": {
                        "required": true,
                        "content": {
                            "application/json": {
                                "schema": {
                                    "type": "object",
                                    "required": ["presetId"],
                                    "properties": {
                                        "instanceId": { "type": "string" },
                                        "campaignId": { "type": "string" },
                                        "presetId": { "type": "string" },
                                        "profileId": { "type": "string" },
                                        "region": { "type": "string" },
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
                                        "autoLaunchGame": { "type": "boolean" },
                                        "launchMode": { "type": "string", "enum": ["auto", "virtual", "overlay", "floating"] },
                                        "launchPackageName": { "type": "string" },
                                        "overridePatchValidationId": { "type": "string" }
                                    }
                                }
                            }
                        }
                    },
                    "responses": {
                        "202": { "description": locale.pick("连续刷本批次启动已受理", "連續刷本批次啟動已受理", "Batch launch accepted", "バッチ開始を受理", "배치 시작 접수됨") },
                        "403": { "description": locale.pick("缺少 allowDeclarativeBatchStart 授权或触发 SQ_POLICY_LOCAL_UI_ONLY", "缺少 allowDeclarativeBatchStart 授權或觸發 SQ_POLICY_LOCAL_UI_ONLY", "Missing allowDeclarativeBatchStart or SQ_POLICY_LOCAL_UI_ONLY", "allowDeclarativeBatchStart 未許可または SQ_POLICY_LOCAL_UI_ONLY", "allowDeclarativeBatchStart 미허용 또는 SQ_POLICY_LOCAL_UI_ONLY") },
                        "409": { "description": locale.pick("方案完整性校验失败或控制权冲突", "方案完整性校驗失敗或控制權衝突", "Plan tampered or control conflict", "プラン改ざんまたは制御競合", "플랜 변조 또는 제어 충돌") }
                    }
                }
            }),
        );
        paths.insert(
            format!("{api_prefix}/batches/active/adjust"),
            json!({
                "post": {
                    "operationId": "adjustActiveBatchQuota",
                    "summary": locale.pick(
                        "在线调整当前活跃批次的 limitRuns 与 refillCount（绑定 expectedControlEpoch，严格遵守圣晶石本机开关）",
                        "線上調整目前活躍批次的 limitRuns 與 refillCount（綁定 expectedControlEpoch，嚴格遵守聖晶石本機開關）",
                        "Online adjust limitRuns / refillCount for active batch (controlEpoch-bound, strict local-UI SQ gate)",
                        "実行中バッチの limitRuns／refillCount をオンライン調整（controlEpoch 連動・ローカル聖晶石スイッチ厳守）",
                        "실행 중인 배치의 limitRuns/refillCount 온라인 조정 (controlEpoch 검증 및 로컬 성정석 스위치 준수)",
                    ),
                    "requestBody": {
                        "required": true,
                        "content": {
                            "application/json": {
                                "schema": {
                                    "type": "object",
                                    "required": ["expectedControlEpoch"],
                                    "properties": {
                                        "instanceId": { "type": "string" },
                                        "expectedControlEpoch": { "type": "integer" },
                                        "limitRuns": { "type": "integer", "minimum": 1, "maximum": 999 },
                                        "refillCount": { "type": "integer", "minimum": 0, "maximum": 999 },
                                        "reason": { "type": "string" }
                                    }
                                }
                            }
                        }
                    },
                    "responses": {
                        "202": { "description": locale.pick("配额调整已受理", "配額調整已受理", "Quota adjustment accepted", "クォータ調整を受理", "할당량 조정 접수됨") },
                        "403": { "description": locale.pick("触发 SQ_POLICY_LOCAL_UI_ONLY 或缺少权限", "觸發 SQ_POLICY_LOCAL_UI_ONLY 或缺少權限", "SQ_POLICY_LOCAL_UI_ONLY or forbidden", "SQ_POLICY_LOCAL_UI_ONLY または権限不足", "SQ_POLICY_LOCAL_UI_ONLY 또는 권한 없음") },
                        "409": { "description": locale.pick("无活跃批次或控制冲突", "無活躍批次或控制衝突", "ACTIVE_BATCH_NOT_FOUND or control conflict", "アクティブバッチなしまたは制御競合", "활성 배치 없음 또는 제어 충돌") },
                        "412": { "description": locale.pick("controlEpoch 前置条件不匹配", "controlEpoch 前置條件不符", "controlEpoch mismatch", "controlEpoch 不一致", "controlEpoch 불일치") }
                    }
                }
            }),
        );
    }

    json!({
        "openapi": "3.1.0",
        "info": {
            "title": locale.pick(
                "FGAA 远程控制台 API",
                "FGAA 遠端控制台 API",
                "FGAA Remote Console API",
                "FGAA リモートコンソール API",
                "FGAA 원격 콘솔 API",
            ),
            "version": "1.0.0",
            "description": locale.pick(
                "按当前已认证会话角色与授权范围动态裁剪的 FGAA 远程控制接口定义。",
                "依目前已完成驗證的工作階段角色與授權範圍動態裁剪的 FGAA 遠端控制介面定義。",
                "Permission-trimmed API specification for the authenticated FGAA Remote Console session.",
                "認証済みセッションのロールと許可範囲に応じて動的に生成された FGAA リモートコンソール API 定義。",
                "인증된 세션 역할과 권한 범위에 따라 동적으로 구성된 FGAA 원격 콘솔 API 명세.",
            )
        },
        "components": {
            "securitySchemes": {
                "bearerAuth": {
                    "type": "http",
                    "scheme": "bearer"
                }
            }
        },
        "security": [{ "bearerAuth": [] }],
        "paths": paths
    })
}
