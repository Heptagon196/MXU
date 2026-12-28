//! P4-7d Pure-Rust Offline Quest Mechanics Lookup, Battle Bundle Builder & Stress Report Cache
//! (Section 5.5 / T34 / T35).
//!
//! Zero WebView dependency, zero new Cargo crates:
//! - Reuses `atlas_cache::fetch_quest_phase_impl` for disk-cached/mirror quest phases.
//! - Reuses `battle_bundle::chaldea_build_battle_bundle` for deterministic `inputFingerprint`.
//! - Reads cached P4-1 stress reports directly from `<storage_root>/data/fgaa/stress-reports/`.

use std::fs;
use std::path::Path;

use serde::{Deserialize, Serialize};
use serde_json::Value;

use crate::atlas_cache;
use crate::battle_bundle::{self, BattleInputBundle};
use crate::fgaa_stress_store::StressReportListItemDto;

const MAX_STRESS_REPORT_BYTES: usize = 16 * 1024 * 1024;
const MAX_SEGMENT_LEN: usize = 128;

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct EnemyMechanicSummary {
    pub svt_id: i64,
    pub name: String,
    pub class_id: i64,
    pub class_name: String,
    pub attribute: String,
    #[serde(default)]
    pub hp_bars: Vec<i64>,
    #[serde(default)]
    pub traits: Vec<String>,
    #[serde(default)]
    pub opening_passives: Vec<String>,
    #[serde(default)]
    pub field_ai_ids: Vec<i64>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct WaveMechanicSummary {
    pub wave: usize,
    pub enemies: Vec<EnemyMechanicSummary>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct FieldAiTriggerSummary {
    pub ai_id: i64,
    pub source: String,
    pub condition: String,
    pub effect_summary: String,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ClassAffinityOverride {
    pub attacker_class: String,
    pub defender_class: String,
    pub multiplier: f64,
    pub note: String,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct QuestMechanicsSummary {
    pub quest_id: i64,
    pub phase: i64,
    pub region: String,
    pub name: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub ap_cost: Option<i64>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub recommended_level: Option<i64>,
    pub waves: Vec<WaveMechanicSummary>,
    #[serde(default)]
    pub field_ai_triggers: Vec<FieldAiTriggerSummary>,
    #[serde(default)]
    pub class_affinity_overrides: Vec<ClassAffinityOverride>,
    pub source: String,
}

fn class_name_from_id(class_id: i64) -> &'static str {
    match class_id {
        1 => "saber",
        2 => "archer",
        3 => "lancer",
        4 => "rider",
        5 => "caster",
        6 => "assassin",
        7 => "berserker",
        8 => "shielder",
        9 => "ruler",
        10 => "alterEgo",
        11 => "avenger",
        23 => "moonCancer",
        25 => "foreigner",
        28 => "pretender",
        33 => "beast",
        _ => "unknown",
    }
}

fn extract_trait_names(enemy: &Value) -> Vec<String> {
    let mut out = Vec::new();
    let sources = [
        enemy.get("traits"),
        enemy.pointer("/svt/traits"),
        enemy.get("individuality"),
    ];
    for src in sources.into_iter().flatten() {
        if let Some(arr) = src.as_array() {
            for item in arr {
                let label = if let Some(s) = item.as_str() {
                    s.trim().to_string()
                } else if let Some(name) = item.get("name").and_then(|v| v.as_str()) {
                    name.trim().to_string()
                } else if let Some(id) = item.get("id").and_then(|v| v.as_i64()) {
                    format!("trait:{id}")
                } else if let Some(id) = item.as_i64() {
                    format!("trait:{id}")
                } else {
                    continue;
                };
                if !label.is_empty() && !out.contains(&label) {
                    out.push(label);
                }
            }
        }
    }
    out
}

fn extract_opening_passives(enemy: &Value) -> Vec<String> {
    let mut out = Vec::new();
    let candidate_paths = [
        enemy.get("skills"),
        enemy.get("passiveSkills"),
        enemy.pointer("/skills/td"),
        enemy.pointer("/svt/classPassive"),
        enemy.pointer("/svt/extraPassive"),
    ];
    for candidate in candidate_paths.into_iter().flatten() {
        if let Some(arr) = candidate.as_array() {
            for item in arr {
                let label = if let Some(s) = item.as_str() {
                    s.trim().to_string()
                } else if let Some(name) = item.get("name").and_then(|v| v.as_str()) {
                    let detail = item
                        .get("detail")
                        .and_then(|v| v.as_str())
                        .map(str::trim)
                        .filter(|s| !s.is_empty());
                    match detail {
                        Some(d) => format!("{name}: {d}"),
                        None => name.trim().to_string(),
                    }
                } else if let Some(id) = item.get("id").and_then(|v| v.as_i64()) {
                    format!("skill:{id}")
                } else if let Some(id) = item.as_i64() {
                    format!("skill:{id}")
                } else {
                    continue;
                };
                if !label.is_empty() && !out.contains(&label) {
                    out.push(label);
                }
            }
        }
    }
    // Check Atlas `skills.passive` / `skills.entry` object shape as well.
    if let Some(sk_obj) = enemy.get("skills").and_then(|v| v.as_object()) {
        for key in ["passive", "entry", "death", "turnStart", "shift"] {
            if let Some(arr) = sk_obj.get(key).and_then(|v| v.as_array()) {
                for item in arr {
                    let label = item
                        .get("name")
                        .and_then(|v| v.as_str())
                        .map(|n| format!("[{key}] {n}"))
                        .or_else(|| {
                            item.get("id")
                                .and_then(|v| v.as_i64())
                                .map(|id| format!("[{key}] skill:{id}"))
                        });
                    if let Some(l) = label {
                        if !out.contains(&l) {
                            out.push(l);
                        }
                    }
                }
            }
        }
    }
    out
}

fn extract_hp_bars(enemy: &Value) -> Vec<i64> {
    let mut bars = Vec::new();
    if let Some(hp) = enemy.get("hp").and_then(|v| v.as_i64()).filter(|&n| n > 0) {
        bars.push(hp);
    }
    if let Some(arr) = enemy.get("hpBars").and_then(|v| v.as_array()) {
        bars.clear();
        for item in arr {
            if let Some(n) = item.as_i64().filter(|&n| n > 0) {
                bars.push(n);
            } else if let Some(n) = item.get("hp").and_then(|v| v.as_i64()).filter(|&n| n > 0) {
                bars.push(n);
            }
        }
    }
    if let Some(shifts) = enemy.get("shifts").and_then(|v| v.as_array()) {
        for shift in shifts {
            if let Some(hp) = shift.get("hp").and_then(|v| v.as_i64()).filter(|&n| n > 0) {
                bars.push(hp);
            }
        }
    }
    bars
}

fn extract_field_ai_triggers(raw_phase: &Value) -> Vec<FieldAiTriggerSummary> {
    let mut triggers = Vec::new();
    let collect_from = |arr: &[Value], source: &str, out: &mut Vec<FieldAiTriggerSummary>| {
        for item in arr {
            let ai_id = item
                .get("id")
                .or_else(|| item.get("aiId"))
                .and_then(|v| v.as_i64())
                .unwrap_or(0);
            let condition = item
                .get("cond")
                .or_else(|| item.get("condition"))
                .and_then(|v| v.as_str())
                .unwrap_or("always")
                .to_string();
            let effect = item
                .get("infoText")
                .or_else(|| item.get("detail"))
                .or_else(|| item.get("actType"))
                .and_then(|v| v.as_str())
                .unwrap_or("ai_action")
                .to_string();
            out.push(FieldAiTriggerSummary {
                ai_id,
                source: source.to_string(),
                condition,
                effect_summary: effect,
            });
        }
    };

    if let Some(arr) = raw_phase.get("fieldAis").and_then(|v| v.as_array()) {
        collect_from(arr, "quest_field_ai", &mut triggers);
    }
    if let Some(stages) = raw_phase.get("stages").and_then(|v| v.as_array()) {
        for (idx, stage) in stages.iter().enumerate() {
            if let Some(arr) = stage.get("fieldAis").and_then(|v| v.as_array()) {
                collect_from(arr, &format!("wave_{}_field_ai", idx + 1), &mut triggers);
            }
            if let Some(enemies) = stage.get("enemies").and_then(|v| v.as_array()) {
                for enemy in enemies {
                    if let Some(ai_obj) = enemy.get("ai").and_then(|v| v.as_object()) {
                        if let Some(acts) = ai_obj.get("acts").and_then(|v| v.as_array()) {
                            let ename = enemy
                                .get("name")
                                .or_else(|| enemy.pointer("/svt/name"))
                                .and_then(|v| v.as_str())
                                .unwrap_or("enemy");
                            collect_from(
                                acts,
                                &format!("wave_{}_enemy:{}", idx + 1, ename),
                                &mut triggers,
                            );
                        }
                    }
                }
            }
        }
    }
    triggers
}

fn extract_class_affinity_overrides(raw_phase: &Value) -> Vec<ClassAffinityOverride> {
    let mut overrides = Vec::new();
    let parse_table = |val: &Value, note: &str, out: &mut Vec<ClassAffinityOverride>| {
        if let Some(arr) = val.as_array() {
            for item in arr {
                let atk = item
                    .get("attackerClass")
                    .or_else(|| item.get("atkClass"))
                    .and_then(|v| v.as_str())
                    .or_else(|| {
                        item.get("atk")
                            .and_then(|v| v.as_i64())
                            .map(class_name_from_id)
                    })
                    .unwrap_or("any")
                    .to_string();
                let def = item
                    .get("defenderClass")
                    .or_else(|| item.get("defClass"))
                    .and_then(|v| v.as_str())
                    .or_else(|| {
                        item.get("def")
                            .and_then(|v| v.as_i64())
                            .map(class_name_from_id)
                    })
                    .unwrap_or("any")
                    .to_string();
                let mult = item
                    .get("multiplier")
                    .or_else(|| item.get("damageRate"))
                    .and_then(|v| v.as_f64())
                    .map(|m| if m > 10.0 { m / 1000.0 } else { m })
                    .unwrap_or(1.0);
                out.push(ClassAffinityOverride {
                    attacker_class: atk,
                    defender_class: def,
                    multiplier: mult,
                    note: note.to_string(),
                });
            }
        } else if let Some(obj) = val.as_object() {
            for (atk, inner) in obj {
                if let Some(def_map) = inner.as_object() {
                    for (def, rate) in def_map {
                        if let Some(m) = rate.as_f64() {
                            let normalized = if m > 10.0 { m / 1000.0 } else { m };
                            out.push(ClassAffinityOverride {
                                attacker_class: atk.clone(),
                                defender_class: def.clone(),
                                multiplier: normalized,
                                note: note.to_string(),
                            });
                        }
                    }
                }
            }
        }
    };

    if let Some(v) = raw_phase.get("classRelationOverwrite") {
        parse_table(v, "quest_class_relation_overwrite", &mut overrides);
    }
    if let Some(stages) = raw_phase.get("stages").and_then(|v| v.as_array()) {
        for (idx, stage) in stages.iter().enumerate() {
            if let Some(enemies) = stage.get("enemies").and_then(|v| v.as_array()) {
                for enemy in enemies {
                    if let Some(v) = enemy
                        .get("classRelationOverwrite")
                        .or_else(|| enemy.pointer("/svt/classRelationOverwrite"))
                    {
                        parse_table(v, &format!("wave_{}_enemy_override", idx + 1), &mut overrides);
                    }
                }
            }
        }
    }
    overrides
}

/// Pure, deterministic parser turning an Atlas/Chaldea quest-phase JSON object into a compact
/// text-friendly `QuestMechanicsSummary` (T34).
pub fn parse_quest_phase_mechanics(
    quest_id: i64,
    phase: i64,
    region: &str,
    raw_phase: &Value,
) -> QuestMechanicsSummary {
    let name = raw_phase
        .get("name")
        .and_then(|v| v.as_str())
        .unwrap_or("")
        .to_string();
    let ap_cost = raw_phase
        .get("consume")
        .or_else(|| raw_phase.get("ap"))
        .and_then(|v| v.as_i64());
    let recommended_level = raw_phase
        .get("recommendLv")
        .or_else(|| raw_phase.get("recommendedLevel"))
        .and_then(|v| v.as_i64());

    let mut waves = Vec::new();
    if let Some(stages) = raw_phase.get("stages").and_then(|v| v.as_array()) {
        for (idx, stage) in stages.iter().enumerate() {
            let mut enemies_out = Vec::new();
            if let Some(enemies) = stage.get("enemies").and_then(|v| v.as_array()) {
                for enemy in enemies {
                    let svt_id = enemy
                        .get("svtId")
                        .or_else(|| enemy.pointer("/svt/id"))
                        .and_then(|v| v.as_i64())
                        .unwrap_or(0);
                    let ename = enemy
                        .get("name")
                        .or_else(|| enemy.pointer("/svt/name"))
                        .and_then(|v| v.as_str())
                        .unwrap_or("Unknown Enemy")
                        .to_string();
                    let class_id = enemy
                        .get("classId")
                        .or_else(|| enemy.pointer("/svt/classId"))
                        .and_then(|v| v.as_i64())
                        .unwrap_or(0);
                    let class_name = enemy
                        .get("className")
                        .or_else(|| enemy.pointer("/svt/className"))
                        .and_then(|v| v.as_str())
                        .unwrap_or_else(|| class_name_from_id(class_id))
                        .to_string();
                    let attribute = enemy
                        .get("attribute")
                        .or_else(|| enemy.pointer("/svt/attribute"))
                        .and_then(|v| v.as_str())
                        .unwrap_or("unknown")
                        .to_string();

                    let mut ai_ids = Vec::new();
                    if let Some(id) = enemy.get("aiId").and_then(|v| v.as_i64()).filter(|&n| n > 0) {
                        ai_ids.push(id);
                    }
                    if let Some(id) = enemy
                        .pointer("/ai/id")
                        .and_then(|v| v.as_i64())
                        .filter(|&n| n > 0)
                    {
                        if !ai_ids.contains(&id) {
                            ai_ids.push(id);
                        }
                    }

                    enemies_out.push(EnemyMechanicSummary {
                        svt_id,
                        name: ename,
                        class_id,
                        class_name,
                        attribute,
                        hp_bars: extract_hp_bars(enemy),
                        traits: extract_trait_names(enemy),
                        opening_passives: extract_opening_passives(enemy),
                        field_ai_ids: ai_ids,
                    });
                }
            }
            waves.push(WaveMechanicSummary {
                wave: idx + 1,
                enemies: enemies_out,
            });
        }
    }

    QuestMechanicsSummary {
        quest_id,
        phase,
        region: region.to_ascii_uppercase(),
        name,
        ap_cost,
        recommended_level,
        waves,
        field_ai_triggers: extract_field_ai_triggers(raw_phase),
        class_affinity_overrides: extract_class_affinity_overrides(raw_phase),
        source: "atlas_cache_rust".to_string(),
    }
}

/// Fetches a quest phase via Rust `atlas_cache` (disk cache first, Atlas mirror fallback)
/// and returns its structured text mechanics summary (zero WebView).
pub async fn fetch_quest_mechanics(
    region: Option<&str>,
    quest_id: i64,
    phase: i64,
    enemy_hash: Option<&str>,
    force_refresh: bool,
) -> Result<QuestMechanicsSummary, String> {
    if quest_id <= 0 || phase <= 0 {
        return Err("INVALID_QUEST_ID: questId and phase must be positive integers".into());
    }
    let (region_upper, _) = atlas_cache::normalize_atlas_region(region);
    let raw = atlas_cache::fetch_quest_phase_impl(
        Some(region_upper),
        quest_id,
        phase,
        enemy_hash,
        force_refresh,
    )
    .await?;
    Ok(parse_quest_phase_mechanics(
        quest_id,
        phase,
        region_upper,
        &raw,
    ))
}

/// Builds a deterministic `BattleInputBundle` + `inputFingerprint` purely in Rust.
pub async fn build_simulation_bundle(
    region: Option<String>,
    formation: Value,
    quest_ref: Option<Value>,
    custom_quest_phase: Option<Value>,
) -> Result<BattleInputBundle, String> {
    battle_bundle::chaldea_build_battle_bundle(region, formation, quest_ref, custom_quest_phase)
        .await
}

fn validate_safe_segment<'a>(label: &str, value: &'a str) -> Result<&'a str, String> {
    if value.is_empty() || value.len() > MAX_SEGMENT_LEN {
        return Err(format!("INVALID_{label}: invalid length"));
    }
    if value == "." || value == ".." || value.contains("..") {
        return Err(format!("INVALID_{label}: path traversal rejected"));
    }
    if !value
        .bytes()
        .all(|b| b.is_ascii_alphanumeric() || b == b'.' || b == b'_' || b == b'-')
    {
        return Err(format!("INVALID_{label}: unsupported characters"));
    }
    Ok(value)
}

/// Lists cached P4-1 stress reports from `<storage_root>/data/fgaa/stress-reports/`.
/// When `plan_id` is `None`, scans all plan subdirectories.
pub fn list_cached_stress_reports(
    storage_root: &Path,
    plan_id: Option<&str>,
) -> Result<Vec<StressReportListItemDto>, String> {
    let base_dir = storage_root.join("data").join("fgaa").join("stress-reports");
    if !base_dir.is_dir() {
        return Ok(Vec::new());
    }

    let plan_dirs: Vec<(String, std::path::PathBuf)> = if let Some(pid) = plan_id {
        let safe = validate_safe_segment("PLAN_ID", pid)?;
        let dir = base_dir.join(safe);
        if dir.is_dir() {
            vec![(safe.to_string(), dir)]
        } else {
            Vec::new()
        }
    } else {
        let mut dirs = Vec::new();
        for entry in fs::read_dir(&base_dir).map_err(|e| e.to_string())?.flatten() {
            let path = entry.path();
            if !path.is_dir() {
                continue;
            }
            if let Some(name) = path.file_name().and_then(|s| s.to_str()) {
                if validate_safe_segment("PLAN_ID", name).is_ok() {
                    dirs.push((name.to_string(), path));
                }
            }
        }
        dirs
    };

    let mut items = Vec::new();
    for (pid, dir) in plan_dirs {
        let Ok(entries) = fs::read_dir(&dir) else {
            continue;
        };
        for entry in entries.flatten() {
            let path = entry.path();
            if path.extension().and_then(|s| s.to_str()) != Some("json") {
                continue;
            }
            let Ok(meta) = fs::metadata(&path) else {
                continue;
            };
            if meta.len() as usize > MAX_STRESS_REPORT_BYTES {
                continue;
            }
            let Ok(raw) = fs::read_to_string(&path) else {
                continue;
            };
            let Ok(val) = serde_json::from_str::<Value>(&raw) else {
                continue;
            };
            let fp = val
                .get("fingerprint")
                .and_then(|f| f.get("fingerprint"))
                .and_then(|v| v.as_str())
                .or_else(|| path.file_stem().and_then(|s| s.to_str()))
                .unwrap_or_default()
                .to_owned();
            items.push(StressReportListItemDto {
                plan_id: val
                    .get("planId")
                    .and_then(|v| v.as_str())
                    .unwrap_or(&pid)
                    .to_owned(),
                fingerprint: fp,
                created_at: val
                    .get("createdAt")
                    .and_then(|v| v.as_str())
                    .unwrap_or_default()
                    .to_owned(),
                profile: val
                    .get("profile")
                    .and_then(|v| v.as_str())
                    .unwrap_or("fast")
                    .to_owned(),
                sim_pass_rate: val
                    .get("simPassRate")
                    .and_then(|v| v.as_f64())
                    .unwrap_or(0.0),
                exec_safe_pass_rate: val
                    .get("execSafePassRate")
                    .and_then(|v| v.as_f64())
                    .unwrap_or(0.0),
            });
        }
    }

    items.sort_by(|a, b| b.created_at.cmp(&a.created_at));
    Ok(items)
}

/// Loads a specific cached P4-1 stress report JSON by `(plan_id, fingerprint)` if present.
pub fn load_cached_stress_report(
    storage_root: &Path,
    plan_id: &str,
    fingerprint: &str,
) -> Result<Option<Value>, String> {
    let safe_plan = validate_safe_segment("PLAN_ID", plan_id)?;
    let safe_fp = validate_safe_segment("FINGERPRINT", fingerprint)?;
    let target = storage_root
        .join("data")
        .join("fgaa")
        .join("stress-reports")
        .join(safe_plan)
        .join(format!("{safe_fp}.json"));
    if !target.is_file() {
        return Ok(None);
    }
    let meta = fs::metadata(&target).map_err(|e| e.to_string())?;
    if meta.len() as usize > MAX_STRESS_REPORT_BYTES {
        return Err("STRESS_REPORT_TOO_LARGE".into());
    }
    let raw = fs::read_to_string(&target).map_err(|e| e.to_string())?;
    let val: Value = serde_json::from_str(&raw).map_err(|e| e.to_string())?;
    Ok(Some(val))
}
