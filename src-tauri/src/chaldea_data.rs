//! Native Rust Chaldea Game Data Engine.
//!
//! Replaces the slow Flutter Web / Hive IndexedDB / dart2js pipeline with:
//! 1. Native parallel HTTP+gzip download & atomic disk cache (`<data_dir>/chaldea-data/`).
//! 2. Pre-compiled compact Wiki index (`index.v1.json`) loaded in ~10-20ms during app startup.
//! 3. On-demand structured detail builders (Servants, CEs, Items, Mystic Codes, Command Codes).
//! 4. 100% compatible `query_chaldea_catalog` RPC for Battle Config & AI Assistant (< 15ms).
//! 5. Native persisted `ChaldeaSettings`.

use std::collections::{BTreeMap, BTreeSet, HashMap, HashSet};
use std::fs;
use std::io::Read;
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{Arc, OnceLock, RwLock};
use std::time::Instant;

use flate2::read::GzDecoder;
use serde::{Deserialize, Serialize};
use serde_json::{json, Map, Value};
use tauri::{AppHandle, Emitter};

pub const CHALDEA_DATA_STATUS_EVENT: &str = "fgaa-chaldea-data-status";

const DATA_HOST_CN: &str = "https://data-cn.chaldea.center";
const DATA_HOST_GLOBAL: &str = "https://data.chaldea.center";
const ATLAS_ASSET_GLOBAL: &str = "https://static.atlasacademy.io";
const ATLAS_ASSET_CN: &str = "https://static.atlas.chaldea.center";
pub(crate) const ATLAS_API_GLOBAL: &str = "https://api.atlasacademy.io";
pub(crate) const ATLAS_API_CN: &str = "https://api.atlas.chaldea.center";
const INDEX_SCHEMA_VERSION: u32 = 7;

thread_local! {
    static WIKI_LANG_OVERRIDE: std::cell::Cell<Option<crate::app_lang::AppLang>> =
        const { std::cell::Cell::new(None) };
}

fn current_wiki_lang() -> crate::app_lang::AppLang {
    WIKI_LANG_OVERRIDE
        .with(|c| c.get())
        .unwrap_or(crate::app_lang::AppLang::ZhCn)
}

fn with_wiki_lang<R>(lang: crate::app_lang::AppLang, f: impl FnOnce() -> R) -> R {
    struct Reset(Option<crate::app_lang::AppLang>);
    impl Drop for Reset {
        fn drop(&mut self) {
            WIKI_LANG_OVERRIDE.with(|c| c.set(self.0));
        }
    }
    let prev = WIKI_LANG_OVERRIDE.with(|c| c.replace(Some(lang)));
    let _guard = Reset(prev);
    f()
}

fn resolve_request_wiki_lang(lang: Option<&str>) -> crate::app_lang::AppLang {
    match lang.map(str::trim).filter(|s| !s.is_empty()) {
        Some(raw) => crate::app_lang::AppLang::parse(raw),
        None => crate::app_lang::current_app_lang(),
    }
}

fn wiki_lang_mapping_region(lang: crate::app_lang::AppLang) -> &'static str {
    match lang {
        crate::app_lang::AppLang::ZhCn => "cn",
        crate::app_lang::AppLang::ZhTw => "tw",
        crate::app_lang::AppLang::EnUs => "na",
        crate::app_lang::AppLang::JaJp => "jp",
        crate::app_lang::AppLang::KoKr => "kr",
    }
}

fn pick_display_name(
    cn: &str,
    tw: &str,
    jp: &str,
    en: &str,
    kr: &str,
    lang: crate::app_lang::AppLang,
) -> String {
    let pick = |candidates: &[&str]| -> String {
        for c in candidates {
            let trimmed = c.trim();
            if !trimmed.is_empty() {
                return trimmed.to_string();
            }
        }
        String::new()
    };
    match lang {
        crate::app_lang::AppLang::ZhCn => pick(&[cn, tw, jp, en]),
        crate::app_lang::AppLang::ZhTw => pick(&[tw, cn, jp, en]),
        crate::app_lang::AppLang::EnUs => pick(&[en, jp, cn]),
        crate::app_lang::AppLang::JaJp => pick(&[jp, en, cn]),
        crate::app_lang::AppLang::KoKr => pick(&[kr, en, jp, cn]),
    }
}

/// Keys from `version.json` required for Wiki browsing, Detail views, Enemy trait lookup, and Battle Catalog queries.
/// Keeps download size compact (~5.7 MiB gzipped instead of full 77 MiB raw dump).
const REQUIRED_DATA_KEYS: &[&str] = &[
    "items",
    "entities",
    "servants",
    "craftEssences",
    "commandCodes",
    "mysticCodes",
    "baseSkills",
    "baseTds",
    "baseFunctions",
    "mappingData",
    "mappingPatch",
    "constData",
    "classBoards",
    "grandGraphs",
    "wiki.servants",
    "wiki.craftEssences",
    "wiki.commandCodes",
    "wars",
    "events",
];

// ============================================================================
// Public Settings & Status Models
// ============================================================================

#[derive(Clone, Debug, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct ChaldeaSettings {
    pub auto_update_data: bool,
    pub update_data_before_start: bool,
    pub check_data_hash: bool,
    pub force_online: bool,
    pub alert_upload_user_data: bool,
    pub api: bool,
    pub worker: bool,
    pub data: bool,
    pub atlas_api: bool,
    pub atlas_asset: bool,
    pub auto_reset_filter: bool,
    pub enable_mouse_drag: bool,
    pub global_selection: bool,
    pub force_edge_swipe_pop_gesture: bool,
}

impl Default for ChaldeaSettings {
    fn default() -> Self {
        Self {
            auto_update_data: true,
            update_data_before_start: true,
            check_data_hash: true,
            force_online: false,
            alert_upload_user_data: false,
            api: true,
            worker: true,
            data: true,
            atlas_api: true,
            atlas_asset: true,
            auto_reset_filter: false,
            enable_mouse_drag: true,
            global_selection: true,
            force_edge_swipe_pop_gesture: false,
        }
    }
}

#[derive(Clone, Debug, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ChaldeaDataStatus {
    /// "checking" | "missing" | "downloading" | "compiling" | "ready" | "error"
    pub phase: String,
    pub ready: bool,
    pub has_cache: bool,
    pub data_version: i64,
    pub updated_utc: String,
    pub progress: f64,
    pub completed_files: usize,
    pub total_files: usize,
    pub current_file: String,
    pub detail: String,
    pub error: Option<String>,
    pub mirror_cn: bool,
    pub atlas_mirror_cn: bool,
    pub servant_count: usize,
    pub ce_count: usize,
    pub item_count: usize,
    pub mc_count: usize,
    pub cc_count: usize,
    pub cache_size_bytes: u64,
}

impl Default for ChaldeaDataStatus {
    fn default() -> Self {
        let settings = ChaldeaSettings::default();
        Self {
            phase: "checking".to_string(),
            ready: false,
            has_cache: false,
            data_version: 0,
            updated_utc: String::new(),
            progress: 0.0,
            completed_files: 0,
            total_files: 0,
            current_file: String::new(),
            detail: crate::app_lang::current_app_lang()
                .pick(
                    "正在检查本地图鉴数据…",
                    "正在檢查本機圖鑑資料…",
                    "Checking local Chaldea data…",
                    "ローカル図鑑データを確認中…",
                    "로컬 도감 데이터를 확인 중…",
                )
                .to_string(),
            error: None,
            mirror_cn: settings.data,
            atlas_mirror_cn: settings.atlas_asset,
            servant_count: 0,
            ce_count: 0,
            item_count: 0,
            mc_count: 0,
            cc_count: 0,
            cache_size_bytes: 0,
        }
    }
}

fn deserialize_version_files<'de, D>(deserializer: D) -> Result<Vec<VersionFileEntry>, D::Error>
where
    D: serde::Deserializer<'de>,
{
    let val = Value::deserialize(deserializer)?;
    match val {
        Value::Array(arr) => arr
            .into_iter()
            .map(serde_json::from_value)
            .collect::<Result<Vec<_>, _>>()
            .map_err(serde::de::Error::custom),
        Value::Object(map) => {
            let mut out = Vec::with_capacity(map.len());
            for (k, mut v) in map {
                if let Some(obj) = v.as_object_mut() {
                    obj.entry("filename".to_string())
                        .or_insert_with(|| Value::String(k));
                }
                let entry: VersionFileEntry =
                    serde_json::from_value(v).map_err(serde::de::Error::custom)?;
                out.push(entry);
            }
            Ok(out)
        }
        _ => Ok(Vec::new()),
    }
}

#[derive(Clone, Debug, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct VersionManifest {
    #[serde(default)]
    pub timestamp: i64,
    #[serde(default)]
    pub utc: String,
    #[serde(default, deserialize_with = "deserialize_version_files")]
    pub files: Vec<VersionFileEntry>,
}

#[derive(Clone, Debug, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct VersionFileEntry {
    pub filename: String,
    #[serde(default)]
    pub key: String,
    #[serde(default)]
    pub size: u64,
    #[serde(default)]
    pub min_size: u64,
    #[serde(default)]
    pub hash: String,
    #[serde(default)]
    pub min_hash: String,
}

// ============================================================================
// Pre-Compiled Wiki Index Models
// ============================================================================

#[derive(Clone, Debug, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct WikiServantSummary {
    pub id: i64,
    pub collection_no: i64,
    pub name_cn: String,
    #[serde(default)]
    pub name_tw: String,
    pub name_jp: String,
    pub name_en: String,
    #[serde(default)]
    pub name_kr: String,
    pub aliases: Vec<String>,
    pub class_id: i64,
    pub class_name: String,
    pub rarity: i64,
    pub cost: i64,
    pub cards: Vec<i64>,
    pub np_card: i64,
    /// "aoe" | "st" | "support"
    pub np_type: String,
    pub atk_max: i64,
    pub hp_max: i64,
    pub gender: String,
    pub attribute: String,
    #[serde(default)]
    pub trait_ids: Vec<i64>,
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub field_create_ids: Vec<i64>,
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub field_effect_ids: Vec<i64>,
    pub icon: Option<String>,
    pub class_icon: Option<String>,
    pub obtain: String,
    pub svt_type: String,
    pub shard_file: String,
}

#[derive(Clone, Debug, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct WikiCeSummary {
    pub id: i64,
    pub collection_no: i64,
    pub name_cn: String,
    #[serde(default)]
    pub name_tw: String,
    pub name_jp: String,
    pub name_en: String,
    #[serde(default)]
    pub name_kr: String,
    pub aliases: Vec<String>,
    pub rarity: i64,
    pub cost: i64,
    pub atk_max: i64,
    pub hp_max: i64,
    pub icon: Option<String>,
    pub equip_face: Option<String>,
    /// "normal" | "bond" | "exp" | "valentine"
    pub category: String,
    pub bond_svt_id: Option<i64>,
    pub skill_brief: String,
    pub shard_file: String,
}

#[derive(Clone, Debug, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct WikiItemSummary {
    pub id: i64,
    pub name_cn: String,
    #[serde(default)]
    pub name_tw: String,
    pub name_jp: String,
    pub name_en: String,
    #[serde(default)]
    pub name_kr: String,
    pub aliases: Vec<String>,
    pub rarity: i64,
    pub item_type: String,
    pub category: String,
    pub icon: Option<String>,
    pub detail: String,
    pub priority: i64,
}

#[derive(Clone, Debug, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct WikiMysticCodeSummary {
    pub id: i64,
    pub name_cn: String,
    #[serde(default)]
    pub name_tw: String,
    pub name_jp: String,
    pub name_en: String,
    #[serde(default)]
    pub name_kr: String,
    pub aliases: Vec<String>,
    pub icon: Option<String>,
    pub master_face_male: Option<String>,
    pub master_face_female: Option<String>,
    pub skill_names: Vec<String>,
}

#[derive(Clone, Debug, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct WikiCommandCodeSummary {
    pub id: i64,
    pub collection_no: i64,
    pub name_cn: String,
    #[serde(default)]
    pub name_tw: String,
    pub name_jp: String,
    pub name_en: String,
    #[serde(default)]
    pub name_kr: String,
    pub aliases: Vec<String>,
    pub rarity: i64,
    pub icon: Option<String>,
    pub skill_brief: String,
}

#[derive(Clone, Debug, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct WikiQuestSummary {
    pub id: i64,
    pub war_id: i64,
    pub name_cn: String,
    #[serde(default)]
    pub name_tw: String,
    pub name_jp: String,
    pub name_en: String,
    #[serde(default)]
    pub name_kr: String,
    pub quest_type: String,
    pub icon: Option<String>,
    pub phases: Vec<i64>,
    pub phases_with_enemies: Vec<i64>,
}

#[derive(Clone, Debug, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ItemUsageEntry {
    pub svt_id: i64,
    pub collection_no: i64,
    pub name_cn: String,
    pub icon: Option<String>,
    pub rarity: i64,
    pub ascension: i64,
    pub skill: i64,
    pub append: i64,
    pub total: i64,
}

#[derive(Clone, Debug, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct WikiEnemySummary {
    pub id: i64,
    pub name_cn: String,
    pub name_jp: String,
    pub name_en: String,
    pub class_id: i64,
    pub class_name: String,
    pub rarity: i64,
    pub attribute: String,
    pub gender: String,
    pub svt_type: String,
    #[serde(default)]
    pub trait_ids: Vec<i64>,
    pub icon: Option<String>,
    pub class_icon: Option<String>,
    #[serde(default, skip_serializing_if = "is_false")]
    pub has_detail: bool,
}

#[derive(Clone, Debug, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct WikiTraitCatalogEntry {
    pub id: i64,
    pub name: String,
    /// "class" | "gender" | "attribute" | "alignment" | "trait"
    pub category: String,
    pub servant_count: usize,
    pub enemy_count: usize,
}

#[derive(Clone, Debug, Default, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct WikiTraitRef {
    pub id: i64,
    pub name: String,
}

#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(tag = "kind", rename_all = "camelCase")]
pub enum TraitExprNode {
    #[serde(rename_all = "camelCase")]
    Term {
        trait_id: i64,
        name: String,
        #[serde(default, skip_serializing_if = "is_false")]
        negated: bool,
    },
    #[serde(rename_all = "camelCase")]
    Group {
        /// "and" | "or"
        op: String,
        #[serde(default, skip_serializing_if = "is_false")]
        negated: bool,
        children: Vec<TraitExprNode>,
    },
}

#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct WikiTraitLink {
    /// "condition" | "label" | "value"
    pub slot: String,
    pub text: String,
    pub title: String,
    pub expr: TraitExprNode,
}

#[derive(Clone, Debug, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct CompiledWikiIndex {
    pub schema_version: u32,
    pub data_version: i64,
    pub updated_utc: String,
    pub servants: Vec<WikiServantSummary>,
    #[serde(default)]
    pub enemies: Vec<WikiEnemySummary>,
    #[serde(default)]
    pub trait_catalog: Vec<WikiTraitCatalogEntry>,
    pub craft_essences: Vec<WikiCeSummary>,
    pub items: Vec<WikiItemSummary>,
    pub mystic_codes: Vec<WikiMysticCodeSummary>,
    pub command_codes: Vec<WikiCommandCodeSummary>,
    #[serde(default)]
    pub quests: Vec<WikiQuestSummary>,
    pub class_names: BTreeMap<i64, String>,
    #[serde(default)]
    pub item_usage: HashMap<i64, Vec<ItemUsageEntry>>,
}

/// Lightweight payload returned to the React Wiki UI for instant client-side search/filter.
#[derive(Clone, Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct WikiIndexPayload {
    pub data_version: i64,
    pub updated_utc: String,
    pub atlas_mirror_cn: bool,
    pub servants: Vec<WikiServantSummary>,
    pub enemies: Vec<WikiEnemySummary>,
    pub trait_catalog: Vec<WikiTraitCatalogEntry>,
    pub craft_essences: Vec<WikiCeSummary>,
    pub items: Vec<WikiItemSummary>,
    pub mystic_codes: Vec<WikiMysticCodeSummary>,
    pub command_codes: Vec<WikiCommandCodeSummary>,
    pub class_names: BTreeMap<i64, String>,
}

// ============================================================================
// Rich Detail Models
// ============================================================================

fn is_zero_i64(v: &i64) -> bool {
    *v == 0
}

fn is_zero_usize(v: &usize) -> bool {
    *v == 0
}

fn is_false(v: &bool) -> bool {
    !*v
}

#[derive(Clone, Debug, Default, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct EffectMetricRow {
    /// "Value" | "Rate" | "UseRate" | "Turn" | "Count" | "Correction" | "Value2" | "BattlePointValue"
    pub key: String,
    pub label: String,
    pub unit: String,
    pub divisor: i64,
    pub is_oc: bool,
    pub varies: bool,
    pub values: Vec<String>,
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub raw_values: Vec<Option<i64>>,
    /// 2D matrix `[levelIdx][ocIdx]` when an NP metric varies along BOTH NP level and Overcharge simultaneously.
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub matrix_values: Vec<Vec<String>>,
}

#[derive(Clone, Debug, Default, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct TriggerMeta {
    pub timing: String,
    pub skill_id: i64,
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub skill_ids: Vec<i64>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub skill_name: Option<String>,
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub levels: Vec<usize>,
    /// "resolved" | "cycle" | "missing" | "truncated"
    pub state: String,
}

#[derive(Clone, Debug, Default, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct SkillEffectRow {
    #[serde(default, skip_serializing_if = "is_zero_i64")]
    pub func_id: i64,
    #[serde(default, skip_serializing_if = "is_zero_usize")]
    pub position: usize,
    #[serde(default, skip_serializing_if = "String::is_empty")]
    pub func_type: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub buff_type: Option<String>,
    #[serde(default, skip_serializing_if = "String::is_empty")]
    pub target_type: String,
    #[serde(default, skip_serializing_if = "String::is_empty")]
    pub target_team: String,
    pub label: String,
    pub target: String,
    pub values: Vec<String>,
    pub is_oc: bool,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub duration: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub rate: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub use_rate: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub condition: Option<String>,
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub state_modifiers: Vec<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub option_kind: Option<String>,
    #[serde(default, skip_serializing_if = "is_zero_i64")]
    pub option_group: i64,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub option_label: Option<String>,
    #[serde(default, skip_serializing_if = "is_zero_i64")]
    pub random_weight: i64,
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub metrics: Vec<EffectMetricRow>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub trigger: Option<TriggerMeta>,
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub sub_effects: Vec<SkillEffectRow>,
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub trait_links: Vec<WikiTraitLink>,
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub unresolved_notes: Vec<String>,
}

fn effect_row_semantically_equal(a: &SkillEffectRow, b: &SkillEffectRow) -> bool {
    a.func_type == b.func_type
        && a.buff_type == b.buff_type
        && a.label == b.label
        && a.target == b.target
        && a.target_type == b.target_type
        && a.values == b.values
        && a.is_oc == b.is_oc
        && a.duration == b.duration
        && a.rate == b.rate
        && a.use_rate == b.use_rate
        && a.condition == b.condition
        && a.state_modifiers == b.state_modifiers
        && a.option_kind == b.option_kind
        && a.option_group == b.option_group
        && a.option_label == b.option_label
        && a.random_weight == b.random_weight
        && a.metrics == b.metrics
        && a.trigger == b.trigger
        && effects_semantically_equal(&a.sub_effects, &b.sub_effects)
}

fn effects_semantically_equal(a: &[SkillEffectRow], b: &[SkillEffectRow]) -> bool {
    a.len() == b.len()
        && a.iter()
            .zip(b.iter())
            .all(|(x, y)| effect_row_semantically_equal(x, y))
}

#[derive(Clone, Debug, Default, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct SkillOptionButton {
    pub index: i64,
    pub name: String,
    pub original_name: String,
    #[serde(default, skip_serializing_if = "is_false")]
    pub name_untranslated: bool,
}

#[derive(Clone, Debug, Default, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct SkillSelectOptionInfo {
    #[serde(skip_serializing_if = "Option::is_none")]
    pub title: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub original_title: Option<String>,
    #[serde(default, skip_serializing_if = "is_false")]
    pub title_untranslated: bool,
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub buttons: Vec<SkillOptionButton>,
}

#[derive(Clone, Debug, Default, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct SkillNameVariant {
    pub name: String,
    pub original_name: String,
    #[serde(default, skip_serializing_if = "is_false")]
    pub name_untranslated: bool,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub cond_quest_id: Option<i64>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub cond_quest_name: Option<String>,
    #[serde(default, skip_serializing_if = "is_false")]
    pub cond_quest_name_untranslated: bool,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub cond_summary: Option<String>,
}

#[derive(Clone, Debug, Default, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct SkillUnlockCondition {
    #[serde(default, skip_serializing_if = "is_zero_i64")]
    pub cond_quest_id: i64,
    #[serde(default, skip_serializing_if = "is_zero_i64")]
    pub cond_quest_phase: i64,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub cond_quest_name: Option<String>,
    #[serde(default, skip_serializing_if = "is_zero_i64")]
    pub cond_limit_count: i64,
    #[serde(default, skip_serializing_if = "is_zero_i64")]
    pub cond_lv: i64,
    #[serde(default, skip_serializing_if = "is_zero_i64")]
    pub cond_friendship_rank: i64,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub summary: Option<String>,
    #[serde(default, skip_serializing_if = "is_false")]
    pub summary_untranslated: bool,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub jp_release_date: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub region_release_date: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub region_release_region: Option<String>,
}

#[derive(Clone, Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct WikiSkillDetail {
    pub id: i64,
    pub slot: i64,
    pub strength_status: i64,
    pub priority: i64,
    pub name: String,
    pub original_name: String,
    #[serde(default, skip_serializing_if = "is_false")]
    pub name_untranslated: bool,
    pub icon: Option<String>,
    pub cool_down: Vec<i64>,
    pub detail: String,
    #[serde(default, skip_serializing_if = "is_false")]
    pub detail_untranslated: bool,
    pub effects: Vec<SkillEffectRow>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub variant_label: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub unlock_condition: Option<SkillUnlockCondition>,
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub name_variants: Vec<SkillNameVariant>,
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub cast_conditions: Vec<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub select_options: Option<SkillSelectOptionInfo>,
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub script_notes: Vec<String>,
    #[serde(default, skip_serializing_if = "is_false")]
    pub is_mlb: bool,
    #[serde(default, skip_serializing_if = "is_false")]
    pub is_default: bool,
}

#[derive(Clone, Debug, Default, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct WikiNpGainRates {
    pub arts: f64,
    pub buster: f64,
    pub quick: f64,
    pub extra: f64,
    pub np: f64,
    pub defence: f64,
}

#[derive(Clone, Debug, Default, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct WikiNpOverwriteVariant {
    pub label: String,
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub ascensions: Vec<i64>,
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub costume_ids: Vec<i64>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub name: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub original_name: Option<String>,
    #[serde(default, skip_serializing_if = "is_false")]
    pub name_untranslated: bool,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub ruby: Option<String>,
    #[serde(default, skip_serializing_if = "is_false")]
    pub ruby_untranslated: bool,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub rank: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub np_type_label: Option<String>,
}

#[derive(Clone, Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct WikiNpDetail {
    pub id: i64,
    pub slot: i64,
    pub strength_status: i64,
    pub priority: i64,
    pub card: i64,
    pub rank: String,
    pub np_type_label: String,
    pub np_category: String,
    pub name: String,
    pub original_name: String,
    #[serde(default, skip_serializing_if = "is_false")]
    pub name_untranslated: bool,
    pub ruby: String,
    #[serde(default, skip_serializing_if = "is_false")]
    pub ruby_untranslated: bool,
    pub detail: String,
    #[serde(default, skip_serializing_if = "is_false")]
    pub detail_untranslated: bool,
    pub np_hits: usize,
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub np_distribution: Vec<i64>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub np_gain: Option<WikiNpGainRates>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub unlock_condition: Option<SkillUnlockCondition>,
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub cast_conditions: Vec<String>,
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub overwrite_variants: Vec<WikiNpOverwriteVariant>,
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub script_notes: Vec<String>,
    pub effects: Vec<SkillEffectRow>,
    #[serde(default, skip_serializing_if = "is_false")]
    pub is_default: bool,
}

#[derive(Clone, Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct MaterialAmount {
    pub item_id: i64,
    pub name: String,
    pub icon: Option<String>,
    pub amount: i64,
}

#[derive(Clone, Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct UpgradeStageCost {
    pub stage: String,
    pub qp: i64,
    pub items: Vec<MaterialAmount>,
}

#[derive(Clone, Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct WikiPortrait {
    pub label: String,
    pub url: String,
}

#[derive(Clone, Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct WikiCombatForm {
    pub id: String,
    pub label: String,
    pub np_ids: Vec<i64>,
    pub skill_ids: Vec<i64>,
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub class_passive_ids: Vec<i64>,
    pub default_selected: bool,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub display_name: Option<String>,
}

#[derive(Clone, Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct WikiOverwritePassiveGroup {
    pub key: String,
    pub label: String,
    #[serde(default, skip_serializing_if = "is_false")]
    pub label_untranslated: bool,
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub costume_ids: Vec<i64>,
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub ascensions: Vec<i64>,
    pub passive_ids: Vec<i64>,
    pub skills: Vec<WikiSkillDetail>,
}

#[derive(Clone, Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct WikiExtraPassiveEntry {
    /// "fixed" | "main" | "event"
    pub category: String,
    #[serde(default, skip_serializing_if = "is_zero_i64")]
    pub event_id: i64,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub event_name: Option<String>,
    #[serde(default, skip_serializing_if = "is_zero_i64")]
    pub started_at: i64,
    #[serde(default, skip_serializing_if = "is_zero_i64")]
    pub ended_at: i64,
    pub is_expired: bool,
    pub skill: WikiSkillDetail,
}

#[derive(Clone, Debug, Default, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct WikiBattlePointPhase {
    pub phase: i64,
    pub value: i64,
    pub display_value: String,
    pub name: String,
    pub original_name: String,
}

#[derive(Clone, Debug, Default, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct WikiBattlePoint {
    pub id: i64,
    pub name: String,
    pub original_name: String,
    #[serde(default, skip_serializing_if = "is_false")]
    pub is_percentage: bool,
    pub phases: Vec<WikiBattlePointPhase>,
}

#[derive(Clone, Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct WikiServantDetail {
    pub id: i64,
    pub collection_no: i64,
    pub name: String,
    #[serde(default)]
    pub name_tw: String,
    pub name_jp: String,
    pub name_en: String,
    #[serde(default)]
    pub name_kr: String,
    pub aliases: Vec<String>,
    pub class_id: i64,
    pub class_name: String,
    pub class_icon: Option<String>,
    pub rarity: i64,
    pub cost: i64,
    pub lv_max: i64,
    pub gender: String,
    pub attribute: String,
    pub policy: String,
    pub personality: String,
    pub cv: String,
    pub illustrator: String,
    pub obtain: String,
    pub icon: Option<String>,
    pub portraits: Vec<WikiPortrait>,
    pub cards: Vec<i64>,
    pub card_hits: BTreeMap<String, usize>,
    pub atk_base: i64,
    pub atk_max: i64,
    pub hp_base: i64,
    pub hp_max: i64,
    pub star_absorb: i64,
    pub star_gen: i64,
    pub instant_death_chance: i64,
    pub np_gain_atk: f64,
    pub np_gain_def: f64,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub np_gain: Option<WikiNpGainRates>,
    pub params: BTreeMap<String, String>,
    pub traits: Vec<String>,
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub trait_items: Vec<WikiTraitRef>,
    pub noble_phantasms: Vec<WikiNpDetail>,
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub battle_points: Vec<WikiBattlePoint>,
    pub active_skills: Vec<WikiSkillDetail>,
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub combat_forms: Vec<WikiCombatForm>,
    pub class_passives: Vec<WikiSkillDetail>,
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub overwrite_class_passives: Vec<WikiOverwritePassiveGroup>,
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub extra_passives_fixed: Vec<WikiExtraPassiveEntry>,
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub extra_passives_main: Vec<WikiExtraPassiveEntry>,
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub extra_passives_event: Vec<WikiExtraPassiveEntry>,
    pub append_skills: Vec<WikiSkillDetail>,
    pub ascension_materials: Vec<UpgradeStageCost>,
    pub skill_materials: Vec<UpgradeStageCost>,
    pub append_materials: Vec<UpgradeStageCost>,
    pub total_ascension_skill_materials: Vec<MaterialAmount>,
    pub total_qp: i64,
    pub bond_ce_id: Option<i64>,
    pub bond_ce_name: Option<String>,
    pub bond_ce_icon: Option<String>,
    pub costumes: Vec<WikiPortrait>,
    pub mc_link: Option<String>,
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub untranslated_fields: Vec<String>,
}

#[derive(Clone, Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct WikiCeDetail {
    pub id: i64,
    pub collection_no: i64,
    pub name: String,
    #[serde(default)]
    pub name_tw: String,
    pub name_jp: String,
    pub name_en: String,
    #[serde(default)]
    pub name_kr: String,
    pub rarity: i64,
    pub cost: i64,
    pub lv_max: i64,
    pub atk_base: i64,
    pub atk_max: i64,
    pub hp_base: i64,
    pub hp_max: i64,
    pub illustrator: String,
    pub obtain: String,
    pub category: String,
    pub icon: Option<String>,
    pub portrait: Option<String>,
    pub profile: String,
    pub skills: Vec<WikiSkillDetail>,
    pub bond_svt_id: Option<i64>,
    pub bond_svt_name: Option<String>,
    pub bond_svt_icon: Option<String>,
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub untranslated_fields: Vec<String>,
}

#[derive(Clone, Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct WikiItemDetail {
    pub id: i64,
    pub name: String,
    #[serde(default)]
    pub name_tw: String,
    pub name_jp: String,
    pub name_en: String,
    #[serde(default)]
    pub name_kr: String,
    pub rarity: i64,
    pub item_type: String,
    pub category: String,
    pub icon: Option<String>,
    pub detail: String,
    pub used_by: Vec<ItemUsageEntry>,
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub untranslated_fields: Vec<String>,
}

#[derive(Clone, Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct WikiMysticCodeDetail {
    pub id: i64,
    pub name: String,
    #[serde(default)]
    pub name_tw: String,
    pub name_jp: String,
    pub name_en: String,
    #[serde(default)]
    pub name_kr: String,
    pub detail: String,
    pub max_lv: i64,
    pub total_exp: i64,
    pub icon: Option<String>,
    pub figure_male: Option<String>,
    pub figure_female: Option<String>,
    pub face_male: Option<String>,
    pub face_female: Option<String>,
    pub skills: Vec<WikiSkillDetail>,
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub untranslated_fields: Vec<String>,
}

#[derive(Clone, Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct WikiCommandCodeDetail {
    pub id: i64,
    pub collection_no: i64,
    pub name: String,
    #[serde(default)]
    pub name_tw: String,
    pub name_jp: String,
    pub name_en: String,
    #[serde(default)]
    pub name_kr: String,
    pub rarity: i64,
    pub illustrator: String,
    pub comment: String,
    pub icon: Option<String>,
    pub portrait: Option<String>,
    pub skills: Vec<WikiSkillDetail>,
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub untranslated_fields: Vec<String>,
}

// ============================================================================
// Catalog RPC Request Model (Compatible with chaldeaCatalog.ts)
// ============================================================================

#[derive(Clone, Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct CatalogQueryRequest {
    pub kind: String,
    pub region: String,
    #[serde(default)]
    pub search: Option<String>,
    #[serde(default)]
    pub filters: Option<HashMap<String, Value>>,
    #[serde(default)]
    pub offset: Option<usize>,
    #[serde(default)]
    pub limit: Option<usize>,
    #[serde(default)]
    pub ids: Option<Vec<i64>>,
}

// ============================================================================
// Internal Lazy Lookup Cache (Loaded only on first detail/catalog-ids query)
// ============================================================================

#[derive(Clone, Debug, Default)]
struct EventBrief {
    name: String,
    name_untranslated: bool,
    war_ids: Vec<i64>,
    started_at: i64,
    ended_at: i64,
}

/// `svtId -> regionCode("CN"/"TW"/"NA"/"KR") -> (skillOrTdId -> priority)`
type RegionPriorityMap = HashMap<i64, HashMap<String, HashMap<i64, i64>>>;

pub(crate) struct RawLookupCache {
    pub(crate) data_version: i64,
    pub(crate) base_skills: HashMap<i64, Value>,
    pub(crate) base_tds: HashMap<i64, Value>,
    pub(crate) base_functions: HashMap<i64, Value>,
    pub(crate) mappings: HashMap<String, HashMap<String, HashMap<String, String>>>,
    #[allow(dead_code)]
    pub(crate) const_data: Value,
    pub(crate) class_boards: Vec<Value>,
    pub(crate) grand_graphs: Vec<Value>,
    wiki_servants: HashMap<i64, Value>,
    wiki_ces: HashMap<i64, Value>,
    wiki_ccs: HashMap<i64, Value>,
    items_by_indiv: HashMap<i64, Vec<String>>,
    battle_point_names: HashMap<i64, String>,
    quest_names: HashMap<i64, String>,
    quest_names_untranslated: HashSet<i64>,
    quest_opened_at: HashMap<i64, i64>,
    quest_release: HashMap<i64, HashMap<String, i64>>,
    servants_by_id: HashMap<i64, (String, String)>,
    event_meta: HashMap<i64, EventBrief>,
    skill_priority: RegionPriorityMap,
    td_priority: RegionPriorityMap,
    entity_trait_ids: HashSet<i64>,
    field_trait_ids: HashSet<i64>,
}

// ============================================================================
// Global State
// ============================================================================

static STATUS_STORE: OnceLock<RwLock<ChaldeaDataStatus>> = OnceLock::new();
static INDEX_STORE: OnceLock<RwLock<Option<Arc<CompiledWikiIndex>>>> = OnceLock::new();
static LOOKUP_STORE: OnceLock<RwLock<Option<Arc<RawLookupCache>>>> = OnceLock::new();
static SETTINGS_STORE: OnceLock<RwLock<Option<ChaldeaSettings>>> = OnceLock::new();

const SYNC_CANCELLED_ERR: &str = "下载已取消";

fn sync_cancelled_msg() -> &'static str {
    crate::app_lang::tr(
        SYNC_CANCELLED_ERR,
        "下載已取消",
        "Download cancelled",
        "ダウンロードがキャンセルされました",
        "다운로드가 취소되었습니다",
    )
}

fn is_sync_cancelled_err(err: &str) -> bool {
    err == SYNC_CANCELLED_ERR || err == sync_cancelled_msg()
}

#[derive(Clone)]
struct SyncCancelToken {
    cancelled: Arc<AtomicBool>,
    superseded: Arc<AtomicBool>,
    notify: Arc<tokio::sync::Notify>,
}

impl SyncCancelToken {
    fn new() -> Self {
        Self {
            cancelled: Arc::new(AtomicBool::new(false)),
            superseded: Arc::new(AtomicBool::new(false)),
            notify: Arc::new(tokio::sync::Notify::new()),
        }
    }

    fn is_cancelled(&self) -> bool {
        self.cancelled.load(Ordering::SeqCst)
    }

    fn is_superseded(&self) -> bool {
        self.superseded.load(Ordering::SeqCst)
    }

    fn cancel(&self, superseded: bool) {
        if superseded {
            self.superseded.store(true, Ordering::SeqCst);
        }
        self.cancelled.store(true, Ordering::SeqCst);
        self.notify.notify_waiters();
    }

    async fn cancelled(&self) {
        loop {
            let notified = self.notify.notified();
            if self.is_cancelled() {
                return;
            }
            notified.await;
        }
    }
}

struct ActiveSyncRun {
    run_id: u64,
    use_cn: bool,
    force: bool,
    token: SyncCancelToken,
    done_rx: tokio::sync::watch::Receiver<Option<Result<ChaldeaDataStatus, String>>>,
}

static ACTIVE_SYNC: OnceLock<std::sync::Mutex<Option<ActiveSyncRun>>> = OnceLock::new();
static NEXT_SYNC_RUN_ID: std::sync::atomic::AtomicU64 = std::sync::atomic::AtomicU64::new(1);

fn active_sync_lock() -> &'static std::sync::Mutex<Option<ActiveSyncRun>> {
    ACTIVE_SYNC.get_or_init(|| std::sync::Mutex::new(None))
}

fn is_sync_in_progress() -> bool {
    active_sync_lock()
        .lock()
        .unwrap_or_else(|e| e.into_inner())
        .is_some()
}

fn is_current_sync_run(run_id: u64) -> bool {
    active_sync_lock()
        .lock()
        .unwrap_or_else(|e| e.into_inner())
        .as_ref()
        .is_some_and(|r| r.run_id == run_id)
}

async fn wait_for_sync_done(
    rx: &mut tokio::sync::watch::Receiver<Option<Result<ChaldeaDataStatus, String>>>,
) -> Option<Result<ChaldeaDataStatus, String>> {
    loop {
        if let Some(res) = rx.borrow().clone() {
            return Some(res);
        }
        if rx.changed().await.is_err() {
            return rx.borrow().clone();
        }
    }
}

fn status_lock() -> &'static RwLock<ChaldeaDataStatus> {
    STATUS_STORE.get_or_init(|| RwLock::new(ChaldeaDataStatus::default()))
}

fn index_lock() -> &'static RwLock<Option<Arc<CompiledWikiIndex>>> {
    INDEX_STORE.get_or_init(|| RwLock::new(None))
}

fn lookup_lock() -> &'static RwLock<Option<Arc<RawLookupCache>>> {
    LOOKUP_STORE.get_or_init(|| RwLock::new(None))
}

fn settings_lock() -> &'static RwLock<Option<ChaldeaSettings>> {
    SETTINGS_STORE.get_or_init(|| RwLock::new(None))
}

pub(crate) fn chaldea_root_dir() -> Result<PathBuf, String> {
    let data_dir = crate::commands::utils::get_app_data_dir()?;
    let root = data_dir.join("chaldea-data");
    fs::create_dir_all(&root).map_err(|e| format!("Failed to create chaldea-data dir: {e}"))?;
    Ok(root)
}

fn emit_status(app: Option<&AppHandle>, st: &ChaldeaDataStatus) {
    if let Some(handle) = app {
        let target = crate::commands::utils::active_app_handle(handle);
        let _ = target.emit(CHALDEA_DATA_STATUS_EVENT, st);
    }
}

fn update_status(app: Option<&AppHandle>, f: impl FnOnce(&mut ChaldeaDataStatus)) -> ChaldeaDataStatus {
    let next = {
        let mut guard = status_lock().write().unwrap_or_else(|e| e.into_inner());
        f(&mut guard);
        guard.clone()
    };
    emit_status(app, &next);
    next
}

fn update_status_for_run(
    run_id: u64,
    token: &SyncCancelToken,
    app: Option<&AppHandle>,
    allow_if_cancelled: bool,
    f: impl FnOnce(&mut ChaldeaDataStatus),
) -> ChaldeaDataStatus {
    if token.is_superseded() || (!allow_if_cancelled && token.is_cancelled()) || !is_current_sync_run(run_id) {
        return get_status_snapshot();
    }
    update_status(app, f)
}

pub fn get_status_snapshot() -> ChaldeaDataStatus {
    status_lock().read().unwrap_or_else(|e| e.into_inner()).clone()
}

pub fn load_settings() -> ChaldeaSettings {
    if let Some(cached) = settings_lock().read().unwrap_or_else(|e| e.into_inner()).clone() {
        return cached;
    }
    let loaded = chaldea_root_dir()
        .ok()
        .and_then(|root| fs::read_to_string(root.join("settings.json")).ok())
        .and_then(|s| serde_json::from_str::<ChaldeaSettings>(&s).ok())
        .unwrap_or_default();
    *settings_lock().write().unwrap_or_else(|e| e.into_inner()) = Some(loaded.clone());
    loaded
}

pub fn persist_settings(values: ChaldeaSettings) -> Result<ChaldeaSettings, String> {
    let root = chaldea_root_dir()?;
    let path = root.join("settings.json");
    let text = serde_json::to_string_pretty(&values).map_err(|e| e.to_string())?;
    fs::write(&path, text).map_err(|e| format!("Failed to write chaldea settings: {e}"))?;
    *settings_lock().write().unwrap_or_else(|e| e.into_inner()) = Some(values.clone());
    update_status(None, |st| {
        st.mirror_cn = values.data;
        st.atlas_mirror_cn = values.atlas_asset;
    });
    Ok(values)
}

fn proxy_asset(url: Option<&str>, use_cn: bool) -> Option<String> {
    let raw = url?.trim();
    if raw.is_empty() {
        return None;
    }
    if use_cn && raw.starts_with(ATLAS_ASSET_GLOBAL) {
        Some(raw.replacen(ATLAS_ASSET_GLOBAL, ATLAS_ASSET_CN, 1))
    } else {
        Some(raw.to_string())
    }
}

fn dir_size_bytes(path: &Path) -> u64 {
    let mut total = 0u64;
    if let Ok(entries) = fs::read_dir(path) {
        for entry in entries.flatten() {
            let p = entry.path();
            if p.is_dir() {
                total = total.saturating_add(dir_size_bytes(&p));
            } else if let Ok(meta) = entry.metadata() {
                total = total.saturating_add(meta.len());
            }
        }
    }
    total
}

// ============================================================================
// Startup Pre-Warm (~10-20ms on local cache)
// ============================================================================

/// Synchronously tries to load `index.v1.json` from native disk cache into memory.
/// Called during Tauri `setup()` in a background thread so it is hot before the first JS IPC call.
pub fn prewarm_from_disk(app: Option<&AppHandle>) -> ChaldeaDataStatus {
    prewarm_from_disk_with_root(app, None)
}

fn update_prewarm_non_ready_status(
    app: Option<&AppHandle>,
    f: impl FnOnce(&mut ChaldeaDataStatus),
) -> ChaldeaDataStatus {
    if is_sync_in_progress()
        || index_lock().read().unwrap_or_else(|e| e.into_inner()).is_some()
    {
        return get_status_snapshot();
    }
    let mut changed = false;
    let next = {
        let mut guard = status_lock().write().unwrap_or_else(|e| e.into_inner());
        if is_sync_in_progress()
            || guard.ready
            || matches!(guard.phase.as_str(), "downloading" | "compiling" | "ready")
            || index_lock().read().unwrap_or_else(|e| e.into_inner()).is_some()
        {
            guard.clone()
        } else {
            f(&mut guard);
            changed = true;
            guard.clone()
        }
    };
    if changed {
        emit_status(app, &next);
    }
    next
}

fn prewarm_from_disk_with_root(
    app: Option<&AppHandle>,
    root_override: Option<PathBuf>,
) -> ChaldeaDataStatus {
    if is_sync_in_progress() {
        return get_status_snapshot();
    }
    let start = Instant::now();
    let settings = load_settings();

    // If already loaded in-process (e.g. Android Activity recreate), reuse immediately.
    if let Some(existing) = index_lock().read().unwrap_or_else(|e| e.into_inner()).clone() {
        if is_sync_in_progress() {
            return get_status_snapshot();
        }
        let size = root_override
            .clone()
            .or_else(|| chaldea_root_dir().ok())
            .map(|d| dir_size_bytes(&d))
            .unwrap_or(0);
        return update_status(app, |st| {
            st.phase = "ready".to_string();
            st.ready = true;
            st.has_cache = true;
            st.data_version = existing.data_version;
            st.updated_utc = existing.updated_utc.clone();
            st.progress = 1.0;
            st.detail = String::new();
            st.error = None;
            st.mirror_cn = settings.data;
            st.atlas_mirror_cn = settings.atlas_asset;
            st.servant_count = existing.servants.len();
            st.ce_count = existing.craft_essences.len();
            st.item_count = existing.items.len();
            st.mc_count = existing.mystic_codes.len();
            st.cc_count = existing.command_codes.len();
            st.cache_size_bytes = size;
        });
    }

    let root = match root_override {
        Some(r) => r,
        None => match chaldea_root_dir() {
            Ok(r) => r,
            Err(e) => {
                if e.contains("Mobile paths not initialized") {
                    return update_prewarm_non_ready_status(app, |st| {
                        st.phase = "checking".to_string();
                        st.ready = false;
                        st.has_cache = false;
                        st.detail = crate::app_lang::tr(
                            "正在等待本地目录就绪…",
                            "正在等待本機目錄就緒…",
                            "Waiting for local directory…",
                            "ローカルディレクトリの準備を待っています…",
                            "로컬 디렉터리 준비 대기 중…",
                        )
                        .to_string();
                        st.error = None;
                        st.mirror_cn = settings.data;
                        st.atlas_mirror_cn = settings.atlas_asset;
                    });
                }
                return update_prewarm_non_ready_status(app, |st| {
                    st.phase = "missing".to_string();
                    st.ready = false;
                    st.has_cache = false;
                    st.detail = e;
                    st.mirror_cn = settings.data;
                    st.atlas_mirror_cn = settings.atlas_asset;
                });
            }
        },
    };

    let index_path = root.join("index.v1.json");
    let version_path = root.join("version.json");

    if index_path.exists() {
        if let Ok(raw) = fs::read(&index_path) {
            if let Ok(compiled) = serde_json::from_slice::<CompiledWikiIndex>(&raw) {
                if compiled.schema_version == INDEX_SCHEMA_VERSION
                    && !compiled.servants.is_empty()
                    && !compiled.items.is_empty()
                {
                    if is_sync_in_progress() {
                        return get_status_snapshot();
                    }
                    let arc = Arc::new(compiled);
                    *index_lock().write().unwrap_or_else(|e| e.into_inner()) = Some(arc.clone());
                    let dur_ms = start.elapsed().as_millis() as u64;
                    crate::startup_metrics::record_span(
                        "chaldea_native_index_loaded",
                        dur_ms,
                        Some(format!(
                            "servants={} ces={} items={} bytes={}",
                            arc.servants.len(),
                            arc.craft_essences.len(),
                            arc.items.len(),
                            raw.len()
                        )),
                    );
                    let cache_size = dir_size_bytes(&root);
                    return update_status(app, |st| {
                        st.phase = "ready".to_string();
                        st.ready = true;
                        st.has_cache = true;
                        st.data_version = arc.data_version;
                        st.updated_utc = arc.updated_utc.clone();
                        st.progress = 1.0;
                        st.detail = String::new();
                        st.error = None;
                        st.mirror_cn = settings.data;
                        st.atlas_mirror_cn = settings.atlas_asset;
                        st.servant_count = arc.servants.len();
                        st.ce_count = arc.craft_essences.len();
                        st.item_count = arc.items.len();
                        st.mc_count = arc.mystic_codes.len();
                        st.cc_count = arc.command_codes.len();
                        st.cache_size_bytes = cache_size;
                    });
                }
            }
        }
    }

    // If raw files + version.json exist (e.g. schema upgraded), recompile cleanly from disk.
    if version_path.exists() && root.join("raw").exists() {
        if let Ok(vtext) = fs::read_to_string(&version_path) {
            if let Ok(manifest) = serde_json::from_str::<VersionManifest>(&vtext) {
                if let Ok(compiled) = compile_index_from_raw(&root, &manifest) {
                    if is_sync_in_progress() {
                        return get_status_snapshot();
                    }
                    let arc = Arc::new(compiled);
                    *index_lock().write().unwrap_or_else(|e| e.into_inner()) = Some(arc.clone());
                    let dur_ms = start.elapsed().as_millis() as u64;
                    crate::startup_metrics::record_span(
                        "chaldea_native_index_rebuilt",
                        dur_ms,
                        Some(format!("servants={}", arc.servants.len())),
                    );
                    let cache_size = dir_size_bytes(&root);
                    return update_status(app, |st| {
                        st.phase = "ready".to_string();
                        st.ready = true;
                        st.has_cache = true;
                        st.data_version = arc.data_version;
                        st.updated_utc = arc.updated_utc.clone();
                        st.progress = 1.0;
                        st.detail = String::new();
                        st.error = None;
                        st.mirror_cn = settings.data;
                        st.atlas_mirror_cn = settings.atlas_asset;
                        st.servant_count = arc.servants.len();
                        st.ce_count = arc.craft_essences.len();
                        st.item_count = arc.items.len();
                        st.mc_count = arc.mystic_codes.len();
                        st.cc_count = arc.command_codes.len();
                        st.cache_size_bytes = cache_size;
                    });
                }
            }
        }
    }

    crate::startup_metrics::record_span(
        "chaldea_native_index_missing",
        start.elapsed().as_millis() as u64,
        None,
    );
    update_prewarm_non_ready_status(app, |st| {
        st.phase = "missing".to_string();
        st.ready = false;
        st.has_cache = false;
        st.data_version = 0;
        st.progress = 0.0;
        st.detail = crate::app_lang::tr(
            "尚未下载图鉴数据",
            "尚未下載圖鑑資料",
            "Wiki data not downloaded yet",
            "図鑑データはまだダウンロードされていません",
            "도감 데이터가 아직 다운로드되지 않았습니다",
        )
        .to_string();
        st.error = None;
        st.mirror_cn = settings.data;
        st.atlas_mirror_cn = settings.atlas_asset;
    })
}

pub fn prewarm_async(app: AppHandle) {
    std::thread::spawn(move || {
        let _ = prewarm_from_disk(Some(&app));
    });
}

// ============================================================================
// Native Parallel Download + Compilation
// ============================================================================

pub(crate) fn build_http_client() -> Result<reqwest::Client, String> {
    reqwest::Client::builder()
        .user_agent("FGAA/0.1 (ChaldeaNativeEngine)")
        .connect_timeout(std::time::Duration::from_secs(12))
        .timeout(std::time::Duration::from_secs(45))
        .build()
        .map_err(|e| format!("Failed to create HTTP client: {e}"))
}

async fn fetch_bytes_gzip(client: &reqwest::Client, url: &str) -> Result<Vec<u8>, String> {
    fetch_bytes_gzip_with_cancel(client, url, None).await
}

async fn fetch_bytes_gzip_with_cancel(
    client: &reqwest::Client,
    url: &str,
    cancel: Option<&SyncCancelToken>,
) -> Result<Vec<u8>, String> {
    let mut last_err = String::new();
    for attempt in 0..2 {
        if cancel.is_some_and(|t| t.is_cancelled()) {
            return Err(sync_cancelled_msg().to_string());
        }
        let send_fut = client
            .get(url)
            .header(reqwest::header::ACCEPT_ENCODING, "gzip")
            .send();
        let res = match cancel {
            Some(tok) => tokio::select! {
                biased;
                _ = tok.cancelled() => return Err(sync_cancelled_msg().to_string()),
                r = send_fut => r,
            },
            None => send_fut.await,
        };
        match res {
            Ok(resp) => {
                if !resp.status().is_success() {
                    last_err = format!("HTTP {} for {}", resp.status(), url);
                } else {
                    let is_gzip = resp
                        .headers()
                        .get(reqwest::header::CONTENT_ENCODING)
                        .and_then(|v| v.to_str().ok())
                        .map(|v| v.to_ascii_lowercase().contains("gzip"))
                        .unwrap_or(false);
                    let bytes_fut = resp.bytes();
                    let bytes_res = match cancel {
                        Some(tok) => tokio::select! {
                            biased;
                            _ = tok.cancelled() => return Err(sync_cancelled_msg().to_string()),
                            r = bytes_fut => r,
                        },
                        None => bytes_fut.await,
                    };
                    match bytes_res {
                        Ok(raw) => {
                            if is_gzip || (raw.len() >= 2 && raw[0] == 0x1f && raw[1] == 0x8b) {
                                let mut decoder = GzDecoder::new(&raw[..]);
                                let mut out = Vec::with_capacity(raw.len() * 4);
                                decoder
                                    .read_to_end(&mut out)
                                    .map_err(|e| format!("gzip decode failed for {url}: {e}"))?;
                                return Ok(out);
                            }
                            return Ok(raw.to_vec());
                        }
                        Err(e) => last_err = format!("Read body failed ({url}): {e}"),
                    }
                }
            }
            Err(e) => last_err = format!("Request failed ({url}): {e}"),
        }
        if attempt == 0 {
            let sleep_fut = tokio::time::sleep(std::time::Duration::from_millis(500));
            match cancel {
                Some(tok) => tokio::select! {
                    biased;
                    _ = tok.cancelled() => return Err(sync_cancelled_msg().to_string()),
                    _ = sleep_fut => {}
                },
                None => sleep_fut.await,
            }
        }
    }
    Err(last_err)
}

fn is_required_file(entry: &VersionFileEntry) -> bool {
    REQUIRED_DATA_KEYS
        .iter()
        .any(|k| entry.key == *k || entry.key.starts_with(&format!("{k}.")))
}

fn file_matches_size(path: &Path, entry: &VersionFileEntry) -> bool {
    let Ok(meta) = fs::metadata(path) else {
        return false;
    };
    let len = meta.len();
    len > 0 && (len == entry.size || (entry.min_size > 0 && len == entry.min_size))
}

pub async fn sync_data_impl(
    app: Option<AppHandle>,
    force: bool,
    mirror_cn_override: Option<bool>,
) -> Result<ChaldeaDataStatus, String> {
    sync_data_with_hosts(
        app,
        force,
        mirror_cn_override,
        DATA_HOST_CN,
        DATA_HOST_GLOBAL,
        None,
    )
    .await
}

async fn sync_data_with_hosts(
    app: Option<AppHandle>,
    force: bool,
    mirror_cn_override: Option<bool>,
    host_cn: &str,
    host_global: &str,
    root_override: Option<PathBuf>,
) -> Result<ChaldeaDataStatus, String> {
    let root = match root_override.clone() {
        Some(r) => {
            fs::create_dir_all(&r).map_err(|e| format!("Failed to create chaldea-data dir: {e}"))?;
            r
        }
        None => chaldea_root_dir()?,
    };

    let (run_id, token, done_tx, use_cn, settings) = loop {
        let mut settings = load_settings();
        let target_use_cn = mirror_cn_override.unwrap_or(settings.data);

        let wait_action = {
            let mut guard = active_sync_lock()
                .lock()
                .unwrap_or_else(|e| e.into_inner());
            if let Some(existing) = guard.as_ref() {
                let needs_restart = (mirror_cn_override.is_some() && existing.use_cn != target_use_cn)
                    || (force && !existing.force)
                    || existing.token.is_cancelled();
                let rx = existing.done_rx.clone();
                if needs_restart {
                    existing.token.cancel(true);
                    Some((true, rx))
                } else {
                    Some((false, rx))
                }
            } else {
                if let Some(m) = mirror_cn_override {
                    settings.data = m;
                    settings.atlas_asset = m;
                }
                let run_id = NEXT_SYNC_RUN_ID.fetch_add(1, Ordering::SeqCst);
                let token = SyncCancelToken::new();
                let (done_tx, done_rx) = tokio::sync::watch::channel(None);
                *guard = Some(ActiveSyncRun {
                    run_id,
                    use_cn: target_use_cn,
                    force,
                    token: token.clone(),
                    done_rx,
                });
                break (run_id, token, done_tx, target_use_cn, settings);
            }
        };

        if let Some((needs_restart, mut rx)) = wait_action {
            let result = wait_for_sync_done(&mut rx).await;
            if needs_restart {
                continue;
            }
            return match result {
                Some(res) => res,
                None => Ok(get_status_snapshot()),
            };
        }
    };

    struct SyncRunGuard {
        run_id: u64,
        done_tx: tokio::sync::watch::Sender<Option<Result<ChaldeaDataStatus, String>>>,
        completed: bool,
    }
    impl SyncRunGuard {
        fn finish(
            mut self,
            res: Result<ChaldeaDataStatus, String>,
        ) -> Result<ChaldeaDataStatus, String> {
            self.completed = true;
            {
                let mut guard = active_sync_lock()
                    .lock()
                    .unwrap_or_else(|e| e.into_inner());
                if guard.as_ref().is_some_and(|r| r.run_id == self.run_id) {
                    *guard = None;
                }
            }
            let _ = self.done_tx.send(Some(res.clone()));
            res
        }
    }
    impl Drop for SyncRunGuard {
        fn drop(&mut self) {
            if !self.completed {
                {
                    let mut guard = active_sync_lock()
                        .lock()
                        .unwrap_or_else(|e| e.into_inner());
                    if guard.as_ref().is_some_and(|r| r.run_id == self.run_id) {
                        *guard = None;
                    }
                }
                let _ = self.done_tx.send(Some(Ok(get_status_snapshot())));
            }
        }
    }
    let run_guard = SyncRunGuard {
        run_id,
        done_tx,
        completed: false,
    };

    if mirror_cn_override.is_some() {
        if root_override.is_none() {
            let _ = persist_settings(settings.clone());
        } else {
            *settings_lock().write().unwrap_or_else(|e| e.into_inner()) = Some(settings.clone());
        }
    }

    let primary_host = if use_cn { host_cn } else { host_global };
    let fallback_host = if use_cn && host_cn != host_global {
        Some(host_global)
    } else {
        None
    };
    let raw_dir = root.join("raw");
    let staging_dir = root.join("staging");
    let has_existing_index = index_lock()
        .read()
        .unwrap_or_else(|e| e.into_inner())
        .is_some();

    let finish_failure = |run_guard: SyncRunGuard, err: String, detail: String| {
        if token.is_superseded() {
            return run_guard.finish(Ok(get_status_snapshot()));
        }
        let fallback_phase = if has_existing_index { "ready" } else { "error" };
        let st = update_status_for_run(run_id, &token, app.as_ref(), true, |st| {
            st.phase = fallback_phase.to_string();
            st.ready = has_existing_index;
            st.error = Some(err.clone());
            st.detail = detail;
        });
        let res = if has_existing_index { Ok(st) } else { Err(err) };
        run_guard.finish(res)
    };

    if let Err(e) = fs::create_dir_all(&raw_dir) {
        let msg = e.to_string();
        return finish_failure(run_guard, msg.clone(), msg);
    }
    if let Err(e) = fs::create_dir_all(&staging_dir) {
        let msg = e.to_string();
        return finish_failure(run_guard, msg.clone(), msg);
    }

    let app_lang = crate::app_lang::current_app_lang();
    update_status_for_run(run_id, &token, app.as_ref(), false, |st| {
        st.phase = "downloading".to_string();
        st.progress = 0.02;
        st.completed_files = 0;
        st.total_files = 0;
        st.current_file = "version.json".to_string();
        st.detail = match app_lang {
            crate::app_lang::AppLang::ZhCn => format!(
                "正在连接 {} 检查数据版本…",
                if use_cn { "国内镜像" } else { "国际源" }
            ),
            crate::app_lang::AppLang::ZhTw => format!(
                "正在連線 {} 檢查資料版本…",
                if use_cn { "中國鏡像" } else { "國際源" }
            ),
            crate::app_lang::AppLang::JaJp => format!(
                "{} に接続してデータバージョンを確認中…",
                if use_cn { "CN ミラー" } else { "グローバルソース" }
            ),
            crate::app_lang::AppLang::KoKr => format!(
                "{}에 연결하여 데이터 버전 확인 중…",
                if use_cn { "CN 미러" } else { "글로벌 소스" }
            ),
            crate::app_lang::AppLang::EnUs => format!(
                "Connecting to {} to check data version…",
                if use_cn { "CN mirror" } else { "global source" }
            ),
        };
        st.error = None;
        st.mirror_cn = use_cn;
        st.atlas_mirror_cn = settings.atlas_asset;
    });

    let client = match build_http_client() {
        Ok(c) => c,
        Err(err) => return finish_failure(run_guard, err.clone(), err),
    };
    let mut active_host = primary_host.to_string();
    let version_url = format!("{active_host}/version.json");
    let version_bytes = match fetch_bytes_gzip_with_cancel(&client, &version_url, Some(&token)).await {
        Ok(b) => b,
        Err(err) if is_sync_cancelled_err(&err) => {
            return finish_failure(run_guard, err.clone(), err);
        }
        Err(primary_err) => {
            if let Some(fb) = fallback_host {
                log::warn!(
                    "[chaldea] CN mirror version.json failed ({primary_err}), falling back to global host {fb}"
                );
                let fb_url = format!("{fb}/version.json");
                match fetch_bytes_gzip_with_cancel(&client, &fb_url, Some(&token)).await {
                    Ok(b) => {
                        active_host = fb.to_string();
                        b
                    }
                    Err(fb_err) => {
                        let detail = if is_sync_cancelled_err(&fb_err) {
                            fb_err.clone()
                        } else {
                            format!("Failed fetching version.json (CN: {primary_err}; Global: {fb_err})")
                        };
                        return finish_failure(run_guard, fb_err, detail);
                    }
                }
            } else {
                let detail = format!("Failed fetching version.json: {primary_err}");
                return finish_failure(run_guard, primary_err, detail);
            }
        }
    };
    let base_host = active_host.as_str();

    let manifest: VersionManifest = match serde_json::from_slice(&version_bytes) {
        Ok(m) => m,
        Err(e) => {
            let err = format!("Invalid version.json: {e}");
            return finish_failure(run_guard, err.clone(), err);
        }
    };

    // Check if local version is already up to date.
    let current_version = index_lock()
        .read()
        .unwrap_or_else(|e| e.into_inner())
        .as_ref()
        .map(|i| i.data_version)
        .unwrap_or(0);

    let required_files: Vec<VersionFileEntry> = manifest
        .files
        .iter()
        .filter(|f| is_required_file(f))
        .cloned()
        .collect();

    let has_all_required_files = required_files
        .iter()
        .all(|entry| file_matches_size(&raw_dir.join(&entry.filename), entry));
    if !force
        && has_existing_index
        && has_all_required_files
        && current_version >= manifest.timestamp
        && manifest.timestamp > 0
    {
        let st = update_status_for_run(run_id, &token, app.as_ref(), false, |st| {
            st.phase = "ready".to_string();
            st.ready = true;
            st.has_cache = true;
            st.progress = 1.0;
            st.detail = crate::app_lang::tr(
                "当前已是最新图鉴数据",
                "目前已是最新圖鑑資料",
                "Wiki data is already up to date",
                "図鑑データはすでに最新です",
                "도감 데이터가 이미 최신 상태입니다",
            )
            .to_string();
            st.error = None;
        });
        return run_guard.finish(Ok(st));
    }

    let total_files = required_files.len();
    update_status_for_run(run_id, &token, app.as_ref(), false, |st| {
        st.phase = "downloading".to_string();
        st.total_files = total_files;
        st.completed_files = 0;
        st.progress = 0.05;
        st.detail = match crate::app_lang::current_app_lang() {
            crate::app_lang::AppLang::ZhCn => format!("正在下载图鉴数据 (0/{total_files})…"),
            crate::app_lang::AppLang::ZhTw => format!("正在下載圖鑑資料 (0/{total_files})…"),
            crate::app_lang::AppLang::EnUs => format!("Downloading wiki data (0/{total_files})…"),
            crate::app_lang::AppLang::JaJp => format!("図鑑データをダウンロード中 (0/{total_files})…"),
            crate::app_lang::AppLang::KoKr => format!("도감 데이터 다운로드 중 (0/{total_files})…"),
        };
    });

    // Download required files concurrently (max 6 in-flight, reuse valid cached/staged files).
    let sem = Arc::new(tokio::sync::Semaphore::new(6));
    let completed = Arc::new(std::sync::atomic::AtomicUsize::new(0));
    let mut handles = Vec::with_capacity(total_files);

    for entry in required_files.clone() {
        let sem = sem.clone();
        let client = client.clone();
        let raw_dir = raw_dir.clone();
        let staging_dir = staging_dir.clone();
        let completed = completed.clone();
        let app_clone = app.clone();
        let base_host = base_host.to_string();
        let fallback_host = fallback_host.map(str::to_string);
        let task_token = token.clone();

        handles.push(tokio::spawn(async move {
            let _permit = tokio::select! {
                biased;
                _ = task_token.cancelled() => return Err(sync_cancelled_msg().to_string()),
                permit = sem.acquire() => permit.map_err(|_| "Semaphore closed".to_string())?,
            };
            if task_token.is_cancelled() {
                return Err(sync_cancelled_msg().to_string());
            }

            let raw_path = raw_dir.join(&entry.filename);
            let stage_path = staging_dir.join(&entry.filename);

            if !force && file_matches_size(&raw_path, &entry) {
                // Already valid on disk — no network transfer needed!
            } else if !force && file_matches_size(&stage_path, &entry) {
                // Resume previously staged valid file.
                let _ = fs::rename(&stage_path, &raw_path).or_else(|_| {
                    fs::copy(&stage_path, &raw_path).map(|_| ())
                });
            } else {
                let url = format!("{base_host}/{}", entry.filename);
                let (used_url, bytes) = match fetch_bytes_gzip_with_cancel(&client, &url, Some(&task_token)).await {
                    Ok(b) => (url, b),
                    Err(err) if is_sync_cancelled_err(&err) => return Err(err),
                    Err(primary_err) => {
                        if let Some(ref fb) = fallback_host {
                            if fb != &base_host {
                                let fb_url = format!("{fb}/{}", entry.filename);
                                log::warn!(
                                    "[chaldea] mirror download failed for {} ({primary_err}), falling back to {fb}",
                                    entry.filename
                                );
                                let b = fetch_bytes_gzip_with_cancel(&client, &fb_url, Some(&task_token)).await?;
                                (fb_url, b)
                            } else {
                                return Err(primary_err);
                            }
                        } else {
                            return Err(primary_err);
                        }
                    }
                };
                if task_token.is_cancelled() {
                    return Err(sync_cancelled_msg().to_string());
                }
                if entry.size > 0
                    && bytes.len() as u64 != entry.size
                    && !(entry.min_size > 0 && bytes.len() as u64 == entry.min_size)
                {
                    // Retry once with cache-bust query param
                    let bust_url = format!("{used_url}?t={}", manifest.timestamp);
                    let retry_bytes =
                        fetch_bytes_gzip_with_cancel(&client, &bust_url, Some(&task_token)).await?;
                    if task_token.is_cancelled() {
                        return Err(sync_cancelled_msg().to_string());
                    }
                    fs::write(&stage_path, &retry_bytes)
                        .map_err(|e| format!("Write {} failed: {e}", entry.filename))?;
                } else {
                    fs::write(&stage_path, &bytes)
                        .map_err(|e| format!("Write {} failed: {e}", entry.filename))?;
                }
                if task_token.is_cancelled() {
                    return Err(sync_cancelled_msg().to_string());
                }
                if fs::rename(&stage_path, &raw_path).is_err() {
                    fs::copy(&stage_path, &raw_path)
                        .map_err(|e| format!("Commit {} failed: {e}", entry.filename))?;
                    let _ = fs::remove_file(&stage_path);
                }
            }

            if task_token.is_cancelled() {
                return Err(sync_cancelled_msg().to_string());
            }
            let done = completed.fetch_add(1, Ordering::SeqCst) + 1;
            let prog = 0.05 + 0.85 * (done as f64 / total_files.max(1) as f64);
            update_status_for_run(run_id, &task_token, app_clone.as_ref(), false, |st| {
                st.phase = "downloading".to_string();
                st.completed_files = done;
                st.total_files = total_files;
                st.progress = prog;
                st.current_file = entry.filename.clone();
                st.detail = match crate::app_lang::current_app_lang() {
                    crate::app_lang::AppLang::ZhCn => format!("正在下载图鉴数据 ({done}/{total_files})…"),
                    crate::app_lang::AppLang::ZhTw => format!("正在下載圖鑑資料 ({done}/{total_files})…"),
                    crate::app_lang::AppLang::EnUs => format!("Downloading wiki data ({done}/{total_files})…"),
                    crate::app_lang::AppLang::JaJp => format!("図鑑データをダウンロード中 ({done}/{total_files})…"),
                    crate::app_lang::AppLang::KoKr => format!("도감 데이터 다운로드 중 ({done}/{total_files})…"),
                };
            });
            Ok::<(), String>(())
        }));
    }

    let mut first_err: Option<String> = None;
    for idx in 0..handles.len() {
        let outcome = tokio::select! {
            biased;
            _ = token.cancelled() => {
                for rem in handles.iter().skip(idx) {
                    rem.abort();
                }
                first_err = Some(sync_cancelled_msg().to_string());
                break;
            }
            res = &mut handles[idx] => res,
        };
        match outcome {
            Ok(Ok(())) => {}
            Ok(Err(err)) => {
                for rem in handles.iter().skip(idx + 1) {
                    rem.abort();
                }
                first_err = Some(err);
                break;
            }
            Err(join_err) => {
                for rem in handles.iter().skip(idx + 1) {
                    rem.abort();
                }
                let msg = if token.is_cancelled() {
                    sync_cancelled_msg().to_string()
                } else {
                    format!("Download task panicked: {join_err}")
                };
                first_err = Some(msg);
                break;
            }
        }
    }

    if let Some(err) = first_err {
        return finish_failure(run_guard, err.clone(), err);
    }

    if token.is_cancelled() {
        return finish_failure(
            run_guard,
            sync_cancelled_msg().to_string(),
            sync_cancelled_msg().to_string(),
        );
    }

    // Write version.json last (atomic commit marker for raw files).
    if let Err(e) = fs::write(root.join("version.json"), &version_bytes) {
        let err = format!("Failed to write version.json: {e}");
        return finish_failure(run_guard, err.clone(), err);
    }

    update_status_for_run(run_id, &token, app.as_ref(), false, |st| {
        st.phase = "compiling".to_string();
        st.progress = 0.93;
        st.current_file = "index.v1.json".to_string();
        st.detail = crate::app_lang::tr(
            "正在构建本地高速图鉴索引…",
            "正在建構本機高速圖鑑索引…",
            "Building local fast wiki index…",
            "ローカル高速図鑑インデックスを構築中…",
            "로컬 고속 도감 인덱스 구축 중…",
        )
        .to_string();
    });

    let root_for_compile = root.clone();
    let manifest_for_compile = manifest.clone();
    let compiled = match tokio::task::spawn_blocking(move || {
        #[cfg(test)]
        if let Some(hook) = tests::take_compile_hook() {
            hook();
        }
        compile_index_from_raw(&root_for_compile, &manifest_for_compile)
    })
    .await
    {
        Ok(Ok(c)) => c,
        Ok(Err(err)) => return finish_failure(run_guard, err.clone(), err),
        Err(e) => {
            let err = format!("Index compile task failed: {e}");
            return finish_failure(run_guard, err.clone(), err);
        }
    };

    if token.is_superseded() {
        return run_guard.finish(Ok(get_status_snapshot()));
    }
    if token.is_cancelled() {
        return finish_failure(
            run_guard,
            sync_cancelled_msg().to_string(),
            sync_cancelled_msg().to_string(),
        );
    }

    let arc = Arc::new(compiled);
    *index_lock().write().unwrap_or_else(|e| e.into_inner()) = Some(arc.clone());
    // Clear stale raw lookup cache so next detail query reads updated data.
    *lookup_lock().write().unwrap_or_else(|e| e.into_inner()) = None;
    // Purge JP-only lore cache entries when a newer dataset arrives so CN official lore is picked up automatically.
    let lore_dir = root.join("lore-cache");
    if let Ok(entries) = fs::read_dir(&lore_dir) {
        for entry in entries.flatten() {
            let p = entry.path();
            if let Ok(raw) = fs::read(&p) {
                if let Ok(lore) = serde_json::from_slice::<WikiServantLore>(&raw) {
                    if lore.source_region != "CN" {
                        let _ = fs::remove_file(&p);
                    }
                }
            }
        }
    }

    let cache_size = dir_size_bytes(&root);
    // Index is already committed to `index_lock`; pass `allow_if_cancelled = true` so a late
    // cancellation arriving during `dir_size_bytes` never strands STATUS_STORE in "compiling".
    let st = update_status_for_run(run_id, &token, app.as_ref(), true, |st| {
        st.phase = "ready".to_string();
        st.ready = true;
        st.has_cache = true;
        st.data_version = arc.data_version;
        st.updated_utc = arc.updated_utc.clone();
        st.progress = 1.0;
        st.completed_files = total_files;
        st.total_files = total_files;
        st.current_file = String::new();
        st.detail = String::new();
        st.error = None;
        st.mirror_cn = use_cn;
        st.atlas_mirror_cn = settings.atlas_asset;
        st.servant_count = arc.servants.len();
        st.ce_count = arc.craft_essences.len();
        st.item_count = arc.items.len();
        st.mc_count = arc.mystic_codes.len();
        st.cc_count = arc.command_codes.len();
        st.cache_size_bytes = cache_size;
    });
    run_guard.finish(Ok(st))
}

pub fn cancel_sync_impl() {
    let token = active_sync_lock()
        .lock()
        .unwrap_or_else(|e| e.into_inner())
        .as_ref()
        .map(|run| run.token.clone());
    if let Some(tok) = token {
        tok.cancel(false);
    }
}

pub fn clear_cache_impl(app: Option<&AppHandle>) -> Result<ChaldeaDataStatus, String> {
    cancel_sync_impl();
    let root = chaldea_root_dir()?;
    for sub in ["raw", "staging"] {
        let p = root.join(sub);
        if p.exists() {
            let _ = fs::remove_dir_all(&p);
        }
    }
    for f in ["index.v1.json", "item-usage.v1.json", "quests.v1.json", "version.json"] {
        let p = root.join(f);
        if p.exists() {
            let _ = fs::remove_file(&p);
        }
    }
    *index_lock().write().unwrap_or_else(|e| e.into_inner()) = None;
    *lookup_lock().write().unwrap_or_else(|e| e.into_inner()) = None;
    let settings = load_settings();
    Ok(update_status(app, |st| {
        *st = ChaldeaDataStatus {
            phase: "missing".to_string(),
            ready: false,
            has_cache: false,
            detail: "图鉴缓存已清除".to_string(),
            mirror_cn: settings.data,
            atlas_mirror_cn: settings.atlas_asset,
            ..Default::default()
        };
    }))
}

// ============================================================================
// Index Compiler (raw/*.json -> index.v1.json)
// ============================================================================

pub(crate) fn read_json_file(path: &Path) -> Result<Value, String> {
    let raw = fs::read(path).map_err(|e| format!("Read {} failed: {e}", path.display()))?;
    serde_json::from_slice(&raw).map_err(|e| format!("Parse {} failed: {e}", path.display()))
}

fn load_mappings(raw_dir: &Path) -> HashMap<String, HashMap<String, HashMap<String, String>>> {
    let mut merged: HashMap<String, HashMap<String, HashMap<String, String>>> = HashMap::new();
    let mut files: Vec<PathBuf> = fs::read_dir(raw_dir)
        .ok()
        .into_iter()
        .flatten()
        .flatten()
        .map(|e| e.path())
        .filter(|p| {
            p.file_name()
                .and_then(|n| n.to_str())
                .map(|n| n.starts_with("mappingData.") && n.ends_with(".json"))
                .unwrap_or(false)
        })
        .collect();
    files.sort();
    let patch_path = raw_dir.join("mappingPatch.json");
    if patch_path.exists() {
        files.push(patch_path);
    }

    for path in files {
        let Ok(Value::Object(top)) = read_json_file(&path) else {
            continue;
        };
        for (category, cat_val) in top {
            let Some(cat_obj) = cat_val.as_object() else {
                continue;
            };
            let cat_entry = merged.entry(category).or_default();
            for (jp_key, lang_val) in cat_obj {
                let Some(lang_obj) = lang_val.as_object() else {
                    continue;
                };
                let lang_entry = cat_entry.entry(jp_key.clone()).or_default();
                for (lang, text_val) in lang_obj {
                    if let Some(s) = text_val.as_str() {
                        lang_entry.insert(lang.clone(), s.to_string());
                    }
                }
            }
        }
    }
    merged
}

fn translate_map(
    mappings: &HashMap<String, HashMap<String, HashMap<String, String>>>,
    category: &str,
    jp: &str,
    lang: &str,
) -> Option<String> {
    let cat = mappings.get(category)?;
    let trimmed = jp.trim();
    cat.get(jp)
        .or_else(|| if trimmed != jp { cat.get(trimmed) } else { None })
        .and_then(|langs| langs.get(lang))
        .filter(|s| !s.trim().is_empty())
        .cloned()
}

fn translate_region_code(region: &str) -> &'static str {
    match region.to_ascii_lowercase().as_str() {
        "cn" | "zh" | "zh-cn" => "CN",
        "tw" | "zh-tw" => "TW",
        "na" | "en" | "en-us" => "NA",
        "kr" | "ko" => "KR",
        _ => "JP",
    }
}

fn resolve_servant_name_tags(input: &str) -> String {
    if !input.contains("[servantName") {
        return input.to_string();
    }
    let idx_opt = index_lock()
        .read()
        .ok()
        .and_then(|g| g.clone());
    let mut out = String::with_capacity(input.len());
    let mut rest = input;
    while let Some(pos) = rest.find("[servantName") {
        out.push_str(&rest[..pos]);
        let after = &rest[pos + "[servantName".len()..];
        let Some(end_bracket) = after.find(']') else {
            out.push_str(&rest[pos..]);
            return out;
        };
        let inner = after[..end_bracket].trim_start_matches(|c: char| c == ' ' || c == ':');
        let (id_part, fallback) = match inner.split_once(':') {
            Some((a, b)) => (a.trim(), Some(b.trim())),
            None => (inner.trim(), None),
        };
        let resolved = id_part
            .parse::<i64>()
            .ok()
            .and_then(|svt_id| {
                idx_opt.as_ref().and_then(|idx| {
                    idx.servants
                        .iter()
                        .find(|s| s.id == svt_id)
                        .map(|s| s.name_cn.clone())
                })
            })
            .or_else(|| fallback.filter(|f| !f.is_empty()).map(|f| f.to_string()));
        match resolved {
            Some(name) => out.push_str(&name),
            None => out.push_str(&rest[pos..pos + "[servantName".len() + end_bracket + 1]),
        }
        rest = &after[end_bracket + 1..];
    }
    out.push_str(rest);
    out
}

fn strip_fgo_style_tags(input: &str) -> String {
    if !input.contains('[') {
        return input.to_string();
    }
    input
        .replace("[g]", "")
        .replace("[/g]", "")
        .replace("[o]", "")
        .replace("[/o]", "")
        .replace("[r]", "")
        .replace("[/r]", "")
        .replace("[b]", "")
        .replace("[/b]", "")
        .replace("[i]", "")
        .replace("[/i]", "")
        .replace("[-]", "")
}

fn effective_text_region(region: &str) -> &str {
    match WIKI_LANG_OVERRIDE.with(|c| c.get()) {
        Some(lang) => wiki_lang_mapping_region(lang),
        None => region,
    }
}

fn translate_detail_text_with_hit(
    mappings: &HashMap<String, HashMap<String, HashMap<String, String>>>,
    category: &str,
    obj: &Value,
    region: &str,
) -> (String, bool) {
    let text_region = effective_text_region(region);
    // mappingData.1.json keys `skill_detail` and `td_detail` primarily by `unmodifiedDetail` (with [{0}]),
    // with FGO style tags like `[g][o]▲[/o][/g]` stripped down to plain `▲`!
    let unmod = obj.get("unmodifiedDetail").and_then(|x| x.as_str()).unwrap_or("");
    let mod_det = obj.get("detail").and_then(|x| x.as_str()).unwrap_or("");
    let unmod_stripped = strip_fgo_style_tags(unmod);
    let mod_stripped = strip_fgo_style_tags(mod_det);

    let try_candidates = [unmod, unmod_stripped.as_str(), mod_det, mod_stripped.as_str()];
    let mut chosen = String::new();
    let mut hit = translate_region_code(text_region) == "JP";
    for cand in try_candidates {
        if cand.is_empty() {
            continue;
        }
        let (tr, ok) = translate_for_region(mappings, category, cand, text_region);
        if ok {
            chosen = tr;
            hit = true;
            break;
        }
    }
    if chosen.is_empty() {
        chosen = if !unmod_stripped.is_empty() {
            unmod_stripped
        } else {
            mod_stripped
        };
    }

    let mut cleaned = strip_fgo_style_tags(&chosen)
        .replace("[{0}]", "")
        .replace("({0})", "")
        .replace("{0}", "");
    // Resolve Chaldea template placeholders like "{{1:Value:m}}%" using functions[idx-1].svals[0][key] / 10
    // (mirroring Chaldea `skill.dart:140-151`); strip only if unresolvable.
    let mut resolved_buf = String::with_capacity(cleaned.len());
    let mut scan = cleaned.as_str();
    while let Some(start) = scan.find("{{") {
        resolved_buf.push_str(&scan[..start]);
        let after_open = &scan[start + 2..];
        let Some(rel_end) = after_open.find("}}") else {
            resolved_buf.push_str(&scan[start..]);
            scan = "";
            break;
        };
        let token = &after_open[..rel_end];
        let mut next_scan = &after_open[rel_end + 2..];
        let mut substituted: Option<String> = None;
        let parts: Vec<&str> = token.split(':').collect();
        if parts.len() >= 2 {
            if let Ok(one_based_idx) = parts[0].trim().parse::<usize>() {
                if one_based_idx > 0 {
                    let key = parts[1].trim();
                    let fmt = parts.get(2).map(|s| s.trim()).unwrap_or("");
                    if let Some(val) = obj
                        .get("functions")
                        .and_then(|f| f.as_array())
                        .and_then(|arr| arr.get(one_based_idx - 1))
                        .and_then(|f| f.get("svals"))
                        .and_then(|s| s.as_array())
                        .and_then(|s| s.first())
                        .and_then(|sv| sv.get(key))
                        .and_then(|v| v.as_i64())
                    {
                        if fmt == "m" {
                            let fv = val as f64 / 10.0;
                            if fv.fract().abs() < 1e-6 {
                                substituted = Some(format!("{}", fv.round() as i64));
                            } else {
                                let s = format!("{fv:.2}");
                                substituted = Some(s.trim_end_matches('0').trim_end_matches('.').to_string());
                            }
                        } else if fmt.is_empty() {
                            substituted = Some(val.to_string());
                        }
                    }
                }
            }
        }
        if let Some(sub) = substituted {
            resolved_buf.push_str(&sub);
        } else if let Some(rest) = next_scan.strip_prefix('%') {
            // Unresolvable placeholder followed by '%': strip both cleanly
            next_scan = rest;
        }
        scan = next_scan;
    }
    resolved_buf.push_str(scan);
    cleaned = resolved_buf;
    let final_text = resolve_servant_name_tags(cleaned.trim());
    if final_text.is_empty() {
        (final_text, true)
    } else {
        (final_text, hit)
    }
}

fn translate_detail_text(
    mappings: &HashMap<String, HashMap<String, HashMap<String, String>>>,
    category: &str,
    obj: &Value,
    region: &str,
) -> String {
    translate_detail_text_with_hit(mappings, category, obj, region).0
}

fn translate_for_region(
    mappings: &HashMap<String, HashMap<String, HashMap<String, String>>>,
    category: &str,
    jp: &str,
    region: &str,
) -> (String, bool) {
    let code = translate_region_code(effective_text_region(region));
    if code == "JP" {
        return (jp.to_string(), true);
    }
    if let Some(found) = translate_map(mappings, category, jp, code) {
        return (found, true);
    }
    if code == "CN" {
        if let Some(tw) = translate_map(mappings, category, jp, "TW") {
            return (tw, true);
        }
    } else if code == "TW" {
        if let Some(cn) = translate_map(mappings, category, jp, "CN") {
            return (cn, true);
        }
    }
    (jp.to_string(), false)
}

fn translate_event_name_for_region(
    mappings: &HashMap<String, HashMap<String, HashMap<String, String>>>,
    jp: &str,
    region: &str,
) -> (String, bool) {
    // Mirror Chaldea `Transl.eventNames` (mappings.dart#L152-L155): check `war_names` and `event_names`.
    let (war_tr, war_hit) = translate_for_region(mappings, "war_names", jp, region);
    if war_hit {
        return (war_tr, true);
    }
    translate_for_region(mappings, "event_names", jp, region)
}

fn translate_skill_name_for_region(
    mappings: &HashMap<String, HashMap<String, HashMap<String, String>>>,
    jp: &str,
    region: &str,
) -> (String, bool) {
    // Mirror Chaldea `Transl.skillNames` (mappings.dart#L215-L224): `skill_names` -> `ce_names` -> `cc_names`.
    let (sk_tr, sk_hit) = translate_for_region(mappings, "skill_names", jp, region);
    if sk_hit {
        return (sk_tr, true);
    }
    let (ce_tr, ce_hit) = translate_for_region(mappings, "ce_names", jp, region);
    if ce_hit {
        return (ce_tr, true);
    }
    let (cc_tr, cc_hit) = translate_for_region(mappings, "cc_names", jp, region);
    if cc_hit {
        return (cc_tr, true);
    }
    (jp.to_string(), false)
}

fn all_translations(
    mappings: &HashMap<String, HashMap<String, HashMap<String, String>>>,
    category: &str,
    jp: &str,
) -> Vec<String> {
    let mut set = Vec::new();
    if let Some(langs) = mappings.get(category).and_then(|c| c.get(jp)) {
        for v in langs.values() {
            let trimmed = v.trim();
            if !trimmed.is_empty() && !set.iter().any(|x| x == trimmed) {
                set.push(trimmed.to_string());
            }
        }
    }
    set
}

fn class_name_cn(class_id: i64, const_data: &Value) -> String {
    match class_id {
        1 => "Saber".to_string(),
        2 => "Archer".to_string(),
        3 => "Lancer".to_string(),
        4 => "Rider".to_string(),
        5 => "Caster".to_string(),
        6 => "Assassin".to_string(),
        7 => "Berserker".to_string(),
        8 => "Shielder".to_string(),
        9 => "Ruler".to_string(),
        10 => "Alter Ego".to_string(),
        11 => "Avenger".to_string(),
        23 => "Moon Cancer".to_string(),
        25 => "Foreigner".to_string(),
        28 => "Pretender".to_string(),
        29 | 33 | 34 => "Beast".to_string(),
        35 => "Unbeast".to_string(),
        _ => const_data
            .get("classInfo")
            .and_then(|ci| ci.get(class_id.to_string()))
            .and_then(|c| c.get("name"))
            .and_then(|v| v.as_str())
            .unwrap_or("Extra")
            .to_string(),
    }
}

fn class_icon_url(class_id: i64, rarity: i64, const_data: &Value) -> String {
    let icon_id = const_data
        .get("classInfo")
        .and_then(|ci| ci.get(class_id.to_string()))
        .and_then(|c| c.get("iconImageId"))
        .and_then(|v| v.as_i64())
        .unwrap_or(12);
    let mut frame = match rarity {
        0 => 0,
        1 | 2 => 1,
        3 => 2,
        4 | 5 => 3,
        _ => 2,
    };
    if matches!(icon_id, 1003 | 1006) {
        frame = 2;
    } else if icon_id == 17 {
        frame = 3;
    }
    let (final_icon, final_frame) = if matches!(class_id, 13 | 14 | 15 | 16 | 18 | 19) {
        (12, 2)
    } else {
        (icon_id, frame)
    };
    format!("{ATLAS_ASSET_GLOBAL}/JP/ClassIcons/class{final_frame}_{final_icon}.png")
}

fn classify_item_category(item_type: &str, id: i64) -> String {
    match item_type {
        "tdLvUp" | "skillLvUp" => {
            if (6000..=6299).contains(&id) {
                "gem".to_string()
            } else if (6500..=6599).contains(&id) {
                "material".to_string()
            } else {
                "material".to_string()
            }
        }
        "svtLimit" => {
            if (7000..=7199).contains(&id) {
                "piece".to_string()
            } else {
                "material".to_string()
            }
        }
        "qp" | "mana" | "rarePri" | "stone" | "friendPoint" | "gachaTicket" | "apRecover" => {
            "currency".to_string()
        }
        "eventItem" | "eventPoint" => "event".to_string(),
        "svtCoin" => "coin".to_string(),
        "boostItem" | "commandCode" | "costumeRelease" => "special".to_string(),
        _ => {
            if matches!(id, 6999 | 7999 | 7998 | 99430001) {
                "special".to_string()
            } else if (6000..=6299).contains(&id) {
                "gem".to_string()
            } else if (6500..=6599).contains(&id) {
                "material".to_string()
            } else if (7000..=7199).contains(&id) {
                "piece".to_string()
            } else {
                "other".to_string()
            }
        }
    }
}

fn item_rarity_from_bg(bg: &str) -> i64 {
    match bg {
        "gold" => 3,
        "silver" => 2,
        "bronze" => 1,
        "questClearQPReward" => 3,
        _ => 0,
    }
}

fn first_face_url(svt: &Value) -> Option<String> {
    let asc = svt.pointer("/extraAssets/faces/ascension")?.as_object()?;
    for k in ["1", "2", "3", "4"] {
        if let Some(u) = asc.get(k).and_then(|v| v.as_str()) {
            return Some(u.to_string());
        }
    }
    asc.values().find_map(|v| v.as_str().map(|s| s.to_string()))
}

pub(crate) fn collect_shard_files(raw_dir: &Path, prefix: &str) -> Vec<(String, PathBuf)> {
    let mut out: Vec<(String, PathBuf)> = fs::read_dir(raw_dir)
        .ok()
        .into_iter()
        .flatten()
        .flatten()
        .filter_map(|e| {
            let name = e.file_name().to_str()?.to_string();
            if name.starts_with(prefix) && name.ends_with(".json") {
                Some((name, e.path()))
            } else {
                None
            }
        })
        .collect();
    out.sort_by(|a, b| a.0.cmp(&b.0));
    out
}

fn compile_index_from_raw(
    root: &Path,
    manifest: &VersionManifest,
) -> Result<CompiledWikiIndex, String> {
    let raw_dir = root.join("raw");
    let mappings = load_mappings(&raw_dir);
    let const_data = read_json_file(&raw_dir.join("constData.json")).unwrap_or(Value::Null);
    let (_, td_priority_map) = load_region_priorities(&raw_dir);

    // Base TDs for servant NP card & type lookup
    let mut base_tds: HashMap<i64, Value> = HashMap::new();
    if let Ok(Value::Array(arr)) = read_json_file(&raw_dir.join("baseTds.json")) {
        for v in arr {
            if let Some(id) = v.get("id").and_then(|x| x.as_i64()) {
                base_tds.insert(id, v);
            }
        }
    }

    // Base Skills for CE/CC/MC brief descriptions & Servant field trait extraction
    let mut base_skills: HashMap<i64, Value> = HashMap::new();
    if let Ok(Value::Array(arr)) = read_json_file(&raw_dir.join("baseSkills.json")) {
        for v in arr {
            if let Some(id) = v.get("id").and_then(|x| x.as_i64()) {
                base_skills.insert(id, v);
            }
        }
    }

    // Base Functions for Servant field creation & field-effect indexing
    let mut base_functions: HashMap<i64, Value> = HashMap::new();
    if let Ok(Value::Array(arr)) = read_json_file(&raw_dir.join("baseFunctions.json")) {
        for v in arr {
            if let Some(id) = v.get("funcId").and_then(|x| x.as_i64()) {
                base_functions.insert(id, v);
            }
        }
    }
    let known_field_ids = collect_known_field_trait_ids(&mappings, &base_functions);

    // Wiki servant nicknames & obtain info (keyed by collectionNo)
    let mut wiki_svts: HashMap<i64, Value> = HashMap::new();
    for (_, path) in collect_shard_files(&raw_dir, "wiki.servants.") {
        if let Ok(Value::Array(arr)) = read_json_file(&path) {
            for v in arr {
                if let Some(no) = v.get("collectionNo").and_then(|x| x.as_i64()) {
                    wiki_svts.insert(no, v);
                }
            }
        }
    }

    // 1. Items
    let mut items = Vec::new();
    if let Ok(Value::Array(arr)) = read_json_file(&raw_dir.join("items.json")) {
        for v in arr {
            let Some(id) = v.get("id").and_then(|x| x.as_i64()) else {
                continue;
            };
            let name_jp = v.get("name").and_then(|x| x.as_str()).unwrap_or("").to_string();
            let (name_cn, _) = translate_for_region(&mappings, "item_names", &name_jp, "cn");
            let (name_tw, _) = translate_for_region(&mappings, "item_names", &name_jp, "tw");
            let (name_en, _) = translate_for_region(&mappings, "item_names", &name_jp, "na");
            let (name_kr, _) = translate_for_region(&mappings, "item_names", &name_jp, "kr");
            let aliases = all_translations(&mappings, "item_names", &name_jp);
            let item_type = v.get("type").and_then(|x| x.as_str()).unwrap_or("").to_string();
            let bg = v.get("background").and_then(|x| x.as_str()).unwrap_or("");
            let rarity = item_rarity_from_bg(bg);
            let category = classify_item_category(&item_type, id);
            let icon = v.get("icon").and_then(|x| x.as_str()).map(|s| s.to_string());
            let detail = v.get("detail").and_then(|x| x.as_str()).unwrap_or("").to_string();
            let priority = v.get("priority").and_then(|x| x.as_i64()).unwrap_or(999999);
            items.push(WikiItemSummary {
                id,
                name_cn,
                name_tw,
                name_jp,
                name_en,
                name_kr,
                aliases,
                rarity,
                item_type,
                category,
                icon,
                detail,
                priority,
            });
        }
    }
    items.sort_by_key(|i| (i.priority, i.id));

    // 2. Servants + track Bond CE owners + item usage
    let mut servants = Vec::new();
    let mut class_names: BTreeMap<i64, String> = BTreeMap::new();
    let mut bond_ce_owner: HashMap<i64, i64> = HashMap::new();
    let mut item_usage: HashMap<i64, Vec<ItemUsageEntry>> = HashMap::new();

    for (shard_name, path) in collect_shard_files(&raw_dir, "servants.") {
        let Ok(Value::Array(arr)) = read_json_file(&path) else {
            continue;
        };
        for svt in arr {
            let Some(id) = svt.get("id").and_then(|x| x.as_i64()) else {
                continue;
            };
            let collection_no = svt.get("collectionNo").and_then(|x| x.as_i64()).unwrap_or(0);
            let svt_type = svt.get("type").and_then(|x| x.as_str()).unwrap_or("normal").to_string();
            let name_jp = svt.get("name").and_then(|x| x.as_str()).unwrap_or("").to_string();
            let (name_cn, _) = translate_for_region(&mappings, "svt_names", &name_jp, "cn");
            let (name_tw, _) = translate_for_region(&mappings, "svt_names", &name_jp, "tw");
            let (name_en, _) = translate_for_region(&mappings, "svt_names", &name_jp, "na");
            let (name_kr, _) = translate_for_region(&mappings, "svt_names", &name_jp, "kr");
            let mut aliases = all_translations(&mappings, "svt_names", &name_jp);
            let mut obtain = String::new();
            if let Some(wiki) = wiki_svts.get(&collection_no) {
                if let Some(nicks) = wiki.get("nicknames").and_then(|x| x.as_object()) {
                    for arr_val in nicks.values() {
                        if let Some(list) = arr_val.as_array() {
                            for n in list {
                                if let Some(s) = n.as_str() {
                                    if !s.is_empty() && !aliases.iter().any(|a| a == s) {
                                        aliases.push(s.to_string());
                                    }
                                }
                            }
                        }
                    }
                }
                if let Some(mc) = wiki.get("mcLink").and_then(|x| x.as_str()) {
                    if !mc.is_empty() && !aliases.iter().any(|a| a == mc) {
                        aliases.push(mc.to_string());
                    }
                }
                if let Some(obs) = wiki.get("obtains").and_then(|x| x.as_array()) {
                    obtain = obs
                        .iter()
                        .filter_map(|x| x.as_str())
                        .collect::<Vec<_>>()
                        .join(",");
                }
            }

            let class_id = svt.get("classId").and_then(|x| x.as_i64()).unwrap_or(0);
            let cls_name = class_name_cn(class_id, &const_data);
            class_names.entry(class_id).or_insert_with(|| cls_name.clone());
            let rarity = svt.get("rarity").and_then(|x| x.as_i64()).unwrap_or(0);
            let cost = svt.get("cost").and_then(|x| x.as_i64()).unwrap_or(0);
            let cards: Vec<i64> = svt
                .get("cards")
                .and_then(|x| x.as_array())
                .map(|a| {
                    a.iter()
                        .filter_map(|v| v.as_i64().or_else(|| v.as_str().and_then(|s| s.parse().ok())))
                        .collect()
                })
                .unwrap_or_default();

            // Determine primary NP card & AOE/ST/Support type using default NP (CN region priority -> slot < 90 highest priority)
            let mut np_card = 2i64;
            let mut np_type = "support".to_string();
            if let Some(nps) = svt.get("noblePhantasms").and_then(|x| x.as_array()) {
                let svt_td_prios = td_priority_map.get(&id).and_then(|m| m.get("CN"));
                let normal_nps: Vec<&Value> = nps
                    .iter()
                    .filter(|n| {
                        n.get("num")
                            .or_else(|| n.get("npNum"))
                            .and_then(|x| x.as_i64())
                            .unwrap_or(1)
                            < 90
                    })
                    .collect();
                let cand_nps: Vec<&Value> = if normal_nps.is_empty() {
                    nps.iter().collect()
                } else {
                    normal_nps
                };
                let chosen_np = svt_td_prios
                    .and_then(|pmap| {
                        cand_nps
                            .iter()
                            .copied()
                            .filter_map(|n| {
                                let nid = n.get("id").and_then(|x| x.as_i64())?;
                                pmap.get(&nid).map(|&p| (p, n))
                            })
                            .max_by_key(|&(p, _)| p)
                            .map(|(_, n)| n)
                    })
                    .or_else(|| {
                        cand_nps
                            .iter()
                            .copied()
                            .max_by_key(|n| n.get("priority").and_then(|x| x.as_i64()).unwrap_or(0))
                    });
                if let Some(best_np) = chosen_np {
                    if let Some(np_id) = best_np.get("id").and_then(|x| x.as_i64()) {
                        if let Some(td) = base_tds.get(&np_id) {
                            np_card = td
                                .get("card")
                                .and_then(|c| c.as_i64().or_else(|| c.as_str().and_then(|s| s.parse().ok())))
                                .unwrap_or(2);
                            if let Some(flags) = td.get("effectFlags").and_then(|f| f.as_array()) {
                                let has_all = flags.iter().any(|f| f.as_str() == Some("attackEnemyAll"));
                                let has_one = flags.iter().any(|f| f.as_str() == Some("attackEnemyOne"));
                                np_type = if has_all {
                                    "aoe".to_string()
                                } else if has_one {
                                    "st".to_string()
                                } else {
                                    "support".to_string()
                                };
                            }
                        }
                    }
                }
            }

            let atk_max = svt.get("atkMax").and_then(|x| x.as_i64()).unwrap_or(0);
            let hp_max = svt.get("hpMax").and_then(|x| x.as_i64()).unwrap_or(0);
            let gender = svt.get("gender").and_then(|x| x.as_str()).unwrap_or("").to_string();
            let attribute = svt.get("attribute").and_then(|x| x.as_str()).unwrap_or("").to_string();
            let mut trait_id_set: HashSet<i64> = HashSet::new();
            for tid in extract_trait_ids(svt.get("traits")) {
                if tid != 5000 {
                    trait_id_set.insert(tid);
                }
            }
            if let Some(asc_map) = svt
                .pointer("/ascensionAdd/individuality/ascension")
                .and_then(|x| x.as_object())
            {
                for v in asc_map.values() {
                    for tid in extract_trait_ids(Some(v)) {
                        if tid != 5000 {
                            trait_id_set.insert(tid);
                        }
                    }
                }
            }
            if let Some(costume_map) = svt
                .pointer("/ascensionAdd/individuality/costume")
                .and_then(|x| x.as_object())
            {
                for v in costume_map.values() {
                    for tid in extract_trait_ids(Some(v)) {
                        if tid != 5000 {
                            trait_id_set.insert(tid);
                        }
                    }
                }
            }
            if let Some(tadd_arr) = svt.get("traitAdd").and_then(|x| x.as_array()) {
                for ta in tadd_arr {
                    let ev_id = ta.get("eventId").and_then(|x| x.as_i64()).unwrap_or(0);
                    if ev_id == 0 {
                        for tid in extract_trait_ids(ta.get("trait")) {
                            if tid != 5000 {
                                trait_id_set.insert(tid);
                            }
                        }
                    }
                }
            }
            let mut trait_ids: Vec<i64> = trait_id_set.into_iter().collect();
            trait_ids.sort_unstable();
            let icon = first_face_url(&svt);
            let class_icon = Some(class_icon_url(class_id, rarity, &const_data));

            if let Some(bond_ce) = svt.get("bondEquip").and_then(|x| x.as_i64()) {
                if bond_ce > 0 {
                    bond_ce_owner.insert(bond_ce, id);
                }
            }
            if let Some(bond_ces) = svt.get("bondEquips").and_then(|x| x.as_array()) {
                for ce_id in bond_ces.iter().filter_map(|x| x.as_i64()) {
                    if ce_id > 0 {
                        bond_ce_owner.insert(ce_id, id);
                    }
                }
            }

            // Record material requirements for Item Detail -> "需要此素材的从者"
            if svt_type != "enemyCollectionDetail" {
                let mut mat_asc: HashMap<i64, i64> = HashMap::new();
                let mut mat_sk: HashMap<i64, i64> = HashMap::new();
                let mut mat_ap: HashMap<i64, i64> = HashMap::new();
                let collect_mats = |field: &str, multiplier: i64, dst: &mut HashMap<i64, i64>| {
                    if let Some(obj) = svt.get(field).and_then(|x| x.as_object()) {
                        for stage in obj.values() {
                            if let Some(list) = stage.get("items").and_then(|x| x.as_array()) {
                                for it in list {
                                    if let (Some(iid), Some(amt)) = (
                                        it.get("itemId").and_then(|x| x.as_i64()),
                                        it.get("amount").and_then(|x| x.as_i64()),
                                    ) {
                                        *dst.entry(iid).or_default() += amt * multiplier;
                                    }
                                }
                            }
                        }
                    }
                };
                collect_mats("ascensionMaterials", 1, &mut mat_asc);
                collect_mats("skillMaterials", 3, &mut mat_sk);
                collect_mats("appendSkillMaterials", 3, &mut mat_ap);
                let mut all_ids: HashSet<i64> = HashSet::new();
                all_ids.extend(mat_asc.keys().copied());
                all_ids.extend(mat_sk.keys().copied());
                all_ids.extend(mat_ap.keys().copied());
                for item_id in all_ids {
                    let a = *mat_asc.get(&item_id).unwrap_or(&0);
                    let s = *mat_sk.get(&item_id).unwrap_or(&0);
                    let ap = *mat_ap.get(&item_id).unwrap_or(&0);
                    let total = a + s + ap;
                    if total > 0 {
                        item_usage.entry(item_id).or_default().push(ItemUsageEntry {
                            svt_id: id,
                            collection_no,
                            name_cn: name_cn.clone(),
                            icon: icon.clone(),
                            rarity,
                            ascension: a,
                            skill: s,
                            append: ap,
                            total,
                        });
                    }
                }
            }

            let (field_create_ids, field_effect_ids) = if collection_no > 0
                && svt_type != "enemyCollectionDetail"
            {
                collect_servant_field_traits(
                    &svt,
                    &base_skills,
                    &base_tds,
                    &base_functions,
                    &known_field_ids,
                )
            } else {
                (Vec::new(), Vec::new())
            };

            servants.push(WikiServantSummary {
                id,
                collection_no,
                name_cn,
                name_tw,
                name_jp,
                name_en,
                name_kr,
                aliases,
                class_id,
                class_name: cls_name,
                rarity,
                cost,
                cards,
                np_card,
                np_type,
                atk_max,
                hp_max,
                gender,
                attribute,
                trait_ids,
                field_create_ids,
                field_effect_ids,
                icon,
                class_icon,
                obtain,
                svt_type,
                shard_file: shard_name.clone(),
            });
        }
    }
    servants.sort_by_key(|s| (s.collection_no, s.id));
    for list in item_usage.values_mut() {
        list.sort_by(|a, b| b.total.cmp(&a.total).then_with(|| a.collection_no.cmp(&b.collection_no)));
    }

    // 3. Craft Essences
    let mut craft_essences = Vec::new();
    for (shard_name, path) in collect_shard_files(&raw_dir, "craftEssences.") {
        let Ok(Value::Array(arr)) = read_json_file(&path) else {
            continue;
        };
        for ce in arr {
            let Some(id) = ce.get("id").and_then(|x| x.as_i64()) else {
                continue;
            };
            let collection_no = ce.get("collectionNo").and_then(|x| x.as_i64()).unwrap_or(0);
            let name_jp = ce.get("name").and_then(|x| x.as_str()).unwrap_or("").to_string();
            let (name_cn, _) = translate_for_region(&mappings, "ce_names", &name_jp, "cn");
            let (name_tw, _) = translate_for_region(&mappings, "ce_names", &name_jp, "tw");
            let (name_en, _) = translate_for_region(&mappings, "ce_names", &name_jp, "na");
            let (name_kr, _) = translate_for_region(&mappings, "ce_names", &name_jp, "kr");
            let aliases = all_translations(&mappings, "ce_names", &name_jp);
            let rarity = ce.get("rarity").and_then(|x| x.as_i64()).unwrap_or(0);
            let cost = ce.get("cost").and_then(|x| x.as_i64()).unwrap_or(0);
            let atk_max = ce.get("atkMax").and_then(|x| x.as_i64()).unwrap_or(0);
            let hp_max = ce.get("hpMax").and_then(|x| x.as_i64()).unwrap_or(0);
            let icon = ce
                .pointer("/extraAssets/faces/equip")
                .and_then(|x| x.as_object())
                .and_then(|m| m.values().find_map(|v| v.as_str().map(|s| s.to_string())));
            let equip_face = ce
                .pointer("/extraAssets/equipFace/equip")
                .and_then(|x| x.as_object())
                .and_then(|m| m.values().find_map(|v| v.as_str().map(|s| s.to_string())));
            let bond_svt_id = bond_ce_owner.get(&id).copied();
            let category = if bond_svt_id.is_some() {
                "bond".to_string()
            } else if cost == 0 && rarity == 4 && atk_max <= 100 && hp_max <= 100 {
                "valentine".to_string()
            } else if cost == 0 && ce.get("skills").and_then(|s| s.as_array()).map(|a| a.is_empty()).unwrap_or(true) {
                "exp".to_string()
            } else {
                "normal".to_string()
            };

            let skill_brief = ce
                .get("skills")
                .and_then(|s| s.as_array())
                .and_then(|a| a.first())
                .and_then(|sk| sk.get("id").and_then(|x| x.as_i64()))
                .and_then(|sid| base_skills.get(&sid))
                .map(|bs| translate_detail_text(&mappings, "skill_detail", bs, "cn"))
                .unwrap_or_default();

            craft_essences.push(WikiCeSummary {
                id,
                collection_no,
                name_cn,
                name_tw,
                name_jp,
                name_en,
                name_kr,
                aliases,
                rarity,
                cost,
                atk_max,
                hp_max,
                icon,
                equip_face,
                category,
                bond_svt_id,
                skill_brief,
                shard_file: shard_name.clone(),
            });
        }
    }
    craft_essences.sort_by_key(|c| (c.collection_no, c.id));

    // 4. Mystic Codes
    let mut mystic_codes = Vec::new();
    if let Ok(Value::Array(arr)) = read_json_file(&raw_dir.join("mysticCodes.json")) {
        for mc in arr {
            let Some(id) = mc.get("id").and_then(|x| x.as_i64()) else {
                continue;
            };
            let name_jp = mc.get("name").and_then(|x| x.as_str()).unwrap_or("").to_string();
            let (name_cn, _) = translate_for_region(&mappings, "mc_names", &name_jp, "cn");
            let (name_tw, _) = translate_for_region(&mappings, "mc_names", &name_jp, "tw");
            let (name_en, _) = translate_for_region(&mappings, "mc_names", &name_jp, "na");
            let (name_kr, _) = translate_for_region(&mappings, "mc_names", &name_jp, "kr");
            let aliases = all_translations(&mappings, "mc_names", &name_jp);
            let icon = mc
                .pointer("/extraAssets/item/male")
                .or_else(|| mc.pointer("/extraAssets/item/female"))
                .and_then(|v| v.as_str())
                .map(|s| s.to_string());
            let master_face_male = mc
                .pointer("/extraAssets/masterFace/male")
                .and_then(|v| v.as_str())
                .map(|s| s.to_string());
            let master_face_female = mc
                .pointer("/extraAssets/masterFace/female")
                .and_then(|v| v.as_str())
                .map(|s| s.to_string());
            let skill_names = mc
                .get("skills")
                .and_then(|x| x.as_array())
                .map(|arr| {
                    arr.iter()
                        .filter_map(|sk| {
                            let sid = sk.get("id").and_then(|x| x.as_i64())?;
                            let jp = base_skills
                                .get(&sid)
                                .and_then(|b| b.get("name"))
                                .and_then(|x| x.as_str())
                                .or_else(|| sk.get("name").and_then(|x| x.as_str()))
                                .unwrap_or("");
                            Some(translate_for_region(&mappings, "skill_names", jp, "cn").0)
                        })
                        .collect()
                })
                .unwrap_or_default();

            mystic_codes.push(WikiMysticCodeSummary {
                id,
                name_cn,
                name_tw,
                name_jp,
                name_en,
                name_kr,
                aliases,
                icon,
                master_face_male,
                master_face_female,
                skill_names,
            });
        }
    }
    mystic_codes.sort_by_key(|m| m.id);

    // 5. Command Codes
    let mut command_codes = Vec::new();
    if let Ok(Value::Array(arr)) = read_json_file(&raw_dir.join("commandCodes.json")) {
        for cc in arr {
            let Some(id) = cc.get("id").and_then(|x| x.as_i64()) else {
                continue;
            };
            let collection_no = cc.get("collectionNo").and_then(|x| x.as_i64()).unwrap_or(0);
            let name_jp = cc.get("name").and_then(|x| x.as_str()).unwrap_or("").to_string();
            let (name_cn, _) = translate_for_region(&mappings, "cc_names", &name_jp, "cn");
            let (name_tw, _) = translate_for_region(&mappings, "cc_names", &name_jp, "tw");
            let (name_en, _) = translate_for_region(&mappings, "cc_names", &name_jp, "na");
            let (name_kr, _) = translate_for_region(&mappings, "cc_names", &name_jp, "kr");
            let aliases = all_translations(&mappings, "cc_names", &name_jp);
            let rarity = cc.get("rarity").and_then(|x| x.as_i64()).unwrap_or(0);
            let icon = cc
                .pointer("/extraAssets/faces/cc")
                .and_then(|x| x.as_object())
                .and_then(|m| m.values().find_map(|v| v.as_str().map(|s| s.to_string())));
            let skill_brief = cc
                .get("skills")
                .and_then(|x| x.as_array())
                .and_then(|a| a.first())
                .and_then(|sk| sk.get("id").and_then(|x| x.as_i64()))
                .and_then(|sid| base_skills.get(&sid))
                .map(|bs| translate_detail_text(&mappings, "skill_detail", bs, "cn"))
                .unwrap_or_default();

            command_codes.push(WikiCommandCodeSummary {
                id,
                collection_no,
                name_cn,
                name_tw,
                name_jp,
                name_en,
                name_kr,
                aliases,
                rarity,
                icon,
                skill_brief,
            });
        }
    }
    command_codes.sort_by_key(|c| (c.collection_no, c.id));

    // 6. Quests (extracted from wars.*.json for Battle Config catalog queries)
    let mut quests = Vec::new();
    let mut seen_quest_ids: HashSet<i64> = HashSet::new();
    for (_, path) in collect_shard_files(&raw_dir, "wars.") {
        let Ok(Value::Array(wars)) = read_json_file(&path) else {
            continue;
        };
        for war in wars {
            let war_id = war.get("id").and_then(|x| x.as_i64()).unwrap_or(0);
            let Some(spots) = war.get("spots").and_then(|x| x.as_array()) else {
                continue;
            };
            for spot in spots {
                let Some(qlist) = spot.get("quests").and_then(|x| x.as_array()) else {
                    continue;
                };
                for q in qlist {
                    let Some(qid) = q.get("id").and_then(|x| x.as_i64()) else {
                        continue;
                    };
                    if !seen_quest_ids.insert(qid) {
                        continue;
                    }
                    let name_jp = q.get("name").and_then(|x| x.as_str()).unwrap_or("").to_string();
                    let (name_cn, _) = translate_for_region(&mappings, "quest_names", &name_jp, "cn");
                    let (name_tw, _) = translate_for_region(&mappings, "quest_names", &name_jp, "tw");
                    let (name_en, _) = translate_for_region(&mappings, "quest_names", &name_jp, "na");
                    let (name_kr, _) = translate_for_region(&mappings, "quest_names", &name_jp, "kr");
                    let quest_type = q.get("type").and_then(|x| x.as_str()).unwrap_or("main").to_string();
                    let phases: Vec<i64> = q
                        .get("phases")
                        .and_then(|x| x.as_array())
                        .map(|a| a.iter().filter_map(|v| v.as_i64()).filter(|&n| n > 0).collect())
                        .unwrap_or_default();
                    let phases_with_enemies: Vec<i64> = q
                        .get("phasesWithEnemies")
                        .and_then(|x| x.as_array())
                        .map(|a| a.iter().filter_map(|v| v.as_i64()).filter(|&n| n > 0).collect())
                        .unwrap_or_default();
                    let icon = q.get("giftIcon").and_then(|x| x.as_str()).map(|s| s.to_string());
                    quests.push(WikiQuestSummary {
                        id: qid,
                        war_id,
                        name_cn,
                        name_tw,
                        name_jp,
                        name_en,
                        name_kr,
                        quest_type,
                        icon,
                        phases,
                        phases_with_enemies,
                    });
                }
            }
        }
    }
    quests.sort_by_key(|q| q.id);

    // Persist heavy secondary tables (`item-usage.v1.json`, `quests.v1.json`) separately so
    // the startup `index.v1.json` stays tiny (~1.5 MB -> ~12ms cold load!).
    let usage_bytes = serde_json::to_vec(&item_usage).map_err(|e| e.to_string())?;
    let _ = fs::write(root.join("item-usage.v1.json"), &usage_bytes);
    let quest_bytes = serde_json::to_vec(&quests).map_err(|e| e.to_string())?;
    let _ = fs::write(root.join("quests.v1.json"), &quest_bytes);

    // 2b. Enemies (from `entities.json`, with fallback to `enemyCollectionDetail` in `servants`)
    let servant_detail_ids: HashSet<i64> = servants.iter().map(|s| s.id).collect();
    let mut enemies = compile_enemies_from_raw(
        &raw_dir,
        &mappings,
        &const_data,
        &servants,
        &servant_detail_ids,
        &mut class_names,
    );
    enemies.sort_by_key(|e| {
        let type_rank = match e.svt_type.as_str() {
            "enemyCollectionDetail" => 0,
            "enemyCollection" => 1,
            _ => 2,
        };
        (type_rank, e.class_id, e.id)
    });

    // 2c. Trait Catalog (all real Servant/Enemy traits with CN names and live counts)
    let trait_catalog = build_trait_catalog(&servants, &enemies, &mappings);

    let compiled_slim = CompiledWikiIndex {
        schema_version: INDEX_SCHEMA_VERSION,
        data_version: manifest.timestamp,
        updated_utc: manifest.utc.clone(),
        servants,
        enemies,
        trait_catalog,
        craft_essences,
        items,
        mystic_codes,
        command_codes,
        quests: Vec::new(),
        class_names,
        item_usage: HashMap::new(),
    };

    // Persist compact startup index atomically
    let tmp_path = root.join("index.v1.json.tmp");
    let final_path = root.join("index.v1.json");
    let bytes = serde_json::to_vec(&compiled_slim).map_err(|e| format!("Serialize index failed: {e}"))?;
    fs::write(&tmp_path, &bytes).map_err(|e| format!("Write index temp failed: {e}"))?;
    if fs::rename(&tmp_path, &final_path).is_err() {
        fs::copy(&tmp_path, &final_path).map_err(|e| format!("Commit index failed: {e}"))?;
        let _ = fs::remove_file(&tmp_path);
    }

    Ok(compiled_slim)
}

// ============================================================================
// Lazy Raw Lookup Cache (for Rich Details & Catalog IDs)
// ============================================================================

fn fix_enemy_face_url(face: &str, collection_no: i64, const_data: &Value) -> String {
    if collection_no > 0 || face.is_empty() {
        return face.to_string();
    }
    let Some(limits_obj) = const_data.get("svtFaceLimits").and_then(|v| v.as_object()) else {
        return face.to_string();
    };
    // Match `.../<digits>.png` or `.../f_<digits>.png`
    if let Some(dot_pos) = face.rfind(".png") {
        let before = &face[..dot_pos];
        let digits_start = before
            .rfind(|c: char| !c.is_ascii_digit())
            .map(|i| i + 1)
            .unwrap_or(0);
        let digits = &before[digits_start..];
        if digits.len() >= 6 {
            if let Ok(img_id) = digits.parse::<i64>() {
                let svt_id = img_id / 10;
                let limit = img_id % 10;
                if let Some(arr) = limits_obj.get(&svt_id.to_string()).and_then(|v| v.as_array()) {
                    let allowed: Vec<i64> = arr.iter().filter_map(|x| x.as_i64()).collect();
                    if !allowed.is_empty() && !allowed.contains(&limit) {
                        let repl = format!("{}{}", svt_id, allowed[0]);
                        return format!("{}{}{}", &face[..digits_start], repl, &face[dot_pos..]);
                    }
                }
            }
        }
    }
    face.to_string()
}

fn clean_trait_display_name(raw: &str) -> String {
    let trimmed = raw.trim();
    if trimmed == "canBeInBattle" {
        return "在场角色".to_string();
    }
    trimmed
        .strip_prefix("性别:")
        .or_else(|| trimmed.strip_prefix("性別:"))
        .or_else(|| trimmed.strip_prefix("阵营:"))
        .or_else(|| trimmed.strip_prefix("副属性:"))
        .or_else(|| trimmed.strip_prefix("属性:"))
        .or_else(|| trimmed.strip_prefix("职阶:"))
        .or_else(|| trimmed.strip_prefix("场地:"))
        .or_else(|| trimmed.strip_prefix("場地:"))
        .or_else(|| trimmed.strip_prefix("buff"))
        .unwrap_or(trimmed)
        .trim()
        .to_string()
}

fn translate_entity_name(
    mappings: &HashMap<String, HashMap<String, HashMap<String, String>>>,
    name_jp: &str,
    region: &str,
) -> String {
    let (cn1, hit1) = translate_for_region(mappings, "entity_names", name_jp, region);
    if hit1 && !cn1.is_empty() {
        return cn1;
    }
    let (cn2, hit2) = translate_for_region(mappings, "svt_names", name_jp, region);
    if hit2 && !cn2.is_empty() {
        return cn2;
    }
    name_jp.to_string()
}

fn gender_from_trait_ids(tids: &[i64]) -> String {
    if tids.contains(&1) {
        "male".to_string()
    } else if tids.contains(&2) {
        "female".to_string()
    } else if tids.contains(&3) {
        "unknown".to_string()
    } else {
        String::new()
    }
}

fn compile_enemies_from_raw(
    raw_dir: &Path,
    mappings: &HashMap<String, HashMap<String, HashMap<String, String>>>,
    const_data: &Value,
    servants: &[WikiServantSummary],
    servant_detail_ids: &HashSet<i64>,
    class_names: &mut BTreeMap<i64, String>,
) -> Vec<WikiEnemySummary> {
    let mut raw_enemies: Vec<WikiEnemySummary> = Vec::new();
    let entities_path = raw_dir.join("entities.json");
    if let Ok(Value::Array(arr)) = read_json_file(&entities_path) {
        for ent in arr {
            let svt_type = ent.get("type").and_then(|x| x.as_str()).unwrap_or("");
            if !matches!(svt_type, "enemy" | "enemyCollection" | "enemyCollectionDetail") {
                continue;
            }
            let Some(id) = ent.get("id").and_then(|x| x.as_i64()) else {
                continue;
            };
            let collection_no = ent.get("collectionNo").and_then(|x| x.as_i64()).unwrap_or(0);
            let name_jp = ent
                .get("name")
                .and_then(|x| x.as_str())
                .unwrap_or("")
                .trim()
                .to_string();
            if name_jp.is_empty() {
                continue;
            }
            let name_cn = translate_entity_name(mappings, &name_jp, "cn");
            let name_en = translate_entity_name(mappings, &name_jp, "na");
            let class_id = ent.get("classId").and_then(|x| x.as_i64()).unwrap_or(0);
            let cls_name = class_name_cn(class_id, const_data);
            class_names.entry(class_id).or_insert_with(|| cls_name.clone());
            let rarity = ent.get("rarity").and_then(|x| x.as_i64()).unwrap_or(0);
            let attribute = ent
                .get("attribute")
                .and_then(|x| x.as_str())
                .unwrap_or("")
                .to_string();
            let mut trait_id_set: HashSet<i64> = HashSet::new();
            for tid in extract_trait_ids(ent.get("traits")) {
                if tid > 0 && tid != 5000 && tid != id {
                    trait_id_set.insert(tid);
                }
            }
            let mut trait_ids: Vec<i64> = trait_id_set.into_iter().collect();
            trait_ids.sort_unstable();
            let gender = gender_from_trait_ids(&trait_ids);
            let icon = ent
                .get("face")
                .and_then(|x| x.as_str())
                .filter(|s| !s.is_empty())
                .map(|s| fix_enemy_face_url(s, collection_no, const_data));
            let class_icon = Some(class_icon_url(class_id, rarity, const_data));
            let has_detail = svt_type == "enemyCollectionDetail" && servant_detail_ids.contains(&id);
            raw_enemies.push(WikiEnemySummary {
                id,
                name_cn,
                name_jp,
                name_en,
                class_id,
                class_name: cls_name,
                rarity,
                attribute,
                gender,
                svt_type: svt_type.to_string(),
                trait_ids,
                icon,
                class_icon,
                has_detail,
            });
        }
    }

    // Fallback when `entities.json` is not on disk yet: include `enemyCollectionDetail` bosses from `servants`
    if raw_enemies.is_empty() {
        for s in servants {
            if s.svt_type == "enemyCollectionDetail" {
                raw_enemies.push(WikiEnemySummary {
                    id: s.id,
                    name_cn: s.name_cn.clone(),
                    name_jp: s.name_jp.clone(),
                    name_en: s.name_en.clone(),
                    class_id: s.class_id,
                    class_name: s.class_name.clone(),
                    rarity: s.rarity,
                    attribute: s.attribute.clone(),
                    gender: s.gender.clone(),
                    svt_type: s.svt_type.clone(),
                    trait_ids: s.trait_ids.iter().copied().filter(|&tid| tid != s.id).collect(),
                    icon: s.icon.clone(),
                    class_icon: s.class_icon.clone(),
                    has_detail: true,
                });
            }
        }
    }

    // Deduplicate identical mob copies (same CN/JP name, class, attribute, and trait set),
    // keeping canonical priority: enemyCollectionDetail > enemyCollection > enemy, lowest id.
    let type_rank = |t: &str| match t {
        "enemyCollectionDetail" => 0u8,
        "enemyCollection" => 1u8,
        _ => 2u8,
    };
    raw_enemies.sort_by_key(|e| (type_rank(&e.svt_type), !e.has_detail, e.id));
    let mut seen_sigs: HashSet<(String, i64, String, Vec<i64>)> = HashSet::with_capacity(raw_enemies.len());
    let mut deduped: Vec<WikiEnemySummary> = Vec::with_capacity(raw_enemies.len());
    for e in raw_enemies {
        let sig_traits: Vec<i64> = e
            .trait_ids
            .iter()
            .copied()
            .filter(|&tid| tid < 100_000)
            .collect();
        let sig = (e.name_jp.clone(), e.class_id, e.attribute.clone(), sig_traits);
        if seen_sigs.insert(sig) {
            deduped.push(e);
        }
    }
    deduped
}

fn collect_known_field_trait_ids(
    mappings: &HashMap<String, HashMap<String, HashMap<String, String>>>,
    base_functions: &HashMap<i64, Value>,
) -> HashSet<i64> {
    let mut ids: HashSet<i64> = HashSet::new();
    if let Some(ft_map) = mappings.get("field_trait") {
        for k in ft_map.keys() {
            if let Ok(tid) = k.parse::<i64>() {
                if tid > 0 && tid < 100_000 && !(3000..=4999).contains(&tid) && tid != 5000 {
                    ids.insert(tid);
                }
            }
        }
    }
    if let Some(tr_map) = mappings.get("trait") {
        for (k, langs) in tr_map {
            if let Ok(tid) = k.parse::<i64>() {
                if tid <= 0 || tid >= 100_000 || (3000..=4999).contains(&tid) || tid == 5000 {
                    continue;
                }
                let is_field = langs
                    .get("CN")
                    .is_some_and(|s| s.starts_with("场地:") || s.starts_with("場地:"))
                    || langs.get("JP").is_some_and(|s| s.starts_with("フィールド"));
                if is_field {
                    ids.insert(tid);
                }
            }
        }
    }
    for bf in base_functions.values() {
        for tid in extract_trait_ids(bf.get("funcquestTvals")) {
            if tid > 0 && tid < 100_000 && !(3000..=4999).contains(&tid) && tid != 5000 {
                ids.insert(tid);
            }
        }
        if let Some(buffs) = bf.get("buffs").and_then(|v| v.as_array()) {
            for b in buffs {
                let btype = b.get("type").and_then(|x| x.as_str()).unwrap_or("");
                if matches!(btype, "fieldIndividuality" | "toFieldChangeField") {
                    for tid in extract_trait_ids(b.get("vals")) {
                        if tid > 0 && tid < 100_000 && !(3000..=4999).contains(&tid) && tid != 5000 {
                            ids.insert(tid);
                        }
                    }
                } else if btype == "fieldIndividualityChangedFunction" {
                    if let Some(tid) = b
                        .pointer("/script/INDIVIDUALITIE")
                        .and_then(|x| x.as_i64())
                        .filter(|&id| id > 0 && id < 100_000 && !(3000..=4999).contains(&id) && id != 5000)
                    {
                        ids.insert(tid);
                    }
                }
            }
        }
    }
    ids
}

fn scan_skill_or_td_field_traits(
    obj: &Value,
    base_skills: &HashMap<i64, Value>,
    base_functions: &HashMap<i64, Value>,
    known_field_ids: &HashSet<i64>,
    visited_skills: &mut HashSet<i64>,
    creates: &mut HashSet<i64>,
    effects: &mut HashSet<i64>,
) {
    let is_valid_field = |tid: i64| -> bool {
        tid > 0 && tid < 100_000 && !(3000..=4999).contains(&tid) && tid != 5000
    };
    if let Some(funcs) = obj.get("functions").and_then(|v| v.as_array()) {
        for f in funcs {
            let Some(fid) = f.get("funcId").and_then(|x| x.as_i64()) else {
                continue;
            };
            let Some(bf) = base_functions.get(&fid) else {
                continue;
            };
            let ft = bf.get("funcType").and_then(|x| x.as_str()).unwrap_or("");
            let s0 = f
                .get("svals")
                .and_then(|v| v.as_array())
                .and_then(|a| a.first())
                .and_then(|v| v.as_object());

            // 1. Direct quest/field conditions (`funcquestTvals`)
            for tid in extract_trait_ids(bf.get("funcquestTvals")) {
                if is_valid_field(tid) {
                    effects.insert(tid);
                }
            }
            // 2. Field-counting `svals` parameters
            if let Some(sv) = s0 {
                for key in [
                    "ParamAddFieldIndividuality",
                    "ParamAddFieldIndividualityAndCheck",
                    "SnapShotParamAddFieldIndv",
                    "SnapShotParamAddFieldIndividualityAndCheck",
                ] {
                    for tid in extract_trait_ids(sv.get(key)) {
                        if is_valid_field(tid) && known_field_ids.contains(&tid) {
                            effects.insert(tid);
                        }
                    }
                }
                if matches!(ft, "addFieldChangeToField" | "addStateToField" | "addStateShortToField") {
                    for tid in extract_trait_ids(sv.get("FieldIndividuality")) {
                        if is_valid_field(tid) {
                            creates.insert(tid);
                        }
                    }
                }
            }

            // 3. Buffs (field creation, field-change triggers, field trait checks, and triggered sub-skills)
            if let Some(buffs) = bf.get("buffs").and_then(|v| v.as_array()) {
                for b in buffs {
                    let btype = b.get("type").and_then(|x| x.as_str()).unwrap_or("");
                    if matches!(btype, "fieldIndividuality" | "toFieldChangeField") {
                        if let Some(sv) = s0 {
                            if let Some(v) = sv.get("Value").and_then(|x| x.as_i64()).filter(|&x| is_valid_field(x) && x != 9999) {
                                creates.insert(v);
                            }
                            for tid in extract_trait_ids(sv.get("FieldIndividuality")) {
                                if is_valid_field(tid) {
                                    creates.insert(tid);
                                }
                            }
                            for key in ["AddIndividualty", "AddIndividualtyList", "AddIndividualityEx"] {
                                for tid in extract_trait_ids(sv.get(key)) {
                                    if is_valid_field(tid) {
                                        creates.insert(tid);
                                    }
                                }
                            }
                        }
                        for tid in extract_trait_ids(b.get("vals")) {
                            if is_valid_field(tid) {
                                creates.insert(tid);
                            }
                        }
                    } else if btype == "fieldIndividualityChangedFunction" {
                        if let Some(tid) = b
                            .pointer("/script/INDIVIDUALITIE")
                            .and_then(|x| x.as_i64())
                            .filter(|&id| is_valid_field(id))
                        {
                            effects.insert(tid);
                        }
                    }
                    // Field trait checked on ckSelfIndv / ckOpIndv / script INDIVIDUALITIE*
                    for key in ["ckSelfIndv", "ckOpIndv"] {
                        for tid in extract_trait_ids(b.get(key)) {
                            if is_valid_field(tid) && known_field_ids.contains(&tid) {
                                effects.insert(tid);
                            }
                        }
                    }
                    // Recurse into triggered sub-skills
                    if btype.ends_with("Function") {
                        if let Some(sub_sid) = s0.and_then(|sv| sv.get("Value")).and_then(|x| x.as_i64()) {
                            if sub_sid > 0 && visited_skills.insert(sub_sid) {
                                if let Some(sub_sk) = base_skills.get(&sub_sid) {
                                    scan_skill_or_td_field_traits(
                                        sub_sk,
                                        base_skills,
                                        base_functions,
                                        known_field_ids,
                                        visited_skills,
                                        creates,
                                        effects,
                                    );
                                }
                            }
                        }
                    }
                }
            }
        }
    }

    // 4. Recurse into `script.condBranchSkillInfo` and `script.additionalSkillId`
    if let Some(branches) = obj.pointer("/script/condBranchSkillInfo").and_then(|v| v.as_array()) {
        for br in branches {
            if let Some(sid) = br.get("skillId").and_then(|x| x.as_i64()).filter(|&id| id > 0) {
                if visited_skills.insert(sid) {
                    if let Some(sub_sk) = base_skills.get(&sid) {
                        scan_skill_or_td_field_traits(
                            sub_sk,
                            base_skills,
                            base_functions,
                            known_field_ids,
                            visited_skills,
                            creates,
                            effects,
                        );
                    }
                }
            }
        }
    }
    if let Some(add_ids) = obj.pointer("/script/additionalSkillId").and_then(|v| v.as_array()) {
        for v in add_ids {
            if let Some(sid) = v.as_i64().filter(|&id| id > 0) {
                if visited_skills.insert(sid) {
                    if let Some(sub_sk) = base_skills.get(&sid) {
                        scan_skill_or_td_field_traits(
                            sub_sk,
                            base_skills,
                            base_functions,
                            known_field_ids,
                            visited_skills,
                            creates,
                            effects,
                        );
                    }
                }
            }
        }
    }
}

fn collect_servant_field_traits(
    svt: &Value,
    base_skills: &HashMap<i64, Value>,
    base_tds: &HashMap<i64, Value>,
    base_functions: &HashMap<i64, Value>,
    known_field_ids: &HashSet<i64>,
) -> (Vec<i64>, Vec<i64>) {
    let mut creates: HashSet<i64> = HashSet::new();
    let mut effects: HashSet<i64> = HashSet::new();
    let mut visited_skills: HashSet<i64> = HashSet::new();

    for field in ["skills", "classPassive", "extraPassive"] {
        if let Some(arr) = svt.get(field).and_then(|v| v.as_array()) {
            for item in arr {
                if let Some(sid) = item.get("id").and_then(|x| x.as_i64()).filter(|&id| id > 0) {
                    if visited_skills.insert(sid) {
                        if let Some(sk) = base_skills.get(&sid) {
                            scan_skill_or_td_field_traits(
                                sk,
                                base_skills,
                                base_functions,
                                known_field_ids,
                                &mut visited_skills,
                                &mut creates,
                                &mut effects,
                            );
                        }
                    }
                }
            }
        }
    }
    for sub in ["ascension", "costume"] {
        if let Some(m) = svt
            .pointer(&format!("/ascensionAdd/overwriteClassPassive/{sub}"))
            .and_then(|v| v.as_object())
        {
            for val in m.values() {
                if let Some(arr) = val.as_array() {
                    for sid_v in arr {
                        if let Some(sid) = sid_v.as_i64().filter(|&id| id > 0) {
                            if visited_skills.insert(sid) {
                                if let Some(sk) = base_skills.get(&sid) {
                                    scan_skill_or_td_field_traits(
                                        sk,
                                        base_skills,
                                        base_functions,
                                        known_field_ids,
                                        &mut visited_skills,
                                        &mut creates,
                                        &mut effects,
                                    );
                                }
                            }
                        }
                    }
                }
            }
        }
    }
    if let Some(nps) = svt.get("noblePhantasms").and_then(|v| v.as_array()) {
        for np in nps {
            if let Some(nid) = np.get("id").and_then(|x| x.as_i64()).filter(|&id| id > 0) {
                if let Some(td) = base_tds.get(&nid) {
                    scan_skill_or_td_field_traits(
                        td,
                        base_skills,
                        base_functions,
                        known_field_ids,
                        &mut visited_skills,
                        &mut creates,
                        &mut effects,
                    );
                }
            }
        }
    }

    let mut create_vec: Vec<i64> = creates.into_iter().collect();
    create_vec.sort_unstable();
    let mut effect_vec: Vec<i64> = effects.into_iter().collect();
    effect_vec.sort_unstable();
    (create_vec, effect_vec)
}

fn build_trait_catalog(
    servants: &[WikiServantSummary],
    enemies: &[WikiEnemySummary],
    mappings: &HashMap<String, HashMap<String, HashMap<String, String>>>,
) -> Vec<WikiTraitCatalogEntry> {
    let mut svt_counts: HashMap<i64, usize> = HashMap::new();
    let mut enemy_counts: HashMap<i64, usize> = HashMap::new();
    let mut field_svt_counts: HashMap<i64, usize> = HashMap::new();
    for s in servants {
        if s.collection_no <= 0 || s.svt_type == "enemyCollectionDetail" {
            continue;
        }
        let mut uniq: HashSet<i64> = HashSet::new();
        for &tid in &s.trait_ids {
            if tid > 0 && tid != 5000 && tid < 100_000 && !(3000..=4999).contains(&tid) && uniq.insert(tid) {
                *svt_counts.entry(tid).or_default() += 1;
            }
        }
        let mut field_uniq: HashSet<i64> = HashSet::new();
        for &fid in s.field_create_ids.iter().chain(s.field_effect_ids.iter()) {
            if fid > 0 && fid != 5000 && fid < 100_000 && !(3000..=4999).contains(&fid) && field_uniq.insert(fid) {
                *field_svt_counts.entry(fid).or_default() += 1;
            }
        }
    }
    for e in enemies {
        let mut uniq: HashSet<i64> = HashSet::new();
        for &tid in &e.trait_ids {
            if tid > 0 && tid != 5000 && tid < 100_000 && !(3000..=4999).contains(&tid) && uniq.insert(tid) {
                *enemy_counts.entry(tid).or_default() += 1;
            }
        }
    }

    let mut all_ids: BTreeSet<i64> = BTreeSet::new();
    all_ids.extend(svt_counts.keys().copied());
    all_ids.extend(enemy_counts.keys().copied());
    all_ids.extend(field_svt_counts.keys().copied());

    let trait_map = mappings.get("trait");
    let field_trait_map = mappings.get("field_trait");
    let event_trait_map = mappings.get("event_trait");
    let mut catalog: Vec<WikiTraitCatalogEntry> = Vec::with_capacity(all_ids.len());
    for tid in all_ids {
        let key = tid.to_string();
        let langs = trait_map
            .and_then(|m| m.get(&key))
            .or_else(|| field_trait_map.and_then(|m| m.get(&key)))
            .or_else(|| event_trait_map.and_then(|m| m.get(&key)));
        let Some(raw) = langs.and_then(|l| {
            l.get("CN")
                .or_else(|| l.get("TW"))
                .or_else(|| l.get("JP"))
                .or_else(|| l.get("NA"))
                .map(|s| s.trim())
                .filter(|s| !s.is_empty())
        }) else {
            continue;
        };
        let name = clean_trait_display_name(raw);
        if name.is_empty() {
            continue;
        }
        let is_field = field_svt_counts.contains_key(&tid)
            && !svt_counts.contains_key(&tid)
            && !enemy_counts.contains_key(&tid);
        let category = if is_field {
            "field"
        } else {
            match tid {
                1..=9 => "gender",
                100..=199 => "class",
                200..=299 => "attribute",
                300..=399 => "alignment",
                _ => "trait",
            }
        };
        let s_cnt = if is_field {
            *field_svt_counts.get(&tid).unwrap_or(&0)
        } else {
            *svt_counts.get(&tid).unwrap_or(&0)
        };
        catalog.push(WikiTraitCatalogEntry {
            id: tid,
            name,
            category: category.to_string(),
            servant_count: s_cnt,
            enemy_count: *enemy_counts.get(&tid).unwrap_or(&0),
        });
    }

    let cat_order = |c: &str| match c {
        "gender" => 0u8,
        "attribute" => 1u8,
        "alignment" => 2u8,
        "class" => 3u8,
        "field" => 4u8,
        _ => 5u8,
    };
    catalog.sort_by(|a, b| {
        cat_order(&a.category)
            .cmp(&cat_order(&b.category))
            .then_with(|| {
                if a.category == "trait" || a.category == "field" {
                    (b.servant_count + b.enemy_count).cmp(&(a.servant_count + a.enemy_count))
                } else {
                    a.id.cmp(&b.id)
                }
            })
            .then_with(|| a.id.cmp(&b.id))
    });
    catalog
}

#[cfg(debug_assertions)]
fn collect_entity_trait_ids_from_raw(raw_dir: &Path) -> HashSet<i64> {
    let mut out: HashSet<i64> = HashSet::new();
    for (_, path) in collect_shard_files(raw_dir, "servants.") {
        if let Ok(Value::Array(arr)) = read_json_file(&path) {
            for svt in arr {
                for tid in extract_trait_ids(svt.get("traits")) {
                    if tid > 0 && tid != 5000 && tid < 100_000 {
                        out.insert(tid);
                    }
                }
                for sub in ["ascension", "costume"] {
                    if let Some(m) = svt
                        .pointer(&format!("/ascensionAdd/individuality/{sub}"))
                        .and_then(|v| v.as_object())
                    {
                        for v in m.values() {
                            for tid in extract_trait_ids(Some(v)) {
                                if tid > 0 && tid != 5000 && tid < 100_000 {
                                    out.insert(tid);
                                }
                            }
                        }
                    }
                }
                if let Some(tadd) = svt.get("traitAdd").and_then(|v| v.as_array()) {
                    for ta in tadd {
                        if ta.get("eventId").and_then(|x| x.as_i64()).unwrap_or(0) == 0 {
                            for tid in extract_trait_ids(ta.get("trait")) {
                                if tid > 0 && tid != 5000 && tid < 100_000 {
                                    out.insert(tid);
                                }
                            }
                        }
                    }
                }
            }
        }
    }
    if let Ok(Value::Array(arr)) = read_json_file(&raw_dir.join("entities.json")) {
        for ent in arr {
            let svt_type = ent.get("type").and_then(|x| x.as_str()).unwrap_or("");
            if matches!(svt_type, "enemy" | "enemyCollection" | "enemyCollectionDetail") {
                for tid in extract_trait_ids(ent.get("traits")) {
                    if tid > 0 && tid != 5000 && tid < 100_000 {
                        out.insert(tid);
                    }
                }
            }
        }
    }
    out
}

fn is_field_only_trait(lookup: &RawLookupCache, tid: i64) -> bool {
    let key = tid.to_string();
    let in_field = lookup
        .mappings
        .get("field_trait")
        .is_some_and(|m| m.contains_key(&key));
    let in_trait = lookup
        .mappings
        .get("trait")
        .is_some_and(|m| m.contains_key(&key));
    in_field && !in_trait
}

/// Returns true iff `tid` represents a filterable trait for Servants/Enemies OR an active battle Field trait
/// (excluding internal `5000`, buff/state `3000..=3999`, card/attack `4000..=4999`, and unlinked battle markers).
fn is_entity_filterable_trait_id(tid: i64, lookup: &RawLookupCache) -> bool {
    if tid <= 0 || tid == 5000 || tid >= 100_000 || (3000..=4999).contains(&tid) {
        return false;
    }
    if resolve_trait_name_cn(lookup, tid).is_none() {
        return false;
    }
    if lookup.field_trait_ids.contains(&tid) {
        return true;
    }
    if is_field_only_trait(lookup, tid) {
        return false;
    }
    if !lookup.entity_trait_ids.is_empty() {
        return lookup.entity_trait_ids.contains(&tid);
    }
    true
}

fn build_trait_expr_from_refs(
    refs: &[TraitRef],
    use_and: bool,
    lookup: &RawLookupCache,
) -> Option<TraitExprNode> {
    let mut pos_terms: Vec<TraitExprNode> = Vec::new();
    let mut neg_terms: Vec<TraitExprNode> = Vec::new();
    let mut seen_pos: HashSet<i64> = HashSet::new();
    let mut seen_neg: HashSet<i64> = HashSet::new();
    let mut has_non_entity_and_term = false;

    for r in refs {
        if r.id <= 0 || r.id == 5000 || r.id >= 90_000_000 || matches!(r.id, 3004 | 3005 | 3006 | 3007) {
            continue;
        }
        if !is_entity_filterable_trait_id(r.id, lookup) {
            if use_and {
                has_non_entity_and_term = true;
            }
            continue;
        }
        let Some(name) = resolve_trait_name_cn(lookup, r.id) else {
            continue;
        };
        if r.negative {
            if seen_neg.insert(r.id) {
                neg_terms.push(TraitExprNode::Term {
                    trait_id: r.id,
                    name,
                    negated: true,
                });
            }
        } else if seen_pos.insert(r.id) {
            pos_terms.push(TraitExprNode::Term {
                trait_id: r.id,
                name,
                negated: false,
            });
        }
    }

    if has_non_entity_and_term && pos_terms.is_empty() && neg_terms.is_empty() {
        return None;
    }
    // If an AND clause mixes non-entity battle states (e.g. `毒` + `魔性`), do not create a misleading static filter
    if use_and && has_non_entity_and_term {
        return None;
    }

    let pos_node = match pos_terms.len() {
        0 => None,
        1 => Some(pos_terms.into_iter().next().unwrap()),
        _ => Some(TraitExprNode::Group {
            op: if use_and { "and" } else { "or" }.to_string(),
            negated: false,
            children: pos_terms,
        }),
    };

    match (pos_node, neg_terms.is_empty()) {
        (None, true) => None,
        (Some(p), true) => Some(p),
        (None, false) => {
            if neg_terms.len() == 1 {
                Some(neg_terms.into_iter().next().unwrap())
            } else {
                Some(TraitExprNode::Group {
                    op: "and".to_string(),
                    negated: false,
                    children: neg_terms,
                })
            }
        }
        (Some(p), false) => {
            let mut children: Vec<TraitExprNode> = Vec::new();
            match p {
                TraitExprNode::Group {
                    op,
                    negated: false,
                    children: inner,
                } if op == "and" => {
                    children.extend(inner);
                }
                other => children.push(other),
            }
            children.extend(neg_terms);
            Some(TraitExprNode::Group {
                op: "and".to_string(),
                negated: false,
                children,
            })
        }
    }
}

fn build_trait_expr_from_2d_groups(
    groups: &[Vec<TraitRef>],
    lookup: &RawLookupCache,
) -> Option<TraitExprNode> {
    let mut clauses: Vec<TraitExprNode> = Vec::new();
    for g in groups {
        if let Some(node) = build_trait_expr_from_refs(g, true, lookup) {
            if !clauses.contains(&node) {
                clauses.push(node);
            }
        }
    }
    match clauses.len() {
        0 => None,
        1 => Some(clauses.into_iter().next().unwrap()),
        _ => Some(TraitExprNode::Group {
            op: "or".to_string(),
            negated: false,
            children: clauses,
        }),
    }
}

fn extract_bracket_span_for_link(text: &str) -> String {
    if let (Some(start), Some(end)) = (text.find('〔'), text.rfind('〕')) {
        if start < end {
            return text[start..=end + '〕'.len_utf8() - 1].to_string();
        }
    }
    text.to_string()
}

fn push_trait_link_uniq(links: &mut Vec<WikiTraitLink>, link: WikiTraitLink) {
    if link.text.is_empty() {
        return;
    }
    if !links.iter().any(|l| l.slot == link.slot && l.text == link.text) {
        links.push(link);
    }
}

pub(crate) fn ensure_index() -> Result<Arc<CompiledWikiIndex>, String> {
    if let Some(idx) = index_lock().read().unwrap_or_else(|e| e.into_inner()).clone() {
        return Ok(idx);
    }
    let st = prewarm_from_disk(None);
    if st.ready {
        if let Some(idx) = index_lock().read().unwrap_or_else(|e| e.into_inner()).clone() {
            return Ok(idx);
        }
    }
    Err("data_unavailable".to_string())
}

fn format_unix_date_utc(ts: i64) -> String {
    if ts <= 0 {
        return String::new();
    }
    // Convert UTC seconds to YYYY-MM-DD using Howard Hinnant's civil_from_days algorithm (zero crate deps)
    let z = ts.div_euclid(86_400) + 719_468;
    let era = if z >= 0 { z } else { z - 146_096 } / 146_097;
    let doe = (z - era * 146_097) as u64;
    let yoe = (doe - doe / 1460 + doe / 36_524 - doe / 146_096) / 365;
    let y = yoe as i64 + era * 400;
    let doy = doe - (365 * yoe + yoe / 4 - yoe / 100);
    let mp = (5 * doy + 2) / 153;
    let d = doy - (153 * mp + 2) / 5 + 1;
    let m = if mp < 10 { mp + 3 } else { mp - 9 };
    let year = y + if m <= 2 { 1 } else { 0 };
    format!("{year:04}-{m:02}-{d:02}")
}

/// Minimum valid Unix timestamp for FGO quest/content release dates (2015-01-01 UTC; FGO JP launched 2015-07-30).
/// Chaldea `mappingData.quest_release` and `wars.*.json` use year-2000 sentinel timestamps
/// (e.g. 946652400 / 946656000 / 946684800) when a region has no release date yet.
const MIN_VALID_FGO_RELEASE_TS: i64 = 1_420_070_400;

fn format_unix_date_for_region(ts: i64, region_code: &str) -> String {
    if ts < MIN_VALID_FGO_RELEASE_TS {
        return String::new();
    }
    let offset_secs = match region_code {
        "JP" | "KR" => 9 * 3600,
        "CN" | "TW" => 8 * 3600,
        _ => 0,
    };
    format_unix_date_utc(ts + offset_secs)
}

fn load_quest_release(raw_dir: &Path) -> HashMap<i64, HashMap<String, i64>> {
    let mut out: HashMap<i64, HashMap<String, i64>> = HashMap::new();
    let mut files: Vec<PathBuf> = collect_shard_files(raw_dir, "mappingData.")
        .into_iter()
        .map(|(_, p)| p)
        .collect();
    let patch_path = raw_dir.join("mappingPatch.json");
    if patch_path.exists() {
        files.push(patch_path);
    }
    for path in files {
        let Ok(Value::Object(root)) = read_json_file(&path) else {
            continue;
        };
        let Some(qr) = root.get("quest_release").and_then(|v| v.as_object()) else {
            continue;
        };
        for (qid_str, reg_val) in qr {
            let Ok(qid) = qid_str.parse::<i64>() else {
                continue;
            };
            let Some(reg_map) = reg_val.as_object() else {
                continue;
            };
            let entry = out.entry(qid).or_default();
            for (reg_code, ts_val) in reg_map {
                if let Some(ts) = ts_val.as_i64().filter(|&t| t >= MIN_VALID_FGO_RELEASE_TS) {
                    entry.insert(reg_code.to_ascii_uppercase(), ts);
                }
            }
        }
    }
    out
}

fn load_servants_by_id_from_raw(
    raw_dir: &Path,
    mappings: &HashMap<String, HashMap<String, HashMap<String, String>>>,
    const_data: &Value,
) -> HashMap<i64, (String, String)> {
    let mut out = HashMap::new();
    for (_, p) in collect_shard_files(raw_dir, "servants.") {
        if let Ok(Value::Array(arr)) = read_json_file(&p) {
            for s in arr {
                let Some(sid) = s.get("id").and_then(|x| x.as_i64()) else {
                    continue;
                };
                let orig = s.get("name").and_then(|x| x.as_str()).unwrap_or("");
                let (name_cn, _) = translate_for_region(mappings, "svt_names", orig, "cn");
                let class_id = s.get("classId").and_then(|x| x.as_i64()).unwrap_or(0);
                let class_nm = class_name_cn(class_id, const_data);
                if !name_cn.is_empty() {
                    out.insert(sid, (name_cn, class_nm));
                }
            }
        }
    }
    out
}

fn load_region_priorities(raw_dir: &Path) -> (RegionPriorityMap, RegionPriorityMap) {
    let mut skill_prio: RegionPriorityMap = HashMap::new();
    let mut td_prio: RegionPriorityMap = HashMap::new();
    let parse_table = |obj: &Map<String, Value>, target: &mut RegionPriorityMap| {
        for (svt_k, reg_val) in obj {
            let Ok(svt_id) = svt_k.parse::<i64>() else { continue };
            let Some(reg_map) = reg_val.as_object() else { continue };
            let entry = target.entry(svt_id).or_default();
            for (reg_code, id_val) in reg_map {
                let Some(id_map) = id_val.as_object() else { continue };
                let r_entry = entry.entry(reg_code.to_ascii_uppercase()).or_default();
                for (id_k, p_val) in id_map {
                    if let (Ok(id_num), Some(p)) = (id_k.parse::<i64>(), p_val.as_i64()) {
                        r_entry.insert(id_num, p);
                    }
                }
            }
        }
    };
    for (_, p) in collect_shard_files(raw_dir, "mappingData.") {
        if let Ok(Value::Object(root)) = read_json_file(&p) {
            if let Some(sp) = root.get("skill_priority").and_then(|v| v.as_object()) {
                parse_table(sp, &mut skill_prio);
            }
            if let Some(tp) = root.get("td_priority").and_then(|v| v.as_object()) {
                parse_table(tp, &mut td_prio);
            }
        }
    }
    (skill_prio, td_prio)
}

fn load_event_meta(
    raw_dir: &Path,
    mappings: &HashMap<String, HashMap<String, HashMap<String, String>>>,
) -> HashMap<i64, EventBrief> {
    let mut out = HashMap::new();
    for (_, p) in collect_shard_files(raw_dir, "events.") {
        if let Ok(Value::Array(arr)) = read_json_file(&p) {
            for v in arr {
                let Some(eid) = v.get("id").and_then(|x| x.as_i64()) else {
                    continue;
                };
                let orig = v.get("name").and_then(|x| x.as_str()).unwrap_or("");
                let (name_cn, hit) = translate_event_name_for_region(mappings, orig, "cn");
                let war_ids: Vec<i64> = v
                    .get("warIds")
                    .and_then(|x| x.as_array())
                    .map(|a| a.iter().filter_map(|x| x.as_i64()).collect())
                    .unwrap_or_default();
                let started_at = v.get("startedAt").and_then(|x| x.as_i64()).unwrap_or(0);
                let ended_at = v.get("endedAt").and_then(|x| x.as_i64()).unwrap_or(0);
                out.insert(
                    eid,
                    EventBrief {
                        name: name_cn,
                        name_untranslated: !orig.is_empty() && !hit,
                        war_ids,
                        started_at,
                        ended_at,
                    },
                );
            }
        }
    }
    out
}

fn load_quest_names_from_wars(
    raw_dir: &Path,
    mappings: &HashMap<String, HashMap<String, HashMap<String, String>>>,
) -> (HashMap<i64, String>, HashSet<i64>, HashMap<i64, i64>) {
    let mut out = HashMap::new();
    let mut untranslated = HashSet::new();
    let mut opened_at_map = HashMap::new();
    for (_, p) in collect_shard_files(raw_dir, "wars.") {
        if let Ok(Value::Array(arr)) = read_json_file(&p) {
            for w in arr {
                let Some(spots) = w.get("spots").and_then(|x| x.as_array()) else {
                    continue;
                };
                for sp in spots {
                    let Some(quests) = sp.get("quests").and_then(|x| x.as_array()) else {
                        continue;
                    };
                    for q in quests {
                        let Some(qid) = q.get("id").and_then(|x| x.as_i64()) else {
                            continue;
                        };
                        if let Some(oa) = q
                            .get("openedAt")
                            .and_then(|x| x.as_i64())
                            .filter(|&t| t >= MIN_VALID_FGO_RELEASE_TS)
                        {
                            opened_at_map.insert(qid, oa);
                        }
                        let orig = q.get("name").and_then(|x| x.as_str()).unwrap_or("");
                        if !orig.is_empty() {
                            let (cn, hit) = translate_for_region(mappings, "quest_names", orig, "cn");
                            out.insert(qid, cn);
                            if !hit {
                                untranslated.insert(qid);
                            }
                        }
                    }
                }
            }
        }
    }
    (out, untranslated, opened_at_map)
}

fn load_items_by_indiv(
    raw_dir: &Path,
    mappings: &HashMap<String, HashMap<String, HashMap<String, String>>>,
) -> HashMap<i64, Vec<String>> {
    let mut out: HashMap<i64, Vec<String>> = HashMap::new();
    if let Ok(Value::Array(arr)) = read_json_file(&raw_dir.join("items.json")) {
        for item in arr {
            let orig = item.get("name").and_then(|x| x.as_str()).unwrap_or("");
            if orig.is_empty() {
                continue;
            }
            let (name_cn, _) = translate_for_region(mappings, "item_names", orig, "cn");
            if let Some(indivs) = item.get("individuality").and_then(|x| x.as_array()) {
                for ind in indivs {
                    let tid = ind
                        .as_i64()
                        .or_else(|| ind.get("id").and_then(|x| x.as_i64()))
                        .unwrap_or(0);
                    if tid > 0 {
                        let list = out.entry(tid).or_default();
                        if !list.contains(&name_cn) {
                            list.push(name_cn.clone());
                        }
                    }
                }
            }
        }
    }
    out
}

fn load_wiki_ccs(raw_dir: &Path) -> HashMap<i64, Value> {
    let mut out = HashMap::new();
    let single = raw_dir.join("wiki.commandCodes.json");
    if let Ok(Value::Array(arr)) = read_json_file(&single) {
        for v in arr {
            if let Some(no) = v.get("collectionNo").and_then(|x| x.as_i64()) {
                out.insert(no, v);
            }
        }
    }
    for (_, p) in collect_shard_files(raw_dir, "wiki.commandCodes.") {
        if let Ok(Value::Array(arr)) = read_json_file(&p) {
            for v in arr {
                if let Some(no) = v.get("collectionNo").and_then(|x| x.as_i64()) {
                    out.insert(no, v);
                }
            }
        }
    }
    out
}

pub(crate) fn ensure_raw_lookup() -> Result<Arc<RawLookupCache>, String> {
    let idx = ensure_index()?;
    if let Some(cached) = lookup_lock().read().unwrap_or_else(|e| e.into_inner()).clone() {
        if cached.data_version == idx.data_version {
            return Ok(cached);
        }
    }

    let root = chaldea_root_dir()?;
    let raw_dir = root.join("raw");

    let mut base_skills = HashMap::new();
    if let Ok(Value::Array(arr)) = read_json_file(&raw_dir.join("baseSkills.json")) {
        for v in arr {
            if let Some(id) = v.get("id").and_then(|x| x.as_i64()) {
                base_skills.insert(id, v);
            }
        }
    }
    let mut base_tds = HashMap::new();
    if let Ok(Value::Array(arr)) = read_json_file(&raw_dir.join("baseTds.json")) {
        for v in arr {
            if let Some(id) = v.get("id").and_then(|x| x.as_i64()) {
                base_tds.insert(id, v);
            }
        }
    }
    let mut base_functions = HashMap::new();
    if let Ok(Value::Array(arr)) = read_json_file(&raw_dir.join("baseFunctions.json")) {
        for v in arr {
            if let Some(id) = v.get("funcId").and_then(|x| x.as_i64()) {
                base_functions.insert(id, v);
            }
        }
    }
    let mappings = load_mappings(&raw_dir);
    let const_data = read_json_file(&raw_dir.join("constData.json")).unwrap_or(Value::Null);
    let class_boards = read_json_file(&raw_dir.join("classBoards.json"))
        .ok()
        .and_then(|v| v.as_array().cloned())
        .unwrap_or_default();
    let grand_graphs = read_json_file(&raw_dir.join("grandGraphs.json"))
        .ok()
        .and_then(|v| v.as_array().cloned())
        .unwrap_or_default();

    let mut wiki_servants = HashMap::new();
    for (_, p) in collect_shard_files(&raw_dir, "wiki.servants.") {
        if let Ok(Value::Array(arr)) = read_json_file(&p) {
            for v in arr {
                if let Some(no) = v.get("collectionNo").and_then(|x| x.as_i64()) {
                    wiki_servants.insert(no, v);
                }
            }
        }
    }
    let mut wiki_ces = HashMap::new();
    for (_, p) in collect_shard_files(&raw_dir, "wiki.craftEssences.") {
        if let Ok(Value::Array(arr)) = read_json_file(&p) {
            for v in arr {
                if let Some(no) = v.get("collectionNo").and_then(|x| x.as_i64()) {
                    wiki_ces.insert(no, v);
                }
            }
        }
    }
    let wiki_ccs = load_wiki_ccs(&raw_dir);
    let items_by_indiv = load_items_by_indiv(&raw_dir, &mappings);

    let battle_point_names = build_battle_point_names(&base_skills, &base_tds, &base_functions, &mappings);
    let (mut quest_names, quest_names_untranslated, quest_opened_at) =
        load_quest_names_from_wars(&raw_dir, &mappings);
    if quest_names.is_empty() {
        for q in &idx.quests {
            let nm = if !q.name_cn.is_empty() {
                q.name_cn.clone()
            } else {
                q.name_jp.clone()
            };
            if !nm.is_empty() {
                quest_names.insert(q.id, nm);
            }
        }
    }
    let quest_release = load_quest_release(&raw_dir);
    let mut servants_by_id: HashMap<i64, (String, String)> = HashMap::with_capacity(idx.servants.len());
    for s in &idx.servants {
        let nm = if !s.name_cn.is_empty() {
            s.name_cn.clone()
        } else {
            s.name_jp.clone()
        };
        if !nm.is_empty() {
            servants_by_id.insert(s.id, (nm, s.class_name.clone()));
        }
    }
    let event_meta = load_event_meta(&raw_dir, &mappings);
    let (skill_priority, td_priority) = load_region_priorities(&raw_dir);

    let mut entity_trait_ids: HashSet<i64> = HashSet::new();
    for s in &idx.servants {
        if s.collection_no > 0 && s.svt_type != "enemyCollectionDetail" {
            for &tid in &s.trait_ids {
                if tid > 0 && tid != 5000 && tid < 100_000 {
                    entity_trait_ids.insert(tid);
                }
            }
        }
    }
    for e in &idx.enemies {
        for &tid in &e.trait_ids {
            if tid > 0 && tid != 5000 && tid < 100_000 {
                entity_trait_ids.insert(tid);
            }
        }
    }

    let mut field_trait_ids: HashSet<i64> = HashSet::new();
    for s in &idx.servants {
        if s.collection_no > 0 && s.svt_type != "enemyCollectionDetail" {
            for &fid in s.field_create_ids.iter().chain(s.field_effect_ids.iter()) {
                if fid > 0 && fid != 5000 && fid < 100_000 {
                    field_trait_ids.insert(fid);
                }
            }
        }
    }

    let arc = Arc::new(RawLookupCache {
        data_version: idx.data_version,
        base_skills,
        base_tds,
        base_functions,
        mappings,
        const_data,
        class_boards,
        grand_graphs,
        wiki_servants,
        wiki_ces,
        wiki_ccs,
        items_by_indiv,
        battle_point_names,
        quest_names,
        quest_names_untranslated,
        quest_opened_at,
        quest_release,
        servants_by_id,
        event_meta,
        skill_priority,
        td_priority,
        entity_trait_ids,
        field_trait_ids,
    });
    *lookup_lock().write().unwrap_or_else(|e| e.into_inner()) = Some(arc.clone());
    Ok(arc)
}

// ============================================================================
// Skill & NP Effect Formatting Helpers
// ============================================================================

fn clean_battle_point_name(raw_cn: &str) -> Option<String> {
    let mut s = raw_cn.trim().to_string();
    // Strip trailing +N / -N numeric deltas (e.g. "满腹槽+2", "满腹槽-2")
    if let Some(pos) = s.rfind(|c| c == '+' || c == '-') {
        let tail = s[pos + 1..].trim();
        if !tail.is_empty() && tail.chars().all(|c| c.is_ascii_digit()) {
            s.truncate(pos);
        }
    }
    for suffix in ["最大", "提升", "增加", "减少", "下降", "アップ", "ダウン", "UP", "DOWN"] {
        if let Some(stripped) = s.strip_suffix(suffix) {
            s = stripped.to_string();
        }
    }
    let trimmed = s.trim();
    if trimmed.is_empty() {
        None
    } else {
        Some(trimmed.to_string())
    }
}

fn build_battle_point_names(
    base_skills: &HashMap<i64, Value>,
    base_tds: &HashMap<i64, Value>,
    base_functions: &HashMap<i64, Value>,
    mappings: &HashMap<String, HashMap<String, HashMap<String, String>>>,
) -> HashMap<i64, String> {
    let mut names: HashMap<i64, String> = HashMap::new();
    let all_objs = base_skills.values().chain(base_tds.values());

    // Pass 1: Direct popup text on addBattlePoint / subBattlePoint (e.g. まんぷくゲージ+2 -> 满腹槽)
    for obj in all_objs.clone() {
        let Some(funcs) = obj.get("functions").and_then(|x| x.as_array()) else {
            continue;
        };
        for f in funcs {
            let Some(fid) = f.get("funcId").and_then(|x| x.as_i64()) else {
                continue;
            };
            let Some(bf) = base_functions.get(&fid) else {
                continue;
            };
            let ft = bf.get("funcType").and_then(|x| x.as_str()).unwrap_or("");
            if !matches!(ft, "addBattlePoint" | "subBattlePoint") {
                continue;
            }
            let Some(bp_id) = f.pointer("/svals/0/BattlePointId").and_then(|x| x.as_i64()) else {
                continue;
            };
            if names.contains_key(&bp_id) {
                continue;
            }
            if let Some(popup) = bf.get("funcPopupText").and_then(|x| x.as_str()) {
                if !popup.is_empty() && popup != "なし" {
                    let (cn, _) = translate_for_region(mappings, "func_popuptext", popup, "cn");
                    if let Some(clean) = clean_battle_point_name(&cn) {
                        names.insert(bp_id, clean);
                    }
                }
            }
        }
    }

    // Pass 2: Sibling displayBuffstring popup in the same skill/NP referencing a BattlePointId (e.g. 御主好感度提升 -> 御主好感度)
    for obj in all_objs {
        let Some(funcs) = obj.get("functions").and_then(|x| x.as_array()) else {
            continue;
        };
        let mut bp_id_found: Option<i64> = None;
        let mut popup_found: Option<String> = None;
        for f in funcs {
            let Some(fid) = f.get("funcId").and_then(|x| x.as_i64()) else {
                continue;
            };
            let Some(bf) = base_functions.get(&fid) else {
                continue;
            };
            let ft = bf.get("funcType").and_then(|x| x.as_str()).unwrap_or("");
            if bp_id_found.is_none() {
                if let Some(id) = f.pointer("/svals/0/BattlePointId").and_then(|x| x.as_i64()) {
                    bp_id_found = Some(id);
                } else if ft == "damageNpBattlePointPhase" {
                    if let Some(id) = f.pointer("/svals/0/Target").and_then(|x| x.as_i64()) {
                        bp_id_found = Some(id);
                    }
                } else if let Some(id) = f
                    .pointer("/svals/0/CheckBattlePointPhaseRange/0/battlePointId")
                    .and_then(|x| x.as_i64())
                {
                    bp_id_found = Some(id);
                }
            }
            if popup_found.is_none() && ft == "displayBuffstring" {
                if let Some(popup) = bf.get("funcPopupText").and_then(|x| x.as_str()) {
                    if !popup.is_empty() && popup != "なし" {
                        let (cn, _) = translate_for_region(mappings, "func_popuptext", popup, "cn");
                        popup_found = clean_battle_point_name(&cn);
                    }
                }
            }
        }
        if let (Some(bp_id), Some(nm)) = (bp_id_found, popup_found) {
            names.entry(bp_id).or_insert(nm);
        }
    }

    names
}

fn class_key_display(raw: &str) -> String {
    match raw {
        "saber" => "Saber",
        "archer" => "Archer",
        "lancer" => "Lancer",
        "rider" => "Rider",
        "caster" => "Caster",
        "assassin" => "Assassin",
        "berserker" => "Berserker",
        "ruler" => "Ruler",
        "avenger" => "Avenger",
        "moonCancer" => "MoonCancer",
        "alterEgo" => "AlterEgo",
        "foreigner" => "Foreigner",
        "pretender" => "Pretender",
        "beast" | "beastUnknown" => "Beast",
        "beastI" | "beastILost" => "Beast I",
        "beastII" => "Beast II",
        "beastIII" | "beastIIIR" | "beastIIIL" => "Beast III",
        "beastIV" => "Beast IV",
        "beastVI" | "beastVIBoss" => "Beast VI",
        "beastVII" => "Beast VII",
        "beastEresh" => "Beast/埃列什基伽勒",
        "unBeastOlgaMarie" => "UnBeast/奥尔加玛丽",
        "uOlgaMarieFlare" => "E-火玛丽",
        "uOlgaMarieAqua" => "E-水玛丽",
        "uOlgaMarieGrand" => "E-宏伟玛丽",
        "uOlgaMarieStellar" => "E-星玛丽",
        "demonGodPillar" => "魔神柱",
        "shielder" => "Shielder",
        other => other,
    }
    .to_string()
}

fn format_class_relation_summary_for_buff(b0: &Value) -> Option<String> {
    let rel = b0.pointer("/script/relationId")?.as_object()?;
    let norm_ow_type = |info: &Value| -> &'static str {
        match info.get("type").and_then(|x| x.as_str()).unwrap_or("") {
            "overwriteMoreThanTarget" => "overwriteMoreThanTarget",
            "overwriteLessThanTarget" => "overwriteLessThanTarget",
            _ => "overwriteForce",
        }
    };
    let fmt_rate_spec = |(rate, rtype): &(i64, &'static str)| -> String {
        let pct = format_percent(*rate, 10.0);
        match *rtype {
            "overwriteMoreThanTarget" => format!("≤{pct}"),
            "overwriteLessThanTarget" => format!("≥{pct}"),
            _ => pct,
        }
    };
    let fmt_spec_list = |specs: &[(i64, &'static str)]| -> String {
        specs.iter().map(fmt_rate_spec).collect::<Vec<_>>().join("/")
    };

    // Preserve ALL distinct `(damageRate, type)` specs per class across multiple `_my_cls` keys
    let mut atk_targets: BTreeMap<String, Vec<(i64, &'static str)>> = BTreeMap::new();
    if let Some(atk_side) = rel.get("atkSide").and_then(|v| v.as_object()) {
        for (_my_cls, targets) in atk_side {
            if let Some(tmap) = targets.as_object() {
                for (tgt_cls, info) in tmap {
                    if let Some(rate) = info.get("damageRate").and_then(|x| x.as_i64()) {
                        let spec = (rate, norm_ow_type(info));
                        let list = atk_targets.entry(tgt_cls.clone()).or_default();
                        if !list.contains(&spec) {
                            list.push(spec);
                        }
                    }
                }
            }
        }
    }
    let mut def_attackers: BTreeMap<String, Vec<(i64, &'static str)>> = BTreeMap::new();
    if let Some(def_side) = rel.get("defSide").and_then(|v| v.as_object()) {
        for (atk_cls, defenders) in def_side {
            if let Some(dmap) = defenders.as_object() {
                for (_my_cls, info) in dmap {
                    if let Some(rate) = info.get("damageRate").and_then(|x| x.as_i64()) {
                        let spec = (rate, norm_ow_type(info));
                        let list = def_attackers.entry(atk_cls.clone()).or_default();
                        if !list.contains(&spec) {
                            list.push(spec);
                        }
                    }
                }
            }
        }
    }
    for v in atk_targets.values_mut() {
        v.sort_unstable();
    }
    for v in def_attackers.values_mut() {
        v.sort_unstable();
    }

    if atk_targets.is_empty() && def_attackers.is_empty() {
        return None;
    }

    // Broad defensive disadvantage neutralization vs full force-neutral:
    // - `overwriteForce` (1000) across all classes: forces exact 100% ("受击等倍(100%)")
    // - `overwriteMoreThanTarget` (1000) or mixed `overwriteMoreThanTarget` + `overwriteForce` (1000) across >3 classes
    //   (e.g. Habetrot Passive 守护妖精 EX, Reines NP 混元一阵): neutralizes defensive class disadvantage ("消除职阶防御不利（受击不利→100%）")
    if atk_targets.is_empty() && def_attackers.len() > 3 {
        let all_force_100 = def_attackers
            .values()
            .all(|v| v.len() == 1 && v[0] == (1000, "overwriteForce"));
        if all_force_100 {
            return Some("受击等倍(100%)".to_string());
        }
        let all_neutralize_disadvantage = def_attackers.values().all(|v| {
            !v.is_empty()
                && v.iter().all(|&(rate, rtype)| {
                    rate == 1000 && matches!(rtype, "overwriteMoreThanTarget" | "overwriteForce")
                })
        });
        if all_neutralize_disadvantage {
            return Some("消除职阶防御不利".to_string());
        }
    }

    // Collect every class across atk & def sides and group ONLY classes sharing identical `(atk_specs, def_specs)`
    // (including `ClassRelationOverwriteType`) so distinct rates/types are NEVER hidden or truncated!
    let mut all_classes: BTreeSet<String> = BTreeSet::new();
    for c in atk_targets.keys() {
        all_classes.insert(c.clone());
    }
    for c in def_attackers.keys() {
        all_classes.insert(c.clone());
    }

    type RelGroupKey = (Vec<(i64, &'static str)>, Vec<(i64, &'static str)>);
    let mut groups: Vec<(RelGroupKey, Vec<String>)> = Vec::new();
    for cls in all_classes {
        let key: RelGroupKey = (
            atk_targets.get(&cls).cloned().unwrap_or_default(),
            def_attackers.get(&cls).cloned().unwrap_or_default(),
        );
        let cname = class_key_display(&cls);
        if let Some((_, list)) = groups.iter_mut().find(|(k, _)| *k == key) {
            if !list.contains(&cname) {
                list.push(cname);
            }
        } else {
            groups.push((key, vec![cname]));
        }
    }

    let parts: Vec<String> = groups
        .into_iter()
        .map(|((atk_specs, def_specs), classes)| {
            let cls_label = if classes.len() <= 4 {
                classes.join("/")
            } else {
                format!("{}等{}职阶", classes[..3].join("/"), classes.len())
            };
            match (atk_specs.is_empty(), def_specs.is_empty()) {
                (false, false) => format!(
                    "对{cls_label} 攻{}·防{}",
                    fmt_spec_list(&atk_specs),
                    fmt_spec_list(&def_specs)
                ),
                (false, true) => format!("对{cls_label} 攻{}", fmt_spec_list(&atk_specs)),
                (true, false) => format!("对{cls_label} 防{}", fmt_spec_list(&def_specs)),
                (true, true) => format!("对{cls_label}"),
            }
        })
        .collect();

    if parts.is_empty() {
        None
    } else {
        Some(parts.join(" / "))
    }
}

#[allow(dead_code)]
fn format_class_relation_summary(bf: &Value) -> Option<String> {
    bf.pointer("/buffs/0").and_then(format_class_relation_summary_for_buff)
}

pub(crate) fn resolve_sval_series(arr: &[Value]) -> Vec<Map<String, Value>> {
    let base = arr.first().and_then(|v| v.as_object()).cloned().unwrap_or_default();
    arr.iter()
        .map(|entry| {
            let mut merged = base.clone();
            if let Some(obj) = entry.as_object() {
                for (k, v) in obj {
                    merged.insert(k.clone(), v.clone());
                }
            }
            merged
        })
        .collect()
}

fn format_percent(raw: i64, divisor: f64) -> String {
    let val = raw as f64 / divisor;
    if (val.fract()).abs() < 1e-6 {
        format!("{}%", val.round() as i64)
    } else {
        let s = format!("{val:.2}");
        format!("{}%", s.trim_end_matches('0').trim_end_matches('.'))
    }
}

fn target_label_cn(target: &str) -> String {
    let lang = current_wiki_lang();
    let (zh_cn, zh_tw, en, ja, ko) = match target {
        "self" | "commandTypeSelfTreasureDevice" => ("自身", "自身", "Self", "自身", "자신"),
        "ptOne" | "ptOneNoSub" | "playerAttackPreselectTargetPtOne" => ("己方单体", "己方單體", "One Ally", "味方単体", "아군 단일"),
        "ptOneHpLowestValue" | "ptOneHpLowestRate" => ("己方HP最低单体", "己方HP最低單體", "Lowest HP Ally", "味方HP最低単体", "아군 HP 최저 단일"),
        "ptOneOther" | "ptAnother" => ("除自身外己方单体", "除自身外己方單體", "One Other Ally", "自身以外の味方単体", "자신 외 아군 단일"),
        "ptSelfBefore" => ("自身前方己方", "自身前方己方", "Ally in Front", "自身より前の味方", "자신 앞 아군"),
        "ptSelfAfter" => ("自身后方己方", "自身後方己方", "Ally Behind", "自身より後の味方", "자신 뒤 아군"),
        "ptSelfAnotherFirst" => ("最前己方", "最前己方", "First Other Ally", "先頭の味方", "맨 앞 아군"),
        "ptSelfAnotherLast" => ("最末己方", "最末己方", "Last Other Ally", "最後尾の味方", "맨 뒤 아군"),
        "ptSelfAnotherRandom" => ("除自身外己方随机", "除自身外己方隨機", "Random Other Ally", "自身以外の味方ランダム", "자신 외 아군 무작위"),
        "ptselectOneSub" | "ptselectSub" => ("己方替补单体", "己方替補單體", "One Sub Ally", "控えの味方単体", "후열 아군 단일"),
        "ptRandom" | "ptOneAnotherRandom" => ("己方随机", "己方隨機", "Random Ally", "味方ランダム", "아군 무작위"),
        "ptAll" => ("己方全体", "己方全體", "All Allies", "味方全体", "아군 전체"),
        "ptFull" => ("己方全体（含后排）", "己方全體（含後排）", "All Allies (incl. Sub)", "味方全体(控え含む)", "아군 전체(후열 포함)"),
        "ptOther" => ("己方其他全体", "己方其他全體", "Other Allies", "自身以外の味方全体", "자신 외 아군 전체"),
        "ptOtherFull" => ("己方其他全体（含后排）", "己方其他全體（含後排）", "Other Allies (incl. Sub)", "自身以外の味方全体(控え含む)", "자신 외 아군 전체(후열 포함)"),
        "ptAllIndiv" => ("己方特定全体", "己方特定全體", "All Matching Allies", "味方特定全体", "아군 특정 전체"),
        "ptFullIndiv" => ("己方特定全体（含后排）", "己方特定全體（含後排）", "Matching Allies (incl. Sub)", "味方特定全体(控え含む)", "아군 특정 전체(후열 포함)"),
        "enemy" | "enemyOneNoTargetNoAction" => ("敌方单体", "敵方單體", "One Enemy", "敵単体", "적 단일"),
        "enemyAnother" => ("除目标外敌方单体", "除目標外敵方單體", "Another Enemy", "対象以外の敵単体", "대상 외 적 단일"),
        "enemyAll" => ("敌方全体", "敵方全體", "All Enemies", "敵全体", "적 전체"),
        "enemyFull" => ("敌方全体（含后排）", "敵方全體（含後排）", "All Enemies (incl. Sub)", "敵全体(控え含む)", "적 전체(후열 포함)"),
        "enemyAllIndiv" => ("敌方特定全体", "敵方特定全體", "All Matching Enemies", "敵特定全体", "적 특정 전체"),
        "enemyFullIndiv" => ("敌方特定全体（含后排）", "敵方特定全體（含後排）", "Matching Enemies (incl. Sub)", "敵特定全体(控え含む)", "적 특정 전체(후열 포함)"),
        "enemyRandom" | "enemyOneAnotherRandom" => ("敌方随机", "敵方隨機", "Random Enemy", "敵ランダム", "적 무작위"),
        "enemyOther" => ("敌方其他全体", "敵方其他全體", "Other Enemies", "対象以外の敵全体", "대상 외 적 전체"),
        "enemyOtherFull" => ("敌方其他全体（含后排）", "敵方其他全體（含後排）", "Other Enemies (incl. Sub)", "対象以外の敵全体(控え含む)", "대상 외 적 전체(후열 포함)"),
        "enemyRange" => ("敌方范围", "敵方範圍", "Enemy Range", "敵範囲", "적 범위"),
        "handCommandcardRandomOne" => ("手牌随机1张", "手牌隨機1張", "1 Random Command Card", "ランダムなコマンドカード1枚", "무작위 커맨드 카드 1장"),
        "ptAndEnemyAll" | "field" | "fieldAll" | "all" => ("敌我全体", "敵我全體", "All Allies & Enemies", "敵味方全体", "적아군 전체"),
        "fieldOther" => ("除自身外敌我全体", "除自身外敵我全體", "All Others on Field", "自身以外の敵味方全体", "자신 외 적아군 전체"),
        "fieldRandom" => ("敌我随机", "敵我隨機", "Random on Field", "敵味方ランダム", "적아군 무작위"),
        "noTarget" => ("场地", "場地", "Field", "フィールド", "필드"),
        _ => return target.to_string(),
    };
    lang.pick(zh_cn, zh_tw, en, ja, ko).to_string()
}

fn format_count_unit(c: i64) -> String {
    match current_wiki_lang() {
        crate::app_lang::AppLang::ZhCn | crate::app_lang::AppLang::ZhTw => format!("{c}次"),
        crate::app_lang::AppLang::EnUs => format!("{c}x"),
        crate::app_lang::AppLang::JaJp => format!("{c}回"),
        crate::app_lang::AppLang::KoKr => format!("{c}회"),
    }
}

fn format_turn_unit(t: i64) -> String {
    match current_wiki_lang() {
        crate::app_lang::AppLang::ZhCn | crate::app_lang::AppLang::ZhTw => format!("{t}回合"),
        crate::app_lang::AppLang::EnUs => format!("{t}T"),
        crate::app_lang::AppLang::JaJp => format!("{t}T"),
        crate::app_lang::AppLang::KoKr => format!("{t}턴"),
    }
}

#[allow(dead_code)]
fn format_duration_hint(sval: &Map<String, Value>) -> Option<String> {
    let count = sval.get("Count").and_then(|x| x.as_i64()).filter(|&c| c > 0);
    let turn = sval.get("Turn").and_then(|x| x.as_i64()).filter(|&t| t > 0);
    let sep = match current_wiki_lang() {
        crate::app_lang::AppLang::EnUs => " · ",
        crate::app_lang::AppLang::JaJp => "・",
        _ => "·",
    };
    match (count, turn) {
        (Some(c), Some(t)) => Some(format!("{}{sep}{}", format_count_unit(c), format_turn_unit(t))),
        (Some(c), None) => Some(format_count_unit(c)),
        (None, Some(t)) => Some(format_turn_unit(t)),
        (None, None) => None,
    }
}

/// Detects when `Count` and/or `Turn` scales across a level or OC series,
/// splitting the scaling component into table cells while keeping the constant component as a badge
/// (e.g. Castoria NP `对肃正防御`: `1次..5次` in cells + `3回合` in badge).
#[allow(dead_code)]
fn split_scaling_duration(series: &[Map<String, Value>]) -> Option<(Vec<String>, Option<String>)> {
    if series.len() < 2 {
        return None;
    }
    let counts: Vec<Option<i64>> = series
        .iter()
        .map(|m| m.get("Count").and_then(|x| x.as_i64()).filter(|&c| c > 0))
        .collect();
    let turns: Vec<Option<i64>> = series
        .iter()
        .map(|m| m.get("Turn").and_then(|x| x.as_i64()).filter(|&t| t > 0))
        .collect();
    let count_varies = counts.windows(2).any(|w| w[0] != w[1]);
    let turn_varies = turns.windows(2).any(|w| w[0] != w[1]);
    if !count_varies && !turn_varies {
        return None;
    }
    if count_varies && !turn_varies && counts.iter().all(|c| c.is_some()) {
        let vals = counts.iter().map(|c| format_count_unit(c.unwrap())).collect();
        let fixed_turn = turns.first().copied().flatten().map(format_turn_unit);
        return Some((vals, fixed_turn));
    }
    if turn_varies && !count_varies && turns.iter().all(|t| t.is_some()) {
        let vals = turns.iter().map(|t| format_turn_unit(t.unwrap())).collect();
        let fixed_count = counts.first().copied().flatten().map(format_count_unit);
        return Some((vals, fixed_count));
    }
    let combined: Vec<String> = series.iter().filter_map(format_duration_hint).collect();
    if combined.len() == series.len() && combined.windows(2).any(|w| w[0] != w[1]) {
        return Some((combined, None));
    }
    None
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
struct TraitRef {
    id: i64,
    negative: bool,
}

fn extract_trait_refs(val: Option<&Value>) -> Vec<TraitRef> {
    let Some(v) = val else {
        return Vec::new();
    };
    let parse_one = |item: &Value| -> Option<TraitRef> {
        if let Some(n) = item.as_i64() {
            if n == 0 {
                return None;
            }
            return Some(TraitRef {
                id: n.abs(),
                negative: n < 0,
            });
        }
        if let Some(id) = item.get("id").and_then(|x| x.as_i64()) {
            if id == 0 {
                return None;
            }
            let neg = item.get("negative").and_then(|x| x.as_bool()).unwrap_or(false) || id < 0;
            return Some(TraitRef {
                id: id.abs(),
                negative: neg,
            });
        }
        None
    };
    match v {
        Value::Array(arr) => arr.iter().filter_map(parse_one).collect(),
        Value::String(s) => s
            .split(|c| c == '/' || c == ',')
            .filter_map(|tok| tok.trim().parse::<i64>().ok())
            .filter(|&n| n != 0)
            .map(|n| TraitRef {
                id: n.abs(),
                negative: n < 0,
            })
            .collect(),
        other => parse_one(other).into_iter().collect(),
    }
}

fn extract_trait_ids(val: Option<&Value>) -> Vec<i64> {
    extract_trait_refs(val).into_iter().map(|t| t.id).collect()
}

/// Parses 2D trait lists in either JSON array-of-arrays (`[[2005, -10000], [2632]]`)
/// OR Atlas string format (`"a/b|c/d"`, mirroring Chaldea `vals.dart:83-106`).
fn extract_trait_2d_refs(val: Option<&Value>) -> Vec<Vec<TraitRef>> {
    let Some(v) = val else {
        return Vec::new();
    };
    match v {
        Value::String(s) => {
            let mut groups = Vec::new();
            for part in s.split('|') {
                let p = part.trim();
                if p.is_empty() {
                    continue;
                }
                let mut inner = Vec::new();
                for tok in p.split('/') {
                    if let Ok(n) = tok.trim().parse::<i64>() {
                        if n != 0 {
                            inner.push(TraitRef {
                                id: n.abs(),
                                negative: n < 0,
                            });
                        }
                    }
                }
                if !inner.is_empty() {
                    groups.push(inner);
                }
            }
            groups
        }
        Value::Array(arr) => {
            if arr.iter().any(|item| item.is_array()) {
                let mut groups = Vec::new();
                for item in arr {
                    let inner = extract_trait_refs(Some(item));
                    if !inner.is_empty() {
                        groups.push(inner);
                    }
                }
                groups
            } else {
                let flat = extract_trait_refs(Some(v));
                if flat.is_empty() {
                    Vec::new()
                } else {
                    vec![flat]
                }
            }
        }
        _ => Vec::new(),
    }
}

/// Collapses verbose class-trait enumerations into concise mobile-friendly labels
/// (e.g. all Extra classes -> "Extra职阶", all 7 standard classes -> "七职阶",
/// Hakuno's all-except-Foreigner -> "除Foreigner外全职阶", all Beast classes -> "Beast职阶").
fn collapse_class_trait_names(
    ids: &[i64],
    lookup: &RawLookupCache,
    skip_generic_buff_traits: bool,
) -> Vec<String> {
    const SEVEN_CLASSES: [i64; 7] = [100, 101, 102, 103, 104, 105, 106];
    const CORE_EXTRA_CLASSES: [(i64, &str); 6] = [
        (108, "Ruler"),
        (109, "AlterEgo"),
        (110, "Avenger"),
        (115, "MoonCancer"),
        (117, "Foreigner"),
        (120, "Pretender"),
    ];
    const BEAST_FAMILY_CLASSES: [i64; 16] = [
        111, 113, 114, 116, 118, 119, 121, 122, 123, 124, 125, 126, 129, 135, 136, 137,
    ];

    let id_set: HashSet<i64> = ids.iter().copied().collect();
    let has_all_seven = SEVEN_CLASSES.iter().all(|id| id_set.contains(id));
    let missing_core_extra: Vec<&str> = CORE_EXTRA_CLASSES
        .iter()
        .filter(|(id, _)| !id_set.contains(id))
        .map(|(_, nm)| *nm)
        .collect();
    let core_extra_present = CORE_EXTRA_CLASSES.len() - missing_core_extra.len();
    let beast_count = BEAST_FAMILY_CLASSES
        .iter()
        .filter(|id| id_set.contains(id))
        .count();

    let collapse_all_classes = has_all_seven && core_extra_present >= 5;
    let collapse_extra = !collapse_all_classes && core_extra_present >= 5;
    let collapse_seven = !collapse_all_classes && has_all_seven;
    let collapse_beast = !collapse_all_classes && !collapse_extra && beast_count >= 6;

    let mut out: Vec<String> = Vec::new();
    let mut emitted_all = false;
    let mut emitted_seven = false;
    let mut emitted_extra = false;
    let mut emitted_beast = false;

    for &tid in ids {
        if tid >= 90_000_000 {
            continue;
        }
        if skip_generic_buff_traits && matches!(tid, 3004 | 3005 | 3006 | 3007) {
            continue;
        }
        if collapse_all_classes && (100..=137).contains(&tid) {
            if !emitted_all {
                emitted_all = true;
                let lbl = if missing_core_extra.is_empty() {
                    "全职阶".to_string()
                } else {
                    format!("除{}外全职阶", missing_core_extra.join("/"))
                };
                if !out.contains(&lbl) {
                    out.push(lbl);
                }
            }
            continue;
        }
        if collapse_seven && (100..=106).contains(&tid) {
            if !emitted_seven {
                emitted_seven = true;
                let lbl = "七职阶".to_string();
                if !out.contains(&lbl) {
                    out.push(lbl);
                }
            }
            continue;
        }
        if collapse_extra && (107..=137).contains(&tid) {
            if !emitted_extra {
                emitted_extra = true;
                let lbl = if missing_core_extra.is_empty() {
                    "Extra职阶".to_string()
                } else {
                    format!("Extra职阶(除{})", missing_core_extra.join("/"))
                };
                if !out.contains(&lbl) {
                    out.push(lbl);
                }
            }
            continue;
        }
        if collapse_beast && BEAST_FAMILY_CLASSES.contains(&tid) {
            if !emitted_beast {
                emitted_beast = true;
                let lbl = "Beast职阶".to_string();
                if !out.contains(&lbl) {
                    out.push(lbl);
                }
            }
            continue;
        }
        if let Some(nm) = resolve_card_or_trait_name_cn(lookup, tid) {
            if !out.contains(&nm) {
                out.push(nm);
            }
        }
    }
    out
}

/// Formats 2D OR-of-AND trait groups as `(A·B) / (C·D)` (or `A·B` for a single group).
fn format_trait_2d_groups(
    groups: &[Vec<TraitRef>],
    lookup: &RawLookupCache,
    skip_generic_buff_traits: bool,
) -> Option<String> {
    let mut rendered_groups: Vec<String> = Vec::new();
    for g in groups {
        let pos_ids: Vec<i64> = g.iter().filter(|tr| !tr.negative).map(|tr| tr.id).collect();
        let neg_ids: Vec<i64> = g.iter().filter(|tr| tr.negative).map(|tr| tr.id).collect();
        let mut names: Vec<String> = collapse_class_trait_names(&pos_ids, lookup, skip_generic_buff_traits);
        for nm in collapse_class_trait_names(&neg_ids, lookup, skip_generic_buff_traits) {
            let disp = format!("非{nm}");
            if !names.contains(&disp) {
                names.push(disp);
            }
        }
        if !names.is_empty() {
            if groups.len() > 1 && names.len() > 1 {
                rendered_groups.push(format!("({})", names.join("·")));
            } else {
                rendered_groups.push(names.join("·"));
            }
        }
    }
    if rendered_groups.is_empty() {
        None
    } else {
        Some(rendered_groups.join(" / "))
    }
}

/// Shifts every ASCII integer embedded inside a range token (e.g. `"1<="` with delta +1 -> `"2<="`).
fn shift_range_token(tok: &str, delta: i64) -> String {
    let mut out = String::with_capacity(tok.len());
    let mut chars = tok.chars().peekable();
    while let Some(c) = chars.next() {
        if c.is_ascii_digit() {
            let mut num_s = String::new();
            num_s.push(c);
            while let Some(&nc) = chars.peek() {
                if nc.is_ascii_digit() {
                    num_s.push(chars.next().unwrap());
                } else {
                    break;
                }
            }
            if let Ok(n) = num_s.parse::<i64>() {
                out.push_str(&(n + delta).to_string());
            } else {
                out.push_str(&num_s);
            }
        } else {
            out.push(c);
        }
    }
    out
}

/// Replaces every ASCII integer in a comparison expression (e.g. `">=200"`) with formatted percentages.
fn format_cond_value_percent(raw: &str, base: i64) -> String {
    let mut out = String::with_capacity(raw.len() + 4);
    let mut chars = raw.chars().peekable();
    while let Some(c) = chars.next() {
        if c.is_ascii_digit() {
            let mut num_s = String::new();
            num_s.push(c);
            while let Some(&nc) = chars.peek() {
                if nc.is_ascii_digit() {
                    num_s.push(chars.next().unwrap());
                } else {
                    break;
                }
            }
            if let Ok(n) = num_s.parse::<i64>() {
                out.push_str(&format_percent(n, base as f64));
            } else {
                out.push_str(&num_s);
            }
        } else {
            out.push(c);
        }
    }
    out
}

fn resolve_card_or_trait_name_cn(lookup: &RawLookupCache, tid: i64) -> Option<String> {
    let lang = current_wiki_lang();
    match tid {
        4001 => Some("Arts".to_string()),
        4002 => Some("Buster".to_string()),
        4003 => Some("Quick".to_string()),
        4004 => Some("Extra".to_string()),
        4007 => Some(lang.pick("宝具", "寶具", "NP", "宝具", "보구").to_string()),
        4008 => Some(lang.pick("普攻", "普攻", "Normal Attack", "通常攻撃", "일반 공격").to_string()),
        4100 => Some(lang.pick("暴击", "暴擊", "Critical", "クリティカル", "크리티컬").to_string()),
        _ => resolve_trait_name_cn(lookup, tid),
    }
}

fn format_trait_refs_clause(
    refs: &[TraitRef],
    lookup: &RawLookupCache,
    label: &str,
    pos_prefix: &str,
    neg_prefix: &str,
    neg_suffix: &str,
    use_and: bool,
    skip_generic_buff_traits: bool,
    skip_if_in_label: bool,
) -> Option<String> {
    let low_label = label.to_ascii_lowercase();
    let pos_ids: Vec<i64> = refs.iter().filter(|tr| !tr.negative).map(|tr| tr.id).collect();
    let neg_ids: Vec<i64> = refs.iter().filter(|tr| tr.negative).map(|tr| tr.id).collect();
    let pos_names: Vec<String> = collapse_class_trait_names(&pos_ids, lookup, skip_generic_buff_traits)
        .into_iter()
        .filter(|name| {
            if !skip_if_in_label {
                return true;
            }
            let low_nm = name.to_ascii_lowercase();
            let already = low_label.contains(&low_nm)
                || (name == "普攻" && (label.contains("普通攻击") || label.contains("指令卡")))
                || (name == "Extra职阶"
                    && (low_label.contains("extra") || label.contains("额外职阶") || label.contains("エクストラ")))
                || (name == "七职阶"
                    && (label.contains("七骑士") || label.contains("七职阶")))
                || (name == "Beast职阶"
                    && (low_label.contains("beast") || label.contains("ビースト")));
            !already
        })
        .collect();
    let neg_names = collapse_class_trait_names(&neg_ids, lookup, skip_generic_buff_traits);
    let sep = if use_and { "·" } else { "/" };
    match (pos_names.is_empty(), neg_names.is_empty()) {
        (true, true) => None,
        (false, true) => Some(format!("{pos_prefix}〔{}〕", pos_names.join(sep))),
        (true, false) => Some(format!("{neg_prefix}〔{}〕{neg_suffix}", neg_names.join("/"))),
        (false, false) => Some(format!(
            "{pos_prefix}〔{}〕且非〔{}〕",
            pos_names.join(sep),
            neg_names.join("/")
        )),
    }
}

fn resolve_trait_name_cn(lookup: &RawLookupCache, trait_id: i64) -> Option<String> {
    let lang = current_wiki_lang();
    if trait_id == 5000 {
        return Some(
            lang.pick("在场角色", "在場角色", "Active on Field", "場にいるサーヴァント", "전장 캐릭터")
                .to_string(),
        );
    }
    let key = trait_id.to_string();
    let langs = lookup
        .mappings
        .get("trait")
        .and_then(|m| m.get(&key))
        .or_else(|| lookup.mappings.get("event_trait").and_then(|m| m.get(&key)))
        .or_else(|| lookup.mappings.get("field_trait").and_then(|m| m.get(&key)))?;
    let order: &[&str] = match lang {
        crate::app_lang::AppLang::ZhCn => &["CN", "TW", "JP", "NA"],
        crate::app_lang::AppLang::ZhTw => &["TW", "CN", "JP", "NA"],
        crate::app_lang::AppLang::EnUs => &["NA", "EN", "JP", "CN"],
        crate::app_lang::AppLang::JaJp => &["JP", "NA", "CN"],
        crate::app_lang::AppLang::KoKr => &["KR", "NA", "JP", "CN"],
    };
    let raw = order
        .iter()
        .find_map(|k| langs.get(*k).map(|s| s.trim()).filter(|s| !s.is_empty()))?;
    if raw == "canBeInBattle" {
        return Some(
            lang.pick("在场角色", "在場角色", "Active on Field", "場にいるサーヴァント", "전장 캐릭터")
                .to_string(),
        );
    }
    // Strip redundant taxonomy prefix like "性别:男性" -> "男性", "阵营:恶" -> "恶", "场地:水边" -> "水边", "buff毒" -> "毒"
    let cleaned = raw
        .strip_prefix("性别:")
        .or_else(|| raw.strip_prefix("性別:"))
        .or_else(|| raw.strip_prefix("阵营:"))
        .or_else(|| raw.strip_prefix("副属性:"))
        .or_else(|| raw.strip_prefix("属性:"))
        .or_else(|| raw.strip_prefix("职阶:"))
        .or_else(|| raw.strip_prefix("场地:"))
        .or_else(|| raw.strip_prefix("場地:"))
        .or_else(|| raw.strip_prefix("gender:"))
        .or_else(|| raw.strip_prefix("attribute:"))
        .or_else(|| raw.strip_prefix("alignment:"))
        .or_else(|| raw.strip_prefix("field:"))
        .or_else(|| raw.strip_prefix("buff"))
        .unwrap_or(raw)
        .trim();
    if cleaned.is_empty() {
        None
    } else {
        Some(cleaned.to_string())
    }
}

fn format_range_token(raw: &str, prefix: &str, as_permille_pct: bool) -> Option<String> {
    let s = raw.trim();
    if s.is_empty() {
        return None;
    }
    let fmt_num = |num_str: &str| -> String {
        if as_permille_pct {
            if let Ok(v) = num_str.parse::<i64>() {
                return format_percent(v, 10.0);
            }
        }
        num_str.to_string()
    };
    if let Some(n) = s.strip_suffix("<=") {
        return Some(format!("{prefix}≥{}", fmt_num(n)));
    }
    if let Some(n) = s.strip_suffix('<') {
        return Some(format!("{prefix}>{}", fmt_num(n)));
    }
    if let Some(n) = s.strip_prefix("<=") {
        return Some(format!("{prefix}≤{}", fmt_num(n)));
    }
    if let Some(n) = s.strip_prefix('<') {
        return Some(format!("{prefix}<{}", fmt_num(n)));
    }
    if let Some(n) = s.strip_prefix(">=") {
        return Some(format!("{prefix}≥{}", fmt_num(n)));
    }
    if let Some(n) = s.strip_prefix('>') {
        return Some(format!("{prefix}>{}", fmt_num(n)));
    }
    Some(format!("{prefix}{}", fmt_num(s)))
}

fn format_range_bounds(tokens: &[&str], prefix: &str, as_permille_pct: bool) -> Option<String> {
    let clean: Vec<&str> = tokens.iter().map(|s| s.trim()).filter(|s| !s.is_empty()).collect();
    if clean.is_empty() {
        return None;
    }
    let fmt_num = |num_str: &str| -> String {
        if as_permille_pct {
            if let Ok(v) = num_str.parse::<i64>() {
                return format_percent(v, 10.0);
            }
        }
        num_str.to_string()
    };
    if clean.len() >= 2 {
        // Common Atlas pair: ["2<=", "<=4"] -> prefix 2~4 (or prefix 2 if a==b)
        let mut lower: Option<(&str, bool)> = None; // (num, inclusive)
        let mut upper: Option<(&str, bool)> = None;
        for &tok in &clean {
            if let Some(n) = tok.strip_suffix("<=") {
                lower = Some((n, true));
            } else if let Some(n) = tok.strip_suffix('<') {
                lower = Some((n, false));
            } else if let Some(n) = tok.strip_prefix(">=") {
                lower = Some((n, true));
            } else if let Some(n) = tok.strip_prefix('>') {
                lower = Some((n, false));
            } else if let Some(n) = tok.strip_prefix("<=") {
                upper = Some((n, true));
            } else if let Some(n) = tok.strip_prefix('<') {
                upper = Some((n, false));
            }
        }
        if let (Some((lo, lo_inc)), Some((hi, hi_inc))) = (lower, upper) {
            if lo == hi && lo_inc && hi_inc {
                return Some(format!("{prefix}{}", fmt_num(lo)));
            }
            let lo_s = fmt_num(lo);
            let hi_s = fmt_num(hi);
            return Some(format!("{prefix}{lo_s}~{hi_s}"));
        }
        let parts: Vec<String> = clean
            .iter()
            .filter_map(|t| format_range_token(t, prefix, as_permille_pct))
            .collect();
        if !parts.is_empty() {
            return Some(parts.join("且"));
        }
    }
    format_range_token(clean[0], prefix, as_permille_pct)
}

fn extract_state_modifiers(s0: Option<&Map<String, Value>>) -> Vec<String> {
    let mut mods: Vec<String> = Vec::new();
    let Some(sv) = s0 else {
        return mods;
    };
    if sv.get("UnSubState").and_then(|x| x.as_i64()) == Some(1) {
        mods.push("不可解除".to_string());
    }
    if sv.get("ForceSubState").and_then(|x| x.as_i64()) == Some(1) {
        mods.push("强制解除".to_string());
    }
    if sv.get("ForceAddState").and_then(|x| x.as_i64()) == Some(1) {
        mods.push("强制赋予".to_string());
    }
    if let Some(lim) = sv.get("SameBuffLimitNum").and_then(|x| x.as_i64()).filter(|&n| n > 0) {
        mods.push(format!("最大叠层{lim}层"));
    }
    if sv.get("OnField").and_then(|x| x.as_i64()) == Some(1)
        || sv
            .get("SameIndivBuffActorOnField")
            .and_then(|x| x.as_i64())
            .is_some_and(|v| v > 0)
    {
        mods.push("自身在场期间".to_string());
    }
    if sv.get("MultipleGainStar").and_then(|x| x.as_i64()) == Some(1) {
        mods.push("暴击星翻倍".to_string());
    }
    if let Some(sup) = sv.get("ApplySupportSvt").and_then(|x| x.as_i64()) {
        if sup == 1 {
            mods.push("助战从者适用".to_string());
        } else if sup == 0 {
            mods.push("不含助战从者".to_string());
        }
    }
    if sv.get("CheckDead").and_then(|x| x.as_i64()) == Some(1) {
        mods.push("含战斗不能对象".to_string());
    }
    if sv.get("EvenIfWinDie").and_then(|x| x.as_i64()) == Some(1) {
        mods.push("胜利阵亡也触发".to_string());
    }
    if sv.get("RemoveFieldBuffActorDeath").and_then(|x| x.as_i64()) == Some(1) {
        mods.push("退场时解除场地效果".to_string());
    }
    if sv.get("UnSubStateWhileLinkedToOthers").and_then(|x| x.as_i64()) == Some(1) {
        mods.push("联动时不可解除".to_string());
    }
    if sv
        .get("IgnoreResistance")
        .is_some_and(|v| !v.is_null() && v.as_i64() != Some(0) && v.as_bool() != Some(false))
    {
        mods.push("无视耐性".to_string());
    }
    mods
}

fn buff_type_from_id(id: i64) -> Option<&'static str> {
    match id {
        1 => Some("upCommandatk"),
        2 => Some("upStarweight"),
        3 => Some("upCriticalpoint"),
        4 => Some("downCriticalpoint"),
        5 => Some("regainNp"),
        6 => Some("regainStar"),
        7 => Some("regainHp"),
        8 => Some("reduceHp"),
        9 => Some("upAtk"),
        10 => Some("downAtk"),
        11 => Some("upDamage"),
        12 => Some("downDamage"),
        13 => Some("addDamage"),
        14 => Some("subDamage"),
        15 => Some("upNpdamage"),
        16 => Some("downNpdamage"),
        17 => Some("upDropnp"),
        18 => Some("upCriticaldamage"),
        19 => Some("downCriticaldamage"),
        20 => Some("upSelfdamage"),
        21 => Some("downSelfdamage"),
        22 => Some("addSelfdamage"),
        23 => Some("subSelfdamage"),
        24 => Some("avoidance"),
        25 => Some("breakAvoidance"),
        26 => Some("invincible"),
        27 => Some("upGrantstate"),
        28 => Some("downGrantstate"),
        29 => Some("upTolerance"),
        30 => Some("downTolerance"),
        31 => Some("avoidState"),
        32 => Some("donotAct"),
        33 => Some("donotSkill"),
        34 => Some("donotNoble"),
        35 => Some("donotRecovery"),
        36 => Some("disableGender"),
        37 => Some("guts"),
        38 => Some("upHate"),
        40 => Some("addIndividuality"),
        41 => Some("subIndividuality"),
        42 => Some("upDefence"),
        43 => Some("downDefence"),
        50 => Some("upCommandstar"),
        51 => Some("upCommandnp"),
        52 => Some("upCommandall"),
        60 => Some("downCommandall"),
        61 => Some("downStarweight"),
        62 => Some("reduceNp"),
        63 => Some("downDropnp"),
        64 => Some("upGainHp"),
        65 => Some("downGainHp"),
        66 => Some("downCommandatk"),
        67 => Some("downCommandstar"),
        68 => Some("downCommandnp"),
        70 => Some("upCriticalrate"),
        71 => Some("downCriticalrate"),
        72 => Some("pierceInvincible"),
        73 => Some("avoidInstantdeath"),
        74 => Some("upResistInstantdeath"),
        75 => Some("upNonresistInstantdeath"),
        76 => Some("delayFunction"),
        77 => Some("regainNpUsedNoble"),
        78 => Some("deadFunction"),
        79 => Some("upMaxhp"),
        80 => Some("downMaxhp"),
        81 => Some("addMaxhp"),
        82 => Some("subMaxhp"),
        83 => Some("battlestartFunction"),
        84 => Some("wavestartFunction"),
        85 => Some("selfturnendFunction"),
        86 => Some("damageFunction"),
        87 => Some("upGivegainHp"),
        88 => Some("downGivegainHp"),
        89 => Some("commandattackAfterFunction"),
        90 => Some("deadattackFunction"),
        91 => Some("upSpecialdefence"),
        92 => Some("downSpecialdefence"),
        93 => Some("upDamagedropnp"),
        94 => Some("downDamagedropnp"),
        95 => Some("entryFunction"),
        96 => Some("upChagetd"),
        97 => Some("reflectionFunction"),
        98 => Some("upGrantSubstate"),
        99 => Some("downGrantSubstate"),
        100 => Some("upToleranceSubstate"),
        101 => Some("downToleranceSubstate"),
        102 => Some("upGrantInstantdeath"),
        103 => Some("downGrantInstantdeath"),
        104 => Some("gutsRatio"),
        105 => Some("upDefencecommandall"),
        106 => Some("downDefencecommandall"),
        107 => Some("overwriteBattleclass"),
        108 => Some("overwriteClassrelatioAtk"),
        109 => Some("overwriteClassrelatioDef"),
        110 => Some("upDamageIndividuality"),
        111 => Some("downDamageIndividuality"),
        112 => Some("upDamageIndividualityActiveonly"),
        113 => Some("downDamageIndividualityActiveonly"),
        114 => Some("upNpturnval"),
        115 => Some("downNpturnval"),
        116 => Some("multiattack"),
        117 => Some("upGiveNp"),
        118 => Some("downGiveNp"),
        119 => Some("upResistanceDelayNpturn"),
        120 => Some("downResistanceDelayNpturn"),
        121 => Some("pierceDefence"),
        122 => Some("upGutsHp"),
        123 => Some("downGutsHp"),
        124 => Some("upFuncgainNp"),
        125 => Some("downFuncgainNp"),
        126 => Some("upFuncHpReduce"),
        127 => Some("downFuncHpReduce"),
        128 => Some("upDefenceCommanddamage"),
        129 => Some("downDefenceCommanddamage"),
        130 => Some("npattackPrevBuff"),
        131 => Some("fixCommandcard"),
        132 => Some("donotGainnp"),
        133 => Some("fieldIndividuality"),
        134 => Some("donotActCommandtype"),
        135 => Some("upDamageEventPoint"),
        136 => Some("upDamageSpecial"),
        137 => Some("attackAfterFunction"),
        138 => Some("commandcodeattackBeforeFunction"),
        139 => Some("donotNobleCondMismatch"),
        140 => Some("donotSelectCommandcard"),
        141 => Some("donotReplace"),
        142 => Some("shortenUserEquipSkill"),
        143 => Some("tdTypeChange"),
        144 => Some("overwriteClassRelation"),
        145 => Some("tdTypeChangeArts"),
        146 => Some("tdTypeChangeBuster"),
        147 => Some("tdTypeChangeQuick"),
        148 => Some("commandattackBeforeFunction"),
        149 => Some("gutsFunction"),
        150 => Some("upCriticalRateDamageTaken"),
        151 => Some("downCriticalRateDamageTaken"),
        152 => Some("upCriticalStarDamageTaken"),
        153 => Some("downCriticalStarDamageTaken"),
        154 => Some("skillRankUp"),
        155 => Some("avoidanceIndividuality"),
        156 => Some("changeCommandCardType"),
        157 => Some("specialInvincible"),
        158 => Some("preventDeathByDamage"),
        159 => Some("commandcodeattackAfterFunction"),
        160 => Some("attackBeforeFunction"),
        161 => Some("donotSkillSelect"),
        162 => Some("buffRate"),
        163 => Some("invisibleBattleChara"),
        165 => Some("counterFunction"),
        166 => Some("notTargetSkill"),
        167 => Some("hpReduceToRegain"),
        168 => Some("selfturnstartFunction"),
        169 => Some("overwriteDeadType"),
        170 => Some("upActionCount"),
        171 => Some("downActionCount"),
        172 => Some("shiftGuts"),
        173 => Some("shiftGutsRatio"),
        174 => Some("masterSkillValueUp"),
        175 => Some("buffConvert"),
        176 => Some("subFieldIndividuality"),
        177 => Some("commandcodeattackBeforeFunctionMainOnly"),
        178 => Some("commandcodeattackAfterFunctionMainOnly"),
        179 => Some("commandattackBeforeFunctionMainOnly"),
        180 => Some("commandattackAfterFunctionMainOnly"),
        181 => Some("attackBeforeFunctionMainOnly"),
        182 => Some("attackAfterFunctionMainOnly"),
        185 => Some("skillAfterFunction"),
        186 => Some("treasureDeviceAfterFunction"),
        187 => Some("skillAfterFunctionMainOnly"),
        188 => Some("treasureDeviceAfterFunctionMainOnly"),
        190 => Some("overwriteSubattribute"),
        192 => Some("avoidFunctionExecuteSelf"),
        193 => Some("pierceSubdamage"),
        194 => Some("continueFunction"),
        195 => Some("addSpecialdamage"),
        196 => Some("subSpecialdamage"),
        197 => Some("addFuncHpReduce"),
        198 => Some("subFuncHpReduce"),
        199 => Some("changeBgm"),
        200 => Some("confirmCommandFunction"),
        201 => Some("skillBeforeFunction"),
        202 => Some("skillTargetedBeforeFunction"),
        203 => Some("fieldIndividualityChangedFunction"),
        204 => Some("treasureDeviceBeforeFunction"),
        205 => Some("stepInAfterFunction"),
        206 => Some("shortenSkillAfterUseSkill"),
        207 => Some("pierceSpecialInvincible"),
        208 => Some("functionedFunction"),
        209 => Some("donotActCommandcard"),
        210 => Some("upNpdamageIndividualitySum"),
        211 => Some("comboStartFunction"),
        212 => Some("comboEndFunction"),
        213 => Some("overwriteSvtCardType"),
        214 => Some("upDefenceDamage"),
        215 => Some("downDefenceDamage"),
        216 => Some("upDefenceCriticaldamage"),
        217 => Some("downDefenceCriticaldamage"),
        218 => Some("upDefenceNpdamage"),
        219 => Some("downDefenceNpdamage"),
        220 => Some("upDefenceCommandnp"),
        221 => Some("downCommandnp"),
        222 => Some("downDefenceCommandnp"),
        223 => Some("upDefenceCommandstar"),
        224 => Some("downCommandstar"),
        225 => Some("downDefenceCommandstar"),
        226 => Some("wavestartAnimationBeforeFunction"),
        227 => Some("subFixedSelfdamage"),
        228 => Some("overwriteFixedDefenceDamage"),
        229 => Some("extendActionCount"),
        230 => Some("gutsBeforeFunction"),
        231 => Some("overwriteBuffUseRate"),
        232 => Some("upBuffUseRate"),
        233 => Some("downBuffUseRate"),
        234 => Some("reactiveDamageGainHp"),
        235 => Some("upHateToGrantedOpponent"),
        236 => Some("upBaseHp"),
        237 => Some("addBaseHp"),
        238 => Some("substituteInstantDeath"),
        239 => Some("substituteAddState"),
        240 => Some("otherTreasureDevicePreBeforeFunction"),
        241 => Some("attackPhaseStartFunction"),
        242 => Some("treasureDevicePostAfterFunction"),
        243 => Some("multiDeadFunction"),
        244 => Some("multiGutsFunction"),
        245 => Some("multiGutsBeforeFunction"),
        246 => Some("limitMaxNp"),
        247 => Some("limitMinNp"),
        248 => Some("lastSelfturnprogressFunction"),
        249 => Some("addMaxBattlePoint"),
        250 => Some("subMaxBattlePoint"),
        251 => Some("selfturnprogressFunction"),
        10001 => Some("toFieldChangeField"),
        10002 => Some("toFieldAvoidBuff"),
        10003 => Some("toFieldSubIndividualityField"),
        200001 => Some("classboardCommandSpellAfterFunction"),
        _ => None,
    }
}

fn buff_type_percent_base(bt: &str) -> Option<i64> {
    if matches!(bt, "regainNp" | "lossNp" | "reduceNp" | "limitMaxNp" | "limitMinNp") {
        return Some(100);
    }
    if is_non_numeric_state_buff(bt)
        || matches!(
            bt,
            "regainStar"
                | "reduceStar"
                | "addStar"
                | "addDamage"
                | "subDamage"
                | "subSelfdamage"
                | "addSelfdamage"
                | "subFixedSelfdamage"
                | "addSpecialdamage"
                | "subSpecialdamage"
                | "addFuncHpReduce"
                | "subFuncHpReduce"
                | "regainHp"
                | "reduceHp"
                | "addMaxhp"
                | "subMaxhp"
                | "addBaseHp"
                | "guts"
                | "shiftGuts"
                | "upGutsHp"
                | "downGutsHp"
                | "poison"
                | "burn"
                | "curse"
                | "upChagetd"
                | "shortenSkillAfterUseSkill"
                | "shortenUserEquipSkill"
                | "upNpturnval"
                | "downNpturnval"
                | "upActionCount"
                | "downActionCount"
                | "extendActionCount"
                | "skillRankUp"
                | "multiattack"
                | "overwriteFixedDefenceDamage"
                | "addMaxBattlePoint"
                | "subMaxBattlePoint"
                | "changeCommandCardType"
                | "overwriteSvtCardType"
                | "substituteInstantDeath"
        )
        || bt.contains("BattlePoint")
    {
        return None;
    }
    if bt.is_empty() {
        None
    } else {
        Some(10)
    }
}

fn buff_type_label_cn(bt: &str) -> String {
    let lang = current_wiki_lang();
    let (zh_cn, zh_tw, en, ja, ko) = match bt {
        "upAtk" => ("攻击力提升", "攻擊力提升", "ATK Up", "攻撃力アップ", "공격력 증가"),
        "downAtk" => ("攻击力下降", "攻擊力下降", "ATK Down", "攻撃力ダウン", "공격력 감소"),
        "upDefence" => ("防御力提升", "防禦力提升", "DEF Up", "防御力アップ", "방어력 증가"),
        "downDefence" => ("防御力下降", "防禦力下降", "DEF Down", "防御力ダウン", "방어력 감소"),
        "upDamage" => ("威力提升", "威力提升", "Damage Up", "ダメージアップ", "위력 증가"),
        "downDamage" => ("威力下降", "威力下降", "Damage Down", "ダメージダウン", "위력 감소"),
        "addDamage" => ("伤害附加", "傷害附加", "Damage Plus", "ダメージプラス", "대미지 플러스"),
        "subDamage" => ("伤害减少", "傷害減少", "Damage Minus", "ダメージマイナス", "대미지 마이너스"),
        "subSelfdamage" | "subFixedSelfdamage" => ("被伤害减免", "被傷害減免", "Damage Cut", "被ダメージカット", "피해 컷"),
        "addSelfdamage" => ("被伤害增加", "被傷害增加", "Damage Taken Up", "被ダメージプラス", "받는 피해 증가"),
        "upCriticaldamage" => ("暴击威力提升", "暴擊威力提升", "Crit Damage Up", "クリティカル威力アップ", "크리티컬 위력 증가"),
        "downCriticaldamage" => ("暴击威力下降", "暴擊威力下降", "Crit Damage Down", "クリティカル威力ダウン", "크리티컬 위력 감소"),
        "upDefenceCriticaldamage" => ("暴击防御提升", "暴擊防禦提升", "Crit Damage Resist Up", "クリティカル防御アップ", "크리티컬 방어 증가"),
        "downDefenceCriticaldamage" => ("暴击防御下降", "暴擊防禦下降", "Crit Damage Resist Down", "クリティカル防御ダウン", "크리티컬 방어 감소"),
        "upNpdamage" | "upNpdamageIndividualitySum" => ("宝具威力提升", "寶具威力提升", "NP Damage Up", "宝具威力アップ", "보구 위력 증가"),
        "downNpdamage" => ("宝具威力下降", "寶具威力下降", "NP Damage Down", "宝具威力ダウン", "보구 위력 감소"),
        "upDefenceNpdamage" => ("宝具防御提升", "寶具防禦提升", "NP Damage Resist Up", "宝具防御アップ", "보구 방어 증가"),
        "downDefenceNpdamage" => ("宝具防御下降", "寶具防禦下降", "NP Damage Resist Down", "宝具防御ダウン", "보구 방어 감소"),
        "upCommandall" => ("指令卡性能提升", "指令卡性能提升", "Card Effectiveness Up", "カード性能アップ", "커맨드 카드 성능 증가"),
        "downCommandall" => ("指令卡性能下降", "指令卡性能下降", "Card Effectiveness Down", "カード性能ダウン", "커맨드 카드 성능 감소"),
        "upCommandatk" => ("指令卡威力提升", "指令卡威力提升", "Card Damage Up", "カード威力アップ", "커맨드 카드 위력 증가"),
        "downCommandatk" => ("指令卡威力下降", "指令卡威力下降", "Card Damage Down", "カード威力ダウン", "커맨드 카드 위력 감소"),
        "upCommandnp" => ("指令卡NP获取提升", "指令卡NP獲取提升", "Card NP Gain Up", "カードNP獲得量アップ", "커맨드 카드 NP 획득량 증가"),
        "downCommandnp" => ("指令卡NP获取下降", "指令卡NP獲取下降", "Card NP Gain Down", "カードNP獲得量ダウン", "커맨드 카드 NP 획득량 감소"),
        "upCommandstar" => ("指令卡暴击星掉落提升", "指令卡暴擊星掉落提升", "Card Star Gen Up", "カードスター発生率アップ", "커맨드 카드 스타 발생률 증가"),
        "downCommandstar" => ("指令卡暴击星掉落下降", "指令卡暴擊星掉落下降", "Card Star Gen Down", "カードスター発生率ダウン", "커맨드 카드 스타 발생률 감소"),
        "upStarweight" => ("暴击星集中度提升", "暴擊星集中度提升", "Star Gather Rate Up", "スター集中度アップ", "스타 집중도 증가"),
        "downStarweight" => ("暴击星集中度下降", "暴擊星集中度下降", "Star Gather Rate Down", "スター集中度ダウン", "스타 집중도 감소"),
        "upCriticalpoint" => ("暴击星掉落率提升", "暴擊星掉落率提升", "Star Drop Rate Up", "スター発生率アップ", "스타 발생률 증가"),
        "downCriticalpoint" => ("暴击星掉落率下降", "暴擊星掉落率下降", "Star Drop Rate Down", "スター発生率ダウン", "스타 발생률 감소"),
        "upCriticalrate" => ("暴击发生率提升", "暴擊發生率提升", "Crit Rate Up", "クリティカル発生率アップ", "크리티컬 발생률 증가"),
        "downCriticalrate" => ("暴击发生率下降", "暴擊發生率下降", "Crit Rate Down", "クリティカル発生率ダウン", "크리티컬 발생률 감소"),
        "upDropnp" => ("NP获得量提升", "NP獲得量提升", "NP Gain Up", "NP獲得量アップ", "NP 획득량 증가"),
        "downDropnp" => ("NP获得量下降", "NP獲得量下降", "NP Gain Down", "NP獲得量ダウン", "NP 획득량 감소"),
        "upGrantInstantdeath" => ("即死成功率提升", "即死成功率提升", "Death Success Rate Up", "即死付与成功率アップ", "즉사 성공률 증가"),
        "downGrantInstantdeath" => ("即死成功率下降", "即死成功率下降", "Death Success Rate Down", "即死付与成功率ダウン", "즉사 성공률 감소"),
        "upResistInstantdeath" => ("即死耐性提升", "即死耐性提升", "Death Resist Up", "即死耐性アップ", "즉사 내성 증가"),
        "upNonresistInstantdeath" => ("即死耐性下降", "即死耐性下降", "Death Resist Down", "即死耐性ダウン", "즉사 내성 감소"),
        "upTolerance" => ("弱化耐性提升", "弱化耐性提升", "Debuff Resist Up", "弱体耐性アップ", "약화 내성 증가"),
        "downTolerance" => ("弱化耐性下降", "弱化耐性下降", "Debuff Resist Down", "弱体耐性ダウン", "약화 내성 감소"),
        "upToleranceSubstate" => ("强化解除耐性提升", "強化解除耐性提升", "Buff Removal Resist Up", "強化解除耐性アップ", "강화 해제 내성 증가"),
        "downToleranceSubstate" => ("强化解除耐性下降", "強化解除耐性下降", "Buff Removal Resist Down", "強化解除耐性ダウン", "강화 해제 내성 감소"),
        "upGrantstate" => ("强化成功率提升", "強化成功率提升", "Buff Success Rate Up", "強化成功率アップ", "강화 성공률 증가"),
        "downGrantstate" => ("强化成功率下降", "強化成功率下降", "Buff Success Rate Down", "強化成功率ダウン", "강화 성공률 감소"),
        "upGainHp" => ("HP回复量提升", "HP回復量提升", "HP Recovery Up", "HP回復量アップ", "HP 회복량 증가"),
        "downGainHp" => ("HP回复量下降", "HP回復量下降", "HP Recovery Down", "HP回復量ダウン", "HP 회복량 감소"),
        "upMaxhp" | "addMaxhp" => ("最大HP提升", "最大HP提升", "Max HP Up", "最大HPアップ", "최대 HP 증가"),
        "downMaxhp" | "subMaxhp" => ("最大HP下降", "最大HP下降", "Max HP Down", "最大HPダウン", "최대 HP 감소"),
        "upBaseHp" | "addBaseHp" => ("基础HP提升", "基礎HP提升", "Base HP Up", "基礎HPアップ", "기본 HP 증가"),
        "upSpecialdefence" => ("特殊耐性提升", "特殊耐性提升", "Special DEF Up", "特殊耐性アップ", "특수 내성 증가"),
        "downSpecialdefence" => ("特殊耐性下降", "特殊耐性下降", "Special DEF Down", "特殊耐性ダウン", "특수 내성 감소"),
        "upDamageIndividuality" | "upDamageIndividualityActiveonly" | "upDamageSpecial" => ("特攻状态", "特攻狀態", "Special ATK Up", "特攻付与", "특공 상태"),
        "upChagetd" => ("宝具充能阶段提升", "寶具充能階段提升", "Overcharge Stage Up", "宝具チャージ段階上昇", "오버차지 단계 증가"),
        "upHate" | "upHateToGrantedOpponent" => ("目标集中", "目標集中", "Target Focus", "ターゲット集中", "타깃 집중"),
        "avoidance" | "avoidanceIndividuality" => ("回避", "迴避", "Evade", "回避", "회피"),
        "breakAvoidance" | "sureHit" => ("必中", "必中", "Sure Hit", "必中", "필중"),
        "invincible" => ("无敌", "無敵", "Invincible", "無敵", "무적"),
        "pierceInvincible" => ("无敌贯通", "無敵貫通", "Ignore Invincible", "無敵貫通", "무적 관통"),
        "specialInvincible" => ("对肃正防御", "對肅正防禦", "Anti-Purge Defense", "対粛正防御", "대숙정방어"),
        "pierceSpecialInvincible" => ("无视对肃正防御", "無視對肅正防禦", "Ignore Anti-Purge Defense", "対粛正防御貫通", "대숙정방어 관통"),
        "pierceDefence" => ("无视防御", "無視防禦", "Ignore DEF", "防御無視", "방어 무시"),
        "pierceSubdamage" => ("无视减伤", "無視減傷", "Ignore Damage Cut", "ダメージカット無視", "피해 컷 무시"),
        "guts" | "gutsRatio" | "shiftGuts" | "shiftGutsRatio" => ("毅力", "毅力", "Guts", "ガッツ", "거츠"),
        "upGutsHp" => ("毅力回复量提升", "毅力回復量提升", "Guts Recovery Up", "ガッツ回復量アップ", "거츠 회복량 증가"),
        "downGutsHp" => ("毅力回复量下降", "毅力回復量下降", "Guts Recovery Down", "ガッツ回復量ダウン", "거츠 회복량 감소"),
        "regainNp" => ("每回合获得NP", "每回合獲得NP", "NP Per Turn", "毎ターンNP獲得", "매 턴 NP 획득"),
        "reduceNp" | "lossNp" => ("每回合减少NP", "每回合減少NP", "NP Drain Per Turn", "毎ターンNP減少", "매 턴 NP 감소"),
        "regainHp" => ("每回合回复HP", "每回合回復HP", "HP Regen Per Turn", "毎ターンHP回復", "매 턴 HP 회복"),
        "reduceHp" => ("每回合减少HP", "每回合減少HP", "HP Loss Per Turn", "毎ターンHP減少", "매 턴 HP 감소"),
        "regainStar" => ("每回合获得暴击星", "每回合獲得暴擊星", "Stars Per Turn", "毎ターンスター獲得", "매 턴 스타 획득"),
        "poison" => ("毒", "毒", "Poison", "毒", "독"),
        "burn" => ("灼伤", "灼傷", "Burn", "やけど", "화상"),
        "curse" => ("诅咒", "詛咒", "Curse", "呪い", "저주"),
        "donotAct" => ("无法行动", "無法行動", "Stun / Immobilize", "行動不能", "행동 불능"),
        "donotSkill" => ("技能封印", "技能封印", "Skill Seal", "スキル封印", "스킬 봉인"),
        "donotNoble" => ("宝具封印", "寶具封印", "NP Seal", "宝具封印", "보구 봉인"),
        "donotRecovery" => ("回复无效", "回復無效", "Recovery Disabled", "回復無効", "회복 무효"),
        "limitMaxNp" => ("NP上限限制", "NP上限限制", "Max NP Limit", "NP上限制限", "최대 NP 제한"),
        "limitMinNp" => ("NP下限限制", "NP下限限制", "Min NP Limit", "NP下限制限", "최소 NP 제한"),
        "addSpecialdamage" => ("特攻伤害附加", "特攻傷害附加", "Special Damage Plus", "特攻ダメージプラス", "특공 피해 추가"),
        "subSpecialdamage" => ("特攻伤害减免", "特攻傷害減免", "Special Damage Cut", "特攻ダメージカット", "특공 피해 감소"),
        "addFuncHpReduce" => ("HP减少量增加", "HP減少量增加", "Self HP Loss Up", "HP減少量増加", "HP 감소량 증가"),
        "subFuncHpReduce" => ("自损HP减免", "自損HP減免", "Self HP Loss Cut", "HP減少量軽減", "자해 HP 경감"),
        "upNpturnval" => ("充能增加量提升", "充能增加量提升", "Charge Gain Up", "チャージ増加量アップ", "차지 증가량 증가"),
        "downNpturnval" => ("充能减少", "充能減少", "Charge Drain", "チャージ減少", "차지 감소"),
        "upActionCount" => ("行动次数增加", "行動次數增加", "Action Count Up", "行動回数増加", "행동 횟수 증가"),
        "downActionCount" => ("行动次数减少", "行動次數減少", "Action Count Down", "行動回数減少", "행동 횟수 감소"),
        "extendActionCount" => ("行动次数延长", "行動次數延長", "Action Count Extended", "行動回数延長", "행동 횟수 연장"),
        "substituteInstantDeath" => ("即死替身", "即死替身", "Death Substitute", "即死身代わり", "즉사 대신"),
        other => return other.to_string(),
    };
    lang.pick(zh_cn, zh_tw, en, ja, ko).to_string()
}

fn func_type_from_id(id: i64) -> Option<&'static str> {
    match id {
        1 => Some("addState"),
        2 => Some("subState"),
        3 => Some("damage"),
        4 => Some("damageNp"),
        5 => Some("gainStar"),
        6 => Some("gainHp"),
        7 => Some("gainNp"),
        8 => Some("lossNp"),
        9 => Some("shortenSkill"),
        10 => Some("extendSkill"),
        11 => Some("releaseState"),
        12 => Some("lossHp"),
        13 => Some("instantDeath"),
        14 => Some("damageNpPierce"),
        15 => Some("damageNpIndividual"),
        16 => Some("addStateShort"),
        17 => Some("gainHpPer"),
        18 => Some("damageNpStateIndividual"),
        19 => Some("hastenNpturn"),
        20 => Some("delayNpturn"),
        21 => Some("damageNpHpratioHigh"),
        22 => Some("damageNpHpratioLow"),
        23 => Some("cardReset"),
        24 => Some("replaceMember"),
        25 => Some("lossHpSafe"),
        26 => Some("damageNpCounter"),
        27 => Some("damageNpStateIndividualFix"),
        28 => Some("damageNpSafe"),
        31 => Some("lossStar"),
        34 => Some("damageValue"),
        36 => Some("fixCommandcard"),
        37 => Some("shortenBuffturn"),
        38 => Some("extendBuffturn"),
        39 => Some("shortenBuffcount"),
        40 => Some("extendBuffcount"),
        41 => Some("changeBgm"),
        42 => Some("displayBuffstring"),
        44 => Some("gainNpBuffIndividualSum"),
        46 => Some("forceInstantDeath"),
        47 => Some("damageNpRare"),
        48 => Some("gainNpFromTargets"),
        49 => Some("gainHpFromTargets"),
        50 => Some("lossHpPer"),
        51 => Some("lossHpPerSafe"),
        52 => Some("shortenUserEquipSkill"),
        55 => Some("damageNpAndOrCheckIndividuality"),
        56 => Some("absorbNpturn"),
        61 => Some("moveToLastSubmember"),
        62 => Some("extendUserEquipSkill"),
        109 => Some("transformServant"),
        121 => Some("damageNpIndividualSum"),
        122 => Some("damageValueSafe"),
        124 => Some("moveState"),
        130 => Some("addFieldChangeToField"),
        133 => Some("gainNpIndividualSum"),
        135 => Some("lastUsePlayerSkillCopy"),
        137 => Some("damageValueSafeOnce"),
        140 => Some("gainMultiplyNp"),
        142 => Some("addBattlePoint"),
        143 => Some("damageNpBattlePointPhase"),
        146 => Some("gainNpTargetSum"),
        149 => Some("generateBattleSkillDrop"),
        154 => Some("gainNpCriticalstarSum"),
        160 => Some("addStateToField"),
        161 => Some("addStateShortToField"),
        162 => Some("gainNpFromOtherUsedNpValue"),
        164 => Some("damageFuncType164"),
        165 => Some("damageFuncType165"),
        166 => Some("subBattlePoint"),
        169 => Some("addStateUserEquipSkillAvailable"),
        170 => Some("addStateShortUserEquipSkillAvailable"),
        _ => None,
    }
}

fn func_type_label_cn(ft: &str) -> String {
    let lang = current_wiki_lang();
    let (zh_cn, zh_tw, en, ja, ko) = match ft {
        "addState" | "addStateShort" | "addStateToField" | "addStateShortToField"
        | "addStateUserEquipSkillAvailable" | "addStateShortUserEquipSkillAvailable" => ("赋予状态", "賦予狀態", "Apply Status", "状態付与", "상태 부여"),
        "subState" => ("解除状态", "解除狀態", "Remove Status", "状態解除", "상태 해제"),
        "damage" => ("造成伤害", "造成傷害", "Deal Damage", "ダメージ", "대미지"),
        "damageNp" | "damageNpPierce" | "damageNpIndividual" | "damageNpRare"
        | "damageNpIndividualSum" | "damageNpAndOrCheckIndividuality" | "damageNpHpratioLow"
        | "damageNpStateIndividualFix" | "damageNpBattlePointPhase" | "damageFuncType164"
        | "damageFuncType165" => ("宝具伤害", "寶具傷害", "NP Damage", "宝具ダメージ", "보구 대미지"),
        "gainStar" => ("获得暴击星", "獲得暴擊星", "Gain Crit Stars", "スター獲得", "스타 획득"),
        "lossStar" => ("消耗暴击星", "消耗暴擊星", "Consume Crit Stars", "スター減少", "스타 소모"),
        "gainHp" | "gainHpPer" | "gainHpFromTargets" => ("HP回复", "HP回復", "Restore HP", "HP回復", "HP 회복"),
        "lossHp" | "lossHpSafe" | "lossHpPer" | "lossHpPerSafe" => ("HP减少", "HP減少", "Reduce HP", "HP減少", "HP 감소"),
        "gainNp" | "gainNpFromTargets" | "gainNpTargetSum" | "gainNpIndividualSum"
        | "gainNpBuffIndividualSum" | "gainNpCriticalstarSum" => ("NP增加", "NP增加", "Charge NP", "NPチャージ", "NP 충전"),
        "lossNp" => ("NP减少", "NP減少", "Drain NP", "NP減少", "NP 감소"),
        "shortenSkill" => ("技能冷却减少", "技能冷卻減少", "Reduce Skill Cooldown", "スキルチャージ短縮", "스킬 쿨타임 감소"),
        "extendSkill" => ("技能冷却延长", "技能冷卻延長", "Increase Skill Cooldown", "スキルチャージ延長", "스킬 쿨타임 증가"),
        "shortenUserEquipSkill" => ("御主技能冷却减少", "御主技能冷卻減少", "Reduce Master Skill CD", "マスタースキルCT短縮", "마스터 스킬 쿨타임 감소"),
        "extendUserEquipSkill" => ("御主技能冷却延长", "御主技能冷卻延長", "Increase Master Skill CD", "マスタースキルCT延長", "마스터 스킬 쿨타임 증가"),
        "extendBuffturn" => ("状态回合延长", "狀態回合延長", "Extend Buff Turns", "状態ターン延長", "상태 턴 연장"),
        "shortenBuffturn" => ("状态回合减少", "狀態回合減少", "Shorten Buff Turns", "状態ターン短縮", "상태 턴 단축"),
        "extendBuffcount" => ("状态次数增加", "狀態次數增加", "Add Buff Count", "状態回数増加", "상태 횟수 증가"),
        "shortenBuffcount" => ("状态次数减少", "狀態次數減少", "Reduce Buff Count", "状態回数減少", "상태 횟수 감소"),
        "hastenNpturn" => ("充能增加", "充能增加", "Increase Charge", "チャージ増加", "차지 증가"),
        "delayNpturn" => ("充能减少", "充能減少", "Decrease Charge", "チャージ減少", "차지 감소"),
        "absorbNpturn" => ("吸收充能", "吸收充能", "Drain Charge", "チャージ吸収", "차지 흡수"),
        "instantDeath" => ("即死", "即死", "Instant Death", "即死", "즉사"),
        "forceInstantDeath" => ("强制即死", "強制即死", "Guaranteed Instant Death", "強制即死", "강제 즉사"),
        "damageValue" | "damageValueSafe" | "damageValueSafeOnce" => ("固定伤害", "固定傷害", "Fixed Damage", "固定ダメージ", "고정 대미지"),
        "cardReset" => ("指令卡重洗", "指令卡重洗", "Shuffle Command Cards", "コマンドカードシャッフル", "커맨드 카드 셔플"),
        "fixCommandcard" => ("指令卡锁定", "指令卡鎖定", "Lock Command Cards", "コマンドカード固定", "커맨드 카드 고정"),
        "replaceMember" => ("换人", "換人", "Order Change", "オーダーチェンジ", "오더 체인지"),
        "moveState" => ("转移状态", "轉移狀態", "Transfer Status", "状態移動", "상태 이동"),
        "transformServant" => ("形态变换", "形態變換", "Transform", "変身", "변신"),
        "addBattlePoint" => ("计量槽增加", "計量槽增加", "Increase Gauge", "バトルポイント増加", "배틀 포인트 증가"),
        "subBattlePoint" => ("计量槽减少", "計量槽減少", "Decrease Gauge", "バトルポイント減少", "배틀 포인트 감소"),
        "generateBattleSkillDrop" => ("生成掉落技能", "生成掉落技能", "Generate Skill Drop", "ドロップスキル生成", "드롭 스킬 생성"),
        other => return other.to_string(),
    };
    lang.pick(zh_cn, zh_tw, en, ja, ko).to_string()
}

fn func_target_type_from_id(id: i64) -> Option<&'static str> {
    match id {
        0 => Some("self"),
        1 => Some("ptOne"),
        2 => Some("ptAnother"),
        3 => Some("ptAll"),
        4 => Some("enemy"),
        5 => Some("enemyAnother"),
        6 => Some("enemyAll"),
        7 => Some("ptFull"),
        8 => Some("enemyFull"),
        9 => Some("ptOther"),
        10 => Some("ptOneOther"),
        11 => Some("ptRandom"),
        12 => Some("enemyOther"),
        13 => Some("enemyRandom"),
        14 => Some("ptOtherFull"),
        15 => Some("enemyOtherFull"),
        16 => Some("ptselectOneSub"),
        17 => Some("ptselectSub"),
        18 => Some("ptOneAnotherRandom"),
        19 => Some("ptSelfAnotherRandom"),
        20 => Some("enemyOneAnotherRandom"),
        21 => Some("ptSelfAnotherFirst"),
        22 => Some("ptSelfBefore"),
        23 => Some("ptSelfAfter"),
        24 => Some("ptSelfAnotherLast"),
        25 => Some("commandTypeSelfTreasureDevice"),
        26 => Some("fieldOther"),
        27 => Some("enemyOneNoTargetNoAction"),
        28 => Some("ptOneHpLowestValue"),
        29 => Some("ptOneHpLowestRate"),
        30 => Some("enemyRange"),
        31 => Some("handCommandcardRandomOne"),
        32 => Some("fieldAll"),
        33 => Some("noTarget"),
        34 => Some("fieldRandom"),
        35 => Some("playerAttackPreselectTargetPtOne"),
        _ => None,
    }
}

fn buff_cond_target_cn(id: i64) -> String {
    let lang = current_wiki_lang();
    let (zh_cn, zh_tw, en, ja, ko) = match id {
        0 => ("自身", "自身", "Self", "自身", "자신"),
        1 => ("己方全体", "己方全體", "All Allies", "味方全体", "아군 전체"),
        2 => ("敌方全体", "敵方全體", "All Enemies", "敵全体", "적 전체"),
        3 => ("敌我全体", "敵我全體", "All on Field", "敵味方全体", "적아군 전체"),
        4 => ("己方全体（含后排）", "己方全體（含後排）", "All Allies (incl. Sub)", "味方全体(控え含む)", "아군 전체(후열 포함)"),
        5 => ("敌方全体（含后排）", "敵方全體（含後排）", "All Enemies (incl. Sub)", "敵全体(控え含む)", "적 전체(후열 포함)"),
        6 => ("己方其他全体", "己方其他全體", "Other Allies", "自身以外の味方全体", "자신 외 아군 전체"),
        7 => ("己方其他全体（含后排）", "己方其他全體（含後排）", "Other Allies (incl. Sub)", "自身以外の味方全体(控え含む)", "자신 외 아군 전체(후열 포함)"),
        8 => ("除自身外敌我全体", "除自身外敵我全體", "All Others on Field", "自身以外の敵味方全体", "자신 외 적아군 전체"),
        9 => ("相对位置友方", "相對位置友方", "Relative Ally", "相対位置の味方", "상대 위치 아군"),
        other => return format!("Target#{other}"),
    };
    lang.pick(zh_cn, zh_tw, en, ja, ko).to_string()
}

fn is_ce_farming_func_type(ft: &str) -> bool {
    matches!(
        ft,
        "eventDropUp"
            | "eventDropRateUp"
            | "eventPointUp"
            | "eventPointRateUp"
            | "eventFortificationPointUp"
            | "qpDropUp"
            | "qpUp"
            | "servantFriendshipUp"
            | "userEquipExpUp"
            | "expUp"
            | "friendPointUp"
            | "friendPointUpDuplicate"
            | "classDropUp"
            | "enemyEncountRateUp"
            | "enemyEncountCopyRateUp"
    )
}

fn is_add_state_func_type(ft: &str) -> bool {
    matches!(
        ft,
        "addState"
            | "addStateShort"
            | "addStateToField"
            | "addStateShortToField"
            | "addFieldChangeToField"
            | "addStateUserEquipSkillAvailable"
            | "addStateShortUserEquipSkillAvailable"
    )
}

fn format_buff_convert_summary(b0: &Value, lookup: &RawLookupCache) -> Option<String> {
    let conv = b0.pointer("/script/convert")?.as_object()?;
    let extract_names = |key: &str| -> Vec<String> {
        let mut names = Vec::new();
        if let Some(arr) = conv.get(key).and_then(|v| v.as_array()) {
            for item in arr {
                if let Some(nm) = item.get("name").and_then(|x| x.as_str()).filter(|s| !s.is_empty() && *s != "なし") {
                    let (cn, _) = translate_for_region(&lookup.mappings, "buff_names", nm, "cn");
                    if !names.contains(&cn) {
                        names.push(cn);
                    }
                } else if let Some(tid) = item.as_i64().or_else(|| item.get("id").and_then(|x| x.as_i64())) {
                    if let Some(tn) = resolve_trait_name_cn(lookup, tid) {
                        if !names.contains(&tn) {
                            names.push(tn);
                        }
                    }
                }
            }
        }
        names
    };
    let mut srcs = extract_names("targets");
    if srcs.is_empty() {
        srcs = extract_names("targetBuffs");
    }
    let dsts = extract_names("convertBuffs");
    match (srcs.is_empty(), dsts.is_empty()) {
        (false, false) => Some(format!("〔{}〕→〔{}〕", srcs.join("/"), dsts.join("/"))),
        (false, true) => Some(format!("转换〔{}〕", srcs.join("/"))),
        (true, false) => Some(format!("转为〔{}〕", dsts.join("/"))),
        (true, true) => None,
    }
}

fn build_condition_hint(
    bf: &Value,
    ft: &str,
    label: &str,
    s0: Option<&Map<String, Value>>,
    act_set_hint: Option<&str>,
    lookup: &RawLookupCache,
) -> Option<String> {
    build_condition_hint_for_buff(bf, bf.pointer("/buffs/0"), ft, label, s0, act_set_hint, lookup).0
}

fn build_condition_hint_for_buff(
    bf: &Value,
    cur_buff: Option<&Value>,
    ft: &str,
    label: &str,
    s0: Option<&Map<String, Value>>,
    act_set_hint: Option<&str>,
    lookup: &RawLookupCache,
) -> (Option<String>, Vec<WikiTraitLink>) {
    let mut parts: Vec<String> = Vec::new();
    let mut trait_links: Vec<WikiTraitLink> = Vec::new();
    let push_uniq = |parts: &mut Vec<String>, s: String| {
        if !s.is_empty() && !parts.contains(&s) {
            parts.push(s);
        }
    };
    let attach_clause_or_label_link = |links: &mut Vec<WikiTraitLink>,
                                       clause: Option<&str>,
                                       label_str: &str,
                                       refs: &[TraitRef],
                                       use_and: bool| {
        let Some(expr) = build_trait_expr_from_refs(refs, use_and, lookup) else {
            return;
        };
        if let Some(c) = clause {
            let title = extract_bracket_span_for_link(c)
                .trim_matches(|ch| ch == '〔' || ch == '〕')
                .to_string();
            push_trait_link_uniq(
                links,
                WikiTraitLink {
                    slot: "condition".to_string(),
                    text: c.to_string(),
                    title: if title.is_empty() { c.to_string() } else { title },
                    expr,
                },
            );
        } else if label_str.contains('〔') && label_str.contains('〕') {
            let span = extract_bracket_span_for_link(label_str);
            let title = span
                .trim_matches(|ch| ch == '〔' || ch == '〕')
                .to_string();
            push_trait_link_uniq(
                links,
                WikiTraitLink {
                    slot: "label".to_string(),
                    text: span,
                    title: if title.is_empty() {
                        label_str.to_string()
                    } else {
                        title
                    },
                    expr,
                },
            );
        }
    };

    if let Some(aset) = act_set_hint {
        push_uniq(&mut parts, aset.to_string());
    }

    // 0. Card/attack-type & buff.script conditions
    if let Some(b0) = cur_buff {
        let btype = b0.get("type").and_then(|x| x.as_str()).unwrap_or("");
        let sc = b0.get("script").and_then(|v| v.as_object());
        let check_indv_type = sc.and_then(|m| m.get("checkIndvType")).and_then(|x| x.as_i64()).unwrap_or(0);
        let use_and = matches!(check_indv_type, 1 | 3);

        // 0a. ckSelfIndv — ALL traits (P1-3), not just 7 card IDs!
        let self_refs = extract_trait_refs(b0.get("ckSelfIndv"));
        let skip_cmd_card = matches!(btype, "upCommandall" | "downCommandall");
        let filtered_self_refs: Vec<TraitRef> = self_refs
            .into_iter()
            .filter(|tr| {
                if skip_cmd_card && matches!(tr.id, 4001 | 4002 | 4003 | 4004) {
                    return false;
                }
                true
            })
            .collect();
        let self_clause = format_trait_refs_clause(
            &filtered_self_refs,
            lookup,
            label,
            "仅",
            "除",
            "外",
            use_and,
            true,
            true,
        );
        attach_clause_or_label_link(&mut trait_links, self_clause.as_deref(), label, &filtered_self_refs, use_and);
        if let Some(clause) = self_clause {
            push_uniq(&mut parts, clause);
        }

        // 0a-2. Grantor relative party position (e.g. condGrantorRelativePosition = -1 -> ally behind self)
        if let Some(rel_pos) = b0
            .pointer("/originalScript/condGrantorRelativePosition")
            .or_else(|| b0.pointer("/script/condGrantorRelativePosition"))
            .and_then(|x| x.as_i64())
        {
            match rel_pos {
                -1 => push_uniq(&mut parts, "仅自身后方友方".to_string()),
                1 => push_uniq(&mut parts, "仅自身前方友方".to_string()),
                n if n < -1 => push_uniq(&mut parts, format!("仅自身后方{}位友方", n.abs())),
                n if n > 1 => push_uniq(&mut parts, format!("仅自身前方{n}位友方")),
                _ => {}
            }
        }

        // 0a-3. npattackPrevBuff slot replacement note
        if btype == "npattackPrevBuff" {
            let slot_1based = s0.and_then(|m| m.get("Value")).and_then(|x| x.as_i64()).unwrap_or(0) + 1;
            push_uniq(&mut parts, format!("替换宝具第{slot_1based}个效果"));
        }

        // 0a-4. donotSkillSelect skill slot number (vals.Value)
        if btype == "donotSkillSelect" {
            if let Some(slot_idx) = s0.and_then(|m| m.get("Value")).and_then(|x| x.as_i64()).filter(|&n| n > 0) {
                push_uniq(&mut parts, format!("仅技能{slot_idx}"));
            }
        }

        // 0b. buff.tvals (target state traits NOT already covered by ckSelfIndv / ckOpIndv, excluding internal 5000 canBeInBattle)
        let op_refs_raw = extract_trait_refs(b0.get("ckOpIndv"));
        let covered_ids: HashSet<i64> = filtered_self_refs
            .iter()
            .chain(op_refs_raw.iter())
            .map(|t| t.id)
            .collect();
        let tval_refs: Vec<TraitRef> = extract_trait_refs(b0.get("tvals"))
            .into_iter()
            .filter(|t| t.id != 5000 && !covered_ids.contains(&t.id))
            .collect();
        if !tval_refs.is_empty() {
            let has_specific = tval_refs.iter().any(|t| !matches!(t.id, 3004 | 3005 | 3006 | 3007));
            if let Some(clause) = format_trait_refs_clause(
                &tval_refs,
                lookup,
                label,
                "目标状态",
                "非状态",
                "",
                false,
                has_specific,
                true,
            ) {
                push_uniq(&mut parts, clause);
            }
        }

        let mut emitted_op_cond = false;
        if let Some(sc) = sc {
            if let Some(hp_hi) = sc.get("HP_HIGHER").and_then(|x| x.as_i64()).filter(|&v| v > 0) {
                if hp_hi >= 1000 {
                    push_uniq(&mut parts, "HP=100%时生效".to_string());
                } else {
                    push_uniq(&mut parts, format!("HP≥{}时生效", format_percent(hp_hi, 10.0)));
                }
            }
            if let Some(hp_lo) = sc.get("HP_LOWER").and_then(|x| x.as_i64()).filter(|&v| v > 0) {
                push_uniq(&mut parts, format!("HP≤{}时生效", format_percent(hp_lo, 10.0)));
            }
            if sc.get("DamageRelease").and_then(|x| x.as_i64()) == Some(1) {
                push_uniq(&mut parts, "受击解除".to_string());
            }
            if sc.get("useFirstTimeInTurn").and_then(|x| x.as_i64()) == Some(1) {
                push_uniq(&mut parts, "比他人先使用技能时".to_string());
            }
            if sc.get("fromMasterEquip").and_then(|x| x.as_i64()) == Some(1) {
                push_uniq(&mut parts, "来自御主技能".to_string());
            }
            if sc.get("fromCommandSpell").and_then(|x| x.as_i64()) == Some(1) {
                push_uniq(&mut parts, "来自令咒".to_string());
            }
            if btype == "fieldIndividualityChangedFunction" {
                if let Some(fid_tid) = sc
                    .get("INDIVIDUALITIE")
                    .and_then(|x| x.as_i64())
                    .filter(|&id| id > 0)
                {
                    if let Some(tn) = resolve_trait_name_cn(lookup, fid_tid) {
                        let full = format!("场地变为〔{tn}〕时");
                        if is_entity_filterable_trait_id(fid_tid, lookup) {
                            push_trait_link_uniq(
                                &mut trait_links,
                                WikiTraitLink {
                                    slot: "condition".to_string(),
                                    text: full.clone(),
                                    title: tn.clone(),
                                    expr: TraitExprNode::Term {
                                        trait_id: fid_tid,
                                        name: tn,
                                        negated: false,
                                    },
                                },
                            );
                        }
                        push_uniq(&mut parts, full);
                    }
                }
            }
            if let Some(t_indiv) = sc.get("TargetIndiv") {
                let refs = extract_trait_refs(Some(t_indiv));
                if let Some(clause) = format_trait_refs_clause(
                    &refs,
                    lookup,
                    label,
                    "目标特性",
                    "目标非",
                    "",
                    false,
                    false,
                    false,
                ) {
                    attach_clause_or_label_link(&mut trait_links, Some(&clause), label, &refs, false);
                    push_uniq(&mut parts, clause);
                }
            }
            // ckSelfCountIndividuality / ckOpCountIndividuality + ckIndvCountAbove / ckIndvCountBelow
            let ck_above = sc.get("ckIndvCountAbove").and_then(|x| x.as_i64());
            let ck_below = sc.get("ckIndvCountBelow").and_then(|x| x.as_i64());
            for (key, target_prefix) in [
                ("ckSelfCountIndividuality", "自身持有"),
                ("ckOpCountIndividuality", "敌方持有"),
            ] {
                let refs = extract_trait_refs(sc.get(key));
                if !refs.is_empty() {
                    if let Some(mut clause) = format_trait_refs_clause(
                        &refs,
                        lookup,
                        label,
                        target_prefix,
                        &format!("{target_prefix}非"),
                        "",
                        false,
                        false,
                        false,
                    ) {
                        if let Some(n) = ck_below {
                            clause.push_str(&format!("≤{n}"));
                        }
                        if let Some(n) = ck_above {
                            clause.push_str(&format!("≥{n}"));
                        }
                        attach_clause_or_label_link(&mut trait_links, Some(&clause), label, &refs, false);
                        push_uniq(&mut parts, clause);
                    }
                }
            }

            if let Some(arr) = sc.get("CheckOpponentBuffTypes").and_then(|v| v.as_array()) {
                let mut opp_names: Vec<String> = Vec::new();
                for item in arr {
                    if let Some(bt) = item.as_str() {
                        if bt == "avoidanceIndividuality" {
                            continue;
                        }
                        let cn = buff_type_label_cn(bt);
                        if !opp_names.contains(&cn) {
                            opp_names.push(cn);
                        }
                    } else if let Some(bid) = item.as_i64() {
                        if let Some(bt) = buff_type_from_id(bid) {
                            if bt == "avoidanceIndividuality" {
                                continue;
                            }
                            let cn = buff_type_label_cn(bt);
                            if !opp_names.contains(&cn) {
                                opp_names.push(cn);
                            }
                        }
                    }
                }
                if !opp_names.is_empty() {
                    push_uniq(&mut parts, format!("对〔{}〕", opp_names.join("/")));
                    emitted_op_cond = true;
                }
            }

            // 0c. Owner individuality conditions (`INDIVIDUALITIE`, `INDIVIDUALITIE_AND`, `INDIVIDUALITIE_OR`, `INDIVIDUALITIE_MULTI_OR`)
            // + `individualityCondTargetType` (`BuffConditionTargetType`, buff.dart:736-778)
            let format_owner_indiv_script = |script_obj: &Map<String, Value>, inner: bool| -> Option<(String, Option<TraitExprNode>)> {
                let (refs, is_and) = if let Some(v) = script_obj.get("INDIVIDUALITIE") {
                    (extract_trait_refs(Some(v)), false)
                } else if let Some(v) = script_obj.get("INDIVIDUALITIE_AND") {
                    (extract_trait_refs(Some(v)), true)
                } else if let Some(v) = script_obj.get("INDIVIDUALITIE_OR") {
                    (extract_trait_refs(Some(v)), false)
                } else {
                    (Vec::new(), false)
                };
                if refs.is_empty() {
                    return None;
                }
                let cnt_above = script_obj.get("INDIVIDUALITIE_COUNT_ABOVE").and_then(|x| x.as_i64());
                let cnt_below = script_obj.get("INDIVIDUALITIE_COUNT_BELOW").and_then(|x| x.as_i64());
                // Filter Chaldea internal gutsBlock (-3086) on guts/gutsRatio
                if !inner
                    && matches!(btype, "guts" | "gutsRatio")
                    && refs.len() == 1
                    && refs[0] == (TraitRef { id: 3086, negative: true })
                    && cnt_above.is_none()
                    && cnt_below.is_none()
                {
                    return None;
                }
                let mut clause = format_trait_refs_clause(
                    &refs,
                    lookup,
                    label,
                    "持有",
                    "未持有",
                    "",
                    is_and,
                    true,
                    false,
                )?;
                if let Some(n) = cnt_above {
                    clause.push_str(&format!("≥{n}"));
                } else if let Some(n) = cnt_below {
                    clause.push_str(&format!("≤{n}"));
                }
                if let Some(tgt_id) = script_obj
                    .get("individualityCondTargetType")
                    .and_then(|x| x.as_i64())
                {
                    clause = format!("({}){clause}", buff_cond_target_cn(tgt_id));
                }
                let expr = build_trait_expr_from_refs(&refs, is_and, lookup);
                Some((clause, expr))
            };
            if let Some((owner_clause, owner_expr)) = format_owner_indiv_script(sc, false) {
                if let Some(expr) = owner_expr {
                    let title = extract_bracket_span_for_link(&owner_clause)
                        .trim_matches(|ch| ch == '〔' || ch == '〕')
                        .to_string();
                    push_trait_link_uniq(
                        &mut trait_links,
                        WikiTraitLink {
                            slot: "condition".to_string(),
                            text: owner_clause.clone(),
                            title: if title.is_empty() { owner_clause.clone() } else { title },
                            expr,
                        },
                    );
                }
                push_uniq(&mut parts, owner_clause);
            }
            if let Some(multi) = sc.get("INDIVIDUALITIE_MULTI_OR").and_then(|v| v.as_array()) {
                let mut sub_clauses: Vec<String> = Vec::new();
                let mut sub_exprs: Vec<TraitExprNode> = Vec::new();
                for m in multi {
                    if let Some((cl, ex)) = m.as_object().and_then(|o| format_owner_indiv_script(o, true)) {
                        sub_clauses.push(cl);
                        if let Some(e) = ex {
                            if !sub_exprs.contains(&e) {
                                sub_exprs.push(e);
                            }
                        }
                    }
                }
                if !sub_clauses.is_empty() {
                    let joined = sub_clauses.join(" 或 ");
                    if !sub_exprs.is_empty() {
                        let expr = if sub_exprs.len() == 1 {
                            sub_exprs.into_iter().next().unwrap()
                        } else {
                            TraitExprNode::Group {
                                op: "or".to_string(),
                                negated: false,
                                children: sub_exprs,
                            }
                        };
                        push_trait_link_uniq(
                            &mut trait_links,
                            WikiTraitLink {
                                slot: "condition".to_string(),
                                text: joined.clone(),
                                title: joined.clone(),
                                expr,
                            },
                        );
                    }
                    push_uniq(&mut parts, joined);
                }
            }

            // 0d. `condBuffValue` (P1-10: supports BOTH string AND integer buffType, valueCondTargetType, percent formatting)
            if let Some(cbv_arr) = sc.get("condBuffValue").and_then(|v| v.as_array()) {
                for cbv in cbv_arr {
                    let (known_bt, bt_str): (Option<&str>, String) = match cbv.get("buffType") {
                        Some(Value::String(s)) => (Some(s.as_str()), buff_type_label_cn(s)),
                        Some(v) if v.as_i64().is_some() => {
                            let id = v.as_i64().unwrap();
                            if let Some(known) = buff_type_from_id(id) {
                                (Some(known), buff_type_label_cn(known))
                            } else {
                                (None, format!("BuffType#{id}"))
                            }
                        }
                        _ => (None, String::new()),
                    };
                    let ind_refs = extract_trait_refs(
                        cbv.get("buffIndividualities").or_else(|| cbv.get("buffIndividualitie")),
                    );
                    let ind_and = matches!(
                        cbv.get("buffCheckIndvType").and_then(|x| x.as_i64()),
                        Some(1 | 3)
                    );
                    let ind_clause =
                        format_trait_refs_clause(&ind_refs, lookup, "", "", "非", "", ind_and, false, false);
                    let target_prefix = cbv
                        .get("valueCondTargetType")
                        .and_then(|x| x.as_i64())
                        .map(|tid| format!("{}:", buff_cond_target_cn(tid)))
                        .unwrap_or_default();
                    let raw_cond_val = cbv.get("condValue").and_then(|x| x.as_str()).unwrap_or("");
                    let cond_val = if !raw_cond_val.is_empty() {
                        if let Some(base) = known_bt.and_then(buff_type_percent_base) {
                            format_cond_value_percent(raw_cond_val, base)
                        } else {
                            raw_cond_val.to_string()
                        }
                    } else {
                        String::new()
                    };
                    let mut segs: Vec<String> = Vec::new();
                    if !bt_str.is_empty() {
                        segs.push(bt_str);
                    }
                    if let Some(ic) = ind_clause {
                        segs.push(ic);
                    }
                    if !segs.is_empty() || !cond_val.is_empty() {
                        let txt = if cond_val.is_empty() {
                            format!("状态条件:{target_prefix}{}", segs.join("·"))
                        } else {
                            format!("状态条件:{target_prefix}{}{cond_val}", segs.join("·"))
                        };
                        push_uniq(&mut parts, txt);
                    }
                }
            }
        }

        // 0e. `ckOpIndv` — ALL buffTypes (P1-3) + negative traits (P0-2) + guts -3139 filter!
        if !emitted_op_cond {
            let op_refs = extract_trait_refs(b0.get("ckOpIndv"));
            let is_guts_ignore = matches!(btype, "guts" | "gutsRatio")
                && op_refs.len() == 1
                && op_refs[0] == (TraitRef { id: 3139, negative: true });
            if !op_refs.is_empty() && !is_guts_ignore {
                let is_generic_buff_removal_resist = btype == "upToleranceSubstate"
                    && (op_refs.len() >= 8
                        || (op_refs.len() == 1
                            && op_refs[0] == (TraitRef { id: 3004, negative: false })));
                if is_generic_buff_removal_resist {
                    if !label.contains("强化") {
                        push_uniq(&mut parts, "对〔强化状态〕".to_string());
                    }
                } else {
                    let op_clause = format_trait_refs_clause(
                        &op_refs,
                        lookup,
                        label,
                        "对",
                        "除",
                        "外",
                        use_and,
                        true,
                        true,
                    );
                    attach_clause_or_label_link(&mut trait_links, op_clause.as_deref(), label, &op_refs, use_and);
                    if let Some(clause) = op_clause {
                        push_uniq(&mut parts, clause);
                    }
                }
            }
        }
    }

    // 1. Target trait / state restrictions (`overWriteTvalsList` / `bf.script.overwriteTvals` override `functvals`),
    //    plus `FuncCheckTargetIndividualityTargetType` & `FuncCheckTargetIndividualityCountEqual/Higher/Lower` (P1-9).
    let trait_vals_refs = extract_trait_refs(bf.get("traitVals").or_else(|| bf.get("vals")));
    if !trait_vals_refs.is_empty() {
        if ft == "subState" {
            if let Some(clause) = format_trait_refs_clause(
                &trait_vals_refs,
                lookup,
                label,
                "解除对象",
                "非",
                "",
                false,
                false,
                false,
            ) {
                push_uniq(&mut parts, clause);
            }
        } else if ft == "eventDropUp" {
            if let Some(clause) = format_trait_refs_clause(
                &trait_vals_refs,
                lookup,
                label,
                "自身持有",
                "自身非",
                "",
                false,
                true,
                false,
            ) {
                attach_clause_or_label_link(&mut trait_links, Some(&clause), label, &trait_vals_refs, false);
                push_uniq(&mut parts, clause);
            }
        }
    }

    let overwrite_tvals = {
        let a = extract_trait_2d_refs(bf.get("overWriteTvalsList"));
        if !a.is_empty() {
            a
        } else {
            extract_trait_2d_refs(bf.pointer("/script/overwriteTvals"))
        }
    };
    let fval_refs = extract_trait_refs(bf.get("functvals"));
    let target_type_prefix = s0
        .and_then(|sv| sv.get("FuncCheckTargetIndividualityTargetType"))
        .and_then(|x| x.as_i64())
        .map(|tid| {
            let tname = func_target_type_from_id(tid)
                .map(target_label_cn)
                .unwrap_or_else(|| format!("目标{tid}"));
            format!("({tname})")
        })
        .unwrap_or_default();
    let mut count_suffix = String::new();
    if let Some(sv) = s0 {
        if let Some(v) = sv.get("FuncCheckTargetIndividualityCountEqual").and_then(|x| x.as_i64()) {
            count_suffix.push_str(&format!("={v}"));
        }
        if let Some(v) = sv.get("FuncCheckTargetIndividualityCountHigher").and_then(|x| x.as_i64()) {
            count_suffix.push_str(&format!("≥{v}"));
        }
        if let Some(v) = sv.get("FuncCheckTargetIndividualityCountLower").and_then(|x| x.as_i64()) {
            count_suffix.push_str(&format!("≤{v}"));
        }
    }
    if !overwrite_tvals.is_empty() {
        if let Some(grp_txt) = format_trait_2d_groups(&overwrite_tvals, lookup, true) {
            let full = format!("{target_type_prefix}仅〔{grp_txt}〕{count_suffix}");
            if let Some(expr) = build_trait_expr_from_2d_groups(&overwrite_tvals, lookup) {
                push_trait_link_uniq(
                    &mut trait_links,
                    WikiTraitLink {
                        slot: "condition".to_string(),
                        text: full.clone(),
                        title: grp_txt,
                        expr,
                    },
                );
            }
            push_uniq(&mut parts, full);
        }
    } else if fval_refs != trait_vals_refs || !matches!(ft, "subState" | "eventDropUp") {
        let fval_clause = format_trait_refs_clause(
            &fval_refs,
            lookup,
            label,
            "仅",
            "除",
            "外",
            false,
            true,
            true,
        );
        if let Some(clause) = fval_clause {
            let full = format!("{target_type_prefix}{clause}{count_suffix}");
            attach_clause_or_label_link(&mut trait_links, Some(&full), label, &fval_refs, false);
            push_uniq(&mut parts, full);
        } else {
            attach_clause_or_label_link(&mut trait_links, None, label, &fval_refs, false);
        }
    }

    // 2. Trait-counting / trait-specific NP damage (`traitVals`), including Value2 scope for gainNp*Sum (P1-8)
    let is_gain_np_sum = matches!(
        ft,
        "gainNpTargetSum" | "gainNpIndividualSum" | "gainNpBuffIndividualSum"
    );
    if is_gain_np_sum {
        let scope_code = if ft == "gainNpBuffIndividualSum" {
            0
        } else {
            s0.and_then(|m| m.get("Value2"))
                .and_then(|x| x.as_i64())
                .unwrap_or(0)
        };
        let scope_str = match scope_code {
            0 => "目标",
            1 => "己方全体",
            2 => "敌方全体",
            3 => "敌我全体",
            4 => "除自身外敌我全体",
            _ => "目标",
        };
        if let Some(clause) = format_trait_refs_clause(
            &trait_vals_refs,
            lookup,
            label,
            &format!("按{scope_str}"),
            &format!("按{scope_str}非"),
            "",
            false,
            false,
            false,
        ) {
            let full = format!("{clause}数量");
            attach_clause_or_label_link(&mut trait_links, Some(&full), label, &trait_vals_refs, false);
            push_uniq(&mut parts, full);
        } else {
            push_uniq(&mut parts, format!("按{scope_str}数量"));
        }
    } else if matches!(
        ft,
        "gainNpFromTargets"
            | "damageNpIndividual"
            | "damageNpIndividualSum"
            | "damageNpStateIndividualFix"
    ) {
        let tv_refs: Vec<TraitRef> = trait_vals_refs
            .iter()
            .copied()
            .filter(|t| !(3000..=4999).contains(&t.id))
            .collect();
        let is_dmg_np = ft.starts_with("damageNp");
        let tv_clause = if is_dmg_np {
            format_trait_refs_clause(
                &tv_refs,
                lookup,
                label,
                "对",
                "对非",
                "",
                false,
                true,
                true,
            )
            .map(|c| format!("{c}特攻"))
        } else {
            format_trait_refs_clause(
                &tv_refs,
                lookup,
                label,
                "按",
                "非",
                "",
                false,
                true,
                true,
            )
        };
        attach_clause_or_label_link(&mut trait_links, tv_clause.as_deref(), label, &tv_refs, false);
        if let Some(clause) = tv_clause {
            push_uniq(&mut parts, clause);
        }
    }

    // 3. Battle field trait restrictions (`funcquestTvals`), e.g. 场地〔水边〕, 场地〔阳光照射〕
    let fq_refs = extract_trait_refs(bf.get("funcquestTvals"));
    if let Some(clause) = format_trait_refs_clause(
        &fq_refs,
        lookup,
        label,
        "场地",
        "非场地",
        "",
        false,
        false,
        true,
    ) {
        attach_clause_or_label_link(&mut trait_links, Some(&clause), label, &fq_refs, false);
        push_uniq(&mut parts, clause);
    }

    // 4. Universal `svals` runtime trigger conditions & stack-source conditions
    if let Some(sv) = s0 {
        // 4a. Buff duration/count edit target buff traits (TargetList)
        if matches!(
            ft,
            "extendBuffcount" | "extendBuffturn" | "shortenBuffcount" | "shortenBuffturn"
        ) {
            let tlist = extract_trait_refs(sv.get("TargetList"));
            if let Some(clause) = format_trait_refs_clause(
                &tlist,
                lookup,
                label,
                "对象状态",
                "非状态",
                "",
                false,
                false,
                false,
            ) {
                push_uniq(&mut parts, clause);
            }
        }

        // 4b. TargetFunctionIndividuality / TargetBuffIndividuality / ApplyBuffIndividuality / TriggerActorTargetFlag / CommonReleaseId (P1-9)
        let tf_refs = extract_trait_refs(sv.get("TargetFunctionIndividuality"));
        if let Some(clause) = format_trait_refs_clause(
            &tf_refs,
            lookup,
            label,
            "(效果)对象",
            "(效果)非",
            "",
            false,
            false,
            false,
        ) {
            push_uniq(&mut parts, clause);
        }
        let tb_refs = extract_trait_refs(sv.get("TargetBuffIndividuality"));
        if let Some(clause) = format_trait_refs_clause(
            &tb_refs,
            lookup,
            label,
            "(状态)对象",
            "(状态)非",
            "",
            false,
            false,
            false,
        ) {
            push_uniq(&mut parts, clause);
        }
        let apply_b_2d = extract_trait_2d_refs(sv.get("ApplyBuffIndividuality"));
        if let Some(txt) = format_trait_2d_groups(&apply_b_2d, lookup, false) {
            push_uniq(&mut parts, format!("(赋予状态)对象〔{txt}〕"));
        }
        if let Some(flag) = sv
            .get("FunctionTriggerActorTargetFlag")
            .and_then(|x| x.as_i64())
            .filter(|&f| f > 0)
        {
            let mut flag_names = Vec::new();
            for (bit, nm) in [
                (1, "自身"),
                (2, "己方其他全体"),
                (4, "敌方全体"),
                (8, "己方其他全体（含后排）"),
                (16, "敌方全体（含后排）"),
            ] {
                if (flag & bit) != 0 {
                    flag_names.push(nm);
                }
            }
            if !flag_names.is_empty() {
                push_uniq(&mut parts, format!("触发者目标:{}", flag_names.join("/")));
            }
        }
        if sv.get("CommonReleaseId").and_then(|x| x.as_i64()).filter(|&n| n > 0).is_some() {
            push_uniq(&mut parts, "需满足特定条件".to_string());
        }

        // 4c. ParamAdd* / SnapShotParamAdd* / TypeIndividualityEachFunc / CondParam* stack-source conditions (P1-7)
        let func_id = bf.get("funcId").and_then(|x| x.as_i64()).unwrap_or(0);
        let override_target_txt = sv
            .get("ParamAddIndividualityTargetType")
            .and_then(|x| x.as_i64())
            .map(|tid| {
                func_target_type_from_id(tid)
                    .map(target_label_cn)
                    .unwrap_or_else(|| format!("目标类型{tid}"))
            });

        let add_param_indiv_1d = |parts: &mut Vec<String>, links: &mut Vec<WikiTraitLink>, default_tgt: &str, key: &str, is_snapshot: bool| {
            let refs = extract_trait_refs(sv.get(key));
            if refs.is_empty() {
                return;
            }
            let tgt = override_target_txt.as_deref().unwrap_or(default_tgt);
            if let Some(clause) = format_trait_refs_clause(
                &refs,
                lookup,
                "",
                &format!("按{tgt}"),
                &format!("按{tgt}非"),
                "",
                false,
                false,
                false,
            ) {
                let snap = if is_snapshot { "[快照]" } else { "" };
                let full = format!("{snap}{clause}数量");
                attach_clause_or_label_link(links, Some(&full), "", &refs, false);
                push_uniq(parts, full);
            }
        };
        let add_param_indiv_2d = |parts: &mut Vec<String>, links: &mut Vec<WikiTraitLink>, default_tgt: &str, key: &str, is_snapshot: bool| {
            let mut groups = extract_trait_2d_refs(sv.get(key));
            if groups.is_empty() {
                return;
            }
            let tgt = override_target_txt.as_deref().unwrap_or(default_tgt);
            let snap = if is_snapshot { "[快照]" } else { "" };
            // Noah skill 3 crit buff (funcId 201) simplification (func.dart:1245-1250)
            if func_id == 201 {
                let flat_ids: BTreeSet<i64> = groups.iter().flatten().map(|t| t.id).collect();
                let noah_set: BTreeSet<i64> = [2005, 2632, 2821, 10000].into_iter().collect();
                if flat_ids == noah_set {
                    let simplified = vec![
                        TraitRef { id: 2005, negative: false },
                        TraitRef { id: 2632, negative: false },
                        TraitRef { id: 2821, negative: false },
                        TraitRef { id: 10000, negative: true },
                    ];
                    if let Some(clause) = format_trait_refs_clause(
                        &simplified,
                        lookup,
                        "",
                        &format!("按{tgt}"),
                        &format!("按{tgt}非"),
                        "",
                        false,
                        false,
                        false,
                    ) {
                        let full = format!("{snap}{clause}数量");
                        attach_clause_or_label_link(links, Some(&full), "", &simplified, false);
                        push_uniq(parts, full);
                    }
                    return;
                }
            }
            let _ = &mut groups;
            if let Some(txt) = format_trait_2d_groups(&groups, lookup, false) {
                let full = format!("{snap}按{tgt}〔{txt}〕数量");
                if let Some(expr) = build_trait_expr_from_2d_groups(&groups, lookup) {
                    push_trait_link_uniq(
                        links,
                        WikiTraitLink {
                            slot: "condition".to_string(),
                            text: full.clone(),
                            title: txt,
                            expr,
                        },
                    );
                }
                push_uniq(parts, full);
            }
        };

        add_param_indiv_1d(&mut parts, &mut trait_links, "自身", "ParamAddSelfIndividuality", false);
        add_param_indiv_1d(&mut parts, &mut trait_links, "敌方", "ParamAddOpIndividuality", false);
        add_param_indiv_1d(&mut parts, &mut trait_links, "场地", "ParamAddFieldIndividuality", false);
        add_param_indiv_2d(&mut parts, &mut trait_links, "自身", "ParamAddSelfIndividualityAndCheck", false);
        add_param_indiv_2d(&mut parts, &mut trait_links, "敌方", "ParamAddOpIndividualityAndCheck", false);
        add_param_indiv_2d(&mut parts, &mut trait_links, "场地", "ParamAddFieldIndividualityAndCheck", false);
        add_param_indiv_1d(&mut parts, &mut trait_links, "自身", "SnapShotParamAddSelfIndv", true);
        add_param_indiv_1d(&mut parts, &mut trait_links, "敌方", "SnapShotParamAddOpIndv", true);
        add_param_indiv_1d(&mut parts, &mut trait_links, "场地", "SnapShotParamAddFieldIndv", true);
        add_param_indiv_2d(&mut parts, &mut trait_links, "自身", "SnapShotParamAddSelfIndividualityAndCheck", true);
        add_param_indiv_2d(&mut parts, &mut trait_links, "敌方", "SnapShotParamAddOpIndividualityAndCheck", true);
        add_param_indiv_2d(&mut parts, &mut trait_links, "场地", "SnapShotParamAddFieldIndividualityAndCheck", true);
        add_param_indiv_2d(&mut parts, &mut trait_links, "御主技能", "TypeIndividualityEachFunc", false);

        // CondParamRangeType / CondParamAddType (func.dart:1307-1338, battle.dart:684-689)
        let cond_param_type = sv
            .get("CondParamRangeType")
            .or_else(|| sv.get("CondParamAddType"))
            .and_then(|x| x.as_i64())
            .unwrap_or(0);
        if cond_param_type != 0 {
            let target_ids: Vec<i64> = match sv
                .get("CondParamRangeTargetId")
                .or_else(|| sv.get("CondParamAddTargetId"))
            {
                Some(Value::Array(arr)) => arr.iter().filter_map(|x| x.as_i64()).collect(),
                Some(v) if v.as_i64().is_some() => vec![v.as_i64().unwrap()],
                _ => Vec::new(),
            };
            let cls_names: Vec<String> = target_ids
                .iter()
                .map(|&cid| class_name_cn(cid, &lookup.const_data))
                .collect();
            let target_str = if cls_names.is_empty() {
                String::new()
            } else {
                cls_names.join("/")
            };
            let max_cnt_str: Option<String> = sv
                .get("CondParamRangeMaxCount")
                .and_then(|x| x.as_i64())
                .filter(|&c| c > 0)
                .map(|c| c.to_string())
                .or_else(|| {
                    let mv = sv.get("CondParamAddMaxValue").and_then(|x| x.as_i64())?;
                    let av = sv.get("CondParamAddValue").and_then(|x| x.as_i64()).filter(|&v| v != 0)?;
                    if mv % av == 0 {
                        Some((mv / av).to_string())
                    } else {
                        let f = mv as f64 / av as f64;
                        let s = format!("{f:.2}");
                        Some(s.trim_end_matches('0').trim_end_matches('.').to_string())
                    }
                });
            let max_part = max_cnt_str
                .as_deref()
                .map(|m| format!("(最大{m})"))
                .unwrap_or_default();
            let cond_txt = match cond_param_type {
                1 => format!("根据{target_str}职阶星盘解放数{max_part}提升效果"),
                2 => format!("根据{target_str}职阶从者羁绊等级总和{max_part}提升效果"),
                3 => format!("根据{target_str}职阶从者持有数{max_part}提升效果"),
                4 => format!("根据{target_str}职阶从者等级总和{max_part}提升效果"),
                5 => format!("根据{target_str}职阶从者保有技能等级总和{max_part}提升效果"),
                t => format!("根据{target_str}职阶条件类型{t}{max_part}提升效果"),
            };
            push_uniq(&mut parts, cond_txt);
        }

        // 4d. Runtime svals conditions
        if let Some(gender) = sv.get("ActMasterGenderType").and_then(|x| x.as_i64()) {
            match gender {
                1 => push_uniq(&mut parts, "男御主".to_string()),
                2 => push_uniq(&mut parts, "女御主".to_string()),
                _ => {}
            }
        }
        if let Some(fbat) = sv.get("FieldBuffApplyTarget").and_then(|x| x.as_i64()) {
            match fbat {
                1 => push_uniq(&mut parts, "场地适用:己方".to_string()),
                2 => push_uniq(&mut parts, "场地适用:敌方".to_string()),
                3 => push_uniq(&mut parts, "场地适用:敌我全体".to_string()),
                _ => {}
            }
        }
        if let Some(link_id) = sv
            .get("AddLinkageTargetIndividualty")
            .and_then(|x| x.as_i64())
            .filter(|&id| id > 0)
        {
            let behave_family = sv
                .get("BehaveAsFamilyBuff")
                .and_then(|x| x.as_i64())
                .map(|v| v != 0)
                .unwrap_or(true);
            if behave_family {
                if let Some(lname) = resolve_card_or_trait_name_cn(lookup, link_id) {
                    let full = format!("联动对象〔{lname}〕");
                    if is_entity_filterable_trait_id(link_id, lookup) {
                        push_trait_link_uniq(
                            &mut trait_links,
                            WikiTraitLink {
                                slot: "condition".to_string(),
                                text: full.clone(),
                                title: lname,
                                expr: TraitExprNode::Term {
                                    trait_id: link_id,
                                    name: resolve_trait_name_cn(lookup, link_id).unwrap_or_default(),
                                    negated: false,
                                },
                            },
                        );
                    }
                    push_uniq(&mut parts, full);
                }
            }
        }
        if ft == "lastUsePlayerSkillCopy" {
            if let Some(arr) = sv.get("CopyTargetBuffType").and_then(|v| v.as_array()) {
                let bnames: Vec<String> = arr
                    .iter()
                    .filter_map(|x| {
                        if let Some(s) = x.as_str() {
                            Some(buff_type_label_cn(s))
                        } else if let Some(id) = x.as_i64() {
                            Some(
                                buff_type_from_id(id)
                                    .map(buff_type_label_cn)
                                    .unwrap_or_else(|| format!("状态#{id}")),
                            )
                        } else {
                            None
                        }
                    })
                    .collect();
                if !bnames.is_empty() {
                    push_uniq(&mut parts, format!("复制状态:{}", bnames.join("/")));
                }
            }
            if let Some(arr) = sv.get("CopyTargetFunctionType").and_then(|v| v.as_array()) {
                let fnames: Vec<String> = arr
                    .iter()
                    .filter_map(|x| {
                        if let Some(s) = x.as_str() {
                            Some(func_type_label_cn(s))
                        } else if let Some(id) = x.as_i64() {
                            Some(
                                func_type_from_id(id)
                                    .map(func_type_label_cn)
                                    .unwrap_or_else(|| format!("效果#{id}")),
                            )
                        } else {
                            None
                        }
                    })
                    .collect();
                if !fnames.is_empty() {
                    push_uniq(&mut parts, format!("复制效果:{}", fnames.join("/")));
                }
            }
            if sv.get("CopyFunctionTargetPTOnly").and_then(|x| x.as_i64()) == Some(1) {
                push_uniq(&mut parts, "仅限己方目标".to_string());
            }
        }

        if let Some(stars) = sv.get("StarHigher").and_then(|x| x.as_i64()).filter(|&n| n > 0) {
            push_uniq(&mut parts, format!("暴击星≥{stars}"));
        }
        if let Some(arr) = sv.get("CheckBattlePointPhaseRange").and_then(|x| x.as_array()) {
            for item in arr {
                let bp_prefix = item
                    .get("battlePointId")
                    .and_then(|x| x.as_i64())
                    .and_then(|id| lookup.battle_point_names.get(&id))
                    .map(|n| format!("{n}阶段"))
                    .unwrap_or_else(|| "阶段".to_string());
                if let Some(rng_arr) = item.get("range").and_then(|x| x.as_array()) {
                    let toks: Vec<&str> = rng_arr.iter().filter_map(|v| v.as_str()).collect();
                    if let Some(formatted) = format_range_bounds(&toks, &bp_prefix, false) {
                        push_uniq(&mut parts, formatted);
                    }
                }
            }
        }
        // TriggeredTargetHpRange (absolute HP, vals.dart:159-161)
        if let Some(hp_val) = sv.get("TriggeredTargetHpRange") {
            let toks: Vec<String> = match hp_val {
                Value::String(s) => s.split('/').map(|x| x.trim().to_string()).filter(|x| !x.is_empty()).collect(),
                Value::Array(arr) => arr.iter().filter_map(|v| v.as_str().map(|s| s.trim().to_string())).collect(),
                _ => Vec::new(),
            };
            let refs: Vec<&str> = toks.iter().map(|s| s.as_str()).collect();
            if let Some(formatted) = format_range_bounds(&refs, "发动时HP", false) {
                push_uniq(&mut parts, formatted);
            }
        }
        // TriggeredTargetHpRateRange (permille %, string or array)
        if let Some(hp_val) = sv.get("TriggeredTargetHpRateRange") {
            let toks: Vec<String> = match hp_val {
                Value::String(s) => s.split('/').map(|x| x.trim().to_string()).filter(|x| !x.is_empty()).collect(),
                Value::Array(arr) => arr.iter().filter_map(|v| v.as_str().map(|s| s.trim().to_string())).collect(),
                _ => Vec::new(),
            };
            let refs: Vec<&str> = toks.iter().map(|s| s.as_str()).collect();
            if let Some(formatted) = format_range_bounds(&refs, "发动时HP", true) {
                push_uniq(&mut parts, formatted);
            }
        }
        // TriggeredFieldCountTarget + TriggeredFieldCountRange (func.dart:1627-1642)
        if let Some(fc_tgt) = sv.get("TriggeredFieldCountTarget").and_then(|x| x.as_i64()) {
            let tgt_str = match fc_tgt {
                0 => "己方全体",
                1 => "敌方全体",
                2 => "敌我全体",
                _ => "场上",
            };
            let range_raw = sv
                .get("TriggeredFieldCountRange")
                .and_then(|x| x.as_str())
                .unwrap_or("")
                .trim();
            if !range_raw.is_empty() {
                let toks: Vec<String> = range_raw
                    .split('/')
                    .map(|t| {
                        let s = t.trim();
                        if let Some(n) = s.strip_prefix("<=") {
                            format!("≤{n}")
                        } else if let Some(n) = s.strip_prefix('<') {
                            format!("≤{n}")
                        } else if let Some(n) = s.strip_prefix(">=") {
                            format!("≥{n}")
                        } else if let Some(n) = s.strip_prefix('>') {
                            format!("≥{n}")
                        } else if let Some(n) = s.strip_suffix("<=") {
                            format!("≥{n}")
                        } else if let Some(n) = s.strip_suffix('<') {
                            format!("≥{n}")
                        } else {
                            s.to_string()
                        }
                    })
                    .filter(|s| !s.is_empty())
                    .collect();
                push_uniq(&mut parts, format!("{tgt_str}数量{}", toks.join("且")));
            } else {
                push_uniq(&mut parts, format!("{tgt_str}数量条件"));
            }
        }

        if let Some(arr) = sv.get("TriggeredTargetBattlePointRateRange").and_then(|x| x.as_array()) {
            for item in arr {
                let bp_name = item
                    .get("battlePointId")
                    .and_then(|x| x.as_i64())
                    .and_then(|id| lookup.battle_point_names.get(&id))
                    .map(|s| s.as_str())
                    .unwrap_or("计量槽");
                if let Some(rng_arr) = item.get("range").and_then(|x| x.as_array()) {
                    let toks: Vec<&str> = rng_arr.iter().filter_map(|v| v.as_str()).collect();
                    if toks.len() == 1 {
                        let formatted = match toks[0] {
                            "<=999" => Some(format!("{bp_name}未满")),
                            "<=499" => Some(format!("{bp_name}<50%")),
                            "1<=" => Some(format!("{bp_name}>0")),
                            _ => format_range_token(toks[0], bp_name, true),
                        };
                        if let Some(txt) = formatted {
                            push_uniq(&mut parts, txt);
                        }
                    } else if let Some(txt) = format_range_bounds(&toks, bp_name, true) {
                        push_uniq(&mut parts, txt);
                    }
                }
            }
        }
        if let Some(fs) = sv.get("FriendShipAbove").and_then(|x| x.as_i64()).filter(|&n| n > 0) {
            push_uniq(&mut parts, format!("羁绊≥{fs}"));
        }
        if let Some(pos) = sv.get("StartingPosition").and_then(|x| x.as_array()) {
            let nums: Vec<i64> = pos.iter().filter_map(|v| v.as_i64()).collect();
            if nums == [1, 2, 3] {
                push_uniq(&mut parts, "首发登场".to_string());
            } else if !nums.is_empty() {
                let joined: Vec<String> = nums.iter().map(|n| n.to_string()).collect();
                push_uniq(&mut parts, format!("编队位{}", joined.join("/")));
            }
        }
        // P0-2: CheckOverChargeStageRange is 0-based (0~4 => OC1~OC5); shift every integer by +1!
        if let Some(oc_rng) = sv.get("CheckOverChargeStageRange").and_then(|x| x.as_array()) {
            let shifted: Vec<String> = oc_rng
                .iter()
                .filter_map(|v| v.as_str())
                .map(|tok| shift_range_token(tok, 1))
                .collect();
            let toks: Vec<&str> = shifted.iter().map(|s| s.as_str()).collect();
            if let Some(formatted) = format_range_bounds(&toks, "OC", false) {
                push_uniq(&mut parts, formatted);
            }
        }
        // P0-1 & Round-3 #2: TriggeredFuncPosition* (SameTarget / All / default) vs negative Rate (`ifPrevFuncSucceed`)
        // Note: `DisplayLastFuncInvalidType` only controls game popup visibility and must NEVER hide the trigger index!
        let triggered_pos_spec: Option<(i64, &'static str)> = sv
            .get("TriggeredFuncPositionSameTarget")
            .and_then(|x| x.as_i64())
            .filter(|&n| n != 0)
            .map(|n| (n, "同目标"))
            .or_else(|| {
                sv.get("TriggeredFuncPositionAll")
                    .and_then(|x| x.as_i64())
                    .filter(|&n| n != 0)
                    .map(|n| (n, "全体"))
            })
            .or_else(|| {
                sv.get("TriggeredFuncPosition")
                    .and_then(|x| x.as_i64())
                    .filter(|&n| n != 0)
                    .map(|n| (n, ""))
            });
        if let Some((tfp, variant_prefix)) = triggered_pos_spec {
            let idx = tfp.abs();
            if tfp < 0 {
                push_uniq(&mut parts, format!("{variant_prefix}第{idx}效果未发动时"));
            } else {
                push_uniq(&mut parts, format!("{variant_prefix}第{idx}效果发动时"));
            }
        } else if sv.get("Rate").and_then(|x| x.as_i64()).is_some_and(|r| r < 0) {
            push_uniq(&mut parts, "前置效果成功时".to_string());
        }

        // P1-10: Skill slot number for shortenSkill / extendSkill / shortenUserEquipSkill / extendUserEquipSkill
        if matches!(
            ft,
            "shortenSkill" | "extendSkill" | "shortenUserEquipSkill" | "extendUserEquipSkill"
        ) {
            if let Some(slot_idx) = sv.get("Value2").and_then(|x| x.as_i64()).filter(|&n| n > 0) {
                push_uniq(&mut parts, format!("仅技能{slot_idx}"));
            }
        }
        if sv.get("RatioHPLow").and_then(|x| x.as_i64()).filter(|&v| v > 0).is_some()
            || sv.get("RatioHPHigh").and_then(|x| x.as_i64()).filter(|&v| v > 0).is_some()
        {
            let hi = sv.get("RatioHPRangeHigh").and_then(|x| x.as_i64());
            let lo = sv.get("RatioHPRangeLow").and_then(|x| x.as_i64());
            if hi.is_some() || lo.is_some() {
                push_uniq(
                    &mut parts,
                    format!(
                        "HP越低越高(HP {}~{})",
                        format_percent(hi.unwrap_or(1000), 10.0),
                        format_percent(lo.unwrap_or(0), 10.0)
                    ),
                );
            } else {
                push_uniq(&mut parts, "HP越低越高".to_string());
            }
        }
        // CE farming Individuality (dropped item / target enemy)
        if is_ce_farming_func_type(ft) {
            if let Some(ind_id) = sv.get("Individuality").and_then(|x| x.as_i64()).filter(|&id| id > 0) {
                if matches!(ft, "eventDropUp" | "eventDropRateUp" | "eventPointUp" | "eventPointRateUp") {
                    if let Some(items) = lookup.items_by_indiv.get(&ind_id) {
                        if !items.is_empty() {
                            let preview: Vec<&str> = items.iter().take(2).map(|s| s.as_str()).collect();
                            let suffix = if items.len() > 2 { "等" } else { "" };
                            let txt = format!("道具〔{}〕{suffix}", preview.join("/"));
                            if !label.contains(preview[0]) {
                                push_uniq(&mut parts, txt);
                            }
                        }
                    } else if let Some(tn) = resolve_trait_name_cn(lookup, ind_id) {
                        if !label.contains(&tn) {
                            push_uniq(&mut parts, format!("对象〔{tn}〕"));
                        }
                    }
                } else if ft == "eventFortificationPointUp" {
                    let work = match ind_id {
                        1 => "建筑",
                        2 => "军事",
                        3 => "内政",
                        _ => "",
                    };
                    if !work.is_empty() {
                        push_uniq(&mut parts, format!("类别〔{work}〕"));
                    }
                } else if matches!(ft, "enemyEncountRateUp" | "enemyEncountCopyRateUp") {
                    if let Some(tn) = resolve_trait_name_cn(lookup, ind_id) {
                        if !label.contains(&tn) {
                            let full = format!("目标〔{tn}〕");
                            if is_entity_filterable_trait_id(ind_id, lookup) {
                                push_trait_link_uniq(
                                    &mut trait_links,
                                    WikiTraitLink {
                                        slot: "condition".to_string(),
                                        text: full.clone(),
                                        title: tn.clone(),
                                        expr: TraitExprNode::Term {
                                            trait_id: ind_id,
                                            name: tn,
                                            negated: false,
                                        },
                                    },
                                );
                            }
                            push_uniq(&mut parts, full);
                        }
                    }
                }
            }
        }
        // P1-10: EventId check applies to ANY func, not only CE farming funcTypes (func.dart:1659)!
        if let Some(eid) = sv.get("EventId").and_then(|x| x.as_i64()).filter(|&id| id > 0) {
            if let Some(ev) = lookup.event_meta.get(&eid) {
                if !ev.name.is_empty() {
                    push_uniq(&mut parts, format!("活动〔{}〕限定", ev.name));
                } else {
                    push_uniq(&mut parts, "限定活动".to_string());
                }
            } else {
                push_uniq(&mut parts, "限定活动".to_string());
            }
        }
    }

    let cond_str = if parts.is_empty() {
        None
    } else {
        Some(parts.join(" · "))
    };
    (cond_str, trait_links)
}

fn build_np_special_attack_row(
    func_id: i64,
    position: usize,
    ft: &str,
    raw_target: &str,
    team: &str,
    target: &str,
    lv_svals: &[Map<String, Value>],
    oc_svals: &[Map<String, Value>],
    raw_func: &Value,
    lookup: &RawLookupCache,
) -> Option<SkillEffectRow> {
    if !ft.starts_with("damageNp") || matches!(ft, "damageNp" | "damageNpPierce") {
        return None;
    }
    let s0 = oc_svals.first().or_else(|| lv_svals.first())?;

    let resolve_ids = |ids: &[i64]| -> Vec<String> {
        let mut out = Vec::new();
        for &tid in ids {
            if tid <= 0 || tid >= 90_000_000 {
                continue;
            }
            if let Some(name) = resolve_trait_name_cn(lookup, tid) {
                if !out.contains(&name) {
                    out.push(name);
                }
            }
        }
        out
    };

    let make_sp_row_dual = |label: &str,
                            metric_key: &str,
                            lv_raw: Vec<Option<i64>>,
                            lv_fmt: Vec<String>,
                            oc_raw: Vec<Option<i64>>,
                            oc_fmt: Vec<String>,
                            cell_fn: &dyn Fn(&Map<String, Value>) -> String,
                            unit: &str,
                            divisor: i64,
                            duration: Option<String>,
                            condition: Option<String>,
                            trait_links: Vec<WikiTraitLink>|
     -> Option<SkillEffectRow> {
        let any_lv = lv_raw.iter().any(|x| x.is_some());
        let any_oc = oc_raw.iter().any(|x| x.is_some());
        if !any_lv && !any_oc {
            return None;
        }
        let lv_varies = lv_fmt.len() >= 2 && lv_fmt.windows(2).any(|w| w[0] != w[1]);
        let oc_varies = oc_fmt.len() >= 2 && oc_fmt.windows(2).any(|w| w[0] != w[1]);

        let (display_vals, raw_vals, is_oc, varies, matrix_values) = if lv_varies && oc_varies {
            let base0 = lv_svals.first().cloned().unwrap_or_default();
            let oc_keys = ["svals", "svals2", "svals3", "svals4", "svals5"];
            let oc_arrays: Vec<&Vec<Value>> = oc_keys
                .iter()
                .filter_map(|k| raw_func.get(*k).and_then(|x| x.as_array()))
                .collect();
            let mut matrix = Vec::with_capacity(lv_svals.len());
            for lv_idx in 0..lv_svals.len() {
                let mut row_cells = Vec::with_capacity(oc_arrays.len());
                for arr in &oc_arrays {
                    let mut merged = base0.clone();
                    if let Some(obj) = arr.get(lv_idx).and_then(|v| v.as_object()) {
                        for (k, v) in obj {
                            merged.insert(k.clone(), v.clone());
                        }
                    }
                    row_cells.push(cell_fn(&merged));
                }
                matrix.push(row_cells);
            }
            (lv_fmt, lv_raw, false, true, matrix)
        } else if oc_varies {
            (oc_fmt, oc_raw, true, true, Vec::new())
        } else if lv_varies {
            (lv_fmt, lv_raw, false, true, Vec::new())
        } else {
            let v0 = oc_fmt
                .first()
                .or_else(|| lv_fmt.first())
                .cloned()
                .unwrap_or_else(|| "—".to_string());
            let r0 = oc_raw.first().or_else(|| lv_raw.first()).copied().flatten();
            (vec![v0], vec![r0], false, false, Vec::new())
        };

        let metric = EffectMetricRow {
            key: metric_key.to_string(),
            label: label.to_string(),
            unit: unit.to_string(),
            divisor,
            is_oc,
            varies,
            values: display_vals.clone(),
            raw_values: raw_vals,
            matrix_values,
        };
        Some(SkillEffectRow {
            func_id,
            position,
            func_type: ft.to_string(),
            buff_type: None,
            target_type: raw_target.to_string(),
            target_team: team.to_string(),
            label: label.to_string(),
            target: target.to_string(),
            values: display_vals,
            is_oc,
            duration,
            rate: None,
            use_rate: None,
            condition,
            state_modifiers: Vec::new(),
            option_kind: None,
            option_group: 0,
            option_label: None,
            random_weight: 0,
            metrics: vec![metric],
            trigger: None,
            sub_effects: Vec::new(),
            trait_links,
            unresolved_notes: Vec::new(),
        })
    };

    let extract_corr = |series: &[Map<String, Value>]| -> (Vec<Option<i64>>, Vec<String>) {
        let raw: Vec<Option<i64>> = series
            .iter()
            .map(|m| m.get("Correction").and_then(|x| x.as_i64()).filter(|&c| c > 0 && c != 1000))
            .collect();
        let fmt: Vec<String> = raw
            .iter()
            .map(|o| o.map(|c| format_percent(c, 10.0)).unwrap_or_else(|| "—".to_string()))
            .collect();
        (raw, fmt)
    };
    let corr_cell = |m: &Map<String, Value>| -> String {
        m.get("Correction")
            .and_then(|x| x.as_i64())
            .filter(|&c| c > 0 && c != 1000)
            .map(|c| format_percent(c, 10.0))
            .unwrap_or_else(|| "—".to_string())
    };

    match ft {
        "damageNpIndividual" | "damageNpStateIndividual" | "damageNpStateIndividualFix" => {
            let (lv_raw, lv_fmt) = extract_corr(lv_svals);
            let (oc_raw, oc_fmt) = extract_corr(oc_svals);
            let tid = s0.get("Target").and_then(|x| x.as_i64()).unwrap_or(0);
            let cond = resolve_trait_name_cn(lookup, tid).map(|n| format!("对〔{n}〕特攻"));
            let mut links = Vec::new();
            if let Some(ref c) = cond {
                if is_entity_filterable_trait_id(tid, lookup) {
                    let tn = resolve_trait_name_cn(lookup, tid).unwrap_or_default();
                    links.push(WikiTraitLink {
                        slot: "condition".to_string(),
                        text: c.clone(),
                        title: tn.clone(),
                        expr: TraitExprNode::Term {
                            trait_id: tid,
                            name: tn,
                            negated: false,
                        },
                    });
                }
            }
            make_sp_row_dual("特攻倍率", "Correction", lv_raw, lv_fmt, oc_raw, oc_fmt, &corr_cell, "%", 10, None, cond, links)
        }
        "damageNpAndOrCheckIndividuality" => {
            let (lv_raw, lv_fmt) = extract_corr(lv_svals);
            let (oc_raw, oc_fmt) = extract_corr(oc_svals);
            let and_or_2d = extract_trait_2d_refs(s0.get("AndOrCheckIndividualityList"));
            let mut links = Vec::new();
            let cond = if !and_or_2d.is_empty() {
                format_trait_2d_groups(&and_or_2d, lookup, false).map(|txt| {
                    let full = format!("对〔{txt}〕特攻");
                    if let Some(expr) = build_trait_expr_from_2d_groups(&and_or_2d, lookup) {
                        links.push(WikiTraitLink {
                            slot: "condition".to_string(),
                            text: full.clone(),
                            title: txt,
                            expr,
                        });
                    }
                    full
                })
            } else {
                let and_ids = extract_trait_ids(s0.get("AndCheckIndividualityList"));
                let or_ids = extract_trait_ids(s0.get("OrCheckIndividualityList"));
                let mut cond_parts: Vec<String> = Vec::new();
                if !and_ids.is_empty() {
                    let names = resolve_ids(&and_ids);
                    if !names.is_empty() {
                        cond_parts.push(format!("〔{}〕", names.join("·")));
                    }
                }
                if !or_ids.is_empty() {
                    let names = resolve_ids(&or_ids);
                    if !names.is_empty() {
                        if cond_parts.is_empty() {
                            cond_parts.push(format!("〔{}〕", names.join("/")));
                        } else {
                            cond_parts.push(format!("且含〔{}〕", names.join("/")));
                        }
                    }
                }
                let joined = (!cond_parts.is_empty()).then(|| format!("对{}特攻", cond_parts.join("")));
                if let Some(ref c) = joined {
                    let and_refs: Vec<TraitRef> = and_ids.iter().map(|&id| TraitRef { id, negative: false }).collect();
                    let or_refs: Vec<TraitRef> = or_ids.iter().map(|&id| TraitRef { id, negative: false }).collect();
                    let and_expr = build_trait_expr_from_refs(&and_refs, true, lookup);
                    let or_expr = build_trait_expr_from_refs(&or_refs, false, lookup);
                    let combined = match (and_expr, or_expr) {
                        (Some(ae), Some(oe)) => {
                            let mut children = Vec::new();
                            match ae {
                                TraitExprNode::Group { op, negated: false, children: inner } if op == "and" => children.extend(inner),
                                other => children.push(other),
                            }
                            children.push(oe);
                            Some(TraitExprNode::Group {
                                op: "and".to_string(),
                                negated: false,
                                children,
                            })
                        }
                        (Some(ae), None) => Some(ae),
                        (None, Some(oe)) => Some(oe),
                        (None, None) => None,
                    };
                    if let Some(expr) = combined {
                        links.push(WikiTraitLink {
                            slot: "condition".to_string(),
                            text: c.clone(),
                            title: c
                                .trim_start_matches('对')
                                .trim_end_matches("特攻")
                                .trim_matches(|ch| ch == '〔' || ch == '〕')
                                .to_string(),
                            expr,
                        });
                    }
                }
                joined
            };
            make_sp_row_dual("特攻倍率", "Correction", lv_raw, lv_fmt, oc_raw, oc_fmt, &corr_cell, "%", 10, None, cond, links)
        }
        "damageNpIndividualSum" => {
            let target_ids = extract_trait_ids(s0.get("TargetList"));
            let names = resolve_ids(&target_ids);
            let scope = if s0.get("Target").and_then(|x| x.as_i64()) == Some(0) {
                "自身"
            } else {
                "敌方"
            };
            let cond = (!names.is_empty()).then(|| format!("按{scope}〔{}〕数量特攻", names.join("/")));
            let mut links = Vec::new();
            if let Some(ref c) = cond {
                let trefs: Vec<TraitRef> = target_ids.iter().map(|&id| TraitRef { id, negative: false }).collect();
                if let Some(expr) = build_trait_expr_from_refs(&trefs, false, lookup) {
                    links.push(WikiTraitLink {
                        slot: "condition".to_string(),
                        text: c.clone(),
                        title: names.join("/"),
                        expr,
                    });
                }
            }
            let max_cnt = s0
                .get("ParamAddMaxCount")
                .and_then(|x| x.as_i64())
                .filter(|&c| c > 0);
            let has_corr = lv_svals
                .iter()
                .chain(oc_svals.iter())
                .any(|m| m.get("Correction").and_then(|x| x.as_i64()).is_some_and(|c| c > 0));
            let v2_0 = s0.get("Value2").and_then(|x| x.as_i64()).unwrap_or(0);
            // Case A: base Value2 + per-stack Correction (checks ANY lv/oc entry for Correction > 0!)
            if has_corr {
                let fmt_cell = |m: &Map<String, Value>| -> String {
                    let c = m.get("Correction").and_then(|x| x.as_i64()).unwrap_or(0);
                    let v2 = m.get("Value2").and_then(|x| x.as_i64()).unwrap_or(1000);
                    if v2 != 1000 && v2 > 0 {
                        format!("{}+N×{}", format_percent(v2, 10.0), format_percent(c, 10.0))
                    } else if c > 0 {
                        format!("+{}/项", format_percent(c, 10.0))
                    } else {
                        "—".to_string()
                    }
                };
                let extract_sum = |series: &[Map<String, Value>]| -> (Vec<Option<i64>>, Vec<String>) {
                    let raw: Vec<Option<i64>> = series
                        .iter()
                        .map(|m| m.get("Correction").and_then(|x| x.as_i64()).filter(|&c| c > 0))
                        .collect();
                    let fmt: Vec<String> = series.iter().map(fmt_cell).collect();
                    (raw, fmt)
                };
                let (lv_raw, lv_fmt) = extract_sum(lv_svals);
                let (oc_raw, oc_fmt) = extract_sum(oc_svals);
                return make_sp_row_dual(
                    "特攻倍率",
                    "Correction",
                    lv_raw,
                    lv_fmt,
                    oc_raw,
                    oc_fmt,
                    &fmt_cell,
                    "%",
                    10,
                    max_cnt.map(|c| format!("上限{c}项")),
                    cond,
                    links,
                );
            }
            // Case B: direct special attack multiplier in Value2 (e.g. 1500..2000 -> 150%~200% OC)
            let _ = v2_0;
            let v2_cell = |m: &Map<String, Value>| -> String {
                m.get("Value2")
                    .and_then(|x| x.as_i64())
                    .filter(|&v| v > 0 && v != 1000)
                    .map(|v| format_percent(v, 10.0))
                    .unwrap_or_else(|| "—".to_string())
            };
            let extract_v2 = |series: &[Map<String, Value>]| -> (Vec<Option<i64>>, Vec<String>) {
                let raw: Vec<Option<i64>> = series
                    .iter()
                    .map(|m| m.get("Value2").and_then(|x| x.as_i64()).filter(|&v| v > 0 && v != 1000))
                    .collect();
                let fmt: Vec<String> = series.iter().map(v2_cell).collect();
                (raw, fmt)
            };
            let (lv_raw, lv_fmt) = extract_v2(lv_svals);
            let (oc_raw, oc_fmt) = extract_v2(oc_svals);
            make_sp_row_dual(
                "特攻倍率",
                "Value2",
                lv_raw,
                lv_fmt,
                oc_raw,
                oc_fmt,
                &v2_cell,
                "%",
                10,
                max_cnt.map(|c| format!("上限{c}项")),
                cond,
                links,
            )
        }
        "damageNpRare" => {
            let (lv_raw, lv_fmt) = extract_corr(lv_svals);
            let (oc_raw, oc_fmt) = extract_corr(oc_svals);
            let rarities: Vec<String> = s0
                .get("TargetRarityList")
                .and_then(|x| x.as_array())
                .map(|arr| {
                    arr.iter()
                        .filter_map(|v| v.as_i64())
                        .map(|r| format!("{r}★"))
                        .collect()
                })
                .unwrap_or_default();
            let cond = (!rarities.is_empty()).then(|| format!("对〔{}〕特攻", rarities.join("/")));
            make_sp_row_dual("特攻倍率", "Correction", lv_raw, lv_fmt, oc_raw, oc_fmt, &corr_cell, "%", 10, None, cond, Vec::new())
        }
        "damageNpHpratioLow" => {
            let tgt_cell = |m: &Map<String, Value>| -> String {
                m.get("Target")
                    .and_then(|x| x.as_i64())
                    .filter(|&t| t > 0)
                    .map(|t| format!("+{}", format_percent(t, 10.0)))
                    .unwrap_or_else(|| "—".to_string())
            };
            let extract_tgt = |series: &[Map<String, Value>]| -> (Vec<Option<i64>>, Vec<String>) {
                let raw: Vec<Option<i64>> = series
                    .iter()
                    .map(|m| m.get("Target").and_then(|x| x.as_i64()).filter(|&t| t > 0))
                    .collect();
                let fmt: Vec<String> = series.iter().map(tgt_cell).collect();
                (raw, fmt)
            };
            let (lv_raw, lv_fmt) = extract_tgt(lv_svals);
            let (oc_raw, oc_fmt) = extract_tgt(oc_svals);
            make_sp_row_dual(
                "低血追加倍率",
                "Target",
                lv_raw,
                lv_fmt,
                oc_raw,
                oc_fmt,
                &tgt_cell,
                "%",
                10,
                None,
                Some("HP越低越高".to_string()),
                Vec::new(),
            )
        }
        "damageNpBattlePointPhase" => {
            let bp_id = s0.get("Target").and_then(|x| x.as_i64()).unwrap_or(0);
            let bp_cond = lookup
                .battle_point_names
                .get(&bp_id)
                .map(|nm| format!("按〔{nm}〕阶段提升"))
                .unwrap_or_else(|| "按阶段提升".to_string());
            let bp_cell = |m: &Map<String, Value>| -> String {
                let c = m.get("Correction").and_then(|x| x.as_i64()).unwrap_or(0);
                let v2 = m.get("Value2").and_then(|x| x.as_i64()).unwrap_or(0);
                if v2 > 0 && v2 != 1000 && c > 0 {
                    format!("{}+N×{}", format_percent(v2, 10.0), format_percent(c, 10.0))
                } else if c > 0 {
                    format!("+{}/级", format_percent(c, 10.0))
                } else {
                    "—".to_string()
                }
            };
            let extract_bp = |series: &[Map<String, Value>]| -> (Vec<Option<i64>>, Vec<String>) {
                let raw: Vec<Option<i64>> = series
                    .iter()
                    .map(|m| m.get("Correction").and_then(|x| x.as_i64()).filter(|&c| c > 0))
                    .collect();
                let fmt: Vec<String> = series.iter().map(bp_cell).collect();
                (raw, fmt)
            };
            let (lv_raw, lv_fmt) = extract_bp(lv_svals);
            let (oc_raw, oc_fmt) = extract_bp(oc_svals);
            make_sp_row_dual(
                "阶段特攻加成",
                "Correction",
                lv_raw,
                lv_fmt,
                oc_raw,
                oc_fmt,
                &bp_cell,
                "%",
                10,
                None,
                Some(bp_cond),
                Vec::new(),
            )
        }
        _ => None,
    }
}

fn is_damage_np_func_type(ft: &str) -> bool {
    ft.starts_with("damageNp") || matches!(ft, "damageFuncType164" | "damageFuncType165")
}

#[allow(dead_code)]
fn format_func_value(func_type: &str, buff_type: &str, sval: &Map<String, Value>) -> Option<String> {
    let v = sval.get("Value").and_then(|x| x.as_i64());
    let rate = sval.get("Rate").and_then(|x| x.as_i64());

    if is_damage_np_func_type(func_type) {
        // Base NP multiplier only; D-class special attack multiplier & trait are emitted as a dedicated row right below!
        return v.map(|val| format_percent(val, 10.0));
    }

    if func_type == "gainNpFromOtherUsedNpValue" {
        return v.map(|val| format!("返还{}", format_percent(val, 10.0)));
    }
    if func_type.starts_with("gainNp") || func_type.starts_with("lossNp") {
        return v.map(|val| {
            let pct = format_percent(val, 100.0);
            if func_type == "gainNpCriticalstarSum" {
                format!("每星+{pct}")
            } else if func_type == "gainNpTargetSum"
                || func_type == "gainNpFromTargets"
                || func_type == "gainNpBuffIndividualSum"
                || func_type == "gainNpIndividualSum"
            {
                format!("每体+{pct}")
            } else {
                pct
            }
        });
    }

    match func_type {
        "gainMultiplyNp" | "lossMultiplyNp" => v.map(|val| format!("×{}", format_percent(val, 10.0))),
        "gainStar" | "lossStar" => v.map(|val| format!("{val}星")),
        "gainHp" | "lossHp" | "lossHpSafe" | "damageValue" | "damageValueSafe" | "damageValueSafeOnce" => {
            v.map(|val| format!("{val}"))
        }
        "gainHpFromTargets" => v
            .or_else(|| {
                sval.get("DependFuncVals")
                    .and_then(|d| d.get("Value"))
                    .and_then(|x| x.as_i64())
            })
            .map(|val| format!("每体+{val}")),
        "gainHpPer" | "lossHpPer" => v.map(|val| format_percent(val, 10.0)),
        "lossHpPerSafe" => v.map(|val| {
            if val >= 1000 {
                "HP降为1".to_string()
            } else {
                format_percent(val, 10.0)
            }
        }),
        "delayNpturn" => v.map(|val| format!("{val}格")),
        "hastenNpturn" => v.map(|val| format!("+{val}格")),
        "shortenSkill" | "extendBuffturn" => v.map(|val| format!("{val}回合")),
        "shortenBuffturn" => v.map(|val| format!("-{val}回合")),
        "extendUserEquipSkill" => v.map(|val| format!("+{val}回合")),
        "extendBuffcount" => v.map(|val| format!("+{val}次")),
        "shortenBuffcount" => v.map(|val| format!("-{val}次")),
        "instantDeath" | "forceInstantDeath" => rate.map(|r| format_percent(r.abs(), 10.0)),
        "transformServant" => Some("变身".to_string()),
        "moveToLastSubmember" => Some("退场".to_string()),
        "moveState" => Some("生效".to_string()),
        "displayBuffstring" => Some("随OC提升".to_string()),
        "addFieldChangeToField" => format_duration_hint(sval).or_else(|| Some("生效".to_string())),
        "cardReset" => Some("洗牌".to_string()),
        "fixCommandcard" => format_duration_hint(sval).or_else(|| Some("锁卡".to_string())),
        "addBattlePoint" => sval
            .get("BattlePointValue")
            .and_then(|x| x.as_i64())
            .map(|val| format!("+{val}")),
        "subBattlePoint" => sval
            .get("BattlePointValue")
            .and_then(|x| x.as_i64())
            .map(|val| format!("-{val}")),
        "addState"
        | "addStateShort"
        | "addStateToField"
        | "addStateShortToField"
        | "addStateUserEquipSkillAvailable"
        | "addStateShortUserEquipSkillAvailable" => {
            if matches!(buff_type, "changeCommandCardType" | "overwriteSvtCardType") {
                return match v {
                    Some(1) => Some("变为Arts".to_string()),
                    Some(2) => Some("变为Buster".to_string()),
                    Some(3) => Some("变为Quick".to_string()),
                    Some(4) => Some("变为Extra".to_string()),
                    _ => format_duration_hint(sval).or_else(|| Some("生效".to_string())),
                };
            }
            // Non-numeric / trait-ID / sub-skill-ID / binary state buffs:
            // Never divide internal IDs (e.g. trait ID 2355 or trigger skill ID 970937) by 10!
            if is_non_numeric_state_buff(buff_type) {
                if buff_type == "addIndividuality"
                    && sval.get("ShowState").and_then(|x| x.as_i64()) == Some(-1)
                    && v.unwrap_or(0) == 0
                {
                    return Some("触发".to_string());
                }
                return format_duration_hint(sval)
                    .or_else(|| {
                        rate.filter(|&r| r.abs() > 0 && r.abs() < 1000)
                            .map(|r| format!("概率{}", format_percent(r.abs(), 10.0)))
                    })
                    .or_else(|| Some("生效".to_string()));
            }

            if let Some(val) = v {
                if val == 0 {
                    return format_duration_hint(sval).or_else(|| {
                        rate.filter(|&r| r.abs() > 0 && r.abs() < 1000)
                            .map(|r| format!("概率{}", format_percent(r.abs(), 10.0)))
                    });
                }
                // Non-percent discrete stage / turn / multiplier / gauge / damage-cap buffs (NEVER divide by 10 -> 0.1%/0.4%!)
                match buff_type {
                    "upChagetd" => return Some(format!("+{val}阶段")),
                    "shortenSkillAfterUseSkill" | "shortenUserEquipSkill" => {
                        return Some(format!("冷却-{val}回合"));
                    }
                    "upNpturnval" => return Some(format!("充能+{val}")),
                    "downNpturnval" => return Some(format!("充能-{val}")),
                    "skillRankUp" => return Some(format!("等级+{val}")),
                    "multiattack" => return Some(format!("×{val}")),
                    "overwriteFixedDefenceDamage" => return Some(format!("上限{val}")),
                    "addMaxBattlePoint" => return Some(format!("+{val}")),
                    "subMaxBattlePoint" => return Some(format!("-{val}")),
                    _ if buff_type.contains("BattlePoint") => return Some(format!("{val}")),
                    _ => {}
                }
                // Exact integer buffs (flat HP, flat damage cut/plus, guts HP, stars, DoT), NOT per-mille percent.
                let is_flat_integer_buff = matches!(
                    buff_type,
                    "addDamage"
                        | "subDamage"
                        | "subSelfdamage"
                        | "addSelfdamage"
                        | "subFixedSelfdamage"
                        | "addSpecialdamage"
                        | "subSpecialdamage"
                        | "addFuncHpReduce"
                        | "subFuncHpReduce"
                        | "regainHp"
                        | "reduceHp"
                        | "addMaxhp"
                        | "subMaxhp"
                        | "addBaseHp"
                        | "guts"
                        | "shiftGuts"
                        | "upGutsHp"
                        | "downGutsHp"
                        | "upActionCount"
                        | "downActionCount"
                        | "extendActionCount"
                        | "regainStar"
                        | "reduceStar"
                        | "addStar"
                        | "poison"
                        | "burn"
                        | "curse"
                );
                if is_flat_integer_buff {
                    if matches!(buff_type, "regainStar" | "reduceStar" | "addStar") {
                        return Some(format!("{val}星"));
                    }
                    return Some(format!("{val}"));
                }
                if matches!(buff_type, "regainNp" | "lossNp" | "reduceNp" | "limitMaxNp" | "limitMinNp") {
                    return Some(format_percent(val, 100.0));
                }
                return Some(format_percent(val, 10.0));
            }
            format_duration_hint(sval).or_else(|| {
                rate.filter(|&r| r.abs() > 0 && r.abs() < 1000)
                    .map(|r| format!("概率{}", format_percent(r.abs(), 10.0)))
            })
        }
        "subState" => Some("解除".to_string()),
        _ => v
            .filter(|&x| x != 0 && x.abs() < 100_000)
            .map(|val| format!("{val}"))
            .or_else(|| format_duration_hint(sval)),
    }
}

fn func_label_cn_for_buff_with_known(
    bf: &Value,
    cur_buff: Option<&Value>,
    lookup: &RawLookupCache,
) -> (String, bool) {
    let lang = current_wiki_lang();
    let lang_region = wiki_lang_mapping_region(lang);
    let ft = bf.get("funcType").and_then(|x| x.as_str()).unwrap_or("");
    if let Some(b0) = cur_buff {
        if let Some(bname) = b0.get("name").and_then(|x| x.as_str()) {
            let btype = b0.get("type").and_then(|x| x.as_str()).unwrap_or("");
            let popup_raw = bf.get("funcPopupText").and_then(|x| x.as_str()).unwrap_or("");
            // FGO internal quirk (e.g. funcId 1646 on Hassan-i-Sabbah / King Hassan):
            // `avoidState` buff #518 has generic `name="弱体無効"` even though `funcPopupText="即死無効"`
            // and `tvals=[2122]`. Prefer the specific `funcPopupText` instead of misleading "弱化状态无效".
            let skip_generic_avoid_name = btype == "avoidState"
                && bname == "弱体無効"
                && !popup_raw.is_empty()
                && popup_raw != "なし"
                && popup_raw != bname;
            if !bname.is_empty() && bname != "なし" && !skip_generic_avoid_name {
                let (tr, hit) = translate_for_region(&lookup.mappings, "buff_names", bname, lang_region);
                if hit {
                    return (tr, true);
                }
                let (fp_tr, fp_hit) = translate_for_region(&lookup.mappings, "func_popuptext", bname, lang_region);
                if fp_hit {
                    return (fp_tr, true);
                }
                let (sk_tr, sk_hit) = translate_for_region(&lookup.mappings, "skill_names", bname, lang_region);
                if sk_hit {
                    return (sk_tr, true);
                }
                if lang != crate::app_lang::AppLang::ZhCn && !btype.is_empty() {
                    let typed = buff_type_label_cn(btype);
                    if typed != btype {
                        return (typed, true);
                    }
                }
                return (tr, true);
            }
        }
    }
    if let Some(popup) = bf.get("funcPopupText").and_then(|x| x.as_str()) {
        if !popup.is_empty() && popup != "なし" {
            let (tr, hit) = translate_for_region(&lookup.mappings, "func_popuptext", popup, lang_region);
            if hit {
                return (tr, true);
            }
            let (bn_tr, bn_hit) = translate_for_region(&lookup.mappings, "buff_names", popup, lang_region);
            if bn_hit {
                return (bn_tr, true);
            }
            return (tr, true);
        }
    }
    if ft == "damageNpCounter" {
        return (
            lang.pick("反击伤害倍率", "反擊傷害倍率", "Counter NP Damage", "カウンター宝具倍率", "반격 보구 배율")
                .to_string(),
            true,
        );
    }
    if is_damage_np_func_type(ft) {
        return (
            lang.pick("宝具倍率", "寶具倍率", "NP Damage", "宝具倍率", "보구 배율")
                .to_string(),
            true,
        );
    }
    if is_add_state_func_type(ft) {
        let bt = cur_buff
            .and_then(|b| b.get("type"))
            .and_then(|x| x.as_str())
            .unwrap_or("");
        if lang != crate::app_lang::AppLang::ZhCn {
            if is_trigger_buff_type(bt) {
                return (trigger_timing_cn(bt).to_string(), true);
            }
            let localized = buff_type_label_cn(bt);
            if !bt.is_empty() && localized != bt {
                return (localized, true);
            }
            let extra = match bt {
                "preventDeathByDamage" => Some(lang.pick("防致死", "防致死", "Prevent Death by Damage", "致死ダメージ無効", "치사 피해 무효")),
                "hpReduceToRegain" => Some(lang.pick("持续伤害转回复", "持續傷害轉回復", "Convert DoT to Heal", "スリップダメージを回復に変換", "지속 피해를 회복으로 전환")),
                "buffConvert" => Some(lang.pick("状态转换", "狀態轉換", "Convert Status", "状態変換", "상태 변환")),
                "overwriteBattleclass" => Some(lang.pick("职阶变更", "職階變更", "Change Class", "クラス変更", "클래스 변경")),
                "overwriteSubattribute" => Some(lang.pick("副属性变更", "副屬性變更", "Change Attribute", "属性変更", "속성 변경")),
                "overwriteSvtCardType" | "changeCommandCardType" => Some(lang.pick("指令卡类型变更", "指令卡類型變更", "Change Card Type", "カードタイプ変更", "커맨드 카드 타입 변경")),
                "addIndividuality" => Some(lang.pick("赋予特性", "賦予特性", "Grant Trait", "特性付与", "특성 부여")),
                "subIndividuality" => Some(lang.pick("解除特性", "解除特性", "Remove Trait", "特性解除", "특성 해제")),
                "fieldIndividuality" => Some(lang.pick("场地特性", "場地特性", "Field Trait", "フィールド特性", "필드 특성")),
                "subFieldIndividuality" | "toFieldSubIndividualityField" => Some(lang.pick("解除场地特性", "解除場地特性", "Remove Field Trait", "フィールド特性解除", "필드 특성 해제")),
                "toFieldChangeField" => Some(lang.pick("场地变更", "場地變更", "Change Field", "フィールド変更", "필드 변경")),
                "changeBgm" => Some(lang.pick("BGM变更", "BGM變更", "Change BGM", "BGM変更", "BGM 변경")),
                "fixCommandcard" => Some(lang.pick("指令卡锁定", "指令卡鎖定", "Lock Command Cards", "コマンドカード固定", "커맨드 카드 고정")),
                "avoidFunctionExecuteSelf" => Some(lang.pick("禁止自身效果发动", "禁止自身效果發動", "Disable Self Effect", "自身効果発動禁止", "자신 효과 발동 금지")),
                "donotNobleCondMismatch" => Some(lang.pick("宝具发动条件限制", "寶具發動條件限制", "NP Condition Lock", "宝具発動条件制限", "보구 발동 조건 제한")),
                "donotSkillSelect" => Some(lang.pick("技能选择封锁", "技能選擇封鎖", "Skill Selection Lock", "スキル選択封印", "스킬 선택 봉인")),
                "donotReplace" => Some(lang.pick("不可换人", "不可換人", "Cannot Order Change", "オーダーチェンジ不可", "오더 체인지 불가")),
                "avoidState" => Some(lang.pick("状态无效", "狀態無效", "Status Immunity", "状態無効", "상태 무효")),
                "skillRankUp" => Some(lang.pick("技能阶段提升", "技能階段提升", "Skill Rank Up", "スキル段階アップ", "스킬 단계 증가")),
                "tdTypeChangeArts" => Some(lang.pick("宝具变为Arts", "寶具變為Arts", "Change NP to Arts", "宝具をArtsに変更", "보구를 Arts로 변경")),
                "tdTypeChangeBuster" => Some(lang.pick("宝具变为Buster", "寶具變為Buster", "Change NP to Buster", "宝具をBusterに変更", "보구를 Buster로 변경")),
                "tdTypeChangeQuick" => Some(lang.pick("宝具变为Quick", "寶具變為Quick", "Change NP to Quick", "宝具をQuickに変更", "보구를 Quick으로 변경")),
                _ => None,
            };
            if let Some(lbl) = extra {
                return (lbl.to_string(), true);
            }
            if ft == "addFieldChangeToField" {
                return (lang.pick("场地变更", "場地變更", "Change Field", "フィールド変更", "필드 변경").to_string(), true);
            }
            return (if bt.is_empty() { ft.to_string() } else { bt.to_string() }, false);
        }
        let fallback = match bt {
            "preventDeathByDamage" => Some("防致死"),
            "subFuncHpReduce" => Some("自损HP减免"),
            "addFuncHpReduce" => Some("自损HP增加"),
            "gutsFunction" => Some("毅力触发效果"),
            "subSelfdamage" | "subFixedSelfdamage" => Some("被伤害减免"),
            "addDamage" => Some("伤害附加"),
            "subDamage" => Some("伤害减免"),
            "addSpecialdamage" => Some("特攻伤害附加"),
            "subSpecialdamage" => Some("特攻伤害减免"),
            "upAtk" => Some("攻击力提升"),
            "downAtk" => Some("攻击力下降"),
            "upDefence" => Some("防御力提升"),
            "downDefence" => Some("防御力下降"),
            "upCriticaldamage" => Some("暴击威力提升"),
            "downDefenceCriticaldamage" => Some("暴击防御下降"),
            "upNpdamage" => Some("宝具威力提升"),
            "downDefenceNpdamage" => Some("宝具防御下降"),
            "upTolerance" => Some("弱体耐性提升"),
            "downTolerance" => Some("弱体耐性下降"),
            "invincible" => Some("无敌"),
            "specialInvincible" => Some("对肃正防御"),
            "avoidance" => Some("回避"),
            "sureHit" | "breakAvoidance" => Some("必中"),
            "pierceInvincible" => Some("无敌贯通"),
            "pierceSpecialInvincible" => Some("无视对肃正防御"),
            "pierceDefence" => Some("无视防御"),
            "pierceSubdamage" => Some("无视减伤"),
            "hpReduceToRegain" => Some("持续伤害转回复"),
            "buffConvert" => Some("状态转换"),
            "overwriteBattleclass" => Some("职阶变更"),
            "overwriteSubattribute" => Some("副属性变更"),
            "overwriteSvtCardType" | "changeCommandCardType" => Some("指令卡类型变更"),
            "addIndividuality" => Some("赋予特性"),
            "subIndividuality" => Some("解除特性"),
            "fieldIndividuality" => Some("场地特性"),
            "subFieldIndividuality" | "toFieldSubIndividualityField" => Some("解除场地特性"),
            "toFieldChangeField" => Some("场地变更"),
            "changeBgm" => Some("BGM变更"),
            "fixCommandcard" => Some("指令卡锁定"),
            "avoidFunctionExecuteSelf" => Some("禁止自身效果发动"),
            "donotNobleCondMismatch" => Some("宝具发动条件限制"),
            "donotSkillSelect" => Some("技能选择封锁"),
            "donotReplace" => Some("不可换人"),
            "avoidState" => Some("状态无效"),
            "skillRankUp" => Some("技能阶段提升"),
            "tdTypeChangeArts" => Some("宝具变为Arts"),
            "tdTypeChangeBuster" => Some("宝具变为Buster"),
            "tdTypeChangeQuick" => Some("宝具变为Quick"),
            "limitMaxNp" => Some("NP上限限制"),
            "limitMinNp" => Some("NP下限限制"),
            "shiftGuts" | "shiftGutsRatio" => Some("毅力"),
            "downGutsHp" => Some("毅力回复量下降"),
            "addBaseHp" => Some("基础HP提升"),
            "upNpturnval" => Some("充能增加量提升"),
            "upActionCount" => Some("行动次数增加"),
            "downActionCount" => Some("行动次数减少"),
            "extendActionCount" => Some("行动次数延长"),
            "substituteInstantDeath" => Some("即死替身"),
            _ if is_trigger_buff_type(bt) => Some(trigger_timing_cn(bt)),
            _ => None,
        };
        if let Some(lbl) = fallback {
            return (lbl.to_string(), true);
        }
        if ft == "addFieldChangeToField" {
            return ("场地变更".to_string(), true);
        }
        return (if bt.is_empty() { ft.to_string() } else { bt.to_string() }, false);
    }
    if lang != crate::app_lang::AppLang::ZhCn {
        let localized = func_type_label_cn(ft);
        if localized != ft {
            return (localized, true);
        }
        let extra = match ft {
            "gainNpFromOtherUsedNpValue" => Some(lang.pick("NP返还", "NP返還", "Refund NP", "NPリチャージ", "NP 반환")),
            "gainMultiplyNp" => Some(lang.pick("NP倍率提升", "NP倍率提升", "Multiply NP Gain", "NP倍率アップ", "NP 배율 증가")),
            "lossMultiplyNp" => Some(lang.pick("NP倍率下降", "NP倍率下降", "Multiply NP Loss", "NP倍率ダウン", "NP 배율 감소")),
            "moveToLastSubmember" => Some(lang.pick("退场至后备", "退場至後備", "Move to Sub", "控えに移動", "후열로 이동")),
            "addFieldChangeToField" => Some(lang.pick("场地变更", "場地變更", "Change Field", "フィールド変更", "필드 변경")),
            "changeBgm" => Some(lang.pick("BGM变更", "BGM變更", "Change BGM", "BGM変更", "BGM 변경")),
            "eventDropUp" => Some(lang.pick("掉落数增加", "掉落數增加", "Drop Count Up", "ドロップ獲得数アップ", "드롭 수 증가")),
            "eventDropRateUp" => Some(lang.pick("掉落率提升", "掉落率提升", "Drop Rate Up", "ドロップ率アップ", "드롭률 증가")),
            "eventPointUp" | "eventPointRateUp" => Some(lang.pick("活动点数增加", "活動點數增加", "Event Points Up", "イベントポイント増加", "이벤트 포인트 증가")),
            "eventFortificationPointUp" => Some(lang.pick("筑城点数增加", "築城點數增加", "Fortification Points Up", "築城ポイント増加", "축성 포인트 증가")),
            "qpDropUp" => Some(lang.pick("QP掉落量提升", "QP掉落量提升", "QP Drop Up", "QP獲得量アップ", "QP 획득량 증가")),
            "qpUp" => Some(lang.pick("通关QP增加", "通關QP增加", "Quest Clear QP Up", "クエストクリアQP増加", "클리어 QP 증가")),
            "servantFriendshipUp" => Some(lang.pick("羁绊点数提升", "羈絆點數提升", "Bond Points Up", "絆ポイント増加", "인연 포인트 증가")),
            "userEquipExpUp" => Some(lang.pick("御主礼装经验提升", "御主禮裝經驗提升", "Mystic Code EXP Up", "魔術礼装EXP増加", "마술예장 경험치 증가")),
            "expUp" => Some(lang.pick("御主经验提升", "御主經驗提升", "Master EXP Up", "マスターEXP増加", "마스터 경험치 증가")),
            "friendPointUp" => Some(lang.pick("友情点增加", "友情點增加", "Friend Points Up", "フレンドポイント増加", "프렌드 포인트 증가")),
            "friendPointUpDuplicate" => Some(lang.pick("友情点增加（可叠加）", "友情點增加（可疊加）", "Friend Points Up (Stackable)", "フレンドポイント増加(重複可)", "프렌드 포인트 증가(중복 가능)")),
            "classDropUp" => Some(lang.pick("职阶掉落数增加", "職階掉落數增加", "Class Drop Count Up", "クラス別ドロップ数増加", "클래스 드롭 수 증가")),
            "enemyEncountRateUp" => Some(lang.pick("特定敌人出现率提升", "特定敵人出現率提升", "Enemy Appearance Rate Up", "敵出現率アップ", "특정 적 출현율 증가")),
            "enemyEncountCopyRateUp" => Some(lang.pick("特定敌人追加出现率提升", "特定敵人追加出現率提升", "Bonus Enemy Appearance Up", "敵追加出現率アップ", "특정 적 추가 출현율 증가")),
            "lastUsePlayerSkillCopy" => Some(lang.pick("复制上次使用的技能", "複製上次使用的技能", "Copy Last Used Skill", "直前のスキルをコピー", "직전 사용 스킬 복사")),
            "displayBuffstring" => Some(lang.pick("提示信息", "提示訊息", "Display Notice", "メッセージ表示", "안내 메시지")),
            _ => None,
        };
        if let Some(lbl) = extra {
            return (lbl.to_string(), true);
        }
        return (ft.to_string(), false);
    }
    let mapped = match ft {
        "gainNp"
        | "gainNpFromTargets"
        | "gainNpTargetSum"
        | "gainNpIndividualSum"
        | "gainNpBuffIndividualSum"
        | "gainNpCriticalstarSum" => Some("NP增加"),
        "gainNpFromOtherUsedNpValue" => Some("NP返还"),
        "gainMultiplyNp" => Some("NP倍率提升"),
        "lossMultiplyNp" => Some("NP倍率下降"),
        "lossNp" => Some("NP减少"),
        "absorbNpturn" => Some("吸收充能"),
        "gainStar" => Some("获得暴击星"),
        "lossStar" => Some("消耗暴击星"),
        "gainHp" | "gainHpPer" => Some("HP回复"),
        "gainHpFromTargets" => Some("吸收HP回复"),
        "lossHp" | "lossHpSafe" | "lossHpPer" | "lossHpPerSafe" => Some("HP减少"),
        "damageValue" | "damageValueSafe" | "damageValueSafeOnce" => Some("固定伤害"),
        "shortenSkill" => Some("技能冷却减少"),
        "extendSkill" => Some("技能冷却延长"),
        "shortenUserEquipSkill" => Some("御主技能冷却减少"),
        "extendUserEquipSkill" => Some("御主技能冷却延长"),
        "extendBuffturn" => Some("强化回合延长"),
        "shortenBuffturn" => Some("状态回合减少"),
        "extendBuffcount" => Some("强化次数增加"),
        "shortenBuffcount" => Some("状态次数减少"),
        "delayNpturn" => Some("充能减少"),
        "hastenNpturn" => Some("充能增加"),
        "instantDeath" => Some("即死效果"),
        "forceInstantDeath" => Some("强制即死"),
        "subState" => Some("解除状态"),
        "moveState" => Some("转移状态"),
        "replaceMember" => Some("换人效果"),
        "moveToLastSubmember" => Some("退场至后备"),
        "transformServant" => Some("形态变换"),
        "cardReset" => Some("指令卡重洗"),
        "fixCommandcard" => Some("锁定指令卡"),
        "addFieldChangeToField" => Some("场地变更"),
        "addBattlePoint" => Some("专属计量槽增加"),
        "subBattlePoint" => Some("专属计量槽减少"),
        "changeBgm" => Some("BGM变更"),
        "generateBattleSkillDrop" => Some("生成掉落技能"),
        // P0-6: All 14 CE farming / bond / QP / event drop funcTypes (+ eventPointRateUp)
        "eventDropUp" => Some("掉落数增加"),
        "eventDropRateUp" => Some("掉落率提升"),
        "eventPointUp" | "eventPointRateUp" => Some("活动点数增加"),
        "eventFortificationPointUp" => Some("筑城点数增加"),
        "qpDropUp" => Some("QP掉落量提升"),
        "qpUp" => Some("通关QP增加"),
        "servantFriendshipUp" => Some("羁绊点数提升"),
        "userEquipExpUp" => Some("御主礼装经验提升"),
        "expUp" => Some("御主经验提升"),
        "friendPointUp" => Some("友情点增加"),
        "friendPointUpDuplicate" => Some("友情点增加（可叠加）"),
        "classDropUp" => Some("职阶掉落数增加"),
        "enemyEncountRateUp" => Some("特定敌人出现率提升"),
        "enemyEncountCopyRateUp" => Some("特定敌人追加出现率提升"),
        "lastUsePlayerSkillCopy" => Some("复制上次使用的技能"),
        "displayBuffstring" => Some("提示信息"),
        _ => None,
    };
    match mapped {
        Some(lbl) => (lbl.to_string(), true),
        None => (ft.to_string(), false),
    }
}

fn func_label_cn_with_known(bf: &Value, lookup: &RawLookupCache) -> (String, bool) {
    func_label_cn_for_buff_with_known(bf, bf.pointer("/buffs/0"), lookup)
}

fn func_label_cn(bf: &Value, lookup: &RawLookupCache) -> String {
    func_label_cn_with_known(bf, lookup).0
}

/// Resolves human-readable trait / field / sub-attribute summaries for state buffs
/// mirroring Chaldea `func.dart:1038-1122` (including `guessTrait` from `buff.vals` /
/// `AddIndividualty` / `AddIndividualtyList` / `AddIndividualityEx` when `Value` is 0 or 9999).
fn resolve_trait_buff_summary(
    cur_buff: Option<&Value>,
    buff_type: &str,
    s0: Option<&Map<String, Value>>,
    lookup: &RawLookupCache,
) -> Option<(String, Option<WikiTraitLink>)> {
    let is_guess_trait = |v: i64| -> bool {
        (2000..3000).contains(&v)
            || (3050..4000).contains(&v)
            || (6000..7000).contains(&v)
            || v >= 10_000
    };
    let resolve_single_indiv = || -> Option<(i64, String)> {
        let val_opt = s0.and_then(|m| m.get("Value")).and_then(|x| x.as_i64());
        let mut chosen_tid = val_opt.filter(|&v| v > 0 && v != 9999);
        if chosen_tid.is_none() {
            // Chaldea guessTrait fallback when Value is 0 or 9999 (func.dart:1045-1061)
            if let Some(b0) = cur_buff {
                let bvals: Vec<i64> = extract_trait_ids(b0.get("vals"))
                    .into_iter()
                    .filter(|&v| is_guess_trait(v))
                    .collect();
                if bvals.len() == 1 {
                    chosen_tid = Some(bvals[0]);
                }
            }
            if chosen_tid.is_none() {
                if let Some(sv) = s0 {
                    for key in ["AddIndividualty", "AddIndividualtyList", "AddIndividualityEx"] {
                        let ids = extract_trait_ids(sv.get(key));
                        if let Some(first_guess) = ids.into_iter().find(|&v| is_guess_trait(v)) {
                            chosen_tid = Some(first_guess);
                            break;
                        }
                    }
                }
            }
        }
        let tid = chosen_tid?;
        if tid >= 90_000_000 {
            return None;
        }
        resolve_card_or_trait_name_cn(lookup, tid).map(|nm| (tid, nm))
    };
    let make_val_link = |tid: i64, tn: &str| -> Option<WikiTraitLink> {
        if !is_entity_filterable_trait_id(tid, lookup) {
            return None;
        }
        Some(WikiTraitLink {
            slot: "value".to_string(),
            text: format!("〔{tn}〕"),
            title: tn.to_string(),
            expr: TraitExprNode::Term {
                trait_id: tid,
                name: tn.to_string(),
                negated: false,
            },
        })
    };
    let resolve_list_with_ids = |key: &str| -> (Vec<String>, Vec<TraitRef>) {
        let Some(sv) = s0 else {
            return (Vec::new(), Vec::new());
        };
        let mut names = Vec::new();
        let mut refs = Vec::new();
        for tid in extract_trait_ids(sv.get(key)) {
            if tid <= 0 || tid >= 90_000_000 {
                continue;
            }
            if let Some(nm) = resolve_card_or_trait_name_cn(lookup, tid) {
                if !names.contains(&nm) {
                    names.push(nm);
                }
                if !refs.iter().any(|r: &TraitRef| r.id == tid) {
                    refs.push(TraitRef { id: tid, negative: false });
                }
            }
        }
        (names, refs)
    };
    let make_val_list_link = |names: &[String], refs: &[TraitRef]| -> Option<WikiTraitLink> {
        let expr = build_trait_expr_from_refs(refs, false, lookup)?;
        let joined = names.join("/");
        Some(WikiTraitLink {
            slot: "value".to_string(),
            text: format!("〔{joined}〕"),
            title: joined,
            expr,
        })
    };

    match buff_type {
        "addIndividuality" => resolve_single_indiv().map(|(tid, tn)| {
            let link = make_val_link(tid, &tn);
            (format!("赋予特性〔{tn}〕"), link)
        }),
        "subIndividuality" => resolve_single_indiv().map(|(tid, tn)| {
            let link = make_val_link(tid, &tn);
            (format!("解除特性〔{tn}〕"), link)
        }),
        "fieldIndividuality" => {
            if let Some((tid, tn)) = resolve_single_indiv() {
                let link = make_val_link(tid, &tn);
                Some((format!("场地特性〔{tn}〕"), link))
            } else {
                let (names, refs) = resolve_list_with_ids("FieldIndividuality");
                (!names.is_empty()).then(|| {
                    let link = make_val_list_link(&names, &refs);
                    (format!("场地特性〔{}〕", names.join("/")), link)
                })
            }
        }
        "subFieldIndividuality" | "toFieldSubIndividualityField" => {
            let (names, refs) = resolve_list_with_ids("TargetList");
            (!names.is_empty()).then(|| {
                let link = make_val_list_link(&names, &refs);
                (format!("解除场地特性〔{}〕", names.join("/")), link)
            })
        }
        "toFieldChangeField" => {
            let (names, refs) = resolve_list_with_ids("FieldIndividuality");
            (!names.is_empty()).then(|| {
                let link = make_val_list_link(&names, &refs);
                (format!("变更为〔{}〕场地", names.join("/")), link)
            })
        }
        "overwriteSubattribute" => {
            let attri = s0.and_then(|m| m.get("Value")).and_then(|x| x.as_i64())?;
            let (name, trait_id) = match attri {
                1 => ("人", Some(202)),
                2 => ("天", Some(200)),
                3 => ("地", Some(201)),
                4 => ("星", Some(203)),
                5 => ("兽", Some(204)),
                10 => ("虚", None),
                _ => return Some((format!("副属性变更为〔#{attri}〕"), None)),
            };
            let link = trait_id.and_then(|tid| make_val_link(tid, name));
            Some((format!("副属性变更为〔{name}〕"), link))
        }
        _ => None,
    }
}

const MAX_TRIGGER_DEPTH: u8 = 6;
const MAX_TRIGGER_NODES: usize = 24;

struct TriggerContext {
    path: Vec<i64>,
    depth: u8,
    remaining_nodes: usize,
}

impl TriggerContext {
    fn new(root_skill_id: Option<i64>) -> Self {
        let mut path = Vec::with_capacity(8);
        if let Some(id) = root_skill_id.filter(|&id| id > 0) {
            path.push(id);
        }
        Self {
            path,
            depth: 0,
            remaining_nodes: MAX_TRIGGER_NODES,
        }
    }
}

fn trigger_timing_cn(buff_type: &str) -> &'static str {
    let lang = current_wiki_lang();
    let (zh_cn, zh_tw, en, ja, ko) = match buff_type {
        "delayFunction" => ("延迟发动", "延遲發動", "Delayed Trigger", "遅延発動", "지연 발동"),
        "gutsFunction" => ("毅力触发", "毅力觸發", "On Guts Trigger", "ガッツ発動時", "거츠 발동 시"),
        "gutsBeforeFunction" => ("毅力发动前触发", "毅力發動前觸發", "Before Guts Trigger", "ガッツ発動前", "거츠 발동 전"),
        "multiGutsFunction" => ("复数毅力触发", "複數毅力觸發", "On Multi-Guts", "複数ガッツ発動時", "복수 거츠 발동 시"),
        "multiGutsBeforeFunction" => ("复数毅力发动前触发", "複數毅力發動前觸發", "Before Multi-Guts", "複数ガッツ発動前", "복수 거츠 발동 전"),
        "attackAfterFunction" => ("攻击后触发", "攻擊後觸發", "After Attack", "攻撃後発動", "공격 후 발동"),
        "attackAfterFunctionMainOnly" => ("主动攻击后触发", "主動攻擊後觸發", "After Active Attack", "能動攻撃後発動", "능동 공격 후 발동"),
        "attackBeforeFunction" => ("攻击前触发", "攻擊前觸發", "Before Attack", "攻撃前発動", "공격 전 발동"),
        "attackBeforeFunctionMainOnly" => ("主动攻击前触发", "主動攻擊前觸發", "Before Active Attack", "能動攻撃前発動", "능동 공격 전 발동"),
        "attackPhaseStartFunction" => ("攻击阶段开始触发", "攻擊階段開始觸發", "On Attack Phase Start", "攻撃フェイズ開始時", "공격 페이즈 시작 시"),
        "commandattackAfterFunction" => ("普攻后触发", "普攻後觸發", "After Normal Attack", "通常攻撃後発動", "일반 공격 후 발동"),
        "commandattackAfterFunctionMainOnly" => ("主动普攻后触发", "主動普攻後觸發", "After Active Normal Attack", "能動通常攻撃後発動", "능동 일반 공격 후 발동"),
        "commandattackBeforeFunction" => ("普攻前触发", "普攻前觸發", "Before Normal Attack", "通常攻撃前発動", "일반 공격 전 발동"),
        "commandattackBeforeFunctionMainOnly" => ("主动普攻前触发", "主動普攻前觸發", "Before Active Normal Attack", "能動通常攻撃前発動", "능동 일반 공격 전 발동"),
        "commandcodeattackBeforeFunction" | "commandcodeattackBeforeFunctionMainOnly" => ("刻印卡攻击前触发", "刻印卡攻擊前觸發", "Before CC Card Attack", "刻印カード攻撃前", "커맨드 코드 공격 전"),
        "commandcodeattackAfterFunction" | "commandcodeattackAfterFunctionMainOnly" => ("刻印卡攻击后触发", "刻印卡攻擊後觸發", "After CC Card Attack", "刻印カード攻撃後", "커맨드 코드 공격 후"),
        "damageFunction" => ("受击后触发", "受擊後觸發", "On Taking Damage", "被ダメージ時", "피격 시"),
        "deadFunction" => ("退场时触发", "退場時觸發", "On Defeat", "退場時", "퇴장 시"),
        "multiDeadFunction" => ("复数退场时触发", "複數退場時觸發", "On Multi-Defeat", "複数退場時", "복수 퇴장 시"),
        "deadattackFunction" => ("击破敌人时触发", "擊破敵人時觸發", "On Defeating Enemy", "敵撃破時", "적 격파 시"),
        "selfturnstartFunction" => ("己方回合开始触发", "己方回合開始觸發", "On Ally Turn Start", "味方ターン開始時", "아군 턴 시작 시"),
        "selfturnendFunction" => ("己方回合结束触发", "己方回合結束觸發", "On Ally Turn End", "味方ターン終了時", "아군 턴 종료 시"),
        "selfturnprogressFunction" => ("己方回合经过触发", "己方回合經過觸發", "On Ally Turn Elapsed", "味方ターン経過時", "아군 턴 경과 시"),
        "lastSelfturnprogressFunction" => ("倒计时结束触发", "倒數計時結束觸發", "On Countdown End", "カウント終了時", "카운트 종료 시"),
        "turnendFunction" => ("回合结束触发", "回合結束觸發", "On Turn End", "ターン終了時", "턴 종료 시"),
        "entryFunction" => ("登场时触发", "登場時觸發", "On Entry", "登場時", "등장 시"),
        "stepInAfterFunction" => ("进场后触发", "進場後觸發", "After Step-In", "入場後", "입장 후"),
        "wavestartFunction" | "waveStartFunction" => ("波次开始触发", "波次開始觸發", "On Wave Start", "Wave開始時", "웨이브 시작 시"),
        "wavestartAnimationBeforeFunction" => ("波次动画前触发", "波次動畫前觸發", "Before Wave Intro", "Wave開始演出前", "웨이브 연출 전"),
        "battlestartFunction" | "battleStartFunction" => ("战斗开始触发", "戰鬥開始觸發", "On Battle Start", "バトル開始時", "배틀 시작 시"),
        "continueFunction" => ("续关时触发", "續關時觸發", "On Continue", "コンティニュー時", "컨티뉴 시"),
        "comboStartFunction" => ("连锁开始触发", "連鎖開始觸發", "On Chain Start", "チェイン開始時", "체인 시작 시"),
        "comboEndFunction" => ("连锁结束触发", "連鎖結束觸發", "On Chain End", "チェイン終了時", "체인 종료 시"),
        "npattackPrevBuff" => ("宝具前触发", "寶具前觸發", "Before NP", "宝具前発動", "보구 전 발동"),
        "treasureDeviceBeforeFunction" => ("宝具攻击前触发", "寶具攻擊前觸發", "Before NP Attack", "宝具攻撃前", "보구 공격 전"),
        "otherTreasureDevicePreBeforeFunction" => ("他人宝具发动前触发", "他人寶具發動前觸發", "Before Other NP", "味方宝具発動前", "타인 보구 발동 전"),
        "treasureDeviceAfterFunction" | "npattackAfterFunction" => ("宝具攻击后触发", "寶具攻擊後觸發", "After NP Attack", "宝具攻撃後", "보구 공격 후"),
        "treasureDeviceAfterFunctionMainOnly" => ("主动宝具攻击后触发", "主動寶具攻擊後觸發", "After Active NP Attack", "能動宝具攻撃後", "능동 보구 공격 후"),
        "treasureDevicePostAfterFunction" => ("宝具结束后触发", "寶具結束後觸發", "After NP Ends", "宝具終了後", "보구 종료 후"),
        "skillBeforeFunction" => ("技能使用前触发", "技能使用前觸發", "Before Skill Use", "スキル使用前", "스킬 사용 전"),
        "skillAfterFunction" => ("技能使用后触发", "技能使用後觸發", "After Skill Use", "スキル使用後", "스킬 사용 후"),
        "skillAfterFunctionMainOnly" => ("主动技能使用后触发", "主動技能使用後觸發", "After Active Skill Use", "能動スキル使用後", "능동 스킬 사용 후"),
        "skillTargetedBeforeFunction" => ("成为技能目标前触发", "成為技能目標前觸發", "Before Targeted by Skill", "スキル対象選択前", "스킬 대상 지정 전"),
        "confirmCommandFunction" => ("选卡确认时触发", "選卡確認時觸發", "On Card Selection", "カード選択確定時", "카드 선택 확정 시"),
        "functionedFunction" => ("受效果作用后触发", "受效果作用後觸發", "After Effect Applied", "効果付与後", "효과 적용 후"),
        "fieldIndividualityChangedFunction" => ("场地特性变更时触发", "場地特性變更時觸發", "On Field Trait Change", "フィールド特性変化時", "필드 특성 변경 시"),
        "classboardCommandSpellAfterFunction" => ("星盘令咒使用后触发", "星盤令咒使用後觸發", "After Command Spell", "令呪使用後", "령주 사용 후"),
        "counterFunction" => ("反击触发", "反擊觸發", "Counter Trigger", "反撃発動", "반격 발동"),
        "reflectionFunction" => ("反射触发", "反射觸發", "Reflect Trigger", "反射発動", "반사 발동"),
        "substituteInstantDeath" => ("即死替身触发", "即死替身觸發", "On Death Substitute", "即死身代わり発動", "즉사 대신 발동"),
        _ => ("触发效果", "觸發效果", "Triggered Effect", "トリガー効果", "트리거 효과"),
    };
    lang.pick(zh_cn, zh_tw, en, ja, ko)
}

pub(crate) fn is_trigger_buff_type(buff_type: &str) -> bool {
    (buff_type.contains("Function") && buff_type != "avoidFunctionExecuteSelf")
        || matches!(buff_type, "npattackPrevBuff" | "substituteInstantDeath")
}

fn is_non_numeric_state_buff(buff_type: &str) -> bool {
    is_trigger_buff_type(buff_type)
        || buff_type.contains("Invincible")
        || buff_type == "invincible"
        || buff_type.starts_with("avoid")
        || buff_type.starts_with("tdTypeChange")
        || buff_type.starts_with("toField")
        || buff_type.starts_with("subField")
        || buff_type.starts_with("donot")
        || matches!(
            buff_type,
            "addIndividuality"
                | "subIndividuality"
                | "fieldIndividuality"
                | "sureHit"
                | "stun"
                | "preventDeathByDamage"
                | "breakAvoidance"
                | "pierceDefence"
                | "pierceSubdamage"
                | "hpReduceToRegain"
                | "buffConvert"
                | "overwriteBattleclass"
                | "overwriteSubattribute"
                | "changeBgm"
                | "fixCommandcard"
        )
}

fn expand_single_triggered_sub_skill_with_perspective(
    sub_id: i64,
    timing: &str,
    sub_levels: &[usize],
    mark_sub_as_oc: bool,
    is_np_target: bool,
    show_player: bool,
    show_enemy: bool,
    lookup: &RawLookupCache,
    ctx: &mut TriggerContext,
) -> (TriggerMeta, Vec<SkillEffectRow>) {
    let sub_skill_opt = if is_np_target {
        lookup.base_tds.get(&sub_id)
    } else {
        lookup.base_skills.get(&sub_id)
    };
    let name_cat = if is_np_target { "td_names" } else { "skill_names" };
    let skill_name = sub_skill_opt
        .and_then(|s| s.get("name"))
        .and_then(|x| x.as_str())
        .map(|s| s.trim())
        .filter(|s| !s.is_empty() && *s != "なし")
        .map(|orig| translate_for_region(&lookup.mappings, name_cat, orig, "cn").0);

    if ctx.path.contains(&sub_id) {
        return (
            TriggerMeta {
                timing: timing.to_string(),
                skill_id: sub_id,
                skill_ids: Vec::new(),
                skill_name,
                levels: sub_levels.to_vec(),
                state: "cycle".to_string(),
            },
            Vec::new(),
        );
    }
    if ctx.depth >= MAX_TRIGGER_DEPTH || ctx.remaining_nodes == 0 {
        return (
            TriggerMeta {
                timing: timing.to_string(),
                skill_id: sub_id,
                skill_ids: Vec::new(),
                skill_name,
                levels: sub_levels.to_vec(),
                state: "truncated".to_string(),
            },
            Vec::new(),
        );
    }
    let Some(sub_skill) = sub_skill_opt else {
        return (
            TriggerMeta {
                timing: timing.to_string(),
                skill_id: sub_id,
                skill_ids: Vec::new(),
                skill_name: None,
                levels: sub_levels.to_vec(),
                state: "missing".to_string(),
            },
            Vec::new(),
        );
    };

    ctx.remaining_nodes = ctx.remaining_nodes.saturating_sub(1);
    ctx.path.push(sub_id);
    ctx.depth += 1;
    let children = build_skill_effects_inner_with_perspective(
        sub_skill,
        lookup,
        is_np_target,
        ctx,
        Some(sub_levels),
        mark_sub_as_oc,
        show_player,
        show_enemy,
    );
    ctx.depth -= 1;
    ctx.path.pop();

    (
        TriggerMeta {
            timing: timing.to_string(),
            skill_id: sub_id,
            skill_ids: Vec::new(),
            skill_name,
            levels: sub_levels.to_vec(),
            state: "resolved".to_string(),
        },
        children,
    )
}

#[allow(dead_code)]
fn expand_single_triggered_sub_skill(
    sub_id: i64,
    timing: &str,
    sub_levels: &[usize],
    mark_sub_as_oc: bool,
    lookup: &RawLookupCache,
    ctx: &mut TriggerContext,
) -> (TriggerMeta, Vec<SkillEffectRow>) {
    expand_single_triggered_sub_skill_with_perspective(
        sub_id,
        timing,
        sub_levels,
        mark_sub_as_oc,
        false,
        true,
        false,
        lookup,
        ctx,
    )
}

fn resolve_triggered_sub_effects(
    func_type: &str,
    buff_type: &str,
    raw_target: &str,
    show_player: bool,
    show_enemy: bool,
    lv_series: &[Map<String, Value>],
    oc_series: Option<&[Map<String, Value>]>,
    default_parent_oc: bool,
    lookup: &RawLookupCache,
    ctx: &mut TriggerContext,
) -> (Option<TriggerMeta>, Vec<SkillEffectRow>) {
    let is_func_trigger = func_type == "generateBattleSkillDrop";
    if !is_trigger_buff_type(buff_type) && !is_func_trigger {
        return (None, Vec::new());
    }
    let Some(first) = lv_series.first() else {
        return (None, Vec::new());
    };

    // Flip player/enemy perspective when trigger buff is placed on an enemy target (Chaldea func.dart:1816-1817)
    let is_enemy_target = raw_target.starts_with("enemy") && raw_target != "enemyOneNoTargetNoAction";
    let child_show_player = if is_enemy_target { show_enemy } else { show_player };
    let child_show_enemy = if is_enemy_target { show_player } else { show_enemy };

    // Special case 1: `counterFunction` (CounterId / CounterLv / CounterOc / UseAttack / UseTreasureDevice)
    if buff_type == "counterFunction" {
        if first.get("UseAttack").and_then(|x| x.as_i64()) == Some(1) {
            // Card counter handled as special_override (`以{card}指令卡反击`); not a skill ID!
            return (None, Vec::new());
        }
        let is_np_target = first.get("UseTreasureDevice").and_then(|x| x.as_i64()) == Some(1);
        let read_cid = |m: &Map<String, Value>| -> Option<i64> {
            m.get("CounterId").and_then(|x| x.as_i64()).filter(|&id| id > 0)
        };
        let read_clv = |m: &Map<String, Value>| -> usize {
            m.get("CounterLv")
                .and_then(|x| x.as_i64())
                .filter(|&v| v > 0)
                .unwrap_or(1) as usize
        };
        let Some(cid) = lv_series
            .iter()
            .filter_map(read_cid)
            .next()
            .or_else(|| oc_series.and_then(|s| s.iter().filter_map(read_cid).next()))
        else {
            return (None, Vec::new());
        };
        let counter_ocs: Vec<i64> = {
            let lv_ocs: Vec<i64> = lv_series
                .iter()
                .filter_map(|m| m.get("CounterOc").and_then(|x| x.as_i64()).filter(|&v| v > 0))
                .collect();
            let oc_ocs: Vec<i64> = oc_series
                .map(|s| {
                    s.iter()
                        .filter_map(|m| m.get("CounterOc").and_then(|x| x.as_i64()).filter(|&v| v > 0))
                        .collect()
                })
                .unwrap_or_default();
            if oc_ocs.len() >= 2 && oc_ocs.windows(2).any(|w| w[0] != w[1]) {
                oc_ocs
            } else {
                lv_ocs
            }
        };
        let oc_label: Option<String> = if counter_ocs.is_empty() {
            None
        } else if counter_ocs.windows(2).any(|w| w[0] != w[1]) {
            Some(format!("OC{}~{}", counter_ocs[0], counter_ocs.last().unwrap()))
        } else {
            Some(format!("OC{}", counter_ocs[0]))
        };
        let timing = match (is_np_target, oc_label) {
            (true, Some(oc)) => format!("宝具反击触发({oc})"),
            (true, None) => "宝具反击触发".to_string(),
            (false, Some(oc)) => format!("反击触发({oc})"),
            (false, None) => "反击触发".to_string(),
        };
        let lv_lvs: Vec<usize> = lv_series.iter().map(read_clv).collect();
        let lv_varies = lv_lvs.len() >= 2 && lv_lvs.windows(2).any(|w| w[0] != w[1]);
        let oc_lvs: Vec<usize> = oc_series
            .map(|s| s.iter().map(read_clv).collect())
            .unwrap_or_default();
        let oc_varies = oc_lvs.len() >= 2 && oc_lvs.windows(2).any(|w| w[0] != w[1]);
        let (sub_levels, mark_as_oc) = if oc_varies && !lv_varies {
            (oc_lvs, true)
        } else if lv_varies {
            (lv_lvs, default_parent_oc)
        } else {
            (vec![lv_lvs.first().copied().unwrap_or(1)], false)
        };
        let (meta, children) = expand_single_triggered_sub_skill_with_perspective(
            cid,
            &timing,
            &sub_levels,
            mark_as_oc,
            is_np_target,
            child_show_player,
            child_show_enemy,
            lookup,
            ctx,
        );
        return (Some(meta), children);
    }

    // Special case 2: `substituteInstantDeath` (SubstituteSkillId + SubstituteRate/SubstituteSkillLv & ResistSkillId + ResistSkillLv across levels/OC)
    if buff_type == "substituteInstantDeath" {
        let sub_sid = lv_series
            .iter()
            .filter_map(|m| m.get("SubstituteSkillId").and_then(|x| x.as_i64()).filter(|&id| id > 0))
            .next()
            .or_else(|| {
                oc_series.and_then(|s| {
                    s.iter()
                        .filter_map(|m| m.get("SubstituteSkillId").and_then(|x| x.as_i64()).filter(|&id| id > 0))
                        .next()
                })
            });
        let res_sid = lv_series
            .iter()
            .filter_map(|m| m.get("ResistSkillId").and_then(|x| x.as_i64()).filter(|&id| id > 0))
            .next()
            .or_else(|| {
                oc_series.and_then(|s| {
                    s.iter()
                        .filter_map(|m| m.get("ResistSkillId").and_then(|x| x.as_i64()).filter(|&id| id > 0))
                        .next()
                })
            });
        let resolve_lv_series = |key: &str| -> (Vec<usize>, bool) {
            let read_lv = |m: &Map<String, Value>| -> usize {
                m.get(key)
                    .and_then(|x| x.as_i64())
                    .filter(|&v| v > 0)
                    .unwrap_or(1) as usize
            };
            let lv_lvs: Vec<usize> = lv_series.iter().map(read_lv).collect();
            let lv_varies = lv_lvs.len() >= 2 && lv_lvs.windows(2).any(|w| w[0] != w[1]);
            let oc_lvs: Vec<usize> = oc_series
                .map(|s| s.iter().map(read_lv).collect())
                .unwrap_or_default();
            let oc_varies = oc_lvs.len() >= 2 && oc_lvs.windows(2).any(|w| w[0] != w[1]);
            if oc_varies && !lv_varies {
                (oc_lvs, true)
            } else if lv_varies {
                (lv_lvs, default_parent_oc)
            } else {
                (vec![lv_lvs.first().copied().unwrap_or(1)], false)
            }
        };
        let sub_rate_label: Option<String> = {
            let lv_rates: Vec<i64> = lv_series
                .iter()
                .filter_map(|m| m.get("SubstituteRate").and_then(|x| x.as_i64()).filter(|&r| r > 0))
                .collect();
            let oc_rates: Vec<i64> = oc_series
                .map(|s| {
                    s.iter()
                        .filter_map(|m| m.get("SubstituteRate").and_then(|x| x.as_i64()).filter(|&r| r > 0))
                        .collect()
                })
                .unwrap_or_default();
            let rates = if oc_rates.len() >= 2 && oc_rates.windows(2).any(|w| w[0] != w[1]) {
                oc_rates
            } else {
                lv_rates
            };
            if rates.is_empty() {
                None
            } else if rates.windows(2).any(|w| w[0] != w[1]) {
                Some(format!(
                    "概率{}~{}",
                    format_percent(rates[0], 10.0),
                    format_percent(*rates.last().unwrap(), 10.0)
                ))
            } else if rates[0] < 1000 {
                Some(format!("概率{}", format_percent(rates[0], 10.0)))
            } else {
                None
            }
        };

        let mut all_children: Vec<SkillEffectRow> = Vec::new();
        let mut skill_ids: Vec<i64> = Vec::new();
        let mut primary_meta: Option<TriggerMeta> = None;
        let has_both = sub_sid.is_some() && res_sid.is_some();

        if let Some(sid) = sub_sid {
            let (sub_lvs, sub_is_oc) = resolve_lv_series("SubstituteSkillLv");
            let timing = match &sub_rate_label {
                Some(rl) => format!("即死替身触发({rl})"),
                None => "即死替身触发".to_string(),
            };
            let (meta, mut ch) = expand_single_triggered_sub_skill_with_perspective(
                sid,
                &timing,
                &sub_lvs,
                sub_is_oc,
                false,
                child_show_player,
                child_show_enemy,
                lookup,
                ctx,
            );
            if has_both {
                let tag = match &sub_rate_label {
                    Some(rl) => format!("替身触发({rl})"),
                    None => "替身触发".to_string(),
                };
                for row in &mut ch {
                    row.condition = match row.condition.take() {
                        Some(c) => Some(format!("{tag} · {c}")),
                        None => Some(tag.clone()),
                    };
                }
            }
            skill_ids.push(sid);
            primary_meta = Some(meta);
            all_children.extend(ch);
        }
        if let Some(rid) = res_sid {
            let (res_lvs, res_is_oc) = resolve_lv_series("ResistSkillLv");
            let (meta, mut ch) = expand_single_triggered_sub_skill_with_perspective(
                rid,
                "即死耐性触发",
                &res_lvs,
                res_is_oc,
                false,
                child_show_player,
                child_show_enemy,
                lookup,
                ctx,
            );
            if has_both {
                for row in &mut ch {
                    row.condition = match row.condition.take() {
                        Some(c) => Some(format!("耐性触发 · {c}")),
                        None => Some("耐性触发".to_string()),
                    };
                }
            }
            skill_ids.push(rid);
            if primary_meta.is_none() {
                primary_meta = Some(meta);
            }
            all_children.extend(ch);
        }
        if let Some(mut m) = primary_meta {
            if skill_ids.len() > 1 {
                m.skill_ids = skill_ids;
            }
            return (Some(m), all_children);
        }
        return (None, Vec::new());
    }

    let use_skill_id_key = first.get("SkillID").and_then(|x| x.as_i64()).is_some();
    let read_sub_id = |m: &Map<String, Value>| -> Option<i64> {
        (if use_skill_id_key {
            m.get("SkillID")
        } else {
            m.get("Value")
        })
        .and_then(|x| x.as_i64())
        .filter(|&id| id > 1000)
    };
    let read_sub_lv = |m: &Map<String, Value>| -> usize {
        (if use_skill_id_key {
            m.get("SkillLV")
        } else {
            m.get("Value2")
        })
        .and_then(|x| x.as_i64())
        .filter(|&v| v > 0)
        .unwrap_or(1) as usize
    };

    let lv_sub_ids: Vec<Option<i64>> = lv_series.iter().map(read_sub_id).collect();
    let oc_sub_ids: Vec<Option<i64>> = oc_series
        .map(|s| s.iter().map(read_sub_id).collect())
        .unwrap_or_default();
    let Some(first_sub_id) = lv_sub_ids
        .iter()
        .flatten()
        .copied()
        .next()
        .or_else(|| oc_sub_ids.iter().flatten().copied().next())
    else {
        return (None, Vec::new());
    };
    let timing = if is_func_trigger {
        "技能掉落触发"
    } else {
        trigger_timing_cn(buff_type)
    };

    // Check if different NP/skill levels OR different OC levels reference DIFFERENT sub-skill IDs
    let collect_distinct = |ids: &[Option<i64>]| -> Vec<i64> {
        let mut uniq = Vec::new();
        for id in ids.iter().flatten().copied() {
            if !uniq.contains(&id) {
                uniq.push(id);
            }
        }
        uniq
    };
    let distinct_lv_ids = collect_distinct(&lv_sub_ids);
    let distinct_oc_ids = collect_distinct(&oc_sub_ids);

    let (branch_ids_opt, branches_are_oc) = if distinct_lv_ids.len() >= 2 && lv_sub_ids.iter().all(|x| x.is_some()) {
        (Some(lv_sub_ids.iter().flatten().copied().collect::<Vec<i64>>()), false)
    } else if distinct_oc_ids.len() >= 2 && oc_sub_ids.iter().all(|x| x.is_some()) {
        (Some(oc_sub_ids.iter().flatten().copied().collect::<Vec<i64>>()), true)
    } else {
        (None, false)
    };

    if let Some(all_ids) = branch_ids_opt {
        let secondary_lvs: Vec<usize> = if branches_are_oc {
            lv_series.iter().map(read_sub_lv).collect()
        } else {
            oc_series
                .map(|s| s.iter().map(read_sub_lv).collect())
                .unwrap_or_default()
        };
        let secondary_lv_varies = secondary_lvs.len() >= 2 && secondary_lvs.windows(2).any(|w| w[0] != w[1]);
        let primary_series = if branches_are_oc {
            oc_series.unwrap_or(lv_series)
        } else {
            lv_series
        };
        let per_branch_sub_lvs: Vec<usize> = primary_series.iter().map(read_sub_lv).collect();

        let mut expanded_branches: Vec<(TriggerMeta, Vec<SkillEffectRow>)> = Vec::with_capacity(all_ids.len());
        for (idx, &sid) in all_ids.iter().enumerate() {
            let sub_lvs_slice: Vec<usize> = if secondary_lv_varies {
                secondary_lvs.clone()
            } else {
                vec![per_branch_sub_lvs.get(idx).copied().unwrap_or(1)]
            };
            let sub_is_oc = if branches_are_oc { !secondary_lv_varies } else { secondary_lv_varies };
            let (meta, children) = expand_single_triggered_sub_skill_with_perspective(
                sid,
                timing,
                &sub_lvs_slice,
                sub_is_oc,
                false,
                child_show_player,
                child_show_enemy,
                lookup,
                ctx,
            );
            expanded_branches.push((meta, children));
        }

        let first_meta = expanded_branches[0].0.clone();
        let all_resolved = expanded_branches.iter().all(|(m, _)| m.state == "resolved");
        let isomorphic = all_resolved
            && !expanded_branches[0].1.is_empty()
            && expanded_branches.iter().all(|(_, ch)| {
                ch.len() == expanded_branches[0].1.len()
                    && ch
                        .iter()
                        .zip(expanded_branches[0].1.iter())
                        .all(|(a, b)| a.func_id == b.func_id && a.func_type == b.func_type && a.target_type == b.target_type)
            });

        let merged_children = if isomorphic {
            let row_count = expanded_branches[0].1.len();
            let mut out_rows = Vec::with_capacity(row_count);
            for r_idx in 0..row_count {
                let mut base_row = expanded_branches[0].1[r_idx].clone();
                let first_vals: Vec<String> = expanded_branches
                    .iter()
                    .map(|(_, ch)| ch[r_idx].values.first().cloned().unwrap_or_else(|| "—".to_string()))
                    .collect();
                let varies_across_primary = first_vals.len() >= 2 && first_vals.windows(2).any(|w| w[0] != w[1]);
                let secondary_also_varies = secondary_lv_varies
                    && base_row.values.len() >= 2
                    && base_row.values.windows(2).any(|w| w[0] != w[1]);

                if varies_across_primary && secondary_also_varies {
                    // Both parent Lv AND OC vary on this sub-effect: build 2D [lv][oc] matrix so neither dimension is dropped!
                    let matrix: Vec<Vec<String>> = if branches_are_oc {
                        let lv_cnt = base_row.values.len();
                        (0..lv_cnt)
                            .map(|li| {
                                expanded_branches
                                    .iter()
                                    .map(|(_, ch)| ch[r_idx].values.get(li).cloned().unwrap_or_else(|| "—".to_string()))
                                    .collect()
                            })
                            .collect()
                    } else {
                        expanded_branches
                            .iter()
                            .map(|(_, ch)| ch[r_idx].values.clone())
                            .collect()
                    };
                    base_row.values = first_vals.clone();
                    base_row.is_oc = false;
                    if let Some(vm) = base_row.metrics.iter_mut().find(|m| m.key == "Value") {
                        vm.varies = true;
                        vm.is_oc = false;
                        vm.values = first_vals;
                        vm.matrix_values = matrix;
                    } else {
                        base_row.metrics.insert(
                            0,
                            EffectMetricRow {
                                key: "Value".to_string(),
                                label: "效果值".to_string(),
                                unit: String::new(),
                                divisor: 1,
                                is_oc: false,
                                varies: true,
                                values: first_vals,
                                raw_values: Vec::new(),
                                matrix_values: matrix,
                            },
                        );
                    }
                } else if varies_across_primary {
                    base_row.values = first_vals.clone();
                    base_row.is_oc = branches_are_oc;
                    let raw_vals: Vec<Option<i64>> = expanded_branches
                        .iter()
                        .map(|(_, ch)| {
                            ch[r_idx]
                                .metrics
                                .iter()
                                .find(|m| m.key == "Value")
                                .and_then(|m| m.raw_values.first().copied().flatten())
                        })
                        .collect();
                    if let Some(vm) = base_row.metrics.iter_mut().find(|m| m.key == "Value") {
                        vm.varies = true;
                        vm.is_oc = branches_are_oc;
                        vm.values = first_vals;
                        vm.raw_values = raw_vals;
                    } else {
                        base_row.metrics.insert(
                            0,
                            EffectMetricRow {
                                key: "Value".to_string(),
                                label: "效果值".to_string(),
                                unit: String::new(),
                                divisor: 1,
                                is_oc: branches_are_oc,
                                varies: true,
                                values: first_vals,
                                raw_values: raw_vals,
                                matrix_values: Vec::new(),
                            },
                        );
                    }
                }
                out_rows.push(base_row);
            }
            out_rows
        } else {
            // Non-isomorphic branches: keep every distinct level/OC branch explicitly labeled
            let mut out_rows = Vec::new();
            for (idx, (_, ch)) in expanded_branches.into_iter().enumerate() {
                for mut row in ch {
                    let lv_tag = if branches_are_oc {
                        format!("OC{}", idx + 1)
                    } else {
                        format!("Lv.{}", idx + 1)
                    };
                    row.condition = match row.condition {
                        Some(c) => Some(format!("{lv_tag} · {c}")),
                        None => Some(lv_tag),
                    };
                    out_rows.push(row);
                }
            }
            out_rows
        };

        let mut meta = first_meta;
        meta.skill_ids = all_ids;
        return (Some(meta), merged_children);
    }

    // Single sub-skill ID across all levels: handle OC-only, Lv-only, AND simultaneous Lv+OC scaling!
    let lv_lvs: Vec<usize> = lv_series.iter().map(read_sub_lv).collect();
    let lv_varies = lv_lvs.len() >= 2 && lv_lvs.windows(2).any(|w| w[0] != w[1]);
    let oc_lvs: Vec<usize> = oc_series
        .map(|s| s.iter().map(read_sub_lv).collect())
        .unwrap_or_default();
    let oc_varies = oc_lvs.len() >= 2 && oc_lvs.windows(2).any(|w| w[0] != w[1]);

    if lv_varies && oc_varies {
        let (meta, mut lv_children) = expand_single_triggered_sub_skill_with_perspective(
            first_sub_id,
            timing,
            &lv_lvs,
            false,
            false,
            child_show_player,
            child_show_enemy,
            lookup,
            ctx,
        );
        let (_, oc_children) = expand_single_triggered_sub_skill_with_perspective(
            first_sub_id,
            timing,
            &oc_lvs,
            true,
            false,
            child_show_player,
            child_show_enemy,
            lookup,
            ctx,
        );
        if lv_children.len() == oc_children.len() {
            for (lr, or) in lv_children.iter_mut().zip(oc_children.iter()) {
                for om in &or.metrics {
                    if om.varies && !lr.metrics.iter().any(|m| m.key == om.key && m.is_oc) {
                        let mut om_clone = om.clone();
                        om_clone.is_oc = true;
                        lr.metrics.push(om_clone);
                    }
                }
            }
        }
        return (Some(meta), lv_children);
    }

    let (sub_levels, mark_as_oc) = if oc_varies && !lv_varies {
        (oc_lvs, true)
    } else if lv_varies {
        (lv_lvs, default_parent_oc)
    } else {
        (vec![lv_lvs.first().copied().unwrap_or(1)], false)
    };

    let (meta, children) = expand_single_triggered_sub_skill_with_perspective(
        first_sub_id,
        timing,
        &sub_levels,
        mark_as_oc,
        false,
        child_show_player,
        child_show_enemy,
        lookup,
        ctx,
    );
    (Some(meta), children)
}

fn primary_metric_spec(func_type: &str, buff_type: &str) -> (&'static str, &'static str, &'static str, i64) {
    if is_damage_np_func_type(func_type) {
        return ("Value", "倍率", "%", 10);
    }
    if func_type == "gainNpFromOtherUsedNpValue" {
        return ("Value", "返还率", "%", 10);
    }
    if func_type.starts_with("gainNp") || func_type.starts_with("lossNp") {
        return ("Value", "NP", "%", 100);
    }
    if is_add_state_func_type(func_type) {
        if matches!(
            buff_type,
            "regainNp" | "lossNp" | "reduceNp" | "limitMaxNp" | "limitMinNp"
        ) {
            return ("Value", "NP", "%", 100);
        } else if matches!(buff_type, "regainStar" | "reduceStar" | "addStar") {
            return ("Value", "暴击星", "星", 1);
        } else if matches!(
            buff_type,
            "addDamage"
                | "subDamage"
                | "subSelfdamage"
                | "addSelfdamage"
                | "subFixedSelfdamage"
                | "addSpecialdamage"
                | "subSpecialdamage"
                | "addFuncHpReduce"
                | "subFuncHpReduce"
                | "regainHp"
                | "reduceHp"
                | "addMaxhp"
                | "subMaxhp"
                | "addBaseHp"
                | "guts"
                | "shiftGuts"
                | "upGutsHp"
                | "downGutsHp"
                | "poison"
                | "burn"
                | "curse"
                | "upChagetd"
                | "shortenSkillAfterUseSkill"
                | "shortenUserEquipSkill"
                | "upNpturnval"
                | "downNpturnval"
                | "upActionCount"
                | "downActionCount"
                | "extendActionCount"
                | "skillRankUp"
                | "multiattack"
                | "overwriteFixedDefenceDamage"
                | "addMaxBattlePoint"
                | "subMaxBattlePoint"
        ) || buff_type.contains("BattlePoint")
        {
            return ("Value", "数值", "", 1);
        } else if matches!(buff_type, "changeCommandCardType" | "overwriteSvtCardType") {
            return ("Value", "指令卡", "", 1);
        } else {
            return ("Value", "效果值", "%", 10);
        }
    }
    match func_type {
        "gainMultiplyNp" | "lossMultiplyNp" => ("Value", "倍率", "%", 10),
        "gainStar" | "lossStar" => ("Value", "暴击星", "星", 1),
        "gainHp" | "lossHp" | "lossHpSafe" | "gainHpFromTargets" => ("Value", "HP", "", 1),
        "damageValue" | "damageValueSafe" | "damageValueSafeOnce" => ("Value", "伤害", "", 1),
        "gainHpPer" | "lossHpPer" | "lossHpPerSafe" => ("Value", "HP比例", "%", 10),
        "delayNpturn" | "hastenNpturn" | "absorbNpturn" => ("Value", "充能", "格", 1),
        "shortenSkill"
        | "extendSkill"
        | "extendBuffturn"
        | "shortenBuffturn"
        | "shortenUserEquipSkill"
        | "extendUserEquipSkill" => ("Value", "回合", "回合", 1),
        "extendBuffcount" | "shortenBuffcount" => ("Value", "次数", "次", 1),
        "instantDeath" | "forceInstantDeath" => ("Rate", "即死率", "%", 10),
        "addBattlePoint" | "subBattlePoint" => ("BattlePointValue", "数值", "", 1),
        "subState" => ("Value", "解除数", "个", 1),
        "eventDropUp" | "classDropUp" => ("AddCount", "掉落数", "个", 1),
        "eventDropRateUp" => ("DropRateCount", "掉落率", "%", 10),
        "eventPointUp" | "eventPointRateUp" | "eventFortificationPointUp" => ("RateCount", "加成", "%", 10),
        "qpDropUp" | "servantFriendshipUp" | "userEquipExpUp" | "expUp" | "enemyEncountRateUp"
        | "enemyEncountCopyRateUp" => ("RateCount", "加成", "%", 10),
        "qpUp" => ("AddCount", "QP", "", 1),
        "friendPointUp" | "friendPointUpDuplicate" => ("AddCount", "友情点", "", 1),
        _ => ("Value", "数值", "", 1),
    }
}

fn format_single_primary_val(func_type: &str, buff_type: &str, val: i64) -> String {
    if is_damage_np_func_type(func_type) {
        return format_percent(val, 10.0);
    }
    if func_type == "gainNpFromOtherUsedNpValue" {
        return format!("返还{}", format_percent(val, 10.0));
    }
    if func_type.starts_with("gainNp") || func_type.starts_with("lossNp") {
        let pct = format_percent(val, 100.0);
        return if func_type == "gainNpCriticalstarSum" {
            format!("每星+{pct}")
        } else if matches!(
            func_type,
            "gainNpTargetSum"
                | "gainNpFromTargets"
                | "gainNpBuffIndividualSum"
                | "gainNpIndividualSum"
        ) {
            format!("每体+{pct}")
        } else {
            pct
        };
    }
    if is_add_state_func_type(func_type) {
        if matches!(buff_type, "changeCommandCardType" | "overwriteSvtCardType") {
            return match val {
                1 => "变为Arts".to_string(),
                2 => "变为Buster".to_string(),
                3 => "变为Quick".to_string(),
                4 => "变为Extra".to_string(),
                _ => format!("{val}"),
            };
        }
        match buff_type {
            "upChagetd" => return format!("+{val}阶段"),
            "shortenSkillAfterUseSkill" | "shortenUserEquipSkill" => {
                return format!("冷却-{val}回合");
            }
            "upNpturnval" => return format!("充能+{val}"),
            "downNpturnval" => return format!("充能-{val}"),
            "skillRankUp" => return format!("等级+{val}"),
            "multiattack" => return format!("×{val}"),
            "overwriteFixedDefenceDamage" => return format!("上限{val}"),
            "addMaxBattlePoint" => return format!("+{val}"),
            "subMaxBattlePoint" => return format!("-{val}"),
            _ if buff_type.contains("BattlePoint") => return format!("{val}"),
            _ => {}
        }
        if matches!(
            buff_type,
            "regainNp" | "lossNp" | "reduceNp" | "limitMaxNp" | "limitMinNp"
        ) {
            return format_percent(val, 100.0);
        }
        if matches!(buff_type, "regainStar" | "reduceStar" | "addStar") {
            return format!("{val}星");
        }
        if matches!(
            buff_type,
            "addDamage"
                | "subDamage"
                | "subSelfdamage"
                | "addSelfdamage"
                | "subFixedSelfdamage"
                | "addSpecialdamage"
                | "subSpecialdamage"
                | "addFuncHpReduce"
                | "subFuncHpReduce"
                | "regainHp"
                | "reduceHp"
                | "addMaxhp"
                | "subMaxhp"
                | "addBaseHp"
                | "guts"
                | "shiftGuts"
                | "upGutsHp"
                | "downGutsHp"
                | "upActionCount"
                | "downActionCount"
                | "extendActionCount"
                | "poison"
                | "burn"
                | "curse"
        ) {
            return format!("{val}");
        }
        return format_percent(val, 10.0);
    }
    match func_type {
        "gainMultiplyNp" | "lossMultiplyNp" => format!("×{}", format_percent(val, 10.0)),
        "gainStar" | "lossStar" => format!("{val}星"),
        "gainHp" | "lossHp" | "lossHpSafe" | "damageValue" | "damageValueSafe" | "damageValueSafeOnce" => {
            format!("{val}")
        }
        "gainHpFromTargets" => format!("每体+{val}"),
        "gainHpPer" | "lossHpPer" => format_percent(val, 10.0),
        "lossHpPerSafe" => {
            if val >= 1000 {
                "HP降为1".to_string()
            } else {
                format_percent(val, 10.0)
            }
        }
        "delayNpturn" => format!("{val}格"),
        "hastenNpturn" => format!("+{val}格"),
        "absorbNpturn" => {
            let charges = if val >= 100 { val / 100 } else { val };
            format!("{charges}格")
        }
        "shortenSkill" | "extendBuffturn" => format!("{val}回合"),
        "shortenBuffturn" => format!("-{val}回合"),
        "extendSkill" | "extendUserEquipSkill" => format!("+{val}回合"),
        "shortenUserEquipSkill" => format!("-{val}回合"),
        "extendBuffcount" => format!("+{val}次"),
        "shortenBuffcount" => format!("-{val}次"),
        "instantDeath" | "forceInstantDeath" => format_percent(val.abs(), 10.0),
        "addBattlePoint" => format!("+{val}"),
        "subBattlePoint" => format!("-{val}"),
        "subState" => format!("解除{val}个"),
        _ => format!("{val}"),
    }
}

fn format_ce_farming_sval(ft: &str, m: &Map<String, Value>) -> Option<(i64, String, &'static str, &'static str, i64)> {
    // Follow Chaldea vals.dart#L323-L353 exact unit rules for DropRateCount / RateCount / AddCount!
    if let Some(v) = m.get("DropRateCount").and_then(|x| x.as_i64()).filter(|&n| n != 0) {
        return Some((v, format!("+{}", format_percent(v, 10.0)), "DropRateCount", "%", 10));
    }
    if let Some(v) = m.get("RateCount").and_then(|x| x.as_i64()).filter(|&n| n != 0) {
        let is_pct = matches!(
            ft,
            "qpDropUp"
                | "servantFriendshipUp"
                | "userEquipExpUp"
                | "eventPointUp"
                | "eventPointRateUp"
                | "eventFortificationPointUp"
                | "expUp"
                | "enemyEncountRateUp"
                | "enemyEncountCopyRateUp"
        );
        if is_pct {
            return Some((v, format!("+{}", format_percent(v, 10.0)), "RateCount", "%", 10));
        }
        return Some((v, format!("+{v}"), "RateCount", "", 1));
    }
    if let Some(v) = m.get("AddCount").and_then(|x| x.as_i64()).filter(|&n| n != 0) {
        if ft == "eventDropRateUp" {
            return Some((v, format!("+{}", format_percent(v, 10.0)), "AddCount", "%", 10));
        }
        if matches!(ft, "eventDropUp" | "classDropUp") {
            return Some((v, format!("+{v}个"), "AddCount", "个", 1));
        }
        return Some((v, format!("+{v}"), "AddCount", "", 1));
    }
    None
}

/// Extracts primary value metric strictly per-cell without `filter_map` dropping gaps.
/// Explicitly distinguishes missing (`None` -> "—") from explicit zero (`Some(0)` -> "0%" / "0")
/// whenever the series carries a numeric value.
fn extract_primary_value_metric(
    func_type: &str,
    buff_type: &str,
    series: &[Map<String, Value>],
    is_oc: bool,
    special_override: Option<&str>,
) -> Option<EffectMetricRow> {
    if series.is_empty() {
        return None;
    }
    if let Some(override_str) = special_override {
        let lbl = match (func_type, buff_type) {
            (_, "overwriteClassRelation") => "职阶相性",
            (_, "buffConvert") => "转换内容",
            (_, "hpReduceToRegain") => "转回复对象",
            (_, "overwriteBattleclass") => "变更职阶",
            (_, "overwriteSubattribute") => "副属性",
            (_, "addIndividuality" | "subIndividuality") => "特性变更",
            (
                _,
                "fieldIndividuality"
                | "subFieldIndividuality"
                | "toFieldChangeField"
                | "toFieldSubIndividualityField",
            ) => "场地特性",
            (_, "counterFunction") => "反击方式",
            ("changeBgm", _) | (_, "changeBgm") => "BGM",
            ("transformServant", _) => "变身目标",
            _ => "效果详情",
        };
        return Some(EffectMetricRow {
            key: "Value".to_string(),
            label: lbl.to_string(),
            unit: "".to_string(),
            divisor: 1,
            is_oc,
            varies: false,
            values: vec![override_str.to_string()],
            raw_values: Vec::new(),
            matrix_values: Vec::new(),
        });
    }

    // P0-6: CE farming / bond / QP / event drop funcTypes (`AddCount` / `RateCount` / `DropRateCount`)
    if is_ce_farming_func_type(func_type) {
        let parsed: Vec<Option<(i64, String, &'static str, &'static str, i64)>> = series
            .iter()
            .map(|m| format_ce_farming_sval(func_type, m))
            .collect();
        if let Some((key, unit, divisor)) = parsed.iter().flatten().next().map(|(_, _, k, u, d)| (*k, *u, *d)) {
            let formatted: Vec<String> = parsed
                .iter()
                .map(|o| o.as_ref().map(|t| t.1.clone()).unwrap_or_else(|| "—".to_string()))
                .collect();
            let raw_values: Vec<Option<i64>> = parsed.iter().map(|o| o.as_ref().map(|t| t.0)).collect();
            let varies = formatted.len() >= 2 && formatted.windows(2).any(|w| w[0] != w[1]);
            let (_, label, _, _) = primary_metric_spec(func_type, buff_type);
            return Some(EffectMetricRow {
                key: key.to_string(),
                label: label.to_string(),
                unit: unit.to_string(),
                divisor,
                is_oc,
                varies,
                values: if varies { formatted } else { vec![formatted[0].clone()] },
                raw_values: if varies { raw_values } else { vec![raw_values[0]] },
                matrix_values: Vec::new(),
            });
        }
    }

    let is_add_state = is_add_state_func_type(func_type) && func_type != "addFieldChangeToField";
    if is_add_state && is_non_numeric_state_buff(buff_type) {
        return None;
    }
    if matches!(
        func_type,
        "transformServant"
            | "moveToLastSubmember"
            | "moveState"
            | "displayBuffstring"
            | "addFieldChangeToField"
            | "cardReset"
            | "fixCommandcard"
            | "generateBattleSkillDrop"
            | "changeBgm"
    ) {
        return None;
    }

    // P1-5: `subState` with explicit Value or Value2 (>0) means "remove N buffs/debuffs"
    if func_type == "subState" {
        let raw_values: Vec<Option<i64>> = series
            .iter()
            .map(|m| {
                m.get("Value")
                    .and_then(|x| x.as_i64())
                    .filter(|&v| v > 0)
                    .or_else(|| m.get("Value2").and_then(|x| x.as_i64()).filter(|&v| v > 0))
            })
            .collect();
        if !raw_values.iter().any(|x| x.is_some()) {
            return None;
        }
        let formatted: Vec<String> = raw_values
            .iter()
            .map(|o| o.map(|n| format!("解除{n}个")).unwrap_or_else(|| "解除".to_string()))
            .collect();
        let varies = formatted.len() >= 2 && formatted.windows(2).any(|w| w[0] != w[1]);
        return Some(EffectMetricRow {
            key: "Value".to_string(),
            label: "解除数".to_string(),
            unit: "个".to_string(),
            divisor: 1,
            is_oc,
            varies,
            values: if varies { formatted } else { vec![formatted[0].clone()] },
            raw_values: if varies { raw_values } else { vec![raw_values[0]] },
            matrix_values: Vec::new(),
        });
    }

    let (key, label, unit, divisor) = primary_metric_spec(func_type, buff_type);
    let fmt_unit_val = |v: i64| -> String {
        if unit == "%" && divisor > 0 {
            format_percent(v, divisor as f64)
        } else {
            format_single_primary_val(func_type, buff_type, v)
        }
    };

    // P0-5a: `RatioHPHigh` / `RatioHPLow` HP-scaled buffs (e.g. Passionlip 355551, Leonidas 49650)
    // Never drop when Value == 0!
    let has_ratio_hp = series
        .iter()
        .any(|m| m.get("RatioHPHigh").and_then(|x| x.as_i64()).is_some() || m.get("RatioHPLow").and_then(|x| x.as_i64()).is_some());
    if has_ratio_hp {
        let formatted: Vec<String> = series
            .iter()
            .map(|m| {
                let base_v = m.get("Value").and_then(|x| x.as_i64()).unwrap_or(0);
                let hi = m.get("RatioHPHigh").and_then(|x| x.as_i64()).unwrap_or(0);
                let lo = m.get("RatioHPLow").and_then(|x| x.as_i64()).unwrap_or(0);
                let v_hi = base_v + hi;
                let v_lo = base_v + lo;
                if v_hi == v_lo {
                    fmt_unit_val(v_lo)
                } else {
                    format!("{}~{}", fmt_unit_val(v_hi), fmt_unit_val(v_lo))
                }
            })
            .collect();
        let raw_values: Vec<Option<i64>> = series
            .iter()
            .map(|m| {
                let base_v = m.get("Value").and_then(|x| x.as_i64()).unwrap_or(0);
                let lo = m.get("RatioHPLow").and_then(|x| x.as_i64()).unwrap_or(0);
                Some(base_v + lo)
            })
            .collect();
        let varies = formatted.len() >= 2 && formatted.windows(2).any(|w| w[0] != w[1]);
        return Some(EffectMetricRow {
            key: key.to_string(),
            label: label.to_string(),
            unit: unit.to_string(),
            divisor,
            is_oc,
            varies,
            values: if varies { formatted } else { vec![formatted[0].clone()] },
            raw_values: if varies { raw_values } else { vec![raw_values[0]] },
            matrix_values: Vec::new(),
        });
    }

    // P0-5b & P1-7: Linear stack `ParamAdd` / `ParamMax` / `TypeIndividualityEachFunc` & derived `ParamAddMaxCount`
    let has_each_func_indiv = |m: &Map<String, Value>| -> bool {
        !extract_trait_2d_refs(m.get("TypeIndividualityEachFunc")).is_empty()
    };
    let read_param_add = |m: &Map<String, Value>| -> Option<i64> {
        m.get("ParamAdd")
            .or_else(|| m.get("ParamAddValue"))
            .or_else(|| m.get("SnapShotParamAddValue"))
            .or_else(|| m.get("CondParamAddValue"))
            .or_else(|| m.get("CondParamRangeMaxValue"))
            .and_then(|x| x.as_i64())
            .filter(|&k| k != 0)
            .or_else(|| {
                if has_each_func_indiv(m) {
                    m.get("Value").and_then(|x| x.as_i64()).filter(|&k| k != 0)
                } else {
                    None
                }
            })
    };
    let has_param_add = series.iter().any(|m| read_param_add(m).is_some());
    if has_param_add {
        let formatted: Vec<String> = series
            .iter()
            .map(|m| {
                let base_v = if has_each_func_indiv(m) {
                    None
                } else {
                    m.get("Value").and_then(|x| x.as_i64())
                };
                let step = read_param_add(m);
                let max_v = m
                    .get("ParamMax")
                    .or_else(|| m.get("ParamAddMaxValue"))
                    .or_else(|| m.get("CondParamAddMaxValue"))
                    .and_then(|x| x.as_i64())
                    .filter(|&v| v != 0);
                let explicit_cnt = m
                    .get("ParamAddMaxCount")
                    .or_else(|| m.get("SnapShotParamAddMaxCount"))
                    .or_else(|| m.get("CondParamRangeMaxCount"))
                    .and_then(|x| x.as_i64())
                    .filter(|&c| c > 0);
                let derived_cnt = explicit_cnt.or_else(|| {
                    let k = step.filter(|&s| s != 0)?;
                    let mv = max_v?;
                    (mv % k == 0 && mv / k > 0).then_some(mv / k)
                });
                let is_range_max = m
                    .get("CondParamRangeMaxValue")
                    .and_then(|x| x.as_i64())
                    .is_some_and(|v| v != 0)
                    && m.get("ParamAdd")
                        .or_else(|| m.get("ParamAddValue"))
                        .or_else(|| m.get("SnapShotParamAddValue"))
                        .or_else(|| m.get("CondParamAddValue"))
                        .and_then(|x| x.as_i64())
                        .is_none_or(|v| v == 0)
                    && !has_each_func_indiv(m);
                match step {
                    Some(k) if is_range_max => {
                        let k_str = fmt_unit_val(k);
                        match base_v.filter(|&b| b != 0) {
                            Some(b) => format!("{} (+最多{k_str})", fmt_unit_val(b)),
                            None => format!("+最多{k_str}"),
                        }
                    }
                    Some(k) => {
                        let k_str = fmt_unit_val(k);
                        let cap_str = match (max_v, derived_cnt) {
                            (Some(mv), Some(mc)) => format!("，上限{}({mc}层)", fmt_unit_val(mv)),
                            (Some(mv), None) => format!("，上限{}", fmt_unit_val(mv)),
                            (None, Some(mc)) => format!("，上限{mc}层"),
                            (None, None) => String::new(),
                        };
                        match base_v.filter(|&b| b != 0) {
                            Some(b) => format!("{} (+{k_str}×层{cap_str})", fmt_unit_val(b)),
                            None => format!("+{k_str}×层{cap_str}"),
                        }
                    }
                    None => base_v.map(fmt_unit_val).unwrap_or_else(|| "—".to_string()),
                }
            })
            .collect();
        let raw_values: Vec<Option<i64>> = series
            .iter()
            .map(|m| m.get("Value").and_then(|x| x.as_i64()).or_else(|| read_param_add(m)))
            .collect();
        let varies = formatted.len() >= 2 && formatted.windows(2).any(|w| w[0] != w[1]);
        return Some(EffectMetricRow {
            key: key.to_string(),
            label: label.to_string(),
            unit: unit.to_string(),
            divisor,
            is_oc,
            varies,
            values: if varies { formatted } else { vec![formatted[0].clone()] },
            raw_values: if varies { raw_values } else { vec![raw_values[0]] },
            matrix_values: Vec::new(),
        });
    }

    let raw_values: Vec<Option<i64>> = series
        .iter()
        .map(|m| match func_type {
            "instantDeath" | "forceInstantDeath" => m.get("Rate").and_then(|x| x.as_i64()).map(|r| r.abs()),
            "addBattlePoint" | "subBattlePoint" => {
                m.get("BattlePointValue").and_then(|x| x.as_i64())
            }
            "gainHpFromTargets" => m.get("Value").and_then(|x| x.as_i64()).or_else(|| {
                m.get("DependFuncVals")
                    .and_then(|d| d.get("Value"))
                    .and_then(|x| x.as_i64())
            }),
            // P0-4: DependFuncVals for gainNpFromTargets & absorbNpturn (Value2 ?? Value)
            "gainNpFromTargets" | "absorbNpturn" => m
                .get("Value")
                .and_then(|x| x.as_i64())
                .filter(|&v| v != 0)
                .or_else(|| {
                    m.get("DependFuncVals")
                        .and_then(|d| d.get("Value2").or_else(|| d.get("Value")))
                        .and_then(|x| x.as_i64())
                }),
            _ => m.get("Value").and_then(|x| x.as_i64()),
        })
        .collect();

    let any_present = raw_values.iter().any(|x| x.is_some());
    if !any_present {
        return None;
    }
    let any_nonzero = raw_values.iter().any(|x| matches!(x, Some(v) if *v != 0));
    if !any_nonzero && (is_add_state || !is_damage_np_func_type(func_type)) {
        return None;
    }

    // For unknown funcTypes with huge raw IDs, skip treating internal IDs as numeric values
    if !is_add_state
        && !is_damage_np_func_type(func_type)
        && !func_type.starts_with("gainNp")
        && !func_type.starts_with("lossNp")
        && !matches!(
            func_type,
            "gainMultiplyNp"
                | "lossMultiplyNp"
                | "gainStar"
                | "lossStar"
                | "gainHp"
                | "lossHp"
                | "lossHpSafe"
                | "lossHpPer"
                | "lossHpPerSafe"
                | "damageValue"
                | "damageValueSafe"
                | "damageValueSafeOnce"
                | "gainHpFromTargets"
                | "gainHpPer"
                | "delayNpturn"
                | "hastenNpturn"
                | "absorbNpturn"
                | "shortenSkill"
                | "extendSkill"
                | "extendBuffturn"
                | "shortenBuffturn"
                | "shortenUserEquipSkill"
                | "extendUserEquipSkill"
                | "extendBuffcount"
                | "shortenBuffcount"
                | "instantDeath"
                | "forceInstantDeath"
                | "addBattlePoint"
                | "subBattlePoint"
        )
    {
        if raw_values
            .iter()
            .flatten()
            .any(|&v| v.abs() >= 100_000)
        {
            return None;
        }
    }

    let is_range_v2_func = matches!(
        func_type,
        "lossHp"
            | "lossHpSafe"
            | "lossHpPer"
            | "lossHpPerSafe"
            | "damageValue"
            | "damageValueSafe"
            | "damageValueSafeOnce"
    );
    let formatted: Vec<String> = raw_values
        .iter()
        .enumerate()
        .map(|(idx, opt)| match opt {
            Some(v) => {
                if is_range_v2_func {
                    if let Some(v2) = series.get(idx).and_then(|m| m.get("Value2")).and_then(|x| x.as_i64()) {
                        return format!("{}~{}", fmt_unit_val(*v), fmt_unit_val(v2));
                    }
                }
                format_single_primary_val(func_type, buff_type, *v)
            }
            None => "—".to_string(),
        })
        .collect();
    let varies = formatted.len() >= 2 && formatted.windows(2).any(|w| w[0] != w[1]);
    let final_vals = if varies {
        formatted
    } else {
        vec![formatted.first().cloned().unwrap_or_else(|| "—".to_string())]
    };
    let final_raws = if varies {
        raw_values
    } else {
        vec![raw_values.first().copied().flatten()]
    };
    Some(EffectMetricRow {
        key: key.to_string(),
        label: label.to_string(),
        unit: unit.to_string(),
        divisor,
        is_oc,
        varies,
        values: final_vals,
        raw_values: final_raws,
        matrix_values: Vec::new(),
    })
}

fn extract_percent_field_metric(
    series: &[Map<String, Value>],
    field: &str,
    label: &str,
    is_oc: bool,
) -> Option<EffectMetricRow> {
    if series.is_empty() {
        return None;
    }
    let raw_values: Vec<Option<i64>> = series
        .iter()
        .map(|m| m.get(field).and_then(|x| x.as_i64()))
        .collect();
    // P0-1: preserve negative Rate (`ifPrevFuncSucceed`); format probability using `r.abs()` (NOT "(必中)").
    let any_valid = if field == "Rate" {
        raw_values.iter().any(|x| matches!(x, Some(v) if *v != 0))
    } else {
        raw_values.iter().any(|x| matches!(x, Some(v) if *v > 0))
    };
    if !any_valid {
        return None;
    }
    let formatted: Vec<String> = raw_values
        .iter()
        .map(|opt| match opt {
            Some(r) => format_percent(r.abs(), 10.0),
            None => "—".to_string(),
        })
        .collect();
    let varies = formatted.len() >= 2 && formatted.windows(2).any(|w| w[0] != w[1]);
    let final_vals = if varies {
        formatted
    } else {
        vec![formatted.first().cloned().unwrap_or_else(|| "—".to_string())]
    };
    let final_raws = if varies {
        raw_values
    } else {
        vec![raw_values.first().copied().flatten()]
    };
    Some(EffectMetricRow {
        key: field.to_string(),
        label: label.to_string(),
        unit: "%".to_string(),
        divisor: 10,
        is_oc,
        varies,
        values: final_vals,
        raw_values: final_raws,
        matrix_values: Vec::new(),
    })
}

fn extract_duration_metrics(
    series: &[Map<String, Value>],
    is_oc: bool,
    suppress_duration: bool,
) -> (Vec<EffectMetricRow>, Option<String>) {
    if suppress_duration || series.is_empty() {
        return (Vec::new(), None);
    }
    let counts: Vec<Option<i64>> = series
        .iter()
        .map(|m| m.get("Count").and_then(|x| x.as_i64()).filter(|&c| c > 0))
        .collect();
    let turns: Vec<Option<i64>> = series
        .iter()
        .map(|m| m.get("Turn").and_then(|x| x.as_i64()).filter(|&t| t > 0))
        .collect();
    let count_varies = counts.len() >= 2 && counts.windows(2).any(|w| w[0] != w[1]);
    let turn_varies = turns.len() >= 2 && turns.windows(2).any(|w| w[0] != w[1]);

    let mut out = Vec::new();
    let mut fixed_parts: Vec<String> = Vec::new();

    if count_varies {
        let vals: Vec<String> = counts
            .iter()
            .map(|c| c.map(|n| format!("{n}次")).unwrap_or_else(|| "—".to_string()))
            .collect();
        out.push(EffectMetricRow {
            key: "Count".to_string(),
            label: "生效次数".to_string(),
            unit: "次".to_string(),
            divisor: 1,
            is_oc,
            varies: true,
            values: vals,
            raw_values: counts,
            matrix_values: Vec::new(),
        });
    } else if let Some(c) = counts.first().copied().flatten() {
        fixed_parts.push(format!("{c}次"));
    }

    if turn_varies {
        let vals: Vec<String> = turns
            .iter()
            .map(|t| t.map(|n| format!("{n}回合")).unwrap_or_else(|| "—".to_string()))
            .collect();
        out.push(EffectMetricRow {
            key: "Turn".to_string(),
            label: "持续回合".to_string(),
            unit: "回合".to_string(),
            divisor: 1,
            is_oc,
            varies: true,
            values: vals,
            raw_values: turns,
            matrix_values: Vec::new(),
        });
    } else if let Some(t) = turns.first().copied().flatten() {
        fixed_parts.push(format!("{t}回合"));
    }

    let badge = if fixed_parts.is_empty() {
        None
    } else {
        Some(fixed_parts.join("·"))
    };
    (out, badge)
}

fn extract_single_duration_metric(
    series: &[Map<String, Value>],
    field: &str,
    label: &str,
    unit: &str,
    is_oc: bool,
) -> (Option<EffectMetricRow>, Option<String>) {
    if series.is_empty() {
        return (None, None);
    }
    let vals_raw: Vec<Option<i64>> = series
        .iter()
        .map(|m| m.get(field).and_then(|x| x.as_i64()).filter(|&n| n > 0))
        .collect();
    let varies = vals_raw.len() >= 2 && vals_raw.windows(2).any(|w| w[0] != w[1]);
    if varies {
        let vals: Vec<String> = vals_raw
            .iter()
            .map(|o| o.map(|n| format!("{n}{unit}")).unwrap_or_else(|| "—".to_string()))
            .collect();
        (
            Some(EffectMetricRow {
                key: field.to_string(),
                label: label.to_string(),
                unit: unit.to_string(),
                divisor: 1,
                is_oc,
                varies: true,
                values: vals,
                raw_values: vals_raw,
                matrix_values: Vec::new(),
            }),
            None,
        )
    } else if let Some(n) = vals_raw.first().copied().flatten() {
        (None, Some(format!("{n}{unit}")))
    } else {
        (None, None)
    }
}

fn extract_np_duration_metrics(
    lv_series: &[Map<String, Value>],
    oc_series: &[Map<String, Value>],
    suppress_duration: bool,
) -> (Vec<EffectMetricRow>, Option<String>) {
    if suppress_duration {
        return (Vec::new(), None);
    }
    let mut out = Vec::new();
    let mut fixed_parts = Vec::new();
    for (field, label, unit) in [("Count", "生效次数", "次"), ("Turn", "持续回合", "回合")] {
        let (oc_m, oc_fix) = extract_single_duration_metric(oc_series, field, label, unit, true);
        let (lv_m, lv_fix) = extract_single_duration_metric(lv_series, field, label, unit, false);
        match (lv_m, oc_m) {
            (Some(lm), Some(om)) => {
                // Both Lv and OC vary for this duration field — preserve both!
                out.push(lm);
                out.push(om);
            }
            (None, Some(om)) => out.push(om),
            (Some(lm), None) => out.push(lm),
            (None, None) => {
                if let Some(f) = oc_fix.or(lv_fix) {
                    fixed_parts.push(f);
                }
            }
        }
    }
    let badge = if fixed_parts.is_empty() {
        None
    } else {
        Some(fixed_parts.join("·"))
    };
    (out, badge)
}

fn translate_select_add_text(lookup: &RawLookupCache, jp: &str, region: &str) -> (String, bool) {
    if jp.is_empty() {
        return (String::new(), true);
    }
    for cat in ["misc", "skill_names", "buff_names", "func_popuptext"] {
        let (tr, hit) = translate_for_region(&lookup.mappings, cat, jp, region);
        if hit {
            return (tr, true);
        }
    }
    // Common FGO SelectAddInfo JP button names
    if translate_region_code(region) == "CN" {
        let manual = match jp {
            "Arts" | "Buster" | "Quick" => Some(jp),
            "無敵" => Some("无敌"),
            "回避" => Some("回避"),
            "ガッツ" => Some("毅力"),
            "ガッツなし" => Some("无毅力"),
            "ガッツ50%回復" => Some("毅力回复50%"),
            "ガッツ1回復" => Some("毅力回复1"),
            "攻撃力アップ" => Some("攻击力提升"),
            "防御力アップ" => Some("防御力提升"),
            "宝具威力アップ" => Some("宝具威力提升"),
            "NP獲得" => Some("NP增加"),
            "HP回復" => Some("HP回复"),
            "スター獲得" => Some("获得暴击星"),
            "月下(全体タイプ)" => Some("月下（全体类型）"),
            "日輪(単体タイプ)" => Some("日轮（单体类型）"),
            _ => None,
        };
        if let Some(cn) = manual {
            return (cn.to_string(), true);
        }
    }
    (jp.to_string(), translate_region_code(region) == "JP")
}

fn parse_skill_select_options(
    bs: &Value,
    lookup: &RawLookupCache,
    region: &str,
) -> Option<SkillSelectOptionInfo> {
    let entries = bs
        .pointer("/script/SelectAddInfo")
        .and_then(|v| v.as_array())?;
    if entries.is_empty() {
        return None;
    }

    // P2.4: Collect and merge across ALL `SelectAddInfo` entries (deduplicating identical per-level copies
    // while preserving distinct buttons/titles from entries `[1..]`).
    let mut orig_titles: Vec<String> = Vec::new();
    let mut tr_titles: Vec<String> = Vec::new();
    let mut title_untranslated = false;
    let mut buttons: Vec<SkillOptionButton> = Vec::new();
    let mut seen_orig_btns: Vec<String> = Vec::new();

    for entry in entries {
        if let Some(ot) = entry
            .get("title")
            .and_then(|x| x.as_str())
            .map(|s| s.trim())
            .filter(|s| !s.is_empty())
        {
            if !orig_titles.iter().any(|t| t == ot) {
                orig_titles.push(ot.to_string());
                let (tr, hit) = translate_select_add_text(lookup, ot, region);
                if !tr_titles.contains(&tr) {
                    tr_titles.push(tr);
                }
                if !hit {
                    title_untranslated = true;
                }
            }
        }
        if let Some(btns_arr) = entry.get("btn").and_then(|v| v.as_array()) {
            for b in btns_arr {
                let raw_name = b.get("name").and_then(|x| x.as_str()).unwrap_or("").trim();
                let fallback_img = if raw_name.is_empty() {
                    b.get("image")
                        .and_then(|x| x.as_str())
                        .map(|s| s.trim())
                        .filter(|s| !s.is_empty())
                        .map(|img| match img {
                            "btn_select_003" => "月下(全体タイプ)".to_string(),
                            "btn_select_004" => "日輪(単体タイプ)".to_string(),
                            other => other
                                .rsplit('/')
                                .next()
                                .unwrap_or(other)
                                .split('.')
                                .next()
                                .unwrap_or(other)
                                .to_string(),
                        })
                } else {
                    None
                };
                let orig = if !raw_name.is_empty() {
                    raw_name.to_string()
                } else if let Some(fb) = fallback_img.filter(|s| !s.is_empty()) {
                    fb
                } else {
                    continue;
                };
                if seen_orig_btns.iter().any(|s| s == &orig) {
                    continue;
                }
                seen_orig_btns.push(orig.clone());
                let (tr, hit) = translate_select_add_text(lookup, &orig, region);
                let next_idx = (buttons.len() + 1) as i64;
                buttons.push(SkillOptionButton {
                    index: next_idx,
                    name: tr,
                    original_name: orig,
                    name_untranslated: !hit,
                });
            }
        }
    }

    if buttons.is_empty() {
        return None;
    }
    let title = (!tr_titles.is_empty()).then(|| tr_titles.join(" / "));
    let original_title = (!orig_titles.is_empty()).then(|| orig_titles.join(" / "));
    Some(SkillSelectOptionInfo {
        title,
        original_title,
        title_untranslated,
        buttons,
    })
}

fn parse_script_notes(obj: &Value, lookup: &RawLookupCache, region: &str) -> Vec<String> {
    let mut notes = Vec::new();
    let Some(sc) = obj.get("script").and_then(|v| v.as_object()) else {
        return notes;
    };
    if let Some(ids) = sc.get("tdTypeChangeIDs").and_then(|v| v.as_array()) {
        let names: Vec<String> = ids
            .iter()
            .filter_map(|x| x.as_i64())
            .map(|tid| {
                if let Some(td) = lookup.base_tds.get(&tid) {
                    let orig = td.get("name").and_then(|x| x.as_str()).unwrap_or("");
                    let (cn, _) = translate_for_region(&lookup.mappings, "td_names", orig, region);
                    let card_txt = match td.get("card").and_then(|c| c.as_i64()).unwrap_or(0) {
                        1 => "Arts",
                        2 => "Buster",
                        3 => "Quick",
                        _ => "",
                    };
                    if card_txt.is_empty() {
                        cn
                    } else {
                        format!("{cn} [{card_txt}]")
                    }
                } else {
                    format!("宝具 #{tid}")
                }
            })
            .collect();
        if !names.is_empty() {
            notes.push(format!("宝具指令卡变更目标：{}", names.join(" / ")));
        }
    }
    if let Some(arr) = sc.get("tdChangeByBattlePoint").and_then(|v| v.as_array()) {
        let entries: Vec<String> = arr
            .iter()
            .filter_map(|item| {
                let phase = item.get("phase").and_then(|x| x.as_i64()).unwrap_or(0);
                let tid = item.get("noblePhantasmId").and_then(|x| x.as_i64())?;
                let bp_name = item
                    .get("battlePointId")
                    .and_then(|x| x.as_i64())
                    .and_then(|id| lookup.battle_point_names.get(&id))
                    .map(|s| s.as_str())
                    .unwrap_or("计量槽");
                let td_name = lookup
                    .base_tds
                    .get(&tid)
                    .and_then(|td| td.get("name").and_then(|x| x.as_str()))
                    .map(|orig| translate_for_region(&lookup.mappings, "td_names", orig, region).0)
                    .unwrap_or_else(|| format!("宝具 #{tid}"));
                Some(format!("{bp_name} Lv≥{phase} → {td_name}"))
            })
            .collect();
        if !entries.is_empty() {
            notes.push(format!("宝具阶段变化：{}", entries.join(" / ")));
        }
    }
    notes
}

fn is_enemy_only_func(raw_target: &str, team: &str) -> bool {
    let is_enemy_target = raw_target.starts_with("enemy") && raw_target != "enemyOneNoTargetNoAction";
    let is_ally_target = raw_target == "self"
        || raw_target == "commandTypeSelfTreasureDevice"
        || (raw_target.starts_with("pt") && raw_target != "ptAndEnemyAll");
    if is_enemy_target {
        matches!(team, "player" | "playerOnly")
    } else if is_ally_target {
        matches!(team, "enemy" | "enemyOnly")
    } else {
        // `noTarget` / `field` / `all` / `ptAndEnemyAll`: neither strictly ally nor strictly enemy (matches Chaldea func.dart#L431-L433)
        false
    }
}

fn should_skip_func_for_perspective(
    raw_target: &str,
    team: &str,
    show_player: bool,
    show_enemy: bool,
) -> bool {
    if show_player && show_enemy {
        return false;
    }
    if matches!(team, "" | "all" | "playerAndEnemy") {
        return false;
    }
    let is_enemy_target = raw_target.starts_with("enemy") && raw_target != "enemyOneNoTargetNoAction";
    let is_ally_target = raw_target == "self"
        || raw_target == "commandTypeSelfTreasureDevice"
        || (raw_target.starts_with("pt") && raw_target != "ptAndEnemyAll");
    if !is_enemy_target && !is_ally_target {
        return false;
    }
    // Mirror Chaldea `models/gamedata/func.dart:261-265`
    let mut is_player_side = matches!(team, "player" | "playerOnly");
    if is_enemy_target {
        is_player_side = !is_player_side;
    }
    !(if is_player_side { show_player } else { show_enemy })
}

/// Generic semantic tag consolidation pass applied to every parsed `SkillEffectRow`.
/// Eliminates logically subsumed or meaningless tag combinations without losing gameplay semantics:
/// 1. Positional relative-to-self conditions (`仅自身后方友方` / `仅自身前方友方` / `仅自身后方N位友方` / `仅自身前方N位友方`)
///    narrow `target` directly to `自身后方己方` / `自身前方己方` / ..., subsuming both `（含后排）` and `自身在场期间`.
/// 2. Effects tied to caster field presence (`自身在场期间` / `自身在场时`):
///    - On `target == "自身"`: self-hosted buffs inherently require self to be on field, so drop `自身在场期间`.
///    - On `...（含后排）` targets: an aura that ends when caster leaves the field never acts on benched units,
///      so strip `（含后排）` from `target` (preserving `（含后排）` + `入队即生效` for true bench-active passives).
/// 3. Self-hosted trigger buffs (`target == "自身"`) with `触发者目标:...`:
///    - Strip meaningless `（含后排）` (buff disappears when self leaves the field, and benched units cannot trigger combat actions).
///    - Drop redundant `触发者目标:自身` (already implied by `target == "自身"`).
/// 4. Normalize special-trait attack/defense labels to idiomatic FGO CN phrasing:
///    - `威力提升〔XXX〕` or (`威力提升` + `对〔XXX〕`) -> `对〔XXX〕特攻`
///    - `防御力提升〔XXX〕` or (`防御力提升` + `对〔XXX〕`) -> `对〔XXX〕特防`
/// 5. Drop tautological `对〔强化状态〕` on `解除强化耐性提升` / `强化解除耐性提升`.
fn consolidate_effect_tags(
    label: &mut String,
    target: &mut String,
    condition: &mut Option<String>,
    state_modifiers: &mut Vec<String>,
    trait_links: &mut Vec<WikiTraitLink>,
) {
    let mut cond_tokens: Vec<String> = condition
        .as_deref()
        .map(|c| {
            c.split(" · ")
                .map(|s| s.trim())
                .filter(|s| !s.is_empty())
                .map(|s| s.to_string())
                .collect()
        })
        .unwrap_or_default();

    // Rule 1: Promote relative-to-self positional condition to `target`, subsuming `（含后排）` & `自身在场期间`
    let mut promoted_rel_target: Option<String> = None;
    cond_tokens.retain(|tok| {
        if tok == "仅自身后方友方" {
            promoted_rel_target = Some("自身后方己方".to_string());
            false
        } else if tok == "仅自身前方友方" {
            promoted_rel_target = Some("自身前方己方".to_string());
            false
        } else if let Some(rest) = tok
            .strip_prefix("仅自身后方")
            .and_then(|s| s.strip_suffix("友方"))
        {
            promoted_rel_target = Some(format!("自身后方{rest}己方"));
            false
        } else if let Some(rest) = tok
            .strip_prefix("仅自身前方")
            .and_then(|s| s.strip_suffix("友方"))
        {
            promoted_rel_target = Some(format!("自身前方{rest}己方"));
            false
        } else {
            true
        }
    });
    if let Some(rel_target) = promoted_rel_target {
        *target = rel_target;
        state_modifiers.retain(|m| m != "自身在场期间" && m != "自身在场时");
    }

    // Rule 2: `自身在场期间` / `自身在场时` consolidation
    let has_on_field = state_modifiers
        .iter()
        .any(|m| m == "自身在场期间" || m == "自身在场时");
    if has_on_field {
        if target == "自身" {
            state_modifiers.retain(|m| m != "自身在场期间" && m != "自身在场时");
        } else if let Some(stripped) = target.strip_suffix("（含后排）") {
            *target = stripped.to_string();
        }
    }

    // Rule 3: Self-hosted trigger buffs (`target == "自身"`) — strip meaningless `（含后排）` from `触发者目标:...`
    if target == "自身" {
        let mut next_tokens: Vec<String> = Vec::with_capacity(cond_tokens.len());
        for tok in cond_tokens {
            if let Some(rest) = tok.strip_prefix("触发者目标:") {
                let mut deduped: Vec<String> = Vec::new();
                for part in rest.split('/') {
                    let clean = part.strip_suffix("（含后排）").unwrap_or(part);
                    if !clean.is_empty() && !deduped.iter().any(|x| x == clean) {
                        deduped.push(clean.to_string());
                    }
                }
                if deduped.len() == 1 && deduped[0] == "自身" {
                    continue;
                }
                if !deduped.is_empty() {
                    next_tokens.push(format!("触发者目标:{}", deduped.join("/")));
                }
            } else {
                next_tokens.push(tok);
            }
        }
        cond_tokens = next_tokens;
    }

    // Rule 4: Special-trait attack/defense idiomatic CN labels
    // `威力提升〔XXX〕` or `特攻〔XXX〕` -> `对〔XXX〕特攻`, `防御力提升〔XXX〕` -> `对〔XXX〕特防`
    if let Some(inner) = label
        .strip_prefix("威力提升〔")
        .or_else(|| label.strip_prefix("特攻〔"))
        .and_then(|s| s.strip_suffix('〕'))
    {
        if !inner.is_empty() {
            *label = format!("对〔{inner}〕特攻");
        }
    } else if let Some(inner) = label
        .strip_prefix("防御力提升〔")
        .and_then(|s| s.strip_suffix('〕'))
    {
        if !inner.is_empty() {
            *label = format!("对〔{inner}〕特防");
        }
    } else if label == "威力提升" || label == "防御力提升" {
        let suffix = if label == "威力提升" { "特攻" } else { "特防" };
        if let Some(idx) = cond_tokens
            .iter()
            .position(|tok| tok.starts_with("对〔") && tok.ends_with('〕'))
        {
            let tok = cond_tokens.remove(idx);
            let span = extract_bracket_span_for_link(&tok);
            for link in trait_links.iter_mut() {
                if link.slot == "condition" && link.text == tok {
                    link.slot = "label".to_string();
                    link.text = span.clone();
                }
            }
            *label = format!("{tok}{suffix}");
        }
    }

    // Normalize any remaining `特攻〔XXX〕` condition tokens to `对〔XXX〕特攻`
    for tok in cond_tokens.iter_mut() {
        if let Some(inner) = tok.strip_prefix("特攻〔").and_then(|s| s.strip_suffix('〕')) {
            if !inner.is_empty() {
                let old_tok = tok.clone();
                let new_tok = format!("对〔{inner}〕特攻");
                *tok = new_tok.clone();
                for link in trait_links.iter_mut() {
                    if link.slot == "condition" && link.text == old_tok {
                        link.text = new_tok.clone();
                    }
                }
            }
        }
    }

    // Rule 5: Drop tautological `对〔强化状态〕` on buff-removal resistance
    if label.contains("解除强化耐性") || label.contains("强化解除耐性") {
        cond_tokens.retain(|tok| tok != "对〔强化状态〕");
        trait_links.retain(|l| !(l.slot == "condition" && l.text == "对〔强化状态〕"));
    }

    // Rule 6: Deduplicate condition tokens and state_modifiers
    let mut uniq_conds: Vec<String> = Vec::new();
    for tok in cond_tokens {
        if !uniq_conds.contains(&tok) {
            uniq_conds.push(tok);
        }
    }
    *condition = (!uniq_conds.is_empty()).then(|| uniq_conds.join(" · "));

    let mut uniq_mods: Vec<String> = Vec::new();
    for m in state_modifiers.drain(..) {
        if !uniq_mods.contains(&m) {
            uniq_mods.push(m);
        }
    }
    *state_modifiers = uniq_mods;
}

fn build_skill_effects(skill_val: &Value, lookup: &RawLookupCache, is_np: bool) -> Vec<SkillEffectRow> {
    let root_id = skill_val.get("id").and_then(|x| x.as_i64());
    let mut ctx = TriggerContext::new(root_id);
    build_skill_effects_inner_with_perspective(skill_val, lookup, is_np, &mut ctx, None, false, true, false)
}

fn build_skill_effects_inner(
    skill_val: &Value,
    lookup: &RawLookupCache,
    is_np: bool,
    ctx: &mut TriggerContext,
    sub_levels: Option<&[usize]>,
    mark_sub_as_oc: bool,
) -> Vec<SkillEffectRow> {
    build_skill_effects_inner_with_perspective(
        skill_val,
        lookup,
        is_np,
        ctx,
        sub_levels,
        mark_sub_as_oc,
        true,
        false,
    )
}

fn build_skill_effects_inner_with_perspective(
    skill_val: &Value,
    lookup: &RawLookupCache,
    is_np: bool,
    ctx: &mut TriggerContext,
    sub_levels: Option<&[usize]>,
    mark_sub_as_oc: bool,
    show_player: bool,
    show_enemy: bool,
) -> Vec<SkillEffectRow> {
    let empty_funcs: Vec<Value> = Vec::new();
    let funcs = skill_val
        .get("functions")
        .and_then(|x| x.as_array())
        .unwrap_or(&empty_funcs);

    let is_top_level_passive =
        !is_np && ctx.depth == 0 && skill_val.get("type").and_then(|x| x.as_str()) == Some("passive");
    let select_info = parse_skill_select_options(skill_val, lookup, "cn");

    // Pre-scan `ActSet` and `ActSelectIndex` groups so multi-branch / selectable skills label each branch cleanly.
    let mut act_set_weights: BTreeMap<i64, i64> = BTreeMap::new();
    let mut all_act_set_td_change = true;
    let has_select_td_script = skill_val.pointer("/script/selectTreasureDeviceInfo").is_some();
    let mut select_indices: BTreeSet<i64> = BTreeSet::new();
    for f in funcs {
        if let Some(sv0) = f
            .get("svals")
            .and_then(|x| x.as_array())
            .and_then(|a| a.first())
            .and_then(|v| v.as_object())
        {
            if let Some(sel) = sv0.get("ActSelectIndex").and_then(|x| x.as_i64()) {
                select_indices.insert(sel);
            }
            if let Some(aset) = sv0.get("ActSet").and_then(|x| x.as_i64()).filter(|&n| n > 0) {
                let w = sv0.get("ActSetWeight").and_then(|x| x.as_i64()).unwrap_or(0);
                let entry = act_set_weights.entry(aset).or_insert(0);
                if w > *entry {
                    *entry = w;
                }
                if let Some(fid) = f.get("funcId").and_then(|x| x.as_i64()) {
                    let btype = lookup
                        .base_functions
                        .get(&fid)
                        .and_then(|bf| bf.pointer("/buffs/0/type"))
                        .and_then(|x| x.as_str())
                        .unwrap_or("");
                    if !btype.starts_with("tdTypeChange") {
                        all_act_set_td_change = false;
                    }
                }
            }
        }
    }
    let has_multi_act_set = act_set_weights.len() >= 2;
    let is_choice_act_set = has_select_td_script || (has_multi_act_set && all_act_set_td_change);

    let has_avoid_instant_death_in_skill = funcs.iter().any(|f| {
        f.get("funcId")
            .and_then(|x| x.as_i64())
            .and_then(|id| lookup.base_functions.get(&id))
            .and_then(|bf| bf.pointer("/buffs/0/type"))
            .and_then(|x| x.as_str())
            == Some("avoidInstantdeath")
    });

    let mut rows = Vec::new();
    for (func_pos, f) in funcs.iter().enumerate() {
        let Some(fid) = f.get("funcId").and_then(|x| x.as_i64()) else {
            continue;
        };
        let Some(bf) = lookup.base_functions.get(&fid) else {
            continue;
        };
        let ft = bf.get("funcType").and_then(|x| x.as_str()).unwrap_or("");
        if ft == "none" {
            continue;
        }
        // Skip internal companion helper func #1646 (`avoidState` on legacy trait 2122, popup "即死無効")
        // when the skill already has `avoidInstantdeath` (e.g. Hassan-i-Sabbah `组织者 A`, King Hassan `在境界 A`),
        // preventing either a bogus "弱化状态无效" or a duplicate "即死无效" row.
        if has_avoid_instant_death_in_skill
            && bf.pointer("/buffs/0/type").and_then(|x| x.as_str()) == Some("avoidState")
            && bf.get("funcPopupText").and_then(|x| x.as_str()) == Some("即死無効")
            && bf
                .pointer("/buffs/0/tvals")
                .and_then(|x| x.as_array())
                .map(|arr| {
                    arr.len() == 1 && arr[0].get("id").and_then(|v| v.as_i64()) == Some(2122)
                })
                .unwrap_or(false)
        {
            continue;
        }
        // Filter by perspective (default player-only, flipped when expanding trigger buffs on enemies!)
        let team = f
            .get("funcTargetTeam")
            .or_else(|| bf.get("funcTargetTeam"))
            .and_then(|x| x.as_str())
            .unwrap_or("");
        let raw_target = bf.get("funcTargetType").and_then(|x| x.as_str()).unwrap_or("");
        if should_skip_func_for_perspective(raw_target, team, show_player, show_enemy) {
            continue;
        }
        if !show_enemy
            && ft == "hastenNpturn"
            && matches!(
                raw_target,
                "self" | "ptOne" | "ptAll" | "ptFull" | "ptOther" | "ptOtherFull"
            )
        {
            continue;
        }
        let target = target_label_cn(raw_target);

        let Some(svals_arr) = f.get("svals").and_then(|x| x.as_array()) else {
            continue;
        };
        let full_s1 = resolve_sval_series(svals_arr);
        let s1: Vec<Map<String, Value>> = if let Some(lvs) = sub_levels {
            if full_s1.is_empty() {
                Vec::new()
            } else {
                lvs.iter()
                    .map(|&lv| {
                        let idx = lv.saturating_sub(1).min(full_s1.len() - 1);
                        full_s1[idx].clone()
                    })
                    .collect()
            }
        } else {
            full_s1
        };
        if ft == "gainStar"
            && !s1.is_empty()
            && s1.iter().all(|m| {
                m.get("Value").and_then(|x| x.as_i64()) == Some(0)
                    && m.get("Value2").and_then(|x| x.as_i64()).unwrap_or(0) == 0
            })
        {
            continue;
        }
        let has_follower_vals = f
            .get("followerVals")
            .and_then(|v| v.as_array())
            .is_some_and(|arr| !arr.is_empty());
        if matches!(
            ft,
            "eventPointUp" | "eventPointRateUp" | "eventDropUp" | "eventDropRateUp"
        ) && !has_follower_vals
            && !s1.is_empty()
            && s1.iter().all(|m| {
                m.get("RateCount").and_then(|x| x.as_i64()).unwrap_or(0) == 0
                    && m.get("AddCount").and_then(|x| x.as_i64()).unwrap_or(0) == 0
                    && m.get("DropRateCount").and_then(|x| x.as_i64()).unwrap_or(0) == 0
                    && m.get("Value").and_then(|x| x.as_i64()).unwrap_or(0) == 0
            })
        {
            continue;
        }
        let s0 = s1.first();

        // Multi-buff support (P1-10): iterate every buff in `bf.buffs` if `buffs.len() > 1` instead of ignoring `buffs[1..]`!
        let buff_entries: Vec<Option<&Value>> = if let Some(arr) = bf.get("buffs").and_then(|x| x.as_array()) {
            if arr.is_empty() {
                vec![None]
            } else {
                arr.iter().map(Some).collect()
            }
        } else {
            vec![None]
        };

        for (buff_idx, cur_buff) in buff_entries.iter().copied().enumerate() {
            let buff_type = cur_buff
                .and_then(|b| b.get("type"))
                .and_then(|x| x.as_str())
                .unwrap_or("");
            let (mut label, label_known) = func_label_cn_for_buff_with_known(bf, cur_buff, lookup);
            let mut unresolved_notes: Vec<String> = Vec::new();
            if !label_known {
                unresolved_notes.push(format!("未识别效果类型: funcType={ft}, buffType={buff_type}"));
            }

            // Resolve human-readable BattlePoint gauge name (e.g. 满腹槽 / 御主好感度) when popup text is missing
            if matches!(ft, "addBattlePoint" | "subBattlePoint")
                && matches!(label.as_str(), "专属计量槽增加" | "专属计量槽减少")
            {
                if let Some(bp_name) = s0
                    .and_then(|m| m.get("BattlePointId"))
                    .and_then(|x| x.as_i64())
                    .and_then(|id| lookup.battle_point_names.get(&id))
                {
                    label = if ft == "addBattlePoint" {
                        format!("{bp_name}增加")
                    } else {
                        format!("{bp_name}减少")
                    };
                }
            }
            if ft == "displayBuffstring" {
                let has_popup = bf
                    .get("funcPopupText")
                    .and_then(|x| x.as_str())
                    .map(|s| !s.is_empty() && s != "なし")
                    .unwrap_or(false);
                let is_oc_notice = s0.and_then(|m| m.get("CheckOverChargeStageRange")).is_some();
                if !has_popup || !is_oc_notice {
                    continue;
                }
            }

            // P0-4: Resolve trait/field/subattribute summaries BEFORE deciding if hidden internal dummy!
            let trait_field_resolved = resolve_trait_buff_summary(cur_buff, buff_type, s0, lookup);
            let trait_field_summary = trait_field_resolved.as_ref().map(|(s, _)| s.clone());
            let trait_field_link = trait_field_resolved.and_then(|(_, l)| l);

            // Skip purely internal hidden engine helper functions (ONLY when there is NO resolvable trait/field/trigger!)
            let popup_empty = bf
                .get("funcPopupText")
                .and_then(|x| x.as_str())
                .map(|s| s.is_empty() || s == "なし")
                .unwrap_or(true);
            let buff_name_empty = cur_buff
                .and_then(|b| b.get("name"))
                .and_then(|x| x.as_str())
                .map(|s| s.is_empty() || s == "なし")
                .unwrap_or(true);
            let is_hidden_show_state =
                s0.and_then(|m| m.get("ShowState").and_then(|x| x.as_i64())) == Some(-1);
            let is_hidden_skill_rank_up =
                buff_type == "skillRankUp" && is_hidden_show_state && buff_name_empty && popup_empty;
            if is_hidden_skill_rank_up && is_top_level_passive {
                // Internal battle-start initializer (e.g. Beni-Enma Berserker passive #23535 initializing S1 to Dish #1)
                continue;
            }
            let mut hidden_skill_rank_up_target_override: Option<String> = None;
            if is_hidden_skill_rank_up {
                if is_np {
                    label = "保有技能切换至下一阶段".to_string();
                } else if matches!(raw_target, "ptFull" | "ptAll") {
                    label = "本技能切换至下一阶段（全队共享）".to_string();
                    hidden_skill_rank_up_target_override = Some("己方全体".to_string());
                } else {
                    label = "本技能切换至下一阶段".to_string();
                }
            }
            let buff_name_empty = cur_buff
                .and_then(|b| b.get("name"))
                .and_then(|x| x.as_str())
                .map(|s| s.is_empty() || s == "なし")
                .unwrap_or(true);
            let has_resolvable_trigger = is_trigger_buff_type(buff_type)
                && s0.is_some_and(|m| {
                    m.get("SkillID").and_then(|x| x.as_i64()).is_some_and(|v| v > 0)
                        || m.get("Value").and_then(|x| x.as_i64()).is_some_and(|v| v > 1000)
                        || m.get("CounterId").and_then(|x| x.as_i64()).is_some_and(|v| v > 0)
                        || m.get("SubstituteSkillId").and_then(|x| x.as_i64()).is_some_and(|v| v > 0)
                        || m.get("ResistSkillId").and_then(|x| x.as_i64()).is_some_and(|v| v > 0)
                });
            // P0: Only skip `ShowState == -1` when it is genuinely an empty internal dummy marker
            // (never drop real hidden-icon buffs like upAtk, upDamage, overwriteSvtCardType, overwriteClassRelation,
            // buffConvert, donotSkillSelect, avoidance, invincible, guts, etc. — ref Chaldea func.dart:812-814!).
            let is_trait_marker_buff = matches!(
                buff_type,
                "addIndividuality"
                    | "subIndividuality"
                    | "fieldIndividuality"
                    | "subFieldIndividuality"
                    | "toFieldChangeField"
                    | "toFieldSubIndividualityField"
            );
            let has_real_numeric_or_scaling = s0.is_some_and(|m| {
                m.get("Value").and_then(|x| x.as_i64()).is_some_and(|v| v != 0)
                    || m.get("RatioHPHigh").and_then(|x| x.as_i64()).is_some()
                    || m.get("RatioHPLow").and_then(|x| x.as_i64()).is_some()
                    || m.get("ParamAdd").and_then(|x| x.as_i64()).is_some_and(|v| v != 0)
                    || m.get("ParamAddValue").and_then(|x| x.as_i64()).is_some_and(|v| v != 0)
                    || m.get("SnapShotParamAddValue").and_then(|x| x.as_i64()).is_some_and(|v| v != 0)
                    || m.get("CondParamAddValue").and_then(|x| x.as_i64()).is_some_and(|v| v != 0)
                    || m.get("CondParamRangeMaxValue").and_then(|x| x.as_i64()).is_some_and(|v| v != 0)
            });
            let is_real_non_numeric_buff =
                !is_trait_marker_buff && !is_trigger_buff_type(buff_type) && is_non_numeric_state_buff(buff_type);
            let is_empty_showstate_dummy =
                s0.and_then(|m| m.get("ShowState").and_then(|x| x.as_i64())) == Some(-1)
                    && buff_name_empty
                    && popup_empty
                    && trait_field_summary.is_none()
                    && !has_resolvable_trigger
                    && (is_trait_marker_buff
                        || (is_add_state_func_type(ft) && buff_type.is_empty())
                        || (!is_real_non_numeric_buff && !has_real_numeric_or_scaling));
            let has_resolvable_substate_traits = ft == "subState"
                && extract_trait_refs(bf.get("traitVals").or_else(|| bf.get("vals")))
                    .iter()
                    .any(|tr| tr.id < 90_000_000 && resolve_card_or_trait_name_cn(lookup, tr.id).is_some());
            let is_hidden_internal = is_empty_showstate_dummy
                || (matches!(buff_type, "addIndividuality" | "subIndividuality")
                    && buff_name_empty
                    && popup_empty
                    && trait_field_summary.is_none())
                || (ft == "subState"
                    && popup_empty
                    && !has_resolvable_substate_traits
                    && s0.and_then(|m| m.get("HideMiss").and_then(|x| x.as_i64())) == Some(1)
                    && s0.and_then(|m| m.get("HideNoEffect").and_then(|x| x.as_i64())) == Some(1));
            if is_hidden_internal {
                continue;
            }

            // Structured option / random branch metadata (P1-5 & Round-3 #8: check ActSelectIndex BEFORE ActSet!)
            let mut option_kind: Option<String> = None;
            let mut option_group: i64 = 0;
            let mut option_label: Option<String> = None;
            let mut random_weight: i64 = 0;
            let act_set_hint = if let Some(sel) = s0
                .and_then(|m| m.get("ActSelectIndex").and_then(|x| x.as_i64()))
                .filter(|&sel| sel >= 0)
            {
                // FGO/Chaldea `func.dart:885`: `ActSelectIndex` is unconditionally 0-based (0 -> 选项1, 1 -> 选项2)
                option_kind = Some("select".to_string());
                let one_based = sel + 1;
                option_group = one_based;
                let btn_name = select_info
                    .as_ref()
                    .and_then(|si| si.buttons.get(sel as usize))
                    .map(|b| b.name.as_str())
                    .filter(|s| !s.is_empty());
                let lbl = if let Some(bn) = btn_name {
                    format!("选项{one_based}：{bn}")
                } else {
                    format!("选项{one_based}")
                };
                option_label = Some(lbl.clone());
                Some(lbl)
            } else if has_multi_act_set {
                s0.and_then(|m| m.get("ActSet").and_then(|x| x.as_i64()))
                    .filter(|&n| n > 0)
                    .map(|aset| {
                        option_group = aset;
                        if is_choice_act_set {
                            option_kind = Some("select".to_string());
                            let lbl = format!("选项{aset}");
                            option_label = Some(lbl.clone());
                            lbl
                        } else if let Some(&w) = act_set_weights.get(&aset).filter(|&&w| w > 0) {
                            option_kind = Some("random".to_string());
                            random_weight = w;
                            let lbl = format!("随机{aset}({w}%)");
                            option_label = Some(lbl.clone());
                            lbl
                        } else {
                            option_kind = Some("random".to_string());
                            let lbl = format!("分支{aset}");
                            option_label = Some(lbl.clone());
                            lbl
                        }
                    })
            } else {
                let _ = &select_indices;
                None
            };

            let is_hidden_marker_popup = buff_type == "addIndividuality"
                && trait_field_summary.is_none()
                && s0.and_then(|m| m.get("ShowState").and_then(|x| x.as_i64())) == Some(-1)
                && s0.and_then(|m| m.get("Value").and_then(|x| x.as_i64())).unwrap_or(0) == 0;
            let (condition, mut row_trait_links) = build_condition_hint_for_buff(
                bf,
                cur_buff,
                ft,
                &label,
                s0,
                act_set_hint.as_deref(),
                lookup,
            );
            if let Some(tf_link) = trait_field_link {
                push_trait_link_uniq(&mut row_trait_links, tf_link);
            }
            let mut state_modifiers = extract_state_modifiers(s0);
            let has_rel_pos_cond = cur_buff
                .and_then(|b| {
                    b.pointer("/originalScript/condGrantorRelativePosition")
                        .or_else(|| b.pointer("/script/condGrantorRelativePosition"))
                })
                .is_some();
            if has_rel_pos_cond && !state_modifiers.iter().any(|m| m == "自身在场期间") {
                state_modifiers.push("自身在场期间".to_string());
            }
            if is_top_level_passive
                && is_add_state_func_type(ft)
                && matches!(raw_target, "ptFull" | "ptOtherFull")
                && !state_modifiers.iter().any(|m| m == "自身在场期间")
                && s0
                    .and_then(|m| m.get("Turn"))
                    .and_then(|x| x.as_i64())
                    .unwrap_or(-1)
                    < 0
            {
                state_modifiers.push("入队即生效".to_string());
            }

            // Special buff & func summaries (trait/field/subattribute, classRelation, buffConvert, hpReduceToRegain,
            // overwriteBattleclass, counterFunction UseAttack, transformServant, changeBgm)
            let special_override = if is_hidden_skill_rank_up {
                Some("生效".to_string())
            } else if let Some(ref tf_sum) = trait_field_summary {
                Some(tf_sum.clone())
            } else if ft == "transformServant" {
                s0.and_then(|m| m.get("Value"))
                    .and_then(|x| x.as_i64())
                    .filter(|&sid| sid > 0)
                    .map(|sid| {
                        let svt_name = lookup
                            .servants_by_id
                            .get(&sid)
                            .map(|(nm, _)| nm.clone())
                            .unwrap_or_else(|| format!("从者#{sid}"));
                        let use_user_lim = s0
                            .and_then(|m| m.get("UseUserSpecifiedLimitCount"))
                            .and_then(|x| x.as_i64())
                            == Some(1);
                        let set_lim = s0.and_then(|m| m.get("SetLimitCount")).and_then(|x| x.as_i64());
                        if let Some(lim) = set_lim.filter(|_| !use_user_lim) {
                            format!("变身为 {svt_name}（再临{lim}）")
                        } else {
                            format!("变身为 {svt_name}")
                        }
                    })
            } else if ft == "moveState" {
                // Summarize `moveState` directly from its `DependFunc` (e.g. Hephaestion S3 / Van Gogh Curse Absorb)
                // so the source target and moved trait(s) are immediately visible on the main row!
                let dep_bf_opt: Option<&Value> = s0
                    .and_then(|m| m.get("DependFunc"))
                    .or_else(|| {
                        s0.and_then(|m| m.get("DependFuncId"))
                            .and_then(|x| x.as_i64())
                            .and_then(|did| lookup.base_functions.get(&did))
                    });
                dep_bf_opt.map(|dep_bf| {
                    let dep_raw_target = dep_bf
                        .get("funcTargetType")
                        .and_then(|x| x.as_str())
                        .unwrap_or("");
                    let src_target = target_label_cn(dep_raw_target);
                    let dep_trait_refs =
                        extract_trait_refs(dep_bf.get("traitVals").or_else(|| dep_bf.get("vals")));
                    let dep_trait_ids: Vec<i64> = dep_trait_refs.iter().map(|t| t.id).collect();
                    let dep_trait_names = collapse_class_trait_names(&dep_trait_ids, lookup, false);
                    if dep_trait_names.is_empty() {
                        format!("吸收{src_target}状态")
                    } else {
                        format!("吸收{src_target}的〔{}〕状态", dep_trait_names.join("/"))
                    }
                })
            } else if ft == "changeBgm" {
                s0.and_then(|m| m.get("Value"))
                    .and_then(|x| x.as_i64())
                    .filter(|&bid| bid > 0)
                    .map(|_| "切换专属BGM".to_string())
            } else {
                match buff_type {
                    "overwriteClassRelation" => cur_buff.and_then(format_class_relation_summary_for_buff),
                    "buffConvert" => cur_buff.and_then(|b0| format_buff_convert_summary(b0, lookup)),
                    "hpReduceToRegain" => {
                        let mut names = Vec::new();
                        for tid in extract_trait_ids(s0.and_then(|m| m.get("HpReduceToRegainIndiv"))) {
                            if let Some(tn) = resolve_card_or_trait_name_cn(lookup, tid) {
                                if !names.contains(&tn) {
                                    names.push(tn);
                                }
                            }
                        }
                        (!names.is_empty()).then(|| format!("〔{}〕转回复", names.join("/")))
                    }
                    "overwriteBattleclass" => {
                        if s0.and_then(|m| m.get("TargetEnemyClass")).and_then(|x| x.as_i64()) == Some(1) {
                            Some("变为目标敌方职阶".to_string())
                        } else if let Some(cid) = s0.and_then(|m| m.get("Value")).and_then(|x| x.as_i64()).filter(|&c| c > 0) {
                            Some(format!("变为{}", class_name_cn(cid, &lookup.const_data)))
                        } else {
                            None
                        }
                    }
                    "changeBgm" => s0
                        .and_then(|m| m.get("BgmId"))
                        .and_then(|x| x.as_i64())
                        .filter(|&bid| bid > 0)
                        .map(|_| "切换专属BGM".to_string()),
                    "counterFunction" if s0.and_then(|m| m.get("UseAttack")).and_then(|x| x.as_i64()) == Some(1) => {
                        let card = match s0.and_then(|m| m.get("CounterId")).and_then(|x| x.as_i64()).unwrap_or(0) {
                            1 => "Arts",
                            2 => "Buster",
                            3 => "Quick",
                            4 => "Extra",
                            _ => "普通",
                        };
                        let oc_suffix = s0
                            .and_then(|m| m.get("CounterOc"))
                            .and_then(|x| x.as_i64())
                            .filter(|&o| o > 0)
                            .map(|o| format!(" (OC{o})"))
                            .unwrap_or_default();
                        Some(format!("以{card}指令卡反击{oc_suffix}"))
                    }
                    _ => None,
                }
            };

            // Reconstruct OC series for NP (`svals[0]`, `svals2[0]..svals5[0]` expanded against `svals[0]`).
            let oc_svals: Vec<Map<String, Value>> = if is_np {
                let mut out = Vec::new();
                let base0 = s1.first().cloned().unwrap_or_default();
                if !s1.is_empty() {
                    out.push(base0.clone());
                }
                for key in ["svals2", "svals3", "svals4", "svals5"] {
                    if let Some(arr) = f.get(key).and_then(|x| x.as_array()) {
                        let mut merged = base0.clone();
                        if let Some(obj) = arr.first().and_then(|v| v.as_object()) {
                            for (k, v) in obj {
                                merged.insert(k.clone(), v.clone());
                            }
                        }
                        out.push(merged);
                    }
                }
                out
            } else {
                Vec::new()
            };

            let mut metrics: Vec<EffectMetricRow> = Vec::new();

            // 1. Primary Value metric (supports 1D level, 1D OC, and 2D level x OC matrix)
            let primary_metric = if is_np {
                let lv_m = extract_primary_value_metric(ft, buff_type, &s1, false, special_override.as_deref());
                let oc_m = extract_primary_value_metric(ft, buff_type, &oc_svals, true, special_override.as_deref());
                match (lv_m, oc_m) {
                    (Some(mut lm), Some(om)) if lm.varies && om.varies => {
                        let base0 = s1.first().cloned().unwrap_or_default();
                        let oc_keys = ["svals", "svals2", "svals3", "svals4", "svals5"];
                        let oc_arrays: Vec<&Vec<Value>> = oc_keys
                            .iter()
                            .filter_map(|k| f.get(*k).and_then(|x| x.as_array()))
                            .collect();
                        let lv_len = s1.len();
                        let mut matrix: Vec<Vec<String>> = Vec::with_capacity(lv_len);
                        for lv_idx in 0..lv_len {
                            let mut row_cells = Vec::with_capacity(oc_arrays.len());
                            for arr in &oc_arrays {
                                let mut merged = base0.clone();
                                if let Some(obj) = arr.get(lv_idx).and_then(|v| v.as_object()) {
                                    for (k, v) in obj {
                                        merged.insert(k.clone(), v.clone());
                                    }
                                }
                                let cell = extract_primary_value_metric(
                                    ft,
                                    buff_type,
                                    &[merged],
                                    false,
                                    special_override.as_deref(),
                                )
                                .and_then(|m| m.values.into_iter().next())
                                .unwrap_or_else(|| "—".to_string());
                                row_cells.push(cell);
                            }
                            matrix.push(row_cells);
                        }
                        lm.matrix_values = matrix;
                        Some(lm)
                    }
                    (Some(lm), Some(om)) if om.varies && !lm.varies => {
                        if is_damage_np_func_type(ft)
                            && s0.and_then(|m| m.get("Value").and_then(|x| x.as_i64())) == Some(0)
                        {
                            label = "追加宝具倍率".to_string();
                            let mut om2 = om;
                            om2.label = "追加倍率".to_string();
                            om2.values = om2
                                .values
                                .into_iter()
                                .map(|v| if v == "0%" || v == "—" { v } else { format!("+{v}") })
                                .collect();
                            Some(om2)
                        } else {
                            Some(om)
                        }
                    }
                    (Some(lm), _) => Some(lm),
                    (None, Some(om)) => Some(om),
                    (None, None) => None,
                }
            } else {
                extract_primary_value_metric(
                    ft,
                    buff_type,
                    &s1,
                    mark_sub_as_oc,
                    special_override.as_deref(),
                )
            };
            if let Some(pm) = primary_metric {
                metrics.push(pm);
            }

            // Helper for NP 2D percent metric when BOTH Lv and OC vary (P1-5)
            let build_np_percent_metric = |field: &str, m_label: &str| -> Option<EffectMetricRow> {
                let oc_m = extract_percent_field_metric(&oc_svals, field, m_label, true);
                let lv_m = extract_percent_field_metric(&s1, field, m_label, false);
                match (lv_m, oc_m) {
                    (Some(mut lm), Some(om)) if lm.varies && om.varies => {
                        let base0 = s1.first().cloned().unwrap_or_default();
                        let oc_keys = ["svals", "svals2", "svals3", "svals4", "svals5"];
                        let oc_arrays: Vec<&Vec<Value>> = oc_keys
                            .iter()
                            .filter_map(|k| f.get(*k).and_then(|x| x.as_array()))
                            .collect();
                        let mut matrix: Vec<Vec<String>> = Vec::with_capacity(s1.len());
                        for lv_idx in 0..s1.len() {
                            let mut row_cells = Vec::with_capacity(oc_arrays.len());
                            for arr in &oc_arrays {
                                let mut merged = base0.clone();
                                if let Some(obj) = arr.get(lv_idx).and_then(|v| v.as_object()) {
                                    for (k, v) in obj {
                                        merged.insert(k.clone(), v.clone());
                                    }
                                }
                                let cell = extract_percent_field_metric(&[merged], field, m_label, false)
                                    .and_then(|m| m.values.into_iter().next())
                                    .unwrap_or_else(|| "—".to_string());
                                row_cells.push(cell);
                            }
                            matrix.push(row_cells);
                        }
                        lm.matrix_values = matrix;
                        Some(lm)
                    }
                    (_, Some(om)) if om.varies => Some(om),
                    (Some(lm), _) => Some(lm),
                    (None, Some(om)) => Some(om),
                    (None, None) => None,
                }
            };

            // 2. UseRate (activation probability per trigger/turn)
            let use_rate_metric = if is_np {
                build_np_percent_metric("UseRate", "发动概率")
            } else {
                extract_percent_field_metric(&s1, "UseRate", "发动概率", mark_sub_as_oc)
            };
            let has_any_use_rate = use_rate_metric.is_some();
            let mut use_rate_badge: Option<String> = None;
            if let Some(um) = use_rate_metric {
                if !um.varies {
                    if let Some(v) = um.values.first() {
                        use_rate_badge = Some(format!("发动率{v}"));
                    }
                }
                metrics.push(um);
            }

            // 3. Rate (application success probability; P0-1: negative Rate means `ifPrevFuncSucceed`, NOT ignore resistance!)
            // For enemy-targeting debuffs, omit default 100% (`abs_r == 1000`) to keep cards clean,
            // and display whenever != 100% (e.g. 60%, 80%, 150%, 500%) or when scaling across levels/OC.
            let is_enemy_debuff = {
                let is_enemy_tgt = raw_target.starts_with("enemy")
                    || matches!(
                        raw_target,
                        "ptAllWithEnemy" | "ptOtherFullWithEnemy" | "fieldOther" | "all"
                    );
                if !is_enemy_tgt {
                    false
                } else if is_add_state_func_type(ft) {
                    let has_neg_trait = cur_buff
                        .map(|b| extract_trait_ids(b.get("vals")).contains(&3005))
                        .unwrap_or(false);
                    has_neg_trait
                        || buff_type.starts_with("down")
                        || matches!(
                            buff_type,
                            "stun"
                                | "charm"
                                | "confusion"
                                | "terror"
                                | "sleep"
                                | "pigify"
                                | "skillSeal"
                                | "npSeal"
                                | "poison"
                                | "burn"
                                | "curse"
                                | "donotAct"
                                | "donotSkill"
                                | "donotNoble"
                                | "donotNobleCondMismatch"
                                | "donotRecovery"
                                | "donotReplace"
                                | "reduceHp"
                                | "reduceNp"
                                | "reduceStar"
                                | "subMaxhp"
                                | "subDamage"
                                | "addSelfdamage"
                                | "addFuncHpReduce"
                                | "upDamageTaken"
                        )
                } else {
                    matches!(
                        ft,
                        "delayNpturn" | "lossNp" | "lossStar" | "subState" | "absorbNpturn"
                    )
                }
            };
            let mut rate_badge: Option<String> = None;
            if !matches!(ft, "instantDeath" | "forceInstantDeath" | "displayBuffstring") {
                let rate_metric = if is_np {
                    build_np_percent_metric("Rate", "赋予概率")
                } else {
                    extract_percent_field_metric(&s1, "Rate", "赋予概率", mark_sub_as_oc)
                };
                if let Some(rm) = rate_metric {
                    if rm.varies {
                        metrics.push(rm);
                    } else if let Some(Some(r0)) = rm.raw_values.first() {
                        let abs_r = r0.abs();
                        if abs_r > 0 && abs_r < 1000 {
                            rate_badge = Some(format!(
                                "{}{}",
                                if is_enemy_debuff { "赋予率" } else { "概率" },
                                format_percent(abs_r, 10.0)
                            ));
                            metrics.push(rm);
                        } else if abs_r > 1000 && is_enemy_debuff {
                            rate_badge = Some(format!("赋予率{}", format_percent(abs_r, 10.0)));
                            metrics.push(rm);
                        } else if abs_r == 1000 && has_any_use_rate {
                            rate_badge = Some("赋予率100%".to_string());
                            metrics.push(rm);
                        }
                    }
                }
            }

            // 4. Duration (Count & Turn scaling independent of Value/Rate/UseRate — per-field OC/Lv on NP!)
            let (dur_metrics, mut duration_badge) = if is_np {
                extract_np_duration_metrics(&s1, &oc_svals, is_hidden_marker_popup)
            } else {
                extract_duration_metrics(&s1, mark_sub_as_oc, is_hidden_marker_popup)
            };
            metrics.extend(dur_metrics);

            // 5. Trigger chain expansion + DependFuncId linked target expansion
            let (mut trigger, mut sub_effects) = if is_np {
                resolve_triggered_sub_effects(
                    ft,
                    buff_type,
                    raw_target,
                    show_player,
                    show_enemy,
                    &s1,
                    Some(&oc_svals),
                    false,
                    lookup,
                    ctx,
                )
            } else {
                resolve_triggered_sub_effects(
                    ft,
                    buff_type,
                    raw_target,
                    show_player,
                    show_enemy,
                    &s1,
                    None,
                    mark_sub_as_oc,
                    lookup,
                    ctx,
                )
            };

            // Enrich delay / countdown trigger timing with exact turn count (e.g. `3回合后发动`, `3回合倒计时结束触发`)
            if let Some(ref mut trig) = trigger {
                if matches!(buff_type, "delayFunction" | "lastSelfturnprogressFunction") {
                    let turns: Vec<i64> = s1
                        .iter()
                        .filter_map(|m| m.get("Turn").and_then(|x| x.as_i64()).filter(|&t| t > 0))
                        .collect();
                    let all_same_turn = !turns.is_empty() && turns.iter().all(|&t| t == turns[0]);
                    if all_same_turn {
                        let n = turns[0];
                        let timing_txt = if buff_type == "delayFunction" {
                            format!("{n}回合后发动")
                        } else {
                            format!("{n}回合倒计时结束触发")
                        };
                        trig.timing = timing_txt.clone();
                        if buff_type == "delayFunction" && label == "延迟发动" {
                            label = timing_txt;
                        }
                        if let Some(ref d) = duration_badge {
                            if d == &format!("{n}回合") || d == &format!("1次·{n}回合") {
                                duration_badge = None;
                            }
                        }
                        metrics.retain(|m| m.key != "Turn" && m.key != "Count");
                    } else if let Some(tm) = metrics.iter_mut().find(|m| m.key == "Turn") {
                        tm.label = if buff_type == "delayFunction" {
                            "延迟回合".to_string()
                        } else {
                            "倒计时回合".to_string()
                        };
                    }
                }
            }

            // P1-10: Expand `DependFuncId` for ANY func with `DependFuncId > 0`, forwarding OC `svals2..svals5` when `is_np`!
            // Skip redundant nested sub-card for `moveState` when its source target & traits were already summarized cleanly.
            if trigger.is_none() && buff_idx == 0 && !(ft == "moveState" && special_override.is_some()) {
                if let Some(dep_id) = s0
                    .and_then(|m| m.get("DependFuncId"))
                    .and_then(|x| x.as_i64())
                    .filter(|&id| id > 0)
                {
                    if let Some(dep_bf) = lookup.base_functions.get(&dep_id) {
                        let base_dep_obj = s0
                            .and_then(|m| m.get("DependFuncVals"))
                            .and_then(|d| d.as_object());
                        let merge_dep_obj = |override_opt: Option<&Map<String, Value>>| -> Option<Value> {
                            let mut merged = base_dep_obj.cloned().unwrap_or_default();
                            if let Some(ov) = override_opt {
                                for (k, v) in ov {
                                    merged.insert(k.clone(), v.clone());
                                }
                            }
                            if matches!(ft, "gainNpFromTargets" | "absorbNpturn") {
                                merged.remove("Value2");
                            }
                            (!merged.is_empty()).then_some(Value::Object(merged))
                        };
                        let dep_svals: Vec<Value> = s1
                            .iter()
                            .filter_map(|m| merge_dep_obj(m.get("DependFuncVals").and_then(|d| d.as_object())))
                            .collect();
                        if !dep_svals.is_empty() && ctx.depth < MAX_TRIGGER_DEPTH && ctx.remaining_nodes > 0 {
                            let mut synth_func = json!({
                                "funcId": dep_id,
                                "funcTargetTeam": dep_bf.get("funcTargetTeam").cloned().unwrap_or(Value::String("playerAndEnemy".to_string())),
                                "svals": dep_svals
                            });
                            if is_np {
                                if let Some(sf_obj) = synth_func.as_object_mut() {
                                    for key in ["svals2", "svals3", "svals4", "svals5"] {
                                        if let Some(arr) = f.get(key).and_then(|x| x.as_array()) {
                                            // Delta-merge each svals2..5 entry onto s1[0].DependFuncVals so `{}` or partial
                                            // DependFuncVals never drops OC2 and shifts svals3 into OC2!
                                            let dep_oc: Vec<Value> = arr
                                                .iter()
                                                .filter_map(|entry| {
                                                    merge_dep_obj(
                                                        entry
                                                            .get("DependFuncVals")
                                                            .and_then(|d| d.as_object()),
                                                    )
                                                })
                                                .collect();
                                            if !dep_oc.is_empty() {
                                                sf_obj.insert(key.to_string(), Value::Array(dep_oc));
                                            }
                                        }
                                    }
                                }
                            }
                            let synth_skill = json!({
                                "id": 0,
                                "functions": [synth_func]
                            });
                            ctx.remaining_nodes = ctx.remaining_nodes.saturating_sub(1);
                            ctx.depth += 1;
                            let dep_rows = build_skill_effects_inner_with_perspective(
                                &synth_skill,
                                lookup,
                                is_np,
                                ctx,
                                None,
                                mark_sub_as_oc,
                                true,
                                true,
                            );
                            ctx.depth -= 1;
                            if !dep_rows.is_empty() {
                                let dep_label = func_label_cn(dep_bf, lookup);
                                trigger = Some(TriggerMeta {
                                    timing: "联动目标效果".to_string(),
                                    skill_id: dep_id,
                                    skill_ids: Vec::new(),
                                    skill_name: Some(dep_label),
                                    levels: Vec::new(),
                                    state: "resolved".to_string(),
                                });
                                sub_effects = dep_rows;
                            }
                        }
                    }
                }
            }

            // 6. Derive primary display `values` & `is_oc` from `metrics`
            let varying_indices: Vec<usize> = metrics
                .iter()
                .enumerate()
                .filter(|(_, m)| m.varies)
                .map(|(idx, _)| idx)
                .collect();

            let (values, is_oc_row) = if !varying_indices.is_empty() {
                let first_m = &metrics[varying_indices[0]];
                if varying_indices.len() == 1 && first_m.key != "Value" {
                    if let Some(fixed_val_m) = metrics.iter().find(|m| m.key == "Value" && !m.varies) {
                        if let Some(fv) = fixed_val_m.values.first().filter(|v| v.as_str() != "生效" && v.as_str() != "—") {
                            duration_badge = match duration_badge {
                                Some(d) if d != *fv => Some(format!("{fv} · {d}")),
                                Some(d) => Some(d),
                                None => Some(fv.clone()),
                            };
                        }
                    }
                }
                (first_m.values.clone(), first_m.is_oc)
            } else if let Some(val_m) = metrics.iter().find(|m| {
                matches!(
                    m.key.as_str(),
                    "Value" | "BattlePointValue" | "AddCount" | "RateCount" | "DropRateCount"
                ) || (matches!(ft, "instantDeath" | "forceInstantDeath") && m.key == "Rate")
            }) {
                let v0 = val_m.values.first().cloned().unwrap_or_else(|| "生效".to_string());
                if duration_badge.as_deref() == Some(v0.as_str()) {
                    duration_badge = None;
                }
                (vec![v0], false)
            } else if trigger.is_some() {
                (vec!["生效".to_string()], false)
            } else {
                let fallback_val = if ft == "subState" {
                    "解除".to_string()
                } else if ft == "transformServant" {
                    "变身".to_string()
                } else if ft == "moveToLastSubmember" {
                    "退场".to_string()
                } else if ft == "cardReset" {
                    "洗牌".to_string()
                } else if ft == "displayBuffstring" {
                    "随OC提升".to_string()
                } else if is_hidden_marker_popup {
                    "触发".to_string()
                } else if let Some(d) = duration_badge.take() {
                    d
                } else if let Some(ur) = use_rate_badge.clone() {
                    ur
                } else if let Some(rb) = rate_badge.clone() {
                    rb
                } else if ft == "fixCommandcard" {
                    "锁卡".to_string()
                } else if matches!(ft, "lossHp" | "lossHpSafe")
                    && s0.and_then(|m| m.get("Value")).and_then(|x| x.as_i64()) == Some(0)
                    && !popup_empty
                {
                    // Display-only 0-damage notice popup (e.g. Summer Medb NP "NiceShot!の数だけ防御ダウン")
                    "生效".to_string()
                } else {
                    if !is_add_state_func_type(ft)
                        && !matches!(
                            ft,
                            "moveState"
                                | "replaceMember"
                                | "addFieldChangeToField"
                                | "lastUsePlayerSkillCopy"
                                | "changeBgm"
                                | "generateBattleSkillDrop"
                        )
                        && unresolved_notes.is_empty()
                    {
                        unresolved_notes.push(format!("无明确数值解析回退: funcType={ft}"));
                    }
                    "生效".to_string()
                };
                (vec![fallback_val], false)
            };

            let mut row_label = label.clone();
            let mut row_target = hidden_skill_rank_up_target_override.unwrap_or_else(|| target.clone());
            let mut row_condition = condition.clone();
            consolidate_effect_tags(
                &mut row_label,
                &mut row_target,
                &mut row_condition,
                &mut state_modifiers,
                &mut row_trait_links,
            );

            rows.push(SkillEffectRow {
                func_id: fid,
                position: func_pos,
                func_type: ft.to_string(),
                buff_type: (!buff_type.is_empty()).then(|| buff_type.to_string()),
                target_type: raw_target.to_string(),
                target_team: team.to_string(),
                label: row_label,
                target: row_target,
                values,
                is_oc: is_oc_row,
                duration: duration_badge,
                rate: rate_badge,
                use_rate: use_rate_badge,
                condition: row_condition,
                state_modifiers,
                option_kind,
                option_group,
                option_label,
                random_weight,
                metrics,
                trigger,
                sub_effects,
                trait_links: row_trait_links,
                unresolved_notes,
            });

            // P0-6: Emit dedicated sibling row for CE `followerVals` (Teatime / Bella Lisa / Detective Foumes)
            if buff_idx == 0 {
                if let Some(fv_arr) = f.get("followerVals").and_then(|x| x.as_array()).filter(|a| !a.is_empty()) {
                    let fv_series = resolve_sval_series(fv_arr);
                    if let Some(fm) = extract_primary_value_metric(ft, buff_type, &fv_series, false, None) {
                        let fv_cond = match &condition {
                            Some(c) => Some(format!("作为助战装备时 · {c}")),
                            None => Some("作为助战装备时".to_string()),
                        };
                        rows.push(SkillEffectRow {
                            func_id: fid,
                            position: func_pos,
                            func_type: ft.to_string(),
                            buff_type: (!buff_type.is_empty()).then(|| buff_type.to_string()),
                            target_type: "follower".to_string(),
                            target_team: team.to_string(),
                            label: format!("{label}（助战）"),
                            target: "助战从者".to_string(),
                            values: fm.values.clone(),
                            is_oc: false,
                            duration: None,
                            rate: None,
                            use_rate: None,
                            condition: fv_cond,
                            state_modifiers: vec!["助战专用".to_string()],
                            option_kind: None,
                            option_group: 0,
                            option_label: None,
                            random_weight: 0,
                            metrics: vec![fm],
                            trigger: None,
                            sub_effects: Vec::new(),
                            trait_links: Vec::new(),
                            unresolved_notes: Vec::new(),
                        });
                    }
                }
            }

            // Emit D-class NP special attack as its own dedicated row right below 宝具倍率
            if is_np && buff_idx == 0 {
                if let Some(sp_row) = build_np_special_attack_row(
                    fid,
                    func_pos,
                    ft,
                    raw_target,
                    team,
                    &target,
                    &s1,
                    &oc_svals,
                    f,
                    lookup,
                ) {
                    rows.push(sp_row);
                }
            }
        }
    }

    // 6. Universal `script.condBranchSkillInfo` branch expansion
    if let Some(branches) = skill_val
        .pointer("/script/condBranchSkillInfo")
        .and_then(|v| v.as_array())
    {
        for (b_idx, branch) in branches.iter().enumerate() {
            let Some(branch_sid) = branch.get("skillId").and_then(|x| x.as_i64()).filter(|&id| id > 0) else {
                continue;
            };
            let cond_type = branch.get("condType").and_then(|x| x.as_str()).unwrap_or("");
            let cond_vals: Vec<i64> = branch
                .get("condValue")
                .and_then(|x| x.as_array())
                .map(|a| a.iter().filter_map(|v| v.as_i64()).collect())
                .unwrap_or_default();
            let mut branch_trait_links: Vec<WikiTraitLink> = Vec::new();
            let branch_cond = match cond_type {
                "isSelfTarget" => match cond_vals.first().copied().unwrap_or(0) {
                    1 => "选自身时".to_string(),
                    0 => "选队友时".to_string(),
                    v => format!("条件目标={v}"),
                },
                "individuality" => {
                    let tnames: Vec<String> = cond_vals
                        .iter()
                        .filter_map(|&tid| resolve_trait_name_cn(lookup, tid))
                        .collect();
                    if tnames.is_empty() {
                        format!("条件分支 {}", b_idx + 1)
                    } else {
                        let full = format!("目标具〔{}〕时", tnames.join("/"));
                        let refs: Vec<TraitRef> = cond_vals.iter().map(|&id| TraitRef { id, negative: false }).collect();
                        if let Some(expr) = build_trait_expr_from_refs(&refs, false, lookup) {
                            branch_trait_links.push(WikiTraitLink {
                                slot: "condition".to_string(),
                                text: full.clone(),
                                title: tnames.join("/"),
                                expr,
                            });
                        }
                        full
                    }
                }
                _ => format!("分支 {}", b_idx + 1),
            };
            let detail_text = branch
                .get("detailText")
                .and_then(|x| x.as_str())
                .map(|s| s.trim())
                .filter(|s| !s.is_empty());
            let branch_label = if let Some(dt) = detail_text {
                translate_for_region(&lookup.mappings, "skill_names", dt, "cn").0
            } else {
                format!("分支 {}（{branch_cond}）", b_idx + 1)
            };
            let lv_count = skill_val
                .get("coolDown")
                .and_then(|x| x.as_array())
                .map(|a| a.len())
                .filter(|&n| n > 0)
                .unwrap_or_else(|| {
                    if is_np {
                        5
                    } else {
                        funcs
                            .iter()
                            .filter_map(|f| f.get("svals").and_then(|v| v.as_array()).map(|a| a.len()))
                            .max()
                            .filter(|&n| n > 0)
                            .unwrap_or(1)
                    }
                });
            let branch_levels: Vec<usize> = (1..=lv_count).collect();
            let (meta, children) = expand_single_triggered_sub_skill_with_perspective(
                branch_sid,
                "条件分支",
                &branch_levels,
                false,
                false,
                show_player,
                show_enemy,
                lookup,
                ctx,
            );
            rows.push(SkillEffectRow {
                func_id: 0,
                position: funcs.len() + b_idx,
                func_type: "condBranchSkill".to_string(),
                buff_type: None,
                target_type: "branch".to_string(),
                target_team: "player".to_string(),
                label: branch_label,
                target: "条件分支".to_string(),
                values: vec!["生效".to_string()],
                is_oc: false,
                duration: None,
                rate: None,
                use_rate: None,
                condition: Some(branch_cond),
                state_modifiers: Vec::new(),
                option_kind: None,
                option_group: 0,
                option_label: None,
                random_weight: 0,
                metrics: Vec::new(),
                trigger: Some(meta),
                sub_effects: children,
                trait_links: branch_trait_links,
                unresolved_notes: Vec::new(),
            });
        }
    }

    // 7. P0-6: Universal `script.additionalSkillId` expansion with aligned per-level `(id, lv)` pairs!
    if let Some(add_ids) = skill_val
        .pointer("/script/additionalSkillId")
        .and_then(|v| v.as_array())
    {
        let add_lvs: Vec<usize> = skill_val
            .pointer("/script/additionalSkillLv")
            .and_then(|v| v.as_array())
            .map(|a| {
                a.iter()
                    .filter_map(|x| x.as_i64().filter(|&n| n > 0).map(|n| n as usize))
                    .collect()
            })
            .unwrap_or_default();
        // Group aligned `(skill_lv_1based, add_lv)` pairs per unique `add_sid` in order of first appearance
        let mut grouped: Vec<(i64, Vec<usize>, Vec<usize>)> = Vec::new();
        for (idx, v) in add_ids.iter().enumerate() {
            let Some(add_sid) = v.as_i64().filter(|&id| id > 0) else {
                continue;
            };
            let aligned_lv = add_lvs
                .get(idx)
                .copied()
                .or_else(|| add_lvs.first().copied())
                .unwrap_or(1);
            if let Some(entry) = grouped.iter_mut().find(|(sid, _, _)| *sid == add_sid) {
                entry.1.push(idx + 1);
                entry.2.push(aligned_lv);
            } else {
                grouped.push((add_sid, vec![idx + 1], vec![aligned_lv]));
            }
        }
        let multi_distinct = grouped.len() > 1;
        for (g_idx, (add_sid, parent_lvs, lvs)) in grouped.into_iter().enumerate() {
            let (meta, children) = expand_single_triggered_sub_skill_with_perspective(
                add_sid,
                "追加技能",
                &lvs,
                false,
                false,
                show_player,
                show_enemy,
                lookup,
                ctx,
            );
            let lbl = meta
                .skill_name
                .clone()
                .unwrap_or_else(|| "追加技能".to_string());
            let cond = if multi_distinct && !parent_lvs.is_empty() {
                let first_lv = parent_lvs[0];
                let last_lv = *parent_lvs.last().unwrap();
                if first_lv == last_lv {
                    format!("Lv.{first_lv} · 追加发动")
                } else {
                    format!("Lv.{first_lv}~{last_lv} · 追加发动")
                }
            } else {
                "追加发动".to_string()
            };
            rows.push(SkillEffectRow {
                func_id: 0,
                position: funcs.len() + 100 + g_idx,
                func_type: "additionalSkill".to_string(),
                buff_type: None,
                target_type: "self".to_string(),
                target_team: "player".to_string(),
                label: lbl,
                target: "自身".to_string(),
                values: vec!["生效".to_string()],
                is_oc: false,
                duration: None,
                rate: None,
                use_rate: None,
                condition: Some(cond),
                state_modifiers: Vec::new(),
                option_kind: None,
                option_group: 0,
                option_label: None,
                random_weight: 0,
                metrics: Vec::new(),
                trigger: Some(meta),
                sub_effects: children,
                trait_links: Vec::new(),
                unresolved_notes: Vec::new(),
            });
        }
    }

    // Merge consecutive semantically identical non-trigger rows (e.g. Van Gogh 3x 诅咒, Aoko 3x 魔弹, Dante 7x 罪的刻印)
    // Also record `raw_pos_to_visible_1based` so `TriggeredFuncPosition*` references remap accurately after
    // filtering (`none`/enemy-only/hidden dummies) AND consecutive duplicate merging (Chaldea `func.dart:87-99`)!
    let mut merged: Vec<SkillEffectRow> = Vec::with_capacity(rows.len());
    let mut raw_pos_to_visible_1based: HashMap<usize, usize> = HashMap::new();
    let mut i = 0;
    while i < rows.len() {
        let mut count = 1usize;
        if rows[i].sub_effects.is_empty() && rows[i].trigger.is_none() {
            while i + count < rows.len() {
                let a = &rows[i];
                let b = &rows[i + count];
                if b.sub_effects.is_empty()
                    && b.trigger.is_none()
                    && effect_row_semantically_equal(a, b)
                {
                    count += 1;
                } else {
                    break;
                }
            }
        }
        let visible_1based = merged.len() + 1;
        for k in 0..count {
            let r = &rows[i + k];
            if r.func_id > 0 && r.target_type != "follower" {
                raw_pos_to_visible_1based.entry(r.position).or_insert(visible_1based);
            }
        }
        let mut row = rows[i].clone();
        if count > 1 {
            row.label = format!("{} ×{count}", row.label);
        }
        merged.push(row);
        i += count;
    }

    // Remap `TriggeredFuncPosition*` raw 1-based func indices in `row.condition` to the final 1-based visible row index
    // (or fallback to `"{prefix}前置效果发动时"` / `"{prefix}前置效果未发动时"` if the referenced raw func was filtered out).
    for row in &mut merged {
        if row.func_id == 0 || row.position >= funcs.len() {
            continue;
        }
        let Some(sv0) = funcs[row.position]
            .get("svals")
            .and_then(|x| x.as_array())
            .and_then(|a| a.first())
            .and_then(|v| v.as_object())
        else {
            continue;
        };
        let tfp_spec: Option<(i64, &'static str)> = sv0
            .get("TriggeredFuncPositionSameTarget")
            .and_then(|x| x.as_i64())
            .filter(|&n| n != 0)
            .map(|n| (n, "同目标"))
            .or_else(|| {
                sv0.get("TriggeredFuncPositionAll")
                    .and_then(|x| x.as_i64())
                    .filter(|&n| n != 0)
                    .map(|n| (n, "全体"))
            })
            .or_else(|| {
                sv0.get("TriggeredFuncPosition")
                    .and_then(|x| x.as_i64())
                    .filter(|&n| n != 0)
                    .map(|n| (n, ""))
            });
        let Some((tfp, variant_prefix)) = tfp_spec else {
            continue;
        };
        let raw_1based = tfp.abs() as usize;
        let verb = if tfp < 0 { "未发动时" } else { "发动时" };
        let old_token = format!("{variant_prefix}第{raw_1based}效果{verb}");
        let new_token = if raw_1based >= 1 {
            if let Some(&vis_1based) = raw_pos_to_visible_1based.get(&(raw_1based - 1)) {
                format!("{variant_prefix}第{vis_1based}效果{verb}")
            } else {
                format!("{variant_prefix}前置效果{verb}")
            }
        } else {
            format!("{variant_prefix}前置效果{verb}")
        };
        if old_token != new_token {
            if let Some(ref mut cond) = row.condition {
                *cond = cond.replace(&old_token, &new_token);
            }
        }
    }

    merged
}

fn parse_skill_cast_conditions(bs: &Value, lookup: &RawLookupCache) -> Vec<String> {
    let mut out = Vec::new();
    // Mirror Chaldea `func.dart:260-294`: `actIndividuality` (servant equip restriction or trait restriction).
    let act_refs = extract_trait_refs(bs.get("actIndividuality"));
    if !act_refs.is_empty() {
        let is_svt = act_refs
            .iter()
            .any(|r| lookup.servants_by_id.contains_key(&r.id));
        let mut names: Vec<String> = Vec::with_capacity(act_refs.len());
        for r in &act_refs {
            let base = if let Some((svt_name, class_name)) = lookup.servants_by_id.get(&r.id) {
                if class_name.is_empty() {
                    svt_name.clone()
                } else {
                    format!("{svt_name}({class_name})")
                }
            } else {
                resolve_card_or_trait_name_cn(lookup, r.id)
                    .unwrap_or_else(|| format!("特性#{}", r.id))
            };
            let formatted = if r.negative {
                format!("非{base}")
            } else {
                base
            };
            if !names.contains(&formatted) {
                names.push(formatted);
            }
        }
        if !names.is_empty() {
            let joined = names.join("/");
            if is_svt {
                out.push(format!("仅{joined}装备时生效"));
            } else {
                out.push(format!("仅持有{joined}特性时生效"));
            }
        }
    }

    let Some(sc) = bs.get("script").and_then(|v| v.as_object()) else {
        return out;
    };
    let format_num_series = |key: &str, prefix: &str, suffix: &str, div: Option<f64>| -> Option<String> {
        let arr = sc.get(key)?.as_array()?;
        let nums: Vec<i64> = arr.iter().filter_map(|x| x.as_i64()).collect();
        if nums.is_empty() {
            return None;
        }
        let fmt = |v: i64| -> String {
            if let Some(d) = div {
                format_percent(v, d)
            } else {
                format!("{v}{suffix}")
            }
        };
        let mut distinct: Vec<i64> = Vec::new();
        for &v in &nums {
            if !distinct.contains(&v) {
                distinct.push(v);
            }
        }
        if distinct.len() == 1 {
            Some(format!("{prefix}{}", fmt(distinct[0])))
        } else if distinct.len() <= 5 {
            let curve: Vec<String> = distinct.iter().map(|&v| fmt(v)).collect();
            Some(format!("{prefix}{}", curve.join("→")))
        } else {
            let first = nums[0];
            let last = *nums.last().unwrap();
            Some(format!("{prefix}{}→…→{}", fmt(first), fmt(last)))
        }
    };
    if let Some(s) = format_num_series("HP_PER_LOWER", "HP≤", "", Some(10.0)) {
        out.push(s);
    }
    if let Some(s) = format_num_series("HP_PER_HIGHER", "HP≥", "", Some(10.0)) {
        out.push(s);
    }
    if let Some(s) = format_num_series("HP_VAL_LOWER", "HP≤", "", None) {
        out.push(s);
    }
    if let Some(s) = format_num_series("HP_VAL_HIGHER", "HP≥", "", None) {
        out.push(s);
    }
    if let Some(s) = format_num_series("NP_HIGHER", "NP≥", "%", None) {
        out.push(s);
    }
    if let Some(s) = format_num_series("NP_LOWER", "NP≤", "%", None) {
        out.push(s);
    }
    if let Some(s) = format_num_series("STAR_HIGHER", "暴击星≥", "", None) {
        out.push(s);
    }
    if let Some(s) = format_num_series("STAR_LOWER", "暴击星≤", "", None) {
        out.push(s);
    }
    if let Some(s) = format_num_series("battleStartRemainingTurn", "开场剩余回合≤", "回合", None) {
        out.push(s);
    }
    if let Some(arr) = sc.get("actRarity").and_then(|v| v.as_array()) {
        let format_rarity_list = |list: &Vec<Value>| -> Option<String> {
            let mut rarities: Vec<i64> = list.iter().filter_map(|x| x.as_i64()).collect();
            if rarities.is_empty() {
                return None;
            }
            rarities.sort_unstable();
            rarities.dedup();
            let mut ranges: Vec<String> = Vec::new();
            let mut i = 0;
            while i < rarities.len() {
                let start = rarities[i];
                let mut end = start;
                while i + 1 < rarities.len() && rarities[i + 1] == end + 1 {
                    i += 1;
                    end = rarities[i];
                }
                if end > start {
                    ranges.push(format!("{start}~{end}★"));
                } else {
                    ranges.push(format!("{start}★"));
                }
                i += 1;
            }
            Some(ranges.join("/"))
        };
        let mut all_formatted: Vec<String> = Vec::new();
        for item in arr {
            if let Some(list) = item.as_array() {
                if let Some(s) = format_rarity_list(list) {
                    all_formatted.push(s);
                }
            }
        }
        if !all_formatted.is_empty() {
            let mut distinct: Vec<String> = Vec::new();
            for s in &all_formatted {
                if !distinct.contains(s) {
                    distinct.push(s.clone());
                }
            }
            if distinct.len() == 1 {
                out.push(format!("目标稀有度 {}", distinct[0]));
            } else if distinct.len() <= 5 {
                out.push(format!("目标稀有度 {}", distinct.join("→")));
            } else {
                out.push(format!(
                    "目标稀有度 {}→…→{}",
                    all_formatted[0],
                    all_formatted.last().unwrap()
                ));
            }
        }
    }
    out
}

fn format_common_release_condition(c: &Value, lookup: &RawLookupCache) -> Option<String> {
    let ctype = c.get("condType").and_then(|x| x.as_str()).unwrap_or("");
    let cid = c.get("condId").and_then(|x| x.as_i64()).unwrap_or(0);
    let cnum = c.get("condNum").and_then(|x| x.as_i64()).unwrap_or(0);
    match ctype {
        "questClear" if cid > 0 => {
            if let Some(qnm) = lookup.quest_names.get(&cid) {
                Some(format!("通关关卡 {cid}（{qnm}）"))
            } else {
                Some(format!("通关关卡 {cid}"))
            }
        }
        "questNotClear" if cid > 0 => {
            if let Some(qnm) = lookup.quest_names.get(&cid) {
                Some(format!("未通关关卡 {cid}（{qnm}）"))
            } else {
                Some(format!("未通关关卡 {cid}"))
            }
        }
        "beforeQuestClearTime" if cid > 0 => {
            let date_str = if cnum > 0 {
                format!("在 {} 前", format_unix_date_utc(cnum))
            } else {
                String::new()
            };
            if let Some(qnm) = lookup.quest_names.get(&cid) {
                Some(format!("{date_str}通关关卡 {cid}（{qnm}）"))
            } else {
                Some(format!("{date_str}通关关卡 {cid}"))
            }
        }
        "date" if cnum > 0 => Some(format!("{} 起", format_unix_date_utc(cnum))),
        "beforeSpecifiedDate" if cnum > 0 => Some(format!("{} 前", format_unix_date_utc(cnum))),
        "svtLimit" if cnum > 0 => Some(format!("灵基再临 {cnum}")),
        "svtFriendship" if cnum > 0 => Some(format!("羁绊 Lv.{cnum}")),
        "shopFlagOn" if cid > 0 => Some("商店兑换解锁".to_string()),
        _ => None,
    }
}

fn parse_skill_name_variants(
    bs: &Value,
    lookup: &RawLookupCache,
    region: &str,
) -> Vec<SkillNameVariant> {
    let Some(arr) = bs.get("skillAdd").and_then(|x| x.as_array()) else {
        return Vec::new();
    };
    let is_jp = translate_region_code(region) == "JP";
    let mut out = Vec::new();
    for item in arr {
        let orig = item.get("name").and_then(|x| x.as_str()).unwrap_or("").trim();
        if orig.is_empty() {
            continue;
        }
        let (name, name_hit) = translate_for_region(&lookup.mappings, "skill_names", orig, region);
        let mut cond_quest_id: Option<i64> = None;
        let mut cond_quest_name: Option<String> = None;
        let mut cond_quest_name_untranslated = false;
        let mut parts: Vec<String> = Vec::new();
        if let Some(conds) = item.get("releaseConditions").and_then(|x| x.as_array()) {
            for c in conds {
                let ctype = c.get("condType").and_then(|x| x.as_str()).unwrap_or("");
                let cid = c.get("condId").and_then(|x| x.as_i64()).unwrap_or(0);
                if matches!(ctype, "questClear" | "beforeQuestClearTime") && cid > 0 && cond_quest_id.is_none() {
                    cond_quest_id = Some(cid);
                    cond_quest_name = lookup.quest_names.get(&cid).cloned();
                    cond_quest_name_untranslated = !is_jp && lookup.quest_names_untranslated.contains(&cid);
                }
                if let Some(txt) = format_common_release_condition(c, lookup) {
                    if !parts.contains(&txt) {
                        parts.push(txt);
                    }
                }
            }
        }
        let cond_summary = if parts.is_empty() {
            None
        } else {
            Some(parts.join(" · "))
        };
        out.push(SkillNameVariant {
            name,
            original_name: orig.to_string(),
            name_untranslated: !is_jp && !name_hit,
            cond_quest_id,
            cond_quest_name,
            cond_quest_name_untranslated,
            cond_summary,
        });
    }
    out
}

#[allow(dead_code)]
fn parse_skill_unlock_condition(
    sk_ref: Option<&Value>,
    lookup: &RawLookupCache,
    region: &str,
) -> Option<SkillUnlockCondition> {
    parse_skill_unlock_condition_with_costumes(sk_ref, None, lookup, region)
}

fn parse_skill_unlock_condition_with_costumes(
    sk_ref: Option<&Value>,
    profile_costumes: Option<&Map<String, Value>>,
    lookup: &RawLookupCache,
    region: &str,
) -> Option<SkillUnlockCondition> {
    let r = sk_ref?;
    let cond_quest_id = r.get("condQuestId").and_then(|x| x.as_i64()).unwrap_or(0);
    let cond_quest_phase = r.get("condQuestPhase").and_then(|x| x.as_i64()).unwrap_or(0);
    let cond_limit_count = r.get("condLimitCount").and_then(|x| x.as_i64()).unwrap_or(0);
    let cond_lv = r.get("condLv").and_then(|x| x.as_i64()).unwrap_or(0);
    let cond_friendship_rank = r.get("condFriendshipRank").and_then(|x| x.as_i64()).unwrap_or(0);

    let mut parts: Vec<String> = Vec::new();
    let mut summary_untranslated = false;
    let cond_quest_name = if cond_quest_id > 0 {
        if lookup.quest_names_untranslated.contains(&cond_quest_id) {
            summary_untranslated = true;
        }
        lookup.quest_names.get(&cond_quest_id).cloned()
    } else {
        None
    };
    if cond_quest_id > 0 {
        let phase_txt = if cond_quest_phase > 0 {
            format!(" 节{cond_quest_phase}")
        } else {
            String::new()
        };
        if let Some(ref qnm) = cond_quest_name {
            parts.push(format!("通关关卡 {cond_quest_id}（{qnm}{phase_txt}）"));
        } else {
            parts.push(format!("通关关卡 {cond_quest_id}{phase_txt}"));
        }
    }
    // Default ascension unlock stages (`condLimitCount`, e.g. S2 at Asc 1 / S3 at Asc 3) are
    // standard FGO skill progression and should NOT be shown as clutter unlock badges.
    // We still preserve `cond_limit_count` on `SkillUnlockCondition` for CE MLB detection.
    if cond_lv > 0 {
        parts.push(format!("从者 Lv.{cond_lv}"));
    }
    if cond_friendship_rank > 0 {
        parts.push(format!("羁绊 Lv.{cond_friendship_rank}"));
    }
    // Also parse `releaseConditions` (used by NPs, costume-gated NPs, and append skills!)
    let is_jp = translate_region_code(region) == "JP";
    if let Some(rc_arr) = r.get("releaseConditions").and_then(|x| x.as_array()) {
        for rc in rc_arr {
            let ctype = rc.get("condType").and_then(|x| x.as_str()).unwrap_or("");
            let cid = rc.get("condId").and_then(|x| x.as_i64()).unwrap_or(0);
            let cnum = rc.get("condNum").and_then(|x| x.as_i64()).unwrap_or(0);
            if ctype == "svtLimit" {
                continue;
            }
            if matches!(ctype, "questClear" | "questNotClear" | "beforeQuestClearTime")
                && cid > 0
                && lookup.quest_names_untranslated.contains(&cid)
            {
                summary_untranslated = true;
            }
            let txt = if ctype == "equipWithTargetCostume" && cnum > 0 {
                if let Some((cname, hit)) =
                    resolve_servant_costume_name(profile_costumes, cnum, lookup, region)
                {
                    if !is_jp && !hit {
                        summary_untranslated = true;
                    }
                    Some(format!("装备灵衣「{cname}」"))
                } else if matches!(cnum, 1 | 2 | 3) {
                    Some(format!("灵基再临 {cnum} 形态"))
                } else {
                    Some(format!("装备灵衣 #{cnum}"))
                }
            } else {
                format_common_release_condition(rc, lookup)
            };
            if let Some(t) = txt {
                if !parts.contains(&t) {
                    parts.push(t);
                }
            }
        }
    }
    if cond_quest_id <= 0
        && cond_limit_count <= 0
        && cond_lv <= 0
        && cond_friendship_rank <= 0
        && parts.is_empty()
    {
        return None;
    }

    // Mirror Chaldea `skill_tab.dart:32-52` & `td_tab.dart:192-212`: quest JP & regional release dates.
    let reg_code = translate_region_code(region);
    let jp_release_date = if cond_quest_id > 0 {
        lookup
            .quest_opened_at
            .get(&cond_quest_id)
            .copied()
            .or_else(|| {
                lookup
                    .quest_release
                    .get(&cond_quest_id)
                    .and_then(|m| m.get("JP").copied())
            })
            .filter(|&ts| ts >= MIN_VALID_FGO_RELEASE_TS)
            .map(|ts| format_unix_date_for_region(ts, "JP"))
            .filter(|s| !s.is_empty())
    } else {
        None
    };
    let (region_release_date, region_release_region) = if cond_quest_id > 0 && reg_code != "JP" {
        match lookup
            .quest_release
            .get(&cond_quest_id)
            .and_then(|m| m.get(reg_code).copied())
            .filter(|&ts| ts >= MIN_VALID_FGO_RELEASE_TS)
            .map(|ts| format_unix_date_for_region(ts, reg_code))
            .filter(|s| !s.is_empty())
        {
            Some(dt) => (Some(dt), Some(reg_code.to_string())),
            None => (None, None),
        }
    } else {
        (None, None)
    };

    Some(SkillUnlockCondition {
        cond_quest_id,
        cond_quest_phase,
        cond_quest_name,
        cond_limit_count,
        cond_lv,
        cond_friendship_rank,
        summary: (!parts.is_empty()).then(|| parts.join(" · ")),
        summary_untranslated,
        jp_release_date,
        region_release_date,
        region_release_region,
    })
}

fn build_skill_detail(
    skill_id: i64,
    slot: i64,
    strength_status: i64,
    priority: i64,
    lookup: &RawLookupCache,
    region: &str,
    use_cn_atlas: bool,
) -> Option<WikiSkillDetail> {
    build_skill_detail_with_ref(skill_id, slot, strength_status, priority, None, lookup, region, use_cn_atlas)
}

fn build_skill_detail_with_ref(
    skill_id: i64,
    slot: i64,
    strength_status: i64,
    priority: i64,
    sk_ref: Option<&Value>,
    lookup: &RawLookupCache,
    region: &str,
    use_cn_atlas: bool,
) -> Option<WikiSkillDetail> {
    build_skill_detail_with_ref_and_costumes(
        skill_id,
        slot,
        strength_status,
        priority,
        sk_ref,
        None,
        lookup,
        region,
        use_cn_atlas,
    )
}

fn build_skill_detail_with_ref_and_costumes(
    skill_id: i64,
    slot: i64,
    strength_status: i64,
    priority: i64,
    sk_ref: Option<&Value>,
    profile_costumes: Option<&Map<String, Value>>,
    lookup: &RawLookupCache,
    region: &str,
    use_cn_atlas: bool,
) -> Option<WikiSkillDetail> {
    let bs = lookup.base_skills.get(&skill_id)?;
    let is_jp = translate_region_code(region) == "JP";
    let orig_name = bs.get("name").and_then(|x| x.as_str()).unwrap_or("").to_string();
    let (name, name_hit) = translate_skill_name_for_region(&lookup.mappings, &orig_name, region);
    let (detail, detail_hit) = translate_detail_text_with_hit(&lookup.mappings, "skill_detail", bs, region);
    let cool_down: Vec<i64> = bs
        .get("coolDown")
        .and_then(|x| x.as_array())
        .map(|a| a.iter().filter_map(|v| v.as_i64()).collect())
        .unwrap_or_default();
    let icon = proxy_asset(bs.get("icon").and_then(|x| x.as_str()), use_cn_atlas);
    let effects = build_skill_effects(bs, lookup, false);
    let name_variants = parse_skill_name_variants(bs, lookup, region);
    let unlock_condition =
        parse_skill_unlock_condition_with_costumes(sk_ref, profile_costumes, lookup, region);
    let cast_conditions = parse_skill_cast_conditions(bs, lookup);
    let select_options = parse_skill_select_options(bs, lookup, region);
    let script_notes = parse_script_notes(bs, lookup, region);
    Some(WikiSkillDetail {
        id: skill_id,
        slot,
        strength_status,
        priority,
        name,
        original_name: orig_name.clone(),
        name_untranslated: !is_jp && !orig_name.is_empty() && !name_hit,
        icon,
        cool_down,
        detail: detail.clone(),
        detail_untranslated: !is_jp && !detail.is_empty() && !detail_hit,
        effects,
        variant_label: None,
        unlock_condition,
        name_variants,
        cast_conditions,
        select_options,
        script_notes,
        is_mlb: false,
        is_default: false,
    })
}

// ============================================================================
// Rich Detail Query Implementations
// ============================================================================

pub fn get_wiki_index_impl() -> Result<WikiIndexPayload, String> {
    let idx = ensure_index()?;
    let settings = load_settings();
    let use_cn = settings.atlas_asset;

    let servants = idx
        .servants
        .iter()
        .map(|s| {
            let mut c = s.clone();
            c.icon = proxy_asset(c.icon.as_deref(), use_cn);
            c.class_icon = proxy_asset(c.class_icon.as_deref(), use_cn);
            c
        })
        .collect();
    let craft_essences = idx
        .craft_essences
        .iter()
        .map(|c| {
            let mut x = c.clone();
            x.icon = proxy_asset(x.icon.as_deref(), use_cn);
            x.equip_face = proxy_asset(x.equip_face.as_deref(), use_cn);
            x
        })
        .collect();
    let items = idx
        .items
        .iter()
        .map(|i| {
            let mut x = i.clone();
            x.icon = proxy_asset(x.icon.as_deref(), use_cn);
            x
        })
        .collect();
    let mystic_codes = idx
        .mystic_codes
        .iter()
        .map(|m| {
            let mut x = m.clone();
            x.icon = proxy_asset(x.icon.as_deref(), use_cn);
            x.master_face_male = proxy_asset(x.master_face_male.as_deref(), use_cn);
            x.master_face_female = proxy_asset(x.master_face_female.as_deref(), use_cn);
            x
        })
        .collect();
    let command_codes = idx
        .command_codes
        .iter()
        .map(|c| {
            let mut x = c.clone();
            x.icon = proxy_asset(x.icon.as_deref(), use_cn);
            x
        })
        .collect();

    let enemies = idx
        .enemies
        .iter()
        .map(|e| {
            let mut c = e.clone();
            c.icon = proxy_asset(c.icon.as_deref(), use_cn);
            c.class_icon = proxy_asset(c.class_icon.as_deref(), use_cn);
            c
        })
        .collect();

    Ok(WikiIndexPayload {
        data_version: idx.data_version,
        updated_utc: idx.updated_utc.clone(),
        atlas_mirror_cn: use_cn,
        servants,
        enemies,
        trait_catalog: idx.trait_catalog.clone(),
        craft_essences,
        items,
        mystic_codes,
        command_codes,
        class_names: idx.class_names.clone(),
    })
}

fn find_raw_in_shard(shard_file: &str, id: i64) -> Result<Value, String> {
    let root = chaldea_root_dir()?;
    let path = root.join("raw").join(shard_file);
    let Value::Array(arr) = read_json_file(&path)? else {
        return Err("invalid_shard".to_string());
    };
    arr.into_iter()
        .find(|v| v.get("id").and_then(|x| x.as_i64()) == Some(id))
        .ok_or_else(|| "not_found".to_string())
}

fn is_masked_true_name(name: &str) -> bool {
    let t = name.trim();
    t.is_empty() || t.contains("？？？") || t.contains("???")
}

fn dedup_np_ids(nps: &[&WikiNpDetail]) -> Vec<i64> {
    // Keep highest-priority entry when duplicate story-quest NPs share identical (name, strength_status, card, np_category, slot)
    // OR identical combat mechanics (name, card, np_category, effects).
    let mut best: Vec<&WikiNpDetail> = Vec::new();
    for &np in nps {
        if let Some(pos) = best.iter().position(|existing| {
            (existing.name == np.name
                && existing.strength_status == np.strength_status
                && existing.card == np.card
                && existing.np_category == np.np_category
                && existing.slot == np.slot)
                || (existing.name == np.name
                    && existing.card == np.card
                    && existing.np_category == np.np_category
                    && effects_semantically_equal(&existing.effects, &np.effects))
        }) {
            let prefer_new = (best[pos].slot >= 90 && np.slot < 90)
                || (best[pos].slot < 90 && np.slot < 90 && np.priority >= best[pos].priority);
            if prefer_new {
                best[pos] = np;
            }
        } else {
            best.push(np);
        }
    }
    best.into_iter().map(|n| n.id).collect()
}

fn dedup_skill_ids(skills: &[&WikiSkillDetail]) -> Vec<i64> {
    // Collapse story/temporary duplicate skills with identical (slot, name, strength_status, cool_down, unlock_condition, effects),
    // never merging entries with different unlock requirements or cooldowns.
    let mut best: Vec<&WikiSkillDetail> = Vec::new();
    for &sk in skills {
        if let Some(pos) = best.iter().position(|existing| {
            existing.slot == sk.slot
                && existing.name == sk.name
                && existing.strength_status == sk.strength_status
                && existing.cool_down == sk.cool_down
                && existing.unlock_condition == sk.unlock_condition
                && effects_semantically_equal(&existing.effects, &sk.effects)
        }) {
            if sk.priority >= best[pos].priority {
                best[pos] = sk;
            }
        } else {
            best.push(sk);
        }
    }
    best.into_iter().map(|s| s.id).collect()
}

fn extract_np_costume_cond_nums(np_ref: &Value) -> Vec<i64> {
    let Some(arr) = np_ref.get("releaseConditions").and_then(|x| x.as_array()) else {
        return Vec::new();
    };
    arr.iter()
        .filter(|c| c.get("condType").and_then(|x| x.as_str()) == Some("equipWithTargetCostume"))
        .filter_map(|c| c.get("condNum").and_then(|x| x.as_i64()))
        .collect()
}

fn extract_costume_cond_nums_from_svt_entries(
    base_obj: Option<&Value>,
    entries_key: &str,
    svt_id: i64,
) -> Vec<i64> {
    let mut out = Vec::new();
    let Some(arr) = base_obj
        .and_then(|v| v.get(entries_key))
        .and_then(|v| v.as_array())
    else {
        return out;
    };
    for entry in arr {
        if svt_id > 0 {
            if let Some(eid) = entry.get("svtId").and_then(|x| x.as_i64()) {
                if eid != svt_id {
                    continue;
                }
            }
        }
        for c in extract_np_costume_cond_nums(entry) {
            if !out.contains(&c) {
                out.push(c);
            }
        }
    }
    out
}

fn extract_bracketed_segment<'a>(text: &'a str, open: &str, close: &str) -> Option<&'a str> {
    let start = text.find(open)? + open.len();
    let rest = &text[start..];
    let end = rest.find(close)?;
    let inner = rest[..end].trim();
    if inner.is_empty() {
        None
    } else {
        Some(inner)
    }
}

fn derive_rank_up_variant_labels(group: &mut [WikiSkillDetail]) {
    if group.len() < 2 {
        return;
    }
    // Pattern 1: Distinct `「...」` popup title inside effects (e.g. Beni-enma Berserker 1·炒荞麦面 .. 6·芭菲)
    let quoted_popups: Vec<Option<String>> = group
        .iter()
        .map(|sk| {
            sk.effects
                .iter()
                .find_map(|e| extract_bracketed_segment(&e.label, "「", "」").map(|s| s.to_string()))
        })
        .collect();
    if quoted_popups.iter().all(|x| x.is_some()) {
        let distinct: HashSet<&str> = quoted_popups.iter().filter_map(|x| x.as_deref()).collect();
        if distinct.len() >= 2 {
            for (i, sk) in group.iter_mut().enumerate() {
                if let Some(ref tag) = quoted_popups[i] {
                    sk.variant_label = Some(format!("{}·{tag}", i + 1));
                }
            }
            return;
        }
    }

    // Pattern 2: Leading `【...】` mode header in detail (e.g. Mash Paladin 【通常时】 / 【圣剑装填时】)
    let leading_tags: Vec<Option<String>> = group
        .iter()
        .map(|sk| {
            let trimmed = sk.detail.trim_start();
            if trimmed.starts_with('【') {
                extract_bracketed_segment(trimmed, "【", "】").map(|s| s.to_string())
            } else {
                None
            }
        })
        .collect();
    if leading_tags.iter().all(|x| x.is_some()) {
        let distinct: HashSet<&str> = leading_tags.iter().filter_map(|x| x.as_deref()).collect();
        if distinct.len() >= 2 {
            for (i, sk) in group.iter_mut().enumerate() {
                sk.variant_label = leading_tags[i].clone();
            }
            return;
        }
    }

    // Pattern 3: Distinct skill names / rank suffixes (e.g. Summer Kiara B / B+ / A, A / A+ / A++)
    let distinct_names: HashSet<&str> = group.iter().map(|s| s.name.as_str()).collect();
    if distinct_names.len() == group.len() {
        // If all names share a common prefix before the last space, show just the rank suffix (e.g. B / B+ / A)
        let prefixes: HashSet<&str> = group
            .iter()
            .filter_map(|s| s.name.rsplit_once(' ').map(|(p, _)| p))
            .collect();
        if prefixes.len() == 1 {
            for (i, sk) in group.iter_mut().enumerate() {
                let rank_part = sk
                    .name
                    .rsplit_once(' ')
                    .map(|(_, r)| r.trim())
                    .filter(|r| !r.is_empty());
                sk.variant_label = Some(match rank_part {
                    Some(r) if i == 0 => format!("初始 {r}"),
                    Some(r) => format!("+{i}阶 {r}"),
                    None => format!("阶段 {}", i + 1),
                });
            }
            return;
        }
        for sk in group.iter_mut() {
            sk.variant_label = Some(sk.name.clone());
        }
        return;
    }

    // Universal fallback
    for (i, sk) in group.iter_mut().enumerate() {
        sk.variant_label = Some(format!("阶段 {}", i + 1));
    }
}

fn resolve_servant_costume_name(
    profile_costumes: Option<&Map<String, Value>>,
    costume_id: i64,
    lookup: &RawLookupCache,
    region: &str,
) -> Option<(String, bool)> {
    let pc = profile_costumes?;
    let key = costume_id.to_string();
    let entry = pc.get(&key).or_else(|| {
        pc.values()
            .find(|cv| cv.get("id").and_then(|x| x.as_i64()) == Some(costume_id))
    })?;
    let jp_name = entry
        .get("shortName")
        .or_else(|| entry.get("name"))
        .and_then(|x| x.as_str())
        .map(|s| s.trim())
        .filter(|s| !s.is_empty())?;
    let (tr, hit) = translate_for_region(&lookup.mappings, "costume_names", jp_name, region);
    Some((tr, hit))
}

fn parse_overwrite_class_passives(
    svt: &Value,
    lookup: &RawLookupCache,
    region: &str,
    use_cn_atlas: bool,
) -> Vec<WikiOverwritePassiveGroup> {
    let Some(ocp) = svt.pointer("/ascensionAdd/overwriteClassPassive").and_then(|v| v.as_object()) else {
        return Vec::new();
    };
    // Group identical passive ID lists across costumes/ascensions
    let mut groups_by_ids: Vec<(Vec<i64>, Vec<i64>, Vec<i64>)> = Vec::new();
    if let Some(cmap) = ocp.get("costume").and_then(|v| v.as_object()) {
        let mut entries: Vec<(i64, Vec<i64>)> = cmap
            .iter()
            .filter_map(|(k, v)| {
                let cid = k.parse::<i64>().ok()?;
                let ids: Vec<i64> = v.as_array()?.iter().filter_map(|x| x.as_i64()).collect();
                if ids.is_empty() {
                    None
                } else {
                    Some((cid, ids))
                }
            })
            .collect();
        entries.sort_by_key(|(cid, _)| *cid);
        for (cid, ids) in entries {
            if let Some(g) = groups_by_ids.iter_mut().find(|(_, _, existing)| *existing == ids) {
                if !g.0.contains(&cid) {
                    g.0.push(cid);
                }
            } else {
                groups_by_ids.push((vec![cid], Vec::new(), ids));
            }
        }
    }
    if let Some(amap) = ocp.get("ascension").and_then(|v| v.as_object()) {
        let mut entries: Vec<(i64, Vec<i64>)> = amap
            .iter()
            .filter_map(|(k, v)| {
                let asc = k.parse::<i64>().ok()?;
                let ids: Vec<i64> = v.as_array()?.iter().filter_map(|x| x.as_i64()).collect();
                if ids.is_empty() {
                    None
                } else {
                    Some((asc, ids))
                }
            })
            .collect();
        entries.sort_by_key(|(asc, _)| *asc);
        for (asc, ids) in entries {
            if let Some(g) = groups_by_ids.iter_mut().find(|(_, _, existing)| *existing == ids) {
                if !g.1.contains(&asc) {
                    g.1.push(asc);
                }
            } else {
                groups_by_ids.push((Vec::new(), vec![asc], ids));
            }
        }
    }

    let profile_costumes = svt.pointer("/profile/costume").and_then(|v| v.as_object());
    let is_jp = translate_region_code(region) == "JP";
    let mut out = Vec::new();
    for (idx, (costume_ids, ascensions, passive_ids)) in groups_by_ids.into_iter().enumerate() {
        let mut skills = Vec::new();
        for (pi, &sid) in passive_ids.iter().enumerate() {
            if let Some(d) = build_skill_detail(sid, (pi + 1) as i64, 0, pi as i64, lookup, region, use_cn_atlas) {
                skills.push(d);
            }
        }
        let mut lbl_parts = Vec::new();
        let mut label_untranslated = false;
        if !costume_ids.is_empty() {
            let cs: Vec<String> = costume_ids
                .iter()
                .map(|c| {
                    if let Some((cn, hit)) =
                        resolve_servant_costume_name(profile_costumes, *c, lookup, region)
                    {
                        if !is_jp && !hit {
                            label_untranslated = true;
                        }
                        cn
                    } else {
                        format!("#{c}")
                    }
                })
                .collect();
            lbl_parts.push(format!("灵衣「{}」", cs.join(" / ")));
        }
        if !ascensions.is_empty() {
            let ascs: Vec<String> = ascensions.iter().map(|a| format!("灵基{a}")).collect();
            lbl_parts.push(ascs.join("/"));
        }
        let label = if lbl_parts.is_empty() {
            format!("形态覆盖被动 {}", idx + 1)
        } else {
            format!("{} 覆盖职阶被动", lbl_parts.join(" · "))
        };
        out.push(WikiOverwritePassiveGroup {
            key: format!("overwrite_{}", idx + 1),
            label,
            label_untranslated,
            costume_ids,
            ascensions,
            passive_ids,
            skills,
        });
    }
    out
}

fn parse_extra_passives(
    svt: &Value,
    lookup: &RawLookupCache,
    region: &str,
    use_cn_atlas: bool,
) -> (
    Vec<WikiExtraPassiveEntry>,
    Vec<WikiExtraPassiveEntry>,
    Vec<WikiExtraPassiveEntry>,
) {
    let profile_costumes = svt.pointer("/profile/costume").and_then(|v| v.as_object());
    let Some(arr) = svt.get("extraPassive").and_then(|v| v.as_array()) else {
        return (Vec::new(), Vec::new(), Vec::new());
    };
    let now_ts = std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .map(|d| d.as_secs() as i64)
        .unwrap_or(0);

    let mut raw_entries: Vec<(i64, &Value)> = arr
        .iter()
        .map(|ep| {
            let started = ep
                .pointer("/extraPassive/0/startedAt")
                .and_then(|x| x.as_i64())
                .unwrap_or(0);
            (started, ep)
        })
        .collect();
    raw_entries.sort_by(|a, b| b.0.cmp(&a.0));

    let mut fixed = Vec::new();
    let mut main = Vec::new();
    let mut event = Vec::new();
    let mut seen_ids: HashSet<(i64, i64)> = HashSet::new();

    for (idx, (_, ep)) in raw_entries.into_iter().enumerate() {
        let Some(sid) = ep.get("id").and_then(|x| x.as_i64()) else {
            continue;
        };
        let metas: Vec<&Value> = ep
            .get("extraPassive")
            .and_then(|v| v.as_array())
            .map(|a| a.iter().collect())
            .unwrap_or_default();
        let first_meta = metas.first().copied();
        // Collect ALL valid event IDs from both `eventId` and `script.otherValidEventId` (Chaldea `skill.dart:913-922`)
        let mut all_event_ids: Vec<i64> = Vec::new();
        for m in &metas {
            if let Some(eid) = m.get("eventId").and_then(|x| x.as_i64()).filter(|&id| id > 0) {
                if !all_event_ids.contains(&eid) {
                    all_event_ids.push(eid);
                }
            }
            if let Some(other) = m.pointer("/script/otherValidEventId") {
                match other {
                    Value::Array(arr) => {
                        for item in arr {
                            if let Some(eid) = item.as_i64().filter(|&id| id > 0) {
                                if !all_event_ids.contains(&eid) {
                                    all_event_ids.push(eid);
                                }
                            }
                        }
                    }
                    v if v.as_i64().is_some_and(|id| id > 0) => {
                        let eid = v.as_i64().unwrap();
                        if !all_event_ids.contains(&eid) {
                            all_event_ids.push(eid);
                        }
                    }
                    _ => {}
                }
            }
        }
        let event_id = all_event_ids.first().copied().unwrap_or(0);
        if !seen_ids.insert((sid, event_id)) {
            continue;
        }
        let ev_brief = if event_id > 0 {
            lookup.event_meta.get(&event_id)
        } else {
            None
        };
        let started_at = metas
            .iter()
            .filter_map(|m| m.get("startedAt").and_then(|x| x.as_i64()).filter(|&t| t > 0))
            .min()
            .or_else(|| ev_brief.map(|e| e.started_at).filter(|&t| t > 0))
            .unwrap_or(0);
        let ended_at = metas
            .iter()
            .filter_map(|m| m.get("endedAt").and_then(|x| x.as_i64()).filter(|&t| t > 0))
            .max()
            .or_else(|| ev_brief.map(|e| e.ended_at).filter(|&t| t > 0))
            .unwrap_or(0);
        // Align `is_limited` with Chaldea `skill.dart:891` (< 700 days window OR ended_at < 2030 placeholder).
        let is_limited = (started_at > 0 && ended_at > started_at && (ended_at - started_at) < 700 * 86_400)
            || (ended_at > 0 && ended_at < 1_890_000_000);
        let is_expired = is_limited && ended_at > 0 && now_ts > ended_at;

        let Some(mut skill) = build_skill_detail_with_ref_and_costumes(
            sid,
            (idx + 1) as i64,
            0,
            idx as i64,
            first_meta,
            profile_costumes,
            lookup,
            region,
            use_cn_atlas,
        ) else {
            continue;
        };
        // Aggregate ALL condition groups in `extraPassive` (preserve cond_limit_count, cond_lv, & script.condIndividuality!)
        if !metas.is_empty() {
            let mut all_cond_parts: Vec<String> = Vec::new();
            let mut first_qid = 0i64;
            let mut first_qphase = 0i64;
            let mut first_limit = 0i64;
            let mut first_lv = 0i64;
            let mut first_fs = 0i64;
            let mut summary_untranslated = false;
            let mut jp_release_date: Option<String> = None;
            let mut region_release_date: Option<String> = None;
            let mut region_release_region: Option<String> = None;
            for m in &metas {
                if let Some(uc) =
                    parse_skill_unlock_condition_with_costumes(Some(m), profile_costumes, lookup, region)
                {
                    if first_qid == 0 && uc.cond_quest_id > 0 {
                        first_qid = uc.cond_quest_id;
                        first_qphase = uc.cond_quest_phase;
                        jp_release_date = uc.jp_release_date;
                        region_release_date = uc.region_release_date;
                        region_release_region = uc.region_release_region;
                    }
                    if first_limit == 0 && uc.cond_limit_count > 0 {
                        first_limit = uc.cond_limit_count;
                    }
                    if first_lv == 0 && uc.cond_lv > 0 {
                        first_lv = uc.cond_lv;
                    }
                    if first_fs == 0 && uc.cond_friendship_rank > 0 {
                        first_fs = uc.cond_friendship_rank;
                    }
                    if uc.summary_untranslated {
                        summary_untranslated = true;
                    }
                    if let Some(sum) = uc.summary {
                        if !all_cond_parts.contains(&sum) {
                            all_cond_parts.push(sum);
                        }
                    }
                }
                // Round-3 #6: `script.condIndividuality` (Chaldea `skill_descriptor.dart:266-276`)
                let cond_indiv_refs = extract_trait_refs(m.pointer("/script/condIndividuality"));
                if let Some(clause) = format_trait_refs_clause(
                    &cond_indiv_refs,
                    lookup,
                    "",
                    "特性",
                    "非特性",
                    "",
                    false,
                    false,
                    false,
                ) {
                    if !all_cond_parts.contains(&clause) {
                        all_cond_parts.push(clause);
                    }
                }
            }
            if !all_cond_parts.is_empty() {
                skill.unlock_condition = Some(SkillUnlockCondition {
                    cond_quest_id: first_qid,
                    cond_quest_phase: first_qphase,
                    cond_quest_name: (first_qid > 0)
                        .then(|| lookup.quest_names.get(&first_qid).cloned())
                        .flatten(),
                    cond_limit_count: first_limit,
                    cond_lv: first_lv,
                    cond_friendship_rank: first_fs,
                    summary: Some(all_cond_parts.join(" · ")),
                    summary_untranslated,
                    jp_release_date,
                    region_release_date,
                    region_release_region,
                });
            }
        }
        let mut ev_names: Vec<String> = Vec::new();
        for &eid in &all_event_ids {
            if let Some(ev) = lookup.event_meta.get(&eid) {
                if !ev.name.is_empty() && !ev_names.contains(&ev.name) {
                    ev_names.push(ev.name.clone());
                }
            }
        }
        let event_name = (!ev_names.is_empty()).then(|| ev_names.join(" / "));

        // Mirror Chaldea skill_tab.dart#L111-L120 classification using ALL valid event IDs:
        // 1. Bond 15 Dreamfire skill (970663) -> main/special
        // 2. no valid eventId && !is_limited -> fixed permanent extra passive
        // 3. any valid event with main-story warId (< 1000) -> main/special
        // 4. otherwise -> event/historical bonus passive
        let is_main_war = all_event_ids.iter().any(|eid| {
            lookup
                .event_meta
                .get(eid)
                .map(|e| e.war_ids.iter().any(|&w| w > 0 && w < 1000))
                .unwrap_or(false)
        });
        let category = if sid == 970663 || is_main_war {
            "main"
        } else if all_event_ids.is_empty() && !is_limited {
            "fixed"
        } else {
            "event"
        };

        let entry = WikiExtraPassiveEntry {
            category: category.to_string(),
            event_id,
            event_name,
            started_at,
            ended_at,
            is_expired,
            skill,
        };
        match category {
            "fixed" => fixed.push(entry),
            "main" => main.push(entry),
            _ => event.push(entry),
        }
    }

    (fixed, main, event)
}

fn build_combat_forms(
    svt: &Value,
    active_skills: &[WikiSkillDetail],
    noble_phantasms: &[WikiNpDetail],
    class_passives: &[WikiSkillDetail],
    overwrite_class_passives: &[WikiOverwritePassiveGroup],
    rank_up_skill_ids: &HashSet<i64>,
    lookup: &RawLookupCache,
    region: &str,
    true_name: &str,
    pseudonym: Option<&str>,
) -> Vec<WikiCombatForm> {
    let raw_skills = svt.get("skills").and_then(|v| v.as_array());
    let raw_nps = svt.get("noblePhantasms").and_then(|v| v.as_array());
    let svt_id = svt.get("id").and_then(|v| v.as_i64()).unwrap_or(0);

    // Map skill id -> condQuestId & costume condNums (from BOTH svt.skills and baseSkills[id].skillSvts,
    // then propagating to SkillRankUp children!)
    let mut skill_quest: HashMap<i64, i64> = HashMap::new();
    let mut skill_costumes: HashMap<i64, Vec<i64>> = HashMap::new();
    if let Some(arr) = raw_skills {
        for sk in arr {
            if let Some(id) = sk.get("id").and_then(|x| x.as_i64()) {
                let q = sk.get("condQuestId").and_then(|x| x.as_i64()).unwrap_or(0);
                skill_quest.insert(id, q);
                let mut cnums = extract_np_costume_cond_nums(sk);
                for c in extract_costume_cond_nums_from_svt_entries(
                    lookup.base_skills.get(&id),
                    "skillSvts",
                    svt_id,
                ) {
                    if !cnums.contains(&c) {
                        cnums.push(c);
                    }
                }
                if !cnums.is_empty() {
                    let entry = skill_costumes.entry(id).or_default();
                    for c in cnums {
                        if !entry.contains(&c) {
                            entry.push(c);
                        }
                    }
                }
            }
        }
    }
    if let Some(ru_map) = svt.pointer("/script/SkillRankUp").and_then(|v| v.as_object()) {
        for (base_k, val) in ru_map {
            if let Ok(base_id) = base_k.parse::<i64>() {
                if let Some(base_cs) = skill_costumes.get(&base_id).cloned() {
                    if let Some(arr) = val.as_array() {
                        for item in arr {
                            if let Some(eid) = item.as_i64() {
                                let entry = skill_costumes.entry(eid).or_default();
                                for &c in &base_cs {
                                    if !entry.contains(&c) {
                                        entry.push(c);
                                    }
                                }
                            }
                        }
                    }
                }
            }
        }
    }

    // Map NP id -> costume condNums (from BOTH svt.noblePhantasms and baseTds[id].npSvts)
    let mut np_costumes: HashMap<i64, Vec<i64>> = HashMap::new();
    if let Some(arr) = raw_nps {
        for np_ref in arr {
            if let Some(id) = np_ref.get("id").and_then(|x| x.as_i64()) {
                let mut cnums = extract_np_costume_cond_nums(np_ref);
                for c in extract_costume_cond_nums_from_svt_entries(
                    lookup.base_tds.get(&id),
                    "npSvts",
                    svt_id,
                ) {
                    if !cnums.contains(&c) {
                        cnums.push(c);
                    }
                }
                let entry = np_costumes.entry(id).or_default();
                for c in cnums {
                    if !entry.contains(&c) {
                        entry.push(c);
                    }
                }
            }
        }
    }

    // ------------------------------------------------------------------
    // Case 1a: Mash (`svt.type == "heroine"`) — match fgo.wiki playable combat forms:
    // 1. 通常形态 (base)
    // 2. 奥特瑙斯 (playable costumes 12, 13)
    // 3. 圣骑士 / 帕拉丁 (playable costumes 17, 20)
    // Story-only clones (costumes 18, 19) are claimed out of base without creating duplicate story tabs.
    // ------------------------------------------------------------------
    if svt.get("type").and_then(|v| v.as_str()) == Some("heroine") {
        let profile_costumes = svt.pointer("/profile/costume").and_then(|v| v.as_object());
        let base_passive_ids: Vec<i64> = class_passives.iter().map(|p| p.id).collect();
        let ow_costume_passives_raw = svt
            .pointer("/ascensionAdd/overwriteClassPassive/costume")
            .and_then(|v| v.as_object());

        let playable_costume_groups: &[(&str, &[i64])] = &[
            ("costume_12", &[12, 13]),
            ("costume_17", &[17, 20]),
        ];
        let story_only_costumes: &[i64] = &[18, 19];

        let mut claimed_skill_ids: HashSet<i64> = HashSet::new();
        let mut claimed_np_ids: HashSet<i64> = HashSet::new();
        let mut variant_forms: Vec<WikiCombatForm> = Vec::new();

        for &(form_id, cids) in playable_costume_groups {
            let v_skills: Vec<&WikiSkillDetail> = active_skills
                .iter()
                .filter(|sk| {
                    skill_costumes
                        .get(&sk.id)
                        .map(|nums| nums.iter().any(|c| cids.contains(c)))
                        .unwrap_or(false)
                })
                .collect();

            let mut v_np_id_set: HashSet<i64> = noble_phantasms
                .iter()
                .filter(|np| {
                    np_costumes
                        .get(&np.id)
                        .map(|nums| nums.iter().any(|c| cids.contains(c)))
                        .unwrap_or(false)
                })
                .map(|np| np.id)
                .collect();
            // Include linked `tdTypeChangeIDs` from any matched NP (`_transform_tabber.dart:95-98`)
            let initial_np_ids: Vec<i64> = v_np_id_set.iter().copied().collect();
            for nid in initial_np_ids {
                if let Some(linked) = lookup
                    .base_tds
                    .get(&nid)
                    .and_then(|td| td.pointer("/script/tdTypeChangeIDs"))
                    .and_then(|v| v.as_array())
                {
                    for lid in linked.iter().filter_map(|x| x.as_i64()) {
                        if noble_phantasms.iter().any(|np| np.id == lid) {
                            v_np_id_set.insert(lid);
                        }
                    }
                }
            }
            let v_nps: Vec<&WikiNpDetail> = noble_phantasms
                .iter()
                .filter(|np| v_np_id_set.contains(&np.id))
                .collect();

            if v_skills.is_empty() && v_nps.is_empty() {
                continue;
            }
            for sk in &v_skills {
                claimed_skill_ids.insert(sk.id);
            }
            for np in &v_nps {
                claimed_np_ids.insert(np.id);
            }

            // Resolve class passives from exact costume IDs (`_transform_tabber.dart:77-86`)
            let mut v_passives: Vec<i64> = Vec::new();
            if let Some(cmap) = ow_costume_passives_raw {
                for &cid in cids {
                    if let Some(arr) = cmap.get(&cid.to_string()).and_then(|v| v.as_array()) {
                        for pid in arr.iter().filter_map(|x| x.as_i64()) {
                            if !v_passives.contains(&pid) {
                                v_passives.push(pid);
                            }
                        }
                    }
                }
            }
            if v_passives.is_empty() {
                if let Some(grp) = overwrite_class_passives
                    .iter()
                    .find(|g| g.costume_ids.iter().any(|c| cids.contains(c)))
                {
                    v_passives = grp.passive_ids.clone();
                } else {
                    v_passives = base_passive_ids.clone();
                }
            }

            let label = resolve_servant_costume_name(profile_costumes, cids[0], lookup, region)
                .map(|(nm, _)| nm)
                .unwrap_or_else(|| {
                    let joined: Vec<String> = cids.iter().map(|c| c.to_string()).collect();
                    format!("灵衣 {}", joined.join("/"))
                });

            variant_forms.push(WikiCombatForm {
                id: form_id.to_string(),
                label,
                np_ids: dedup_np_ids(&v_nps),
                skill_ids: dedup_skill_ids(&v_skills),
                class_passive_ids: v_passives,
                default_selected: false,
                display_name: None,
            });
        }

        // Exclude story-only costume clones (e.g. 18/19) so they never leak into Base form.
        for sk in active_skills {
            if !claimed_skill_ids.contains(&sk.id)
                && skill_costumes
                    .get(&sk.id)
                    .map(|nums| nums.iter().any(|c| story_only_costumes.contains(c)))
                    .unwrap_or(false)
            {
                claimed_skill_ids.insert(sk.id);
            }
        }
        for np in noble_phantasms {
            if !claimed_np_ids.contains(&np.id)
                && np_costumes
                    .get(&np.id)
                    .map(|nums| nums.iter().any(|c| story_only_costumes.contains(c)))
                    .unwrap_or(false)
            {
                claimed_np_ids.insert(np.id);
            }
        }

        if !variant_forms.is_empty() {
            let base_skills: Vec<&WikiSkillDetail> = active_skills
                .iter()
                .filter(|sk| !claimed_skill_ids.contains(&sk.id))
                .collect();
            let base_nps_unmasked: Vec<&WikiNpDetail> = noble_phantasms
                .iter()
                .filter(|np| !claimed_np_ids.contains(&np.id) && !is_masked_true_name(&np.name))
                .collect();
            let base_nps: Vec<&WikiNpDetail> = if base_nps_unmasked.is_empty() {
                noble_phantasms
                    .iter()
                    .filter(|np| !claimed_np_ids.contains(&np.id))
                    .collect()
            } else {
                base_nps_unmasked
            };

            let mut forms = Vec::with_capacity(1 + variant_forms.len());
            if !base_nps.is_empty() || !base_skills.is_empty() {
                forms.push(WikiCombatForm {
                    id: "base".to_string(),
                    label: "通常形态".to_string(),
                    np_ids: dedup_np_ids(&base_nps),
                    skill_ids: dedup_skill_ids(&base_skills),
                    class_passive_ids: base_passive_ids,
                    default_selected: true,
                    display_name: None,
                });
            }
            forms.extend(variant_forms);
            if forms.len() > 1 {
                return forms;
            }
        }
    }

    // ------------------------------------------------------------------
    // Case 1b: Generic Costume-linked Multi-Form Combat fallback for non-heroine servants
    // ------------------------------------------------------------------
    let has_major_costume_np = noble_phantasms.iter().any(|n| {
        np_costumes
            .get(&n.id)
            .map(|nums| nums.iter().any(|&c| c >= 10) && !nums.contains(&3))
            .unwrap_or(false)
    });
    if has_major_costume_np {
        // Resolve clean non-swimsuit costume labels from svt.profile.costume
        let mut costume_labels: Vec<String> = Vec::new();
        if let Some(cmap) = svt.pointer("/profile/costume").and_then(|v| v.as_object()) {
            let mut entries: Vec<(&String, &Value)> = cmap.iter().collect();
            entries.sort_by_key(|(k, _)| k.parse::<i64>().unwrap_or(0));
            for (_, cv) in entries {
                let jp = cv
                    .get("shortName")
                    .or_else(|| cv.get("name"))
                    .and_then(|x| x.as_str())
                    .unwrap_or("");
                if jp.is_empty() || jp.contains("水着") || jp.contains("Voyager") || jp.contains("改修") {
                    continue;
                }
                let (cn, _) = translate_for_region(&lookup.mappings, "costume_names", jp, region);
                if !costume_labels.contains(&cn) {
                    costume_labels.push(cn);
                }
            }
        }

        let base_nps: Vec<&WikiNpDetail> = noble_phantasms
            .iter()
            .filter(|n| {
                let nums = np_costumes.get(&n.id).map(|v| v.as_slice()).unwrap_or(&[]);
                nums.is_empty() && n.slot < 8 && !is_masked_true_name(&n.name)
            })
            .collect();
        let mid_nps: Vec<&WikiNpDetail> = noble_phantasms
            .iter()
            .filter(|n| {
                let nums = np_costumes.get(&n.id).map(|v| v.as_slice()).unwrap_or(&[]);
                nums.iter().any(|&c| (10..=18).contains(&c))
            })
            .collect();
        let high_nps: Vec<&WikiNpDetail> = noble_phantasms
            .iter()
            .filter(|n| {
                let nums = np_costumes.get(&n.id).map(|v| v.as_slice()).unwrap_or(&[]);
                nums.iter().any(|&c| c >= 19) || (n.slot >= 8 && n.slot < 90)
            })
            .collect();

        let base_skills: Vec<&WikiSkillDetail> = active_skills
            .iter()
            .filter(|s| {
                let q = *skill_quest.get(&s.id).unwrap_or(&0);
                s.priority <= 2 && q < 3_000_000
            })
            .collect();
        let mid_skills: Vec<&WikiSkillDetail> = active_skills
            .iter()
            .filter(|s| {
                let q = *skill_quest.get(&s.id).unwrap_or(&0);
                q >= 3_000_000
            })
            .collect();
        let high_skills: Vec<&WikiSkillDetail> = active_skills
            .iter()
            .filter(|s| {
                let q = *skill_quest.get(&s.id).unwrap_or(&0);
                s.priority >= 7 && q == 0
            })
            .collect();

        let base_passive_ids: Vec<i64> = class_passives.iter().map(|p| p.id).collect();
        let find_costume_passives = |min_c: i64, max_c: i64| -> Vec<i64> {
            overwrite_class_passives
                .iter()
                .find(|g| g.costume_ids.iter().any(|&c| c >= min_c && c <= max_c))
                .map(|g| g.passive_ids.clone())
                .unwrap_or_else(|| base_passive_ids.clone())
        };

        let mut forms = Vec::new();
        if !base_nps.is_empty() || !base_skills.is_empty() {
            forms.push(WikiCombatForm {
                id: "base".to_string(),
                label: "通常形态".to_string(),
                np_ids: dedup_np_ids(&base_nps),
                skill_ids: dedup_skill_ids(&base_skills),
                class_passive_ids: base_passive_ids.clone(),
                default_selected: true,
                display_name: None,
            });
        }
        if !mid_nps.is_empty() || !mid_skills.is_empty() {
            let lbl = costume_labels
                .first()
                .cloned()
                .unwrap_or_else(|| "灵衣形态 1".to_string());
            forms.push(WikiCombatForm {
                id: "costume_1".to_string(),
                label: lbl,
                np_ids: dedup_np_ids(&mid_nps),
                skill_ids: dedup_skill_ids(&mid_skills),
                class_passive_ids: find_costume_passives(10, 16),
                default_selected: false,
                display_name: None,
            });
        }
        if !high_nps.is_empty() || !high_skills.is_empty() {
            let lbl = costume_labels
                .get(1)
                .cloned()
                .unwrap_or_else(|| "灵衣形态 2".to_string());
            forms.push(WikiCombatForm {
                id: "costume_2".to_string(),
                label: lbl,
                np_ids: dedup_np_ids(&high_nps),
                skill_ids: dedup_skill_ids(&high_skills),
                class_passive_ids: find_costume_passives(17, 999),
                default_selected: false,
                display_name: None,
            });
        }
        if forms.len() > 1 {
            return forms;
        }
    }

    // ------------------------------------------------------------------
    // Case 2: Dual-Ascension / Dual-Form Combat Switch (P1-6: supports strengthening quests!)
    // (e.g. U-Olga Marie, Melusine, Ptolemaios, Elizabeth)
    // Detected generically when:
    //  - Any skill slot has >= 2 distinct base (non-rank-up, condQuestId == 0) skills (even if strengthening versions exist!)
    //  - OR NPs have an Ascension-3 costume condition (`condNum == 3`)
    // ------------------------------------------------------------------
    let mut skills_by_slot: BTreeMap<i64, Vec<&WikiSkillDetail>> = BTreeMap::new();
    for sk in active_skills {
        skills_by_slot.entry(sk.slot).or_default().push(sk);
    }
    let mut dual_form_slots: HashSet<i64> = HashSet::new();
    for (&slot, list) in &skills_by_slot {
        let base_forms: Vec<&&WikiSkillDetail> = list
            .iter()
            .filter(|s| {
                !rank_up_skill_ids.contains(&s.id)
                    && *skill_quest.get(&s.id).unwrap_or(&0) == 0
                    && s.strength_status <= 1
            })
            .collect();
        if base_forms.len() >= 2 {
            dual_form_slots.insert(slot);
        }
    }
    let asc3_nps: Vec<&WikiNpDetail> = noble_phantasms
        .iter()
        .filter(|n| {
            np_costumes
                .get(&n.id)
                .map(|nums| nums.contains(&3))
                .unwrap_or(false)
        })
        .collect();

    if !dual_form_slots.is_empty() || !asc3_nps.is_empty() {
        let form1_nps: Vec<&WikiNpDetail> = noble_phantasms
            .iter()
            .filter(|n| {
                !np_costumes
                    .get(&n.id)
                    .map(|nums| nums.contains(&3))
                    .unwrap_or(false)
            })
            .collect();
        let form2_nps: Vec<&WikiNpDetail> = if !asc3_nps.is_empty() {
            asc3_nps
        } else {
            form1_nps.clone()
        };

        let mut form1_skills = Vec::new();
        let mut form2_skills = Vec::new();
        for (&slot, list) in &skills_by_slot {
            if dual_form_slots.contains(&slot) {
                // Partition ALL versions (including strengthening quests!) between Form 1 & Form 2
                // Find the 2nd base (non-rank-up, condQuestId == 0, strength_status <= 1) skill index as the split boundary.
                let base_positions: Vec<usize> = list
                    .iter()
                    .enumerate()
                    .filter(|(_, s)| {
                        !rank_up_skill_ids.contains(&s.id)
                            && *skill_quest.get(&s.id).unwrap_or(&0) == 0
                            && s.strength_status <= 1
                    })
                    .map(|(idx, _)| idx)
                    .collect();
                let split_idx = base_positions.get(1).copied().unwrap_or(list.len() / 2);
                for (idx, s) in list.iter().enumerate() {
                    if idx < split_idx {
                        form1_skills.push(s.id);
                    } else {
                        form2_skills.push(s.id);
                    }
                }
            } else {
                for s in list {
                    form1_skills.push(s.id);
                    form2_skills.push(s.id);
                }
            }
        }

        let base_passive_ids: Vec<i64> = class_passives.iter().map(|p| p.id).collect();
        let asc3_passives = overwrite_class_passives
            .iter()
            .find(|g| g.ascensions.contains(&3))
            .map(|g| g.passive_ids.clone())
            .unwrap_or_else(|| base_passive_ids.clone());
        return vec![
            WikiCombatForm {
                id: "form_1".to_string(),
                label: "形态 1（灵基 1~2）".to_string(),
                np_ids: dedup_np_ids(&form1_nps),
                skill_ids: form1_skills,
                class_passive_ids: base_passive_ids,
                default_selected: true,
                display_name: None,
            },
            WikiCombatForm {
                id: "form_2".to_string(),
                label: "形态 2（灵基 3）".to_string(),
                np_ids: dedup_np_ids(&form2_nps),
                skill_ids: form2_skills,
                class_passive_ids: asc3_passives,
                default_selected: false,
                display_name: None,
            },
        ];
    }

    // ------------------------------------------------------------------
    // Case 3: True-Name Unlock Forms (e.g. Scheherazade, Wu, Tomoe, Chiyome, Columbus, Moriarty, Penthesilea)
    // Detected generically when servant has both `？？？` masked NPs and real-named NPs.
    // Links pre-unlock official pseudonym (`wiki.servants.mcLink`, e.g. 不夜城的Caster / 新宿的Archer).
    // ------------------------------------------------------------------
    let masked_nps: Vec<&WikiNpDetail> = noble_phantasms
        .iter()
        .filter(|n| is_masked_true_name(&n.name))
        .collect();
    let real_nps: Vec<&WikiNpDetail> = noble_phantasms
        .iter()
        .filter(|n| !is_masked_true_name(&n.name))
        .collect();
    if !masked_nps.is_empty() && !real_nps.is_empty() {
        let all_skill_ids: Vec<i64> = active_skills.iter().map(|s| s.id).collect();
        let locked_alias = pseudonym
            .map(|s| s.trim())
            .filter(|s| !s.is_empty() && *s != true_name)
            .map(|s| s.to_string());
        return vec![
            WikiCombatForm {
                id: "true_name_unlocked".to_string(),
                label: "真名解放后".to_string(),
                np_ids: dedup_np_ids(&real_nps),
                skill_ids: all_skill_ids.clone(),
                class_passive_ids: Vec::new(),
                default_selected: true,
                display_name: None,
            },
            WikiCombatForm {
                id: "true_name_locked".to_string(),
                label: "真名解放前".to_string(),
                np_ids: dedup_np_ids(&masked_nps),
                skill_ids: all_skill_ids,
                class_passive_ids: Vec::new(),
                default_selected: false,
                display_name: locked_alias,
            },
        ];
    }

    Vec::new()
}

fn apply_region_default_flags(
    svt_id: i64,
    region: &str,
    active_skills: &mut [WikiSkillDetail],
    noble_phantasms: &mut [WikiNpDetail],
    rank_up_skill_ids: &HashSet<i64>,
    lookup: &RawLookupCache,
) {
    for sk in active_skills.iter_mut() {
        sk.is_default = false;
    }
    for np in noble_phantasms.iter_mut() {
        np.is_default = false;
    }
    let reg_code = translate_region_code(region);
    let svt_sk_prios = if reg_code == "JP" {
        None
    } else {
        lookup
            .skill_priority
            .get(&svt_id)
            .and_then(|m| m.get(reg_code))
    };

    // Group active skill indices by slot
    let mut by_slot: BTreeMap<i64, Vec<usize>> = BTreeMap::new();
    for (idx, sk) in active_skills.iter().enumerate() {
        by_slot.entry(sk.slot).or_default().push(idx);
    }
    for indices in by_slot.values() {
        if indices.is_empty() {
            continue;
        }
        // P1-6: Exclude SkillRankUp higher stages when selecting default base skill so tied priorities pick base stage 0!
        let non_rank_up: Vec<usize> = indices
            .iter()
            .copied()
            .filter(|&idx| !rank_up_skill_ids.contains(&active_skills[idx].id))
            .collect();
        let cands: &[usize] = if non_rank_up.is_empty() {
            indices
        } else {
            &non_rank_up
        };
        let pick_highest_prio = |slice: &[usize]| -> usize {
            let mut best = slice[0];
            let mut best_p = active_skills[best].priority;
            for &idx in &slice[1..] {
                let p = active_skills[idx].priority;
                if p > best_p {
                    best_p = p;
                    best = idx;
                }
            }
            best
        };
        let chosen_idx = if let Some(pmap) = svt_sk_prios {
            let mut best_in_reg: Option<(i64, usize)> = None;
            for &idx in cands {
                if let Some(&p) = pmap.get(&active_skills[idx].id) {
                    if best_in_reg.map(|(bp, _)| p > bp).unwrap_or(true) {
                        best_in_reg = Some((p, idx));
                    }
                }
            }
            best_in_reg.map(|(_, idx)| idx).unwrap_or_else(|| pick_highest_prio(cands))
        } else {
            pick_highest_prio(cands)
        };
        active_skills[chosen_idx].is_default = true;
    }

    // Noble phantasms: mark region-default NP (ignoring slot >= 90 alternate mode NPs when normal NPs exist)
    let svt_td_prios = if reg_code == "JP" {
        None
    } else {
        lookup.td_priority.get(&svt_id).and_then(|m| m.get(reg_code))
    };
    let normal_np_indices: Vec<usize> = noble_phantasms
        .iter()
        .enumerate()
        .filter(|(_, n)| n.slot < 90)
        .map(|(i, _)| i)
        .collect();
    let cand_indices: Vec<usize> = if normal_np_indices.is_empty() {
        (0..noble_phantasms.len()).collect()
    } else {
        normal_np_indices
    };
    if !cand_indices.is_empty() {
        let chosen_np = if let Some(pmap) = svt_td_prios {
            cand_indices
                .iter()
                .filter_map(|&idx| pmap.get(&noble_phantasms[idx].id).map(|&p| (p, idx)))
                .max_by_key(|&(p, _)| p)
                .map(|(_, idx)| idx)
                .unwrap_or_else(|| {
                    cand_indices
                        .iter()
                        .copied()
                        .max_by_key(|&idx| noble_phantasms[idx].priority)
                        .unwrap_or(cand_indices[0])
                })
        } else {
            cand_indices
                .iter()
                .copied()
                .max_by_key(|&idx| noble_phantasms[idx].priority)
                .unwrap_or(cand_indices[0])
        };
        noble_phantasms[chosen_np].is_default = true;
    }
}

fn extract_np_gain_rates(td: &Value) -> Option<WikiNpGainRates> {
    let ng = td.get("npGain")?.as_object()?;
    let read_pct = |k: &str| -> f64 {
        ng.get(k)
            .and_then(|v| v.as_array())
            .and_then(|a| a.first())
            .and_then(|x| x.as_i64())
            .map(|x| x as f64 / 100.0)
            .unwrap_or(0.0)
    };
    let rates = WikiNpGainRates {
        arts: read_pct("arts"),
        buster: read_pct("buster"),
        quick: read_pct("quick"),
        extra: read_pct("extra"),
        np: read_pct("np"),
        defence: read_pct("defence"),
    };
    if rates.arts == 0.0 && rates.buster == 0.0 && rates.quick == 0.0 && rates.defence == 0.0 {
        None
    } else {
        Some(rates)
    }
}

fn parse_np_overwrite_variants(
    svt: &Value,
    lookup: &RawLookupCache,
    region: &str,
) -> Vec<WikiNpOverwriteVariant> {
    let Some(aa) = svt.get("ascensionAdd").and_then(|v| v.as_object()) else {
        return Vec::new();
    };
    let get_map = |field: &str, sub: &str| -> Option<&Map<String, Value>> {
        aa.get(field)?.get(sub)?.as_object()
    };
    let fields = [
        "overWriteTDName",
        "overWriteTDRuby",
        "overWriteTDRank",
        "overWriteTDTypeText",
    ];
    let mut asc_keys: BTreeSet<i64> = BTreeSet::new();
    let mut cos_keys: BTreeSet<i64> = BTreeSet::new();
    for f in fields {
        if let Some(m) = get_map(f, "ascension") {
            for k in m.keys() {
                if let Ok(n) = k.parse::<i64>() {
                    asc_keys.insert(n);
                }
            }
        }
        if let Some(m) = get_map(f, "costume") {
            for k in m.keys() {
                if let Ok(n) = k.parse::<i64>() {
                    cos_keys.insert(n);
                }
            }
        }
    }
    if asc_keys.is_empty() && cos_keys.is_empty() {
        return Vec::new();
    }
    let is_jp = translate_region_code(region) == "JP";
    let profile_costumes = svt.pointer("/profile/costume").and_then(|v| v.as_object());

    let mut groups: Vec<WikiNpOverwriteVariant> = Vec::new();
    let mut add_entry = |key: i64, is_costume: bool| {
        let sub = if is_costume { "costume" } else { "ascension" };
        let k_str = key.to_string();
        let read_s = |field: &str| -> Option<String> {
            get_map(field, sub)?
                .get(&k_str)?
                .as_str()
                .map(|s| s.trim().to_string())
                .filter(|s| !s.is_empty())
        };
        let orig_name = read_s("overWriteTDName");
        let orig_ruby = read_s("overWriteTDRuby");
        let rank = read_s("overWriteTDRank");
        let orig_type = read_s("overWriteTDTypeText");
        if orig_name.is_none() && orig_ruby.is_none() && rank.is_none() && orig_type.is_none() {
            return;
        }
        let (name, name_untranslated) = match orig_name.as_deref() {
            Some(on) => {
                let (tr, hit) = translate_for_region(&lookup.mappings, "td_names", on, region);
                (Some(tr), !is_jp && !hit)
            }
            None => (None, false),
        };
        let (ruby, ruby_untranslated) = match orig_ruby.as_deref() {
            Some(or) => {
                let (tr, hit) = translate_for_region(&lookup.mappings, "td_ruby", or, region);
                (Some(tr), !is_jp && !hit)
            }
            None => (None, false),
        };
        let np_type_label = orig_type
            .as_deref()
            .map(|ot| translate_for_region(&lookup.mappings, "td_types", ot, region).0);

        if let Some(existing) = groups.iter_mut().find(|g| {
            g.original_name == orig_name
                && g.ruby == ruby
                && g.rank == rank
                && g.np_type_label == np_type_label
        }) {
            if is_costume {
                if !existing.costume_ids.contains(&key) {
                    existing.costume_ids.push(key);
                }
            } else if !existing.ascensions.contains(&key) {
                existing.ascensions.push(key);
            }
        } else {
            groups.push(WikiNpOverwriteVariant {
                label: String::new(),
                ascensions: if is_costume { Vec::new() } else { vec![key] },
                costume_ids: if is_costume { vec![key] } else { Vec::new() },
                name,
                original_name: orig_name,
                name_untranslated,
                ruby,
                ruby_untranslated,
                rank,
                np_type_label,
            });
        }
    };

    for k in asc_keys {
        add_entry(k, false);
    }
    for k in cos_keys {
        add_entry(k, true);
    }

    for g in &mut groups {
        let mut lbl_parts = Vec::new();
        if !g.ascensions.is_empty() {
            let ascs: Vec<String> = g.ascensions.iter().map(|a| a.to_string()).collect();
            lbl_parts.push(format!("灵基 {}", ascs.join("&")));
        }
        if !g.costume_ids.is_empty() {
            let cs: Vec<String> = g
                .costume_ids
                .iter()
                .map(|cid| {
                    resolve_servant_costume_name(profile_costumes, *cid, lookup, region)
                        .map(|(nm, _)| nm)
                        .unwrap_or_else(|| format!("#{cid}"))
                })
                .collect();
            lbl_parts.push(format!("灵衣「{}」", cs.join(" / ")));
        }
        g.label = lbl_parts.join(" · ");
    }
    groups
}

/// Mirror Chaldea `OverwriteSkillData.fromAscensionAdd` (`skill_descriptor.dart:333-362` & `skill_tab.dart:184-188`).
/// Reads `svt.ascensionAdd.overwriteSkillName` (`ascension` & `costume`) and returns `skillId -> Vec<SkillNameVariant>`.
fn parse_skill_overwrite_name_variants(
    svt: &Value,
    lookup: &RawLookupCache,
    region: &str,
) -> HashMap<i64, Vec<SkillNameVariant>> {
    let Some(aa) = svt.get("ascensionAdd").and_then(|v| v.as_object()) else {
        return HashMap::new();
    };
    let Some(ow) = aa
        .get("overwriteSkillName")
        .or_else(|| aa.get("overWriteSkillName"))
        .and_then(|v| v.as_object())
    else {
        return HashMap::new();
    };
    let is_jp = translate_region_code(region) == "JP";
    let profile_costumes = svt.pointer("/profile/costume").and_then(|v| v.as_object());

    // skill_id -> Vec<(jp_name, ascensions, costumes)>
    let mut grouped: HashMap<i64, Vec<(String, Vec<i64>, Vec<i64>)>> = HashMap::new();

    let mut process_section = |sub: &str, is_costume: bool| {
        let Some(map) = ow.get(sub).and_then(|v| v.as_object()) else {
            return;
        };
        let mut keys: Vec<i64> = map.keys().filter_map(|k| k.parse::<i64>().ok()).collect();
        keys.sort_unstable();
        for key in keys {
            let Some(entries) = map.get(&key.to_string()).and_then(|v| v.as_array()) else {
                continue;
            };
            for item in entries {
                let Some(sid) = item.get("id").and_then(|x| x.as_i64()).filter(|&id| id > 0) else {
                    continue;
                };
                let Some(val) = item
                    .get("value")
                    .and_then(|x| x.as_str())
                    .map(|s| s.trim())
                    .filter(|s| !s.is_empty())
                else {
                    continue;
                };
                let list = grouped.entry(sid).or_default();
                if let Some(existing) = list.iter_mut().find(|(nm, _, _)| nm == val) {
                    if is_costume {
                        if !existing.2.contains(&key) {
                            existing.2.push(key);
                        }
                    } else if !existing.1.contains(&key) {
                        existing.1.push(key);
                    }
                } else {
                    list.push((
                        val.to_string(),
                        if is_costume { Vec::new() } else { vec![key] },
                        if is_costume { vec![key] } else { Vec::new() },
                    ));
                }
            }
        }
    };

    process_section("ascension", false);
    process_section("costume", true);

    let mut out: HashMap<i64, Vec<SkillNameVariant>> = HashMap::new();
    for (sid, entries) in grouped {
        let mut variants = Vec::with_capacity(entries.len());
        for (jp_name, ascensions, costumes) in entries {
            let (name, hit) = translate_skill_name_for_region(&lookup.mappings, &jp_name, region);
            let mut cond_parts = Vec::new();
            if !ascensions.is_empty() {
                let ascs: Vec<String> = ascensions.iter().map(|a| a.to_string()).collect();
                cond_parts.push(format!("灵基 {}", ascs.join("&")));
            }
            if !costumes.is_empty() {
                let cs: Vec<String> = costumes
                    .iter()
                    .map(|cid| {
                        resolve_servant_costume_name(profile_costumes, *cid, lookup, region)
                            .map(|(nm, _)| nm)
                            .unwrap_or_else(|| format!("#{cid}"))
                    })
                    .collect();
                cond_parts.push(format!("灵衣「{}」", cs.join(" / ")));
            }
            let cond_summary = (!cond_parts.is_empty()).then(|| cond_parts.join(" · "));
            variants.push(SkillNameVariant {
                name,
                original_name: jp_name,
                name_untranslated: !is_jp && !hit,
                cond_quest_id: None,
                cond_quest_name: None,
                cond_quest_name_untranslated: false,
                cond_summary,
            });
        }
        out.insert(sid, variants);
    }
    out
}

fn merge_skill_overwrite_name_variants(
    skill: &mut WikiSkillDetail,
    overwrites: &HashMap<i64, Vec<SkillNameVariant>>,
) {
    let Some(variants) = overwrites.get(&skill.id) else {
        return;
    };
    for v in variants {
        if v.original_name == skill.original_name {
            continue;
        }
        if skill
            .name_variants
            .iter()
            .any(|existing| existing.original_name == v.original_name)
        {
            continue;
        }
        skill.name_variants.push(v.clone());
    }
}

fn check_signed_multi_individuality(self_traits: &HashSet<i64>, groups: &[Value]) -> bool {
    if groups.is_empty() {
        return true;
    }
    groups.iter().any(|grp| {
        let refs = extract_trait_refs(Some(grp));
        if refs.is_empty() {
            return true;
        }
        let mut pos_ok = true;
        let mut neg_ok = true;
        for r in refs {
            if r.negative {
                if self_traits.contains(&r.id) {
                    neg_ok = false;
                }
            } else if !self_traits.contains(&r.id) {
                pos_ok = false;
            }
        }
        pos_ok && neg_ok
    })
}

fn collect_servant_referenced_battle_point_ids(
    svt: &Value,
    lookup: &RawLookupCache,
) -> HashSet<i64> {
    let mut bp_ids = HashSet::new();
    let mut scan_funcs = |funcs_opt: Option<&Vec<Value>>| {
        let Some(arr) = funcs_opt else { return };
        for f in arr {
            if let Some(id) = f.pointer("/svals/0/BattlePointId").and_then(|x| x.as_i64()).filter(|&v| v > 0) {
                bp_ids.insert(id);
            }
            if let Some(ranges) = f.pointer("/svals/0/CheckBattlePointPhaseRange").and_then(|x| x.as_array()) {
                for r in ranges {
                    if let Some(id) = r.get("battlePointId").and_then(|x| x.as_i64()).filter(|&v| v > 0) {
                        bp_ids.insert(id);
                    }
                }
            }
            if let Some(fid) = f.get("funcId").and_then(|x| x.as_i64()) {
                if let Some(bf) = lookup.base_functions.get(&fid) {
                    if bf.get("funcType").and_then(|x| x.as_str()) == Some("damageNpBattlePointPhase") {
                        if let Some(id) = f.pointer("/svals/0/Target").and_then(|x| x.as_i64()).filter(|&v| v > 0) {
                            bp_ids.insert(id);
                        }
                    }
                }
            }
        }
    };
    let mut skill_ids: Vec<i64> = Vec::new();
    for key in ["skills", "classPassive", "extraPassive"] {
        if let Some(arr) = svt.get(key).and_then(|v| v.as_array()) {
            for sk in arr {
                if let Some(sid) = sk.get("id").and_then(|x| x.as_i64()) {
                    skill_ids.push(sid);
                }
            }
        }
    }
    if let Some(sru) = svt.pointer("/script/SkillRankUp").and_then(|v| v.as_object()) {
        for arr in sru.values().filter_map(|v| v.as_array()) {
            for x in arr {
                if let Some(sid) = x.as_i64() {
                    skill_ids.push(sid);
                }
            }
        }
    }
    for sid in skill_ids {
        if let Some(bs) = lookup.base_skills.get(&sid) {
            scan_funcs(bs.get("functions").and_then(|v| v.as_array()));
        }
    }
    if let Some(arr) = svt.get("noblePhantasms").and_then(|v| v.as_array()) {
        for np_ref in arr {
            if let Some(nid) = np_ref.get("id").and_then(|x| x.as_i64()) {
                if let Some(td) = lookup.base_tds.get(&nid) {
                    scan_funcs(td.get("functions").and_then(|v| v.as_array()));
                }
            }
        }
    }
    bp_ids
}

fn localize_battle_point_name(
    bp_id: i64,
    orig_name: &str,
    lookup: &RawLookupCache,
    region: &str,
) -> String {
    let reg_code = translate_region_code(region);
    if reg_code == "JP" {
        return orig_name.to_string();
    }
    if let Some(nm) = lookup.battle_point_names.get(&bp_id) {
        if !nm.trim().is_empty() {
            return nm.clone();
        }
    }
    if !orig_name.is_empty() {
        let (tr, hit) = translate_for_region(&lookup.mappings, "func_popuptext", orig_name, region);
        if hit {
            return tr;
        }
        let (tr2, hit2) = translate_for_region(&lookup.mappings, "buff_names", orig_name, region);
        if hit2 {
            return tr2;
        }
        match orig_name {
            "マスター好感度" => return "御主好感度".to_string(),
            "まんぷくゲージ" => return "满腹槽".to_string(),
            _ => {}
        }
    }
    if orig_name.is_empty() {
        "御主好感度".to_string()
    } else {
        orig_name.to_string()
    }
}

fn localize_battle_point_phase_name(orig: &str, region: &str) -> String {
    if orig.is_empty() || translate_region_code(region) == "JP" {
        return orig.to_string();
    }
    match orig {
        "満腹" => "满腹".to_string(),
        _ => orig.to_string(),
    }
}

/// Mirror Chaldea `td_tab.dart:217-269` & `servant.dart:888-904`: resolve `svt.battlePoints` + `constData.battlePoints`.
fn parse_servant_battle_points(
    svt: &Value,
    lookup: &RawLookupCache,
    region: &str,
) -> Vec<WikiBattlePoint> {
    let svt_id = svt.get("id").and_then(|x| x.as_i64()).unwrap_or(0);
    let mut traits_all: HashSet<i64> = extract_trait_ids(svt.get("traits")).into_iter().collect();
    if let Some(arr) = svt.get("traitAdd").and_then(|v| v.as_array()) {
        for ta in arr {
            for tid in extract_trait_ids(ta.get("trait")) {
                traits_all.insert(tid);
            }
        }
    }
    if let Some(ind_obj) = svt.pointer("/ascensionAdd/individuality").and_then(|v| v.as_object()) {
        for sub in ["ascension", "costume"] {
            if let Some(m) = ind_obj.get(sub).and_then(|v| v.as_object()) {
                for v in m.values() {
                    for tid in extract_trait_ids(Some(v)) {
                        traits_all.insert(tid);
                    }
                }
            }
        }
    }
    let ref_bp_ids = collect_servant_referenced_battle_point_ids(svt, lookup);

    let mut raw_bps: BTreeMap<i64, &Value> = BTreeMap::new();
    if let Some(arr) = svt.get("battlePoints").and_then(|v| v.as_array()) {
        for bp in arr {
            if let Some(id) = bp.get("id").and_then(|x| x.as_i64()) {
                raw_bps.insert(id, bp);
            }
        }
    }
    if let Some(cd_bps) = lookup.const_data.get("battlePoints").and_then(|v| v.as_object()) {
        for bp in cd_bps.values() {
            let Some(bp_id) = bp.get("id").and_then(|x| x.as_i64()) else {
                continue;
            };
            if raw_bps.contains_key(&bp_id) {
                continue;
            }
            let matched_svts = bp
                .get("svts")
                .and_then(|v| v.as_array())
                .map(|arr| {
                    arr.iter().any(|entry| {
                        let sid = entry.get("svtId").and_then(|x| x.as_i64()).unwrap_or(0);
                        if sid > 0 && sid == svt_id {
                            return true;
                        }
                        if let Some(ind_arr) = entry.get("individuality").and_then(|v| v.as_array()) {
                            return check_signed_multi_individuality(&traits_all, ind_arr);
                        }
                        false
                    })
                })
                .unwrap_or(false);
            if matched_svts || (svt_id > 0 && bp_id == svt_id) || ref_bp_ids.contains(&bp_id) {
                raw_bps.insert(bp_id, bp);
            }
        }
    }

    let mut out = Vec::new();
    for (bp_id, bp) in raw_bps {
        let orig_name = bp.get("name").and_then(|x| x.as_str()).unwrap_or("").trim().to_string();
        let name = localize_battle_point_name(bp_id, &orig_name, lookup, region);
        let is_percentage = bp
            .get("flags")
            .and_then(|v| v.as_array())
            .map(|a| a.iter().any(|f| f.as_str() == Some("battlePointCheckAsPercentage")))
            .unwrap_or(false);

        let mut phase_map: BTreeMap<i64, WikiBattlePointPhase> = BTreeMap::new();
        if let Some(phases_arr) = bp.get("phases").and_then(|v| v.as_array()) {
            for p in phases_arr {
                let phase = p.get("phase").and_then(|x| x.as_i64()).unwrap_or(0);
                if phase <= 0 {
                    continue;
                }
                let value = p.get("value").and_then(|x| x.as_i64()).unwrap_or(0);
                let display_value = if is_percentage {
                    format_percent(value, 10.0)
                } else {
                    value.to_string()
                };
                let p_orig = p.get("name").and_then(|x| x.as_str()).unwrap_or("").trim().to_string();
                let p_name = localize_battle_point_phase_name(&p_orig, region);
                phase_map.insert(
                    phase,
                    WikiBattlePointPhase {
                        phase,
                        value,
                        display_value,
                        name: p_name,
                        original_name: p_orig,
                    },
                );
            }
        }
        let phases: Vec<WikiBattlePointPhase> = phase_map.into_values().collect();
        if phases.is_empty() {
            continue;
        }
        out.push(WikiBattlePoint {
            id: bp_id,
            name,
            original_name: orig_name,
            is_percentage,
            phases,
        });
    }
    out
}

/// Round-3 #4: Filter out known Atlas/FGO dummy NPs (`servant.dart:454`, `td_tab.dart:49-54`):
/// - Iori (No.405) unknown dummy TD `106099`
/// - Space Ereshkigal (No.417) slot-98 dummy NP `3300298` when a normal slot-1 NP exists
fn filter_dummy_servant_nps(nps: &mut Vec<WikiNpDetail>, collection_no: i64) {
    let has_normal_slot1 = nps
        .iter()
        .any(|n| n.slot == 1 && n.id != 106099 && n.id != 3300298);
    nps.retain(|n| {
        if (collection_no == 405 || collection_no == 0) && n.id == 106099 {
            return false;
        }
        if (collection_no == 417 || collection_no == 0) && n.id == 3300298 && has_normal_slot1 {
            return false;
        }
        true
    });
}

#[allow(dead_code)]
fn build_np_detail(
    np_ref: &Value,
    svt_overwrites: &[WikiNpOverwriteVariant],
    lookup: &RawLookupCache,
    region: &str,
) -> Option<WikiNpDetail> {
    build_np_detail_with_costumes(np_ref, svt_overwrites, None, lookup, region)
}

fn build_np_detail_with_costumes(
    np_ref: &Value,
    svt_overwrites: &[WikiNpOverwriteVariant],
    profile_costumes: Option<&Map<String, Value>>,
    lookup: &RawLookupCache,
    region: &str,
) -> Option<WikiNpDetail> {
    let np_id = np_ref.get("id").and_then(|x| x.as_i64())?;
    let td = lookup.base_tds.get(&np_id)?;
    let is_jp = translate_region_code(region) == "JP";
    let orig_name = td.get("name").and_then(|x| x.as_str()).unwrap_or("").to_string();
    let (name, name_hit) = translate_for_region(&lookup.mappings, "td_names", &orig_name, region);
    let (detail, detail_hit) = translate_detail_text_with_hit(&lookup.mappings, "td_detail", td, region);
    // P1-11: Prefer `np_ref.card` over `base_tds.card` when present (supports int, numeric string, AND "arts"/"buster"/"quick"/"extra")
    let parse_card = |v: &Value| -> Option<i64> {
        v.get("card").and_then(|c| {
            if let Some(n) = c.as_i64() {
                (n > 0).then_some(n)
            } else if let Some(s) = c.as_str() {
                let low = s.trim().to_ascii_lowercase();
                match low.as_str() {
                    "arts" => Some(1),
                    "buster" => Some(2),
                    "quick" => Some(3),
                    "extra" => Some(4),
                    _ => low.parse::<i64>().ok().filter(|&n| n > 0),
                }
            } else {
                None
            }
        })
    };
    let card = parse_card(np_ref).or_else(|| parse_card(td)).unwrap_or(2);
    let rank = td.get("rank").and_then(|x| x.as_str()).unwrap_or("").to_string();
    let orig_type = td.get("type").and_then(|x| x.as_str()).unwrap_or("");
    let (np_type_label, _) = translate_for_region(&lookup.mappings, "td_types", orig_type, region);
    let orig_ruby = td.get("ruby").and_then(|x| x.as_str()).unwrap_or("");
    let (ruby, ruby_hit) = if orig_ruby.is_empty() {
        (String::new(), true)
    } else {
        translate_for_region(&lookup.mappings, "td_ruby", orig_ruby, region)
    };
    // P1-11: Prefer `np_ref.damage` / `np_ref.npDistribution` over `base_tds.npDistribution` when non-empty
    let extract_dist = |v: &Value| -> Vec<i64> {
        v.get("damage")
            .or_else(|| v.get("npDistribution"))
            .and_then(|x| x.as_array())
            .map(|a| a.iter().filter_map(|n| n.as_i64()).collect())
            .unwrap_or_default()
    };
    let ref_dist = extract_dist(np_ref);
    let np_distribution: Vec<i64> = if !ref_dist.is_empty() {
        ref_dist
    } else {
        extract_dist(td)
    };
    let np_hits = np_distribution.len();
    let np_gain = extract_np_gain_rates(td);
    let unlock_condition =
        parse_skill_unlock_condition_with_costumes(Some(np_ref), profile_costumes, lookup, region);
    let cast_conditions = parse_skill_cast_conditions(td, lookup);
    let mut script_notes = parse_script_notes(td, lookup, region);

    // Derive `np_category` mirroring Chaldea `skill.dart:819-851`:
    // 1) Overwrite IDs from constData (`OVERWRITE_TO_NP_INDIVIDUALITY_DAMAGE_ONE/ALL_BY_TREASURE_DEVICE_IDS`, fallback 1001101 / 1100101)
    // 2) `td.functions` damage NP func (`is_damage_np_func_type` + `funcTargetType`)
    // 3) Fallback to `effectFlags` when no damage func is present
    let overwrite_one_ids: Vec<i64> = lookup
        .const_data
        .pointer("/constantStr/OVERWRITE_TO_NP_INDIVIDUALITY_DAMAGE_ONE_BY_TREASURE_DEVICE_IDS")
        .and_then(|v| v.as_array())
        .map(|a| a.iter().filter_map(|x| x.as_i64()).collect())
        .filter(|v: &Vec<i64>| !v.is_empty())
        .unwrap_or_else(|| vec![1001101]);
    let overwrite_all_ids: Vec<i64> = lookup
        .const_data
        .pointer("/constantStr/OVERWRITE_TO_NP_INDIVIDUALITY_DAMAGE_ALL_BY_TREASURE_DEVICE_IDS")
        .and_then(|v| v.as_array())
        .map(|a| a.iter().filter_map(|x| x.as_i64()).collect())
        .filter(|v: &Vec<i64>| !v.is_empty())
        .unwrap_or_else(|| vec![1100101]);

    let func_derived_category: Option<&str> = if overwrite_one_ids.contains(&np_id) {
        Some("st")
    } else if overwrite_all_ids.contains(&np_id) {
        Some("aoe")
    } else {
        td.get("functions")
            .and_then(|x| x.as_array())
            .and_then(|arr| {
                for f in arr {
                    let bf_opt = f
                        .get("funcId")
                        .and_then(|x| x.as_i64())
                        .and_then(|fid| lookup.base_functions.get(&fid));
                    let ft = bf_opt
                        .and_then(|bf| bf.get("funcType"))
                        .or_else(|| f.get("funcType"))
                        .and_then(|x| x.as_str())
                        .unwrap_or("");
                    if !is_damage_np_func_type(ft) {
                        continue;
                    }
                    let tgt = bf_opt
                        .and_then(|bf| bf.get("funcTargetType"))
                        .or_else(|| f.get("funcTargetType"))
                        .and_then(|x| x.as_str())
                        .unwrap_or("");
                    if matches!(tgt, "enemyAll" | "enemyFull" | "enemyOtherFull" | "enemyOther") {
                        return Some("aoe");
                    } else if matches!(
                        tgt,
                        "enemy"
                            | "enemyRandom"
                            | "enemyOneAnotherRandom"
                            | "enemyOneNoTargetNoAction"
                            | "enemyAnother"
                    ) {
                        return Some("st");
                    }
                }
                None
            })
    };
    let flags = td.get("effectFlags").and_then(|x| x.as_array());
    let np_category = if let Some(cat) = func_derived_category {
        cat.to_string()
    } else if flags.map(|a| a.iter().any(|f| f.as_str() == Some("attackEnemyAll"))).unwrap_or(false) {
        "aoe".to_string()
    } else if flags.map(|a| a.iter().any(|f| f.as_str() == Some("attackEnemyOne"))).unwrap_or(false) {
        "st".to_string()
    } else {
        "support".to_string()
    };
    // P1-11: Mirror Chaldea `skill_descriptor.dart:572-578, 668-671`:
    // Warn when an attacking NP is missing `cardNP` (4007) or its card-color trait (4001/4002/4003).
    if np_category != "support" {
        let has_indiv_field = td.get("individuality").is_some() || np_ref.get("individuality").is_some();
        if has_indiv_field {
            let mut indivs = extract_trait_ids(td.get("individuality"));
            indivs.extend(extract_trait_ids(np_ref.get("individuality")));
            if !indivs.contains(&4007) {
                script_notes.push("该宝具不具备〔宝具〕特性（不受宝具威力提升等影响）".to_string());
            }
            let expected_card_trait = match card {
                1 => Some((4001i64, "Arts")),
                2 => Some((4002i64, "Buster")),
                3 => Some((4003i64, "Quick")),
                _ => None,
            };
            if let Some((expected_tid, card_nm)) = expected_card_trait {
                if !indivs.contains(&expected_tid) {
                    script_notes.push(format!(
                        "该宝具不具备〔{card_nm}〕指令卡特性（不受{card_nm}卡性能提升等影响）"
                    ));
                }
            }
        }
    }
    let effects = build_skill_effects(td, lookup, true);
    let overwrite_variants = svt_overwrites
        .iter()
        .filter(|ov| {
            ov.original_name.as_deref().is_some_and(|n| n != orig_name.as_str())
                || ov.ruby.as_deref().is_some_and(|r| r != ruby.as_str())
                || ov.rank.as_deref().is_some_and(|rk| rk != rank.as_str())
                || ov.np_type_label.as_deref().is_some_and(|tp| tp != np_type_label.as_str())
        })
        .cloned()
        .collect();
    Some(WikiNpDetail {
        id: np_id,
        slot: np_ref
            .get("num")
            .or_else(|| np_ref.get("npNum"))
            .and_then(|x| x.as_i64())
            .unwrap_or(1),
        strength_status: np_ref.get("strengthStatus").and_then(|x| x.as_i64()).unwrap_or(0),
        priority: np_ref.get("priority").and_then(|x| x.as_i64()).unwrap_or(0),
        card,
        rank,
        np_type_label,
        np_category,
        name,
        original_name: orig_name.clone(),
        name_untranslated: !is_jp && !orig_name.is_empty() && !name_hit,
        ruby: ruby.clone(),
        ruby_untranslated: !is_jp && !orig_ruby.is_empty() && !ruby_hit,
        detail: detail.clone(),
        detail_untranslated: !is_jp && !detail.is_empty() && !detail_hit,
        np_hits,
        np_distribution,
        np_gain,
        unlock_condition,
        cast_conditions,
        overwrite_variants,
        script_notes,
        effects,
        is_default: false,
    })
}

fn push_untranslated_key(out: &mut Vec<String>, key: String) {
    if !out.contains(&key) {
        out.push(key);
    }
}

fn collect_skill_untranslated_keys(prefix: &str, sk: &WikiSkillDetail, out: &mut Vec<String>) {
    if sk.name_untranslated {
        push_untranslated_key(out, format!("{prefix}:{}:name", sk.id));
    }
    if sk.detail_untranslated {
        push_untranslated_key(out, format!("{prefix}:{}:detail", sk.id));
    }
    if sk.unlock_condition.as_ref().map(|u| u.summary_untranslated).unwrap_or(false) {
        push_untranslated_key(out, format!("{prefix}:{}:unlock", sk.id));
    }
    for (idx, nv) in sk.name_variants.iter().enumerate() {
        if nv.name_untranslated {
            push_untranslated_key(out, format!("{prefix}:{}:variant:{idx}", sk.id));
        }
        if nv.cond_quest_name_untranslated {
            push_untranslated_key(out, format!("{prefix}:{}:variant:{idx}:quest", sk.id));
        }
    }
    for (idx, cc) in sk.cast_conditions.iter().enumerate() {
        if cc.chars().any(|c| ('\u{3040}'..='\u{309F}').contains(&c) || ('\u{30A0}'..='\u{30FF}').contains(&c)) {
            push_untranslated_key(out, format!("{prefix}:{}:cast:{idx}", sk.id));
        }
    }
}

/// P1-11: Discovers all `transformServant` target servant IDs reachable from a servant's
/// top-level `skills`, `script.SkillRankUp` skills, `noblePhantasms`, AND recursively through
/// triggered sub-skills / conditional branches / additional skills / DependFuncId (`includeTrigger` equivalent).
fn collect_transform_target_ids(svt: &Value, self_svt_id: i64, lookup: &RawLookupCache) -> Vec<i64> {
    let mut out: Vec<i64> = Vec::new();
    let mut visited_skills: HashSet<i64> = HashSet::new();
    let mut visited_tds: HashSet<i64> = HashSet::new();
    let mut visited_funcs: HashSet<i64> = HashSet::new();

    fn scan_funcs(
        funcs: &[Value],
        self_svt_id: i64,
        lookup: &RawLookupCache,
        depth: u8,
        visited_skills: &mut HashSet<i64>,
        visited_tds: &mut HashSet<i64>,
        visited_funcs: &mut HashSet<i64>,
        out: &mut Vec<i64>,
    ) {
        if depth > MAX_TRIGGER_DEPTH {
            return;
        }
        for f in funcs {
            let Some(fid) = f.get("funcId").and_then(|x| x.as_i64()) else {
                continue;
            };
            let Some(bf) = lookup.base_functions.get(&fid) else {
                continue;
            };
            let ft = bf.get("funcType").and_then(|x| x.as_str()).unwrap_or("");
            let svals = f
                .get("svals")
                .and_then(|v| v.as_array())
                .map(|a| resolve_sval_series(a))
                .unwrap_or_default();
            if ft == "transformServant" {
                for sv in &svals {
                    if let Some(tid) = sv
                        .get("Value")
                        .and_then(|x| x.as_i64())
                        .filter(|&v| v > 0 && v != self_svt_id)
                    {
                        if !out.contains(&tid) {
                            out.push(tid);
                        }
                    }
                }
            }
            if !visited_funcs.insert(fid) {
                continue;
            }
            // Follow DependFuncId
            for sv in &svals {
                if let Some(dep_id) = sv.get("DependFuncId").and_then(|x| x.as_i64()).filter(|&v| v > 0) {
                    if let Some(dep_sv) = sv.get("DependFuncVals") {
                        let synth = vec![json!({"funcId": dep_id, "svals": [dep_sv]})];
                        scan_funcs(
                            &synth,
                            self_svt_id,
                            lookup,
                            depth + 1,
                            visited_skills,
                            visited_tds,
                            visited_funcs,
                            out,
                        );
                    }
                }
            }
            // Follow generateBattleSkillDrop
            if ft == "generateBattleSkillDrop" {
                for sv in &svals {
                    if let Some(sid) = sv.get("Value").and_then(|x| x.as_i64()).filter(|&v| v > 1000) {
                        scan_skill_id(
                            sid,
                            false,
                            self_svt_id,
                            lookup,
                            depth + 1,
                            visited_skills,
                            visited_tds,
                            visited_funcs,
                            out,
                        );
                    }
                }
            }
            // Follow trigger buffs
            if let Some(buffs) = bf.get("buffs").and_then(|v| v.as_array()) {
                for b in buffs {
                    let btype = b.get("type").and_then(|x| x.as_str()).unwrap_or("");
                    if !is_trigger_buff_type(btype) {
                        continue;
                    }
                    for sv in &svals {
                        if btype == "counterFunction" {
                            if sv.get("UseAttack").and_then(|x| x.as_i64()) == Some(1) {
                                continue;
                            }
                            let is_td = sv.get("UseTreasureDevice").and_then(|x| x.as_i64()) == Some(1);
                            if let Some(cid) = sv.get("CounterId").and_then(|x| x.as_i64()).filter(|&v| v > 0) {
                                scan_skill_id(
                                    cid,
                                    is_td,
                                    self_svt_id,
                                    lookup,
                                    depth + 1,
                                    visited_skills,
                                    visited_tds,
                                    visited_funcs,
                                    out,
                                );
                            }
                        } else if btype == "substituteInstantDeath" {
                            for key in ["SubstituteSkillId", "ResistSkillId"] {
                                if let Some(sid) = sv.get(key).and_then(|x| x.as_i64()).filter(|&v| v > 0) {
                                    scan_skill_id(
                                        sid,
                                        false,
                                        self_svt_id,
                                        lookup,
                                        depth + 1,
                                        visited_skills,
                                        visited_tds,
                                        visited_funcs,
                                        out,
                                    );
                                }
                            }
                        } else {
                            let sid = sv
                                .get("SkillID")
                                .or_else(|| sv.get("Value"))
                                .and_then(|x| x.as_i64())
                                .filter(|&v| v > 1000);
                            if let Some(sid) = sid {
                                scan_skill_id(
                                    sid,
                                    false,
                                    self_svt_id,
                                    lookup,
                                    depth + 1,
                                    visited_skills,
                                    visited_tds,
                                    visited_funcs,
                                    out,
                                );
                            }
                        }
                    }
                }
            }
        }
    }

    fn scan_skill_id(
        sid: i64,
        is_td: bool,
        self_svt_id: i64,
        lookup: &RawLookupCache,
        depth: u8,
        visited_skills: &mut HashSet<i64>,
        visited_tds: &mut HashSet<i64>,
        visited_funcs: &mut HashSet<i64>,
        out: &mut Vec<i64>,
    ) {
        if depth > MAX_TRIGGER_DEPTH {
            return;
        }
        let obj = if is_td {
            if !visited_tds.insert(sid) {
                return;
            }
            lookup.base_tds.get(&sid)
        } else {
            if !visited_skills.insert(sid) {
                return;
            }
            lookup.base_skills.get(&sid)
        };
        let Some(obj) = obj else {
            return;
        };
        if let Some(funcs) = obj.get("functions").and_then(|v| v.as_array()) {
            scan_funcs(
                funcs,
                self_svt_id,
                lookup,
                depth,
                visited_skills,
                visited_tds,
                visited_funcs,
                out,
            );
        }
        if let Some(branches) = obj.pointer("/script/condBranchSkillInfo").and_then(|v| v.as_array()) {
            for br in branches {
                if let Some(bsid) = br.get("skillId").and_then(|x| x.as_i64()).filter(|&v| v > 0) {
                    scan_skill_id(
                        bsid,
                        false,
                        self_svt_id,
                        lookup,
                        depth + 1,
                        visited_skills,
                        visited_tds,
                        visited_funcs,
                        out,
                    );
                }
            }
        }
        if let Some(add_ids) = obj.pointer("/script/additionalSkillId").and_then(|v| v.as_array()) {
            for v in add_ids {
                if let Some(asid) = v.as_i64().filter(|&x| x > 0) {
                    scan_skill_id(
                        asid,
                        false,
                        self_svt_id,
                        lookup,
                        depth + 1,
                        visited_skills,
                        visited_tds,
                        visited_funcs,
                        out,
                    );
                }
            }
        }
    }

    // 1. Top-level skills
    if let Some(arr) = svt.get("skills").and_then(|v| v.as_array()) {
        for sk in arr {
            if let Some(sid) = sk.get("id").and_then(|x| x.as_i64()).filter(|&v| v > 0) {
                scan_skill_id(
                    sid,
                    false,
                    self_svt_id,
                    lookup,
                    0,
                    &mut visited_skills,
                    &mut visited_tds,
                    &mut visited_funcs,
                    &mut out,
                );
            }
        }
    }
    // 2. SkillRankUp skills
    if let Some(ru_map) = svt.pointer("/script/SkillRankUp").and_then(|v| v.as_object()) {
        for ids in ru_map.values() {
            if let Some(arr) = ids.as_array() {
                for v in arr {
                    if let Some(sid) = v.as_i64().filter(|&x| x > 0) {
                        scan_skill_id(
                            sid,
                            false,
                            self_svt_id,
                            lookup,
                            0,
                            &mut visited_skills,
                            &mut visited_tds,
                            &mut visited_funcs,
                            &mut out,
                        );
                    }
                }
            }
        }
    }
    // 3. Noble Phantasms
    if let Some(arr) = svt.get("noblePhantasms").and_then(|v| v.as_array()) {
        for np_ref in arr {
            if let Some(nid) = np_ref.get("id").and_then(|x| x.as_i64()).filter(|&v| v > 0) {
                scan_skill_id(
                    nid,
                    true,
                    self_svt_id,
                    lookup,
                    0,
                    &mut visited_skills,
                    &mut visited_tds,
                    &mut visited_funcs,
                    &mut out,
                );
            }
        }
    }
    out
}

pub fn get_servant_detail_impl(id: i64, region: &str) -> Result<WikiServantDetail, String> {
    let idx = ensure_index()?;
    let lookup = ensure_raw_lookup()?;
    let settings = load_settings();
    let use_cn = settings.atlas_asset;

    let summary = idx
        .servants
        .iter()
        .find(|s| s.id == id)
        .ok_or_else(|| "servant_not_found".to_string())?;
    let svt = find_raw_in_shard(&summary.shard_file, id)?;

    let item_by_id: HashMap<i64, &WikiItemSummary> = idx.items.iter().map(|i| (i.id, i)).collect();

    // Portraits
    let lang = current_wiki_lang();
    let stage_labels: [(&str, &str); 4] = [
        ("1", lang.pick("初始", "初始", "Stage 1", "第1段階", "1단계")),
        ("2", lang.pick("一破", "一破", "Stage 2", "第2段階", "2단계")),
        ("3", lang.pick("三破", "三破", "Stage 3", "第3段階", "3단계")),
        ("4", lang.pick("满破", "滿破", "Final", "最終再臨", "최종 재림")),
    ];
    let mut portraits = Vec::new();
    if let Some(asc) = svt.pointer("/extraAssets/charaGraph/ascension").and_then(|v| v.as_object()) {
        for (stage, label) in stage_labels {
            if let Some(u) = asc.get(stage).and_then(|v| v.as_str()).and_then(|s| proxy_asset(Some(s), use_cn)) {
                portraits.push(WikiPortrait {
                    label: label.to_string(),
                    url: u,
                });
            }
        }
    }

    let mut costumes = Vec::new();
    if let Some(costume_map) = svt.pointer("/extraAssets/charaGraph/costume").and_then(|v| v.as_object()) {
        let profile_costumes = svt.pointer("/profile/costume").and_then(|v| v.as_object());
        for (cid, val) in costume_map {
            if let Some(u) = val.as_str().and_then(|s| proxy_asset(Some(s), use_cn)) {
                let jp_name = profile_costumes
                    .and_then(|pc| pc.get(cid))
                    .and_then(|c| c.get("shortName").or_else(|| c.get("name")))
                    .and_then(|v| v.as_str())
                    .unwrap_or("灵衣");
                let (cn_name, _) = translate_for_region(&lookup.mappings, "costume_names", jp_name, region);
                costumes.push(WikiPortrait {
                    label: cn_name,
                    url: u,
                });
            }
        }
    }

    // Active skills (plus universal `svt.script.SkillRankUp` dynamic stage expansion,
    // e.g. Beni-enma Berserker 6-dish cycle, Summer Kiara rank-up stages, Mash Paladin Sword-Loaded S2)
    let profile_costumes = svt.pointer("/profile/costume").and_then(|v| v.as_object());
    let skill_name_overwrites = parse_skill_overwrite_name_variants(&svt, &lookup, region);
    let mut active_skills = Vec::new();
    let mut rank_up_skill_ids: HashSet<i64> = HashSet::new();
    let skill_rank_up_map = svt.pointer("/script/SkillRankUp").and_then(|v| v.as_object());
    if let Some(arr) = svt.get("skills").and_then(|v| v.as_array()) {
        for sk in arr {
            let sid = sk.get("id").and_then(|x| x.as_i64()).unwrap_or(0);
            let slot = sk.get("num").and_then(|x| x.as_i64()).unwrap_or(1);
            let strength = sk.get("strengthStatus").and_then(|x| x.as_i64()).unwrap_or(0);
            let priority = sk.get("priority").and_then(|x| x.as_i64()).unwrap_or(0);
            let Some(base_detail) = build_skill_detail_with_ref_and_costumes(
                sid,
                slot,
                strength,
                priority,
                Some(sk),
                profile_costumes,
                &lookup,
                region,
                use_cn,
            ) else {
                continue;
            };

            let extra_ids: Vec<i64> = skill_rank_up_map
                .and_then(|m| m.get(&sid.to_string()))
                .and_then(|v| v.as_array())
                .map(|ids| {
                    let mut uniq = Vec::new();
                    for x in ids {
                        if let Some(eid) = x.as_i64() {
                            if eid != sid && !uniq.contains(&eid) {
                                uniq.push(eid);
                            }
                        }
                    }
                    uniq
                })
                .unwrap_or_default();

            if extra_ids.is_empty() {
                active_skills.push(base_detail);
            } else {
                let mut group: Vec<WikiSkillDetail> = Vec::with_capacity(1 + extra_ids.len());
                group.push(base_detail);
                for (step, eid) in extra_ids.into_iter().enumerate() {
                    // P1-6: Pass Some(sk) on step == 0 so replacing group[0] preserves the base skill's unlock_condition!
                    let child_opt = if step == 0 {
                        build_skill_detail_with_ref_and_costumes(
                            eid,
                            slot,
                            strength,
                            priority,
                            Some(sk),
                            profile_costumes,
                            &lookup,
                            region,
                            use_cn,
                        )
                    } else {
                        build_skill_detail(eid, slot, strength, priority, &lookup, region, use_cn)
                    };
                    if let Some(mut child) = child_opt {
                        if step == 0 && effects_semantically_equal(&group[0].effects, &child.effects) {
                            if child.unlock_condition.is_none() {
                                child.unlock_condition = group[0].unlock_condition.clone();
                            }
                            group[0] = child;
                        } else {
                            rank_up_skill_ids.insert(child.id);
                            group.push(child);
                        }
                    }
                }
                derive_rank_up_variant_labels(&mut group);
                active_skills.extend(group);
            }
        }
    }
    // Preserve rank-up order within identical (slot, priority) while sorting slots/priorities cleanly
    active_skills.sort_by_key(|s| (s.slot, s.priority));
    // Propagate variant_label onto higher-priority duplicate skills (e.g. Mash Paladin S2 2550 -> 970660)
    for i in 0..active_skills.len() {
        if active_skills[i].variant_label.is_none() {
            if let Some(lbl) = active_skills.iter().find_map(|other| {
                if other.slot == active_skills[i].slot
                    && other.name == active_skills[i].name
                    && other.strength_status == active_skills[i].strength_status
                    && effects_semantically_equal(&other.effects, &active_skills[i].effects)
                {
                    other.variant_label.clone()
                } else {
                    None
                }
            }) {
                active_skills[i].variant_label = Some(lbl);
            }
        }
    }

    // Class passives + ascensionAdd.overwriteClassPassive + classified extraPassives (fixed / main / event)
    for sk in &mut active_skills {
        merge_skill_overwrite_name_variants(sk, &skill_name_overwrites);
    }
    let mut class_passives = Vec::new();
    if let Some(arr) = svt.get("classPassive").and_then(|v| v.as_array()) {
        for (i, sk) in arr.iter().enumerate() {
            if let Some(sid) = sk.get("id").and_then(|x| x.as_i64()) {
                if let Some(mut d) = build_skill_detail(sid, (i + 1) as i64, 0, i as i64, &lookup, region, use_cn) {
                    merge_skill_overwrite_name_variants(&mut d, &skill_name_overwrites);
                    class_passives.push(d);
                }
            }
        }
    }
    let mut overwrite_class_passives = parse_overwrite_class_passives(&svt, &lookup, region, use_cn);
    for grp in &mut overwrite_class_passives {
        for sk in &mut grp.skills {
            merge_skill_overwrite_name_variants(sk, &skill_name_overwrites);
        }
    }
    let (mut extra_passives_fixed, mut extra_passives_main, mut extra_passives_event) =
        parse_extra_passives(&svt, &lookup, region, use_cn);
    for ep in extra_passives_fixed
        .iter_mut()
        .chain(extra_passives_main.iter_mut())
        .chain(extra_passives_event.iter_mut())
    {
        merge_skill_overwrite_name_variants(&mut ep.skill, &skill_name_overwrites);
    }

    // Append skills (Round-3 #7: sort by `num * 100 + priority` per Chaldea `servant.dart:438` & preserve priority)
    let mut append_skills = Vec::new();
    if let Some(arr) = svt.get("appendPassive").and_then(|v| v.as_array()) {
        let mut sorted_aps: Vec<(usize, &Value)> = arr.iter().enumerate().collect();
        sorted_aps.sort_by_key(|(i, ap)| {
            let num = ap.get("num").and_then(|x| x.as_i64()).unwrap_or((*i + 1) as i64);
            let prio = ap.get("priority").and_then(|x| x.as_i64()).unwrap_or(*i as i64);
            (num * 100 + prio, *i)
        });
        for (i, ap) in sorted_aps {
            if let Some(sid) = ap.pointer("/skill/id").and_then(|x| x.as_i64()) {
                let slot = ap.get("num").and_then(|x| x.as_i64()).unwrap_or((i + 1) as i64);
                let priority = ap.get("priority").and_then(|x| x.as_i64()).unwrap_or(i as i64);
                if let Some(mut d) = build_skill_detail_with_ref_and_costumes(
                    sid,
                    slot,
                    0,
                    priority,
                    Some(ap),
                    profile_costumes,
                    &lookup,
                    region,
                    use_cn,
                ) {
                    if d.unlock_condition.is_none() {
                        if let Some(mats) = ap.get("unlockMaterials").and_then(|v| v.as_array()) {
                            let coin_parts: Vec<String> = mats
                                .iter()
                                .filter_map(|m| {
                                    let amt = m.get("amount").and_then(|x| x.as_i64()).filter(|&n| n > 0)?;
                                    let iid = m.get("item").and_then(|it| it.get("id")).or_else(|| m.get("itemId")).and_then(|x| x.as_i64()).unwrap_or(0);
                                    let iname = item_by_id
                                        .get(&iid)
                                        .map(|it| it.name_cn.clone())
                                        .unwrap_or_else(|| "从者硬币".to_string());
                                    Some(format!("消耗 {iname} ×{amt}"))
                                })
                                .collect();
                            if !coin_parts.is_empty() {
                                d.unlock_condition = Some(SkillUnlockCondition {
                                    summary: Some(coin_parts.join(" · ")),
                                    ..Default::default()
                                });
                            }
                        }
                    }
                    merge_skill_overwrite_name_variants(&mut d, &skill_name_overwrites);
                    append_skills.push(d);
                }
            }
        }
    }

    // Battle points (专属计量槽阶段表, e.g. Space Ereshkigal Master Affection, Beni-enma Berserker Fullness Gauge)
    let battle_points = parse_servant_battle_points(&svt, &lookup, region);

    // Noble Phantasms (P1-1: unlockCondition, npDistribution, per-card npGain, overWriteTD*, semantic dedup!)
    let np_overwrites = parse_np_overwrite_variants(&svt, &lookup, region);
    let mut noble_phantasms = Vec::new();
    if let Some(arr) = svt.get("noblePhantasms").and_then(|v| v.as_array()) {
        for np_ref in arr {
            if let Some(np) = build_np_detail_with_costumes(
                np_ref,
                &np_overwrites,
                profile_costumes,
                &lookup,
                region,
            ) {
                noble_phantasms.push(np);
            }
        }
    }
    filter_dummy_servant_nps(&mut noble_phantasms, summary.collection_no);
    noble_phantasms.sort_by_key(|n| (n.slot, n.priority, n.id));

    // Globally deduplicate animation-only / story-quest duplicate NPs using semantic equality + hits & rank (P1-1)
    {
        let mut deduped: Vec<WikiNpDetail> = Vec::with_capacity(noble_phantasms.len());
        for np in noble_phantasms {
            if let Some(pos) = deduped.iter().position(|existing| {
                existing.name == np.name
                    && existing.card == np.card
                    && existing.np_category == np.np_category
                    && existing.np_hits == np.np_hits
                    && existing.rank == np.rank
                    && effects_semantically_equal(&existing.effects, &np.effects)
            }) {
                let prefer_new = (deduped[pos].slot >= 90 && np.slot < 90)
                    || (deduped[pos].slot < 90 && np.slot < 90 && np.priority >= deduped[pos].priority);
                if prefer_new {
                    deduped[pos] = np;
                }
            } else {
                deduped.push(np);
            }
        }
        noble_phantasms = deduped;
    }

    // Build universal Mooncell-style top-level Combat Form Switcher
    let mc_link_preview = lookup
        .wiki_servants
        .get(&summary.collection_no)
        .and_then(|w| w.get("mcLink"))
        .and_then(|x| x.as_str());
    apply_region_default_flags(
        summary.id,
        region,
        &mut active_skills,
        &mut noble_phantasms,
        &rank_up_skill_ids,
        &lookup,
    );
    let mut combat_forms = build_combat_forms(
        &svt,
        &active_skills,
        &noble_phantasms,
        &class_passives,
        &overwrite_class_passives,
        &rank_up_skill_ids,
        &lookup,
        region,
        &summary.name_cn,
        mc_link_preview,
    );

    // Case 4 (P1-6 & P1-11): Universal `transformServant` linked form(s) — scans top-level skills,
    // `SkillRankUp` skills, `noblePhantasms`, AND recursively scans triggered sub-skills (`includeTrigger` equivalent)!
    {
        let transform_target_ids = collect_transform_target_ids(&svt, id, &lookup);
        if !transform_target_ids.is_empty() {
            let base_np_ids: Vec<i64> = noble_phantasms.iter().map(|n| n.id).collect();
            let base_skill_ids: Vec<i64> = active_skills.iter().map(|s| s.id).collect();
            let base_passive_ids: Vec<i64> = class_passives.iter().map(|p| p.id).collect();
            let mut added_forms: Vec<WikiCombatForm> = Vec::new();

            for (t_idx, target_svt_id) in transform_target_ids.into_iter().enumerate() {
                let Some(t_summary) = idx.servants.iter().find(|s| s.id == target_svt_id) else {
                    continue;
                };
                let Ok(t_svt) = find_raw_in_shard(&t_summary.shard_file, target_svt_id) else {
                    continue;
                };
                let t_profile_costumes = t_svt.pointer("/profile/costume").and_then(|v| v.as_object());
                let mut t_skills: Vec<WikiSkillDetail> = Vec::new();
                let mut t_rank_up_ids: HashSet<i64> = HashSet::new();
                let t_rank_up_map = t_svt.pointer("/script/SkillRankUp").and_then(|v| v.as_object());
                if let Some(arr) = t_svt.get("skills").and_then(|v| v.as_array()) {
                    for sk in arr {
                        let sid = sk.get("id").and_then(|x| x.as_i64()).unwrap_or(0);
                        let slot = sk.get("num").and_then(|x| x.as_i64()).unwrap_or(1);
                        let strength = sk.get("strengthStatus").and_then(|x| x.as_i64()).unwrap_or(0);
                        let priority = sk.get("priority").and_then(|x| x.as_i64()).unwrap_or(0);
                        let Some(base_d) = build_skill_detail_with_ref_and_costumes(
                            sid,
                            slot,
                            strength,
                            priority,
                            Some(sk),
                            t_profile_costumes,
                            &lookup,
                            region,
                            use_cn,
                        ) else {
                            continue;
                        };
                        let extra_ids: Vec<i64> = t_rank_up_map
                            .and_then(|m| m.get(&sid.to_string()))
                            .and_then(|v| v.as_array())
                            .map(|ids| {
                                let mut uniq = Vec::new();
                                for x in ids {
                                    if let Some(eid) = x.as_i64() {
                                        if eid != sid && !uniq.contains(&eid) {
                                            uniq.push(eid);
                                        }
                                    }
                                }
                                uniq
                            })
                            .unwrap_or_default();
                        if extra_ids.is_empty() {
                            t_skills.push(base_d);
                        } else {
                            let mut grp = vec![base_d];
                            for (step, eid) in extra_ids.into_iter().enumerate() {
                                let ch_opt = if step == 0 {
                                    build_skill_detail_with_ref_and_costumes(
                                        eid,
                                        slot,
                                        strength,
                                        priority,
                                        Some(sk),
                                        t_profile_costumes,
                                        &lookup,
                                        region,
                                        use_cn,
                                    )
                                } else {
                                    build_skill_detail(eid, slot, strength, priority, &lookup, region, use_cn)
                                };
                                if let Some(mut ch) = ch_opt {
                                    if step == 0 && effects_semantically_equal(&grp[0].effects, &ch.effects) {
                                        if ch.unlock_condition.is_none() {
                                            ch.unlock_condition = grp[0].unlock_condition.clone();
                                        }
                                        grp[0] = ch;
                                    } else {
                                        t_rank_up_ids.insert(ch.id);
                                        rank_up_skill_ids.insert(ch.id);
                                        grp.push(ch);
                                    }
                                }
                            }
                            derive_rank_up_variant_labels(&mut grp);
                            t_skills.extend(grp);
                        }
                    }
                }
                let mut t_nps: Vec<WikiNpDetail> = Vec::new();
                let t_np_overwrites = parse_np_overwrite_variants(&t_svt, &lookup, region);
                if let Some(arr) = t_svt.get("noblePhantasms").and_then(|v| v.as_array()) {
                    for np_ref in arr {
                        if let Some(np) = build_np_detail_with_costumes(
                            np_ref,
                            &t_np_overwrites,
                            t_profile_costumes,
                            &lookup,
                            region,
                        ) {
                            t_nps.push(np);
                        }
                    }
                }
                apply_region_default_flags(
                    target_svt_id,
                    region,
                    &mut t_skills,
                    &mut t_nps,
                    &t_rank_up_ids,
                    &lookup,
                );
                let t_skill_name_overwrites =
                    parse_skill_overwrite_name_variants(&t_svt, &lookup, region);
                for sk in &mut t_skills {
                    merge_skill_overwrite_name_variants(sk, &t_skill_name_overwrites);
                }
                let t_skill_refs: Vec<&WikiSkillDetail> = t_skills.iter().collect();
                let t_skill_ids = dedup_skill_ids(&t_skill_refs);
                for sk in t_skills {
                    if t_skill_ids.contains(&sk.id) && !active_skills.iter().any(|x| x.id == sk.id) {
                        active_skills.push(sk);
                    }
                }
                let t_np_refs: Vec<&WikiNpDetail> = t_nps.iter().collect();
                let t_np_ids = dedup_np_ids(&t_np_refs);
                for np in t_nps {
                    if t_np_ids.contains(&np.id) && !noble_phantasms.iter().any(|x| x.id == np.id) {
                        noble_phantasms.push(np);
                    }
                }
                let mut t_passive_ids: Vec<i64> = Vec::new();
                if let Some(arr) = t_svt.get("classPassive").and_then(|v| v.as_array()) {
                    for (pi, psk) in arr.iter().enumerate() {
                        if let Some(psid) = psk.get("id").and_then(|x| x.as_i64()) {
                            if !class_passives.iter().any(|p| p.id == psid) {
                                if let Some(pd) = build_skill_detail(psid, (pi + 1) as i64, 0, pi as i64, &lookup, region, use_cn) {
                                    class_passives.push(pd);
                                }
                            }
                            if !t_passive_ids.contains(&psid) {
                                t_passive_ids.push(psid);
                            }
                        }
                    }
                }
                if !t_skill_ids.is_empty() || !t_np_ids.is_empty() {
                    let t_display_name = (!t_summary.name_cn.is_empty() && t_summary.name_cn != summary.name_cn)
                        .then(|| t_summary.name_cn.clone());
                    let form_label = match &t_display_name {
                        Some(nm) => format!("变身形态（{nm}）"),
                        None if t_idx == 0 => "变身形态".to_string(),
                        None => format!("变身形态 {}", t_idx + 1),
                    };
                    added_forms.push(WikiCombatForm {
                        id: if t_idx == 0 {
                            "transform".to_string()
                        } else {
                            format!("transform_{}", t_idx + 1)
                        },
                        label: form_label,
                        np_ids: if t_np_ids.is_empty() {
                            base_np_ids.clone()
                        } else {
                            t_np_ids
                        },
                        skill_ids: t_skill_ids,
                        class_passive_ids: if t_passive_ids.is_empty() {
                            base_passive_ids.clone()
                        } else {
                            t_passive_ids
                        },
                        default_selected: false,
                        display_name: t_display_name,
                    });
                }
            }
            if !added_forms.is_empty() {
                if combat_forms.is_empty() {
                    combat_forms.push(WikiCombatForm {
                        id: "base".to_string(),
                        label: "通常形态".to_string(),
                        np_ids: base_np_ids,
                        skill_ids: base_skill_ids,
                        class_passive_ids: base_passive_ids,
                        default_selected: true,
                        display_name: None,
                    });
                }
                combat_forms.extend(added_forms);
            }
        }
    }

    // Derive servant-level NP gain rates from the default NP (P1-1: never rely on arbitrary first NP!)
    let default_np_gain = noble_phantasms
        .iter()
        .find(|n| n.is_default && n.np_gain.is_some())
        .or_else(|| noble_phantasms.iter().find(|n| n.np_gain.is_some()))
        .and_then(|n| n.np_gain.clone());
    let np_gain_atk = default_np_gain.as_ref().map(|g| g.arts).unwrap_or(0.0);
    let np_gain_def = default_np_gain.as_ref().map(|g| g.defence).unwrap_or(0.0);

    // Upgrade Materials
    let parse_material_table = |field: &str, prefix: &str| -> Vec<UpgradeStageCost> {
        let mut stages: Vec<(i64, UpgradeStageCost)> = Vec::new();
        if let Some(obj) = svt.get(field).and_then(|v| v.as_object()) {
            for (k, st) in obj {
                let num = k.parse::<i64>().unwrap_or(0);
                let qp = st.get("qp").and_then(|v| v.as_i64()).unwrap_or(0);
                let items = st
                    .get("items")
                    .and_then(|v| v.as_array())
                    .map(|arr| {
                        arr.iter()
                            .filter_map(|it| {
                                let iid = it.get("itemId").and_then(|x| x.as_i64())?;
                                let amount = it.get("amount").and_then(|x| x.as_i64())?;
                                let meta = item_by_id.get(&iid);
                                Some(MaterialAmount {
                                    item_id: iid,
                                    name: meta.map(|m| m.name_cn.clone()).unwrap_or_else(|| format!("素材 #{iid}")),
                                    icon: meta.and_then(|m| proxy_asset(m.icon.as_deref(), use_cn)),
                                    amount,
                                })
                            })
                            .collect()
                    })
                    .unwrap_or_default();
                let label = if prefix == "灵基" {
                    format!("灵基 {}→{}", num, num + 1)
                } else {
                    format!("Lv.{}→{}", num, num + 1)
                };
                stages.push((num, UpgradeStageCost { stage: label, qp, items }));
            }
        }
        stages.sort_by_key(|(n, _)| *n);
        stages.into_iter().map(|(_, s)| s).collect()
    };

    let ascension_materials = parse_material_table("ascensionMaterials", "灵基");
    let skill_materials = parse_material_table("skillMaterials", "技能");
    let append_materials = parse_material_table("appendSkillMaterials", "附加");

    let mut total_map: BTreeMap<i64, i64> = BTreeMap::new();
    let mut total_qp = 0i64;
    for st in &ascension_materials {
        total_qp += st.qp;
        for it in &st.items {
            *total_map.entry(it.item_id).or_default() += it.amount;
        }
    }
    for st in &skill_materials {
        total_qp += st.qp * 3;
        for it in &st.items {
            *total_map.entry(it.item_id).or_default() += it.amount * 3;
        }
    }
    let total_ascension_skill_materials: Vec<MaterialAmount> = total_map
        .into_iter()
        .map(|(iid, amount)| {
            let meta = item_by_id.get(&iid);
            MaterialAmount {
                item_id: iid,
                name: meta.map(|m| m.name_cn.clone()).unwrap_or_else(|| format!("素材 #{iid}")),
                icon: meta.and_then(|m| proxy_asset(m.icon.as_deref(), use_cn)),
                amount,
            }
        })
        .collect();

    // Card hits
    let mut card_hits = BTreeMap::new();
    if let Some(cd) = svt.get("cardDetails").and_then(|v| v.as_object()) {
        for (k, label) in [("1", "Arts"), ("2", "Buster"), ("3", "Quick"), ("4", "Extra")] {
            if let Some(hits) = cd
                .get(k)
                .and_then(|v| v.get("hitsDistribution"))
                .and_then(|v| v.as_array())
            {
                card_hits.insert(label.to_string(), hits.len());
            }
        }
    }

    // Profile stats
    let mut params = BTreeMap::new();
    let mut policy = String::new();
    let mut personality = String::new();
    if let Some(stats) = svt.pointer("/profile/stats").and_then(|v| v.as_object()) {
        for (k, label) in [
            ("strength", "筋力"),
            ("endurance", "耐久"),
            ("agility", "敏捷"),
            ("magic", "魔力"),
            ("luck", "幸运"),
            ("np", "宝具"),
        ] {
            if let Some(val) = stats.get(k).and_then(|x| x.as_str()) {
                params.insert(label.to_string(), val.to_string());
            }
        }
        policy = stats.get("policy").and_then(|x| x.as_str()).unwrap_or("").to_string();
        personality = stats.get("personality").and_then(|x| x.as_str()).unwrap_or("").to_string();
    }

    let cv_jp = svt.pointer("/profile/cv").and_then(|x| x.as_str()).unwrap_or("");
    let (cv, _) = translate_for_region(&lookup.mappings, "cv_names", cv_jp, region);
    let ill_jp = svt.pointer("/profile/illustrator").and_then(|x| x.as_str()).unwrap_or("");
    let (illustrator, _) = translate_for_region(&lookup.mappings, "illustrator_names", ill_jp, region);

    // Traits + AI-3 official-CN hit tracking + clickable trait IDs
    let is_jp = translate_region_code(region) == "JP";
    let mut untranslated_fields: Vec<String> = Vec::new();
    let mut traits = Vec::new();
    let mut trait_items: Vec<WikiTraitRef> = Vec::new();
    if let Some(tlist) = svt.get("traits").and_then(|v| v.as_array()) {
        for t in tlist {
            let tid = t.get("id").and_then(|x| x.as_i64()).unwrap_or(0);
            let tname = t.get("name").and_then(|x| x.as_str()).unwrap_or("");
            if tid == 5000 || tname == "canBeInBattle" {
                continue;
            }
            if !tname.is_empty() {
                let (cn, hit) = translate_for_region(&lookup.mappings, "trait", tname, region);
                let idx_tr = traits.len();
                let link_id = if tid > 0 && is_entity_filterable_trait_id(tid, &lookup) {
                    tid
                } else {
                    0
                };
                trait_items.push(WikiTraitRef {
                    id: link_id,
                    name: cn.clone(),
                });
                traits.push(cn);
                if !is_jp && !hit {
                    push_untranslated_key(&mut untranslated_fields, format!("trait:{idx_tr}"));
                }
            } else if tid > 0 {
                let key = tid.to_string();
                if let Some(cn) = translate_map(&lookup.mappings, "trait", &key, "CN") {
                    let link_id = if is_entity_filterable_trait_id(tid, &lookup) {
                        tid
                    } else {
                        0
                    };
                    trait_items.push(WikiTraitRef {
                        id: link_id,
                        name: cn.clone(),
                    });
                    traits.push(cn);
                }
            }
        }
    }

    // Bond CE
    let bond_ce_id = svt
        .get("bondEquip")
        .and_then(|x| x.as_i64())
        .filter(|&x| x > 0)
        .or_else(|| {
            svt.get("bondEquips")
                .and_then(|x| x.as_array())
                .and_then(|a| a.first())
                .and_then(|x| x.as_i64())
        });
    let bond_ce_summary = bond_ce_id.and_then(|cid| idx.craft_essences.iter().find(|c| c.id == cid));
    let mc_link = lookup
        .wiki_servants
        .get(&summary.collection_no)
        .and_then(|w| w.get("mcLink"))
        .and_then(|x| x.as_str())
        .map(|s| s.to_string());

    if !is_jp {
        if !summary.name_jp.is_empty() {
            let (_, svt_hit) = translate_for_region(&lookup.mappings, "svt_names", &summary.name_jp, region);
            if !svt_hit {
                push_untranslated_key(&mut untranslated_fields, "svt:name".to_string());
            }
        }
        if let Some(bce) = bond_ce_summary {
            if !bce.name_jp.is_empty() {
                let (_, bce_hit) = translate_for_region(&lookup.mappings, "ce_names", &bce.name_jp, region);
                if !bce_hit {
                    push_untranslated_key(&mut untranslated_fields, "svt:bondCeName".to_string());
                }
            }
        }
        for np in &noble_phantasms {
            if np.name_untranslated {
                push_untranslated_key(&mut untranslated_fields, format!("np:{}:name", np.id));
            }
            if np.ruby_untranslated {
                push_untranslated_key(&mut untranslated_fields, format!("np:{}:ruby", np.id));
            }
            if np.detail_untranslated {
                push_untranslated_key(&mut untranslated_fields, format!("np:{}:detail", np.id));
            }
            if np.unlock_condition.as_ref().map(|u| u.summary_untranslated).unwrap_or(false) {
                push_untranslated_key(&mut untranslated_fields, format!("np:{}:unlock", np.id));
            }
            for (oi, ov) in np.overwrite_variants.iter().enumerate() {
                if ov.name_untranslated {
                    push_untranslated_key(&mut untranslated_fields, format!("np:{}:overwrite:{oi}:name", np.id));
                }
                if ov.ruby_untranslated {
                    push_untranslated_key(&mut untranslated_fields, format!("np:{}:overwrite:{oi}:ruby", np.id));
                }
            }
        }
        for sk in &active_skills {
            collect_skill_untranslated_keys("skill", sk, &mut untranslated_fields);
        }
        for sk in &class_passives {
            collect_skill_untranslated_keys("passive", sk, &mut untranslated_fields);
        }
        for grp in &overwrite_class_passives {
            if grp.label_untranslated {
                push_untranslated_key(&mut untranslated_fields, format!("overwriteGroup:{}:label", grp.key));
            }
            for sk in &grp.skills {
                collect_skill_untranslated_keys("passive", sk, &mut untranslated_fields);
            }
        }
        for ep in extra_passives_fixed
            .iter()
            .chain(extra_passives_main.iter())
            .chain(extra_passives_event.iter())
        {
            collect_skill_untranslated_keys("extra", &ep.skill, &mut untranslated_fields);
            if ep.event_id > 0 {
                if lookup.event_meta.get(&ep.event_id).map(|e| e.name_untranslated).unwrap_or(false) {
                    push_untranslated_key(&mut untranslated_fields, format!("extraEvent:{}:name", ep.event_id));
                }
            }
        }
        for sk in &append_skills {
            collect_skill_untranslated_keys("append", sk, &mut untranslated_fields);
        }
        for fm in &combat_forms {
            let lbl_has_jp = fm.label.chars().any(|c| ('\u{3040}'..='\u{309F}').contains(&c) || ('\u{30A0}'..='\u{30FF}').contains(&c));
            if lbl_has_jp {
                push_untranslated_key(&mut untranslated_fields, format!("form:{}:label", fm.id));
            }
            if let Some(ref dn) = fm.display_name {
                let (_, dn_hit) = translate_for_region(&lookup.mappings, "svt_names", dn, region);
                if !dn_hit && idx.servants.iter().any(|s| s.name_jp == *dn && s.name_cn == *dn) {
                    push_untranslated_key(&mut untranslated_fields, format!("form:{}:displayName", fm.id));
                }
            }
        }
    }

    let display_name = if WIKI_LANG_OVERRIDE.with(|c| c.get()).is_some() {
        pick_display_name(
            &summary.name_cn,
            &summary.name_tw,
            &summary.name_jp,
            &summary.name_en,
            &summary.name_kr,
            current_wiki_lang(),
        )
    } else {
        pick_region_name(
            &summary.name_cn,
            &summary.name_tw,
            &summary.name_jp,
            &summary.name_en,
            &summary.name_kr,
            region,
        )
        .0
    };
    let bond_ce_display_name = bond_ce_summary.map(|c| {
        if WIKI_LANG_OVERRIDE.with(|c| c.get()).is_some() {
            pick_display_name(&c.name_cn, &c.name_tw, &c.name_jp, &c.name_en, &c.name_kr, current_wiki_lang())
        } else {
            c.name_cn.clone()
        }
    });

    Ok(WikiServantDetail {
        id: summary.id,
        collection_no: summary.collection_no,
        name: display_name,
        name_tw: summary.name_tw.clone(),
        name_jp: summary.name_jp.clone(),
        name_en: summary.name_en.clone(),
        name_kr: summary.name_kr.clone(),
        aliases: summary.aliases.clone(),
        class_id: summary.class_id,
        class_name: summary.class_name.clone(),
        class_icon: proxy_asset(summary.class_icon.as_deref(), use_cn),
        rarity: summary.rarity,
        cost: summary.cost,
        lv_max: svt.get("lvMax").and_then(|x| x.as_i64()).unwrap_or(0),
        gender: summary.gender.clone(),
        attribute: summary.attribute.clone(),
        policy,
        personality,
        cv,
        illustrator,
        obtain: summary.obtain.clone(),
        icon: proxy_asset(summary.icon.as_deref(), use_cn),
        portraits,
        cards: summary.cards.clone(),
        card_hits,
        atk_base: svt.get("atkBase").and_then(|x| x.as_i64()).unwrap_or(0),
        atk_max: summary.atk_max,
        hp_base: svt.get("hpBase").and_then(|x| x.as_i64()).unwrap_or(0),
        hp_max: summary.hp_max,
        star_absorb: svt.get("starAbsorb").and_then(|x| x.as_i64()).unwrap_or(0),
        star_gen: svt.get("starGen").and_then(|x| x.as_i64()).unwrap_or(0),
        instant_death_chance: svt.get("instantDeathChance").and_then(|x| x.as_i64()).unwrap_or(0),
        np_gain_atk,
        np_gain_def,
        np_gain: default_np_gain,
        params,
        traits,
        trait_items,
        noble_phantasms,
        battle_points,
        active_skills,
        combat_forms,
        class_passives,
        overwrite_class_passives,
        extra_passives_fixed,
        extra_passives_main,
        extra_passives_event,
        append_skills,
        ascension_materials,
        skill_materials,
        append_materials,
        total_ascension_skill_materials,
        total_qp,
        bond_ce_id,
        bond_ce_name: bond_ce_display_name,
        bond_ce_icon: bond_ce_summary.and_then(|c| proxy_asset(c.icon.as_deref(), use_cn)),
        costumes,
        mc_link,
        untranslated_fields,
    })
}

pub fn get_ce_detail_impl(id: i64, region: &str) -> Result<WikiCeDetail, String> {
    let idx = ensure_index()?;
    let lookup = ensure_raw_lookup()?;
    let use_cn = load_settings().atlas_asset;
    let is_jp = translate_region_code(region) == "JP";

    let summary = idx
        .craft_essences
        .iter()
        .find(|c| c.id == id)
        .ok_or_else(|| "ce_not_found".to_string())?;
    let ce = find_raw_in_shard(&summary.shard_file, id)?;

    let portrait = ce
        .pointer("/extraAssets/charaGraph/equip")
        .and_then(|v| v.as_object())
        .and_then(|m| m.values().find_map(|x| x.as_str()))
        .and_then(|u| proxy_asset(Some(u), use_cn));
    let ill_jp = ce.pointer("/profile/illustrator").and_then(|x| x.as_str()).unwrap_or("");
    let (illustrator, _) = translate_for_region(&lookup.mappings, "illustrator_names", ill_jp, region);

    // P0-7: Preserve original num/priority/strengthStatus & pass Some(sk) to populate unlockCondition + explicit is_mlb!
    let mut skills = Vec::new();
    if let Some(arr) = ce.get("skills").and_then(|v| v.as_array()) {
        for (i, sk) in arr.iter().enumerate() {
            if let Some(sid) = sk.get("id").and_then(|x| x.as_i64()) {
                let cond_limit = sk.get("condLimitCount").and_then(|x| x.as_i64()).unwrap_or(0);
                let slot = sk.get("num").and_then(|x| x.as_i64()).unwrap_or((i + 1) as i64);
                let strength = sk.get("strengthStatus").and_then(|x| x.as_i64()).unwrap_or(0);
                let priority = sk.get("priority").and_then(|x| x.as_i64()).unwrap_or(i as i64);
                if let Some(mut d) = build_skill_detail_with_ref(sid, slot, strength, priority, Some(sk), &lookup, region, use_cn) {
                    d.is_mlb = cond_limit >= 4;
                    if d.is_mlb {
                        if let Some(ref mut uc) = d.unlock_condition {
                            uc.summary = Some(
                                uc.summary
                                    .as_deref()
                                    .map(|s| s.replace("灵基再临 4", "最大解放（满破）"))
                                    .unwrap_or_else(|| "最大解放（满破）".to_string()),
                            );
                        }
                    }
                    skills.push(d);
                }
            }
        }
    }
    skills.sort_by_key(|s| (s.slot, s.priority, s.id));

    let wiki = lookup.wiki_ces.get(&summary.collection_no);
    let obtain = wiki
        .and_then(|w| w.get("obtain"))
        .and_then(|x| x.as_str())
        .unwrap_or("")
        .to_string();
    let lang_code = translate_region_code(region);
    let profile_obj = wiki.and_then(|w| w.get("profile"));
    let profile_hit = is_jp
        || profile_obj
            .and_then(|p| p.get(lang_code).or_else(|| p.get("CN")).or_else(|| p.get("TW")))
            .and_then(|x| x.as_str())
            .map(|s| !s.trim().is_empty())
            .unwrap_or(false);
    let profile = resolve_servant_name_tags(
        profile_obj
            .and_then(|p| {
                p.get(lang_code)
                    .or_else(|| p.get("CN"))
                    .or_else(|| p.get("TW"))
                    .or_else(|| p.get("JP"))
                    .and_then(|x| x.as_str())
            })
            .unwrap_or(""),
    );

    let bond_svt = summary
        .bond_svt_id
        .and_then(|sid| idx.servants.iter().find(|s| s.id == sid));

    let mut untranslated_fields: Vec<String> = Vec::new();
    if !is_jp {
        if !summary.name_jp.is_empty() {
            let (_, ce_hit) = translate_for_region(&lookup.mappings, "ce_names", &summary.name_jp, region);
            if !ce_hit {
                push_untranslated_key(&mut untranslated_fields, "ce:name".to_string());
            }
        }
        if !profile.is_empty() && !profile_hit {
            push_untranslated_key(&mut untranslated_fields, "ce:profile".to_string());
        }
        if let Some(bsvt) = bond_svt {
            if !bsvt.name_jp.is_empty() {
                let (_, svt_hit) = translate_for_region(&lookup.mappings, "svt_names", &bsvt.name_jp, region);
                if !svt_hit {
                    push_untranslated_key(&mut untranslated_fields, "ce:bondSvtName".to_string());
                }
            }
        }
        for sk in &skills {
            collect_skill_untranslated_keys("ce:skill", sk, &mut untranslated_fields);
        }
    }

    let ce_display_name = if WIKI_LANG_OVERRIDE.with(|c| c.get()).is_some() {
        pick_display_name(
            &summary.name_cn,
            &summary.name_tw,
            &summary.name_jp,
            &summary.name_en,
            &summary.name_kr,
            current_wiki_lang(),
        )
    } else {
        pick_region_name(
            &summary.name_cn,
            &summary.name_tw,
            &summary.name_jp,
            &summary.name_en,
            &summary.name_kr,
            region,
        )
        .0
    };
    let bond_svt_display_name = bond_svt.map(|s| {
        if WIKI_LANG_OVERRIDE.with(|c| c.get()).is_some() {
            pick_display_name(&s.name_cn, &s.name_tw, &s.name_jp, &s.name_en, &s.name_kr, current_wiki_lang())
        } else {
            s.name_cn.clone()
        }
    });

    Ok(WikiCeDetail {
        id: summary.id,
        collection_no: summary.collection_no,
        name: ce_display_name,
        name_tw: summary.name_tw.clone(),
        name_jp: summary.name_jp.clone(),
        name_en: summary.name_en.clone(),
        name_kr: summary.name_kr.clone(),
        rarity: summary.rarity,
        cost: summary.cost,
        lv_max: ce.get("lvMax").and_then(|x| x.as_i64()).unwrap_or(100),
        atk_base: ce.get("atkBase").and_then(|x| x.as_i64()).unwrap_or(0),
        atk_max: summary.atk_max,
        hp_base: ce.get("hpBase").and_then(|x| x.as_i64()).unwrap_or(0),
        hp_max: summary.hp_max,
        illustrator,
        obtain,
        category: summary.category.clone(),
        icon: proxy_asset(summary.icon.as_deref(), use_cn),
        portrait,
        profile,
        skills,
        bond_svt_id: summary.bond_svt_id,
        bond_svt_name: bond_svt_display_name,
        bond_svt_icon: bond_svt.and_then(|s| proxy_asset(s.icon.as_deref(), use_cn)),
        untranslated_fields,
    })
}

pub fn get_item_detail_impl(id: i64, region: &str) -> Result<WikiItemDetail, String> {
    let idx = ensure_index()?;
    let lookup = ensure_raw_lookup().ok();
    let use_cn = load_settings().atlas_asset;
    let is_jp = translate_region_code(region) == "JP";
    let item = idx
        .items
        .iter()
        .find(|i| i.id == id)
        .ok_or_else(|| "item_not_found".to_string())?;
    let used_by: Vec<ItemUsageEntry> = chaldea_root_dir()
        .ok()
        .and_then(|r| fs::read(r.join("item-usage.v1.json")).ok())
        .and_then(|b| serde_json::from_slice::<HashMap<i64, Vec<ItemUsageEntry>>>(&b).ok())
        .and_then(|mut m| m.remove(&id))
        .unwrap_or_else(|| idx.item_usage.get(&id).cloned().unwrap_or_default())
        .into_iter()
        .map(|mut u| {
            u.icon = proxy_asset(u.icon.as_deref(), use_cn);
            u
        })
        .collect();

    let mut untranslated_fields: Vec<String> = Vec::new();
    if !is_jp {
        if !item.name_jp.is_empty() {
            let name_hit = lookup
                .as_ref()
                .map(|lk| translate_for_region(&lk.mappings, "item_names", &item.name_jp, region).1)
                .unwrap_or_else(|| item.name_cn != item.name_jp);
            if !name_hit {
                push_untranslated_key(&mut untranslated_fields, "item:name".to_string());
            }
        }
        if !item.detail.is_empty() {
            push_untranslated_key(&mut untranslated_fields, "item:detail".to_string());
        }
    }

    let item_display_name = if WIKI_LANG_OVERRIDE.with(|c| c.get()).is_some() {
        pick_display_name(
            &item.name_cn,
            &item.name_tw,
            &item.name_jp,
            &item.name_en,
            &item.name_kr,
            current_wiki_lang(),
        )
    } else {
        pick_region_name(
            &item.name_cn,
            &item.name_tw,
            &item.name_jp,
            &item.name_en,
            &item.name_kr,
            region,
        )
        .0
    };

    Ok(WikiItemDetail {
        id: item.id,
        name: item_display_name,
        name_tw: item.name_tw.clone(),
        name_jp: item.name_jp.clone(),
        name_en: item.name_en.clone(),
        name_kr: item.name_kr.clone(),
        rarity: item.rarity,
        item_type: item.item_type.clone(),
        category: item.category.clone(),
        icon: proxy_asset(item.icon.as_deref(), use_cn),
        detail: item.detail.clone(),
        used_by,
        untranslated_fields,
    })
}

pub fn get_mystic_code_detail_impl(id: i64, region: &str) -> Result<WikiMysticCodeDetail, String> {
    let idx = ensure_index()?;
    let lookup = ensure_raw_lookup()?;
    let use_cn = load_settings().atlas_asset;
    let is_jp = translate_region_code(region) == "JP";
    let summary = idx
        .mystic_codes
        .iter()
        .find(|m| m.id == id)
        .ok_or_else(|| "mc_not_found".to_string())?;
    let mc = find_raw_in_shard("mysticCodes.json", id)?;

    let mut skills = Vec::new();
    if let Some(arr) = mc.get("skills").and_then(|v| v.as_array()) {
        for (i, sk) in arr.iter().enumerate() {
            if let Some(sid) = sk.get("id").and_then(|x| x.as_i64()) {
                let slot = sk.get("num").and_then(|x| x.as_i64()).unwrap_or((i + 1) as i64);
                let strength = sk.get("strengthStatus").and_then(|x| x.as_i64()).unwrap_or(0);
                let priority = sk.get("priority").and_then(|x| x.as_i64()).unwrap_or(i as i64);
                if let Some(d) = build_skill_detail_with_ref(
                    sid,
                    slot,
                    strength,
                    priority,
                    Some(sk),
                    &lookup,
                    region,
                    use_cn,
                ) {
                    skills.push(d);
                }
            }
        }
    }
    skills.sort_by_key(|s| (s.slot, s.priority, s.id));
    let total_exp = mc
        .get("expRequired")
        .and_then(|v| v.as_array())
        .and_then(|a| a.last())
        .and_then(|x| x.as_i64())
        .unwrap_or(0);

    let orig_detail = mc.get("detail").and_then(|x| x.as_str()).unwrap_or("");
    let (detail, detail_hit) = if orig_detail.is_empty() {
        (String::new(), true)
    } else {
        translate_for_region(&lookup.mappings, "mc_detail", orig_detail, region)
    };

    let mut untranslated_fields: Vec<String> = Vec::new();
    if !is_jp {
        if !summary.name_jp.is_empty() {
            let (_, name_hit) = translate_for_region(&lookup.mappings, "mc_names", &summary.name_jp, region);
            if !name_hit {
                push_untranslated_key(&mut untranslated_fields, "mc:name".to_string());
            }
        }
        if !detail.is_empty() && !detail_hit {
            push_untranslated_key(&mut untranslated_fields, "mc:detail".to_string());
        }
        for sk in &skills {
            collect_skill_untranslated_keys("skill", sk, &mut untranslated_fields);
        }
    }

    let mc_display_name = if WIKI_LANG_OVERRIDE.with(|c| c.get()).is_some() {
        pick_display_name(
            &summary.name_cn,
            &summary.name_tw,
            &summary.name_jp,
            &summary.name_en,
            &summary.name_kr,
            current_wiki_lang(),
        )
    } else {
        pick_region_name(
            &summary.name_cn,
            &summary.name_tw,
            &summary.name_jp,
            &summary.name_en,
            &summary.name_kr,
            region,
        )
        .0
    };

    Ok(WikiMysticCodeDetail {
        id: summary.id,
        name: mc_display_name,
        name_tw: summary.name_tw.clone(),
        name_jp: summary.name_jp.clone(),
        name_en: summary.name_en.clone(),
        name_kr: summary.name_kr.clone(),
        detail,
        max_lv: mc.get("maxLv").and_then(|x| x.as_i64()).unwrap_or(10),
        total_exp,
        icon: proxy_asset(summary.icon.as_deref(), use_cn),
        figure_male: proxy_asset(mc.pointer("/extraAssets/masterFigure/male").and_then(|x| x.as_str()), use_cn),
        figure_female: proxy_asset(mc.pointer("/extraAssets/masterFigure/female").and_then(|x| x.as_str()), use_cn),
        face_male: proxy_asset(summary.master_face_male.as_deref(), use_cn),
        face_female: proxy_asset(summary.master_face_female.as_deref(), use_cn),
        skills,
        untranslated_fields,
    })
}

pub fn get_command_code_detail_impl(id: i64, region: &str) -> Result<WikiCommandCodeDetail, String> {
    let idx = ensure_index()?;
    let lookup = ensure_raw_lookup()?;
    let use_cn = load_settings().atlas_asset;
    let is_jp = translate_region_code(region) == "JP";
    let lang_code = translate_region_code(region);
    let summary = idx
        .command_codes
        .iter()
        .find(|c| c.id == id)
        .ok_or_else(|| "cc_not_found".to_string())?;
    let cc = find_raw_in_shard("commandCodes.json", id)?;

    let portrait = cc
        .pointer("/extraAssets/charaGraph/cc")
        .and_then(|v| v.as_object())
        .and_then(|m| m.values().find_map(|x| x.as_str()))
        .and_then(|u| proxy_asset(Some(u), use_cn));
    let ill_jp = cc.get("illustrator").and_then(|x| x.as_str()).unwrap_or("");
    let (illustrator, _) = translate_for_region(&lookup.mappings, "illustrator_names", ill_jp, region);
    let mut skills = Vec::new();
    if let Some(arr) = cc.get("skills").and_then(|v| v.as_array()) {
        for (i, sk) in arr.iter().enumerate() {
            if let Some(sid) = sk.get("id").and_then(|x| x.as_i64()) {
                let slot = sk.get("num").and_then(|x| x.as_i64()).unwrap_or((i + 1) as i64);
                let strength = sk.get("strengthStatus").and_then(|x| x.as_i64()).unwrap_or(0);
                let priority = sk.get("priority").and_then(|x| x.as_i64()).unwrap_or(i as i64);
                if let Some(d) = build_skill_detail_with_ref(
                    sid,
                    slot,
                    strength,
                    priority,
                    Some(sk),
                    &lookup,
                    region,
                    use_cn,
                ) {
                    skills.push(d);
                }
            }
        }
    }
    skills.sort_by_key(|s| (s.slot, s.priority, s.id));

    // P1-4: Load localized comment from `wiki.commandCodes.json` (`profile[lang_code]`) before falling back to raw JP `cc.comment`!
    let wiki_cc_profile = lookup
        .wiki_ccs
        .get(&summary.collection_no)
        .and_then(|w| w.get("profile"));
    let comment_hit = is_jp
        || wiki_cc_profile
            .and_then(|p| p.get(lang_code).or_else(|| p.get("CN")).or_else(|| p.get("TW")))
            .and_then(|x| x.as_str())
            .map(|s| !s.trim().is_empty())
            .unwrap_or(false);
    let comment = wiki_cc_profile
        .and_then(|p| {
            p.get(lang_code)
                .or_else(|| p.get("CN"))
                .or_else(|| p.get("TW"))
                .or_else(|| p.get("JP"))
                .and_then(|x| x.as_str())
        })
        .filter(|s| !s.trim().is_empty())
        .or_else(|| cc.get("comment").and_then(|x| x.as_str()))
        .unwrap_or("")
        .to_string();

    let mut untranslated_fields: Vec<String> = Vec::new();
    if !is_jp {
        if !summary.name_jp.is_empty() {
            let (_, name_hit) = translate_for_region(&lookup.mappings, "cc_names", &summary.name_jp, region);
            if !name_hit {
                push_untranslated_key(&mut untranslated_fields, "cc:name".to_string());
            }
        }
        if !comment.is_empty() && !comment_hit {
            push_untranslated_key(&mut untranslated_fields, "cc:comment".to_string());
        }
        for sk in &skills {
            collect_skill_untranslated_keys("skill", sk, &mut untranslated_fields);
        }
    }

    let cc_display_name = if WIKI_LANG_OVERRIDE.with(|c| c.get()).is_some() {
        pick_display_name(
            &summary.name_cn,
            &summary.name_tw,
            &summary.name_jp,
            &summary.name_en,
            &summary.name_kr,
            current_wiki_lang(),
        )
    } else {
        pick_region_name(
            &summary.name_cn,
            &summary.name_tw,
            &summary.name_jp,
            &summary.name_en,
            &summary.name_kr,
            region,
        )
        .0
    };

    Ok(WikiCommandCodeDetail {
        id: summary.id,
        collection_no: summary.collection_no,
        name: cc_display_name,
        name_tw: summary.name_tw.clone(),
        name_jp: summary.name_jp.clone(),
        name_en: summary.name_en.clone(),
        name_kr: summary.name_kr.clone(),
        rarity: summary.rarity,
        illustrator,
        comment,
        icon: proxy_asset(summary.icon.as_deref(), use_cn),
        portrait,
        skills,
        untranslated_fields,
    })
}

// ============================================================================
// 100% Compatible `query_chaldea_catalog` Implementation
// ============================================================================

struct ClassifiedSkillTarget {
    target_mode: &'static str,
    needs_ally: bool,
    is_order_change: bool,
    choice_options: Vec<String>,
}

fn classify_skill_target(bs: &Value, lookup: &RawLookupCache) -> ClassifiedSkillTarget {
    let mut is_order_change = false;
    let mut has_transform = false;
    let mut needs_ally = false;
    let mut has_td_type_change = false;

    if let Some(funcs) = bs.get("functions").and_then(|x| x.as_array()) {
        for f in funcs {
            if let Some(fid) = f.get("funcId").and_then(|x| x.as_i64()) {
                if let Some(bf) = lookup.base_functions.get(&fid) {
                    let ft = bf.get("funcType").and_then(|x| x.as_str()).unwrap_or("");
                    let tgt = bf.get("funcTargetType").and_then(|x| x.as_str()).unwrap_or("");
                    if ft == "replaceMember" {
                        is_order_change = true;
                    }
                    if ft == "transformServant" {
                        has_transform = true;
                    }
                    if matches!(tgt, "ptOne" | "ptOneNoSub" | "ptOneOther" | "ptOneHpLowestValue" | "ptOneHpLowestRate") {
                        needs_ally = true;
                    }
                    if let Some(buffs) = bf.get("buffs").and_then(|x| x.as_array()) {
                        if buffs.iter().any(|b| b.get("type").and_then(|x| x.as_str()) == Some("tdTypeChange")) {
                            has_td_type_change = true;
                        }
                    }
                }
            }
        }
    }

    let choice_options: Vec<String> = bs
        .pointer("/script/SelectAddInfo")
        .and_then(|v| v.as_array())
        .and_then(|a| a.last())
        .and_then(|last| last.get("btn"))
        .and_then(|b| b.as_array())
        .map(|btns| {
            btns.iter()
                .filter_map(|b| b.get("name").and_then(|x| x.as_str()).map(|s| s.to_string()))
                .collect()
        })
        .unwrap_or_default();

    let target_mode = if is_order_change {
        "order_change"
    } else if choice_options.len() == 2 {
        "choice2"
    } else if choice_options.len() == 3 {
        "choice3"
    } else if has_td_type_change {
        "np_type_change"
    } else if has_transform {
        "transform"
    } else if needs_ally {
        "ally"
    } else {
        "none"
    };

    ClassifiedSkillTarget {
        target_mode,
        needs_ally,
        is_order_change,
        choice_options,
    }
}

fn pick_region_name(cn: &str, tw: &str, jp: &str, en: &str, kr: &str, region: &str) -> (String, bool) {
    match region.to_ascii_lowercase().as_str() {
        "jp" => (jp.to_string(), true),
        "na" | "en" => (!en.is_empty() && en != jp)
            .then(|| (en.to_string(), true))
            .unwrap_or_else(|| (jp.to_string(), false)),
        "tw" => (!tw.is_empty() && tw != jp)
            .then(|| (tw.to_string(), true))
            .or_else(|| (!cn.is_empty() && cn != jp).then(|| (cn.to_string(), true)))
            .unwrap_or_else(|| (jp.to_string(), false)),
        "kr" => (!kr.is_empty() && kr != jp)
            .then(|| (kr.to_string(), true))
            .unwrap_or_else(|| (jp.to_string(), false)),
        _ => (!cn.is_empty() && cn != jp)
            .then(|| (cn.to_string(), true))
            .or_else(|| (!tw.is_empty() && tw != jp).then(|| (tw.to_string(), true)))
            .unwrap_or_else(|| (jp.to_string(), false)),
    }
}

pub fn query_catalog_impl(req: CatalogQueryRequest) -> Result<Value, String> {
    let idx = ensure_index()?;
    let use_cn = load_settings().atlas_asset;

    let valid_regions = ["jp", "cn", "na", "tw", "kr"];
    if !valid_regions.contains(&req.region.as_str()) {
        return Err("invalid_query".to_string());
    }
    let facet_keys: &[&str] = match req.kind.as_str() {
        "servant" => &["rarity", "classId"],
        "craftEssence" | "commandCode" => &["rarity"],
        "item" => &["rarity", "category"],
        "mysticCode" => &[],
        "quest" => &["warId", "questType"],
        "skill" => &["skillType"],
        _ => return Err("invalid_query".to_string()),
    };

    let search = req.search.unwrap_or_default();
    if search.len() > 200 {
        return Err("invalid_query".to_string());
    }
    let offset = req.offset.unwrap_or(0);
    let limit = req.limit.unwrap_or(48);
    if limit == 0 || limit > 100 {
        return Err("invalid_query".to_string());
    }
    let filters = req.filters.unwrap_or_default();
    for k in filters.keys() {
        if !facet_keys.contains(&k.as_str()) {
            return Err("invalid_query".to_string());
        }
    }
    let selected_ids = req.ids;
    if let Some(ref ids) = selected_ids {
        if ids.len() > 100 || ids.iter().any(|&id| id <= 0) {
            return Err("invalid_query".to_string());
        }
    }
    let selected_set: Option<HashSet<i64>> = selected_ids.as_ref().map(|v| v.iter().copied().collect());
    let need_lookup = selected_set.is_some() || req.kind == "skill";
    let lookup = if need_lookup {
        Some(ensure_raw_lookup()?)
    } else {
        None
    };

    let mut rows: Vec<Map<String, Value>> = Vec::new();
    match req.kind.as_str() {
        "servant" => {
            for s in &idx.servants {
                let (name, translated) = pick_region_name(&s.name_cn, &s.name_tw, &s.name_jp, &s.name_en, &s.name_kr, &req.region);
                let mut m = Map::new();
                m.insert("id".into(), json!(s.id));
                m.insert("name".into(), json!(name));
                m.insert("originalName".into(), json!(s.name_jp));
                m.insert("translated".into(), json!(translated));
                m.insert("aliases".into(), json!(s.aliases));
                m.insert("icon".into(), json!(proxy_asset(s.icon.as_deref(), use_cn)));
                m.insert("collectionNo".into(), json!(s.collection_no));
                m.insert("rarity".into(), json!(s.rarity));
                m.insert("cost".into(), json!(s.cost));
                m.insert("classId".into(), json!(s.class_id));
                m.insert("classIcon".into(), json!(proxy_asset(s.class_icon.as_deref(), use_cn)));
                m.insert("transformId".into(), json!(0));

                if selected_set.as_ref().map(|set| set.contains(&s.id)).unwrap_or(false) {
                    if let (Ok(raw_svt), Some(lk)) = (find_raw_in_shard(&s.shard_file, s.id), lookup.as_ref()) {
                        let transform_id = raw_svt
                            .pointer("/script/transformInfo/saveTransform")
                            .and_then(|v| v.as_i64())
                            .unwrap_or(0);
                        m.insert("transformId".into(), json!(transform_id));
                        m.insert("cards".into(), json!(s.cards));

                        let asc_urls = |ptr: &str| -> Vec<String> {
                            let Some(obj) = raw_svt.pointer(ptr).and_then(|v| v.as_object()) else {
                                return Vec::new();
                            };
                            let mut out = Vec::new();
                            for k in ["1", "2", "3"] {
                                if let Some(u) = obj.get(k).and_then(|v| v.as_str()).and_then(|x| proxy_asset(Some(x), use_cn)) {
                                    out.push(u);
                                }
                            }
                            if out.is_empty() {
                                if let Some(u) = obj.values().find_map(|v| v.as_str()).and_then(|x| proxy_asset(Some(x), use_cn)) {
                                    out.push(u);
                                }
                            }
                            out
                        };
                        m.insert("statusIcons".into(), json!(asc_urls("/extraAssets/status/ascension")));
                        m.insert("commandIcons".into(), json!(asc_urls("/extraAssets/commands/ascension")));
                        let narrow = raw_svt
                            .pointer("/extraAssets/narrowFigure/ascension/1")
                            .or_else(|| {
                                raw_svt
                                    .pointer("/extraAssets/narrowFigure/ascension")
                                    .and_then(|v| v.as_object())
                                    .and_then(|o| o.values().next())
                            })
                            .and_then(|v| v.as_str())
                            .and_then(|u| proxy_asset(Some(u), use_cn));
                        m.insert("narrowFigure".into(), json!(narrow));

                        // Class boards matching this classId
                        let grand_class = lk
                            .grand_graphs
                            .iter()
                            .filter_map(|g| g.get("details").and_then(|d| d.as_array()))
                            .flatten()
                            .find(|d| d.get("baseClassId").and_then(|x| x.as_i64()) == Some(s.class_id))
                            .and_then(|d| d.get("grandClassId").and_then(|x| x.as_i64()));

                        let mut boards = Vec::new();
                        for board in &lk.class_boards {
                            let matches_cls = board
                                .get("classes")
                                .and_then(|v| v.as_array())
                                .map(|arr| {
                                    arr.iter().any(|c| {
                                        let cid = c.get("classId").and_then(|x| x.as_i64());
                                        cid == Some(s.class_id) || (grand_class.is_some() && cid == grand_class)
                                    })
                                })
                                .unwrap_or(false);
                            if !matches_cls {
                                continue;
                            }
                            let bid = board.get("id").and_then(|x| x.as_i64()).unwrap_or(0);
                            if bid <= 0 {
                                continue;
                            }
                            let bname = board.get("name").and_then(|x| x.as_str()).unwrap_or("");
                            let is_grand = bid >= 10000;
                            let squares: Vec<Value> = board
                                .get("squares")
                                .and_then(|v| v.as_array())
                                .map(|arr| {
                                    arr.iter()
                                        .filter_map(|sq| {
                                            let sq_id = sq.get("id").and_then(|x| x.as_i64())?;
                                            let tskill = sq.get("targetSkillId").and_then(|x| x.as_i64()).unwrap_or(0);
                                            if tskill <= 0 {
                                                return None;
                                            }
                                            let sq_name = lk
                                                .base_skills
                                                .get(&tskill)
                                                .and_then(|bs| bs.get("name").and_then(|x| x.as_str()))
                                                .map(|jp| translate_for_region(&lk.mappings, "skill_names", jp, &req.region).0)
                                                .unwrap_or_else(|| sq_id.to_string());
                                            let level = sq.get("upSkillLv").and_then(|x| x.as_i64()).unwrap_or(0).max(0);
                                            Some(json!({ "id": sq_id, "name": sq_name, "level": level }))
                                        })
                                        .collect()
                                })
                                .unwrap_or_default();
                            boards.push(json!({
                                "id": bid,
                                "name": bname,
                                "grand": is_grand,
                                "squares": squares,
                            }));
                        }
                        m.insert("classBoards".into(), json!(boards));
                        m.insert("allowedExtraSkills".into(), json!([]));
                        m.insert("extraPassives".into(), json!([]));

                        // Skill choices
                        let mut skill_choices = Vec::new();
                        if let Some(arr) = raw_svt.get("skills").and_then(|v| v.as_array()) {
                            for sk in arr {
                                let Some(sid) = sk.get("id").and_then(|x| x.as_i64()) else { continue };
                                let slot = sk.get("num").and_then(|x| x.as_i64()).unwrap_or(1).max(1);
                                let strength = sk.get("strengthStatus").and_then(|x| x.as_i64()).unwrap_or(0).max(0);
                                if let Some(bs) = lk.base_skills.get(&sid) {
                                    let jp = bs.get("name").and_then(|x| x.as_str()).unwrap_or("");
                                    let (sname, _) = translate_for_region(&lk.mappings, "skill_names", jp, &req.region);
                                    let raw_det = bs.get("detail").or_else(|| bs.get("unmodifiedDetail")).and_then(|x| x.as_str()).unwrap_or("");
                                    let (det, _) = translate_for_region(&lk.mappings, "skill_detail", raw_det, &req.region);
                                    let meta = classify_skill_target(bs, lk);
                                    let cd: Vec<i64> = bs
                                        .get("coolDown")
                                        .and_then(|v| v.as_array())
                                        .map(|a| a.iter().filter_map(|x| x.as_i64()).filter(|&n| n >= 0).collect())
                                        .unwrap_or_default();
                                    let mut obj = json!({
                                        "id": sid,
                                        "slot": slot,
                                        "name": sname,
                                        "strengthStatus": strength,
                                        "icon": proxy_asset(bs.get("icon").and_then(|x| x.as_str()), use_cn),
                                        "coolDown": cd,
                                        "detail": det.replace("{0}", "Lv."),
                                        "targetMode": meta.target_mode,
                                        "needsAlly": meta.needs_ally,
                                    });
                                    if !meta.choice_options.is_empty() {
                                        obj.as_object_mut().unwrap().insert("choiceOptions".into(), json!(meta.choice_options));
                                    }
                                    skill_choices.push(obj);
                                }
                            }
                        }
                        m.insert("skillChoices".into(), json!(skill_choices));

                        // NP choices
                        let mut np_choices = Vec::new();
                        if let Some(arr) = raw_svt.get("noblePhantasms").and_then(|v| v.as_array()) {
                            for np_ref in arr {
                                let Some(np_id) = np_ref.get("id").and_then(|x| x.as_i64()) else { continue };
                                let slot = np_ref.get("npNum").and_then(|x| x.as_i64()).unwrap_or(1).max(1);
                                let strength = np_ref.get("strengthStatus").and_then(|x| x.as_i64()).unwrap_or(0).max(0);
                                if let Some(td) = lk.base_tds.get(&np_id) {
                                    let jp = td.get("name").and_then(|x| x.as_str()).unwrap_or("");
                                    let (nname, _) = translate_for_region(&lk.mappings, "td_names", jp, &req.region);
                                    let card = td
                                        .get("card")
                                        .and_then(|c| c.as_i64().or_else(|| c.as_str().and_then(|s| s.parse().ok())))
                                        .unwrap_or(2)
                                        .max(0);
                                    let ruby = td.get("ruby").and_then(|x| x.as_str()).unwrap_or("");
                                    let np_type = td.get("type").and_then(|x| x.as_str()).unwrap_or("");
                                    np_choices.push(json!({
                                        "id": np_id,
                                        "slot": slot,
                                        "name": nname,
                                        "strengthStatus": strength,
                                        "card": card,
                                        "ruby": ruby,
                                        "npType": np_type,
                                    }));
                                }
                            }
                        }
                        m.insert("npChoices".into(), json!(np_choices));
                    }
                }
                rows.push(m);
            }
        }
        "craftEssence" => {
            for c in &idx.craft_essences {
                let (name, translated) = pick_region_name(&c.name_cn, &c.name_tw, &c.name_jp, &c.name_en, &c.name_kr, &req.region);
                let mut m = Map::new();
                m.insert("id".into(), json!(c.id));
                m.insert("name".into(), json!(name));
                m.insert("originalName".into(), json!(c.name_jp));
                m.insert("translated".into(), json!(translated));
                m.insert("aliases".into(), json!(c.aliases));
                m.insert("icon".into(), json!(proxy_asset(c.icon.as_deref(), use_cn)));
                m.insert("collectionNo".into(), json!(c.collection_no));
                m.insert("rarity".into(), json!(c.rarity));
                m.insert("cost".into(), json!(c.cost));
                if selected_set.as_ref().map(|set| set.contains(&c.id)).unwrap_or(false) {
                    m.insert("equipFace".into(), json!(proxy_asset(c.equip_face.as_deref(), use_cn)));
                }
                rows.push(m);
            }
        }
        "commandCode" => {
            for c in &idx.command_codes {
                let (name, translated) = pick_region_name(&c.name_cn, &c.name_tw, &c.name_jp, &c.name_en, &c.name_kr, &req.region);
                let mut m = Map::new();
                m.insert("id".into(), json!(c.id));
                m.insert("name".into(), json!(name));
                m.insert("originalName".into(), json!(c.name_jp));
                m.insert("translated".into(), json!(translated));
                m.insert("aliases".into(), json!(c.aliases));
                m.insert("icon".into(), json!(proxy_asset(c.icon.as_deref(), use_cn)));
                m.insert("collectionNo".into(), json!(c.collection_no));
                m.insert("rarity".into(), json!(c.rarity));
                rows.push(m);
            }
        }
        "item" => {
            for it in &idx.items {
                let (name, translated) = pick_region_name(&it.name_cn, &it.name_tw, &it.name_jp, &it.name_en, &it.name_kr, &req.region);
                let mut m = Map::new();
                m.insert("id".into(), json!(it.id));
                m.insert("name".into(), json!(name));
                m.insert("originalName".into(), json!(it.name_jp));
                m.insert("translated".into(), json!(translated));
                m.insert("aliases".into(), json!(it.aliases));
                m.insert("icon".into(), json!(proxy_asset(it.icon.as_deref(), use_cn)));
                m.insert("rarity".into(), json!(it.rarity));
                m.insert("category".into(), json!(it.category));
                rows.push(m);
            }
        }
        "mysticCode" => {
            for mc in &idx.mystic_codes {
                let (name, translated) = pick_region_name(&mc.name_cn, &mc.name_tw, &mc.name_jp, &mc.name_en, &mc.name_kr, &req.region);
                let mut m = Map::new();
                m.insert("id".into(), json!(mc.id));
                m.insert("name".into(), json!(name));
                m.insert("originalName".into(), json!(mc.name_jp));
                m.insert("translated".into(), json!(translated));
                m.insert("aliases".into(), json!(mc.aliases));
                m.insert("icon".into(), json!(proxy_asset(mc.icon.as_deref(), use_cn)));
                if selected_set.as_ref().map(|set| set.contains(&mc.id)).unwrap_or(false) {
                    if let (Ok(raw_mc), Some(lk)) = (find_raw_in_shard("mysticCodes.json", mc.id), lookup.as_ref()) {
                        let mf_male = proxy_asset(raw_mc.pointer("/extraAssets/masterFace/male").and_then(|x| x.as_str()), use_cn);
                        let mf_female = proxy_asset(raw_mc.pointer("/extraAssets/masterFace/female").and_then(|x| x.as_str()), use_cn);
                        let fig_male = proxy_asset(raw_mc.pointer("/extraAssets/masterFigure/male").and_then(|x| x.as_str()), use_cn);
                        m.insert("masterFace".into(), json!(mf_male.clone().or_else(|| mf_female.clone())));
                        m.insert("masterFaceMale".into(), json!(mf_male));
                        m.insert("masterFaceFemale".into(), json!(mf_female));
                        m.insert("masterFigure".into(), json!(fig_male));
                        let mut skills = Vec::new();
                        if let Some(arr) = raw_mc.get("skills").and_then(|x| x.as_array()) {
                            for (i, sk) in arr.iter().enumerate() {
                                let Some(sid) = sk.get("id").and_then(|x| x.as_i64()) else { continue };
                                if let Some(bs) = lk.base_skills.get(&sid) {
                                    let jp = bs.get("name").and_then(|x| x.as_str()).unwrap_or("");
                                    let (sname, _) = translate_for_region(&lk.mappings, "skill_names", jp, &req.region);
                                    let raw_det = bs.get("detail").or_else(|| bs.get("unmodifiedDetail")).and_then(|x| x.as_str()).unwrap_or("");
                                    let (det, _) = translate_for_region(&lk.mappings, "skill_detail", raw_det, &req.region);
                                    let meta = classify_skill_target(bs, lk);
                                    let cd: Vec<i64> = bs
                                        .get("coolDown")
                                        .and_then(|v| v.as_array())
                                        .map(|a| a.iter().filter_map(|x| x.as_i64()).filter(|&n| n >= 0).collect())
                                        .unwrap_or_default();
                                    skills.push(json!({
                                        "slot": (i + 1) as i64,
                                        "id": sid,
                                        "name": sname,
                                        "icon": proxy_asset(bs.get("icon").and_then(|x| x.as_str()), use_cn),
                                        "coolDown": cd,
                                        "detail": det.replace("{0}", "Lv."),
                                        "targetMode": meta.target_mode,
                                        "needsAlly": meta.needs_ally,
                                        "isOrderChange": meta.is_order_change,
                                    }));
                                }
                            }
                        }
                        m.insert("skills".into(), json!(skills));
                    }
                }
                rows.push(m);
            }
        }
        "quest" => {
            let loaded_quests: Vec<WikiQuestSummary> = if !idx.quests.is_empty() {
                idx.quests.clone()
            } else {
                chaldea_root_dir()
                    .ok()
                    .and_then(|r| fs::read(r.join("quests.v1.json")).ok())
                    .and_then(|b| serde_json::from_slice::<Vec<WikiQuestSummary>>(&b).ok())
                    .unwrap_or_default()
            };
            for q in &loaded_quests {
                let (name, translated) = pick_region_name(&q.name_cn, &q.name_tw, &q.name_jp, &q.name_en, &q.name_kr, &req.region);
                let mut m = Map::new();
                m.insert("id".into(), json!(q.id));
                m.insert("name".into(), json!(name));
                m.insert("originalName".into(), json!(q.name_jp));
                m.insert("translated".into(), json!(translated));
                m.insert("aliases".into(), json!([q.name_cn, q.name_en]));
                m.insert("icon".into(), json!(proxy_asset(q.icon.as_deref(), use_cn)));
                m.insert("warId".into(), json!(q.war_id));
                m.insert("questType".into(), json!(q.quest_type));
                m.insert("phases".into(), json!(q.phases));
                m.insert("phasesWithEnemies".into(), json!(q.phases_with_enemies));
                rows.push(m);
            }
        }
        "skill" => {
            if let Some(lk) = lookup.as_ref() {
                for (&sid, bs) in &lk.base_skills {
                    if sid <= 0 {
                        continue;
                    }
                    let jp = bs.get("name").and_then(|x| x.as_str()).unwrap_or("");
                    let (name, translated) = translate_for_region(&lk.mappings, "skill_names", jp, &req.region);
                    let aliases = all_translations(&lk.mappings, "skill_names", jp);
                    let stype = bs.get("type").and_then(|x| x.as_str()).unwrap_or("active");
                    let max_lv = bs.get("coolDown").and_then(|v| v.as_array()).map(|a| a.len() as i64).unwrap_or(10);
                    let mut m = Map::new();
                    m.insert("id".into(), json!(sid));
                    m.insert("name".into(), json!(name));
                    m.insert("originalName".into(), json!(jp));
                    m.insert("translated".into(), json!(translated));
                    m.insert("aliases".into(), json!(aliases));
                    m.insert("icon".into(), json!(proxy_asset(bs.get("icon").and_then(|x| x.as_str()), use_cn)));
                    m.insert("maxLevel".into(), json!(max_lv));
                    m.insert("skillType".into(), json!(stype));
                    rows.push(m);
                }
            }
        }
        _ => return Err("invalid_query".to_string()),
    }

    rows.sort_by_key(|r| r.get("id").and_then(|x| x.as_i64()).unwrap_or(0));

    // Facets across full set
    let mut facets = Map::new();
    for &fk in facet_keys {
        let mut int_vals: Vec<i64> = Vec::new();
        let mut str_vals: Vec<String> = Vec::new();
        for r in &rows {
            if let Some(v) = r.get(fk) {
                if let Some(n) = v.as_i64() {
                    if !int_vals.contains(&n) {
                        int_vals.push(n);
                    }
                } else if let Some(s) = v.as_str() {
                    if !str_vals.iter().any(|x| x == s) {
                        str_vals.push(s.to_string());
                    }
                }
            }
        }
        if !int_vals.is_empty() {
            int_vals.sort();
            facets.insert(fk.to_string(), json!(int_vals));
        } else {
            str_vals.sort();
            facets.insert(fk.to_string(), json!(str_vals));
        }
    }

    let existing_ids: HashSet<i64> = rows
        .iter()
        .filter_map(|r| r.get("id").and_then(|x| x.as_i64()))
        .collect();
    let missing_ids: Vec<i64> = selected_ids
        .as_ref()
        .map(|ids| ids.iter().copied().filter(|id| !existing_ids.contains(id)).collect())
        .unwrap_or_default();

    let q_lower = search.trim().to_lowercase();
    let filtered: Vec<Value> = rows
        .into_iter()
        .filter(|row| {
            let rid = row.get("id").and_then(|x| x.as_i64()).unwrap_or(0);
            if let Some(ref set) = selected_set {
                if !set.contains(&rid) {
                    return false;
                }
            }
            for (fk, fv) in &filters {
                if row.get(fk) != Some(fv) {
                    return false;
                }
            }
            if q_lower.is_empty() {
                return true;
            }
            let matches_text = |v: Option<&Value>| -> bool {
                match v {
                    Some(Value::String(s)) => s.to_lowercase().contains(&q_lower),
                    Some(Value::Number(n)) => n.to_string().contains(&q_lower),
                    _ => false,
                }
            };
            if matches_text(row.get("id"))
                || matches_text(row.get("collectionNo"))
                || matches_text(row.get("name"))
                || matches_text(row.get("originalName"))
            {
                return true;
            }
            row.get("aliases")
                .and_then(|v| v.as_array())
                .map(|arr| arr.iter().any(|a| matches_text(Some(a))))
                .unwrap_or(false)
        })
        .map(Value::Object)
        .collect();

    let total = filtered.len();
    let entries: Vec<Value> = filtered.into_iter().skip(offset).take(limit).collect();
    let next_offset = if offset + limit < total {
        Some(offset + limit)
    } else {
        None
    };

    Ok(json!({
        "kind": req.kind,
        "region": req.region,
        "dataVersion": idx.data_version.max(1),
        "entries": entries,
        "total": total,
        "offset": offset,
        "nextOffset": next_offset,
        "facets": Value::Object(facets),
        "missingIds": missing_ids,
    }))
}

// ============================================================================
// Servant Lore (Bond Profiles & MyRoom Voices) + Per-Entity AI Translation Cache
// ============================================================================

#[derive(Clone, Debug, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct WikiLoreComment {
    pub id: i64,
    pub title: String,
    pub cond_message: String,
    pub comment: String,
}

const LORE_SCHEMA_VERSION: u32 = 3;

#[derive(Clone, Debug, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct WikiVoiceLine {
    pub key: String,
    pub name: String,
    pub subtitle: String,
    pub audio_url: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub cond_hint: Option<String>,
    #[serde(default)]
    pub svt_id: i64,
    #[serde(default)]
    pub group_type: String,
    #[serde(default)]
    pub voice_prefix: i64,
    #[serde(default)]
    pub form: Vec<i64>,
    #[serde(default)]
    pub voice_ids: Vec<String>,
    #[serde(default)]
    pub audio_assets: Vec<String>,
    #[serde(default)]
    pub delay: Vec<f64>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub subtitle_jp: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub subtitle_cn: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub jp_source: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub cn_source: Option<String>,
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub related_svt_ids: Vec<i64>,
}

#[derive(Clone, Debug, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct WikiVoiceGroup {
    pub group_type: String,
    pub label: String,
    pub lines: Vec<WikiVoiceLine>,
}

#[derive(Clone, Debug, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct WikiServantLore {
    #[serde(default)]
    pub schema_version: u32,
    pub id: i64,
    pub source_region: String,
    pub comments: Vec<WikiLoreComment>,
    pub voice_groups: Vec<WikiVoiceGroup>,
}

#[derive(Clone, Debug, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct WikiAiTranslationRecord {
    pub kind: String,
    pub id: i64,
    pub enabled: bool,
    pub model: String,
    pub updated_at: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub target_lang: Option<String>,
    pub fields: HashMap<String, String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub manual_fields: Option<HashMap<String, String>>,
}

fn clean_fgo_dialogue_text(raw: &str) -> String {
    let mut s = raw
        .replace("[r]", "\n")
        .replace("[k]", "")
        .replace("[line]", "——")
        .replace("[&", "[");
    // Collapse excessive blank lines
    while s.contains("\n\n\n") {
        s = s.replace("\n\n\n", "\n\n");
    }
    s.trim().to_string()
}

fn voice_group_label(t: &str) -> &'static str {
    let lang = current_wiki_lang();
    let (zh_cn, zh_tw, en, ja, ko) = match t {
        "home" => ("个人空间", "個人空間", "My Room", "マイルーム", "마이룸"),
        "firstGet" => ("召唤", "召喚", "Summon", "召喚", "소환"),
        "groeth" | "growth" => ("养成与灵基", "養成與靈基", "Leveling & Ascension", "育成・再臨", "육성 및 재림"),
        "event" => ("活动", "活動", "Event", "イベント", "이벤트"),
        "battle" => ("战斗", "戰鬥", "Battle", "バトル", "배틀"),
        "treasureDevice" => ("宝具", "寶具", "Noble Phantasm", "宝具", "보구"),
        _ => ("其他语音", "其他語音", "Other", "その他", "기타"),
    };
    lang.pick(zh_cn, zh_tw, en, ja, ko)
}

fn build_voice_cond_hint(
    vl: &Value,
    line_name: &str,
    svt_names: &HashMap<i64, String>,
    quest_names: &HashMap<i64, String>,
) -> Option<String> {
    let mut parts: Vec<String> = Vec::new();
    let mut push_unique = |txt: String| {
        if !txt.is_empty() && !parts.contains(&txt) {
            parts.push(txt);
        }
    };

    let lang = current_wiki_lang();
    let mut handle_cond = |c: &Value| {
        let ct = c.get("condType").and_then(|x| x.as_str()).unwrap_or("");
        let val = c
            .get("targetId")
            .and_then(|x| x.as_i64())
            .filter(|&v| v > 0)
            .or_else(|| c.get("value").and_then(|x| x.as_i64()))
            .unwrap_or(0);
        match ct {
            "svtGet" if val > 0 => {
                if let Some(nm) = svt_names.get(&val) {
                    push_unique(match lang {
                        crate::app_lang::AppLang::ZhCn => format!("持有 {nm}"),
                        crate::app_lang::AppLang::ZhTw => format!("持有 {nm}"),
                        crate::app_lang::AppLang::EnUs => format!("Own {nm}"),
                        crate::app_lang::AppLang::JaJp => format!("{nm} 所持"),
                        crate::app_lang::AppLang::KoKr => format!("{nm} 보유"),
                    });
                } else {
                    push_unique(match lang {
                        crate::app_lang::AppLang::ZhCn => format!("持有从者 #{val}"),
                        crate::app_lang::AppLang::ZhTw => format!("持有從者 #{val}"),
                        crate::app_lang::AppLang::EnUs => format!("Own Servant #{val}"),
                        crate::app_lang::AppLang::JaJp => format!("サーヴァント #{val} 所持"),
                        crate::app_lang::AppLang::KoKr => format!("서번트 #{val} 보유"),
                    });
                }
            }
            "svtGroup" => {
                let mut names: Vec<String> = Vec::new();
                if let Some(arr) = c.get("valueList").and_then(|x| x.as_array()) {
                    for x in arr {
                        if let Some(sid) = x.as_i64() {
                            if let Some(nm) = svt_names.get(&sid) {
                                if !names.contains(nm) {
                                    names.push(nm.clone());
                                }
                            }
                        }
                    }
                }
                if !names.is_empty() {
                    if names.len() <= 4 {
                        let joined = names.join(" / ");
                        push_unique(match lang {
                            crate::app_lang::AppLang::ZhCn => format!("持有 {joined}"),
                            crate::app_lang::AppLang::ZhTw => format!("持有 {joined}"),
                            crate::app_lang::AppLang::EnUs => format!("Own {joined}"),
                            crate::app_lang::AppLang::JaJp => format!("{joined} 所持"),
                            crate::app_lang::AppLang::KoKr => format!("{joined} 보유"),
                        });
                    } else {
                        let head = names[..3].join(" / ");
                        let count = names.len();
                        push_unique(match lang {
                            crate::app_lang::AppLang::ZhCn => format!("持有 {head} 等{count}骑"),
                            crate::app_lang::AppLang::ZhTw => format!("持有 {head} 等{count}騎"),
                            crate::app_lang::AppLang::EnUs => format!("Own {head} & {count} total"),
                            crate::app_lang::AppLang::JaJp => format!("{head} ほか計{count}騎所持"),
                            crate::app_lang::AppLang::KoKr => format!("{head} 외 {count}기 보유"),
                        });
                    }
                }
            }
            "friendship" if val > 0 => {
                if !line_name.contains("羁绊")
                    && !line_name.contains("牵绊")
                    && !line_name.contains("絆")
                    && !line_name.contains("Bond")
                    && !line_name.contains("인연")
                {
                    push_unique(match lang {
                        crate::app_lang::AppLang::ZhCn => format!("羁绊 Lv.{val}"),
                        crate::app_lang::AppLang::ZhTw => format!("羈絆 Lv.{val}"),
                        crate::app_lang::AppLang::EnUs => format!("Bond Lv.{val}"),
                        crate::app_lang::AppLang::JaJp => format!("絆 Lv.{val}"),
                        crate::app_lang::AppLang::KoKr => format!("인연 Lv.{val}"),
                    });
                }
            }
            "limitCount" if val > 0 => {
                if !line_name.contains("再临")
                    && !line_name.contains("再臨")
                    && !line_name.contains("Ascension")
                    && !line_name.contains("재림")
                {
                    push_unique(match lang {
                        crate::app_lang::AppLang::ZhCn => format!("灵基再临 {val}"),
                        crate::app_lang::AppLang::ZhTw => format!("靈基再臨 {val}"),
                        crate::app_lang::AppLang::EnUs => format!("Ascension {val}"),
                        crate::app_lang::AppLang::JaJp => format!("霊基再臨 {val}"),
                        crate::app_lang::AppLang::KoKr => format!("영기재림 {val}"),
                    });
                }
            }
            "costume" => {
                if !line_name.contains("灵衣")
                    && !line_name.contains("霊衣")
                    && !line_name.contains("Costume")
                    && !line_name.contains("영의")
                {
                    push_unique(
                        lang.pick("灵衣开放", "靈衣開放", "Costume Unlocked", "霊衣開放", "영의 개방")
                            .to_string(),
                    );
                }
            }
            "questClear" => {
                if let Some(qname) = quest_names.get(&val).filter(|s| !s.is_empty()) {
                    push_unique(match lang {
                        crate::app_lang::AppLang::ZhCn => format!("通关「{qname}」"),
                        crate::app_lang::AppLang::ZhTw => format!("通關「{qname}」"),
                        crate::app_lang::AppLang::EnUs => format!("Clear \"{qname}\""),
                        crate::app_lang::AppLang::JaJp => format!("「{qname}」クリア"),
                        crate::app_lang::AppLang::KoKr => format!("「{qname}」 클리어"),
                    });
                } else {
                    push_unique(
                        lang.pick(
                            "通关特定关卡",
                            "通關特定關卡",
                            "Clear Specific Quest",
                            "特定クエストクリア",
                            "특정 퀘스트 클리어",
                        )
                        .to_string(),
                    );
                }
            }
            "questNotClear" | "notQuestClear" => {
                if let Some(qname) = quest_names.get(&val).filter(|s| !s.is_empty()) {
                    push_unique(match lang {
                        crate::app_lang::AppLang::ZhCn => format!("未通关「{qname}」"),
                        crate::app_lang::AppLang::ZhTw => format!("未通關「{qname}」"),
                        crate::app_lang::AppLang::EnUs => format!("Before clearing \"{qname}\""),
                        crate::app_lang::AppLang::JaJp => format!("「{qname}」未クリア"),
                        crate::app_lang::AppLang::KoKr => format!("「{qname}」 미클리어"),
                    });
                } else {
                    push_unique(
                        lang.pick(
                            "未通关特定关卡",
                            "未通關特定關卡",
                            "Before Specific Quest",
                            "特定クエスト未クリア",
                            "특정 퀘스트 미클리어",
                        )
                        .to_string(),
                    );
                }
            }
            "eventNoend" => push_unique(
                lang.pick("活动期间", "活動期間", "During Event", "イベント開催中", "이벤트 기간")
                    .to_string(),
            ),
            "eventEnd" => push_unique(
                lang.pick("活动结束后", "活動結束後", "After Event", "イベント終了後", "이벤트 종료 후")
                    .to_string(),
            ),
            "birthDay" => {
                if !line_name.contains("生日")
                    && !line_name.contains("誕生日")
                    && !line_name.contains("Birthday")
                    && !line_name.contains("생일")
                {
                    push_unique(
                        lang.pick("生日限定", "生日限定", "Birthday Only", "誕生日限定", "생일 한정")
                            .to_string(),
                    );
                }
            }
            _ => {}
        }
    };

    if let Some(arr) = vl.get("conds").and_then(|x| x.as_array()) {
        for c in arr {
            handle_cond(c);
        }
    }
    if let Some(arr) = vl.get("playConds").and_then(|x| x.as_array()) {
        for c in arr {
            handle_cond(c);
        }
    }

    if parts.is_empty() {
        None
    } else {
        Some(parts.join(" · "))
    }
}

#[derive(Clone, Debug, PartialEq, Eq, Hash)]
struct VoiceExactIdentity {
    svt_id: i64,
    group_type: String,
    voice_prefix: i64,
    form: Vec<i64>,
    voice_ids: Vec<String>,
}

#[derive(Clone, Debug, PartialEq, Eq, Hash)]
struct VoiceNoFormIdentity {
    svt_id: i64,
    group_type: String,
    voice_prefix: i64,
    voice_ids: Vec<String>,
}

#[derive(Clone, Debug)]
struct IndexedVoiceRegionEntry {
    subtitle: String,
    audio_assets: Vec<String>,
    delay: Vec<f64>,
}

fn extract_voice_subtitle_from_json(vl: &Value) -> String {
    let sub_raw = vl
        .get("subtitle")
        .and_then(|x| x.as_str())
        .unwrap_or("")
        .trim();
    if !sub_raw.is_empty() {
        return clean_fgo_dialogue_text(sub_raw);
    }
    vl.get("text")
        .and_then(|x| x.as_array())
        .map(|a| {
            a.iter()
                .filter_map(|t| t.as_str())
                .map(str::trim)
                .filter(|s| !s.is_empty())
                .collect::<Vec<_>>()
                .join("")
        })
        .map(|s| clean_fgo_dialogue_text(&s))
        .unwrap_or_default()
}

fn extract_voice_ids(vl: &Value) -> Vec<String> {
    vl.get("id")
        .and_then(|x| x.as_array())
        .map(|arr| {
            arr.iter()
                .filter_map(|x| x.as_str())
                .map(|s| s.trim().to_string())
                .filter(|s| !s.is_empty())
                .collect()
        })
        .unwrap_or_default()
}

fn extract_voice_form(vl: &Value) -> Vec<i64> {
    vl.get("form")
        .and_then(|x| x.as_array())
        .map(|arr| arr.iter().filter_map(|x| x.as_i64()).collect())
        .unwrap_or_default()
}

fn extract_voice_audio_assets(vl: &Value, use_cn_atlas: bool) -> Vec<String> {
    vl.get("audioAssets")
        .and_then(|x| x.as_array())
        .map(|arr| {
            arr.iter()
                .filter_map(|x| x.as_str())
                .map(str::trim)
                .filter(|s| !s.is_empty())
                .filter_map(|u| proxy_asset(Some(u), use_cn_atlas))
                .collect()
        })
        .unwrap_or_default()
}

fn extract_voice_delay(vl: &Value) -> Vec<f64> {
    vl.get("delay")
        .and_then(|x| x.as_array())
        .map(|arr| {
            arr.iter()
                .map(|x| x.as_f64().unwrap_or(0.0).max(0.0))
                .collect()
        })
        .unwrap_or_default()
}

fn extract_related_svt_ids(vl: &Value) -> Vec<i64> {
    let mut ids = Vec::new();
    let mut push_unique = |sid: i64| {
        if sid > 0 && !ids.contains(&sid) {
            ids.push(sid);
        }
    };
    for field in ["conds", "playConds"] {
        if let Some(arr) = vl.get(field).and_then(|x| x.as_array()) {
            for c in arr {
                let ct = c.get("condType").and_then(|x| x.as_str()).unwrap_or("");
                match ct {
                    "svtGet" => {
                        let val = c
                            .get("targetId")
                            .and_then(|x| x.as_i64())
                            .filter(|&v| v > 0)
                            .or_else(|| c.get("value").and_then(|x| x.as_i64()))
                            .unwrap_or(0);
                        push_unique(val);
                    }
                    "svtGroup" => {
                        if let Some(vlist) = c.get("valueList").and_then(|x| x.as_array()) {
                            for x in vlist {
                                if let Some(sid) = x.as_i64() {
                                    push_unique(sid);
                                }
                            }
                        }
                        if let Some(vlist) = c.get("condValues").and_then(|x| x.as_array()) {
                            for x in vlist {
                                if let Some(sid) = x.as_i64() {
                                    push_unique(sid);
                                }
                            }
                        }
                    }
                    _ => {}
                }
            }
        }
    }
    ids
}

fn build_region_voice_index(
    default_svt_id: i64,
    json: &Value,
    use_cn_atlas: bool,
) -> (
    HashMap<VoiceExactIdentity, IndexedVoiceRegionEntry>,
    HashMap<VoiceNoFormIdentity, IndexedVoiceRegionEntry>,
) {
    let mut exact = HashMap::new();
    let mut no_form = HashMap::new();
    if let Some(arr) = json.pointer("/profile/voices").and_then(|v| v.as_array()) {
        for g in arr {
            let svt_id = g
                .get("svtId")
                .and_then(|x| x.as_i64())
                .unwrap_or(default_svt_id);
            let voice_prefix = g.get("voicePrefix").and_then(|x| x.as_i64()).unwrap_or(0);
            let group_type = g
                .get("type")
                .and_then(|x| x.as_str())
                .unwrap_or("other")
                .to_string();
            let Some(lines) = g.get("voiceLines").and_then(|x| x.as_array()) else {
                continue;
            };
            for vl in lines {
                let voice_ids = extract_voice_ids(vl);
                // Strictly forbid index-only cross-region matching when voice_ids is empty.
                if voice_ids.is_empty() {
                    continue;
                }
                let form = extract_voice_form(vl);
                let subtitle = extract_voice_subtitle_from_json(vl);
                let audio_assets = extract_voice_audio_assets(vl, use_cn_atlas);
                let delay = extract_voice_delay(vl);
                let entry = IndexedVoiceRegionEntry {
                    subtitle,
                    audio_assets,
                    delay,
                };
                let exact_id = VoiceExactIdentity {
                    svt_id,
                    group_type: group_type.clone(),
                    voice_prefix,
                    form: form.clone(),
                    voice_ids: voice_ids.clone(),
                };
                exact.entry(exact_id).or_insert_with(|| entry.clone());
                if form.is_empty() {
                    let nf_id = VoiceNoFormIdentity {
                        svt_id,
                        group_type: group_type.clone(),
                        voice_prefix,
                        voice_ids,
                    };
                    no_form.entry(nf_id).or_insert(entry);
                }
            }
        }
    }
    (exact, no_form)
}

fn lookup_region_entry<'a>(
    exact: &'a HashMap<VoiceExactIdentity, IndexedVoiceRegionEntry>,
    no_form: &'a HashMap<VoiceNoFormIdentity, IndexedVoiceRegionEntry>,
    svt_id: i64,
    group_type: &str,
    voice_prefix: i64,
    form: &[i64],
    voice_ids: &[String],
) -> Option<&'a IndexedVoiceRegionEntry> {
    if voice_ids.is_empty() {
        return None;
    }
    let exact_key = VoiceExactIdentity {
        svt_id,
        group_type: group_type.to_string(),
        voice_prefix,
        form: form.to_vec(),
        voice_ids: voice_ids.to_vec(),
    };
    if let Some(hit) = exact.get(&exact_key) {
        return Some(hit);
    }
    if form.is_empty() {
        return None;
    }
    // Only fall back to no-form key when the other region omitted `form` completely.
    let nf_key = VoiceNoFormIdentity {
        svt_id,
        group_type: group_type.to_string(),
        voice_prefix,
        voice_ids: voice_ids.to_vec(),
    };
    no_form.get(&nf_key)
}

fn build_stable_voice_key(
    group_type: &str,
    svt_id: i64,
    base_svt_id: i64,
    voice_prefix: i64,
    form: &[i64],
    voice_ids: &[String],
    fallback_suffix: &str,
    used_keys: &mut HashSet<String>,
) -> String {
    let id_part = if voice_ids.is_empty() {
        fallback_suffix.to_string()
    } else if voice_ids.len() == 1 {
        voice_ids[0].clone()
    } else {
        voice_ids.join("+")
    };
    let mut candidate = if svt_id == base_svt_id && voice_prefix == 0 && form.is_empty() {
        format!("{group_type}:{id_part}")
    } else {
        let form_part = if form.is_empty() {
            String::new()
        } else {
            format!(
                ":f{}",
                form.iter()
                    .map(|v| v.to_string())
                    .collect::<Vec<_>>()
                    .join(",")
            )
        };
        format!("{group_type}:s{svt_id}:p{voice_prefix}{form_part}:{id_part}")
    };
    if !used_keys.insert(candidate.clone()) {
        let mut seq = 2usize;
        loop {
            let next = format!("{candidate}#{seq}");
            if used_keys.insert(next.clone()) {
                candidate = next;
                break;
            }
            seq += 1;
        }
    }
    candidate
}

pub(crate) fn merge_atlas_lore_regions(
    id: i64,
    primary_region: &str,
    primary_json: &Value,
    cn_json: Option<&Value>,
    jp_json: Option<&Value>,
    use_cn_atlas: bool,
    svt_names: &HashMap<i64, String>,
    quest_names: &HashMap<i64, String>,
) -> WikiServantLore {
    let mut comments = Vec::new();
    if let Some(arr) = primary_json
        .pointer("/profile/comments")
        .and_then(|v| v.as_array())
    {
        for (idx, c) in arr.iter().enumerate() {
            let cid = c.get("id").and_then(|x| x.as_i64()).unwrap_or((idx + 1) as i64);
            let cond = c
                .get("condMessage")
                .and_then(|x| x.as_str())
                .unwrap_or("")
                .trim()
                .to_string();
            let text = clean_fgo_dialogue_text(
                c.get("comment").and_then(|x| x.as_str()).unwrap_or(""),
            );
            if text.is_empty() {
                continue;
            }
            let lang = current_wiki_lang();
            let title = if idx == 0 {
                lang.pick("初始资料", "初始資料", "Initial Profile", "初期プロフィール", "초기 프로필")
                    .to_string()
            } else {
                match lang {
                    crate::app_lang::AppLang::ZhCn => format!("资料 {idx}"),
                    crate::app_lang::AppLang::ZhTw => format!("資料 {idx}"),
                    crate::app_lang::AppLang::EnUs => format!("Profile {idx}"),
                    crate::app_lang::AppLang::JaJp => format!("プロフィール {idx}"),
                    crate::app_lang::AppLang::KoKr => format!("프로필 {idx}"),
                }
            };
            comments.push(WikiLoreComment {
                id: cid,
                title,
                cond_message: cond,
                comment: text,
            });
        }
    }

    let (jp_exact, jp_no_form) = jp_json
        .map(|v| build_region_voice_index(id, v, use_cn_atlas))
        .unwrap_or_default();
    let (cn_exact, cn_no_form) = cn_json
        .map(|v| build_region_voice_index(id, v, use_cn_atlas))
        .unwrap_or_default();

    let mut grouped: BTreeMap<String, Vec<WikiVoiceLine>> = BTreeMap::new();
    let mut used_keys: HashSet<String> = HashSet::new();
    let mut seen_exact: HashSet<VoiceExactIdentity> = HashSet::new();

    let mut ingest_region_voices = |region_code: &str, json: &Value, append_only_unseen: bool| {
        let Some(arr) = json.pointer("/profile/voices").and_then(|v| v.as_array()) else {
            return;
        };
        for (g_idx, g) in arr.iter().enumerate() {
            let svt_id = g.get("svtId").and_then(|x| x.as_i64()).unwrap_or(id);
            let voice_prefix = g.get("voicePrefix").and_then(|x| x.as_i64()).unwrap_or(0);
            let gtype = g
                .get("type")
                .and_then(|x| x.as_str())
                .unwrap_or("other")
                .to_string();
            let Some(lines) = g.get("voiceLines").and_then(|x| x.as_array()) else {
                continue;
            };
            let bucket = grouped.entry(gtype.clone()).or_default();
            for (l_idx, vl) in lines.iter().enumerate() {
                let voice_ids = extract_voice_ids(vl);
                let form = extract_voice_form(vl);

                let exact_id = VoiceExactIdentity {
                    svt_id,
                    group_type: gtype.clone(),
                    voice_prefix,
                    form: form.clone(),
                    voice_ids: voice_ids.clone(),
                };
                if append_only_unseen {
                    if voice_ids.is_empty() || seen_exact.contains(&exact_id) {
                        continue;
                    }
                }
                if !voice_ids.is_empty() {
                    seen_exact.insert(exact_id);
                }

                let name = vl
                    .get("overwriteName")
                    .and_then(|x| x.as_str())
                    .filter(|s| !s.trim().is_empty())
                    .or_else(|| vl.get("name").and_then(|x| x.as_str()))
                    .unwrap_or("语音")
                    .trim()
                    .to_string();

                let own_subtitle = extract_voice_subtitle_from_json(vl);
                let mut audio_assets = extract_voice_audio_assets(vl, use_cn_atlas);
                let mut delay = extract_voice_delay(vl);

                let jp_entry = lookup_region_entry(
                    &jp_exact,
                    &jp_no_form,
                    svt_id,
                    &gtype,
                    voice_prefix,
                    &form,
                    &voice_ids,
                );
                let cn_entry = lookup_region_entry(
                    &cn_exact,
                    &cn_no_form,
                    svt_id,
                    &gtype,
                    voice_prefix,
                    &form,
                    &voice_ids,
                );

                // Backfill audio assets from JP/CN exact match if primary omitted them.
                if audio_assets.is_empty() {
                    if let Some(je) = jp_entry.filter(|e| !e.audio_assets.is_empty()) {
                        audio_assets = je.audio_assets.clone();
                        if delay.is_empty() {
                            delay = je.delay.clone();
                        }
                    } else if let Some(ce) = cn_entry.filter(|e| !e.audio_assets.is_empty()) {
                        audio_assets = ce.audio_assets.clone();
                        if delay.is_empty() {
                            delay = ce.delay.clone();
                        }
                    }
                }

                let (subtitle_jp, jp_source) = if region_code == "JP" && !own_subtitle.is_empty() {
                    (Some(own_subtitle.clone()), Some("JP".to_string()))
                } else if let Some(je) = jp_entry.filter(|e| !e.subtitle.is_empty()) {
                    (Some(je.subtitle.clone()), Some("JP".to_string()))
                } else {
                    (None, None)
                };

                let (subtitle_cn, cn_source) = if region_code == "CN" && !own_subtitle.is_empty() {
                    (Some(own_subtitle.clone()), Some("CN".to_string()))
                } else if let Some(ce) = cn_entry.filter(|e| !e.subtitle.is_empty()) {
                    (Some(ce.subtitle.clone()), Some("CN".to_string()))
                } else {
                    (None, None)
                };

                let display_subtitle = subtitle_cn
                    .clone()
                    .or_else(|| subtitle_jp.clone())
                    .unwrap_or(own_subtitle);

                let audio_url = audio_assets.first().cloned();
                if display_subtitle.is_empty() && audio_assets.is_empty() {
                    continue;
                }

                let fallback_suffix = format!("{g_idx}_{l_idx}");
                let key = build_stable_voice_key(
                    &gtype,
                    svt_id,
                    id,
                    voice_prefix,
                    &form,
                    &voice_ids,
                    &fallback_suffix,
                    &mut used_keys,
                );
                let cond_hint = build_voice_cond_hint(vl, &name, svt_names, quest_names);
                let related_svt_ids = extract_related_svt_ids(vl);

                bucket.push(WikiVoiceLine {
                    key,
                    name,
                    subtitle: display_subtitle,
                    audio_url,
                    cond_hint,
                    svt_id,
                    group_type: gtype.clone(),
                    voice_prefix,
                    form,
                    voice_ids,
                    audio_assets,
                    delay,
                    subtitle_jp,
                    subtitle_cn,
                    jp_source,
                    cn_source,
                    related_svt_ids,
                });
            }
        }
    };

    ingest_region_voices(primary_region, primary_json, false);
    if primary_region != "JP" {
        if let Some(jp) = jp_json {
            ingest_region_voices("JP", jp, true);
        }
    }

    let order = ["home", "firstGet", "groeth", "growth", "event", "battle", "treasureDevice"];
    let mut voice_groups = Vec::new();
    for k in order {
        if let Some(lines) = grouped.remove(k) {
            if !lines.is_empty() {
                voice_groups.push(WikiVoiceGroup {
                    group_type: k.to_string(),
                    label: voice_group_label(k).to_string(),
                    lines,
                });
            }
        }
    }
    for (k, lines) in grouped {
        if !lines.is_empty() {
            let label = voice_group_label(&k).to_string();
            voice_groups.push(WikiVoiceGroup {
                group_type: k,
                label,
                lines,
            });
        }
    }

    WikiServantLore {
        schema_version: LORE_SCHEMA_VERSION,
        id,
        source_region: primary_region.to_string(),
        comments,
        voice_groups,
    }
}

async fn fetch_atlas_region_lore(
    client: &reqwest::Client,
    region: &str,
    id: i64,
    use_cn_api: bool,
) -> Option<Value> {
    let hosts: Vec<&str> = if use_cn_api {
        vec![ATLAS_API_CN, ATLAS_API_GLOBAL]
    } else {
        vec![ATLAS_API_GLOBAL]
    };
    for host in hosts {
        let url = format!("{host}/nice/{region}/servant/{id}?lore=true");
        if let Ok(bytes) = fetch_bytes_gzip(client, &url).await {
            if let Ok(val) = serde_json::from_slice::<Value>(&bytes) {
                let has_comments = val
                    .pointer("/profile/comments")
                    .and_then(|v| v.as_array())
                    .map(|a| !a.is_empty())
                    .unwrap_or(false);
                let has_voices = val
                    .pointer("/profile/voices")
                    .and_then(|v| v.as_array())
                    .map(|a| !a.is_empty())
                    .unwrap_or(false);
                if has_comments || has_voices {
                    return Some(val);
                }
            }
        }
    }
    None
}

fn normalize_atlas_lore_region(region: Option<&str>) -> &'static str {
    match region.map(|s| s.trim().to_ascii_lowercase()).as_deref() {
        Some("jp") | Some("ja") | Some("ja-jp") => "JP",
        Some("na") | Some("en") | Some("en-us") => "NA",
        Some("tw") | Some("zh-tw") => "TW",
        Some("kr") | Some("ko") | Some("ko-kr") => "KR",
        _ => "CN",
    }
}

pub async fn get_servant_lore_impl(
    id: i64,
    force_refresh: bool,
    region: Option<&str>,
    lang: Option<&str>,
) -> Result<WikiServantLore, String> {
    let req_region = normalize_atlas_lore_region(region);
    let active_lang = resolve_request_wiki_lang(lang);
    let root = chaldea_root_dir()?;
    let lore_dir = root.join("lore-cache");
    fs::create_dir_all(&lore_dir).map_err(|e| e.to_string())?;
    let cache_path = lore_dir.join(format!(
        "svt_{id}_{}_{}.json",
        req_region.to_ascii_lowercase(),
        active_lang.code().to_ascii_lowercase()
    ));
    let settings = load_settings();

    if !force_refresh && cache_path.exists() {
        if let Ok(raw) = fs::read(&cache_path) {
            if let Ok(mut cached) = serde_json::from_slice::<WikiServantLore>(&raw) {
                if cached.schema_version >= LORE_SCHEMA_VERSION {
                    for g in &mut cached.voice_groups {
                        for l in &mut g.lines {
                            l.audio_assets = l
                                .audio_assets
                                .iter()
                                .filter_map(|u| proxy_asset(Some(u.as_str()), settings.atlas_asset))
                                .collect();
                            l.audio_url = l
                                .audio_assets
                                .first()
                                .cloned()
                                .or_else(|| proxy_asset(l.audio_url.as_deref(), settings.atlas_asset));
                        }
                    }
                    return Ok(cached);
                }
            }
        }
    }

    let client = build_http_client()?;

    // Query requested region + JP fallback concurrently so subtitles align cleanly across regions.
    let (req_val, jp_val) = if req_region == "JP" {
        let jp = fetch_atlas_region_lore(&client, "JP", id, settings.atlas_api).await;
        (None, jp)
    } else {
        tokio::join!(
            fetch_atlas_region_lore(&client, req_region, id, settings.atlas_api),
            fetch_atlas_region_lore(&client, "JP", id, settings.atlas_api),
        )
    };

    let (source_region, primary_val) = match (&req_val, &jp_val) {
        (Some(rv), _) => (req_region, rv),
        (None, Some(jp)) => ("JP", jp),
        (None, None) => {
            return Err(active_lang
                .pick(
                    "无法获取牵绊资料与语音数据，请检查网络连接",
                    "無法取得羈絆資料與語音資料，請檢查網路連線",
                    "Unable to fetch servant profile and voice data. Please check your network connection.",
                    "プロフィール・ボイスデータを取得できませんでした。ネットワーク接続を確認してください。",
                    "서번트 프로필 및 보이스 데이터를 가져올 수 없습니다. 네트워크 연결을 확인하세요.",
                )
                .to_string());
        }
    };

    let mut svt_names: HashMap<i64, String> = HashMap::new();
    let mut quest_names: HashMap<i64, String> = HashMap::new();
    if let Ok(idx) = ensure_index() {
        for s in &idx.servants {
            let label = pick_display_name(&s.name_cn, &s.name_tw, &s.name_jp, &s.name_en, &s.name_kr, active_lang);
            svt_names.insert(s.id, label);
        }
        for q in &idx.quests {
            let qlabel = pick_display_name(&q.name_cn, &q.name_tw, &q.name_jp, &q.name_en, &q.name_kr, active_lang);
            if !qlabel.is_empty() {
                quest_names.insert(q.id, qlabel);
            }
        }
    }
    let lore = with_wiki_lang(active_lang, || {
        merge_atlas_lore_regions(
            id,
            source_region,
            primary_val,
            req_val.as_ref(),
            jp_val.as_ref(),
            settings.atlas_asset,
            &svt_names,
            &quest_names,
        )
    });
    if let Ok(bytes) = serde_json::to_vec(&lore) {
        let _ = fs::write(&cache_path, &bytes);
    }
    Ok(lore)
}

/// Collect concise Japanese entity names from local Chaldea data for Whisper `initial_prompt`.
/// Strictly limited to servant JP name, Noble Phantasm JP name/reading, skill JP names, and
/// related servant JP names. Never includes full voice subtitles or reference answers.
pub(crate) fn collect_servant_prompt_terms(
    svt_id: i64,
    group_type: &str,
    related_svt_ids: &[i64],
) -> Vec<String> {
    let mut terms: Vec<String> = Vec::new();
    let mut push_clean = |raw: &str| {
        let cleaned = raw.trim().replace(['\r', '\n'], " ");
        if cleaned.is_empty() || cleaned.chars().count() > 36 {
            return;
        }
        if !terms.contains(&cleaned) {
            terms.push(cleaned);
        }
    };

    if let Ok(idx) = ensure_index() {
        if let Some(svt) = idx.servants.iter().find(|s| s.id == svt_id) {
            push_clean(&svt.name_jp);
        }
        for &rel_id in related_svt_ids.iter().take(4) {
            if let Some(rel) = idx.servants.iter().find(|s| s.id == rel_id) {
                push_clean(&rel.name_jp);
            }
        }
    }

    if let Ok(detail) = get_servant_detail_impl(svt_id, "JP") {
        push_clean(&detail.name_jp);
        let include_np = matches!(group_type, "treasureDevice" | "battle" | "home" | "firstGet" | "");
        let include_skills = matches!(group_type, "battle" | "treasureDevice" | "growth" | "groeth");
        if include_np {
            for np in detail.noble_phantasms.iter().take(2) {
                push_clean(&np.original_name);
                if !np.ruby.is_empty() && np.ruby != np.original_name {
                    push_clean(&np.ruby);
                }
            }
        }
        if include_skills {
            for sk in detail.active_skills.iter().take(3) {
                push_clean(&sk.original_name);
            }
        }
    }

    terms.truncate(12);
    terms
}

fn sanitize_translation_kind(kind: &str) -> Result<&'static str, String> {
    match kind {
        "servant" => Ok("servant"),
        "craftEssence" => Ok("craftEssence"),
        "commandCode" => Ok("commandCode"),
        "mysticCode" => Ok("mysticCode"),
        "item" => Ok("item"),
        _ => Err("invalid_translation_kind".to_string()),
    }
}

pub fn ai_translations_dir_for_root(data_root: &Path) -> PathBuf {
    data_root.join("chaldea-data").join("ai-translations")
}

fn ai_translation_path_for_root(data_root: &Path, kind: &str, id: i64) -> Result<PathBuf, String> {
    let k = sanitize_translation_kind(kind)?;
    let dir = ai_translations_dir_for_root(data_root);
    fs::create_dir_all(&dir).map_err(|e| e.to_string())?;
    Ok(dir.join(format!("{k}_{id}.json")))
}

pub fn get_ai_translation_from_root(
    data_root: &Path,
    kind: &str,
    id: i64,
) -> Result<Option<WikiAiTranslationRecord>, String> {
    let k = sanitize_translation_kind(kind)?;
    let path = ai_translations_dir_for_root(data_root).join(format!("{k}_{id}.json"));
    if !path.exists() {
        return Ok(None);
    }
    let raw = fs::read(&path).map_err(|e| e.to_string())?;
    let rec = serde_json::from_slice::<WikiAiTranslationRecord>(&raw).map_err(|e| e.to_string())?;
    Ok(Some(rec))
}

pub fn save_ai_translation_to_root(
    data_root: &Path,
    record: WikiAiTranslationRecord,
) -> Result<WikiAiTranslationRecord, String> {
    let path = ai_translation_path_for_root(data_root, &record.kind, record.id)?;
    let tmp = path.with_extension("json.tmp");
    let bytes = serde_json::to_vec_pretty(&record).map_err(|e| e.to_string())?;
    fs::write(&tmp, &bytes).map_err(|e| e.to_string())?;
    if fs::rename(&tmp, &path).is_err() {
        fs::copy(&tmp, &path).map_err(|e| e.to_string())?;
        let _ = fs::remove_file(&tmp);
    }
    Ok(record)
}

/// Saves or clears a single manual translation revision in `chaldea-data/ai-translations/<kind>_<id>.json`
/// without overwriting existing AI `fields`.
pub fn save_manual_translation_field_in_root(
    data_root: &Path,
    kind: &str,
    id: i64,
    field_key: &str,
    text: Option<&str>,
) -> Result<Option<WikiAiTranslationRecord>, String> {
    let k = sanitize_translation_kind(kind)?;
    let existing = get_ai_translation_from_root(data_root, k, id)?;
    let now = chrono::Utc::now().to_rfc3339();
    match text.map(str::trim).filter(|s| !s.is_empty()) {
        Some(clean_text) => {
            let mut rec = existing.unwrap_or_else(|| WikiAiTranslationRecord {
                kind: k.to_string(),
                id,
                enabled: true,
                model: "manual".to_string(),
                updated_at: now.clone(),
                target_lang: Some("zh-CN".to_string()),
                fields: HashMap::new(),
                manual_fields: Some(HashMap::new()),
            });
            let map = rec.manual_fields.get_or_insert_with(HashMap::new);
            map.insert(field_key.to_string(), clean_text.to_string());
            rec.updated_at = now;
            let saved = save_ai_translation_to_root(data_root, rec)?;
            Ok(Some(saved))
        }
        None => {
            let Some(mut rec) = existing else {
                return Ok(None);
            };
            if let Some(map) = rec.manual_fields.as_mut() {
                map.remove(field_key);
                if map.is_empty() {
                    rec.manual_fields = None;
                }
            }
            rec.updated_at = now;
            if rec.fields.is_empty() && rec.manual_fields.is_none() {
                let path = ai_translations_dir_for_root(data_root).join(format!("{k}_{id}.json"));
                if path.exists() {
                    let _ = fs::remove_file(&path);
                }
                return Ok(None);
            }
            let saved = save_ai_translation_to_root(data_root, rec)?;
            Ok(Some(saved))
        }
    }
}

/// Read-only helper collecting all manual translation revisions (`manualFields`) across all entities
/// under `<data_root>/chaldea-data/ai-translations/` for WebDAV personal revision sync.
pub fn list_all_manual_translation_fields_from_root(
    data_root: &Path,
) -> Result<BTreeMap<String, BTreeMap<String, String>>, String> {
    let dir = ai_translations_dir_for_root(data_root);
    let mut out = BTreeMap::new();
    if !dir.is_dir() {
        return Ok(out);
    }
    let entries = fs::read_dir(&dir).map_err(|e| e.to_string())?;
    for entry in entries.flatten() {
        let path = entry.path();
        if path.extension().and_then(|s| s.to_str()) != Some("json") {
            continue;
        }
        let Ok(raw) = fs::read(&path) else {
            continue;
        };
        let Ok(rec) = serde_json::from_slice::<WikiAiTranslationRecord>(&raw) else {
            continue;
        };
        let Some(manual) = rec.manual_fields else {
            continue;
        };
        if manual.is_empty() {
            continue;
        }
        let key = format!("{}_{}", rec.kind, rec.id);
        let sorted: BTreeMap<String, String> = manual.into_iter().collect();
        out.insert(key, sorted);
    }
    Ok(out)
}

/// Read-only helper checking whether a servant currently has missing official CN localization
/// according to the loaded Chaldea index/detail. Returns `None` if Chaldea data is not loaded.
pub fn servant_missing_official_cn_if_loaded(svt_id: i64) -> Option<bool> {
    let detail = get_servant_detail_impl(svt_id, "cn").ok()?;
    Some(!detail.untranslated_fields.is_empty())
}

/// Read-only helper returning basic servant metadata if Chaldea data is loaded.
pub fn get_servant_basic_meta_if_loaded(
    svt_id: i64,
) -> Option<(i64, String, String, Option<i64>, Option<String>)> {
    let detail = get_servant_detail_impl(svt_id, "cn").ok()?;
    let data_ver = get_wiki_index_impl().ok().map(|idx| idx.data_version.to_string());
    Some((
        detail.collection_no,
        detail.name_jp,
        detail.name,
        detail.bond_ce_id,
        data_ver,
    ))
}

fn normalize_ai_translation_lang(lang: Option<&str>) -> &'static str {
    match lang.map(str::trim).filter(|s| !s.is_empty()) {
        None => "zh-CN",
        Some(raw) => crate::app_lang::AppLang::parse(raw).code(),
    }
}

fn ai_translation_path_in_dir(
    root: &Path,
    kind: &str,
    id: i64,
    lang: Option<&str>,
) -> Result<(PathBuf, &'static str), String> {
    let k = sanitize_translation_kind(kind)?;
    let resolved_lang = normalize_ai_translation_lang(lang);
    let dir = root.join("ai-translations");
    let filename = if resolved_lang == "zh-CN" {
        format!("{k}_{id}.json")
    } else {
        format!("{k}_{id}_{resolved_lang}.json")
    };
    Ok((dir.join(filename), resolved_lang))
}

fn get_ai_translation_in_dir(
    root: &Path,
    kind: &str,
    id: i64,
    lang: Option<&str>,
) -> Result<Option<WikiAiTranslationRecord>, String> {
    let (path, resolved_lang) = ai_translation_path_in_dir(root, kind, id, lang)?;
    if !path.exists() {
        return Ok(None);
    }
    let raw = fs::read(&path).map_err(|e| e.to_string())?;
    let mut rec =
        serde_json::from_slice::<WikiAiTranslationRecord>(&raw).map_err(|e| e.to_string())?;
    if rec
        .target_lang
        .as_deref()
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .is_none()
    {
        rec.target_lang = Some(resolved_lang.to_string());
    }
    Ok(Some(rec))
}

fn save_ai_translation_in_dir(
    root: &Path,
    mut record: WikiAiTranslationRecord,
    lang: Option<&str>,
) -> Result<WikiAiTranslationRecord, String> {
    let requested_lang = lang
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .or_else(|| {
            record
                .target_lang
                .as_deref()
                .map(str::trim)
                .filter(|s| !s.is_empty())
        });
    let (path, resolved_lang) =
        ai_translation_path_in_dir(root, &record.kind, record.id, requested_lang)?;
    if let Some(dir) = path.parent() {
        fs::create_dir_all(dir).map_err(|e| e.to_string())?;
    }
    // Preserve existing manual_fields if the incoming AI translation save did not specify them.
    if record.manual_fields.is_none() && path.exists() {
        if let Ok(raw) = fs::read(&path) {
            if let Ok(prev) = serde_json::from_slice::<WikiAiTranslationRecord>(&raw) {
                if prev.manual_fields.as_ref().is_some_and(|m| !m.is_empty()) {
                    record.manual_fields = prev.manual_fields;
                }
            }
        }
    }
    record.target_lang = Some(resolved_lang.to_string());
    let tmp = path.with_extension("json.tmp");
    let bytes = serde_json::to_vec_pretty(&record).map_err(|e| e.to_string())?;
    fs::write(&tmp, &bytes).map_err(|e| e.to_string())?;
    if fs::rename(&tmp, &path).is_err() {
        fs::copy(&tmp, &path).map_err(|e| e.to_string())?;
        let _ = fs::remove_file(&tmp);
    }
    Ok(record)
}

fn set_ai_translation_enabled_in_dir(
    root: &Path,
    kind: &str,
    id: i64,
    enabled: bool,
    lang: Option<&str>,
) -> Result<Option<WikiAiTranslationRecord>, String> {
    let resolved_lang = normalize_ai_translation_lang(lang);
    let Some(mut rec) = get_ai_translation_in_dir(root, kind, id, Some(resolved_lang))? else {
        return Ok(None);
    };
    rec.enabled = enabled;
    let saved = save_ai_translation_in_dir(root, rec, Some(resolved_lang))?;
    Ok(Some(saved))
}

fn delete_ai_translation_in_dir(
    root: &Path,
    kind: &str,
    id: i64,
    lang: Option<&str>,
) -> Result<bool, String> {
    let (path, _) = ai_translation_path_in_dir(root, kind, id, lang)?;
    if path.exists() {
        fs::remove_file(&path).map_err(|e| e.to_string())?;
        return Ok(true);
    }
    Ok(false)
}

pub fn get_ai_translation_impl(
    kind: &str,
    id: i64,
    lang: Option<&str>,
) -> Result<Option<WikiAiTranslationRecord>, String> {
    let root = chaldea_root_dir()?;
    get_ai_translation_in_dir(&root, kind, id, lang)
}

pub fn save_ai_translation_impl(
    record: WikiAiTranslationRecord,
    lang: Option<&str>,
) -> Result<WikiAiTranslationRecord, String> {
    let root = chaldea_root_dir()?;
    save_ai_translation_in_dir(&root, record, lang)
}

pub fn set_ai_translation_enabled_impl(
    kind: &str,
    id: i64,
    enabled: bool,
    lang: Option<&str>,
) -> Result<Option<WikiAiTranslationRecord>, String> {
    let root = chaldea_root_dir()?;
    set_ai_translation_enabled_in_dir(&root, kind, id, enabled, lang)
}

pub fn delete_ai_translation_impl(
    kind: &str,
    id: i64,
    lang: Option<&str>,
) -> Result<bool, String> {
    let root = chaldea_root_dir()?;
    delete_ai_translation_in_dir(&root, kind, id, lang)
}

// ============================================================================
// Tauri Commands
// ============================================================================

#[tauri::command]
pub fn chaldea_data_status() -> ChaldeaDataStatus {
    let st = get_status_snapshot();
    if st.phase == "checking" && !is_sync_in_progress() {
        return prewarm_from_disk(None);
    }
    st
}

#[tauri::command]
pub async fn chaldea_sync_data(
    app: AppHandle,
    force: Option<bool>,
    mirror_cn: Option<bool>,
) -> Result<ChaldeaDataStatus, String> {
    sync_data_impl(Some(app), force.unwrap_or(false), mirror_cn).await
}

#[tauri::command]
pub fn chaldea_cancel_sync() {
    cancel_sync_impl();
}

#[tauri::command]
pub fn chaldea_clear_cache(app: AppHandle) -> Result<ChaldeaDataStatus, String> {
    clear_cache_impl(Some(&app))
}

#[tauri::command]
pub fn chaldea_get_settings() -> ChaldeaSettings {
    load_settings()
}

#[tauri::command]
pub fn chaldea_save_settings(values: ChaldeaSettings) -> Result<ChaldeaSettings, String> {
    persist_settings(values)
}

#[tauri::command]
pub fn chaldea_get_wiki_index() -> Result<WikiIndexPayload, String> {
    get_wiki_index_impl()
}

#[tauri::command]
pub fn chaldea_get_servant_detail(
    id: i64,
    region: Option<String>,
    lang: Option<String>,
) -> Result<WikiServantDetail, String> {
    let resolved_lang = resolve_request_wiki_lang(lang.as_deref());
    with_wiki_lang(resolved_lang, || {
        get_servant_detail_impl(id, region.as_deref().unwrap_or("cn"))
    })
}

#[tauri::command]
pub fn chaldea_get_ce_detail(
    id: i64,
    region: Option<String>,
    lang: Option<String>,
) -> Result<WikiCeDetail, String> {
    let resolved_lang = resolve_request_wiki_lang(lang.as_deref());
    with_wiki_lang(resolved_lang, || {
        get_ce_detail_impl(id, region.as_deref().unwrap_or("cn"))
    })
}

#[tauri::command]
pub fn chaldea_get_item_detail(
    id: i64,
    region: Option<String>,
    lang: Option<String>,
) -> Result<WikiItemDetail, String> {
    let resolved_lang = resolve_request_wiki_lang(lang.as_deref());
    with_wiki_lang(resolved_lang, || {
        get_item_detail_impl(id, region.as_deref().unwrap_or("cn"))
    })
}

#[tauri::command]
pub fn chaldea_get_mystic_code_detail(
    id: i64,
    region: Option<String>,
    lang: Option<String>,
) -> Result<WikiMysticCodeDetail, String> {
    let resolved_lang = resolve_request_wiki_lang(lang.as_deref());
    with_wiki_lang(resolved_lang, || {
        get_mystic_code_detail_impl(id, region.as_deref().unwrap_or("cn"))
    })
}

pub fn get_skill_detail_impl(id: i64, region: &str) -> Result<WikiSkillDetail, String> {
    let lookup = ensure_raw_lookup()?;
    let use_cn = load_settings().atlas_asset;
    build_skill_detail(id, 0, 0, 0, &lookup, region, use_cn)
        .ok_or_else(|| format!("skill_{id}_not_found"))
}

#[tauri::command]
pub fn chaldea_get_command_code_detail(
    id: i64,
    region: Option<String>,
    lang: Option<String>,
) -> Result<WikiCommandCodeDetail, String> {
    let resolved_lang = resolve_request_wiki_lang(lang.as_deref());
    with_wiki_lang(resolved_lang, || {
        get_command_code_detail_impl(id, region.as_deref().unwrap_or("cn"))
    })
}

#[tauri::command]
pub fn chaldea_get_skill_detail(
    id: i64,
    region: Option<String>,
    lang: Option<String>,
) -> Result<WikiSkillDetail, String> {
    let resolved_lang = resolve_request_wiki_lang(lang.as_deref());
    with_wiki_lang(resolved_lang, || {
        get_skill_detail_impl(id, region.as_deref().unwrap_or("cn"))
    })
}

#[tauri::command]
pub fn chaldea_query_catalog(query: CatalogQueryRequest) -> Result<Value, String> {
    query_catalog_impl(query)
}

#[tauri::command]
pub async fn chaldea_get_servant_lore(
    id: i64,
    force_refresh: Option<bool>,
    region: Option<String>,
    lang: Option<String>,
) -> Result<WikiServantLore, String> {
    get_servant_lore_impl(
        id,
        force_refresh.unwrap_or(false),
        region.as_deref(),
        lang.as_deref(),
    )
    .await
}

#[tauri::command]
pub fn chaldea_get_ai_translation(
    kind: String,
    id: i64,
    lang: Option<String>,
) -> Result<Option<WikiAiTranslationRecord>, String> {
    get_ai_translation_impl(&kind, id, lang.as_deref())
}

#[tauri::command]
pub fn chaldea_save_ai_translation(
    record: WikiAiTranslationRecord,
    lang: Option<String>,
) -> Result<WikiAiTranslationRecord, String> {
    save_ai_translation_impl(record, lang.as_deref())
}

#[tauri::command]
pub fn chaldea_set_ai_translation_enabled(
    kind: String,
    id: i64,
    enabled: bool,
    lang: Option<String>,
) -> Result<Option<WikiAiTranslationRecord>, String> {
    set_ai_translation_enabled_impl(&kind, id, enabled, lang.as_deref())
}

pub(crate) async fn fetch_bytes_gzip_pub(client: &reqwest::Client, url: &str) -> Result<Vec<u8>, String> {
    fetch_bytes_gzip(client, url).await
}

pub(crate) fn load_merged_mapping_data_value(raw_dir: &Path) -> Value {
    let mappings = load_mappings(raw_dir);
    serde_json::to_value(mappings).unwrap_or_else(|_| Value::Object(Map::new()))
}

pub(crate) fn get_similar_quest_ids_from_const_data(const_data: &Value, quest_id: i64) -> Vec<i64> {
    let Some(remap) = const_data.get("sameQuestRemap").and_then(|v| v.as_object()) else {
        return Vec::new();
    };
    let mut groups: HashMap<i64, BTreeSet<i64>> = HashMap::new();
    for (k_str, v_val) in remap {
        let Ok(k) = k_str.parse::<i64>() else {
            continue;
        };
        let Some(v) = v_val.as_i64() else {
            continue;
        };
        if k == v {
            continue;
        }
        let entry = groups.entry(v).or_default();
        entry.insert(k);
        entry.insert(v);
    }
    let snapshot: Vec<BTreeSet<i64>> = groups.values().cloned().collect();
    for group in snapshot {
        for &id in &group {
            groups.entry(id).or_default().extend(group.iter().copied());
        }
    }
    let Some(set) = groups.get(&quest_id) else {
        return Vec::new();
    };
    if set.len() <= 1 {
        return Vec::new();
    }
    set.iter().copied().collect()
}

pub(crate) fn get_similar_quest_ids(quest_id: i64) -> Vec<i64> {
    if let Ok(lookup) = ensure_raw_lookup() {
        return get_similar_quest_ids_from_const_data(&lookup.const_data, quest_id);
    }
    if let Ok(root) = chaldea_root_dir() {
        if let Ok(cd) = read_json_file(&root.join("raw").join("constData.json")) {
            return get_similar_quest_ids_from_const_data(&cd, quest_id);
        }
    }
    Vec::new()
}

#[tauri::command]
pub fn chaldea_delete_ai_translation(
    kind: String,
    id: i64,
    lang: Option<String>,
) -> Result<bool, String> {
    delete_ai_translation_impl(&kind, id, lang.as_deref())
}

#[cfg(debug_assertions)]
fn load_raw_lookup_from_dir(raw_dir: &Path) -> RawLookupCache {
    let mut base_skills: HashMap<i64, Value> = HashMap::new();
    if let Ok(Value::Array(arr)) = read_json_file(&raw_dir.join("baseSkills.json")) {
        for v in arr {
            if let Some(id) = v.get("id").and_then(|x| x.as_i64()) {
                base_skills.insert(id, v);
            }
        }
    }
    let mut base_tds: HashMap<i64, Value> = HashMap::new();
    if let Ok(Value::Array(arr)) = read_json_file(&raw_dir.join("baseTds.json")) {
        for v in arr {
            if let Some(id) = v.get("id").and_then(|x| x.as_i64()) {
                base_tds.insert(id, v);
            }
        }
    }
    let mut base_functions: HashMap<i64, Value> = HashMap::new();
    if let Ok(Value::Array(arr)) = read_json_file(&raw_dir.join("baseFunctions.json")) {
        for v in arr {
            if let Some(id) = v.get("funcId").and_then(|x| x.as_i64()) {
                base_functions.insert(id, v);
            }
        }
    }
    let mappings = load_mappings(raw_dir);
    let const_data = read_json_file(&raw_dir.join("constData.json")).unwrap_or(Value::Null);
    let mut wiki_servants = HashMap::new();
    for (_, p) in collect_shard_files(raw_dir, "wiki.servants.") {
        if let Ok(Value::Array(arr)) = read_json_file(&p) {
            for v in arr {
                if let Some(no) = v.get("collectionNo").and_then(|x| x.as_i64()) {
                    wiki_servants.insert(no, v);
                }
            }
        }
    }
    let mut wiki_ces = HashMap::new();
    for (_, p) in collect_shard_files(raw_dir, "wiki.craftEssences.") {
        if let Ok(Value::Array(arr)) = read_json_file(&p) {
            for v in arr {
                if let Some(no) = v.get("collectionNo").and_then(|x| x.as_i64()) {
                    wiki_ces.insert(no, v);
                }
            }
        }
    }
    let wiki_ccs = load_wiki_ccs(raw_dir);
    let items_by_indiv = load_items_by_indiv(raw_dir, &mappings);
    let battle_point_names = build_battle_point_names(&base_skills, &base_tds, &base_functions, &mappings);
    let (quest_names, quest_names_untranslated, quest_opened_at) =
        load_quest_names_from_wars(raw_dir, &mappings);
    let quest_release = load_quest_release(raw_dir);
    let servants_by_id = load_servants_by_id_from_raw(raw_dir, &mappings, &const_data);
    let event_meta = load_event_meta(raw_dir, &mappings);
    let (skill_priority, td_priority) = load_region_priorities(raw_dir);
    let entity_trait_ids = collect_entity_trait_ids_from_raw(raw_dir);
    let field_trait_ids = collect_known_field_trait_ids(&mappings, &base_functions);
    RawLookupCache {
        data_version: 0,
        base_skills,
        base_tds,
        base_functions,
        mappings,
        const_data,
        class_boards: Vec::new(),
        grand_graphs: Vec::new(),
        wiki_servants,
        wiki_ces,
        wiki_ccs,
        items_by_indiv,
        battle_point_names,
        quest_names,
        quest_names_untranslated,
        quest_opened_at,
        quest_release,
        servants_by_id,
        event_meta,
        skill_priority,
        td_priority,
        entity_trait_ids,
        field_trait_ids,
    }
}

#[cfg(debug_assertions)]
pub fn audit_all_servants_in_dir(raw_dir: &Path) -> Result<String, String> {
    audit_all_entities_with_counts_in_dir(raw_dir).map(|(report, _)| report)
}

#[cfg(debug_assertions)]
pub fn audit_all_entities_with_counts_in_dir(
    raw_dir: &Path,
) -> Result<(String, BTreeMap<String, usize>), String> {
    let lookup = load_raw_lookup_from_dir(raw_dir);

    let mut servants: Vec<Value> = Vec::new();
    for (_, p) in collect_shard_files(raw_dir, "servants.") {
        if let Ok(Value::Array(arr)) = read_json_file(&p) {
            servants.extend(arr);
        }
    }
    servants.sort_by_key(|s| s.get("collectionNo").and_then(|x| x.as_i64()).unwrap_or(0));
    let svt_by_id: HashMap<i64, Value> = servants
        .iter()
        .filter_map(|s| s.get("id").and_then(|x| x.as_i64()).map(|id| (id, s.clone())))
        .collect();

    let mut ces: Vec<Value> = Vec::new();
    for (_, p) in collect_shard_files(raw_dir, "craftEssences.") {
        if let Ok(Value::Array(arr)) = read_json_file(&p) {
            ces.extend(arr);
        }
    }
    let ccs: Vec<Value> = read_json_file(&raw_dir.join("commandCodes.json"))
        .ok()
        .and_then(|v| v.as_array().cloned())
        .unwrap_or_default();
    let mcs: Vec<Value> = read_json_file(&raw_dir.join("mysticCodes.json"))
        .ok()
        .and_then(|v| v.as_array().cloned())
        .unwrap_or_default();

    let has_kana = |s: &str| {
        s.chars().any(|c| ('\u{3040}'..='\u{309F}').contains(&c) || ('\u{30A0}'..='\u{30FF}').contains(&c))
    };

    let mut issues: BTreeMap<String, Vec<String>> = BTreeMap::new();
    let mut record = |cat: &str, msg: String| {
        issues.entry(cat.to_string()).or_default().push(msg);
    };

    let version_utc = read_json_file(&raw_dir.join("version.json"))
        .ok()
        .and_then(|v| {
            let utc = v.get("utc").and_then(|x| x.as_str()).unwrap_or("unknown");
            let ts = v.get("timestamp").and_then(|x| x.as_i64()).unwrap_or(0);
            Some(format!("{utc} (ts={ts})"))
        })
        .unwrap_or_else(|| "unknown".to_string());

    let mut total_svts = 0usize;
    let mut total_skills = 0usize;
    let mut total_passives = 0usize;
    let mut total_nps = 0usize;
    let mut total_ces = 0usize;
    let mut total_ccs = 0usize;
    let mut total_mcs = 0usize;
    let mut total_rows = 0usize;
    let mut raw_func_refs = 0usize;
    let mut filtered_none = 0usize;
    let mut filtered_enemy_side = 0usize;
    let mut filtered_hidden_internal = 0usize;
    let mut missing_base_funcs = 0usize;
    let mut trigger_resolved = 0usize;
    let mut trigger_cycle = 0usize;
    let mut trigger_missing = 0usize;
    let mut trigger_truncated = 0usize;
    let mut trigger_child_rows = 0usize;

    let mut check_rows = |ctx: &str,
                          skill_val: &Value,
                          is_np: bool,
                          rows: &[SkillEffectRow],
                          record: &mut dyn FnMut(&str, String)| {
        // Count recursive trigger stats
        fn count_triggers(
            rows: &[SkillEffectRow],
            res: &mut usize,
            cyc: &mut usize,
            mis: &mut usize,
            trc: &mut usize,
            child_cnt: &mut usize,
        ) {
            for r in rows {
                if let Some(ref t) = r.trigger {
                    match t.state.as_str() {
                        "resolved" => *res += 1,
                        "cycle" => *cyc += 1,
                        "missing" => *mis += 1,
                        "truncated" => *trc += 1,
                        _ => {}
                    }
                }
                *child_cnt += r.sub_effects.len();
                count_triggers(&r.sub_effects, res, cyc, mis, trc, child_cnt);
            }
        }
        count_triggers(
            rows,
            &mut trigger_resolved,
            &mut trigger_cycle,
            &mut trigger_missing,
            &mut trigger_truncated,
            &mut trigger_child_rows,
        );
        // 1. Check emitted rows recursively
        fn inspect_row(
            ctx: &str,
            row: &SkillEffectRow,
            has_kana: &dyn Fn(&str) -> bool,
            record: &mut dyn FnMut(&str, String),
        ) {
            // Raw English camelCase funcType label
            if !row.label.is_empty() && row.label.chars().all(|c| c.is_ascii_alphabetic()) {
                record("raw_english_label", format!("{ctx} -> label={:?}", row.label));
            }
            // Cryptic BattlePoint placeholder
            if row.label.contains("战斗点数") || row.label.contains("专属计量槽") {
                record("generic_battle_point", format!("{ctx} -> label={:?}", row.label));
            }
            // Empty values
            if row.values.is_empty() || row.values.iter().any(|v| v.trim().is_empty()) {
                record("empty_values", format!("{ctx} -> label={:?} vals={:?}", row.label, row.values));
            }
            // Bogus tiny (<1%) or gigantic (>=10000%) percentage values
            for v in &row.values {
                if let Some(num_s) = v.strip_suffix('%') {
                    let clean = num_s.trim_start_matches('+').trim_start_matches('-');
                    if let Ok(n) = clean.parse::<f64>() {
                        if n > 0.0 && n < 1.0 {
                            record("tiny_pct_under_1", format!("{ctx} -> {}={v}", row.label));
                        } else if n >= 10000.0 {
                            record("huge_pct_ge_10000", format!("{ctx} -> {}={v}", row.label));
                        }
                    }
                }
                if has_kana(v) {
                    record("kana_in_value", format!("{ctx} -> {}={v}", row.label));
                }
            }
            if let Some(ref c) = row.condition {
                if has_kana(c) {
                    record("kana_in_condition", format!("{ctx} -> {} cond={c}", row.label));
                }
            }
            if has_kana(&row.label) {
                record("kana_in_label", format!("{ctx} -> label={}", row.label));
            }
            for sub in &row.sub_effects {
                inspect_row(&format!("{ctx} [sub:{}]", row.label), sub, has_kana, record);
            }
        }

        for r in rows {
            inspect_row(ctx, r, &has_kana, record);
        }

        // 2. Duplicate identical rows still remaining
        let mut seen_sigs: HashSet<String> = HashSet::new();
        for r in rows {
            if r.sub_effects.is_empty() {
                let sig = format!(
                    "{}|{}|{:?}|{:?}|{:?}|{:?}|{}",
                    r.target, r.label, r.condition, r.duration, r.rate, r.values, r.is_oc
                );
                if !seen_sigs.insert(sig) {
                    record("duplicate_row", format!("{ctx} -> {} {:?}", r.label, r.values));
                }
            }
        }

        // 3. Cross-check raw functions against emitted rows to catch ANY dropped condition/value/sub-skill!
        let Some(funcs) = skill_val.get("functions").and_then(|x| x.as_array()) else {
            return;
        };
        let all_conds: String = rows
            .iter()
            .filter_map(|r| r.condition.as_deref())
            .collect::<Vec<_>>()
            .join(" | ");
        let all_labels: String = rows.iter().map(|r| r.label.as_str()).collect::<Vec<_>>().join(" | ");
        let all_vals: String = rows
            .iter()
            .flat_map(|r| r.values.iter().map(|s| s.as_str()))
            .collect::<Vec<_>>()
            .join(" | ");
        let all_rates: String = rows
            .iter()
            .filter_map(|r| r.rate.as_deref())
            .collect::<Vec<_>>()
            .join(" | ");

        let has_avoid_instant_death_in_skill = funcs.iter().any(|f| {
            f.get("funcId")
                .and_then(|x| x.as_i64())
                .and_then(|id| lookup.base_functions.get(&id))
                .and_then(|bf| bf.pointer("/buffs/0/type"))
                .and_then(|x| x.as_str())
                == Some("avoidInstantdeath")
        });

        for f in funcs {
            raw_func_refs += 1;
            let Some(fid) = f.get("funcId").and_then(|x| x.as_i64()) else {
                missing_base_funcs += 1;
                continue;
            };
            let Some(bf) = lookup.base_functions.get(&fid) else {
                missing_base_funcs += 1;
                record("missing_base_function", format!("{ctx} fid={fid}"));
                continue;
            };
            let ft = bf.get("funcType").and_then(|x| x.as_str()).unwrap_or("");
            if ft == "none" {
                filtered_none += 1;
                continue;
            }
            // Mirror `build_skill_effects_inner` skip for internal companion helper func #1646
            if has_avoid_instant_death_in_skill
                && bf.pointer("/buffs/0/type").and_then(|x| x.as_str()) == Some("avoidState")
                && bf.get("funcPopupText").and_then(|x| x.as_str()) == Some("即死無効")
                && bf
                    .pointer("/buffs/0/tvals")
                    .and_then(|x| x.as_array())
                    .map(|arr| {
                        arr.len() == 1 && arr[0].get("id").and_then(|v| v.as_i64()) == Some(2122)
                    })
                    .unwrap_or(false)
            {
                filtered_hidden_internal += 1;
                continue;
            }
            let team = f.get("funcTargetTeam").or_else(|| bf.get("funcTargetTeam")).and_then(|x| x.as_str()).unwrap_or("");
            let raw_target = bf.get("funcTargetType").and_then(|x| x.as_str()).unwrap_or("");
            let is_enemy_target = raw_target.starts_with("enemy");
            if is_enemy_only_func(raw_target, team) {
                filtered_enemy_side += 1;
                continue;
            }
            if ft == "hastenNpturn" && matches!(raw_target, "self" | "ptOne" | "ptAll" | "ptFull" | "ptOther" | "ptOtherFull") {
                filtered_enemy_side += 1;
                continue;
            }
            let sv0 = f.pointer("/svals/0").and_then(|v| v.as_object());
            let b0 = bf.pointer("/buffs/0");
            let btype = b0.and_then(|b| b.get("type")).and_then(|x| x.as_str()).unwrap_or("");
            let popup_empty = bf.get("funcPopupText").and_then(|x| x.as_str()).map(|s| s.is_empty() || s == "なし").unwrap_or(true);
            let buff_name_empty = b0.and_then(|b| b.get("name")).and_then(|x| x.as_str()).map(|s| s.is_empty() || s == "なし").unwrap_or(true);
            let is_hidden = (sv0.and_then(|m| m.get("ShowState").and_then(|x| x.as_i64())) == Some(-1) && buff_name_empty && popup_empty)
                || (matches!(btype, "addIndividuality" | "subIndividuality") && buff_name_empty && popup_empty)
                || (ft == "subState" && popup_empty && sv0.and_then(|m| m.get("HideMiss").and_then(|x| x.as_i64())) == Some(1) && sv0.and_then(|m| m.get("HideNoEffect").and_then(|x| x.as_i64())) == Some(1));
            if is_hidden || ft == "displayBuffstring" {
                filtered_hidden_internal += 1;
                continue;
            }
            if ft == "gainStar" {
                if let Some(svals_arr) = f.get("svals").and_then(|x| x.as_array()) {
                    let s1 = resolve_sval_series(svals_arr);
                    if !s1.is_empty()
                        && s1.iter().all(|m| {
                            m.get("Value").and_then(|x| x.as_i64()) == Some(0)
                                && m.get("Value2").and_then(|x| x.as_i64()).unwrap_or(0) == 0
                        })
                    {
                        filtered_hidden_internal += 1;
                        continue;
                    }
                }
            }
            // Per-function completeness check (P1-7: don't let any unrelated ` ×` row mask dropped functions!)
            let has_svals = f.get("svals").and_then(|x| x.as_array()).is_some();
            if has_svals
                && !rows.iter().any(|r| {
                    r.func_id == fid
                        || (r.label.contains(" ×")
                            && r.func_type == ft
                            && r.target_type == raw_target)
                })
            {
                record("unemitted_func", format!("{ctx} fid={fid} ft={ft} btype={btype}"));
            }

            // Check overwriteClassRelation has explicit % in values
            if btype == "overwriteClassRelation" && !all_vals.contains('%') {
                record("missing_class_relation_pct", format!("{ctx} fid={fid} vals={all_vals}"));
            }
            if btype == "changeCommandCardType" && !all_vals.contains("变为") {
                record("missing_card_type_change_target", format!("{ctx} fid={fid} vals={all_vals}"));
            }

            // Check buff.script HP_HIGHER / HP_LOWER / DamageRelease / CheckOpponentBuffTypes
            if let Some(sc) = b0.and_then(|b| b.get("script")).and_then(|v| v.as_object()) {
                if sc.get("HP_HIGHER").and_then(|x| x.as_i64()).filter(|&v| v > 0).is_some() && !all_conds.contains("HP") {
                    record("missing_hp_higher", format!("{ctx} fid={fid}"));
                }
                if sc.get("HP_LOWER").and_then(|x| x.as_i64()).filter(|&v| v > 0).is_some() && !all_conds.contains("HP") {
                    record("missing_hp_lower", format!("{ctx} fid={fid}"));
                }
                if sc.get("DamageRelease").and_then(|x| x.as_i64()) == Some(1) && !all_conds.contains("受击解除") {
                    record("missing_damage_release", format!("{ctx} fid={fid}"));
                }
                if sc.get("CheckOpponentBuffTypes").is_some() && all_conds.is_empty() {
                    record("missing_opp_buff_type", format!("{ctx} fid={fid}"));
                }
            }

            // Check svals runtime conditions
            if let Some(sv) = sv0 {
                if sv.get("StarHigher").and_then(|x| x.as_i64()).filter(|&n| n > 0).is_some() && !all_conds.contains("暴击星") {
                    record("missing_star_higher", format!("{ctx} fid={fid}"));
                }
                if sv.get("TriggeredTargetHpRateRange").is_some() && !all_conds.contains("HP") {
                    record("missing_triggered_hp_range", format!("{ctx} fid={fid}"));
                }
                if sv.get("FriendShipAbove").and_then(|x| x.as_i64()).filter(|&n| n > 0).is_some() && !all_conds.contains("羁绊") {
                    record("missing_friendship_cond", format!("{ctx} fid={fid}"));
                }
                if sv.get("RatioHPLow").and_then(|x| x.as_i64()).filter(|&v| v > 0).is_some() && !all_conds.contains("HP越低越高") {
                    record("missing_ratio_hp_low", format!("{ctx} fid={fid}"));
                }
                if let Some(r) = sv.get("Rate").and_then(|x| x.as_i64()) {
                    if r > 0 && r < 1000 && !matches!(ft, "instantDeath" | "forceInstantDeath") {
                        let has_rate_metric = rows.iter().any(|row| row.metrics.iter().any(|m| m.key == "Rate"));
                        if all_rates.is_empty() && !has_rate_metric && !all_labels.contains("概率") && !all_vals.contains("概率") {
                            record("missing_rate_lt_100", format!("{ctx} fid={fid} ft={ft} rate={r}"));
                        }
                    }
                }
                if let Some(ur) = sv.get("UseRate").and_then(|x| x.as_i64()) {
                    if ur > 0 {
                        let has_ur = rows.iter().any(|row| {
                            row.use_rate.is_some()
                                || row.metrics.iter().any(|m| m.key == "UseRate")
                        });
                        if !has_ur {
                            record("missing_use_rate", format!("{ctx} fid={fid} ft={ft} use_rate={ur}"));
                        }
                    }
                }
                // Check triggered sub-skills expanded when sub-skill has visible effects
                if is_trigger_buff_type(btype) {
                    let sid = sv.get("SkillID").or_else(|| sv.get("Value")).and_then(|x| x.as_i64()).unwrap_or(0);
                    if sid > 1000 {
                        if let Some(sub_sk) = lookup.base_skills.get(&sid) {
                            let mut sub_ctx = TriggerContext::new(Some(sid));
                            let sub_rows = build_skill_effects_inner(sub_sk, &lookup, false, &mut sub_ctx, Some(&[1]), false);
                            if !sub_rows.is_empty() && !rows.iter().any(|r| !r.sub_effects.is_empty()) {
                                record("unexpanded_sub_skill", format!("{ctx} fid={fid} btype={btype} sub_id={sid}"));
                            }
                        }
                    }
                }
            }

            // Check player delayNpturn present (value in values/duration/metrics or Rate scaling)
            if ft == "delayNpturn" && is_enemy_target {
                let has_delay = rows.iter().any(|r| {
                    r.func_type == "delayNpturn"
                        && (r.values.iter().any(|v| v.contains('格'))
                            || r.duration.as_deref().map(|d| d.contains('格')).unwrap_or(false)
                            || r.metrics.iter().any(|m| m.key == "Value" || m.key == "Rate"))
                });
                if !has_delay {
                    record("missing_delay_np_turn", format!("{ctx} fid={fid} vals={all_vals}"));
                }
            }

            // Check NP D-class special attack emitted
            if is_np && matches!(ft, "damageNpIndividual" | "damageNpStateIndividualFix" | "damageNpIndividualSum") {
                if !rows.iter().any(|r| r.label.contains("特攻")) {
                    record("missing_np_special_atk", format!("{ctx} fid={fid} ft={ft}"));
                }
            }

            // Adversarial Check A: numeric value must not be silently dropped on numeric functions
            if let Some(sv) = sv0 {
                let raw_val = sv.get("Value").and_then(|x| x.as_i64()).unwrap_or(0);
                let is_non_numeric_buff = is_non_numeric_state_buff(btype)
                    || matches!(
                        btype,
                        "changeCommandCardType"
                            | "overwriteClassRelation"
                            | "skillRankUp"
                    )
                    || matches!(
                        ft,
                        "transformServant"
                            | "moveState"
                            | "subState"
                            | "replaceMember"
                            | "moveToLastSubmember"
                            | "cardReset"
                            | "fixCommandcard"
                            | "addFieldChangeToField"
                    );
                if raw_val != 0 && !is_non_numeric_buff && !all_vals.chars().any(|c| c.is_ascii_digit()) {
                    record("missing_numeric_value", format!("{ctx} fid={fid} ft={ft} btype={btype} raw={raw_val} vals={all_vals}"));
                }
            }

            // Adversarial Check B: functvals & funcquestTvals must surface in condition or label
            for tid in extract_trait_ids(bf.get("functvals")) {
                if matches!(tid, 3004 | 3005 | 3006 | 3007) || tid >= 90_000_000 {
                    continue;
                }
                if let Some(tname) = resolve_trait_name_cn(&lookup, tid) {
                    if !all_conds.contains(&tname) && !all_labels.contains(&tname) {
                        record("missing_functvals_cond", format!("{ctx} fid={fid} trait={tid}({tname})"));
                    }
                }
            }
            for tid in extract_trait_ids(bf.get("funcquestTvals")) {
                if tid >= 90_000_000 {
                    continue;
                }
                if let Some(tname) = resolve_trait_name_cn(&lookup, tid) {
                    if !all_conds.contains(&tname) && !all_labels.contains(&tname) {
                        record("missing_funcquest_tvals_cond", format!("{ctx} fid={fid} field={tid}({tname})"));
                    }
                }
            }

            // Adversarial Check C: card/attack ckSelfIndv must surface in condition or label
            if let Some(b) = b0 {
                let low_all = format!("{all_conds} {all_labels}").to_ascii_lowercase();
                for tid in extract_trait_ids(b.get("ckSelfIndv")) {
                    let kw = match tid {
                        4001 => "arts",
                        4002 => "buster",
                        4003 => "quick",
                        4004 => "extra",
                        4007 => "宝具",
                        4008 => "普攻",
                        4100 => "暴击",
                        _ => continue,
                    };
                    let ok = low_all.contains(kw)
                        || (kw == "普攻" && (all_labels.contains("普通攻击") || all_labels.contains("指令卡")));
                    if !ok {
                        record("missing_ck_self_card", format!("{ctx} fid={fid} tid={tid}({kw}) labels={all_labels} conds={all_conds}"));
                    }
                }
            }

            // Adversarial Check D: check passive rows that have NO digit in values (inspect every binary passive!)
            if ctx.contains("classPassive(") {
                for r in rows {
                    if r.sub_effects.is_empty() {
                        let v0 = r.values.first().map(|s| s.as_str()).unwrap_or("");
                        let has_digit = v0.chars().any(|c| c.is_ascii_digit());
                        let is_expected_binary = r.label.contains("无效")
                            || r.label.contains("防致死")
                            || r.label.contains("即死")
                            || r.label.contains("对肃正")
                            || r.label.contains("日轮")
                            || r.label.contains("无敌")
                            || r.label.contains("回避")
                            || r.label.contains("必中")
                            || r.label.contains("特性")
                            || r.label.contains("职阶")
                            || r.label.contains("变更");
                        if !has_digit && !is_expected_binary {
                            record("passive_without_number", format!("{ctx} -> {}={} (dur={:?})", r.label, v0, r.duration));
                        }
                    }
                }
            }
        }
    };

    for svt in &servants {
        let no = svt.get("collectionNo").and_then(|x| x.as_i64()).unwrap_or(0);
        if no <= 0 {
            continue;
        }
        total_svts += 1;
        let name_jp = svt.get("name").and_then(|x| x.as_str()).unwrap_or("");
        let (name_cn, _) = translate_for_region(&lookup.mappings, "svt_names", name_jp, "cn");

        // Active skills + SkillRankUp chains
        let mut seen_sids: HashSet<i64> = HashSet::new();
        let mut skill_ids: Vec<(i64, i64)> = Vec::new();
        if let Some(arr) = svt.get("skills").and_then(|x| x.as_array()) {
            for sk in arr {
                if let Some(sid) = sk.get("id").and_then(|x| x.as_i64()) {
                    let slot = sk.get("num").and_then(|x| x.as_i64()).unwrap_or(1);
                    if seen_sids.insert(sid) {
                        skill_ids.push((slot, sid));
                    }
                    if let Some(up_arr) = svt.pointer(&format!("/script/SkillRankUp/{sid}")).and_then(|v| v.as_array()) {
                        for u in up_arr {
                            if let Some(uid) = u.as_i64() {
                                if seen_sids.insert(uid) {
                                    skill_ids.push((slot, uid));
                                }
                            }
                        }
                    }
                }
            }
        }
        for (slot, sid) in skill_ids {
            if let Some(bs) = lookup.base_skills.get(&sid) {
                total_skills += 1;
                let rows = build_skill_effects(bs, &lookup, false);
                total_rows += rows.len();
                let sk_name = bs.get("name").and_then(|x| x.as_str()).unwrap_or("");
                check_rows(&format!("No.{no} {name_cn} S{slot}({sid} {sk_name})"), bs, false, &rows, &mut record);
            }
        }

        // Class passives, append passives, extraPassive, & overwriteClassPassive (P1-7)
        for field in ["classPassive", "appendPassive", "extraPassive"] {
            if let Some(arr) = svt.get(field).and_then(|x| x.as_array()) {
                for p in arr {
                    let sid = p.get("id").or_else(|| p.pointer("/skill/id")).and_then(|x| x.as_i64()).unwrap_or(0);
                    if let Some(bs) = lookup.base_skills.get(&sid) {
                        total_passives += 1;
                        let rows = build_skill_effects(bs, &lookup, false);
                        total_rows += rows.len();
                        let sk_name = bs.get("name").and_then(|x| x.as_str()).unwrap_or("");
                        check_rows(&format!("No.{no} {name_cn} {field}({sid} {sk_name})"), bs, false, &rows, &mut record);
                    }
                }
            }
        }
        if let Some(ocp) = svt.pointer("/ascensionAdd/overwriteClassPassive").and_then(|x| x.as_object()) {
            let mut seen_ocp: HashSet<i64> = HashSet::new();
            for sub in ["costume", "ascension"] {
                if let Some(map) = ocp.get(sub).and_then(|v| v.as_object()) {
                    for arr in map.values().filter_map(|v| v.as_array()) {
                        for sid in arr.iter().filter_map(|x| x.as_i64()) {
                            if seen_ocp.insert(sid) {
                                if let Some(bs) = lookup.base_skills.get(&sid) {
                                    total_passives += 1;
                                    let rows = build_skill_effects(bs, &lookup, false);
                                    total_rows += rows.len();
                                    let sk_name = bs.get("name").and_then(|x| x.as_str()).unwrap_or("");
                                    check_rows(&format!("No.{no} {name_cn} overwriteClassPassive({sid} {sk_name})"), bs, false, &rows, &mut record);
                                }
                            }
                        }
                    }
                }
            }
        }

        // Noble Phantasms + transformServant targets (P1-7)
        let mut seen_nids: HashSet<i64> = HashSet::new();
        let mut transform_tids: Vec<i64> = Vec::new();
        if let Some(arr) = svt.get("noblePhantasms").and_then(|x| x.as_array()) {
            for np in arr {
                if let Some(nid) = np.get("id").and_then(|x| x.as_i64()) {
                    if seen_nids.insert(nid) {
                        if let Some(td) = lookup.base_tds.get(&nid) {
                            total_nps += 1;
                            let rows = build_skill_effects(td, &lookup, true);
                            total_rows += rows.len();
                            let np_name = td.get("name").and_then(|x| x.as_str()).unwrap_or("");
                            check_rows(&format!("No.{no} {name_cn} NP({nid} {np_name})"), td, true, &rows, &mut record);
                            if let Some(fns) = td.get("functions").and_then(|x| x.as_array()) {
                                for f in fns {
                                    if let Some(fid) = f.get("funcId").and_then(|x| x.as_i64()) {
                                        if lookup.base_functions.get(&fid).and_then(|bf| bf.get("funcType")).and_then(|x| x.as_str()) == Some("transformServant") {
                                            if let Some(tid) = f.pointer("/svals/0/Value").and_then(|x| x.as_i64()).filter(|&v| v > 0) {
                                                if !transform_tids.contains(&tid) {
                                                    transform_tids.push(tid);
                                                }
                                            }
                                        }
                                    }
                                }
                            }
                        }
                    }
                }
            }
        }
        // Scan transformServant target servant skills & NPs (P1-7)
        for tid in transform_tids {
            if let Some(t_svt) = svt_by_id.get(&tid) {
                if let Some(arr) = t_svt.get("skills").and_then(|x| x.as_array()) {
                    for sk in arr {
                        if let Some(sid) = sk.get("id").and_then(|x| x.as_i64()) {
                            if let Some(bs) = lookup.base_skills.get(&sid) {
                                total_skills += 1;
                                let rows = build_skill_effects(bs, &lookup, false);
                                total_rows += rows.len();
                                let sk_name = bs.get("name").and_then(|x| x.as_str()).unwrap_or("");
                                check_rows(&format!("No.{no} {name_cn} Transform({tid}) S({sid} {sk_name})"), bs, false, &rows, &mut record);
                            }
                        }
                    }
                }
                if let Some(arr) = t_svt.get("noblePhantasms").and_then(|x| x.as_array()) {
                    for np in arr {
                        if let Some(nid) = np.get("id").and_then(|x| x.as_i64()) {
                            if let Some(td) = lookup.base_tds.get(&nid) {
                                total_nps += 1;
                                let rows = build_skill_effects(td, &lookup, true);
                                total_rows += rows.len();
                                let np_name = td.get("name").and_then(|x| x.as_str()).unwrap_or("");
                                check_rows(&format!("No.{no} {name_cn} Transform({tid}) NP({nid} {np_name})"), td, true, &rows, &mut record);
                            }
                        }
                    }
                }
            }
        }
    }

    // P1-7: Scan Craft Essences, Command Codes, and Mystic Codes!
    for ce in &ces {
        let no = ce.get("collectionNo").and_then(|x| x.as_i64()).unwrap_or(0);
        if no <= 0 {
            continue;
        }
        total_ces += 1;
        let mut seen_ce_sk: HashSet<i64> = HashSet::new();
        if let Some(arr) = ce.get("skills").and_then(|x| x.as_array()) {
            for sk in arr {
                if let Some(sid) = sk.get("id").and_then(|x| x.as_i64()) {
                    if seen_ce_sk.insert(sid) {
                        if let Some(bs) = lookup.base_skills.get(&sid) {
                            let rows = build_skill_effects(bs, &lookup, false);
                            total_rows += rows.len();
                            check_rows(&format!("CE No.{no} sk({sid})"), bs, false, &rows, &mut record);
                        }
                    }
                }
            }
        }
    }
    for cc in &ccs {
        let no = cc.get("collectionNo").and_then(|x| x.as_i64()).unwrap_or(0);
        if no <= 0 {
            continue;
        }
        total_ccs += 1;
        if let Some(arr) = cc.get("skills").and_then(|x| x.as_array()) {
            for sk in arr {
                if let Some(sid) = sk.get("id").and_then(|x| x.as_i64()) {
                    if let Some(bs) = lookup.base_skills.get(&sid) {
                        let rows = build_skill_effects(bs, &lookup, false);
                        total_rows += rows.len();
                        check_rows(&format!("CC No.{no} sk({sid})"), bs, false, &rows, &mut record);
                    }
                }
            }
        }
    }
    for mc in &mcs {
        let id = mc.get("id").and_then(|x| x.as_i64()).unwrap_or(0);
        if id <= 0 {
            continue;
        }
        total_mcs += 1;
        if let Some(arr) = mc.get("skills").and_then(|x| x.as_array()) {
            for sk in arr {
                if let Some(sid) = sk.get("id").and_then(|x| x.as_i64()) {
                    if let Some(bs) = lookup.base_skills.get(&sid) {
                        let rows = build_skill_effects(bs, &lookup, false);
                        total_rows += rows.len();
                        check_rows(&format!("MC #{id} sk({sid})"), bs, false, &rows, &mut record);
                    }
                }
            }
        }
    }

    let issue_counts: BTreeMap<String, usize> = issues.iter().map(|(k, v)| (k.clone(), v.len())).collect();
    let mut out = format!(
        "=== FULL PROGRAMMATIC WIKI AUDIT ===\nData Version: {version_utc}\nScanned: {total_svts} servants, {total_skills} active skills, {total_passives} passives/appends/extras, {total_nps} NPs, {total_ces} CEs, {total_ccs} CCs, {total_mcs} MCs\nBreakdown: raw_func_refs={raw_func_refs}, emitted_rows={total_rows}, trigger_child_rows={trigger_child_rows}\nFiltered (intentional): none={filtered_none}, enemy_side_only={filtered_enemy_side}, hidden_internal={filtered_hidden_internal}\nTriggers & Refs: resolved={trigger_resolved}, cycle={trigger_cycle}, missing_sub={trigger_missing}, truncated={trigger_truncated}, missing_base_func={missing_base_funcs}\n"
    );
    if issues.is_empty() {
        out.push_str("ALL CHECKS PASSED WITH 0 ISSUES!\n");
    } else {
        for (cat, list) in &issues {
            out.push_str(&format!("\n[{}] ({} hits):\n", cat, list.len()));
            for item in list.iter().take(25) {
                out.push_str(&format!("  - {item}\n"));
            }
            if list.len() > 25 {
                out.push_str(&format!("  ... and {} more\n", list.len() - 25));
            }
        }
    }

    // Spot-print exact rendered rows for key complex servants so we verify human readability too!
    out.push_str("\n=== KEY SERVANT RENDER SPOT-DUMP ===\n");
    for target_no in [15i64, 167, 198, 239, 302, 417, 418, 475] {
        if let Some(svt) = servants.iter().find(|s| s.get("collectionNo").and_then(|x| x.as_i64()) == Some(target_no)) {
            let name_jp = svt.get("name").and_then(|x| x.as_str()).unwrap_or("");
            let (name_cn, _) = translate_for_region(&lookup.mappings, "svt_names", name_jp, "cn");
            out.push_str(&format!("\n-- No.{target_no} {name_cn} --\n"));
            if let Some(arr) = svt.get("classPassive").and_then(|x| x.as_array()) {
                for p in arr {
                    let sid = p.get("id").and_then(|x| x.as_i64()).unwrap_or(0);
                    if let Some(bs) = lookup.base_skills.get(&sid) {
                        let rows = build_skill_effects(bs, &lookup, false);
                        let p_orig = bs.get("name").and_then(|x| x.as_str()).unwrap_or("");
                        let (p_cn, _) = translate_for_region(&lookup.mappings, "skill_names", p_orig, "cn");
                        if rows.iter().any(|r| !r.sub_effects.is_empty() || r.label.contains("相性") || r.label.contains("好感") || r.label.contains("满腹") || r.label.contains("反救世主") || r.values.iter().any(|v| v.contains("攻"))) {
                            out.push_str(&format!("  [Passive {p_cn}]\n"));
                            for r in &rows {
                                out.push_str(&format!("    {} | {:?} | {} | dur={:?} | rate={:?} | vals={:?}\n", r.target, r.condition, r.label, r.duration, r.rate, r.values));
                                for sub in &r.sub_effects {
                                    out.push_str(&format!("      -> {} | {:?} | {} | dur={:?} | rate={:?} | vals={:?}\n", sub.target, sub.condition, sub.label, sub.duration, sub.rate, sub.values));
                                }
                            }
                        }
                    }
                }
            }
            if let Some(arr) = svt.get("skills").and_then(|x| x.as_array()) {
                for sk in arr {
                    let slot = sk.get("num").and_then(|x| x.as_i64()).unwrap_or(0);
                    let sid = sk.get("id").and_then(|x| x.as_i64()).unwrap_or(0);
                    let show_slot = matches!((target_no, slot), (15, 1) | (198, 3) | (239, 3) | (302, 2) | (302, 3) | (418, 2));
                    if show_slot {
                        if let Some(bs) = lookup.base_skills.get(&sid) {
                            let rows = build_skill_effects(bs, &lookup, false);
                            let s_orig = bs.get("name").and_then(|x| x.as_str()).unwrap_or("");
                            let (s_cn, _) = translate_for_region(&lookup.mappings, "skill_names", s_orig, "cn");
                            out.push_str(&format!("  [S{slot} {s_cn}]\n"));
                            for r in &rows {
                                let v_disp = if r.values.len() > 2 { format!("{}..{}", r.values[0], r.values[r.values.len()-1]) } else { format!("{:?}", r.values) };
                                out.push_str(&format!("    {} | {:?} | {} | dur={:?} | rate={:?} | vals={v_disp}\n", r.target, r.condition, r.label, r.duration, r.rate));
                                for sub in &r.sub_effects {
                                    let sv_disp = if sub.values.len() > 2 { format!("{}..{}", sub.values[0], sub.values[sub.values.len()-1]) } else { format!("{:?}", sub.values) };
                                    out.push_str(&format!("      -> {} | {:?} | {} | dur={:?} | rate={:?} | vals={sv_disp}\n", sub.target, sub.condition, sub.label, sub.duration, sub.rate));
                                }
                            }
                        }
                    }
                }
            }
        }
    }
    Ok((out, issue_counts))
}

#[cfg(debug_assertions)]
pub fn parse_skill_effects_from_fixture(
    skill_val: &Value,
    base_skills_list: &[Value],
    base_functions_list: &[Value],
    is_np: bool,
) -> Vec<SkillEffectRow> {
    let mut base_skills: HashMap<i64, Value> = HashMap::new();
    for v in base_skills_list {
        if let Some(id) = v.get("id").and_then(|x| x.as_i64()) {
            base_skills.insert(id, v.clone());
        }
    }
    let mut base_functions: HashMap<i64, Value> = HashMap::new();
    for v in base_functions_list {
        if let Some(id) = v.get("funcId").and_then(|x| x.as_i64()) {
            base_functions.insert(id, v.clone());
        }
    }
    let lookup = RawLookupCache {
        data_version: 0,
        base_skills,
        base_tds: HashMap::new(),
        base_functions,
        mappings: HashMap::new(),
        const_data: Value::Null,
        class_boards: Vec::new(),
        grand_graphs: Vec::new(),
        wiki_servants: HashMap::new(),
        wiki_ces: HashMap::new(),
        wiki_ccs: HashMap::new(),
        items_by_indiv: HashMap::new(),
        battle_point_names: HashMap::new(),
        quest_names: HashMap::new(),
        quest_names_untranslated: HashSet::new(),
        quest_opened_at: HashMap::new(),
        quest_release: HashMap::new(),
        servants_by_id: HashMap::new(),
        event_meta: HashMap::new(),
        skill_priority: HashMap::new(),
        td_priority: HashMap::new(),
        entity_trait_ids: HashSet::new(),
        field_trait_ids: HashSet::new(),
    };
    build_skill_effects(skill_val, &lookup, is_np)
}

#[cfg(debug_assertions)]
pub fn parse_skill_by_id_in_dir(raw_dir: &Path, skill_id: i64) -> Result<Vec<SkillEffectRow>, String> {
    let lookup = load_raw_lookup_from_dir(raw_dir);
    let sk = lookup
        .base_skills
        .get(&skill_id)
        .ok_or_else(|| format!("skill {skill_id} not found"))?;
    Ok(build_skill_effects(sk, &lookup, false))
}

#[cfg(debug_assertions)]
pub fn parse_func_condition_in_dir(raw_dir: &Path, func_id: i64) -> Result<Option<String>, String> {
    let lookup = load_raw_lookup_from_dir(raw_dir);
    let bf = lookup
        .base_functions
        .get(&func_id)
        .ok_or_else(|| format!("func {func_id} not found"))?;
    let ft = bf.get("funcType").and_then(|x| x.as_str()).unwrap_or("");
    let label = func_label_cn(bf, &lookup);
    Ok(build_condition_hint(bf, ft, &label, None, None, &lookup))
}

#[cfg(debug_assertions)]
pub fn parse_td_by_id_in_dir(raw_dir: &Path, td_id: i64) -> Result<Vec<SkillEffectRow>, String> {
    let lookup = load_raw_lookup_from_dir(raw_dir);
    let td = lookup
        .base_tds
        .get(&td_id)
        .ok_or_else(|| format!("td {td_id} not found"))?;
    Ok(build_skill_effects(td, &lookup, true))
}

#[cfg(debug_assertions)]
pub fn parse_ce_snapshot_in_dir(
    raw_dir: &Path,
    collection_no: i64,
    region: &str,
) -> Result<WikiCeDetail, String> {
    let lookup = load_raw_lookup_from_dir(raw_dir);
    let mut target_ce: Option<Value> = None;
    for (_, p) in collect_shard_files(raw_dir, "craftEssences.") {
        if let Ok(Value::Array(arr)) = read_json_file(&p) {
            if let Some(found) = arr
                .into_iter()
                .find(|c| c.get("collectionNo").and_then(|x| x.as_i64()) == Some(collection_no))
            {
                target_ce = Some(found);
                break;
            }
        }
    }
    let ce = target_ce.ok_or_else(|| format!("CE No.{collection_no} not found"))?;
    let id = ce.get("id").and_then(|x| x.as_i64()).unwrap_or(0);
    let name_jp = ce.get("name").and_then(|x| x.as_str()).unwrap_or("").to_string();
    let (name_cn, ce_hit) = translate_for_region(&lookup.mappings, "ce_names", &name_jp, region);
    let mut skills = Vec::new();
    if let Some(arr) = ce.get("skills").and_then(|v| v.as_array()) {
        for (i, sk) in arr.iter().enumerate() {
            if let Some(sid) = sk.get("id").and_then(|x| x.as_i64()) {
                let cond_limit = sk.get("condLimitCount").and_then(|x| x.as_i64()).unwrap_or(0);
                let slot = sk.get("num").and_then(|x| x.as_i64()).unwrap_or((i + 1) as i64);
                let strength = sk.get("strengthStatus").and_then(|x| x.as_i64()).unwrap_or(0);
                let priority = sk.get("priority").and_then(|x| x.as_i64()).unwrap_or(i as i64);
                if let Some(mut d) = build_skill_detail_with_ref(sid, slot, strength, priority, Some(sk), &lookup, region, false) {
                    d.is_mlb = cond_limit >= 4;
                    if d.is_mlb {
                        if let Some(ref mut uc) = d.unlock_condition {
                            uc.summary = Some(
                                uc.summary
                                    .as_deref()
                                    .map(|s| s.replace("灵基再临 4", "最大解放（满破）"))
                                    .unwrap_or_else(|| "最大解放（满破）".to_string()),
                            );
                        }
                    }
                    skills.push(d);
                }
            }
        }
    }
    skills.sort_by_key(|s| (s.slot, s.priority, s.id));
    let mut untranslated_fields = Vec::new();
    if translate_region_code(region) != "JP" {
        if !name_jp.is_empty() && !ce_hit {
            push_untranslated_key(&mut untranslated_fields, "ce:name".to_string());
        }
        for sk in &skills {
            collect_skill_untranslated_keys("ce:skill", sk, &mut untranslated_fields);
        }
    }
    Ok(WikiCeDetail {
        id,
        collection_no,
        name: name_cn,
        name_tw: String::new(),
        name_jp,
        name_en: String::new(),
        name_kr: String::new(),
        rarity: ce.get("rarity").and_then(|x| x.as_i64()).unwrap_or(0),
        cost: ce.get("cost").and_then(|x| x.as_i64()).unwrap_or(0),
        lv_max: ce.get("lvMax").and_then(|x| x.as_i64()).unwrap_or(100),
        atk_base: ce.get("atkBase").and_then(|x| x.as_i64()).unwrap_or(0),
        atk_max: ce.get("atkMax").and_then(|x| x.as_i64()).unwrap_or(0),
        hp_base: ce.get("hpBase").and_then(|x| x.as_i64()).unwrap_or(0),
        hp_max: ce.get("hpMax").and_then(|x| x.as_i64()).unwrap_or(0),
        illustrator: String::new(),
        obtain: String::new(),
        category: "normal".to_string(),
        icon: None,
        portrait: None,
        profile: String::new(),
        skills,
        bond_svt_id: None,
        bond_svt_name: None,
        bond_svt_icon: None,
        untranslated_fields,
    })
}

#[cfg(debug_assertions)]
pub fn parse_cc_snapshot_in_dir(
    raw_dir: &Path,
    collection_no: i64,
    region: &str,
) -> Result<WikiCommandCodeDetail, String> {
    let lookup = load_raw_lookup_from_dir(raw_dir);
    let ccs = read_json_file(&raw_dir.join("commandCodes.json"))
        .ok()
        .and_then(|v| v.as_array().cloned())
        .unwrap_or_default();
    let cc = ccs
        .into_iter()
        .find(|c| c.get("collectionNo").and_then(|x| x.as_i64()) == Some(collection_no))
        .ok_or_else(|| format!("CC No.{collection_no} not found"))?;
    let id = cc.get("id").and_then(|x| x.as_i64()).unwrap_or(0);
    let name_jp = cc.get("name").and_then(|x| x.as_str()).unwrap_or("").to_string();
    let (name_cn, name_hit) = translate_for_region(&lookup.mappings, "cc_names", &name_jp, region);
    let lang_code = translate_region_code(region);
    let wiki_cc_profile = lookup.wiki_ccs.get(&collection_no).and_then(|w| w.get("profile"));
    let comment_hit = lang_code == "JP"
        || wiki_cc_profile
            .and_then(|p| p.get(lang_code).or_else(|| p.get("CN")).or_else(|| p.get("TW")))
            .and_then(|x| x.as_str())
            .map(|s| !s.trim().is_empty())
            .unwrap_or(false);
    let comment = wiki_cc_profile
        .and_then(|p| {
            p.get(lang_code)
                .or_else(|| p.get("CN"))
                .or_else(|| p.get("TW"))
                .or_else(|| p.get("JP"))
                .and_then(|x| x.as_str())
        })
        .filter(|s| !s.trim().is_empty())
        .or_else(|| cc.get("comment").and_then(|x| x.as_str()))
        .unwrap_or("")
        .to_string();
    let mut skills = Vec::new();
    if let Some(arr) = cc.get("skills").and_then(|v| v.as_array()) {
        for (i, sk) in arr.iter().enumerate() {
            if let Some(sid) = sk.get("id").and_then(|x| x.as_i64()) {
                let slot = sk.get("num").and_then(|x| x.as_i64()).unwrap_or((i + 1) as i64);
                let strength = sk.get("strengthStatus").and_then(|x| x.as_i64()).unwrap_or(0);
                let priority = sk.get("priority").and_then(|x| x.as_i64()).unwrap_or(i as i64);
                if let Some(d) = build_skill_detail_with_ref(sid, slot, strength, priority, Some(sk), &lookup, region, false) {
                    skills.push(d);
                }
            }
        }
    }
    skills.sort_by_key(|s| (s.slot, s.priority, s.id));
    let mut untranslated_fields = Vec::new();
    if lang_code != "JP" {
        if !name_jp.is_empty() && !name_hit {
            push_untranslated_key(&mut untranslated_fields, "cc:name".to_string());
        }
        if !comment.is_empty() && !comment_hit {
            push_untranslated_key(&mut untranslated_fields, "cc:comment".to_string());
        }
        for sk in &skills {
            collect_skill_untranslated_keys("skill", sk, &mut untranslated_fields);
        }
    }
    Ok(WikiCommandCodeDetail {
        id,
        collection_no,
        name: name_cn,
        name_tw: String::new(),
        name_jp,
        name_en: String::new(),
        name_kr: String::new(),
        rarity: cc.get("rarity").and_then(|x| x.as_i64()).unwrap_or(0),
        illustrator: String::new(),
        comment,
        icon: None,
        portrait: None,
        skills,
        untranslated_fields,
    })
}

#[cfg(debug_assertions)]
pub struct ServantP1Snapshot {
    pub active_skills: Vec<WikiSkillDetail>,
    pub noble_phantasms: Vec<WikiNpDetail>,
    pub battle_points: Vec<WikiBattlePoint>,
    pub class_passives: Vec<WikiSkillDetail>,
    pub overwrite_class_passives: Vec<WikiOverwritePassiveGroup>,
    pub combat_forms: Vec<WikiCombatForm>,
    pub extra_passives_fixed: Vec<WikiExtraPassiveEntry>,
    pub extra_passives_main: Vec<WikiExtraPassiveEntry>,
    pub extra_passives_event: Vec<WikiExtraPassiveEntry>,
}

#[cfg(debug_assertions)]
pub fn parse_servant_p1_snapshot_in_dir(
    raw_dir: &Path,
    collection_no: i64,
    region: &str,
) -> Result<ServantP1Snapshot, String> {
    let lookup = load_raw_lookup_from_dir(raw_dir);

    let mut target_svt: Option<Value> = None;
    for (_, p) in collect_shard_files(raw_dir, "servants.") {
        if let Ok(Value::Array(arr)) = read_json_file(&p) {
            if let Some(found) = arr
                .into_iter()
                .find(|s| s.get("collectionNo").and_then(|x| x.as_i64()) == Some(collection_no))
            {
                target_svt = Some(found);
                break;
            }
        }
    }
    let svt = target_svt.ok_or_else(|| format!("servant No.{collection_no} not found"))?;
    let profile_costumes = svt.pointer("/profile/costume").and_then(|v| v.as_object());
    let mut active_skills = Vec::new();
    let mut rank_up_skill_ids: HashSet<i64> = HashSet::new();
    let skill_rank_up_map = svt.pointer("/script/SkillRankUp").and_then(|v| v.as_object());
    if let Some(arr) = svt.get("skills").and_then(|v| v.as_array()) {
        for sk in arr {
            let sid = sk.get("id").and_then(|x| x.as_i64()).unwrap_or(0);
            let slot = sk.get("num").and_then(|x| x.as_i64()).unwrap_or(1);
            let strength = sk.get("strengthStatus").and_then(|x| x.as_i64()).unwrap_or(0);
            let priority = sk.get("priority").and_then(|x| x.as_i64()).unwrap_or(0);
            let Some(base_d) = build_skill_detail_with_ref_and_costumes(
                sid,
                slot,
                strength,
                priority,
                Some(sk),
                profile_costumes,
                &lookup,
                region,
                false,
            ) else {
                continue;
            };
            let extra_ids: Vec<i64> = skill_rank_up_map
                .and_then(|m| m.get(&sid.to_string()))
                .and_then(|v| v.as_array())
                .map(|ids| {
                    let mut uniq = Vec::new();
                    for x in ids {
                        if let Some(eid) = x.as_i64() {
                            if eid != sid && !uniq.contains(&eid) {
                                uniq.push(eid);
                            }
                        }
                    }
                    uniq
                })
                .unwrap_or_default();
            if extra_ids.is_empty() {
                active_skills.push(base_d);
            } else {
                let mut grp = vec![base_d];
                for (step, eid) in extra_ids.into_iter().enumerate() {
                    let ch_opt = if step == 0 {
                        build_skill_detail_with_ref_and_costumes(
                            eid,
                            slot,
                            strength,
                            priority,
                            Some(sk),
                            profile_costumes,
                            &lookup,
                            region,
                            false,
                        )
                    } else {
                        build_skill_detail(eid, slot, strength, priority, &lookup, region, false)
                    };
                    if let Some(mut ch) = ch_opt {
                        if step == 0 && effects_semantically_equal(&grp[0].effects, &ch.effects) {
                            if ch.unlock_condition.is_none() {
                                ch.unlock_condition = grp[0].unlock_condition.clone();
                            }
                            grp[0] = ch;
                        } else {
                            rank_up_skill_ids.insert(ch.id);
                            grp.push(ch);
                        }
                    }
                }
                derive_rank_up_variant_labels(&mut grp);
                active_skills.extend(grp);
            }
        }
    }
    let skill_name_overwrites = parse_skill_overwrite_name_variants(&svt, &lookup, region);
    for sk in &mut active_skills {
        merge_skill_overwrite_name_variants(sk, &skill_name_overwrites);
    }
    let mut class_passives = Vec::new();
    if let Some(arr) = svt.get("classPassive").and_then(|v| v.as_array()) {
        for (i, sk) in arr.iter().enumerate() {
            if let Some(sid) = sk.get("id").and_then(|x| x.as_i64()) {
                if let Some(mut d) = build_skill_detail(sid, (i + 1) as i64, 0, i as i64, &lookup, region, false) {
                    merge_skill_overwrite_name_variants(&mut d, &skill_name_overwrites);
                    class_passives.push(d);
                }
            }
        }
    }
    let mut overwrite_class_passives = parse_overwrite_class_passives(&svt, &lookup, region, false);
    for grp in &mut overwrite_class_passives {
        for sk in &mut grp.skills {
            merge_skill_overwrite_name_variants(sk, &skill_name_overwrites);
        }
    }
    let (mut extra_passives_fixed, mut extra_passives_main, mut extra_passives_event) =
        parse_extra_passives(&svt, &lookup, region, false);
    for ep in extra_passives_fixed
        .iter_mut()
        .chain(extra_passives_main.iter_mut())
        .chain(extra_passives_event.iter_mut())
    {
        merge_skill_overwrite_name_variants(&mut ep.skill, &skill_name_overwrites);
    }
    let battle_points = parse_servant_battle_points(&svt, &lookup, region);

    let np_overwrites = parse_np_overwrite_variants(&svt, &lookup, region);
    let mut noble_phantasms = Vec::new();
    if let Some(arr) = svt.get("noblePhantasms").and_then(|v| v.as_array()) {
        for np_ref in arr {
            if let Some(np) = build_np_detail_with_costumes(
                np_ref,
                &np_overwrites,
                profile_costumes,
                &lookup,
                region,
            ) {
                noble_phantasms.push(np);
            }
        }
    }
    filter_dummy_servant_nps(&mut noble_phantasms, collection_no);
    let svt_id = svt.get("id").and_then(|x| x.as_i64()).unwrap_or(0);
    apply_region_default_flags(
        svt_id,
        region,
        &mut active_skills,
        &mut noble_phantasms,
        &rank_up_skill_ids,
        &lookup,
    );
    let svt_name = svt.get("name").and_then(|x| x.as_str()).unwrap_or("");
    let combat_forms = build_combat_forms(
        &svt,
        &active_skills,
        &noble_phantasms,
        &class_passives,
        &overwrite_class_passives,
        &rank_up_skill_ids,
        &lookup,
        region,
        svt_name,
        None,
    );

    Ok(ServantP1Snapshot {
        active_skills,
        noble_phantasms,
        battle_points,
        class_passives,
        overwrite_class_passives,
        combat_forms,
        extra_passives_fixed,
        extra_passives_main,
        extra_passives_event,
    })
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn resolves_delta_svals_correctly() {
        let raw = vec![
            json!({"Rate": 1000, "Turn": 3, "Value": 90}),
            json!({"Value": 99}),
            json!({"Value": 180}),
        ];
        let resolved = resolve_sval_series(&raw);
        assert_eq!(resolved.len(), 3);
        assert_eq!(resolved[1].get("Turn").and_then(|v| v.as_i64()), Some(3));
        assert_eq!(resolved[2].get("Value").and_then(|v| v.as_i64()), Some(180));
        assert_eq!(format_func_value("addState", "upAtk", &resolved[0]).as_deref(), Some("9%"));
        assert_eq!(format_func_value("addState", "upAtk", &resolved[2]).as_deref(), Some("18%"));
        assert_eq!(format_func_value("gainNp", "", &json!({"Value": 2750}).as_object().unwrap().clone()).as_deref(), Some("27.5%"));
    }

    #[test]
    fn proxies_atlas_urls_for_cn_mirror() {
        let u = "https://static.atlasacademy.io/JP/Faces/f_1001000.png";
        assert_eq!(
            proxy_asset(Some(u), true).as_deref(),
            Some("https://static.atlas.chaldea.center/JP/Faces/f_1001000.png")
        );
        assert_eq!(proxy_asset(Some(u), false).as_deref(), Some(u));
    }

    #[test]
    fn p0_1_required_data_keys_consistent_with_raw_lookup_cache() {
        for key in [
            "items",
            "entities",
            "servants",
            "craftEssences",
            "commandCodes",
            "mysticCodes",
            "baseSkills",
            "baseTds",
            "baseFunctions",
            "mappingData",
            "mappingPatch",
            "constData",
            "classBoards",
            "grandGraphs",
            "wiki.servants",
            "wiki.craftEssences",
            "wiki.commandCodes",
            "wars",
            "events",
        ] {
            assert!(
                REQUIRED_DATA_KEYS.contains(&key),
                "REQUIRED_DATA_KEYS missing key required by RawLookupCache/index: {key}"
            );
        }
    }

    #[test]
    fn p0_3_and_p1_4_state_and_trigger_classifiers() {
        for ft in [
            "addState",
            "addStateShort",
            "addStateToField",
            "addStateShortToField",
            "addFieldChangeToField",
            "addStateUserEquipSkillAvailable",
            "addStateShortUserEquipSkillAvailable",
        ] {
            assert!(is_add_state_func_type(ft), "expected is_add_state_func_type({ft}) == true");
        }
        assert!(!is_add_state_func_type("subState"));

        // P1-4: avoidFunctionExecuteSelf is NOT a trigger buff
        assert!(!is_trigger_buff_type("avoidFunctionExecuteSelf"));
        assert!(is_trigger_buff_type("commandcodeattackBeforeFunctionMainOnly"));
        assert_eq!(trigger_timing_cn("commandcodeattackBeforeFunctionMainOnly"), "刻印卡攻击前触发");
        assert_eq!(trigger_timing_cn("commandcodeattackAfterFunctionMainOnly"), "刻印卡攻击后触发");

        // P1-4: lowercase invincible + non-numeric buff types (overwriteSvtCardType is numeric card color, NOT non-numeric!)
        for bt in [
            "invincible",
            "specialInvincible",
            "breakAvoidance",
            "pierceInvincible",
            "pierceDefence",
            "pierceSubdamage",
            "hpReduceToRegain",
            "buffConvert",
            "overwriteBattleclass",
            "changeBgm",
            "fixCommandcard",
        ] {
            assert!(is_non_numeric_state_buff(bt), "expected is_non_numeric_state_buff({bt}) == true");
        }
        assert!(!is_non_numeric_state_buff("overwriteSvtCardType"));
    }

    #[test]
    fn p0_2_p1_2_p1_7_synthetic_negative_traits_modifiers_and_unresolved_notes() {
        let mut mappings: HashMap<String, HashMap<String, HashMap<String, String>>> = HashMap::new();
        let mut trait_map = HashMap::new();
        trait_map.insert("303".to_string(), HashMap::from([("CN".to_string(), "秩序".to_string())]));
        trait_map.insert("100".to_string(), HashMap::from([("CN".to_string(), "龙".to_string())]));
        trait_map.insert("3086".to_string(), HashMap::from([("CN".to_string(), "毅力封印".to_string())]));
        trait_map.insert("3139".to_string(), HashMap::from([("CN".to_string(), "无视毅力".to_string())]));
        mappings.insert("trait".to_string(), trait_map);

        let f_neg = json!({
            "funcId": 9001,
            "funcType": "addStateToField",
            "funcTargetType": "ptAll",
            "funcTargetTeam": "playerAndEnemy",
            "functvals": [{"id": 100, "negative": false}, {"id": 303, "negative": true}],
            "buffs": [{"id": 1, "name": "", "type": "upAtk"}]
        });
        let f_guts = json!({
            "funcId": 9002,
            "funcType": "addState",
            "funcTargetType": "self",
            "funcTargetTeam": "playerAndEnemy",
            "buffs": [{
                "id": 2,
                "name": "",
                "type": "guts",
                "script": {"INDIVIDUALITIE": {"id": 3086, "negative": true}},
                "ckOpIndv": [{"id": 3139, "negative": true}]
            }]
        });
        let f_unknown = json!({
            "funcId": 9003,
            "funcType": "totallyUnknownCustomFunc",
            "funcTargetType": "self",
            "funcTargetTeam": "playerAndEnemy",
            "buffs": []
        });
        let f_absorb = json!({
            "funcId": 9004,
            "funcType": "absorbNpturn",
            "funcTargetType": "self",
            "funcTargetTeam": "player",
            "buffs": []
        });
        let sk = json!({
            "id": 990001,
            "functions": [
                {
                    "funcId": 9001,
                    "svals": [{"Rate": -1000, "Turn": 3, "Value": 200, "UnSubState": 1, "ForceAddState": 1, "SameBuffLimitNum": 3, "OnField": 1}]
                },
                {
                    "funcId": 9002,
                    "svals": [{"Rate": 1000, "Turn": 3, "Count": 1, "Value": 1000}]
                },
                {
                    "funcId": 9003,
                    "svals": [{"Rate": 1000}]
                },
                {
                    "funcId": 9004,
                    "svals": [{"Rate": 1000, "DependFuncVals": {"Rate": 1000, "Value": 1}}]
                }
            ]
        });
        let mut base_functions = HashMap::new();
        for f in [f_neg, f_guts, f_unknown, f_absorb] {
            base_functions.insert(f["funcId"].as_i64().unwrap(), f);
        }
        let lookup = RawLookupCache {
            data_version: 0,
            base_skills: HashMap::new(),
            base_tds: HashMap::new(),
            base_functions,
            mappings,
            const_data: Value::Null,
            class_boards: Vec::new(),
            grand_graphs: Vec::new(),
            wiki_servants: HashMap::new(),
            wiki_ces: HashMap::new(),
            wiki_ccs: HashMap::new(),
            items_by_indiv: HashMap::new(),
            battle_point_names: HashMap::new(),
            quest_names: HashMap::new(),
            quest_names_untranslated: HashSet::new(),
            quest_opened_at: HashMap::new(),
            quest_release: HashMap::new(),
            servants_by_id: HashMap::new(),
            event_meta: HashMap::new(),
            skill_priority: HashMap::new(),
            td_priority: HashMap::new(),
            entity_trait_ids: HashSet::new(),
            field_trait_ids: HashSet::new(),
        };

        let rows = build_skill_effects(&sk, &lookup, false);
        assert_eq!(rows.len(), 4);
        // P0-1 + P0-2 + P0-3 + P0-5 + P1-2: Rate = -1000 means "前置效果成功时", NOT "无视耐性100%"!
        assert_eq!(rows[0].values, vec!["20%"]);
        assert_eq!(rows[0].condition.as_deref(), Some("仅〔龙〕且非〔秩序〕 · 前置效果成功时"));
        assert_eq!(rows[0].rate, None);
        assert!(rows[0].state_modifiers.contains(&"不可解除".to_string()));
        assert!(rows[0].state_modifiers.contains(&"强制赋予".to_string()));
        assert!(rows[0].state_modifiers.contains(&"最大叠层3层".to_string()));
        assert!(rows[0].state_modifiers.contains(&"自身在场期间".to_string()));

        // P0-2 guts internal exclusions filtered cleanly
        assert_eq!(rows[1].condition, None);
        assert_eq!(rows[1].values, vec!["1000"]);

        // P1-7 unresolved_notes populated on unknown funcType
        assert!(!rows[2].unresolved_notes.is_empty(), "expected unresolved_notes on unknown funcType");

        // P0-4 absorbNpturn CN label & DependFuncVals parsing
        assert_eq!(rows[3].label, "吸收充能");
        assert_eq!(rows[3].values, vec!["1格"]);

        // AI-3 collect_skill_untranslated_keys splits variant name vs cond_quest_name keys
        let dummy_skill = WikiSkillDetail {
            id: 777,
            slot: 1,
            strength_status: 0,
            priority: 0,
            name: "测试技能".to_string(),
            original_name: "テスト".to_string(),
            name_untranslated: false,
            icon: None,
            cool_down: vec![],
            detail: "测试说明".to_string(),
            detail_untranslated: false,
            effects: vec![],
            variant_label: None,
            unlock_condition: None,
            name_variants: vec![
                SkillNameVariant {
                    name: "已汉化变体".to_string(),
                    original_name: "日本語".to_string(),
                    name_untranslated: false,
                    cond_quest_id: Some(1),
                    cond_quest_name: Some("未翻訳クエスト".to_string()),
                    cond_quest_name_untranslated: true,
                    cond_summary: None,
                },
                SkillNameVariant {
                    name: "未翻訳スキル".to_string(),
                    original_name: "未翻訳スキル".to_string(),
                    name_untranslated: true,
                    cond_quest_id: Some(2),
                    cond_quest_name: Some("已汉化关卡".to_string()),
                    cond_quest_name_untranslated: false,
                    cond_summary: None,
                },
            ],
            cast_conditions: vec![],
            select_options: None,
            script_notes: vec![],
            is_mlb: false,
            is_default: true,
        };
        let mut keys = Vec::new();
        collect_skill_untranslated_keys("skill", &dummy_skill, &mut keys);
        assert_eq!(keys, vec!["skill:777:variant:0:quest", "skill:777:variant:1"]);
    }

    #[test]
    fn p0_6_event_drop_rate_up_drop_rate_count_not_skipped() {
        let mut lookup = empty_test_lookup();
        lookup.base_functions.insert(
            8182,
            json!({
                "funcId": 8182,
                "funcType": "eventDropRateUp",
                "funcTargetType": "self",
                "funcTargetTeam": "player",
                "buffs": []
            }),
        );
        let sk = json!({
            "id": 992947,
            "functions": [{
                "funcId": 8182,
                "svals": [{"Individuality": 20042, "EventId": 0, "DropRateCount": 50}]
            }]
        });
        let rows = build_skill_effects(&sk, &lookup, false);
        assert_eq!(rows.len(), 1, "eventDropRateUp with non-zero DropRateCount must not be skipped");
        assert_eq!(rows[0].label, "掉落率提升");
        assert_eq!(rows[0].values, vec!["+5%"]);
    }

    #[test]
    fn passive_party_wide_on_field_vs_bench_active_tags() {
        let mut mappings: HashMap<String, HashMap<String, HashMap<String, String>>> = HashMap::new();
        let mut trait_map = HashMap::new();
        trait_map.insert("10062".to_string(), HashMap::from([("CN".to_string(), "圣诞".to_string())]));
        mappings.insert("trait".to_string(), trait_map);

        let f_santa_onfield = json!({
            "funcId": 9101,
            "funcType": "addStateShort",
            "funcTargetType": "ptFull",
            "funcTargetTeam": "playerAndEnemy",
            "buffs": [{
                "id": 6153,
                "name": "",
                "type": "upCriticaldamage",
                "script": {"INDIVIDUALITIE": {"id": 10062}}
            }]
        });
        let f_avenger_bench = json!({
            "funcId": 9102,
            "funcType": "addState",
            "funcTargetType": "ptOtherFull",
            "funcTargetTeam": "playerAndEnemy",
            "buffs": [{
                "id": 10,
                "name": "",
                "type": "downTolerance"
            }]
        });
        let mut base_functions = HashMap::new();
        base_functions.insert(9101, f_santa_onfield);
        base_functions.insert(9102, f_avenger_bench);

        let lookup = RawLookupCache {
            data_version: 0,
            base_skills: HashMap::new(),
            base_tds: HashMap::new(),
            base_functions,
            mappings,
            const_data: Value::Null,
            class_boards: Vec::new(),
            grand_graphs: Vec::new(),
            wiki_servants: HashMap::new(),
            wiki_ces: HashMap::new(),
            wiki_ccs: HashMap::new(),
            items_by_indiv: HashMap::new(),
            battle_point_names: HashMap::new(),
            quest_names: HashMap::new(),
            quest_names_untranslated: HashSet::new(),
            quest_opened_at: HashMap::new(),
            quest_release: HashMap::new(),
            servants_by_id: HashMap::new(),
            event_meta: HashMap::new(),
            skill_priority: HashMap::new(),
            td_priority: HashMap::new(),
            entity_trait_ids: HashSet::new(),
            field_trait_ids: HashSet::new(),
        };

        // 1) Passive with OnField=1 -> 自身在场期间 + 持有〔圣诞〕, target stripped of （含后排）, NOT 入队即生效
        let sk_santa = json!({
            "id": 2739650,
            "type": "passive",
            "functions": [{"funcId": 9101, "svals": [{"Rate": 1000, "Turn": -1, "Count": -1, "Value": 100, "OnField": 1}]}]
        });
        let santa_rows = build_skill_effects(&sk_santa, &lookup, false);
        assert_eq!(santa_rows.len(), 1);
        assert_eq!(santa_rows[0].target, "己方全体");
        assert_eq!(santa_rows[0].condition.as_deref(), Some("持有〔圣诞〕"));
        assert!(santa_rows[0].state_modifiers.contains(&"自身在场期间".to_string()));
        assert!(!santa_rows[0].state_modifiers.contains(&"入队即生效".to_string()));

        // 2) Passive ptOtherFull without OnField (e.g. Avenger) -> retains （含后排） + 入队即生效, NOT 自身在场期间
        let sk_avenger = json!({
            "id": 169550,
            "type": "passive",
            "functions": [{"funcId": 9102, "svals": [{"Rate": 5000, "Turn": -1, "Count": -1, "Value": 100}]}]
        });
        let avenger_rows = build_skill_effects(&sk_avenger, &lookup, false);
        assert_eq!(avenger_rows.len(), 1);
        assert_eq!(avenger_rows[0].target, "己方其他全体（含后排）");
        assert!(avenger_rows[0].state_modifiers.contains(&"入队即生效".to_string()));
        assert!(!avenger_rows[0].state_modifiers.contains(&"自身在场期间".to_string()));

        // 3) Active skill targeting ptFull without OnField -> keeps （含后排）, neither passive tag
        let sk_active = json!({
            "id": 999999,
            "type": "active",
            "functions": [{"funcId": 9102, "svals": [{"Rate": 1000, "Turn": 3, "Count": -1, "Value": 100}]}]
        });
        let active_rows = build_skill_effects(&sk_active, &lookup, false);
        assert_eq!(active_rows.len(), 1);
        assert!(!active_rows[0].state_modifiers.contains(&"入队即生效".to_string()));
        assert!(!active_rows[0].state_modifiers.contains(&"自身在场期间".to_string()));

        // 4) Real live snapshot check (No.489 Amakusa Santa, Avenger, Habetrot, Solomon S2, Ideal Holy King) when present
        let live_dir = std::path::Path::new(r"c:\Users\hepta\Documents\Codex\FGAA\dist\FGAA-windows-x64-slim\chaldea-data\raw");
        if live_dir.exists() {
            // Amakusa Santa: OnField=1 aura -> strips （含后排）, keeps 自身在场期间
            let amakusa_crit = parse_skill_by_id_in_dir(live_dir, 2739650).unwrap();
            assert_eq!(amakusa_crit.len(), 1);
            assert_eq!(amakusa_crit[0].target, "己方全体");
            assert_eq!(amakusa_crit[0].condition.as_deref(), Some("持有〔圣诞〕"));
            assert!(amakusa_crit[0].state_modifiers.contains(&"自身在场期间".to_string()));
            assert!(!amakusa_crit[0].state_modifiers.contains(&"入队即生效".to_string()));

            let amakusa_atk = parse_skill_by_id_in_dir(live_dir, 2740650).unwrap();
            assert_eq!(amakusa_atk[0].target, "己方全体");
            assert_eq!(amakusa_atk[0].condition.as_deref(), Some("持有〔圣诞〕"));
            assert!(amakusa_atk[0].state_modifiers.contains(&"自身在场期间".to_string()));

            // Avenger & Ideal Holy King (no OnField): genuinely bench-active -> keeps （含后排） + 入队即生效
            let avenger_a = parse_skill_by_id_in_dir(live_dir, 169550).unwrap();
            let debuff_row = avenger_a.iter().find(|r| r.target_type == "ptOtherFull").expect("avenger party row");
            assert_eq!(debuff_row.target, "己方其他全体（含后排）");
            assert!(debuff_row.state_modifiers.contains(&"入队即生效".to_string()));
            assert!(!debuff_row.state_modifiers.contains(&"自身在场期间".to_string()));

            // Habetrot Passive: 仅自身后方友方 promotes to target=自身后方己方, subsuming （含后排） & 自身在场期间
            let habetrot = parse_skill_by_id_in_dir(live_dir, 2658650).unwrap();
            assert!(habetrot.iter().all(|r| r.target == "自身后方己方"));
            assert!(habetrot.iter().all(|r| r.condition.is_none()));
            assert!(habetrot.iter().all(|r| !r.state_modifiers.contains(&"自身在场期间".to_string())));
            assert!(habetrot.iter().all(|r| !r.state_modifiers.contains(&"入队即生效".to_string())));

            // Solomon S2: self-hosted trigger buff strips meaningless （含后排） from 触发者目标
            let solomon_s2 = parse_skill_by_id_in_dir(live_dir, 2578150).unwrap();
            let trig_row = solomon_s2.iter().find(|r| r.func_id == 23087).expect("solomon trigger row");
            assert_eq!(trig_row.target, "自身");
            let trig_cond = trig_row.condition.as_deref().unwrap_or("");
            assert!(trig_cond.contains("触发者目标:己方其他全体"), "got: {trig_cond}");
            assert!(!trig_cond.contains("含后排"), "must not show meaningless 含后排 on self-hosted trigger: {trig_cond}");

            // Solomon S3: 威力提升〔七骑士职阶〕 -> 对〔七骑士职阶〕特攻, 防御力提升〔七骑士职阶〕 -> 对〔七骑士职阶〕特防
            let solomon_s3 = parse_skill_by_id_in_dir(live_dir, 2579650).unwrap();
            let s3_labels: Vec<&str> = solomon_s3.iter().map(|r| r.label.as_str()).collect();
            assert!(s3_labels.contains(&"对〔七骑士职阶〕特攻"), "got: {:?}", s3_labels);
            assert!(s3_labels.contains(&"对〔七骑士职阶〕特防"), "got: {:?}", s3_labels);

            // Lord Logres S1: 解除强化耐性提升 must NOT show tautological 对〔强化状态〕
            let logres_s1 = parse_skill_by_id_in_dir(live_dir, 2583650).unwrap();
            let resist_row = logres_s1
                .iter()
                .find(|r| r.label.contains("解除强化耐性"))
                .expect("buff removal resist row");
            assert!(
                !resist_row.condition.as_deref().unwrap_or("").contains("对〔强化状态〕"),
                "must not show tautological 对〔强化状态〕: {:?}",
                resist_row.condition
            );

            // Beni-Enma S1 hidden skillRankUp: clear self-explanatory label, passive initializer skipped
            let beni_s1 = parse_skill_by_id_in_dir(live_dir, 2656575).unwrap();
            let beni_sru = beni_s1
                .iter()
                .find(|r| r.func_id == 23462)
                .expect("beni s1 dish cycle row");
            assert_eq!(beni_sru.target, "己方全体");
            assert_eq!(beni_sru.label, "本技能切换至下一阶段（全队共享）");

            let beni_passive = parse_skill_by_id_in_dir(live_dir, 2662650).unwrap();
            assert!(
                !beni_passive.iter().any(|r| r.func_id == 23535),
                "Beni-Enma passive must skip hidden battle-start skillRankUp init"
            );

            // DelayFunction timing must specify exact turn count (e.g. Lord Logres S3 -> 3回合后发动, Salome -> 7回合后发动)
            let logres_s3 = parse_skill_by_id_in_dir(live_dir, 2585148).unwrap();
            let delay_row = logres_s3
                .iter()
                .find(|r| r.func_id == 23146)
                .expect("logres delay row");
            assert_eq!(
                delay_row.trigger.as_ref().map(|t| t.timing.as_str()),
                Some("3回合后发动")
            );
            assert_eq!(delay_row.duration, None);

            let salome_s3 = parse_skill_by_id_in_dir(live_dir, 648550).unwrap();
            let salome_delay = salome_s3
                .iter()
                .find(|r| r.func_id == 3871)
                .expect("salome 7-turn delay row");
            assert_eq!(
                salome_delay.trigger.as_ref().map(|t| t.timing.as_str()),
                Some("7回合后发动")
            );

            let holy_king = parse_skill_by_id_in_dir(live_dir, 990305).unwrap();
            assert_eq!(holy_king[0].target, "己方全体（含后排）");
            assert!(holy_king[0].state_modifiers.contains(&"入队即生效".to_string()));
        }
    }

    #[test]
    fn wiki_skill_gap_closure_unit_tests() {
        let mut mappings: HashMap<String, HashMap<String, HashMap<String, String>>> = HashMap::new();
        mappings.insert(
            "trait".to_string(),
            HashMap::from([
                ("2002".to_string(), HashMap::from([("CN".to_string(), "龙".to_string())])),
                ("2019".to_string(), HashMap::from([("CN".to_string(), "魔性".to_string())])),
            ]),
        );
        mappings.insert(
            "war_names".to_string(),
            HashMap::from([(
                "非霊長生存圏 ツングースカ・サンクチュアリ".to_string(),
                HashMap::from([("CN".to_string(), "非灵长生存圈 通古斯卡·圣域".to_string())]),
            )]),
        );
        mappings.insert(
            "skill_names".to_string(),
            HashMap::from([
                (
                    "真打・虎徹 A".to_string(),
                    HashMap::from([("CN".to_string(), "真打·虎彻 A".to_string())]),
                ),
                (
                    "威力アップ【3000万DL記念】".to_string(),
                    HashMap::from([("CN".to_string(), "威力提升【3000万DL纪念】".to_string())]),
                ),
            ]),
        );
        mappings.insert(
            "costume_names".to_string(),
            HashMap::from([(
                "白の虎徹".to_string(),
                HashMap::from([("CN".to_string(), "白之虎彻".to_string())]),
            )]),
        );

        let const_data = json!({
            "battlePoints": {
                "705300": {
                    "id": 705300,
                    "name": "まんぷくゲージ",
                    "flags": ["battlePointCheckAsPercentage"],
                    "phases": [
                        {"phase": 0, "value": -1},
                        {"phase": 3, "value": 750, "name": "八分目"},
                        {"phase": 1, "value": 0, "name": "空腹"},
                        {"phase": 4, "value": 1000, "name": "満腹"},
                        {"phase": 2, "value": 500, "name": "五分目"}
                    ],
                    "svts": [{"svtId": -1, "individuality": [[{"id": 10042}]]}]
                }
            }
        });

        let lookup = RawLookupCache {
            data_version: 0,
            base_skills: HashMap::new(),
            base_tds: HashMap::new(),
            base_functions: HashMap::new(),
            mappings,
            const_data,
            class_boards: Vec::new(),
            grand_graphs: Vec::new(),
            wiki_servants: HashMap::new(),
            wiki_ces: HashMap::new(),
            wiki_ccs: HashMap::new(),
            items_by_indiv: HashMap::new(),
            battle_point_names: HashMap::from([(705300, "满腹槽".to_string())]),
            quest_names: HashMap::from([(94052299, "强化关卡 2".to_string())]),
            quest_names_untranslated: HashSet::new(),
            quest_opened_at: HashMap::from([(94052299, 1597051800)]),
            quest_release: HashMap::from([(
                94052299,
                HashMap::from([
                    ("JP".to_string(), 1597051800),
                    ("CN".to_string(), 1628586000),
                    ("NA".to_string(), 1657324800),
                ]),
            )]),
            servants_by_id: HashMap::from([(
                100100,
                ("阿尔托莉雅·潘德拉贡".to_string(), "Saber".to_string()),
            )]),
            event_meta: HashMap::new(),
            skill_priority: HashMap::new(),
            td_priority: HashMap::new(),
            entity_trait_ids: HashSet::new(),
            field_trait_ids: HashSet::new(),
        };

        // 1. actIndividuality: servant + class AND negative trait exclusion
        let sk_svt_act = json!({
            "id": 990338,
            "actIndividuality": [{"id": 100100}]
        });
        assert_eq!(
            parse_skill_cast_conditions(&sk_svt_act, &lookup),
            vec!["仅阿尔托莉雅·潘德拉贡(Saber)装备时生效"]
        );

        let sk_trait_act = json!({
            "id": 990339,
            "actIndividuality": [{"id": 2002}, {"id": 2019, "negative": true}],
            "script": {"NP_HIGHER": [100]}
        });
        assert_eq!(
            parse_skill_cast_conditions(&sk_trait_act, &lookup),
            vec!["仅持有龙/非魔性特性时生效", "NP≥100%"]
        );

        // 2. battlePoints sorting, phase > 0 filtering, percentage display, and localized phase name
        let svt_beni = json!({
            "id": 705300,
            "traits": [{"id": 10042}]
        });
        let bps = parse_servant_battle_points(&svt_beni, &lookup, "cn");
        assert_eq!(bps.len(), 1);
        assert_eq!(bps[0].name, "满腹槽");
        assert!(bps[0].is_percentage);
        assert_eq!(bps[0].phases.iter().map(|p| p.phase).collect::<Vec<_>>(), vec![1, 2, 3, 4]);
        assert_eq!(
            bps[0].phases.iter().map(|p| p.display_value.as_str()).collect::<Vec<_>>(),
            vec!["0%", "50%", "75%", "100%"]
        );
        assert_eq!(bps[0].phases[3].name, "满腹");

        // 3. questRelease dates for CN, NA, and JP (no duplicate on JP)
        let sk_ref = json!({"condQuestId": 94052299, "condLimitCount": 1});
        let uc_cn = parse_skill_unlock_condition(Some(&sk_ref), &lookup, "cn").unwrap();
        assert_eq!(uc_cn.jp_release_date.as_deref(), Some("2020-08-10"));
        assert_eq!(uc_cn.region_release_date.as_deref(), Some("2021-08-10"));
        assert_eq!(uc_cn.region_release_region.as_deref(), Some("CN"));

        let uc_na = parse_skill_unlock_condition(Some(&sk_ref), &lookup, "na").unwrap();
        assert_eq!(uc_na.jp_release_date.as_deref(), Some("2020-08-10"));
        assert_eq!(uc_na.region_release_date.as_deref(), Some("2022-07-09"));
        assert_eq!(uc_na.region_release_region.as_deref(), Some("NA"));

        let uc_jp = parse_skill_unlock_condition(Some(&sk_ref), &lookup, "jp").unwrap();
        assert_eq!(uc_jp.jp_release_date.as_deref(), Some("2020-08-10"));
        assert_eq!(uc_jp.region_release_date, None);

        // 4. ascensionAdd.overwriteSkillName with costume id=11 lookup inside profile.costume
        let svt_kondo = json!({
            "id": 106400,
            "ascensionAdd": {
                "overwriteSkillName": {
                    "ascension": {
                        "3": [{"id": 2563550, "value": "真打・虎徹 A"}],
                        "4": [{"id": 2563550, "value": "真打・虎徹 A"}]
                    },
                    "costume": {
                        "11": [{"id": 2563550, "value": "真打・虎徹 A"}]
                    }
                }
            },
            "profile": {
                "costume": {
                    "106430": {"id": 11, "shortName": "白の虎徹"}
                }
            }
        });
        let ow_map = parse_skill_overwrite_name_variants(&svt_kondo, &lookup, "cn");
        let vars = ow_map.get(&2563550).expect("missing overwrite variant");
        assert_eq!(vars.len(), 1);
        assert_eq!(vars[0].name, "真打·虎彻 A");
        assert!(!vars[0].name_untranslated);
        assert_eq!(vars[0].cond_summary.as_deref(), Some("灵基 3&4 · 灵衣「白之虎彻」"));

        // 5. event_names -> war_names fallback & buff_names -> skill_names fallback
        let (ev_cn, ev_hit) =
            translate_event_name_for_region(&lookup.mappings, "非霊長生存圏 ツングースカ・サンクチュアリ", "cn");
        assert!(ev_hit);
        assert_eq!(ev_cn, "非灵长生存圈 通古斯卡·圣域");

        let bf_extra = json!({
            "funcId": 9999,
            "funcType": "addState",
            "buffs": [{"id": 1, "name": "威力アップ【3000万DL記念】", "type": "upDamage"}]
        });
        assert_eq!(func_label_cn(&bf_extra, &lookup), "威力提升【3000万DL纪念】");

        // 6. Enemy-only mirror (target=self, team=enemy) filtered, player-side kept
        assert!(is_enemy_only_func("self", "enemy"));
        assert!(!is_enemy_only_func("self", "player"));
    }

    fn empty_test_lookup() -> RawLookupCache {
        let mut mappings: HashMap<String, HashMap<String, HashMap<String, String>>> = HashMap::new();
        mappings.insert(
            "trait".to_string(),
            HashMap::from([
                ("2001".to_string(), HashMap::from([("CN".to_string(), "神性".to_string())])),
                ("2002".to_string(), HashMap::from([("CN".to_string(), "龙".to_string())])),
                ("2005".to_string(), HashMap::from([("CN".to_string(), "骑乘".to_string())])),
                ("2019".to_string(), HashMap::from([("CN".to_string(), "魔性".to_string())])),
                ("2040".to_string(), HashMap::from([("CN".to_string(), "猛兽".to_string())])),
                ("2632".to_string(), HashMap::from([("CN".to_string(), "动物科".to_string())])),
                ("2821".to_string(), HashMap::from([("CN".to_string(), "夏".to_string())])),
                ("3004".to_string(), HashMap::from([("CN".to_string(), "强化".to_string())])),
                ("3005".to_string(), HashMap::from([("CN".to_string(), "弱化".to_string())])),
                ("3011".to_string(), HashMap::from([("CN".to_string(), "毒".to_string())])),
                ("3012".to_string(), HashMap::from([("CN".to_string(), "灼伤".to_string())])),
                ("3013".to_string(), HashMap::from([("CN".to_string(), "诅咒".to_string())])),
                ("10000".to_string(), HashMap::from([("CN".to_string(), "诺亚除外".to_string())])),
            ]),
        );
        mappings.insert(
            "field_trait".to_string(),
            HashMap::from([
                ("940001".to_string(), HashMap::from([("CN".to_string(), "水边".to_string())])),
                ("940002".to_string(), HashMap::from([("CN".to_string(), "阳光照射".to_string())])),
            ]),
        );
        mappings.insert(
            "costume_names".to_string(),
            HashMap::from([(
                "オルテナウス".to_string(),
                HashMap::from([("CN".to_string(), "奥特瑙斯".to_string())]),
            )]),
        );
        RawLookupCache {
            data_version: 0,
            base_skills: HashMap::new(),
            base_tds: HashMap::new(),
            base_functions: HashMap::new(),
            mappings,
            const_data: Value::Null,
            class_boards: Vec::new(),
            grand_graphs: Vec::new(),
            wiki_servants: HashMap::new(),
            wiki_ces: HashMap::new(),
            wiki_ccs: HashMap::new(),
            items_by_indiv: HashMap::new(),
            battle_point_names: HashMap::new(),
            quest_names: HashMap::new(),
            quest_names_untranslated: HashSet::new(),
            quest_opened_at: HashMap::new(),
            quest_release: HashMap::new(),
            servants_by_id: HashMap::from([(
                204500,
                ("美露莘".to_string(), "Lancer".to_string()),
            )]),
            event_meta: HashMap::from([(
                80500,
                EventBrief {
                    name: "泳装活动2026".to_string(),
                    name_untranslated: false,
                    started_at: 0,
                    ended_at: 0,
                    war_ids: Vec::new(),
                },
            )]),
            skill_priority: HashMap::new(),
            td_priority: HashMap::new(),
            entity_trait_ids: HashSet::new(),
            field_trait_ids: HashSet::new(),
        }
    }

    #[test]
    fn chaldea_parity_p0_1_2_3_4_5() {
        let mut lookup = empty_test_lookup();

        // P0-1: Negative Rate (-1000, -800, with TriggeredFuncPosition) + IgnoreResistance
        lookup.base_functions.insert(
            101,
            json!({
                "funcId": 101, "funcType": "addState", "funcTargetType": "enemy", "funcTargetTeam": "playerAndEnemy",
                "buffs": [{"id": 1, "name": "", "type": "downDefence"}]
            }),
        );
        let sk_rate = json!({
            "id": 1,
            "functions": [
                {"funcId": 101, "svals": [{"Rate": -1000, "Turn": 3, "Value": 200}]},
                {"funcId": 101, "svals": [{"Rate": -800, "Turn": 3, "Value": 200, "IgnoreResistance": 1}]},
                {"funcId": 101, "svals": [{"Rate": -1000, "Turn": 3, "Value": 200, "TriggeredFuncPosition": 1}]},
                {"funcId": 101, "svals": [{"Rate": 1000, "Turn": 3, "Value": 200, "CheckOverChargeStageRange": ["1<=", "<=4"]}]},
                {"funcId": 101, "svals": [{"Rate": 5000, "Turn": 3, "Value": 200}]}
            ]
        });
        let r_rate = build_skill_effects(&sk_rate, &lookup, false);
        assert_eq!(r_rate.len(), 5);
        assert_eq!(r_rate[0].condition.as_deref(), Some("前置效果成功时"));
        assert_eq!(r_rate[0].rate, None);
        assert_eq!(r_rate[1].condition.as_deref(), Some("前置效果成功时"));
        assert_eq!(r_rate[1].rate.as_deref(), Some("赋予率80%"));
        assert!(r_rate[1].state_modifiers.contains(&"无视耐性".to_string()));
        assert_eq!(r_rate[2].condition.as_deref(), Some("第1效果发动时"));
        assert!(!r_rate[2].condition.as_deref().unwrap().contains("前置效果成功时"));
        // P0-2: CheckOverChargeStageRange 0-based -> 1-based
        assert_eq!(r_rate[3].condition.as_deref(), Some("OC2~5"));
        assert_eq!(r_rate[4].rate.as_deref(), Some("赋予率500%"));

        // P0-3: breakAvoidance = 必中, pierceInvincible = 无敌贯通
        let bf_sure = json!({"funcId": 102, "funcType": "addState", "buffs": [{"id": 2, "name": "", "type": "breakAvoidance"}]});
        let bf_pierce = json!({"funcId": 103, "funcType": "addState", "buffs": [{"id": 3, "name": "", "type": "pierceInvincible"}]});
        assert_eq!(func_label_cn(&bf_sure, &lookup), "必中");
        assert_eq!(func_label_cn(&bf_pierce, &lookup), "无敌贯通");

        // P0-4: Trait/Field/SubAttribute/CardType buffs NOT dropped + resolved; genuine empty dummy dropped
        for (fid, btype, bvals) in [
            (201, "addIndividuality", json!([])),
            (202, "addIndividuality", json!([{"id": 2019}])),
            (203, "subIndividuality", json!([])),
            (204, "fieldIndividuality", json!([])),
            (205, "subFieldIndividuality", json!([])),
            (206, "toFieldChangeField", json!([])),
            (207, "overwriteSubattribute", json!([])),
            (208, "overwriteSvtCardType", json!([])),
        ] {
            lookup.base_functions.insert(
                fid,
                json!({
                    "funcId": fid, "funcType": "addState", "funcTargetType": "self", "funcTargetTeam": "playerAndEnemy",
                    "buffs": [{"id": fid, "name": "", "type": btype, "vals": bvals}]
                }),
            );
        }
        let sk_p04 = json!({
            "id": 2,
            "functions": [
                {"funcId": 201, "svals": [{"Rate": 1000, "ShowState": -1, "Value": 2002, "Turn": 3}]},
                {"funcId": 202, "svals": [{"Rate": 1000, "ShowState": -1, "Value": 0, "Turn": 3}]},
                {"funcId": 201, "svals": [{"Rate": 1000, "ShowState": -1, "Value": 9999, "AddIndividualtyList": [2040], "Turn": 3}]},
                {"funcId": 201, "svals": [{"Rate": 1000, "ShowState": -1, "Value": 0, "Turn": 3}]}, // empty dummy -> skipped!
                {"funcId": 203, "svals": [{"Rate": 1000, "Value": 2001, "Turn": 3}]},
                {"funcId": 204, "svals": [{"Rate": 1000, "Value": 940001, "Turn": 3}]},
                {"funcId": 205, "svals": [{"Rate": 1000, "TargetList": [940001, 940002], "Turn": 3}]},
                {"funcId": 206, "svals": [{"Rate": 1000, "FieldIndividuality": [940001], "Turn": 3}]},
                {"funcId": 207, "svals": [{"Rate": 1000, "Value": 4, "Turn": 3}]},
                {"funcId": 208, "svals": [{"Rate": 1000, "Value": 1, "Turn": 3}]}
            ]
        });
        let r_p04 = build_skill_effects(&sk_p04, &lookup, false);
        assert_eq!(r_p04.len(), 9, "empty dummy marker must be dropped while all 9 real buffs stay");
        assert_eq!(r_p04[0].values, vec!["赋予特性〔龙〕"]);
        assert_eq!(r_p04[1].values, vec!["赋予特性〔魔性〕"]); // guessTrait from buff.vals
        assert_eq!(r_p04[2].values, vec!["赋予特性〔猛兽〕"]); // guessTrait from AddIndividualtyList when Value=9999
        assert_eq!(r_p04[3].values, vec!["解除特性〔神性〕"]);
        assert_eq!(r_p04[4].values, vec!["场地特性〔水边〕"]);
        assert_eq!(r_p04[5].values, vec!["解除场地特性〔水边/阳光照射〕"]);
        assert_eq!(r_p04[6].values, vec!["变更为〔水边〕场地"]);
        assert_eq!(r_p04[7].values, vec!["副属性变更为〔星〕"]);
        assert_eq!(r_p04[8].values, vec!["变为Arts"]);

        // P0-5: numeric units & missing BuffType / FuncType
        assert_eq!(format_single_primary_val("addState", "limitMaxNp", 20000), "200%");
        assert_eq!(format_single_primary_val("addState", "limitMinNp", 5000), "50%");
        assert_eq!(primary_metric_spec("addState", "limitMaxNp").3, 100);
        for flat_bt in [
            "shiftGuts",
            "downGutsHp",
            "addBaseHp",
            "subFixedSelfdamage",
            "addSpecialdamage",
            "subSpecialdamage",
            "addFuncHpReduce",
            "subFuncHpReduce",
            "upActionCount",
            "downActionCount",
            "extendActionCount",
        ] {
            assert_eq!(primary_metric_spec("addState", flat_bt).3, 1, "flat buff {flat_bt} must have divisor 1");
            assert_eq!(format_single_primary_val("addState", flat_bt, 1000), "1000", "flat buff {flat_bt} must not become %");
        }
        assert_eq!(format_single_primary_val("addState", "upNpturnval", 1), "充能+1");
        assert_eq!(format_single_primary_val("addState", "shiftGutsRatio", 500), "50%");
        assert_eq!(format_single_primary_val("addState", "gutsRatio", 500), "50%");
        assert_eq!(format_single_primary_val("lossHpPer", "", 200), "20%");
        assert_eq!(format_single_primary_val("shortenBuffturn", "", 2), "-2回合");
        assert_eq!(format_single_primary_val("damageFuncType164", "", 4000), "400%");
        assert_eq!(format_single_primary_val("damageFuncType165", "", 6000), "600%");

        // Value~Value2 range for damageValue / lossHpPer
        let m_dmg_rng = extract_primary_value_metric(
            "damageValue",
            "",
            &[json!({"Value": 1000, "Value2": 2500}).as_object().unwrap().clone()],
            false,
            None,
        )
        .unwrap();
        assert_eq!(m_dmg_rng.values, vec!["1000~2500"]);
        let m_hp_rng = extract_primary_value_metric(
            "lossHpPer",
            "",
            &[json!({"Value": 100, "Value2": 300}).as_object().unwrap().clone()],
            false,
            None,
        )
        .unwrap();
        assert_eq!(m_hp_rng.values, vec!["10%~30%"]);
    }

    #[test]
    fn chaldea_parity_p0_6_triggers_counter_substitute_enemy_flip_and_additional_skill() {
        let mut lookup = empty_test_lookup();

        // Trigger timing casing & all newly added *Function labels
        assert_eq!(trigger_timing_cn("wavestartFunction"), "波次开始触发");
        assert_eq!(trigger_timing_cn("battlestartFunction"), "战斗开始触发");
        for bt in [
            "gutsBeforeFunction",
            "multiDeadFunction",
            "multiGutsFunction",
            "multiGutsBeforeFunction",
            "stepInAfterFunction",
            "comboStartFunction",
            "comboEndFunction",
            "wavestartAnimationBeforeFunction",
            "otherTreasureDevicePreBeforeFunction",
            "attackPhaseStartFunction",
            "selfturnprogressFunction",
            "skillAfterFunctionMainOnly",
            "treasureDeviceAfterFunctionMainOnly",
            "classboardCommandSpellAfterFunction",
        ] {
            assert_ne!(trigger_timing_cn(bt), "触发效果", "missing timing label for {bt}");
        }

        // Base funcs for sub-skills & counter TD
        lookup.base_functions.insert(
            301,
            json!({"funcId": 301, "funcType": "damageNp", "funcTargetType": "enemy", "funcTargetTeam": "playerAndEnemy", "buffs": []}),
        );
        lookup.base_functions.insert(
            302,
            json!({"funcId": 302, "funcType": "addState", "funcTargetType": "self", "funcTargetTeam": "playerAndEnemy", "buffs": [{"id": 302, "name": "", "type": "counterFunction"}]}),
        );
        lookup.base_functions.insert(
            303,
            json!({"funcId": 303, "funcType": "addState", "funcTargetType": "self", "funcTargetTeam": "playerAndEnemy", "buffs": [{"id": 303, "name": "", "type": "substituteInstantDeath"}]}),
        );
        lookup.base_functions.insert(
            304,
            json!({"funcId": 304, "funcType": "generateBattleSkillDrop", "funcTargetType": "self", "funcTargetTeam": "playerAndEnemy", "buffs": []}),
        );
        lookup.base_functions.insert(
            305,
            json!({"funcId": 305, "funcType": "addState", "funcTargetType": "enemy", "funcTargetTeam": "playerAndEnemy", "buffs": [{"id": 305, "name": "", "type": "deadFunction"}]}),
        );
        lookup.base_functions.insert(
            306,
            json!({"funcId": 306, "funcType": "gainNp", "funcTargetType": "self", "funcTargetTeam": "enemy", "buffs": []}),
        );
        lookup.base_functions.insert(
            307,
            json!({"funcId": 307, "funcType": "gainHp", "funcTargetType": "self", "funcTargetTeam": "playerAndEnemy", "buffs": []}),
        );

        lookup.base_tds.insert(
            900100,
            json!({
                "id": 900100, "name": "CounterNP",
                "functions": [{"funcId": 301, "svals": [{"Rate": 1000, "Value": 9000}]}]
            }),
        );
        lookup.base_skills.insert(
            5001,
            json!({"id": 5001, "name": "SubHeal", "functions": [{"funcId": 307, "svals": [{"Value": 1000}, {"Value": 2000}]}]}),
        );
        lookup.base_skills.insert(
            5002,
            json!({"id": 5002, "name": "ResistHeal", "functions": [{"funcId": 307, "svals": [{"Value": 500}]}]}),
        );
        lookup.base_skills.insert(
            5003,
            json!({"id": 5003, "name": "EnemyOnDead", "functions": [{"funcId": 306, "svals": [{"Value": 2000}]}]}),
        );

        let sk = json!({
            "id": 10,
            "functions": [
                // 1) counterFunction with UseAttack = 1 -> card counter
                {"funcId": 302, "svals": [{"Rate": 1000, "Turn": 3, "UseAttack": 1, "CounterId": 2}]},
                // 2) counterFunction with UseTreasureDevice = 1 -> resolves from base_tds with OC3 hint
                {"funcId": 302, "svals": [{"Rate": 1000, "Turn": 3, "UseTreasureDevice": 1, "CounterId": 900100, "CounterLv": 1, "CounterOc": 3}]},
                // 3) substituteInstantDeath -> expands both SubstituteSkillId & ResistSkillId
                {"funcId": 303, "svals": [{"Rate": 1000, "SubstituteSkillId": 5001, "SubstituteSkillLv": 2, "SubstituteRate": 500, "ResistSkillId": 5002}]},
                // 4) generateBattleSkillDrop -> expands Value skill
                {"funcId": 304, "svals": [{"Rate": 1000, "Value": 5001, "Value2": 2}]},
                // 5) Enemy-target trigger buff: sub-skill has funcTargetType="self", funcTargetTeam="enemy" -> MUST NOT be dropped!
                {"funcId": 305, "svals": [{"Rate": 1000, "Value": 5003, "Value2": 1}]}
            ],
            // 6) script.additionalSkillId with varying per-level IDs & aligned additionalSkillLv
            "script": {
                "additionalSkillId": [5001, 5001, 5002],
                "additionalSkillLv": [1, 2, 1]
            }
        });
        let rows = build_skill_effects(&sk, &lookup, false);
        assert_eq!(rows[0].values, vec!["以Buster指令卡反击"]);
        assert!(rows[0].trigger.is_none());

        let td_trig = rows[1].trigger.as_ref().expect("counter TD trigger");
        assert_eq!(td_trig.state, "resolved");
        assert!(td_trig.timing.contains("OC3"));
        assert_eq!(rows[1].sub_effects.len(), 1);
        assert_eq!(rows[1].sub_effects[0].values, vec!["900%"]);

        assert_eq!(rows[2].sub_effects.len(), 2);
        assert_eq!(rows[2].sub_effects[0].values, vec!["2000"]);
        assert_eq!(rows[2].sub_effects[1].values, vec!["500"]);

        assert_eq!(rows[3].sub_effects.len(), 1);
        assert_eq!(rows[3].sub_effects[0].values, vec!["2000"]);

        // Enemy perspective flip kept the sub-effect!
        assert_eq!(rows[4].sub_effects.len(), 1);
        assert_eq!(rows[4].sub_effects[0].values, vec!["20%"]);

        // Aligned additionalSkillId: 5001 got [1, 2] -> ["1000", "2000"], 5002 got [1] -> ["500"]
        let add_rows: Vec<&SkillEffectRow> = rows.iter().filter(|r| r.func_type == "additionalSkill").collect();
        assert_eq!(add_rows.len(), 2);
        assert_eq!(add_rows[0].trigger.as_ref().unwrap().levels, vec![1, 2]);
        assert_eq!(add_rows[0].sub_effects[0].values, vec!["1000", "2000"]);
        assert_eq!(add_rows[1].trigger.as_ref().unwrap().levels, vec![1]);
        assert_eq!(add_rows[1].sub_effects[0].values, vec!["500"]);
    }

    #[test]
    fn chaldea_parity_p1_7_8_9_10_conditions_np_multibuff_depend_and_class_relation() {
        let mut lookup = empty_test_lookup();

        // P1-7: ParamAdd*, SnapShot*, Noah funcId 201, CondParam*, ParamAddMaxCount derivation
        lookup.base_functions.insert(
            201,
            json!({"funcId": 201, "funcType": "addState", "funcTargetType": "self", "funcTargetTeam": "playerAndEnemy", "buffs": [{"id": 1, "name": "", "type": "upCriticaldamage"}]}),
        );
        let sk_p17 = json!({
            "id": 20,
            "functions": [
                {
                    "funcId": 201,
                    "svals": [{
                        "Rate": 1000, "Value": 200, "ParamAddValue": 100, "ParamAddMaxValue": 500,
                        "ParamAddSelfIndividuality": [2002],
                        "SnapShotParamAddOpIndv": [2019]
                    }]
                },
                {
                    "funcId": 201,
                    "svals": [{
                        "Rate": 1000, "Value": 300,
                        "ParamAddSelfIndividualityAndCheck": [[2005, -10000], [2632, -10000], [2821, -10000]],
                        "ParamAddIndividualityTargetType": 3
                    }]
                },
                {
                    "funcId": 201,
                    "svals": [{
                        "Rate": 1000, "Value": 100, "CondParamAddType": 2,
                        "CondParamAddTargetId": [1, 2], "CondParamAddValue": 50, "CondParamAddMaxValue": 500
                    }]
                }
            ]
        });
        let r_p17 = build_skill_effects(&sk_p17, &lookup, false);
        assert!(r_p17[0].values[0].contains("5层"), "derived ParamAddMaxCount: {}", r_p17[0].values[0]);
        assert!(r_p17[0].condition.as_deref().unwrap().contains("按自身〔龙〕数量"));
        assert!(r_p17[0].condition.as_deref().unwrap().contains("[快照]按敌方〔魔性〕数量"));
        assert!(r_p17[1].condition.as_deref().unwrap().contains("按己方全体"));
        assert!(r_p17[2].condition.as_deref().unwrap().contains("Saber/Archer"));
        assert!(r_p17[2].condition.as_deref().unwrap().contains("最大10"));

        // P1-8: damageNpAndOrCheckIndividuality 2D string & array, damageNpIndividualSum Target scope, gainNp*Sum Value2 scope
        let bf_andor = json!({"funcId": 401, "funcType": "damageNpAndOrCheckIndividuality", "funcTargetType": "enemyAll", "funcTargetTeam": "playerAndEnemy", "buffs": []});
        let bf_indsum = json!({"funcId": 402, "funcType": "damageNpIndividualSum", "funcTargetType": "enemy", "funcTargetTeam": "playerAndEnemy", "buffs": []});
        let bf_gnp_sum = json!({"funcId": 403, "funcType": "gainNpIndividualSum", "funcTargetType": "self", "funcTargetTeam": "playerAndEnemy", "traitVals": [2002], "buffs": []});
        let bf_gnp_buf = json!({"funcId": 404, "funcType": "gainNpBuffIndividualSum", "funcTargetType": "self", "funcTargetTeam": "playerAndEnemy", "traitVals": [3011], "buffs": []});
        for bf in [bf_andor, bf_indsum, bf_gnp_sum, bf_gnp_buf] {
            lookup.base_functions.insert(bf["funcId"].as_i64().unwrap(), bf);
        }
        let td_p18 = json!({
            "id": 900200,
            "functions": [
                {"funcId": 401, "svals": [{"Value": 4000, "Correction": 1500, "AndOrCheckIndividualityList": "2001/2002|2019/2040"}]},
                {"funcId": 402, "svals": [{"Value": 6000, "Target": 0, "TargetList": [2001], "Value2": 1000, "Correction": 200}]},
                {"funcId": 403, "svals": [{"Value": 1000, "Value2": 3}]},
                {"funcId": 404, "svals": [{"Value": 1000, "Value2": 2}]}
            ]
        });
        let r_p18 = build_skill_effects(&td_p18, &lookup, true);
        let sp_andor = r_p18.iter().find(|r| r.label == "特攻倍率" && r.func_id == 401).unwrap();
        assert_eq!(sp_andor.condition.as_deref(), Some("对〔(神性·龙) / (魔性·猛兽)〕特攻"));
        let sp_sum = r_p18.iter().find(|r| r.label == "特攻倍率" && r.func_id == 402).unwrap();
        assert_eq!(sp_sum.condition.as_deref(), Some("按自身〔神性〕数量特攻"));
        let r_gnp_sum = r_p18.iter().find(|r| r.func_id == 403).unwrap();
        assert!(r_gnp_sum.condition.as_deref().unwrap().contains("按敌我全体〔龙〕数量"));
        let r_gnp_buf = r_p18.iter().find(|r| r.func_id == 404).unwrap();
        assert!(r_gnp_buf.condition.as_deref().unwrap().contains("按目标〔毒〕数量"));

        // P1-9 & P1-10: subState traitVals, overwriteTvals, EventId on non-CE, condBuffValue int buffType + % base,
        // multi-buff, DependFuncId with OC, class relation grouping
        lookup.base_functions.insert(
            501,
            json!({
                "funcId": 501, "funcType": "subState", "funcTargetType": "enemy", "funcTargetTeam": "playerAndEnemy",
                "traitVals": [3004], "overWriteTvalsList": [[2001, 2002], [2019]], "buffs": []
            }),
        );
        lookup.base_functions.insert(
            502,
            json!({
                "funcId": 502, "funcType": "addState", "funcTargetType": "self", "funcTargetTeam": "playerAndEnemy",
                "buffs": [
                    {
                        "id": 5021, "name": "", "type": "upAtk",
                        "script": {
                            "TargetIndiv": 2002,
                            "useFirstTimeInTurn": 1,
                            "fromMasterEquip": 1,
                            "INDIVIDUALITIE": 2001,
                            "individualityCondTargetType": 1,
                            "condBuffValue": [{"buffType": 9, "valueCondTargetType": 1, "condValue": ">=200"}]
                        }
                    },
                    {"id": 5022, "name": "", "type": "upDefence"}
                ]
            }),
        );
        lookup.base_functions.insert(
            503,
            json!({"funcId": 503, "funcType": "transformServant", "funcTargetType": "self", "funcTargetTeam": "playerAndEnemy", "buffs": []}),
        );
        lookup.base_functions.insert(
            504,
            json!({"funcId": 504, "funcType": "extendSkill", "funcTargetType": "self", "funcTargetTeam": "playerAndEnemy", "buffs": []}),
        );
        lookup.base_functions.insert(
            505,
            json!({"funcId": 505, "funcType": "addState", "funcTargetType": "self", "funcTargetTeam": "playerAndEnemy", "buffs": [{"id": 505, "name": "", "type": "upAtk"}]}),
        );
        let sk_p19 = json!({
            "id": 30,
            "functions": [
                {
                    "funcId": 501,
                    "svals": [{
                        "Rate": 1000, "Value": 1,
                        "FuncCheckTargetIndividualityTargetType": 3,
                        "FuncCheckTargetIndividualityCountHigher": 2,
                        "FunctionTriggerActorTargetFlag": 5,
                        "CommonReleaseId": 9999
                    }]
                },
                {
                    "funcId": 502,
                    "svals": [{
                        "Rate": 1000, "Value": 200, "EventId": 80500,
                        "TriggeredTargetHpRange": "1000<=/<=5000",
                        "TriggeredFieldCountTarget": 1, "TriggeredFieldCountRange": "2<",
                        "ActMasterGenderType": 2, "FieldBuffApplyTarget": 1,
                        "AddLinkageTargetIndividualty": 2002,
                        "DependFuncId": 505, "DependFuncVals": {"Rate": 1000, "Value": 100}
                    }],
                    "svals2": [{"DependFuncVals": {"Rate": 1000, "Value": 300}}]
                },
                {"funcId": 503, "svals": [{"Value": 204500, "SetLimitCount": 3}]},
                {"funcId": 504, "svals": [{"Value": 1, "Value2": 2}]}
            ]
        });
        let r_p19 = build_skill_effects(&sk_p19, &lookup, true);
        let c0 = r_p19[0].condition.as_deref().unwrap();
        assert!(c0.contains("解除对象〔强化〕"));
        assert!(c0.contains("(己方全体)仅〔(神性·龙) / 魔性〕≥2"));
        assert!(c0.contains("触发者目标:自身/敌方全体"));
        assert!(c0.contains("需满足特定条件"));

        // Multi-buff emitted 2 rows for func 502!
        let rows_502: Vec<&SkillEffectRow> = r_p19.iter().filter(|r| r.func_id == 502).collect();
        assert_eq!(rows_502.len(), 2);
        let c1 = rows_502[0].condition.as_deref().unwrap();
        assert!(c1.contains("活动〔泳装活动2026〕限定"));
        assert!(c1.contains("发动时HP1000~5000"));
        assert!(c1.contains("敌方全体数量≥2"));
        assert!(c1.contains("女御主"));
        assert!(c1.contains("场地适用:己方"));
        assert!(c1.contains("联动对象〔龙〕"));
        assert!(c1.contains("目标特性〔龙〕"));
        assert!(c1.contains("比他人先使用技能时"));
        assert!(c1.contains("来自御主技能"));
        assert!(c1.contains("(己方全体)持有〔神性〕"));
        assert!(c1.contains("状态条件:己方全体:攻击力提升>=20%"));
        // DependFuncId on non-absorb func with OC svals2 forwarded!
        assert_eq!(rows_502[0].sub_effects.len(), 1);
        assert_eq!(rows_502[0].sub_effects[0].values, vec!["10%", "30%"]);

        // transformServant & extendSkill slot
        let r_tf = r_p19.iter().find(|r| r.func_id == 503).unwrap();
        assert_eq!(r_tf.values, vec!["变身为 美露莘（再临3）"]);
        let r_ext = r_p19.iter().find(|r| r.func_id == 504).unwrap();
        assert!(r_ext.condition.as_deref().unwrap().contains("仅技能2"));

        // Class relation grouping: 4 classes with 4 distinct rates must ALL be shown!
        let bf_cls = json!({
            "buffs": [{
                "script": {
                    "relationId": {
                        "atkSide": {
                            "ruler": {
                                "saber": {"damageRate": 1500},
                                "archer": {"damageRate": 2000},
                                "lancer": {"damageRate": 1200},
                                "caster": {"damageRate": 500}
                            }
                        }
                    }
                }
            }]
        });
        let cls_sum = format_class_relation_summary(&bf_cls).unwrap();
        assert!(cls_sum.contains("150%"));
        assert!(cls_sum.contains("200%"));
        assert!(cls_sum.contains("120%"));
        assert!(cls_sum.contains("50%"));
    }

    #[test]
    fn chaldea_parity_p1_11_and_p2_4_detail_np_transform_cast_costume_select() {
        let mut lookup = empty_test_lookup();

        // 1. translate_detail_text_with_hit substitutes {{1:Value:m}}
        let sk_tpl = json!({
            "unmodifiedDetail": "攻击力提升{{1:Value:m}}%",
            "functions": [{"funcId": 1, "svals": [{"Value": 250}]}]
        });
        let (det, _) = translate_detail_text_with_hit(&lookup.mappings, "skill_detail", &sk_tpl, "cn");
        assert_eq!(det, "攻击力提升25%");

        // 2. build_np_detail prefers np_ref.card & np_ref.damage + warns on missing 4007 / card trait
        lookup.base_tds.insert(
            8001,
            json!({
                "id": 8001, "name": "TestNP", "card": 2, "rank": "EX", "type": "対軍宝具",
                "npDistribution": [33, 67],
                "effectFlags": ["attackEnemyAll"],
                "individuality": [4001], // missing 4007 (cardNP) AND missing 4003 (Quick from np_ref override!)
                "functions": []
            }),
        );
        let np_ref = json!({"id": 8001, "card": 3, "damage": [10, 20, 30, 40]});
        let np_d = build_np_detail(&np_ref, &[], &lookup, "cn").unwrap();
        assert_eq!(np_d.card, 3);
        assert_eq!(np_d.np_hits, 4);
        assert_eq!(np_d.np_distribution, vec![10, 20, 30, 40]);
        assert!(np_d.script_notes.iter().any(|n| n.contains("〔宝具〕")));
        assert!(np_d.script_notes.iter().any(|n| n.contains("〔Quick〕")));

        // 3. collect_transform_target_ids finds transform inside SkillRankUp AND triggered sub-skills
        lookup.base_functions.insert(
            601,
            json!({"funcId": 601, "funcType": "transformServant", "funcTargetType": "self", "funcTargetTeam": "playerAndEnemy", "buffs": []}),
        );
        lookup.base_functions.insert(
            602,
            json!({"funcId": 602, "funcType": "addState", "funcTargetType": "self", "funcTargetTeam": "playerAndEnemy", "buffs": [{"id": 602, "name": "", "type": "delayFunction"}]}),
        );
        lookup.base_skills.insert(
            7001,
            json!({"id": 7001, "functions": [{"funcId": 602, "svals": [{"Value": 7002}]}]}),
        );
        lookup.base_skills.insert(
            7002,
            json!({"id": 7002, "functions": [{"funcId": 601, "svals": [{"Value": 204500}]}]}),
        );
        lookup.base_skills.insert(
            7003,
            json!({"id": 7003, "functions": [{"funcId": 601, "svals": [{"Value": 204600}]}]}),
        );
        let svt_tf = json!({
            "id": 100100,
            "skills": [{"id": 7001}],
            "script": {"SkillRankUp": {"7001": [7003]}}
        });
        let targets = collect_transform_target_ids(&svt_tf, 100100, &lookup);
        assert_eq!(targets, vec![204500, 204600]);

        // 4. parse_skill_cast_conditions: distinct curve + >5 ellipsis + actRarity contiguous range
        let sk_cast = json!({
            "script": {
                "HP_PER_LOWER": [1000, 1000, 800, 800, 500],
                "NP_HIGHER": [10, 20, 30, 40, 50, 60],
                "actRarity": [[1, 2, 3], [1, 2, 3, 4]]
            }
        });
        let cc = parse_skill_cast_conditions(&sk_cast, &lookup);
        assert!(cc.contains(&"HP≤100%→80%→50%".to_string()));
        assert!(cc.contains(&"NP≥10%→…→60%".to_string()));
        assert!(cc.contains(&"目标稀有度 1~3★→1~4★".to_string()));

        // 5. parse_skill_unlock_condition_with_costumes resolves costume name vs ascension stage
        let costumes = json!({"800112": {"id": 12, "shortName": "オルテナウス"}});
        let sk_ref_costume = json!({
            "releaseConditions": [
                {"condType": "equipWithTargetCostume", "condNum": 12},
                {"condType": "equipWithTargetCostume", "condNum": 3}
            ]
        });
        let uc = parse_skill_unlock_condition_with_costumes(
            Some(&sk_ref_costume),
            costumes.as_object(),
            &lookup,
            "cn",
        )
        .unwrap();
        let sum = uc.summary.unwrap();
        assert!(sum.contains("装备灵衣「奥特瑙斯」"));
        assert!(sum.contains("灵基再临 3 形态"));

        // 6. P2.4: parse_skill_select_options merges all SelectAddInfo entries cleanly
        let sk_sel = json!({
            "script": {
                "SelectAddInfo": [
                    {"title": "选择1", "btn": [{"name": "Arts"}, {"name": "Buster"}]},
                    {"title": "选择1", "btn": [{"name": "Arts"}, {"name": "Quick"}]}
                ]
            }
        });
        let sel = parse_skill_select_options(&sk_sel, &lookup, "cn").unwrap();
        assert_eq!(sel.title.as_deref(), Some("选择1"));
        let btn_names: Vec<&str> = sel.buttons.iter().map(|b| b.name.as_str()).collect();
        assert_eq!(btn_names, vec!["Arts", "Buster", "Quick"]);
        assert_eq!(sel.buttons[2].index, 3);
    }

    #[test]
    fn chaldea_parity_round1_review_fixes() {
        let mut lookup = empty_test_lookup();

        // Bug #1: ShowState == -1 keeps real hidden-icon numeric/non-numeric buffs & subState with resolvable traitVals
        for (fid, ft, btype, extra_buff) in [
            (701, "addState", "upAtk", json!({})),
            (702, "addState", "avoidance", json!({})),
            (703, "addState", "invincible", json!({})),
            (704, "addState", "guts", json!({})),
            (705, "addState", "overwriteSvtCardType", json!({})),
            (706, "addState", "donotSkillSelect", json!({})),
            (707, "addState", "addIndividuality", json!({})),
        ] {
            let mut b = json!({"id": fid, "name": "", "type": btype});
            if let Some(obj) = extra_buff.as_object() {
                for (k, v) in obj {
                    b[k] = v.clone();
                }
            }
            lookup.base_functions.insert(
                fid,
                json!({
                    "funcId": fid, "funcType": ft, "funcTargetType": "self", "funcTargetTeam": "playerAndEnemy",
                    "buffs": [b]
                }),
            );
        }
        lookup.base_functions.insert(
            708,
            json!({
                "funcId": 708, "funcType": "subState", "funcTargetType": "enemy", "funcTargetTeam": "playerAndEnemy",
                "traitVals": [3004], "buffs": []
            }),
        );
        let sk_b1 = json!({
            "id": 70,
            "functions": [
                {"funcId": 701, "svals": [{"Rate": 1000, "ShowState": -1, "Value": 200, "Turn": 3}]},
                {"funcId": 702, "svals": [{"Rate": 1000, "ShowState": -1, "Count": 1, "Turn": 3}]},
                {"funcId": 703, "svals": [{"Rate": 1000, "ShowState": -1, "Turn": 1}]},
                {"funcId": 704, "svals": [{"Rate": 1000, "ShowState": -1, "Value": 1000, "Turn": 3}]},
                {"funcId": 705, "svals": [{"Rate": 1000, "ShowState": -1, "Value": 2, "Turn": 3}]},
                {"funcId": 706, "svals": [{"Rate": 1000, "ShowState": -1, "Value": 1, "Turn": 3}]},
                {"funcId": 707, "svals": [{"Rate": 1000, "ShowState": -1, "Value": 0, "Turn": 3}]}, // empty dummy -> dropped!
                {"funcId": 708, "svals": [{"Rate": 1000, "HideMiss": 1, "HideNoEffect": 1}]} // resolvable traitVals -> kept!
            ]
        });
        let r_b1 = build_skill_effects(&sk_b1, &lookup, false);
        assert_eq!(r_b1.len(), 7, "all 6 real ShowState==-1 buffs + resolvable subState must be kept; only empty dummy dropped");
        assert_eq!(r_b1[0].values, vec!["20%"]);
        assert_eq!(r_b1[4].values, vec!["变为Buster"]);
        assert!(r_b1[6].condition.as_deref().unwrap().contains("解除对象〔强化〕"));

        // Bug #2: CondParamRangeMaxValue formatted as max range bonus (NOT ×层) + ClassStatisticsType 3/4/5 + single-int targetId
        let sk_b2 = json!({
            "id": 71,
            "functions": [
                {"funcId": 701, "svals": [{"Rate": 1000, "Value": 100, "CondParamRangeType": 3, "CondParamRangeTargetId": 1, "CondParamRangeMaxCount": 100, "CondParamRangeMaxValue": 500}]},
                {"funcId": 701, "svals": [{"Rate": 1000, "Value": 0, "CondParamRangeType": 4, "CondParamRangeTargetId": [2], "CondParamRangeMaxCount": 500, "CondParamRangeMaxValue": 300}]},
                {"funcId": 701, "svals": [{"Rate": 1000, "Value": 100, "CondParamRangeType": 5, "CondParamRangeTargetId": [3], "CondParamRangeMaxCount": 200, "CondParamRangeMaxValue": 200}]}
            ]
        });
        let r_b2 = build_skill_effects(&sk_b2, &lookup, false);
        assert_eq!(r_b2[0].values, vec!["10% (+最多50%)"]);
        assert!(!r_b2[0].values[0].contains("×层"));
        assert!(r_b2[0].condition.as_deref().unwrap().contains("Saber职阶从者持有数(最大100)"));
        assert_eq!(r_b2[1].values, vec!["+最多30%"]);
        assert!(r_b2[1].condition.as_deref().unwrap().contains("Archer职阶从者等级总和(最大500)"));
        assert!(r_b2[2].condition.as_deref().unwrap().contains("Lancer职阶从者保有技能等级总和(最大200)"));

        // Bug #3: DependFuncId NP OC delta-merge preserves empty `{}` OC2 without shifting OC3 into OC2
        let td_b3 = json!({
            "id": 900300,
            "functions": [{
                "funcId": 701,
                "svals": [{"Rate": 1000, "Value": 200, "DependFuncId": 701, "DependFuncVals": {"Rate": 1000, "Value": 100}}],
                "svals2": [{}],
                "svals3": [{"DependFuncVals": {"Value": 300}}]
            }]
        });
        let r_b3 = build_skill_effects(&td_b3, &lookup, true);
        assert_eq!(r_b3[0].sub_effects.len(), 1);
        assert_eq!(r_b3[0].sub_effects[0].values, vec!["10%", "10%", "30%"]);

        // Bug #4: parse_card string names + np_category from damageFuncType164 & overwrite IDs 1001101 / 1100101
        lookup.base_functions.insert(
            709,
            json!({"funcId": 709, "funcType": "damageFuncType164", "funcTargetType": "enemyAll", "funcTargetTeam": "playerAndEnemy", "buffs": []}),
        );
        lookup.base_tds.insert(
            8101,
            json!({
                "id": 8101, "name": "StringCardNP", "card": "arts", "rank": "A", "type": "対軍宝具",
                "effectFlags": ["support"],
                "individuality": [4001, 4007],
                "functions": [{"funcId": 709, "svals": [{"Value": 4000}]}]
            }),
        );
        let np_b4 = build_np_detail(&json!({"id": 8101, "card": "quick"}), &[], &lookup, "cn").unwrap();
        assert_eq!(np_b4.card, 3);
        assert_eq!(np_b4.np_category, "aoe");
        assert!(np_b4.script_notes.iter().any(|n| n.contains("〔Quick〕")));

        lookup.base_tds.insert(
            1001101,
            json!({"id": 1001101, "name": "OverwriteST", "card": "buster", "effectFlags": ["support"], "functions": []}),
        );
        let np_ow = build_np_detail(&json!({"id": 1001101}), &[], &lookup, "cn").unwrap();
        assert_eq!(np_ow.np_category, "st");

        // Bug #5: target_label_cn covers fieldAll & all 11 other FuncTargetTypes
        for (raw, expected) in [
            ("fieldAll", "敌我全体"),
            ("ptAnother", "除自身外己方单体"),
            ("enemyAnother", "除目标外敌方单体"),
            ("ptSelfBefore", "自身前方己方"),
            ("ptSelfAfter", "自身后方己方"),
            ("ptOneAnotherRandom", "己方随机"),
            ("enemyOneAnotherRandom", "敌方随机"),
            ("ptselectSub", "己方替补单体"),
            ("enemyRange", "敌方范围"),
            ("handCommandcardRandomOne", "手牌随机1张"),
            ("fieldRandom", "敌我随机"),
            ("playerAttackPreselectTargetPtOne", "己方单体"),
        ] {
            assert_eq!(target_label_cn(raw), expected, "target_label_cn({raw})");
        }

        // Bug #6: gainNpIndividualSum keeps 3000..=4999 traits (e.g. burn 3012, curse 3013)
        lookup.base_functions.insert(
            710,
            json!({"funcId": 710, "funcType": "gainNpIndividualSum", "funcTargetType": "self", "funcTargetTeam": "playerAndEnemy", "traitVals": [3012, 3013], "buffs": []}),
        );
        let r_b6 = build_skill_effects(
            &json!({"id": 72, "functions": [{"funcId": 710, "svals": [{"Value": 1000, "Value2": 2}]}]}),
            &lookup,
            false,
        );
        assert!(r_b6[0].condition.as_deref().unwrap().contains("按敌方全体〔灼伤/诅咒〕数量"));

        // Bug #7: condBuffValue unknown integer buffType ID must NOT format condValue as %
        lookup.base_functions.insert(
            711,
            json!({
                "funcId": 711, "funcType": "addState", "funcTargetType": "self", "funcTargetTeam": "playerAndEnemy",
                "buffs": [{"id": 711, "name": "", "type": "upAtk", "script": {"condBuffValue": [{"buffType": 99999, "condValue": ">=200"}]}}]
            }),
        );
        let r_b7 = build_skill_effects(
            &json!({"id": 73, "functions": [{"funcId": 711, "svals": [{"Rate": 1000, "Value": 200}]}]}),
            &lookup,
            false,
        );
        assert!(r_b7[0].condition.as_deref().unwrap().contains("状态条件:BuffType#99999>=200"));
        assert!(!r_b7[0].condition.as_deref().unwrap().contains("20%"));

        // Bug #8: instantDeath negative Rate formats positive percentage ("50%") + 前置效果成功时
        lookup.base_functions.insert(
            712,
            json!({"funcId": 712, "funcType": "instantDeath", "funcTargetType": "enemy", "funcTargetTeam": "playerAndEnemy", "buffs": []}),
        );
        let r_b8 = build_skill_effects(
            &json!({"id": 74, "functions": [{"funcId": 712, "svals": [{"Rate": -500}]}]}),
            &lookup,
            false,
        );
        assert_eq!(r_b8[0].values, vec!["50%"]);
        assert_eq!(r_b8[0].condition.as_deref(), Some("前置效果成功时"));

        // Bug #9: extract_trait_refs string-list + HpReduceToRegainIndiv array/string
        let refs_str = extract_trait_refs(Some(&json!("2001/2002,-2019")));
        assert_eq!(
            refs_str,
            vec![
                TraitRef { id: 2001, negative: false },
                TraitRef { id: 2002, negative: false },
                TraitRef { id: 2019, negative: true },
            ]
        );
        lookup.base_functions.insert(
            713,
            json!({"funcId": 713, "funcType": "addState", "funcTargetType": "self", "funcTargetTeam": "playerAndEnemy", "buffs": [{"id": 713, "name": "", "type": "hpReduceToRegain"}]}),
        );
        let r_b9 = build_skill_effects(
            &json!({"id": 75, "functions": [
                {"funcId": 713, "svals": [{"Rate": 1000, "HpReduceToRegainIndiv": [3011, 3012]}]},
                {"funcId": 713, "svals": [{"Rate": 1000, "HpReduceToRegainIndiv": "3012/3013"}]}
            ]}),
            &lookup,
            false,
        );
        assert_eq!(r_b9[0].values, vec!["〔毒/灼伤〕转回复"]);
        assert_eq!(r_b9[1].values, vec!["〔灼伤/诅咒〕转回复"]);

        // Bug #10: image-only SelectAddInfo buttons + unconditionally 0-based ActSelectIndex
        let sk_b10 = json!({
            "id": 76,
            "script": {
                "SelectAddInfo": [{
                    "title": "选择形态",
                    "btn": [
                        {"name": "", "image": "btn_select_003"},
                        {"name": "", "image": "btn_select_004"}
                    ]
                }]
            },
            "functions": [
                {"funcId": 701, "svals": [{"Rate": 1000, "Value": 200, "ActSelectIndex": 1}]}
            ]
        });
        let sel_b10 = parse_skill_select_options(&sk_b10, &lookup, "cn").unwrap();
        assert_eq!(sel_b10.buttons.len(), 2);
        assert_eq!(sel_b10.buttons[0].name, "月下（全体类型）");
        assert_eq!(sel_b10.buttons[1].name, "日轮（单体类型）");
        let r_b10 = build_skill_effects(&sk_b10, &lookup, false);
        assert_eq!(r_b10[0].option_group, 2);
        assert_eq!(r_b10[0].option_label.as_deref(), Some("选项2：日轮（单体类型）"));

        // Bug #11: substituteInstantDeath level scaling, counterFunction varying CounterOc, upCommandall skips 4004
        lookup.base_functions.insert(
            714,
            json!({"funcId": 714, "funcType": "addState", "funcTargetType": "self", "funcTargetTeam": "playerAndEnemy", "buffs": [{"id": 714, "name": "", "type": "upCommandall", "ckSelfIndv": [4004]}]}),
        );
        lookup.base_functions.insert(
            715,
            json!({"funcId": 715, "funcType": "addState", "funcTargetType": "self", "funcTargetTeam": "playerAndEnemy", "buffs": [{"id": 715, "name": "", "type": "counterFunction"}]}),
        );
        lookup.base_functions.insert(
            716,
            json!({"funcId": 716, "funcType": "addState", "funcTargetType": "self", "funcTargetTeam": "playerAndEnemy", "buffs": [{"id": 716, "name": "", "type": "substituteInstantDeath"}]}),
        );
        lookup.base_functions.insert(
            717,
            json!({"funcId": 717, "funcType": "gainHp", "funcTargetType": "self", "funcTargetTeam": "playerAndEnemy", "buffs": []}),
        );
        lookup.base_skills.insert(
            6001,
            json!({"id": 6001, "name": "ScaledSub", "functions": [{"funcId": 717, "svals": [{"Value": 1000}, {"Value": 3000}]}]}),
        );
        let sk_b11 = json!({
            "id": 77,
            "functions": [
                {"funcId": 714, "svals": [{"Rate": 1000, "Value": 200}]},
                {"funcId": 715, "svals": [{"Rate": 1000, "CounterId": 6001, "CounterLv": 1, "CounterOc": 1}, {"CounterOc": 3}]},
                {"funcId": 716, "svals": [{"Rate": 1000, "SubstituteSkillId": 6001, "SubstituteSkillLv": 1, "SubstituteRate": 500}, {"SubstituteSkillLv": 2, "SubstituteRate": 1000}]}
            ]
        });
        let r_b11 = build_skill_effects(&sk_b11, &lookup, false);
        assert_eq!(r_b11[0].condition, None, "upCommandall must skip 4004 Extra card trait");
        assert!(r_b11[1].trigger.as_ref().unwrap().timing.contains("OC1~3"));
        assert!(r_b11[2].trigger.as_ref().unwrap().timing.contains("50%~100%"));
        assert_eq!(r_b11[2].sub_effects[0].values, vec!["1000", "3000"]);
    }

    #[test]
    fn chaldea_parity_round3_audit_fixes() {
        let mut lookup = empty_test_lookup();

        // Bug #1: subDamage flat integer + fractional % + lossMultiplyNp + damageNpStateIndividual + damageNpIndividualSum OC Correction
        let bf_subdmg = json!({"funcId": 801, "funcType": "addState", "funcTargetType": "self", "funcTargetTeam": "playerAndEnemy", "buffs": [{"id": 801, "name": "", "type": "subDamage"}]});
        let bf_lossmul = json!({"funcId": 802, "funcType": "lossMultiplyNp", "funcTargetType": "enemy", "funcTargetTeam": "playerAndEnemy", "buffs": []});
        let bf_np_state = json!({"funcId": 803, "funcType": "damageNpStateIndividual", "funcTargetType": "enemy", "funcTargetTeam": "playerAndEnemy", "buffs": []});
        let bf_np_sum_oc = json!({"funcId": 804, "funcType": "damageNpIndividualSum", "funcTargetType": "enemy", "funcTargetTeam": "playerAndEnemy", "buffs": []});
        let bf_upatk = json!({"funcId": 805, "funcType": "addState", "funcTargetType": "self", "funcTargetTeam": "playerAndEnemy", "buffs": [{"id": 805, "name": "", "type": "upAtk"}]});
        for bf in [bf_subdmg, bf_lossmul, bf_np_state, bf_np_sum_oc, bf_upatk] {
            lookup.base_functions.insert(bf["funcId"].as_i64().unwrap(), bf);
        }
        assert_eq!(func_label_cn(&lookup.base_functions[&801], &lookup), "伤害减免");
        assert_eq!(primary_metric_spec("addState", "subDamage").3, 1);
        assert_eq!(format_single_primary_val("addState", "subDamage", 500), "500");
        assert_eq!(format_single_primary_val("addState", "upAtk", 5), "0.5%");
        assert_eq!(func_label_cn(&lookup.base_functions[&802], &lookup), "NP倍率下降");
        assert_eq!(primary_metric_spec("lossMultiplyNp", "").3, 10);
        assert_eq!(format_single_primary_val("lossMultiplyNp", "", 500), "×50%");

        let td_r3 = json!({
            "id": 900400,
            "functions": [
                {"funcId": 803, "svals": [{"Value": 6000, "Target": 2001, "Correction": 1500}]},
                {
                    "funcId": 804,
                    "svals": [{"Value": 6000, "Target": 1, "TargetList": [2002], "Value2": 1000, "Correction": 0}],
                    "svals2": [{"Correction": 200}]
                }
            ]
        });
        let r_td3 = build_skill_effects(&td_r3, &lookup, true);
        let sp_state = r_td3.iter().find(|r| r.func_id == 803 && r.label == "特攻倍率").expect("damageNpStateIndividual sp row");
        assert_eq!(sp_state.condition.as_deref(), Some("对〔神性〕特攻"));
        assert_eq!(sp_state.values, vec!["150%"]);
        let sp_sum_oc = r_td3.iter().find(|r| r.func_id == 804 && r.label == "特攻倍率").expect("damageNpIndividualSum OC Correction");
        assert_eq!(sp_sum_oc.values, vec!["—", "+20%/项"]);

        // Bug #2: TriggeredFuncPosition* visible index remapping, no DisplayLastFuncInvalidType override, 3 variants
        lookup.base_functions.insert(
            806,
            json!({"funcId": 806, "funcType": "none", "funcTargetType": "self", "funcTargetTeam": "playerAndEnemy", "buffs": []}),
        );
        lookup.base_functions.insert(
            807,
            json!({"funcId": 807, "funcType": "addState", "funcTargetType": "self", "funcTargetTeam": "playerAndEnemy", "buffs": [{"id": 807, "name": "", "type": "curse"}]}),
        );
        let sk_tfp = json!({
            "id": 80,
            "functions": [
                {"funcId": 806, "svals": [{"Rate": 1000}]}, // raw 1 -> filtered out!
                {"funcId": 807, "svals": [{"Rate": 1000, "Value": 500, "Turn": 3}]}, // raw 2 -> vis 1 (merged with raw 3)
                {"funcId": 807, "svals": [{"Rate": 1000, "Value": 500, "Turn": 3}]}, // raw 3 -> vis 1
                // raw 4 references raw 3 (merged into vis 1) with DisplayLastFuncInvalidType=1 (must NOT say "前置触发时")
                {"funcId": 805, "svals": [{"Rate": 1000, "Value": 200, "TriggeredFuncPosition": 3, "DisplayLastFuncInvalidType": 1}]},
                // raw 5 references filtered-out raw 1 with SameTarget negative
                {"funcId": 805, "svals": [{"Rate": 1000, "Value": 300, "TriggeredFuncPositionSameTarget": -1}]},
                // raw 6 references raw 4 (vis 2) with All positive
                {"funcId": 805, "svals": [{"Rate": 1000, "Value": 400, "TriggeredFuncPositionAll": 4}]}
            ]
        });
        let r_tfp = build_skill_effects(&sk_tfp, &lookup, false);
        assert_eq!(r_tfp.len(), 4);
        assert_eq!(r_tfp[1].condition.as_deref(), Some("第1效果发动时"));
        assert_eq!(r_tfp[2].condition.as_deref(), Some("同目标前置效果未发动时"));
        assert_eq!(r_tfp[3].condition.as_deref(), Some("全体第2效果发动时"));

        // Bug #3: format_class_relation_summary_for_buff ClassRelationOverwriteType + multi-_my_cls
        let bf_def_cap = json!({
            "buffs": [{
                "script": {
                    "relationId": {
                        "defSide": {
                            "saber": {"rider": {"damageRate": 1000, "type": "overwriteMoreThanTarget"}},
                            "archer": {"rider": {"damageRate": 1000, "type": "overwriteMoreThanTarget"}},
                            "lancer": {"rider": {"damageRate": 1000, "type": "overwriteMoreThanTarget"}},
                            "caster": {"rider": {"damageRate": 1000, "type": "overwriteMoreThanTarget"}}
                        }
                    }
                }
            }]
        });
        assert_eq!(format_class_relation_summary(&bf_def_cap).as_deref(), Some("消除职阶防御不利"));

        let bf_def_force = json!({
            "buffs": [{
                "script": {
                    "relationId": {
                        "defSide": {
                            "saber": {"rider": {"damageRate": 1000, "type": "overwriteForce"}},
                            "archer": {"rider": {"damageRate": 1000, "type": "overwriteForce"}},
                            "lancer": {"rider": {"damageRate": 1000, "type": "overwriteForce"}},
                            "caster": {"rider": {"damageRate": 1000, "type": "overwriteForce"}}
                        }
                    }
                }
            }]
        });
        assert_eq!(format_class_relation_summary(&bf_def_force).as_deref(), Some("受击等倍(100%)"));

        let bf_mixed_ow = json!({
            "buffs": [{
                "script": {
                    "relationId": {
                        "atkSide": {
                            "saber": {"archer": {"damageRate": 1500, "type": "overwriteLessThanTarget"}},
                            "lancer": {"archer": {"damageRate": 2000, "type": "overwriteForce"}}
                        }
                    }
                }
            }]
        });
        let mixed_s = format_class_relation_summary(&bf_mixed_ow).unwrap();
        assert!(mixed_s.contains("≥150%") && mixed_s.contains("200%"), "mixed class relation: {mixed_s}");

        // Bug #4: Dummy NP filtering (106099, 3300298) & overwrite_variants filter with None ruby
        lookup.base_tds.insert(
            106099,
            json!({"id": 106099, "name": "DummyIori", "card": 1, "rank": "B", "type": "対人宝具", "ruby": "dummy", "functions": []}),
        );
        lookup.base_tds.insert(
            3300298,
            json!({"id": 3300298, "name": "DummyEresh", "card": 1, "rank": "EX", "type": "対界宝具", "ruby": "dummy", "functions": []}),
        );
        lookup.base_tds.insert(
            3300200,
            json!({"id": 3300200, "name": "RealEresh", "card": 1, "rank": "EX", "type": "対界宝具", "ruby": "realruby", "functions": []}),
        );
        let mut iori_nps = vec![
            build_np_detail(&json!({"id": 106099, "npNum": 1}), &[], &lookup, "cn").unwrap(),
            build_np_detail(&json!({"id": 3300200, "npNum": 1}), &[], &lookup, "cn").unwrap(),
        ];
        filter_dummy_servant_nps(&mut iori_nps, 405);
        assert_eq!(iori_nps.iter().map(|n| n.id).collect::<Vec<_>>(), vec![3300200]);

        let mut eresh_nps = vec![
            build_np_detail(&json!({"id": 3300200, "npNum": 1}), &[], &lookup, "cn").unwrap(),
            build_np_detail(&json!({"id": 3300298, "npNum": 98}), &[], &lookup, "cn").unwrap(),
        ];
        filter_dummy_servant_nps(&mut eresh_nps, 417);
        assert_eq!(eresh_nps.iter().map(|n| n.id).collect::<Vec<_>>(), vec![3300200]);

        // overwrite_variants with same original_name and None ruby/rank/type must NOT falsely pass filter!
        let identical_ov = WikiNpOverwriteVariant {
            label: "灵基 3".to_string(),
            ascensions: vec![3],
            costume_ids: vec![],
            name: Some("RealEresh".to_string()),
            original_name: Some("RealEresh".to_string()),
            name_untranslated: false,
            ruby: None,
            ruby_untranslated: false,
            rank: None,
            np_type_label: None,
        };
        let np_ov_check = build_np_detail(&json!({"id": 3300200}), &[identical_ov], &lookup, "cn").unwrap();
        assert!(np_ov_check.overwrite_variants.is_empty(), "identical overwrite with None ruby must be filtered out");

        // Bug #5: Mash (`type == "heroine"`) build_combat_forms with [12, 13, 18], [17], [19] (story) + tdTypeChangeIDs + passives
        lookup.mappings.get_mut("costume_names").unwrap().insert(
            "パラディーン".to_string(),
            HashMap::from([("CN".to_string(), "帕拉丁".to_string())]),
        );
        lookup.mappings.get_mut("costume_names").unwrap().insert(
            "ストーリー19".to_string(),
            HashMap::from([("CN".to_string(), "剧情灵衣19".to_string())]),
        );
        for (sid, nm) in [(901, "BaseS1"), (902, "OrtinaxS1"), (903, "PaladinS1"), (904, "Story19S1")] {
            lookup.base_skills.insert(sid, json!({"id": sid, "name": nm, "functions": []}));
        }
        lookup.base_tds.insert(911, json!({"id": 911, "name": "BaseNP", "card": 1, "functions": []}));
        lookup.base_tds.insert(912, json!({"id": 912, "name": "OrtinaxNP", "card": 1, "functions": []}));
        lookup.base_tds.insert(913, json!({"id": 913, "name": "PaladinNP", "card": 2, "script": {"tdTypeChangeIDs": [914]}, "functions": []}));
        lookup.base_tds.insert(914, json!({"id": 914, "name": "PaladinAltNP", "card": 1, "functions": []}));
        lookup.base_tds.insert(915, json!({"id": 915, "name": "Story19NP", "card": 2, "functions": []}));

        let mash_svt = json!({
            "id": 800100,
            "type": "heroine",
            "profile": {
                "costume": {
                    "800112": {"id": 12, "shortName": "オルテナウス"},
                    "800117": {"id": 17, "shortName": "パラディーン"},
                    "800119": {"id": 19, "shortName": "ストーリー19"}
                }
            },
            "ascensionAdd": {
                "overwriteClassPassive": {
                    "costume": {
                        "12": [9501],
                        "17": [9502],
                        "19": [9503]
                    }
                }
            },
            "skills": [
                {"id": 901, "num": 1, "priority": 1},
                {"id": 902, "num": 1, "priority": 2, "releaseConditions": [{"condType": "equipWithTargetCostume", "condNum": 12}]},
                {"id": 903, "num": 1, "priority": 3, "releaseConditions": [{"condType": "equipWithTargetCostume", "condNum": 17}]},
                {"id": 904, "num": 1, "priority": 4, "releaseConditions": [{"condType": "equipWithTargetCostume", "condNum": 19}]}
            ],
            "noblePhantasms": [
                {"id": 911, "npNum": 1, "priority": 1},
                {"id": 912, "npNum": 1, "priority": 2, "releaseConditions": [{"condType": "equipWithTargetCostume", "condNum": 12}]},
                {"id": 913, "npNum": 1, "priority": 3, "releaseConditions": [{"condType": "equipWithTargetCostume", "condNum": 17}]},
                {"id": 914, "npNum": 1, "priority": 4},
                {"id": 915, "npNum": 1, "priority": 5, "releaseConditions": [{"condType": "equipWithTargetCostume", "condNum": 19}]}
            ]
        });
        let mash_skills: Vec<WikiSkillDetail> = [901, 902, 903, 904]
            .iter()
            .enumerate()
            .map(|(i, &sid)| build_skill_detail(sid, 1, 0, i as i64, &lookup, "cn", false).unwrap())
            .collect();
        let mash_nps: Vec<WikiNpDetail> = [911, 912, 913, 914, 915]
            .iter()
            .map(|&nid| build_np_detail(&json!({"id": nid}), &[], &lookup, "cn").unwrap())
            .collect();
        let mash_forms = build_combat_forms(
            &mash_svt,
            &mash_skills,
            &mash_nps,
            &[],
            &[],
            &HashSet::new(),
            &lookup,
            "cn",
            "玛修",
            None,
        );
        assert_eq!(mash_forms.len(), 3);
        assert_eq!(mash_forms[0].np_ids, vec![911]);
        assert_eq!(mash_forms[0].skill_ids, vec![901]);
        assert_eq!(mash_forms[1].label, "奥特瑙斯");
        assert_eq!(mash_forms[1].skill_ids, vec![902]);
        assert_eq!(mash_forms[1].class_passive_ids, vec![9501]);
        assert_eq!(mash_forms[2].label, "帕拉丁");
        assert_eq!(mash_forms[2].skill_ids, vec![903]);
        assert!(mash_forms[2].np_ids.contains(&913) && mash_forms[2].np_ids.contains(&914), "Paladin must include linked tdTypeChangeIDs");
        assert_eq!(mash_forms[2].class_passive_ids, vec![9502]);
        // Story-only costume 19 clone must be excluded from Base form rather than leaking or creating a duplicate story tab.
        assert!(!mash_forms.iter().any(|f| f.skill_ids.contains(&904) || f.np_ids.contains(&915)));

        // Bug #6: extraPassive script.otherValidEventId + script.condIndividuality + < 700 days isLimited
        lookup.event_meta.insert(
            80501,
            EventBrief {
                name: "奏章主线".to_string(),
                name_untranslated: false,
                started_at: 0,
                ended_at: 0,
                war_ids: vec![405],
            },
        );
        let ep_svt = json!({
            "extraPassive": [{
                "id": 901,
                "extraPassive": [{
                    "eventId": 80500,
                    "startedAt": 1_700_000_000,
                    "endedAt": 1_701_000_000,
                    "script": {
                        "otherValidEventId": [80501],
                        "condIndividuality": [2001]
                    }
                }]
            }]
        });
        let (_fixed, main_ep, _ev_ep) = parse_extra_passives(&ep_svt, &lookup, "cn", false);
        assert_eq!(main_ep.len(), 1, "otherValidEventId main-story war must classify as main");
        assert!(main_ep[0].event_name.as_deref().unwrap().contains("奏章主线"));
        assert!(main_ep[0]
            .skill
            .unlock_condition
            .as_ref()
            .unwrap()
            .summary
            .as_deref()
            .unwrap()
            .contains("特性〔神性〕"));

        // Bug #8: distinct buff_type with same popup label must NOT merge; condBranchSkillInfo on NP uses 5 levels; ActSelectIndex beats ActSet
        lookup.base_functions.insert(
            810,
            json!({"funcId": 810, "funcType": "addState", "funcTargetType": "self", "funcTargetTeam": "playerAndEnemy", "funcPopupText": "特殊状态", "buffs": [{"id": 810, "name": "", "type": "upAtk"}]}),
        );
        lookup.base_functions.insert(
            811,
            json!({"funcId": 811, "funcType": "addState", "funcTargetType": "self", "funcTargetTeam": "playerAndEnemy", "funcPopupText": "特殊状态", "buffs": [{"id": 811, "name": "", "type": "upDefence"}]}),
        );
        let sk_b8 = json!({
            "id": 81,
            "functions": [
                {"funcId": 810, "svals": [{"Rate": 1000, "Value": 200, "ActSet": 1, "ActSetWeight": 50, "ActSelectIndex": 0}]},
                {"funcId": 811, "svals": [{"Rate": 1000, "Value": 200, "ActSet": 2, "ActSetWeight": 50}]}
            ],
            "script": {
                "condBranchSkillInfo": [{"skillId": 901, "condType": "isSelfTarget", "condValue": [1]}]
            }
        });
        let r_b8 = build_skill_effects(&sk_b8, &lookup, true);
        assert_eq!(r_b8.len(), 3, "distinct buff_type must NOT merge into ×2");
        assert_eq!(r_b8[0].option_kind.as_deref(), Some("select"), "ActSelectIndex must take precedence over ActSet");
        assert_eq!(r_b8[2].trigger.as_ref().unwrap().levels.len(), 5, "NP condBranchSkillInfo without coolDown must use 5 levels");
    }

    static SYNC_TEST_SERIALIZER: OnceLock<tokio::sync::Mutex<()>> = OnceLock::new();

    fn reset_sync_test_globals(mirror_cn: bool) {
        *active_sync_lock().lock().unwrap_or_else(|e| e.into_inner()) = None;
        *index_lock().write().unwrap_or_else(|e| e.into_inner()) = None;
        *lookup_lock().write().unwrap_or_else(|e| e.into_inner()) = None;
        let mut settings = ChaldeaSettings::default();
        settings.data = mirror_cn;
        settings.atlas_asset = mirror_cn;
        *settings_lock().write().unwrap_or_else(|e| e.into_inner()) = Some(settings);
        *status_lock().write().unwrap_or_else(|e| e.into_inner()) = ChaldeaDataStatus {
            phase: "missing".to_string(),
            mirror_cn,
            atlas_mirror_cn: mirror_cn,
            ..Default::default()
        };
    }

    async fn spawn_mock_chaldea_http_server(
        delay_ms: u64,
        timestamp: i64,
    ) -> (String, tokio::task::JoinHandle<()>) {
        use tokio::io::{AsyncReadExt, AsyncWriteExt};
        use tokio::net::TcpListener;

        let servants_body = serde_json::to_vec(&json!([
            {
                "id": 100100,
                "collectionNo": 2,
                "name": "アルトリア",
                "classId": 1,
                "rarity": 5,
                "cost": 16,
                "cards": [1, 1, 2, 2, 3],
                "atkMax": 11221,
                "hpMax": 15150,
                "gender": "female",
                "attribute": "earth",
                "type": "normal",
                "noblePhantasms": [{"card": 2, "functions": []}]
            }
        ]))
        .unwrap();
        let items_body = serde_json::to_vec(&json!([
            {
                "id": 6501,
                "name": "英雄の証",
                "rarity": 1,
                "type": "tdPoint",
                "detail": "test item"
            }
        ]))
        .unwrap();
        let empty_arr = b"[]".to_vec();

        let version_body = serde_json::to_vec(&json!({
            "timestamp": timestamp,
            "utc": "2026-12-21T00:00:00Z",
            "files": [
                {"filename": "servants.0.json", "key": "servants.0", "size": servants_body.len() as u64},
                {"filename": "items.json", "key": "items", "size": items_body.len() as u64},
                {"filename": "craftEssences.0.json", "key": "craftEssences.0", "size": empty_arr.len() as u64},
                {"filename": "mysticCodes.json", "key": "mysticCodes", "size": empty_arr.len() as u64},
                {"filename": "commandCodes.json", "key": "commandCodes", "size": empty_arr.len() as u64}
            ]
        }))
        .unwrap();

        let routes: Arc<HashMap<String, Vec<u8>>> = Arc::new(HashMap::from([
            ("/version.json".to_string(), version_body),
            ("/servants.0.json".to_string(), servants_body),
            ("/items.json".to_string(), items_body),
            ("/craftEssences.0.json".to_string(), empty_arr.clone()),
            ("/mysticCodes.json".to_string(), empty_arr.clone()),
            ("/commandCodes.json".to_string(), empty_arr),
        ]));

        let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
        let addr = listener.local_addr().unwrap();
        let handle = tokio::spawn(async move {
            loop {
                let Ok((mut socket, _)) = listener.accept().await else {
                    break;
                };
                let routes = routes.clone();
                tokio::spawn(async move {
                    let mut buf = [0u8; 2048];
                    let Ok(n) = socket.read(&mut buf).await else {
                        return;
                    };
                    if n == 0 {
                        return;
                    }
                    let req = String::from_utf8_lossy(&buf[..n]);
                    let path = req
                        .lines()
                        .next()
                        .and_then(|line| line.split_whitespace().nth(1))
                        .unwrap_or("/")
                        .split('?')
                        .next()
                        .unwrap_or("/");
                    if delay_ms > 0 {
                        tokio::time::sleep(std::time::Duration::from_millis(delay_ms)).await;
                    }
                    if let Some(body) = routes.get(path) {
                        let header = format!(
                            "HTTP/1.1 200 OK\r\nContent-Type: application/json\r\nContent-Length: {}\r\nConnection: close\r\n\r\n",
                            body.len()
                        );
                        let _ = socket.write_all(header.as_bytes()).await;
                        let _ = socket.write_all(body).await;
                    } else {
                        let _ = socket
                            .write_all(b"HTTP/1.1 404 Not Found\r\nContent-Length: 0\r\nConnection: close\r\n\r\n")
                            .await;
                    }
                });
            }
        });
        (format!("http://{addr}"), handle)
    }

    #[tokio::test]
    async fn stale_cancel_never_poisons_subsequent_sync() {
        let _guard = SYNC_TEST_SERIALIZER
            .get_or_init(|| tokio::sync::Mutex::new(()))
            .lock()
            .await;
        reset_sync_test_globals(true);
        let dir = std::env::temp_dir().join(format!("fgaa-chaldea-stale-cancel-{}", std::process::id()));
        let _ = fs::remove_dir_all(&dir);
        let (host_cn, srv_cn) = spawn_mock_chaldea_http_server(0, 1734739200).await;

        // Calling cancel_sync_impl when idle must NOT leave a sticky cancellation flag.
        cancel_sync_impl();

        let status = sync_data_with_hosts(None, false, Some(true), &host_cn, &host_cn, Some(dir.clone()))
            .await
            .expect("sync should succeed after idle cancel");
        assert!(status.ready);
        assert_eq!(status.phase, "ready");
        assert_eq!(status.error, None);
        assert_eq!(status.servant_count, 1);

        srv_cn.abort();
        let _ = fs::remove_dir_all(&dir);
    }

    #[tokio::test]
    async fn concurrent_same_mirror_sync_coalesces_and_waits_for_ready() {
        let _guard = SYNC_TEST_SERIALIZER
            .get_or_init(|| tokio::sync::Mutex::new(()))
            .lock()
            .await;
        reset_sync_test_globals(true);
        let dir = std::env::temp_dir().join(format!("fgaa-chaldea-coalesce-{}", std::process::id()));
        let _ = fs::remove_dir_all(&dir);
        let (host_cn, srv_cn) = spawn_mock_chaldea_http_server(80, 1734739201).await;

        let dir1 = dir.clone();
        let dir2 = dir.clone();
        let h1 = host_cn.clone();
        let h2 = host_cn.clone();
        let t1 = tokio::spawn(async move {
            sync_data_with_hosts(None, false, Some(true), &h1, &h1, Some(dir1)).await
        });
        tokio::time::sleep(std::time::Duration::from_millis(20)).await;
        let t2 = tokio::spawn(async move {
            sync_data_with_hosts(None, false, Some(true), &h2, &h2, Some(dir2)).await
        });

        let (r1, r2) = tokio::join!(t1, t2);
        let s1 = r1.unwrap().expect("primary sync must succeed");
        let s2 = r2.unwrap().expect("coalesced sync must succeed");
        assert!(s1.ready);
        assert!(s2.ready);
        assert_eq!(s1.error, None);
        assert_eq!(s2.error, None);

        srv_cn.abort();
        let _ = fs::remove_dir_all(&dir);
    }

    #[tokio::test]
    async fn mirror_switch_supersedes_slow_sync_without_cancelled_error() {
        let _guard = SYNC_TEST_SERIALIZER
            .get_or_init(|| tokio::sync::Mutex::new(()))
            .lock()
            .await;
        reset_sync_test_globals(true);
        let dir = std::env::temp_dir().join(format!("fgaa-chaldea-mirror-switch-{}", std::process::id()));
        let _ = fs::remove_dir_all(&dir);

        // CN mirror hangs for 10 seconds; global mirror responds immediately.
        let (host_cn, srv_cn) = spawn_mock_chaldea_http_server(10_000, 1734739202).await;
        let (host_global, srv_global) = spawn_mock_chaldea_http_server(0, 1734739202).await;

        let dir1 = dir.clone();
        let cn1 = host_cn.clone();
        let gl1 = host_global.clone();
        let first_run = tokio::spawn(async move {
            sync_data_with_hosts(None, false, Some(true), &cn1, &gl1, Some(dir1)).await
        });

        // Wait until first run is active and stalled on CN mirror.
        tokio::time::sleep(std::time::Duration::from_millis(60)).await;
        assert!(is_sync_in_progress());

        let started_switch = Instant::now();
        let switched = sync_data_with_hosts(
            None,
            false,
            Some(false),
            &host_cn,
            &host_global,
            Some(dir.clone()),
        )
        .await
        .expect("mirror switch must cleanly supersede slow run and finish");

        // Must complete fast (not blocked for 10s by old CN request) and never report "下载已取消".
        assert!(
            started_switch.elapsed() < std::time::Duration::from_secs(3),
            "mirror switch took too long: {:?}",
            started_switch.elapsed()
        );
        assert!(switched.ready);
        assert_eq!(switched.phase, "ready");
        assert!(!switched.mirror_cn);
        assert_eq!(switched.error, None);

        let first_res = first_run.await.unwrap();
        assert!(
            first_res.is_ok(),
            "superseded first run must not return error: {first_res:?}"
        );
        let snap = get_status_snapshot();
        assert!(snap.ready);
        assert_eq!(snap.error, None);

        srv_cn.abort();
        srv_global.abort();
        let _ = fs::remove_dir_all(&dir);
    }

    #[tokio::test]
    async fn explicit_cancel_aborts_in_flight_http_immediately_and_allows_retry() {
        let _guard = SYNC_TEST_SERIALIZER
            .get_or_init(|| tokio::sync::Mutex::new(()))
            .lock()
            .await;
        reset_sync_test_globals(true);
        let dir = std::env::temp_dir().join(format!("fgaa-chaldea-explicit-cancel-{}", std::process::id()));
        let _ = fs::remove_dir_all(&dir);

        let (host_slow, srv_slow) = spawn_mock_chaldea_http_server(10_000, 1734739203).await;
        let (host_fast, srv_fast) = spawn_mock_chaldea_http_server(0, 1734739203).await;

        let dir1 = dir.clone();
        let hs = host_slow.clone();
        let first_run = tokio::spawn(async move {
            sync_data_with_hosts(None, false, Some(true), &hs, &hs, Some(dir1)).await
        });

        tokio::time::sleep(std::time::Duration::from_millis(60)).await;
        assert!(is_sync_in_progress());

        let cancel_at = Instant::now();
        cancel_sync_impl();
        let cancelled = first_run.await.unwrap();
        assert!(
            cancel_at.elapsed() < std::time::Duration::from_secs(2),
            "explicit cancel must abort in-flight HTTP immediately, took {:?}",
            cancel_at.elapsed()
        );
        assert_eq!(cancelled.unwrap_err(), sync_cancelled_msg());
        let snap = get_status_snapshot();
        assert_eq!(snap.error.as_deref(), Some(sync_cancelled_msg()));
        assert!(!is_sync_in_progress());

        // Subsequent retry must start clean and succeed without seeing stale cancellation.
        let retried = sync_data_with_hosts(None, false, Some(true), &host_fast, &host_fast, Some(dir.clone()))
            .await
            .expect("retry after explicit cancel must succeed");
        assert!(retried.ready);
        assert_eq!(retried.error, None);

        srv_slow.abort();
        srv_fast.abort();
        let _ = fs::remove_dir_all(&dir);
    }

    static COMPILE_HOOK: OnceLock<std::sync::Mutex<Option<Box<dyn FnOnce() + Send>>>> =
        OnceLock::new();

    pub(super) fn take_compile_hook() -> Option<Box<dyn FnOnce() + Send>> {
        COMPILE_HOOK
            .get_or_init(|| std::sync::Mutex::new(None))
            .lock()
            .unwrap_or_else(|e| e.into_inner())
            .take()
    }

    fn set_compile_hook(f: impl FnOnce() + Send + 'static) {
        *COMPILE_HOOK
            .get_or_init(|| std::sync::Mutex::new(None))
            .lock()
            .unwrap_or_else(|e| e.into_inner()) = Some(Box::new(f));
    }

    #[tokio::test]
    async fn explicit_cancel_during_compiling_never_stalls_in_compiling() {
        let _guard = SYNC_TEST_SERIALIZER
            .get_or_init(|| tokio::sync::Mutex::new(()))
            .lock()
            .await;
        reset_sync_test_globals(true);
        let dir = std::env::temp_dir().join(format!(
            "fgaa-chaldea-cancel-compiling-{}",
            std::process::id()
        ));
        let _ = fs::remove_dir_all(&dir);
        let (host_fast, srv_fast) = spawn_mock_chaldea_http_server(0, 1734739204).await;

        let saw_compiling = Arc::new(AtomicBool::new(false));
        let saw_compiling_clone = saw_compiling.clone();
        set_compile_hook(move || {
            if get_status_snapshot().phase == "compiling" {
                saw_compiling_clone.store(true, Ordering::SeqCst);
            }
            cancel_sync_impl();
        });

        let cancelled = sync_data_with_hosts(
            None,
            false,
            Some(true),
            &host_fast,
            &host_fast,
            Some(dir.clone()),
        )
        .await;

        assert!(saw_compiling.load(Ordering::SeqCst));
        assert_eq!(cancelled.unwrap_err(), sync_cancelled_msg());
        let snap = get_status_snapshot();
        assert_eq!(snap.phase, "error", "must never stay stuck in compiling");
        assert!(!snap.ready);
        assert_eq!(snap.error.as_deref(), Some(sync_cancelled_msg()));
        assert!(
            index_lock().read().unwrap_or_else(|e| e.into_inner()).is_none(),
            "cancelled compiling run must not publish index_lock"
        );
        assert!(!is_sync_in_progress());

        // Subsequent retry must recover cleanly to ready.
        let retried = sync_data_with_hosts(
            None,
            false,
            Some(true),
            &host_fast,
            &host_fast,
            Some(dir.clone()),
        )
        .await
        .expect("retry after compiling cancel must succeed");
        assert!(retried.ready);
        assert_eq!(retried.phase, "ready");
        assert_eq!(retried.error, None);

        srv_fast.abort();
        let _ = fs::remove_dir_all(&dir);
    }

    #[tokio::test]
    async fn prewarm_from_disk_never_downgrades_active_sync_or_ready_status() {
        let _guard = SYNC_TEST_SERIALIZER
            .get_or_init(|| tokio::sync::Mutex::new(()))
            .lock()
            .await;
        reset_sync_test_globals(true);
        let dir = std::env::temp_dir().join(format!(
            "fgaa-chaldea-prewarm-race-{}",
            std::process::id()
        ));
        let empty_dir = std::env::temp_dir().join(format!(
            "fgaa-chaldea-prewarm-empty-{}",
            std::process::id()
        ));
        let _ = fs::remove_dir_all(&dir);
        let _ = fs::remove_dir_all(&empty_dir);
        fs::create_dir_all(&empty_dir).unwrap();

        let (host_slow, srv_slow) = spawn_mock_chaldea_http_server(120, 1734739205).await;
        let dir1 = dir.clone();
        let hs = host_slow.clone();
        let sync_task = tokio::spawn(async move {
            sync_data_with_hosts(None, false, Some(true), &hs, &hs, Some(dir1)).await
        });

        // Wait until sync is actively downloading.
        tokio::time::sleep(std::time::Duration::from_millis(40)).await;
        assert!(is_sync_in_progress());
        assert_eq!(get_status_snapshot().phase, "downloading");

        // Late prewarm_from_disk hitting an empty cache dir must NOT downgrade downloading -> missing.
        let during_sync = prewarm_from_disk_with_root(None, Some(empty_dir.clone()));
        assert_eq!(during_sync.phase, "downloading");
        assert_eq!(get_status_snapshot().phase, "downloading");

        let finished = sync_task.await.unwrap().expect("sync must succeed");
        assert!(finished.ready);
        assert_eq!(finished.phase, "ready");

        // Even after sync finishes, prewarm hitting an empty dir must NOT downgrade ready -> missing.
        let after_sync = prewarm_from_disk_with_root(None, Some(empty_dir.clone()));
        assert!(after_sync.ready);
        assert_eq!(after_sync.phase, "ready");
        assert!(get_status_snapshot().ready);

        srv_slow.abort();
        let _ = fs::remove_dir_all(&dir);
        let _ = fs::remove_dir_all(&empty_dir);
    }

    #[test]
    #[ignore]
    fn audit_all_493_servants_live() {
        let live_dir = std::path::Path::new(r"c:\Users\hepta\Documents\Codex\FGAA\dist\FGAA-windows-x64-slim\chaldea-data\raw");
        assert!(live_dir.exists(), "live_dir missing");
        let lookup = load_raw_lookup_from_dir(live_dir);

        let mut all_svts: Vec<Value> = Vec::new();
        for (_, p) in collect_shard_files(live_dir, "servants.") {
            if let Ok(Value::Array(arr)) = read_json_file(&p) {
                all_svts.extend(arr);
            }
        }
        all_svts.sort_by_key(|s| s.get("collectionNo").and_then(|x| x.as_i64()).unwrap_or(0));

        let mut unparsed: Vec<String> = Vec::new();
        let mut empty_skills: Vec<String> = Vec::new();
        let mut raw_tags: BTreeMap<String, usize> = BTreeMap::new();
        let mut extra_class_hits: Vec<String> = Vec::new();
        let mut long_conds: Vec<(usize, String, String)> = Vec::new();
        let mut bad_release_dates: Vec<String> = Vec::new();
        let mut default_asc_unlocks: Vec<String> = Vec::new();
        let mut raw_hash_ids: Vec<String> = Vec::new();

        fn scan_str(s: &str, where_str: &str, raw_tags: &mut BTreeMap<String, usize>, extra_hits: &mut Vec<String>, hash_ids: &mut Vec<String>) {
            if let Some(pos) = s.find('#') {
                if s[pos + 1..].chars().next().map(|c| c.is_ascii_digit()).unwrap_or(false) {
                    hash_ids.push(format!("{where_str}: {s}"));
                }
            }
            // Detect camelCase ASCII identifiers (e.g. canBeInBattle, overwriteForce, unBeastOlgaMarie)
            for tok in s.split(|c: char| !c.is_ascii_alphanumeric() && c != '_') {
                if tok.len() >= 5 {
                    let has_lower = tok.chars().any(|c| c.is_ascii_lowercase());
                    let has_upper = tok.chars().any(|c| c.is_ascii_uppercase());
                    let starts_lower = tok.chars().next().map(|c| c.is_ascii_lowercase()).unwrap_or(false);
                    if starts_lower && has_lower && has_upper {
                        *raw_tags.entry(format!("{tok} (e.g. {where_str})")).or_insert(0) += 1;
                    }
                }
            }
            let extra_cnt = ["Ruler", "Avenger", "MoonCancer", "AlterEgo", "Foreigner", "Pretender", "Beast"]
                .iter()
                .filter(|k| s.contains(**k))
                .count();
            if extra_cnt >= 5 {
                extra_hits.push(format!("{where_str}: {s}"));
            }
        }

        fn scan_effects(
            rows: &[SkillEffectRow],
            ctx: &str,
            unparsed: &mut Vec<String>,
            raw_tags: &mut BTreeMap<String, usize>,
            extra_hits: &mut Vec<String>,
            long_conds: &mut Vec<(usize, String, String)>,
            hash_ids: &mut Vec<String>,
        ) {
            for r in rows {
                for note in &r.unresolved_notes {
                    unparsed.push(format!("{ctx} | {} | note={note}", r.label));
                    scan_str(note, ctx, raw_tags, extra_hits, hash_ids);
                }
                scan_str(&r.label, ctx, raw_tags, extra_hits, hash_ids);
                scan_str(&r.target, ctx, raw_tags, extra_hits, hash_ids);
                if let Some(c) = &r.condition {
                    scan_str(c, ctx, raw_tags, extra_hits, hash_ids);
                    for tok in c.split(" · ") {
                        let clen = tok.chars().count();
                        if clen >= 26 {
                            long_conds.push((clen, ctx.to_string(), tok.to_string()));
                        }
                    }
                }
                for v in &r.values {
                    scan_str(v, ctx, raw_tags, extra_hits, hash_ids);
                }
                for m in &r.state_modifiers {
                    scan_str(m, ctx, raw_tags, extra_hits, hash_ids);
                }
                if !r.sub_effects.is_empty() {
                    scan_effects(&r.sub_effects, ctx, unparsed, raw_tags, extra_hits, long_conds, hash_ids);
                }
            }
        }

        for svt in &all_svts {
            let cno = svt.get("collectionNo").and_then(|x| x.as_i64()).unwrap_or(0);
            let nm = svt.get("name").and_then(|x| x.as_str()).unwrap_or("");
            if let Some(tlist) = svt.get("traits").and_then(|v| v.as_array()) {
                for t in tlist {
                    let tid = t.get("id").and_then(|x| x.as_i64()).unwrap_or(0);
                    let tname = t.get("name").and_then(|x| x.as_str()).unwrap_or("");
                    if tid == 5000 || tname == "canBeInBattle" {
                        continue;
                    }
                    if !tname.is_empty() {
                        let (cn, _) = translate_for_region(&lookup.mappings, "trait", tname, "CN");
                        scan_str(&cn, &format!("No.{cno} {nm} svtTrait#{tid}"), &mut raw_tags, &mut extra_class_hits, &mut raw_hash_ids);
                    }
                }
            }
            for tid in extract_trait_ids(svt.get("traits")) {
                if tid == 5000 {
                    continue;
                }
                if let Some(tn) = resolve_trait_name_cn(&lookup, tid) {
                    scan_str(&tn, &format!("No.{cno} {nm} trait#{tid}"), &mut raw_tags, &mut extra_class_hits, &mut raw_hash_ids);
                }
            }
            let profile_costumes = svt.pointer("/profile/costume").and_then(|v| v.as_object());
            if let Some(arr) = svt.get("skills").and_then(|v| v.as_array()) {
                for sk in arr {
                    let sid = sk.get("id").and_then(|x| x.as_i64()).unwrap_or(0);
                    let slot = sk.get("num").and_then(|x| x.as_i64()).unwrap_or(1);
                    let strength = sk.get("strengthStatus").and_then(|x| x.as_i64()).unwrap_or(0);
                    let priority = sk.get("priority").and_then(|x| x.as_i64()).unwrap_or(0);
                    if let Some(d) = build_skill_detail_with_ref_and_costumes(sid, slot, strength, priority, Some(sk), profile_costumes, &lookup, "CN", false) {
                        let ctx = format!("No.{cno} {nm} S{}#{} {}", d.slot, d.id, d.name);
                        if let Some(ref uc) = d.unlock_condition {
                            if let Some(ref s) = uc.summary {
                                if s.contains("灵基再临 1") || s.contains("灵基再临 2") || s.contains("灵基再临 3") {
                                    default_asc_unlocks.push(format!("{ctx}: {s}"));
                                }
                            }
                            if let Some(ref dt) = uc.jp_release_date {
                                if dt.starts_with("2000-") || dt.starts_with("19") {
                                    bad_release_dates.push(format!("{ctx} JP={dt}"));
                                }
                            }
                            if let Some(ref dt) = uc.region_release_date {
                                if dt.starts_with("2000-") || dt.starts_with("19") {
                                    bad_release_dates.push(format!("{ctx} CN={dt}"));
                                }
                            }
                        }
                        if d.effects.is_empty() {
                            empty_skills.push(ctx.clone());
                        }
                        scan_effects(&d.effects, &ctx, &mut unparsed, &mut raw_tags, &mut extra_class_hits, &mut long_conds, &mut raw_hash_ids);
                    }
                }
            }
            let np_overwrites = parse_np_overwrite_variants(svt, &lookup, "CN");
            if let Some(arr) = svt.get("noblePhantasms").and_then(|v| v.as_array()) {
                for np_ref in arr {
                    if let Some(np) = build_np_detail_with_costumes(np_ref, &np_overwrites, profile_costumes, &lookup, "CN") {
                        let ctx = format!("No.{cno} {nm} NP#{} {}", np.id, np.name);
                        if let Some(ref uc) = np.unlock_condition {
                            if let Some(ref dt) = uc.jp_release_date {
                                if dt.starts_with("2000-") || dt.starts_with("19") {
                                    bad_release_dates.push(format!("{ctx} JP={dt}"));
                                }
                            }
                            if let Some(ref dt) = uc.region_release_date {
                                if dt.starts_with("2000-") || dt.starts_with("19") {
                                    bad_release_dates.push(format!("{ctx} CN={dt}"));
                                }
                            }
                        }
                        if np.effects.is_empty() {
                            empty_skills.push(ctx.clone());
                        }
                        scan_effects(&np.effects, &ctx, &mut unparsed, &mut raw_tags, &mut extra_class_hits, &mut long_conds, &mut raw_hash_ids);
                    }
                }
            }
            if let Some(arr) = svt.get("classPassive").and_then(|v| v.as_array()) {
                for (i, sk) in arr.iter().enumerate() {
                    if let Some(sid) = sk.get("id").and_then(|x| x.as_i64()) {
                        if let Some(d) = build_skill_detail(sid, (i + 1) as i64, 0, i as i64, &lookup, "CN", false) {
                            let ctx = format!("No.{cno} {nm} Passive#{} {}", d.id, d.name);
                            if d.effects.is_empty() {
                                empty_skills.push(ctx.clone());
                            }
                            scan_effects(&d.effects, &ctx, &mut unparsed, &mut raw_tags, &mut extra_class_hits, &mut long_conds, &mut raw_hash_ids);
                        }
                    }
                }
            }
            for grp in parse_overwrite_class_passives(svt, &lookup, "CN", false) {
                for sk in &grp.skills {
                    let ctx = format!("No.{cno} {nm} OwPassive#{} {}", sk.id, sk.name);
                    if sk.effects.is_empty() {
                        empty_skills.push(ctx.clone());
                    }
                    scan_effects(&sk.effects, &ctx, &mut unparsed, &mut raw_tags, &mut extra_class_hits, &mut long_conds, &mut raw_hash_ids);
                }
            }
            if matches!(cno, 154 | 474) {
                if let Ok(snap) = parse_servant_p1_snapshot_in_dir(live_dir, cno, "CN") {
                    for p in &snap.class_passives {
                        if p.id == 2662550 || p.id == 304550 {
                            let labels: Vec<&str> = p.effects.iter().map(|e| e.label.as_str()).collect();
                            assert!(
                                !labels.contains(&"弱化状态无效"),
                                "No.{cno} passive {} must NOT contain bogus 弱化状态无效: {:?}",
                                p.name,
                                labels
                            );
                            let death_imm_count = labels.iter().filter(|&&l| l == "即死无效").count();
                            assert_eq!(
                                death_imm_count, 1,
                                "No.{cno} passive {} must have exactly 1 即死无效: {:?}",
                                p.name, labels
                            );
                        }
                    }
                }
            }
            if matches!(cno, 1 | 312 | 335 | 394 | 424 | 444 | 461 | 464 | 475 | 481) {
                if let Ok(snap) = parse_servant_p1_snapshot_in_dir(live_dir, cno, "CN") {
                    println!("=== SNAPSHOT No.{cno} {nm} ===");
                    println!("  combat_forms: {:#?}", snap.combat_forms);
                    if cno == 1 {
                        for sk in &snap.active_skills {
                            println!("  active S{} #{}: {} ({:?})", sk.slot, sk.id, sk.name, sk.variant_label);
                        }
                        for np in &snap.noble_phantasms {
                            println!("  NP #{}: {}", np.id, np.name);
                        }
                        for sk in &snap.class_passives {
                            println!("  basePassive #{}: {}", sk.id, sk.name);
                        }
                        for grp in &snap.overwrite_class_passives {
                            println!("  owPassive {:?} (costumes={:?}): {:?}", grp.label, grp.costume_ids, grp.passive_ids);
                        }
                    }
                    for sk in &snap.class_passives {
                        if matches!(cno, 481 | 461 | 475 | 424) {
                            println!("  passive {} ({}):", sk.id, sk.name);
                            for e in &sk.effects {
                                println!("    - [{}] {} | vals={:?} | cond={:?} | rate={:?} | notes={:?}", e.target, e.label, e.values, e.condition, e.rate, e.unresolved_notes);
                            }
                        }
                    }
                    if cno == 335 {
                        for sk in &snap.active_skills {
                            if sk.slot == 3 {
                                println!("  S3 {} ({}): {:#?}", sk.id, sk.name, sk.effects);
                            }
                        }
                    }
                    if matches!(cno, 444 | 461 | 464 | 475) {
                        for sk in &snap.active_skills {
                            println!("  S{} {} ({}): effects={}", sk.slot, sk.id, sk.name, sk.effects.len());
                            for e in &sk.effects {
                                println!("    - [{}] {} | vals={:?} | cond={:?} | rate={:?} | notes={:?}", e.target, e.label, e.values, e.condition, e.rate, e.unresolved_notes);
                            }
                        }
                        for np in &snap.noble_phantasms {
                            println!("  NP {} ({}): effects={}", np.id, np.name, np.effects.len());
                            for e in &np.effects {
                                println!("    - [{}] {} | vals={:?} | cond={:?} | rate={:?} | notes={:?}", e.target, e.label, e.values, e.condition, e.rate, e.unresolved_notes);
                            }
                        }
                    }
                }
            }
        }

        // Also scan CEs, Mystic Codes, and Command Codes for unparsed effects
        for (_, p) in collect_shard_files(live_dir, "craftEssences.") {
            if let Ok(Value::Array(arr)) = read_json_file(&p) {
                for ce in &arr {
                    let cno = ce.get("collectionNo").and_then(|x| x.as_i64()).unwrap_or(0);
                    let nm = ce.get("name").and_then(|x| x.as_str()).unwrap_or("");
                    if let Some(sks) = ce.get("skills").and_then(|v| v.as_array()) {
                        for sk in sks {
                            if let Some(sid) = sk.get("id").and_then(|x| x.as_i64()) {
                                if let Some(d) = build_skill_detail(sid, 1, 0, 0, &lookup, "CN", false) {
                                    let ctx = format!("CE#{cno} {nm} S#{sid}");
                                    scan_effects(&d.effects, &ctx, &mut unparsed, &mut raw_tags, &mut extra_class_hits, &mut long_conds, &mut raw_hash_ids);
                                }
                            }
                        }
                    }
                }
            }
        }
        if let Ok(Value::Array(arr)) = read_json_file(&live_dir.join("mysticCodes.json")) {
            for mc in &arr {
                let id = mc.get("id").and_then(|x| x.as_i64()).unwrap_or(0);
                let nm = mc.get("name").and_then(|x| x.as_str()).unwrap_or("");
                if let Some(sks) = mc.get("skills").and_then(|v| v.as_array()) {
                    for sk in sks {
                        if let Some(sid) = sk.get("id").and_then(|x| x.as_i64()) {
                            if let Some(d) = build_skill_detail(sid, 1, 0, 0, &lookup, "CN", false) {
                                let ctx = format!("MC#{id} {nm} S#{sid}");
                                scan_effects(&d.effects, &ctx, &mut unparsed, &mut raw_tags, &mut extra_class_hits, &mut long_conds, &mut raw_hash_ids);
                            }
                        }
                    }
                }
            }
        }
        if let Ok(Value::Array(arr)) = read_json_file(&live_dir.join("commandCodes.json")) {
            for cc in &arr {
                let id = cc.get("id").and_then(|x| x.as_i64()).unwrap_or(0);
                let nm = cc.get("name").and_then(|x| x.as_str()).unwrap_or("");
                if let Some(sks) = cc.get("skills").and_then(|v| v.as_array()) {
                    for sk in sks {
                        if let Some(sid) = sk.get("id").and_then(|x| x.as_i64()) {
                            if let Some(d) = build_skill_detail(sid, 1, 0, 0, &lookup, "CN", false) {
                                let ctx = format!("CC#{id} {nm} S#{sid}");
                                scan_effects(&d.effects, &ctx, &mut unparsed, &mut raw_tags, &mut extra_class_hits, &mut long_conds, &mut raw_hash_ids);
                            }
                        }
                    }
                }
            }
        }

        long_conds.sort_by(|a, b| b.0.cmp(&a.0));
        println!("\n=== UNPARSED EFFECTS ({}) ===", unparsed.len());
        for u in &unparsed {
            println!("  {u}");
        }
        println!("\n=== EMPTY SKILLS/NPs/PASSIVES ({}) ===", empty_skills.len());
        for e in &empty_skills {
            println!("  {e}");
        }
        println!("\n=== CAMELCASE / UNTRANSLATED TAGS ({}) ===", raw_tags.len());
        for (k, v) in &raw_tags {
            println!("  [{v}] {k}");
        }
        println!("\n=== EXTRA CLASS LONG LISTS ({}) ===", extra_class_hits.len());
        for h in extra_class_hits.iter().take(40) {
            println!("  {h}");
        }
        println!("\n=== TOP 25 LONGEST CONDITION TOKENS ===");
        let mut seen_tok: HashSet<String> = HashSet::new();
        for (len, ctx, tok) in &long_conds {
            if seen_tok.insert(tok.clone()) {
                println!("  [{len}] {tok}  <-- {ctx}");
                if seen_tok.len() >= 25 {
                    break;
                }
            }
        }
        println!("\n=== RAW #ID LEAKS ({}) ===", raw_hash_ids.len());
        for h in raw_hash_ids.iter().take(40) {
            println!("  {h}");
        }
        assert!(raw_hash_ids.is_empty(), "Found {} raw #ID leaks: {:?}", raw_hash_ids.len(), &raw_hash_ids[..raw_hash_ids.len().min(5)]);
        assert!(unparsed.is_empty(), "Found {} unparsed effects!", unparsed.len());
        assert!(raw_tags.is_empty(), "Found {} camelCase untranslated tags!", raw_tags.len());
        assert!(extra_class_hits.is_empty(), "Found {} verbose Extra-class lists!", extra_class_hits.len());
        assert!(bad_release_dates.is_empty(), "Found {} invalid year-2000 release dates: {:?}", bad_release_dates.len(), &bad_release_dates[..bad_release_dates.len().min(5)]);
        assert!(default_asc_unlocks.is_empty(), "Found {} default ascension unlocks: {:?}", default_asc_unlocks.len(), &default_asc_unlocks[..default_asc_unlocks.len().min(5)]);
    }

    #[test]
    fn trait_links_boolean_and_or_not_and_non_trait_filtering() {
        let mut lookup = empty_test_lookup();
        lookup.mappings.insert(
            "buff_names".to_string(),
            HashMap::from([
                ("攻撃力アップ".to_string(), HashMap::from([("CN".to_string(), "攻击力提升".to_string())])),
                ("威力アップ".to_string(), HashMap::from([("CN".to_string(), "威力提升".to_string())])),
            ]),
        );
        lookup.mappings
            .get_mut("trait")
            .unwrap()
            .insert("2039".to_string(), HashMap::from([("CN".to_string(), "场地:水边".to_string())]));
        lookup.entity_trait_ids = [1, 2, 100, 101, 200, 201, 2001, 2002, 2005, 2019, 2040, 2632, 2821]
            .into_iter()
            .collect();
        lookup.field_trait_ids = [2039].into_iter().collect();

        // 1. Buff with checkIndvType=1 (AND) on ckSelfIndv [2001, 2002] + non-trait HP_HIGHER & Rate<0 -> only trait pill linked!
        let f_and = json!({
            "funcId": 9901,
            "funcType": "addState",
            "funcTargetType": "self",
            "funcTargetTeam": "player",
            "buffs": [{
                "type": "upAtk",
                "name": "攻撃力アップ",
                "ckSelfIndv": [{"id": 2001}, {"id": 2002}],
                "script": {"checkIndvType": 1, "HP_HIGHER": 500}
            }]
        });
        // 2. Buff with checkIndvType=0 (OR) + negative exclusion: [2040, 2632, -2821] -> (猛兽 OR 动物科) AND NOT 夏
        let f_or_not = json!({
            "funcId": 9902,
            "funcType": "addState",
            "funcTargetType": "ptAll",
            "funcTargetTeam": "player",
            "buffs": [{
                "type": "upAtk",
                "name": "攻撃力アップ",
                "ckSelfIndv": [{"id": 2040}, {"id": 2632}, {"id": -2821}],
                "script": {"checkIndvType": 0}
            }]
        });
        // 3. Special attack buff `upDamage` + ckOpIndv=[2002] -> consolidated label `对〔龙〕特攻` with slot="label" link!
        let f_sp_atk = json!({
            "funcId": 9903,
            "funcType": "addState",
            "funcTargetType": "self",
            "funcTargetTeam": "player",
            "buffs": [{
                "type": "upDamage",
                "name": "威力アップ",
                "ckOpIndv": [{"id": 2002}]
            }]
        });
        // 4. Field-only trait (`940001` 水边) + card trait (`4001` Arts) + buff state (`3011` 毒) -> ZERO trait_links!
        let f_non_entity = json!({
            "funcId": 9904,
            "funcType": "addState",
            "funcTargetType": "self",
            "funcTargetTeam": "player",
            "funcquestTvals": [{"id": 940001}],
            "buffs": [{
                "type": "upAtk",
                "name": "攻撃力アップ",
                "ckSelfIndv": [{"id": 4001}],
                "tvals": [{"id": 3011}]
            }]
        });
        // 5. NP 2D `(神性·龙) / (魔性·猛兽)` via AndOrCheckIndividualityList
        let f_np_2d = json!({
            "funcId": 9905,
            "funcType": "damageNpAndOrCheckIndividuality",
            "funcTargetType": "enemyAll",
            "funcTargetTeam": "enemy"
        });
        // 6. Active field trait (`2039` 水边) in `funcquestTvals` AND `fieldIndividuality` -> clickable trait_links!
        let f_field_cond = json!({
            "funcId": 9906,
            "funcType": "addState",
            "funcTargetType": "self",
            "funcTargetTeam": "player",
            "funcquestTvals": [{"id": 2039}],
            "buffs": [{
                "type": "upAtk",
                "name": "攻撃力アップ"
            }]
        });
        let f_field_create = json!({
            "funcId": 9907,
            "funcType": "addStateToField",
            "funcTargetType": "field",
            "funcTargetTeam": "all",
            "buffs": [{
                "type": "fieldIndividuality",
                "name": "フィールド特性付与",
                "vals": [{"id": 2039}]
            }]
        });
        for f in [f_and, f_or_not, f_sp_atk, f_non_entity, f_np_2d, f_field_cond, f_field_create] {
            lookup.base_functions.insert(f["funcId"].as_i64().unwrap(), f);
        }

        let sk = json!({
            "id": 990001,
            "functions": [
                {"funcId": 9901, "svals": [{"Rate": -1000, "Turn": 3, "Value": 200}]},
                {"funcId": 9902, "svals": [{"Rate": 1000, "Turn": 3, "Value": 200}]},
                {"funcId": 9903, "svals": [{"Rate": 1000, "Turn": 3, "Value": 500}]},
                {"funcId": 9904, "svals": [{"Rate": 1000, "Turn": 3, "Value": 300}]},
                {"funcId": 9906, "svals": [{"Rate": 1000, "Turn": 3, "Value": 200}]},
                {"funcId": 9907, "svals": [{"Rate": 1000, "Turn": 3, "Value": 2039}]}
            ]
        });
        let rows = build_skill_effects(&sk, &lookup, false);
        assert_eq!(rows.len(), 6);

        // Row 0: AND [2001, 2002]
        assert_eq!(rows[0].trait_links.len(), 1);
        assert_eq!(rows[0].trait_links[0].slot, "condition");
        assert_eq!(rows[0].trait_links[0].text, "仅〔神性·龙〕");
        assert_eq!(
            rows[0].trait_links[0].expr,
            TraitExprNode::Group {
                op: "and".to_string(),
                negated: false,
                children: vec![
                    TraitExprNode::Term { trait_id: 2001, name: "神性".to_string(), negated: false },
                    TraitExprNode::Term { trait_id: 2002, name: "龙".to_string(), negated: false },
                ],
            }
        );

        // Row 1: (OR [2040, 2632]) AND NOT 2821
        assert_eq!(rows[1].trait_links.len(), 1);
        assert_eq!(rows[1].trait_links[0].slot, "condition");
        assert_eq!(
            rows[1].trait_links[0].expr,
            TraitExprNode::Group {
                op: "and".to_string(),
                negated: false,
                children: vec![
                    TraitExprNode::Group {
                        op: "or".to_string(),
                        negated: false,
                        children: vec![
                            TraitExprNode::Term { trait_id: 2040, name: "猛兽".to_string(), negated: false },
                            TraitExprNode::Term { trait_id: 2632, name: "动物科".to_string(), negated: false },
                        ],
                    },
                    TraitExprNode::Term { trait_id: 2821, name: "夏".to_string(), negated: true },
                ],
            }
        );

        // Row 2: Consolidated label `对〔龙〕特攻` moves trait link to slot="label", text="〔龙〕"
        assert_eq!(rows[2].label, "对〔龙〕特攻");
        assert_eq!(rows[2].trait_links.len(), 1);
        assert_eq!(rows[2].trait_links[0].slot, "label");
        assert_eq!(rows[2].trait_links[0].text, "〔龙〕");
        assert_eq!(
            rows[2].trait_links[0].expr,
            TraitExprNode::Term { trait_id: 2002, name: "龙".to_string(), negated: false }
        );

        // Row 3: Unreferenced quest-field / Card / Buff-state non-entity traits produce ZERO clickable links!
        assert!(
            rows[3].trait_links.is_empty(),
            "Non-entity tags must not emit trait_links, got: {:?}",
            rows[3].trait_links
        );

        // Row 4: Active field condition `场地〔水边〕` emits clickable condition link!
        assert_eq!(rows[4].condition.as_deref(), Some("场地〔水边〕"));
        assert_eq!(rows[4].trait_links.len(), 1);
        assert_eq!(rows[4].trait_links[0].slot, "condition");
        assert_eq!(rows[4].trait_links[0].text, "场地〔水边〕");
        assert_eq!(
            rows[4].trait_links[0].expr,
            TraitExprNode::Term { trait_id: 2039, name: "水边".to_string(), negated: false }
        );

        // Row 5: Active field creation `场地特性〔水边〕` emits clickable value link!
        assert_eq!(rows[5].values, vec!["场地特性〔水边〕"]);
        assert_eq!(rows[5].trait_links.len(), 1);
        assert_eq!(rows[5].trait_links[0].slot, "value");
        assert_eq!(rows[5].trait_links[0].text, "〔水边〕");
        assert_eq!(
            rows[5].trait_links[0].expr,
            TraitExprNode::Term { trait_id: 2039, name: "水边".to_string(), negated: false }
        );

        // Row 4: NP 2D `(神性·龙) / (魔性·猛兽)`
        let np = json!({
            "id": 990002,
            "functions": [{
                "funcId": 9905,
                "svals": [{
                    "Rate": 1000,
                    "Value": 450,
                    "Correction": 1500,
                    "AndOrCheckIndividualityList": [[{"id": 2001}, {"id": 2002}], [{"id": 2019}, {"id": 2040}]]
                }],
                "svals2": [{"Correction": 1625}]
            }]
        });
        let np_rows = build_skill_effects(&np, &lookup, true);
        let sp = np_rows.iter().find(|r| r.label == "特攻倍率").expect("NP special attack row");
        assert_eq!(sp.trait_links.len(), 1);
        assert_eq!(sp.trait_links[0].slot, "condition");
        assert_eq!(
            sp.trait_links[0].expr,
            TraitExprNode::Group {
                op: "or".to_string(),
                negated: false,
                children: vec![
                    TraitExprNode::Group {
                        op: "and".to_string(),
                        negated: false,
                        children: vec![
                            TraitExprNode::Term { trait_id: 2001, name: "神性".to_string(), negated: false },
                            TraitExprNode::Term { trait_id: 2002, name: "龙".to_string(), negated: false },
                        ],
                    },
                    TraitExprNode::Group {
                        op: "and".to_string(),
                        negated: false,
                        children: vec![
                            TraitExprNode::Term { trait_id: 2019, name: "魔性".to_string(), negated: false },
                            TraitExprNode::Term { trait_id: 2040, name: "猛兽".to_string(), negated: false },
                        ],
                    },
                ],
            }
        );

        // Trait catalog counts playable servants & enemies accurately
        let svts = vec![WikiServantSummary {
            id: 100100,
            collection_no: 2,
            name_cn: "呆毛王".to_string(),
            name_tw: "阿爾托莉亞".to_string(),
            name_jp: "アルトリア".to_string(),
            name_en: "Artoria".to_string(),
            name_kr: "아르토리아".to_string(),
            aliases: vec![],
            class_id: 1,
            class_name: "Saber".to_string(),
            rarity: 5,
            cost: 16,
            cards: vec![1, 1, 2, 2, 3],
            np_card: 2,
            np_type: "aoe".to_string(),
            atk_max: 11221,
            hp_max: 15150,
            gender: "female".to_string(),
            attribute: "earth".to_string(),
            trait_ids: vec![2002, 2005],
            field_create_ids: vec![2039],
            field_effect_ids: vec![2039],
            icon: None,
            class_icon: None,
            obtain: "permanent".to_string(),
            svt_type: "normal".to_string(),
            shard_file: "servants.1.json".to_string(),
        }];
        let enemies = vec![WikiEnemySummary {
            id: 9100001,
            name_cn: "飞龙".to_string(),
            name_jp: "ワイバーン".to_string(),
            name_en: "Wyvern".to_string(),
            class_id: 4,
            class_name: "Rider".to_string(),
            rarity: 1,
            attribute: "earth".to_string(),
            gender: String::new(),
            svt_type: "enemy".to_string(),
            trait_ids: vec![2002, 2040],
            icon: None,
            class_icon: None,
            has_detail: false,
        }];
        let catalog = build_trait_catalog(&svts, &enemies, &lookup.mappings);
        let dragon = catalog.iter().find(|c| c.id == 2002).expect("dragon in catalog");
        assert_eq!(dragon.name, "龙");
        assert_eq!(dragon.servant_count, 1);
        assert_eq!(dragon.enemy_count, 1);
        let beast = catalog.iter().find(|c| c.id == 2040).expect("beast in catalog");
        assert_eq!(beast.servant_count, 0);
        assert_eq!(beast.enemy_count, 1);
        let waterside = catalog.iter().find(|c| c.id == 2039).expect("waterside field in catalog");
        assert_eq!(waterside.name, "水边");
        assert_eq!(waterside.category, "field");
        assert_eq!(waterside.servant_count, 1);
        assert_eq!(waterside.enemy_count, 0);
    }

    #[test]
    fn pick_region_name_and_multilang_formatters_cover_all_five_languages() {
        // 1. pick_region_name handles all 5 regions including TW and KR
        assert_eq!(
            pick_region_name("阿尔托莉雅", "阿爾托莉亞", "アルトリア", "Artoria", "아르토리아", "tw"),
            ("阿爾托莉亞".to_string(), true)
        );
        assert_eq!(
            pick_region_name("阿尔托莉雅", "阿爾托莉亞", "アルトリア", "Artoria", "아르토리아", "kr"),
            ("아르토리아".to_string(), true)
        );
        assert_eq!(
            pick_region_name("阿尔托莉雅", "阿爾托莉亞", "アルトリア", "Artoria", "아르토리아", "na"),
            ("Artoria".to_string(), true)
        );
        assert_eq!(
            pick_region_name("阿尔托莉雅", "阿爾托莉亞", "アルトリア", "Artoria", "아르토리아", "jp"),
            ("アルトリア".to_string(), true)
        );
        assert_eq!(
            pick_region_name("阿尔托莉雅", "阿爾托莉亞", "アルトリア", "Artoria", "아르토리아", "cn"),
            ("阿尔托莉雅".to_string(), true)
        );

        // 2. Structured label formatters localize cleanly across en-US, ja-JP, ko-KR, zh-TW, zh-CN
        let sval: Map<String, Value> = serde_json::from_value(json!({"Count": 2, "Turn": 3})).unwrap();
        with_wiki_lang(crate::app_lang::AppLang::EnUs, || {
            assert_eq!(target_label_cn("ptAll"), "All Allies");
            assert_eq!(buff_type_label_cn("upAtk"), "ATK Up");
            assert_eq!(func_type_label_cn("gainNp"), "Charge NP");
            assert_eq!(trigger_timing_cn("attackAfterFunction"), "After Attack");
            assert_eq!(format_duration_hint(&sval).as_deref(), Some("2x · 3T"));
            assert_eq!(voice_group_label("home"), "My Room");
        });
        with_wiki_lang(crate::app_lang::AppLang::JaJp, || {
            assert_eq!(target_label_cn("ptAll"), "味方全体");
            assert_eq!(buff_type_label_cn("upAtk"), "攻撃力アップ");
            assert_eq!(func_type_label_cn("gainNp"), "NPチャージ");
            assert_eq!(trigger_timing_cn("attackAfterFunction"), "攻撃後発動");
            assert_eq!(format_duration_hint(&sval).as_deref(), Some("2回・3T"));
            assert_eq!(voice_group_label("home"), "マイルーム");
        });
        with_wiki_lang(crate::app_lang::AppLang::KoKr, || {
            assert_eq!(target_label_cn("ptAll"), "아군 전체");
            assert_eq!(buff_type_label_cn("upAtk"), "공격력 증가");
            assert_eq!(func_type_label_cn("gainNp"), "NP 충전");
            assert_eq!(trigger_timing_cn("attackAfterFunction"), "공격 후 발동");
            assert_eq!(format_duration_hint(&sval).as_deref(), Some("2회·3턴"));
            assert_eq!(voice_group_label("home"), "마이룸");
        });
        with_wiki_lang(crate::app_lang::AppLang::ZhTw, || {
            assert_eq!(target_label_cn("ptAll"), "己方全體");
            assert_eq!(buff_type_label_cn("upAtk"), "攻擊力提升");
            assert_eq!(voice_group_label("home"), "個人空間");
        });
        // Default (unset) remains ZhCn for deterministic audit regression tests
        assert_eq!(target_label_cn("ptAll"), "己方全体");
        assert_eq!(format_duration_hint(&sval).as_deref(), Some("2次·3回合"));
    }

    #[test]
    fn ai_translation_cache_isolates_languages_and_preserves_legacy_zh_cn_path() {
        struct TempDirGuard(PathBuf);
        impl Drop for TempDirGuard {
            fn drop(&mut self) {
                let _ = fs::remove_dir_all(&self.0);
            }
        }
        let unique = format!(
            "fgaa_ai_translation_test_{}_{}",
            std::process::id(),
            std::time::SystemTime::now()
                .duration_since(std::time::UNIX_EPOCH)
                .unwrap_or_default()
                .as_nanos()
        );
        let root = std::env::temp_dir().join(unique);
        let _guard = TempDirGuard(root.clone());

        let make_rec = |text: &str, target_lang: Option<&str>| WikiAiTranslationRecord {
            kind: "servant".to_string(),
            id: 2,
            enabled: true,
            model: "test-model".to_string(),
            updated_at: "2026-12-21T00:00:00Z".to_string(),
            target_lang: target_lang.map(str::to_string),
            fields: HashMap::from([("name".to_string(), text.to_string())]),
            manual_fields: None,
        };

        // 1. Legacy zh-CN file without targetLang on disk loads under None and "zh-CN"
        let legacy_dir = root.join("ai-translations");
        fs::create_dir_all(&legacy_dir).unwrap();
        let legacy_path = legacy_dir.join("servant_2.json");
        fs::write(
            &legacy_path,
            serde_json::to_vec(&json!({
                "kind": "servant",
                "id": 2,
                "enabled": true,
                "model": "legacy-model",
                "updatedAt": "2026-01-01T00:00:00Z",
                "fields": { "name": "阿尔托莉雅" },
                "manualFields": { "name": "呆毛王" }
            }))
            .unwrap(),
        )
        .unwrap();

        let cn_default = get_ai_translation_in_dir(&root, "servant", 2, None)
            .unwrap()
            .expect("legacy zh-CN file should load when lang is None");
        assert_eq!(cn_default.fields.get("name").map(String::as_str), Some("阿尔托莉雅"));
        assert_eq!(cn_default.target_lang.as_deref(), Some("zh-CN"));

        let cn_explicit = get_ai_translation_in_dir(&root, "servant", 2, Some("zh-CN"))
            .unwrap()
            .expect("legacy zh-CN file should load when lang is zh-CN");
        assert_eq!(cn_explicit.target_lang.as_deref(), Some("zh-CN"));

        // 2. Non-zh-CN queries must NEVER fall back to legacy zh-CN cache
        for other in ["en-US", "zh-TW", "ja-JP", "ko-KR"] {
            assert!(
                get_ai_translation_in_dir(&root, "servant", 2, Some(other))
                    .unwrap()
                    .is_none(),
                "{other} must not fall back to zh-CN cache"
            );
        }

        // 3. Re-saving zh-CN preserves existing manual_fields and stays on servant_2.json
        let resaved_cn = save_ai_translation_in_dir(&root, make_rec("阿尔托莉雅·潘德拉贡", None), Some("zh-CN"))
            .unwrap();
        assert_eq!(resaved_cn.target_lang.as_deref(), Some("zh-CN"));
        assert_eq!(
            resaved_cn
                .manual_fields
                .as_ref()
                .and_then(|m| m.get("name"))
                .map(String::as_str),
            Some("呆毛王")
        );

        // 4. Saving en-US writes servant_2_en-US.json without touching servant_2.json
        let saved_en = save_ai_translation_in_dir(&root, make_rec("Artoria", None), Some("en-US"))
            .unwrap();
        assert_eq!(saved_en.target_lang.as_deref(), Some("en-US"));
        assert!(legacy_dir.join("servant_2_en-US.json").exists());
        assert!(legacy_path.exists());

        // 5. Saving with target_lang embedded on record (lang arg None) routes to that language
        let saved_ko = save_ai_translation_in_dir(
            &root,
            make_rec("아르토리아", Some("ko-KR")),
            None,
        )
        .unwrap();
        assert_eq!(saved_ko.target_lang.as_deref(), Some("ko-KR"));
        assert!(legacy_dir.join("servant_2_ko-KR.json").exists());

        // 6. Explicit lang param takes precedence and normalizes shorthand tags
        let saved_tw = save_ai_translation_in_dir(
            &root,
            make_rec("阿爾托莉亞", Some("en-US")),
            Some("zh-Hant"),
        )
        .unwrap();
        assert_eq!(saved_tw.target_lang.as_deref(), Some("zh-TW"));
        assert!(legacy_dir.join("servant_2_zh-TW.json").exists());

        // 7. Verify all cached languages read back independently
        assert_eq!(
            get_ai_translation_in_dir(&root, "servant", 2, Some("zh-CN"))
                .unwrap()
                .unwrap()
                .fields
                .get("name")
                .map(String::as_str),
            Some("阿尔托莉雅·潘德拉贡")
        );
        assert_eq!(
            get_ai_translation_in_dir(&root, "servant", 2, Some("en-US"))
                .unwrap()
                .unwrap()
                .fields
                .get("name")
                .map(String::as_str),
            Some("Artoria")
        );
        assert_eq!(
            get_ai_translation_in_dir(&root, "servant", 2, Some("ko-KR"))
                .unwrap()
                .unwrap()
                .fields
                .get("name")
                .map(String::as_str),
            Some("아르토리아")
        );
        assert_eq!(
            get_ai_translation_in_dir(&root, "servant", 2, Some("zh-TW"))
                .unwrap()
                .unwrap()
                .fields
                .get("name")
                .map(String::as_str),
            Some("阿爾托莉亞")
        );

        // 8. Toggling enabled and deleting stay strictly isolated per language
        let toggled_en = set_ai_translation_enabled_in_dir(&root, "servant", 2, false, Some("en-US"))
            .unwrap()
            .expect("en-US record exists");
        assert!(!toggled_en.enabled);
        assert!(
            get_ai_translation_in_dir(&root, "servant", 2, Some("zh-CN"))
                .unwrap()
                .unwrap()
                .enabled
        );
        assert!(
            get_ai_translation_in_dir(&root, "servant", 2, Some("ko-KR"))
                .unwrap()
                .unwrap()
                .enabled
        );

        assert!(delete_ai_translation_in_dir(&root, "servant", 2, Some("en-US")).unwrap());
        assert!(get_ai_translation_in_dir(&root, "servant", 2, Some("en-US")).unwrap().is_none());
        assert!(get_ai_translation_in_dir(&root, "servant", 2, Some("zh-CN")).unwrap().is_some());
        assert!(get_ai_translation_in_dir(&root, "servant", 2, Some("ko-KR")).unwrap().is_some());
        assert!(!delete_ai_translation_in_dir(&root, "servant", 2, Some("ja-JP")).unwrap());
    }
}
