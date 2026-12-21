//! Bounded startup timing instrumentation shared across desktop and Android.
//! Records process-relative and Activity-generation-relative milestones without blocking startup.

use serde::{Deserialize, Serialize};
use std::collections::HashSet;
use std::sync::atomic::{AtomicU64, Ordering};
use std::sync::{Mutex, OnceLock};
use std::time::Instant;

const MAX_STARTUP_MARKS: usize = 256;

static PROCESS_START: OnceLock<Instant> = OnceLock::new();
static GENERATION: AtomicU64 = AtomicU64::new(0);
static STATE: OnceLock<Mutex<MetricsState>> = OnceLock::new();

struct MetricsState {
    generation: u64,
    generation_start: Instant,
    marks: Vec<StartupMark>,
    frontend_marks: Vec<FrontendStartupMark>,
    once_keys: HashSet<String>,
}

#[derive(Clone, Debug, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct FrontendStartupMark {
    pub source: String,
    pub boot_id: String,
    pub phase: String,
    pub elapsed_ms: f64,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub duration_ms: Option<f64>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub detail: Option<serde_json::Value>,
    #[serde(default)]
    pub host_elapsed_ms: u64,
}

#[derive(Clone, Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct StartupMark {
    pub generation: u64,
    pub phase: String,
    pub elapsed_ms: u64,
    pub generation_elapsed_ms: u64,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub duration_ms: Option<u64>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub detail: Option<String>,
}

#[derive(Clone, Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct StartupMetricsSnapshot {
    pub generation: u64,
    pub process_uptime_ms: u64,
    pub generation_uptime_ms: u64,
    pub marks: Vec<StartupMark>,
    pub frontend_marks: Vec<FrontendStartupMark>,
}

fn process_start() -> Instant {
    *PROCESS_START.get_or_init(Instant::now)
}

fn state() -> &'static Mutex<MetricsState> {
    STATE.get_or_init(|| {
        let now = process_start();
        Mutex::new(MetricsState {
            generation: 0,
            generation_start: now,
            marks: Vec::with_capacity(32),
            frontend_marks: Vec::with_capacity(32),
            once_keys: HashSet::new(),
        })
    })
}

/// Start a new startup generation (called at process start and on Android Activity recreation).
pub fn begin_startup_generation() -> u64 {
    let p0 = process_start();
    let now = Instant::now();
    let next_gen = GENERATION.fetch_add(1, Ordering::SeqCst) + 1;
    let elapsed_ms = now.saturating_duration_since(p0).as_millis() as u64;
    if let Ok(mut guard) = state().lock() {
        guard.generation = next_gen;
        guard.generation_start = now;
        guard.frontend_marks.clear();
        guard.once_keys.clear();
        if guard.marks.len() < MAX_STARTUP_MARKS {
            guard.marks.push(StartupMark {
                generation: next_gen,
                phase: "process_start".to_string(),
                elapsed_ms,
                generation_elapsed_ms: 0,
                duration_ms: None,
                detail: Some(format!("gen={next_gen}")),
            });
        }
    }
    crate::early_log::info(
        "mxu_lib",
        &format!("[startup][metric] gen={next_gen} phase=process_start elapsed_ms={elapsed_ms}"),
    );
    next_gen
}

pub fn mark(phase: &str, detail: Option<String>) {
    record_internal(phase, None, detail, false);
}

pub fn record_span(phase: &str, duration_ms: u64, detail: Option<String>) {
    record_internal(phase, Some(duration_ms), detail, false);
}

pub fn mark_once_per_generation(phase: &str, detail: Option<String>) {
    record_internal(phase, None, detail, true);
}

fn record_internal(phase: &str, duration_ms: Option<u64>, detail: Option<String>, once: bool) {
    let p0 = process_start();
    let now = Instant::now();
    let elapsed_ms = now.saturating_duration_since(p0).as_millis() as u64;

    let (gen_id, gen_elapsed_ms) = {
        let Ok(mut guard) = state().lock() else {
            return;
        };
        if once && !guard.once_keys.insert(phase.to_string()) {
            return;
        }
        let gen_id = guard.generation.max(1);
        let gen_elapsed_ms = now
            .saturating_duration_since(guard.generation_start)
            .as_millis() as u64;
        if guard.marks.len() < MAX_STARTUP_MARKS {
            guard.marks.push(StartupMark {
                generation: gen_id,
                phase: phase.to_string(),
                elapsed_ms,
                generation_elapsed_ms: gen_elapsed_ms,
                duration_ms,
                detail: detail.clone(),
            });
        }
        (gen_id, gen_elapsed_ms)
    };

    let dur_part = duration_ms
        .map(|d| format!(" duration_ms={d}"))
        .unwrap_or_default();
    let detail_part = detail
        .as_deref()
        .map(|d| format!(" detail={d}"))
        .unwrap_or_default();
    log::info!(
        "[startup][metric] gen={gen_id} phase={phase} elapsed_ms={elapsed_ms} gen_ms={gen_elapsed_ms}{dur_part}{detail_part}"
    );
}

#[tauri::command]
pub fn record_frontend_startup_mark(mut mark: FrontendStartupMark) {
    let p0 = process_start();
    let now = Instant::now();
    mark.host_elapsed_ms = now.saturating_duration_since(p0).as_millis() as u64;
    if let Ok(mut guard) = state().lock() {
        if guard.frontend_marks.len() < MAX_STARTUP_MARKS {
            guard.frontend_marks.push(mark);
        }
    }
}

#[tauri::command]
pub fn get_startup_metrics() -> StartupMetricsSnapshot {
    let p0 = process_start();
    let now = Instant::now();
    let process_uptime_ms = now.saturating_duration_since(p0).as_millis() as u64;
    if let Ok(guard) = state().lock() {
        return StartupMetricsSnapshot {
            generation: guard.generation.max(1),
            process_uptime_ms,
            generation_uptime_ms: now
                .saturating_duration_since(guard.generation_start)
                .as_millis() as u64,
            marks: guard.marks.clone(),
            frontend_marks: guard.frontend_marks.clone(),
        };
    }
    StartupMetricsSnapshot {
        generation: GENERATION.load(Ordering::SeqCst).max(1),
        process_uptime_ms,
        generation_uptime_ms: process_uptime_ms,
        marks: Vec::new(),
        frontend_marks: Vec::new(),
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn records_bounded_marks_and_once_per_generation() {
        let gen1 = begin_startup_generation();
        mark_once_per_generation("first_ipc_get_data_dir", Some("ok".into()));
        mark_once_per_generation("first_ipc_get_data_dir", Some("dup".into()));
        record_span("setup_maa_autoload", 42, Some("branch=hit".into()));
        let snap = get_startup_metrics();
        assert_eq!(snap.generation, gen1);
        let ipc_count = snap
            .marks
            .iter()
            .filter(|m| m.generation == gen1 && m.phase == "first_ipc_get_data_dir")
            .count();
        assert_eq!(ipc_count, 1);
        assert!(snap
            .marks
            .iter()
            .any(|m| m.generation == gen1 && m.phase == "setup_maa_autoload" && m.duration_ms == Some(42)));
    }
}
