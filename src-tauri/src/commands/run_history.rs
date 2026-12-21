//! 任务运行历史记录
//!
//! 每个实例一个 JSON 文件，保存在应用数据目录的 `history/` 下。
//! 记录内容由前端构造，后端只负责按 `id` 去重写入、限制条数和读取。

use std::path::PathBuf;
use std::sync::Mutex;

use serde_json::Value;

use super::utils::get_app_data_dir;

/// 每个实例最多保留的运行次数
const MAX_RECORDS_PER_INSTANCE: usize = 50;

/// 串行化同一进程内的读改写，避免并发写入互相覆盖
static HISTORY_LOCK: Mutex<()> = Mutex::new(());

fn history_file(instance_id: &str) -> Result<PathBuf, String> {
    let valid = !instance_id.is_empty()
        && instance_id
            .chars()
            .all(|c| c.is_ascii_alphanumeric() || c == '-' || c == '_');
    if !valid {
        return Err(format!(
            "{}: {}",
            crate::app_lang::tr(
                "非法的实例 ID",
                "無效的實例 ID",
                "Invalid instance ID",
                "無効なインスタンス ID",
                "잘못된 인스턴스 ID",
            ),
            instance_id
        ));
    }
    Ok(get_app_data_dir()?
        .join("history")
        .join(format!("{}.json", instance_id)))
}

fn read_records(path: &PathBuf) -> Result<Vec<Value>, String> {
    let content = match std::fs::read_to_string(path) {
        Ok(content) => content,
        Err(e) if e.kind() == std::io::ErrorKind::NotFound => return Ok(Vec::new()),
        Err(e) => {
            return Err(format!(
                "{}: {}",
                crate::app_lang::tr(
                    "读取历史记录失败",
                    "讀取歷史記錄失敗",
                    "Failed to read run history",
                    "実行履歴の読み込みに失敗しました",
                    "실행 기록 읽기 실패",
                ),
                e
            ));
        }
    };
    serde_json::from_str::<Vec<Value>>(&content).map_err(|e| {
        format!(
            "{}: {}",
            crate::app_lang::tr(
                "解析历史记录失败",
                "解析歷史記錄失敗",
                "Failed to parse run history",
                "実行履歴の解析に失敗しました",
                "실행 기록 파싱 실패",
            ),
            e
        )
    })
}

fn write_records(path: &PathBuf, records: &[Value]) -> Result<(), String> {
    if let Some(dir) = path.parent() {
        std::fs::create_dir_all(dir).map_err(|e| {
            format!(
                "{}: {}",
                crate::app_lang::tr(
                    "创建历史记录目录失败",
                    "建立歷史記錄目錄失敗",
                    "Failed to create run history directory",
                    "実行履歴ディレクトリの作成に失敗しました",
                    "실행 기록 디렉터리 생성 실패",
                ),
                e
            )
        })?;
    }
    let content = serde_json::to_string(records).map_err(|e| e.to_string())?;
    let tmp_path = path.with_extension("json.tmp");
    std::fs::write(&tmp_path, content).map_err(|e| {
        format!(
            "{}: {}",
            crate::app_lang::tr(
                "写入历史记录失败",
                "寫入歷史記錄失敗",
                "Failed to write run history",
                "実行履歴の書き込みに失敗しました",
                "실행 기록 쓰기 실패",
            ),
            e
        )
    })?;
    std::fs::rename(&tmp_path, path).map_err(|e| {
        format!(
            "{}: {}",
            crate::app_lang::tr(
                "写入历史记录失败",
                "寫入歷史記錄失敗",
                "Failed to write run history",
                "実行履歴の書き込みに失敗しました",
                "실행 기록 쓰기 실패",
            ),
            e
        )
    })
}

/// 读取实例的运行历史（按写入顺序，最新的在最后）
pub fn load(instance_id: &str) -> Result<Vec<Value>, String> {
    let path = history_file(instance_id)?;
    let _guard = HISTORY_LOCK.lock().map_err(|e| e.to_string())?;
    read_records(&path)
}

/// 写入一条运行记录；已有相同 `id` 的记录会被替换
pub fn save(instance_id: &str, record: Value) -> Result<(), String> {
    let path = history_file(instance_id)?;
    let _guard = HISTORY_LOCK.lock().map_err(|e| e.to_string())?;
    let mut records = match read_records(&path) {
        Ok(records) => records,
        Err(e) => {
            // 已有文件无法读取时先备份，避免新记录直接覆盖掉旧内容
            let backup_path = path.with_extension("json.bak");
            log::warn!("{}，已备份到 {}", e, backup_path.display());
            std::fs::rename(&path, &backup_path).map_err(|e| {
                format!(
                    "{}: {}",
                    crate::app_lang::tr(
                        "备份历史记录失败",
                        "備份歷史記錄失敗",
                        "Failed to back up run history",
                        "実行履歴のバックアップに失敗しました",
                        "실행 기록 백업 실패",
                    ),
                    e
                )
            })?;
            Vec::new()
        }
    };

    let record_id = record.get("id").cloned();
    match records
        .iter()
        .position(|r| record_id.is_some() && r.get("id") == record_id.as_ref())
    {
        Some(index) => records[index] = record,
        None => records.push(record),
    }

    if records.len() > MAX_RECORDS_PER_INSTANCE {
        let excess = records.len() - MAX_RECORDS_PER_INSTANCE;
        records.drain(..excess);
    }

    write_records(&path, &records)
}

/// 清空实例的运行历史
pub fn clear(instance_id: &str) -> Result<(), String> {
    let path = history_file(instance_id)?;
    let _guard = HISTORY_LOCK.lock().map_err(|e| e.to_string())?;
    match std::fs::remove_file(&path) {
        Ok(()) => Ok(()),
        Err(e) if e.kind() == std::io::ErrorKind::NotFound => Ok(()),
        Err(e) => Err(format!(
            "{}: {}",
            crate::app_lang::tr(
                "清空历史记录失败",
                "清空歷史記錄失敗",
                "Failed to clear run history",
                "実行履歴の消去に失敗しました",
                "실행 기록 지우기 실패",
            ),
            e
        )),
    }
}

#[tauri::command]
pub fn get_run_history(instance_id: String) -> Result<Vec<Value>, String> {
    load(&instance_id)
}

#[tauri::command]
pub fn save_run_history(instance_id: String, record: Value) -> Result<(), String> {
    save(&instance_id, record)
}

#[tauri::command]
pub fn clear_run_history(instance_id: String) -> Result<(), String> {
    clear(&instance_id)
}
