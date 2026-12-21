//! Chaldea Online Team Search, Native Rust `DataV2` Decoder, Box Deficit Calculator,
//! 2-hour Disk Cache + Single-Flight Dedup, Offline Fallback, and Gated Community Upload.

use std::collections::{HashMap, HashSet};
use std::fs;
use std::io::Read;
use std::path::{Path, PathBuf};
use std::sync::{Arc, Mutex, OnceLock};
use std::time::{SystemTime, UNIX_EPOCH};

use base64::engine::general_purpose::{
    STANDARD as B64_STD, URL_SAFE as B64_URL, URL_SAFE_NO_PAD as B64_URL_NO_PAD,
};
use base64::Engine as _;
use chrono::{DateTime, Utc};
use flate2::read::GzDecoder;
use serde::{Deserialize, Serialize};
use serde_json::{json, Value};
use sha2::{Digest, Sha256};

use crate::atlas_cache::atomic_write_bytes;
use crate::chaldea_account::{
    apply_chaldea_headers, chaldea_api_hosts, load_stored_auth, CHALDEA_CLIENT_VER,
};
use crate::chaldea_data::{
    self, build_http_client, chaldea_root_dir, ensure_index, get_similar_quest_ids,
};

pub const TEAM_CACHE_TTL_SECS: u64 = 2 * 3600; // 2 hours (matches upstream `expireAfter`)

static IN_FLIGHT: OnceLock<Mutex<HashMap<String, Arc<tokio::sync::Notify>>>> = OnceLock::new();

fn in_flight_map() -> &'static Mutex<HashMap<String, Arc<tokio::sync::Notify>>> {
    IN_FLIGHT.get_or_init(|| Mutex::new(HashMap::new()))
}

fn now_epoch_secs() -> u64 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|d| d.as_secs())
        .unwrap_or(0)
}

fn epoch_to_iso(ts: i64) -> Option<String> {
    if ts <= 0 {
        return None;
    }
    DateTime::<Utc>::from_timestamp(ts, 0).map(|dt| dt.to_rfc3339())
}

fn parse_flexible_i64(v: &Value) -> Option<i64> {
    v.as_i64()
        .or_else(|| v.as_str().and_then(|s| s.trim().parse::<i64>().ok()))
}

// ============================================================================
// Public DTOs (camelCase Tauri contract matching upstream/mxu/src/fgaa/laplace/types.ts)
// ============================================================================

#[derive(Clone, Debug, Default, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct TeamSearchQuery {
    /// "quest" | "teamId" | "author" | "ranking" | "mine" | "voted"
    pub mode: String,
    #[serde(default)]
    pub region: Option<String>,
    #[serde(default)]
    pub quest_id: Option<i64>,
    #[serde(default)]
    pub phase: Option<i64>,
    #[serde(default)]
    pub enemy_hash: Option<String>,
    /// Accepts numeric team ID, share URL (`https://link.chaldea.center/laplace/share?...`), or `G...`/`H4s...` data string.
    #[serde(default)]
    pub team_id_or_share: Option<String>,
    #[serde(default)]
    pub team_id: Option<i64>,
    #[serde(default)]
    pub author: Option<String>,
    #[serde(default)]
    pub username: Option<String>,
    #[serde(default)]
    pub user_id: Option<i64>,
    /// "upvotes" | "downvotes" | "id" | "created"
    #[serde(default)]
    pub sort: Option<String>,
    #[serde(default)]
    pub is_up_vote: Option<bool>,
    #[serde(default)]
    pub limit: Option<usize>,
    #[serde(default)]
    pub offset: Option<usize>,
    #[serde(default)]
    pub force_refresh: Option<bool>,
    #[serde(default)]
    pub account_snapshot: Option<Value>,
}

#[derive(Clone, Debug, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct DecodedTeamSlot {
    pub slot: usize,
    pub svt_id: Option<i64>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub svt_name: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub svt_icon: Option<String>,
    pub lv: i64,
    pub limit_count: i64,
    pub np_level: i64,
    pub skills: [Option<i64>; 3],
    pub append_lvs: Vec<i64>,
    pub ce_id: Option<i64>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub ce_name: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub ce_icon: Option<String>,
    pub ce_lv: i64,
    pub ce_mlb: bool,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub equip2_id: Option<i64>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub equip3_id: Option<i64>,
    pub is_support: bool,
    pub support_type: String,
    pub is_grand: bool,
    pub has_class_board: bool,
    pub has_grand_board: bool,
    pub required_class_board_squares: Vec<i64>,
    pub required_grand_board_squares: Vec<i64>,
}

#[derive(Clone, Debug, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct BoxDeficitItem {
    pub slot: usize,
    /// "missing_servant" | "np_level" | "skill_level" | "missing_ce" | "ce_not_mlb" | "class_board" | "mystic_code"
    pub kind: String,
    pub label: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub svt_id: Option<i64>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub ce_id: Option<i64>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub required: Option<i64>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub owned: Option<i64>,
}

#[derive(Clone, Debug, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct DecodedTeamSummary {
    pub id: i64,
    pub ver: i64,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub app_ver: Option<String>,
    pub user_id: i64,
    pub author: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub username: Option<String>,
    pub quest_id: i64,
    pub phase: i64,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub quest_name: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub enemy_hash: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub created_at: Option<String>,
    pub up: i64,
    pub down: i64,
    pub mine: bool,
    pub voted: bool,
    pub my_vote: i64,
    pub data_v2: String,
    pub slots: Vec<DecodedTeamSlot>,
    pub mystic_code_id: Option<i64>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub mystic_code_name: Option<String>,
    pub mystic_code_level: i64,
    pub turn_count: usize,
    pub has_order_change: bool,
    pub has_crit: bool,
    pub has_face_cards: bool,
    pub similar_quest: bool,
    pub box_deficits: Vec<BoxDeficitItem>,
    pub box_doable: bool,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub decoded_share_json: Option<Value>,
}

#[derive(Clone, Debug, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct TeamSearchResult {
    pub offset: usize,
    pub limit: usize,
    pub total: usize,
    pub cached: bool,
    pub offline: bool,
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub similar_quest_ids: Vec<i64>,
    pub teams: Vec<DecodedTeamSummary>,
}

#[derive(Clone, Debug, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct UploadTeamPayload {
    pub upload_eligible: bool,
    #[serde(default)]
    pub ineligible_reasons: Vec<String>,
    pub quest_id: i64,
    pub phase: i64,
    #[serde(default)]
    pub enemy_hash: Option<String>,
    pub data_v2: String,
    #[serde(default)]
    pub team_id: Option<Value>,
    #[serde(default)]
    pub ver: Option<i64>,
    #[serde(default)]
    pub notes: Option<String>,
}

#[derive(Clone, Debug, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct UploadTeamResult {
    pub team_id: i64,
    pub updated: bool,
}

#[derive(Clone, Debug, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct DeleteTeamResult {
    pub team_id: i64,
    pub deleted: bool,
}

#[derive(Clone, Debug, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
struct DiskTeamCacheEntry {
    cached_at: u64,
    cache_key: String,
    raw_response: Value,
}

// ============================================================================
// Optional Wiki Name/Icon Enrichment
// ============================================================================

struct DisplayHints {
    svts: HashMap<i64, (String, Option<String>)>,
    ces: HashMap<i64, (String, Option<String>)>,
    mcs: HashMap<i64, String>,
    quests: HashMap<i64, String>,
}

impl DisplayHints {
    fn from_loaded_index() -> Self {
        let mut h = Self {
            svts: HashMap::new(),
            ces: HashMap::new(),
            mcs: HashMap::new(),
            quests: HashMap::new(),
        };
        if let Ok(idx) = ensure_index() {
            for s in &idx.servants {
                let name = if !s.name_cn.is_empty() {
                    s.name_cn.clone()
                } else {
                    s.name_jp.clone()
                };
                h.svts.insert(s.id, (name, s.icon.clone()));
            }
            for c in &idx.craft_essences {
                let name = if !c.name_cn.is_empty() {
                    c.name_cn.clone()
                } else {
                    c.name_jp.clone()
                };
                h.ces.insert(c.id, (name, c.icon.clone()));
            }
            for mc in &idx.mystic_codes {
                let name = if !mc.name_cn.is_empty() {
                    mc.name_cn.clone()
                } else {
                    mc.name_jp.clone()
                };
                h.mcs.insert(mc.id, name);
            }
            for q in &idx.quests {
                let name = if !q.name_cn.is_empty() {
                    q.name_cn.clone()
                } else {
                    q.name_jp.clone()
                };
                h.quests.insert(q.id, name);
            }
        }
        h
    }
}

// ============================================================================
// Native Rust DataV2 Decoder (`G` + base64url + gzip AND legacy `H4s...`)
// ============================================================================

fn extract_share_token_from_input(raw: &str) -> Result<(Option<i64>, Option<String>), String> {
    let trimmed = raw.trim();
    if trimmed.is_empty() {
        return Err("Empty team share input".into());
    }
    if let Ok(id) = trimmed.parse::<i64>() {
        if id > 0 {
            return Ok((Some(id), None));
        }
    }
    if trimmed.starts_with("http://") || trimmed.starts_with("https://") {
        let parsed =
            url::Url::parse(trimmed).map_err(|e| format!("Invalid Chaldea share URL: {e}"))?;
        let mut id_param = None;
        let mut data_param = None;
        for (k, v) in parsed.query_pairs() {
            if k == "data" && !v.trim().is_empty() {
                data_param = Some(v.into_owned());
            } else if k == "id" {
                if let Ok(id) = v.trim().parse::<i64>() {
                    if id > 0 {
                        id_param = Some(id);
                    }
                }
            }
        }
        if data_param.is_some() || id_param.is_some() {
            return Ok((id_param, data_param));
        }
        if let Some(seg) = parsed.path_segments().and_then(|s| s.last()) {
            if let Ok(id) = seg.parse::<i64>() {
                if id > 0 {
                    return Ok((Some(id), None));
                }
            }
        }
        return Err("Share URL does not contain 'data' or 'id' parameter".into());
    }
    if trimmed.starts_with('G') || trimmed.starts_with("H4s") {
        return Ok((None, Some(trimmed.to_string())));
    }
    if let Some(rest) = trimmed.strip_prefix('#') {
        if let Ok(id) = rest.trim().parse::<i64>() {
            if id > 0 {
                return Ok((Some(id), None));
            }
        }
    }
    Err(format!(
        "Unrecognized team share format: '{}'",
        trimmed.chars().take(48).collect::<String>()
    ))
}

fn decode_base64_flexible(encoded: &str) -> Result<Vec<u8>, String> {
    let cleaned: String = encoded.chars().filter(|c| !c.is_whitespace()).collect();
    if let Ok(bytes) = B64_URL.decode(&cleaned) {
        return Ok(bytes);
    }
    let no_pad = cleaned.trim_end_matches('=');
    if let Ok(bytes) = B64_URL_NO_PAD.decode(no_pad) {
        return Ok(bytes);
    }
    let std_norm = cleaned.replace('-', "+").replace('_', "/");
    let padded = match std_norm.len() % 4 {
        2 => format!("{std_norm}=="),
        3 => format!("{std_norm}="),
        _ => std_norm,
    };
    B64_STD
        .decode(&padded)
        .map_err(|e| format!("Invalid base64 in DataV2 payload: {e}"))
}

/// Decodes Chaldea `BattleShareData` from either:
/// - DataV2 (`'G' + base64url(gzip(utf8(json)))`)
/// - Legacy V1 (`'H4s...'` raw base64(gzip(utf8(json))))
pub(crate) fn decode_data_v2_json(raw: &str) -> Result<Value, String> {
    let trimmed = raw.trim();
    if trimmed.len() < 4 {
        return Err("DataV2 payload too short".into());
    }
    let payload = if let Some(rest) = trimmed.strip_prefix('G') {
        rest
    } else if trimmed.starts_with("H4s") {
        trimmed
    } else {
        return Err("Unsupported team share encoding (expected 'G...' or 'H4s...')".into());
    };
    let gz_bytes = decode_base64_flexible(payload)?;
    let mut decoder = GzDecoder::new(&gz_bytes[..]);
    let mut json_bytes = Vec::new();
    decoder
        .read_to_end(&mut json_bytes)
        .map_err(|e| format!("Failed to gunzip DataV2 payload: {e}"))?;
    serde_json::from_slice::<Value>(&json_bytes)
        .map_err(|e| format!("Invalid JSON inside DataV2 payload: {e}"))
}

fn parse_decoded_slot(slot: usize, raw: Option<&Value>, hints: &DisplayHints) -> DecodedTeamSlot {
    let Some(obj) = raw.and_then(|v| v.as_object()) else {
        return DecodedTeamSlot {
            slot,
            svt_id: None,
            svt_name: None,
            svt_icon: None,
            lv: 0,
            limit_count: 0,
            np_level: 0,
            skills: [None, None, None],
            append_lvs: vec![],
            ce_id: None,
            ce_name: None,
            ce_icon: None,
            ce_lv: 0,
            ce_mlb: false,
            equip2_id: None,
            equip3_id: None,
            is_support: false,
            support_type: "none".to_string(),
            is_grand: false,
            has_class_board: false,
            has_grand_board: false,
            required_class_board_squares: vec![],
            required_grand_board_squares: vec![],
        };
    };

    let svt_id = obj.get("svtId").and_then(|v| v.as_i64()).filter(|&v| v > 0);
    let (svt_name, svt_icon) = svt_id
        .and_then(|id| hints.svts.get(&id))
        .map(|(n, ic)| (Some(n.clone()), ic.clone()))
        .unwrap_or((None, None));
    let lv = obj.get("lv").and_then(|v| v.as_i64()).unwrap_or(1);
    let limit_count = obj.get("limitCount").and_then(|v| v.as_i64()).unwrap_or(4);
    let np_level = obj.get("tdLv").and_then(|v| v.as_i64()).unwrap_or(1);
    let sk_vec: Vec<i64> = obj
        .get("skillLvs")
        .and_then(|v| v.as_array())
        .map(|a| a.iter().map(|x| x.as_i64().unwrap_or(10)).collect())
        .unwrap_or_else(|| vec![10, 10, 10]);
    let skills = [
        sk_vec.first().copied(),
        sk_vec.get(1).copied(),
        sk_vec.get(2).copied(),
    ];
    let append_lvs: Vec<i64> = obj
        .get("appendLvs")
        .and_then(|v| v.as_array())
        .map(|a| a.iter().map(|x| x.as_i64().unwrap_or(0)).collect())
        .unwrap_or_default();

    let equip1 = obj.get("equip1").and_then(|v| v.as_object());
    let ce_id = equip1
        .and_then(|e| e.get("id"))
        .or_else(|| obj.get("ceId"))
        .and_then(|v| v.as_i64())
        .filter(|&v| v > 0);
    let (ce_name, ce_icon) = ce_id
        .and_then(|id| hints.ces.get(&id))
        .map(|(n, ic)| (Some(n.clone()), ic.clone()))
        .unwrap_or((None, None));
    let ce_lv = equip1
        .and_then(|e| e.get("lv"))
        .or_else(|| obj.get("ceLv"))
        .and_then(|v| v.as_i64())
        .unwrap_or(0);
    let ce_mlb = equip1
        .and_then(|e| e.get("limitBreak"))
        .or_else(|| obj.get("ceLimitBreak"))
        .and_then(|v| v.as_bool())
        .unwrap_or(false);
    let equip2_id = obj
        .get("equip2")
        .and_then(|v| v.get("id"))
        .and_then(|v| v.as_i64())
        .filter(|&v| v > 0);
    let equip3_id = obj
        .get("equip3")
        .and_then(|v| v.get("id"))
        .and_then(|v| v.as_i64())
        .filter(|&v| v > 0);

    let support_type = obj
        .get("supportType")
        .and_then(|v| v.as_str())
        .unwrap_or("none")
        .to_string();
    let is_support = support_type != "none";
    let is_grand = obj
        .get("grandSvt")
        .and_then(|v| v.as_bool())
        .unwrap_or(false);

    let req_cb: Vec<i64> = obj
        .get("classBoardData")
        .and_then(|v| v.get("classBoardSquares"))
        .and_then(|v| v.as_array())
        .map(|a| a.iter().filter_map(|x| x.as_i64()).collect())
        .unwrap_or_default();
    let req_gb: Vec<i64> = obj
        .get("classBoardData")
        .and_then(|v| v.get("grandClassBoardSquares"))
        .and_then(|v| v.as_array())
        .map(|a| a.iter().filter_map(|x| x.as_i64()).collect())
        .unwrap_or_default();

    DecodedTeamSlot {
        slot,
        svt_id,
        svt_name,
        svt_icon,
        lv,
        limit_count,
        np_level,
        skills,
        append_lvs,
        ce_id,
        ce_name,
        ce_icon,
        ce_lv,
        ce_mlb,
        equip2_id,
        equip3_id,
        is_support,
        support_type,
        is_grand,
        has_class_board: !req_cb.is_empty(),
        has_grand_board: !req_gb.is_empty(),
        required_class_board_squares: req_cb,
        required_grand_board_squares: req_gb,
    }
}

// ============================================================================
// Box Deficit Calculator (against FGAA AccountSnapshot)
// ============================================================================

struct OwnedServant {
    instance_id: String,
    servant_id: i64,
    level: Option<i64>,
    np_level: Option<i64>,
    skills: Vec<Option<i64>>,
    append_skills: Vec<Option<i64>>,
}

struct OwnedCe {
    ce_id: i64,
    mlb: Option<bool>,
    count: i64,
}

struct SnapshotIndex {
    servants: Vec<OwnedServant>,
    ces: Vec<OwnedCe>,
    mystic_codes: HashMap<i64, i64>,
    enhanced_class_squares: HashSet<i64>,
    enhanced_grand_squares: HashSet<i64>,
}

impl SnapshotIndex {
    fn from_value(snap: &Value) -> Self {
        let mut servants = Vec::new();
        let svt_iter: Vec<&Value> = match snap.get("servants") {
            Some(Value::Object(m)) => m.values().collect(),
            Some(Value::Array(a)) => a.iter().collect(),
            _ => Vec::new(),
        };
        for (idx, s) in svt_iter.into_iter().enumerate() {
            let Some(svt_id) = s
                .get("servantId")
                .or_else(|| s.get("svtId"))
                .and_then(|v| v.as_i64())
                .filter(|&v| v > 0)
            else {
                continue;
            };
            let instance_id = s
                .get("instanceId")
                .and_then(|v| v.as_str())
                .map(|x| x.to_string())
                .unwrap_or_else(|| format!("svt_{svt_id}_{idx}"));
            let skills = s
                .get("skills")
                .and_then(|v| v.as_array())
                .map(|a| a.iter().map(|x| x.as_i64()).collect())
                .unwrap_or_default();
            let append_skills = s
                .get("appendSkills")
                .and_then(|v| v.as_array())
                .map(|a| a.iter().map(|x| x.as_i64()).collect())
                .unwrap_or_default();
            servants.push(OwnedServant {
                instance_id,
                servant_id: svt_id,
                level: s.get("level").and_then(|v| v.as_i64()),
                np_level: s.get("npLevel").and_then(|v| v.as_i64()),
                skills,
                append_skills,
            });
        }

        let mut ces = Vec::new();
        let ce_iter: Vec<&Value> = match snap.get("craftEssences") {
            Some(Value::Object(m)) => m.values().collect(),
            Some(Value::Array(a)) => a.iter().collect(),
            _ => Vec::new(),
        };
        for c in ce_iter {
            let Some(ce_id) = c
                .get("ceId")
                .or_else(|| c.get("id"))
                .and_then(|v| v.as_i64())
                .filter(|&v| v > 0)
            else {
                continue;
            };
            ces.push(OwnedCe {
                ce_id,
                mlb: c.get("mlb").and_then(|v| v.as_bool()),
                count: c.get("count").and_then(|v| v.as_i64()).unwrap_or(1),
            });
        }

        let mut mystic_codes = HashMap::new();
        match snap.get("mysticCodes") {
            Some(Value::Object(m)) => {
                for (k, v) in m {
                    let mc_id = v
                        .get("mcId")
                        .and_then(|x| x.as_i64())
                        .or_else(|| k.parse::<i64>().ok())
                        .unwrap_or(0);
                    if mc_id > 0 {
                        let lv = v
                            .get("level")
                            .and_then(|x| x.as_i64())
                            .or_else(|| v.as_i64())
                            .unwrap_or(1);
                        mystic_codes.insert(mc_id, lv);
                    }
                }
            }
            Some(Value::Array(a)) => {
                for v in a {
                    if let Some(mc_id) = v.get("mcId").and_then(|x| x.as_i64()).filter(|&x| x > 0) {
                        let lv = v.get("level").and_then(|x| x.as_i64()).unwrap_or(1);
                        mystic_codes.insert(mc_id, lv);
                    }
                }
            }
            _ => {}
        }

        let collect_board_squares = |keys: &[&str]| -> HashSet<i64> {
            let mut set = HashSet::new();
            for key in keys {
                if let Some(obj) = snap.get(*key).and_then(|v| v.as_object()) {
                    for board_val in obj.values() {
                        let nodes_opt = board_val
                            .get("nodes")
                            .and_then(|v| v.as_array())
                            .or_else(|| board_val.as_array());
                        if let Some(nodes) = nodes_opt {
                            for n in nodes {
                                let st = n.get("status").and_then(|v| v.as_str()).unwrap_or("");
                                if matches!(st, "enhanced" | "unlocked") {
                                    if let Some(id) = n.get("nodeId").and_then(|v| {
                                        v.as_i64().or_else(|| {
                                            v.as_str().and_then(|s| s.parse::<i64>().ok())
                                        })
                                    }) {
                                        set.insert(id);
                                    }
                                }
                            }
                        }
                    }
                }
            }
            set
        };

        let enhanced_class_squares = collect_board_squares(&["classBoards", "classBoardSquares"]);
        let enhanced_grand_squares =
            collect_board_squares(&["grandClassBoards", "grandClassBoardSquares"]);

        Self {
            servants,
            ces,
            mystic_codes,
            enhanced_class_squares,
            enhanced_grand_squares,
        }
    }
}

pub(crate) fn compute_box_deficits(
    slots: &[DecodedTeamSlot],
    mystic_code_id: Option<i64>,
    account_snapshot: Option<&Value>,
) -> Vec<BoxDeficitItem> {
    let Some(snap_val) = account_snapshot.filter(|v| v.is_object()) else {
        return Vec::new();
    };
    let idx = SnapshotIndex::from_value(snap_val);
    let mut deficits = Vec::new();
    let mut used_svt_instances: HashSet<String> = HashSet::new();

    for slot in slots {
        if slot.is_support {
            continue;
        }
        if let Some(req_svt_id) = slot.svt_id {
            let svt_label = slot
                .svt_name
                .clone()
                .unwrap_or_else(|| format!("#{req_svt_id}"));
            let best = idx
                .servants
                .iter()
                .filter(|s| {
                    s.servant_id == req_svt_id && !used_svt_instances.contains(&s.instance_id)
                })
                .max_by_key(|s| {
                    (
                        s.np_level.unwrap_or(0),
                        s.level.unwrap_or(0),
                        s.skills.iter().flatten().sum::<i64>(),
                    )
                });
            match best {
                None => {
                    deficits.push(BoxDeficitItem {
                        slot: slot.slot,
                        kind: "missing_servant".into(),
                        label: format!("Missing {svt_label}"),
                        svt_id: Some(req_svt_id),
                        ce_id: None,
                        required: Some(1),
                        owned: Some(0),
                    });
                }
                Some(owned) => {
                    used_svt_instances.insert(owned.instance_id.clone());
                    if let Some(owned_np) = owned.np_level {
                        if slot.np_level > owned_np {
                            deficits.push(BoxDeficitItem {
                                slot: slot.slot,
                                kind: "np_level".into(),
                                label: format!("{svt_label} NP{} (owned NP{owned_np})", slot.np_level),
                                svt_id: Some(req_svt_id),
                                ce_id: None,
                                required: Some(slot.np_level),
                                owned: Some(owned_np),
                            });
                        }
                    }
                    if let Some(owned_lv) = owned.level {
                        if slot.lv > owned_lv {
                            deficits.push(BoxDeficitItem {
                                slot: slot.slot,
                                kind: "skill_level".into(),
                                label: format!("{svt_label} Lv.{} (owned Lv.{owned_lv})", slot.lv),
                                svt_id: Some(req_svt_id),
                                ce_id: None,
                                required: Some(slot.lv),
                                owned: Some(owned_lv),
                            });
                        }
                    }
                    for (i, req_sk_opt) in slot.skills.iter().enumerate() {
                        let Some(req_sk) = *req_sk_opt else { continue };
                        if let Some(Some(owned_sk)) = owned.skills.get(i) {
                            if req_sk > *owned_sk {
                                deficits.push(BoxDeficitItem {
                                    slot: slot.slot,
                                    kind: "skill_level".into(),
                                    label: format!(
                                        "{svt_label} S{} Lv.{req_sk} (owned Lv.{owned_sk})",
                                        i + 1
                                    ),
                                    svt_id: Some(req_svt_id),
                                    ce_id: None,
                                    required: Some(req_sk),
                                    owned: Some(*owned_sk),
                                });
                            }
                        }
                    }
                    for (i, &req_ap) in slot.append_lvs.iter().take(5).enumerate() {
                        if req_ap <= 0 {
                            continue;
                        }
                        if let Some(Some(owned_ap)) = owned.append_skills.get(i) {
                            if req_ap > *owned_ap {
                                deficits.push(BoxDeficitItem {
                                    slot: slot.slot,
                                    kind: "skill_level".into(),
                                    label: format!(
                                        "{svt_label} A{} Lv.{req_ap} (owned Lv.{owned_ap})",
                                        i + 1
                                    ),
                                    svt_id: Some(req_svt_id),
                                    ce_id: None,
                                    required: Some(req_ap),
                                    owned: Some(*owned_ap),
                                });
                            }
                        }
                    }
                }
            }
        }

        if let Some(req_ce_id) = slot.ce_id {
            let ce_label = slot
                .ce_name
                .clone()
                .unwrap_or_else(|| format!("CE #{req_ce_id}"));
            let matching_ces: Vec<&OwnedCe> = idx
                .ces
                .iter()
                .filter(|c| c.ce_id == req_ce_id && c.count > 0)
                .collect();
            if matching_ces.is_empty() {
                deficits.push(BoxDeficitItem {
                    slot: slot.slot,
                    kind: "missing_ce".into(),
                    label: format!("Missing {ce_label}"),
                    svt_id: None,
                    ce_id: Some(req_ce_id),
                    required: Some(1),
                    owned: Some(0),
                });
            } else if slot.ce_mlb && !matching_ces.iter().any(|c| c.mlb == Some(true)) {
                deficits.push(BoxDeficitItem {
                    slot: slot.slot,
                    kind: "ce_not_mlb".into(),
                    label: format!("{ce_label} MLB required"),
                    svt_id: None,
                    ce_id: Some(req_ce_id),
                    required: Some(4),
                    owned: Some(0),
                });
            }
        }

        if !slot.required_class_board_squares.is_empty() {
            let missing_count = slot
                .required_class_board_squares
                .iter()
                .filter(|sq| !idx.enhanced_class_squares.contains(sq))
                .count();
            if missing_count > 0 {
                deficits.push(BoxDeficitItem {
                    slot: slot.slot,
                    kind: "class_board".into(),
                    label: format!("Missing {missing_count} class score nodes"),
                    svt_id: slot.svt_id,
                    ce_id: None,
                    required: Some(slot.required_class_board_squares.len() as i64),
                    owned: Some((slot.required_class_board_squares.len() - missing_count) as i64),
                });
            }
        }
        if !slot.required_grand_board_squares.is_empty() {
            let missing_count = slot
                .required_grand_board_squares
                .iter()
                .filter(|sq| !idx.enhanced_grand_squares.contains(sq))
                .count();
            if missing_count > 0 {
                deficits.push(BoxDeficitItem {
                    slot: slot.slot,
                    kind: "class_board".into(),
                    label: format!("Missing {missing_count} grand score nodes"),
                    svt_id: slot.svt_id,
                    ce_id: None,
                    required: Some(slot.required_grand_board_squares.len() as i64),
                    owned: Some((slot.required_grand_board_squares.len() - missing_count) as i64),
                });
            }
        }
    }

    if let Some(mc_id) = mystic_code_id.filter(|&id| id > 0) {
        if !idx.mystic_codes.is_empty() && !idx.mystic_codes.contains_key(&mc_id) {
            deficits.push(BoxDeficitItem {
                slot: 0,
                kind: "mystic_code".into(),
                label: format!("Missing Mystic Code #{mc_id}"),
                svt_id: None,
                ce_id: None,
                required: Some(1),
                owned: Some(0),
            });
        }
    }

    deficits
}

/// Decodes a `BattleShareData` payload (DataV2 or legacy H4s) into a `DecodedTeamSummary`.
pub(crate) fn decode_share_to_summary(
    meta: Option<&Value>,
    data_v2: &str,
    account_snapshot: Option<&Value>,
    include_share_data: bool,
    requested_quest_id: Option<i64>,
    current_user_id: Option<i64>,
) -> Result<DecodedTeamSummary, String> {
    let decoded = decode_data_v2_json(data_v2)?;
    let hints = DisplayHints::from_loaded_index();

    let team = decoded.get("team").unwrap_or(&Value::Null);
    let mut raw_slots: Vec<Option<&Value>> = Vec::with_capacity(6);
    if let Some(svts) = team.get("svts").and_then(|v| v.as_array()) {
        for i in 0..6 {
            raw_slots.push(svts.get(i));
        }
    } else {
        let on_field = team.get("onFieldSvts").and_then(|v| v.as_array());
        let backup = team.get("backupSvts").and_then(|v| v.as_array());
        for i in 0..3 {
            raw_slots.push(on_field.and_then(|a| a.get(i)));
        }
        for i in 0..3 {
            raw_slots.push(backup.and_then(|a| a.get(i)));
        }
    }

    let slots: Vec<DecodedTeamSlot> = raw_slots
        .into_iter()
        .enumerate()
        .map(|(i, s)| parse_decoded_slot(i, s, &hints))
        .collect();

    let mystic_code_id = team
        .pointer("/mysticCode/mysticCodeId")
        .or_else(|| team.pointer("/mysticCode/id"))
        .and_then(|v| v.as_i64())
        .filter(|&v| v > 0);
    let mystic_code_name = mystic_code_id.and_then(|id| hints.mcs.get(&id).cloned());
    let mystic_code_level = team
        .pointer("/mysticCode/level")
        .and_then(|v| v.as_i64())
        .unwrap_or(10);

    let actions = decoded
        .get("actions")
        .and_then(|v| v.as_array())
        .cloned()
        .unwrap_or_default();
    let mut turn_count = 0usize;
    let mut has_crit = decoded
        .get("isCritTeam")
        .and_then(|v| v.as_bool())
        .unwrap_or(false);
    let mut has_face_cards = false;

    for action in &actions {
        if action.get("type").and_then(|v| v.as_str()) == Some("attack") {
            turn_count += 1;
            if let Some(attacks) = action.get("attacks").and_then(|v| v.as_array()) {
                for atk in attacks {
                    if atk.get("critical").and_then(|v| v.as_bool()) == Some(true) {
                        has_crit = true;
                    }
                    let is_td = atk.get("isTD").and_then(|v| v.as_bool()).unwrap_or(false);
                    let card_type = atk.get("cardType").and_then(|v| v.as_i64()).unwrap_or(0);
                    if !is_td && card_type != 4 {
                        has_face_cards = true;
                    }
                }
            }
        }
    }

    let has_order_change = decoded
        .pointer("/delegate/replaceMemberIndexes")
        .and_then(|v| v.as_array())
        .map(|a| !a.is_empty())
        .unwrap_or(false);

    let box_deficits = compute_box_deficits(&slots, mystic_code_id, account_snapshot);
    let box_doable = box_deficits.is_empty();

    let quest_obj = decoded.get("quest").unwrap_or(&Value::Null);
    let id = meta
        .and_then(|m| m.get("id"))
        .and_then(|v| v.as_i64())
        .unwrap_or(0);
    let ver = meta
        .and_then(|m| m.get("ver"))
        .and_then(|v| v.as_i64())
        .unwrap_or(2);
    let app_ver = meta
        .and_then(|m| m.get("app_ver"))
        .and_then(|v| v.as_str())
        .map(|s| s.to_string());
    let user_id = meta
        .and_then(|m| m.get("user_id"))
        .and_then(|v| v.as_i64())
        .unwrap_or(0);
    let username = meta
        .and_then(|m| m.get("username"))
        .and_then(|v| v.as_str())
        .map(|s| s.to_string());
    let author = username
        .clone()
        .filter(|s| !s.trim().is_empty())
        .unwrap_or_else(|| {
            if user_id > 0 {
                format!("user#{user_id}")
            } else {
                "local".to_string()
            }
        });
    let quest_id = meta
        .and_then(|m| m.get("quest_id"))
        .and_then(|v| v.as_i64())
        .or_else(|| quest_obj.get("id").and_then(|v| v.as_i64()))
        .unwrap_or(0);
    let quest_name = hints.quests.get(&quest_id).cloned();
    let phase = meta
        .and_then(|m| m.get("phase"))
        .and_then(|v| v.as_i64())
        .or_else(|| quest_obj.get("phase").and_then(|v| v.as_i64()))
        .unwrap_or(1);
    let enemy_hash = meta
        .and_then(|m| m.get("enemy_hash"))
        .and_then(|v| v.as_str())
        .or_else(|| quest_obj.get("enemyHash").and_then(|v| v.as_str()))
        .map(|s| s.to_string());
    let created_at = meta
        .and_then(|m| m.get("created_at"))
        .and_then(|v| v.as_i64())
        .and_then(epoch_to_iso);

    let up = meta
        .and_then(|m| m.get("up").or_else(|| m.pointer("/votes/up")))
        .and_then(|v| v.as_i64())
        .unwrap_or(0);
    let down = meta
        .and_then(|m| m.get("down").or_else(|| m.pointer("/votes/down")))
        .and_then(|v| v.as_i64())
        .unwrap_or(0);
    let my_vote = meta
        .and_then(|m| m.get("mine").or_else(|| m.pointer("/votes/mine")))
        .and_then(|v| v.as_i64())
        .unwrap_or(0);
    let mine = current_user_id.is_some_and(|uid| uid > 0 && uid == user_id);
    let voted = my_vote > 0;
    let similar_quest = requested_quest_id.is_some_and(|req| req > 0 && quest_id > 0 && req != quest_id);

    Ok(DecodedTeamSummary {
        id,
        ver,
        app_ver,
        user_id,
        author,
        username,
        quest_id,
        phase,
        quest_name,
        enemy_hash,
        created_at,
        up,
        down,
        mine,
        voted,
        my_vote,
        data_v2: data_v2.trim().to_string(),
        slots,
        mystic_code_id,
        mystic_code_name,
        mystic_code_level,
        turn_count,
        has_order_change,
        has_crit,
        has_face_cards,
        similar_quest,
        box_deficits,
        box_doable,
        decoded_share_json: if include_share_data {
            Some(decoded)
        } else {
            None
        },
    })
}

// ============================================================================
// 2-Hour Disk Cache + Single-Flight Dedup + Offline Fallback
// ============================================================================

fn teams_cache_dir(root: &Path) -> PathBuf {
    root.join("teams-cache")
}

fn cache_file_for_key(root: &Path, cache_key: &str) -> PathBuf {
    let mut hasher = Sha256::new();
    hasher.update(cache_key.as_bytes());
    let hex = format!("{:x}", hasher.finalize());
    teams_cache_dir(root).join(format!("{hex}.json"))
}

fn read_team_cache(path: &Path) -> Option<DiskTeamCacheEntry> {
    if !path.exists() {
        return None;
    }
    let raw = fs::read(path).ok()?;
    serde_json::from_slice::<DiskTeamCacheEntry>(&raw).ok()
}

fn write_team_cache(path: &Path, cache_key: &str, raw_response: &Value) -> Result<(), String> {
    let entry = DiskTeamCacheEntry {
        cached_at: now_epoch_secs(),
        cache_key: cache_key.to_string(),
        raw_response: raw_response.clone(),
    };
    let bytes =
        serde_json::to_vec(&entry).map_err(|e| format!("Serialize team cache failed: {e}"))?;
    atomic_write_bytes(path, &bytes)
}

pub(crate) fn invalidate_teams_cache_in_dir(root: &Path) {
    let dir = teams_cache_dir(root);
    if let Ok(entries) = fs::read_dir(&dir) {
        for entry in entries.flatten() {
            let p = entry.path();
            if p.extension().and_then(|s| s.to_str()) == Some("json") {
                let _ = fs::remove_file(p);
            }
        }
    }
}

fn build_search_endpoint(
    query: &TeamSearchQuery,
    similar_quest_ids: &[i64],
    auth_user_id: Option<i64>,
) -> Result<(String, bool), String> {
    let mode = query.mode.trim();
    let limit = query.limit.unwrap_or(200).clamp(1, 500);
    let offset = query.offset.unwrap_or(0);

    match mode {
        "quest" => {
            let quest_id = query
                .quest_id
                .filter(|&id| id > 0)
                .ok_or_else(|| "questId is required for mode='quest'".to_string())?;
            let mut params: Vec<(String, String)> = Vec::new();
            let mut qids: Vec<i64> = if similar_quest_ids.len() > 1 {
                similar_quest_ids.to_vec()
            } else {
                vec![quest_id]
            };
            qids.sort();
            qids.dedup();
            for qid in qids {
                params.push(("questId".into(), qid.to_string()));
            }
            if let Some(phase) = query.phase.filter(|&p| p > 0) {
                params.push(("phase".into(), phase.to_string()));
            }
            if let Some(eh) = query
                .enemy_hash
                .as_deref()
                .map(str::trim)
                .filter(|s| !s.is_empty())
            {
                params.push(("enemyHash".into(), eh.to_string()));
            }
            let sort = query.sort.as_deref().unwrap_or("upvotes");
            params.push(("sort".into(), sort.to_string()));
            params.push(("limit".into(), limit.to_string()));
            if offset > 0 {
                params.push(("offset".into(), offset.to_string()));
            }
            Ok((encode_endpoint("/api/v1/teams/", &params), false))
        }
        "teamId" => {
            let id = query
                .team_id
                .filter(|&v| v > 0)
                .or_else(|| {
                    query
                        .team_id_or_share
                        .as_deref()
                        .and_then(|s| extract_share_token_from_input(s).ok())
                        .and_then(|(id_opt, _)| id_opt)
                })
                .ok_or_else(|| "Valid numeric teamId is required".to_string())?;
            Ok((format!("/api/v1/teams/{id}"), true))
        }
        "author" => {
            let mut params: Vec<(String, String)> = Vec::new();
            let author_name = query
                .author
                .as_deref()
                .or(query.username.as_deref())
                .map(str::trim)
                .filter(|s| !s.is_empty());
            if let Some(name) = author_name {
                params.push(("username".into(), name.to_string()));
            } else if let Some(uid) = query.user_id.filter(|&v| v > 0) {
                params.push(("userId".into(), uid.to_string()));
            } else {
                return Err("author username or userId is required for mode='author'".into());
            }
            let sort = query.sort.as_deref().unwrap_or("id");
            params.push(("sort".into(), sort.to_string()));
            params.push(("limit".into(), limit.to_string()));
            if offset > 0 {
                params.push(("offset".into(), offset.to_string()));
            }
            Ok((encode_endpoint("/api/v1/teams/", &params), false))
        }
        "ranking" => {
            let mut params: Vec<(String, String)> = Vec::new();
            let sort = query.sort.as_deref().unwrap_or("downvotes");
            params.push(("sort".into(), sort.to_string()));
            params.push(("limit".into(), limit.to_string()));
            if offset > 0 {
                params.push(("offset".into(), offset.to_string()));
            }
            Ok((encode_endpoint("/api/v1/teams/ranking", &params), false))
        }
        "mine" => {
            let uid = query
                .user_id
                .filter(|&v| v > 0)
                .or(auth_user_id.filter(|&v| v > 0))
                .ok_or_else(|| {
                    "CHALDEA_AUTH_REQUIRED: Sign in to Chaldea to view your uploaded teams"
                        .to_string()
                })?;
            let mut params: Vec<(String, String)> = vec![
                ("userId".into(), uid.to_string()),
                ("sort".into(), query.sort.as_deref().unwrap_or("id").to_string()),
                ("limit".into(), limit.to_string()),
            ];
            if offset > 0 {
                params.push(("offset".into(), offset.to_string()));
            }
            Ok((encode_endpoint("/api/v1/teams/", &params), false))
        }
        "voted" => {
            let uid = query
                .user_id
                .filter(|&v| v > 0)
                .or(auth_user_id.filter(|&v| v > 0))
                .ok_or_else(|| {
                    "CHALDEA_AUTH_REQUIRED: Sign in to Chaldea to view your liked teams".to_string()
                })?;
            let vote_val = if query.is_up_vote.unwrap_or(true) { 1 } else { -1 };
            let mut params: Vec<(String, String)> = vec![
                ("userId".into(), uid.to_string()),
                ("value".into(), vote_val.to_string()),
                ("limit".into(), limit.to_string()),
            ];
            if offset > 0 {
                params.push(("offset".into(), offset.to_string()));
            }
            Ok((encode_endpoint("/api/v1/teams/voted", &params), false))
        }
        other => Err(format!(
            "Unsupported team search mode '{other}' (expected quest|teamId|author|ranking|mine|voted)"
        )),
    }
}

fn encode_endpoint(base_path: &str, params: &[(String, String)]) -> String {
    if params.is_empty() {
        return base_path.to_string();
    }
    let qs: Vec<String> = params
        .iter()
        .map(|(k, v)| format!("{}={}", urlencoding::encode(k), urlencoding::encode(v)))
        .collect();
    format!("{base_path}?{}", qs.join("&"))
}

async fn fetch_raw_teams_endpoint(
    hosts: &[&str],
    endpoint: &str,
    bearer_token: Option<&str>,
) -> Result<Value, String> {
    if hosts.is_empty() {
        return Err("offline_mode_no_hosts".to_string());
    }
    let client = build_http_client()?;
    let mut last_err = String::from("No Chaldea API hosts configured");
    for host in hosts {
        let url = format!("{}{}", host.trim_end_matches('/'), endpoint);
        let req = apply_chaldea_headers(client.get(&url), bearer_token);
        match req.send().await {
            Ok(resp) => {
                let status = resp.status();
                let text = resp.text().await.unwrap_or_default();
                if status.is_success() {
                    return serde_json::from_str::<Value>(&text)
                        .map_err(|e| format!("Invalid JSON from Chaldea Teams API: {e}"));
                }
                if status == reqwest::StatusCode::UNAUTHORIZED {
                    return Err(
                        "CHALDEA_AUTH_EXPIRED: Chaldea session expired; please sign in again".into(),
                    );
                }
                if status == reqwest::StatusCode::NOT_FOUND {
                    return Err("TEAM_NOT_FOUND: Requested team was not found".into());
                }
                last_err = format!(
                    "HTTP {} from {}: {}",
                    status.as_u16(),
                    url,
                    text.chars().take(200).collect::<String>()
                );
            }
            Err(e) => {
                last_err = format!("CHALDEA_NETWORK_ERROR: {e}");
            }
        }
    }
    Err(last_err)
}

fn decode_team_search_response(
    raw: &Value,
    is_single_team: bool,
    cached: bool,
    offline: bool,
    account_snapshot: Option<&Value>,
    similar_quest_ids: &[i64],
    requested_quest_id: Option<i64>,
    current_user_id: Option<i64>,
) -> TeamSearchResult {
    if is_single_team {
        let mut teams = Vec::new();
        if let Some(data_str) = raw.get("data").and_then(|v| v.as_str()) {
            if let Ok(summary) = decode_share_to_summary(
                Some(raw),
                data_str,
                account_snapshot,
                true,
                requested_quest_id,
                current_user_id,
            ) {
                teams.push(summary);
            }
        }
        return TeamSearchResult {
            offset: 0,
            limit: 1,
            total: teams.len(),
            cached,
            offline,
            similar_quest_ids: similar_quest_ids.to_vec(),
            teams,
        };
    }

    let offset = raw.get("offset").and_then(|v| v.as_u64()).unwrap_or(0) as usize;
    let limit = raw.get("limit").and_then(|v| v.as_u64()).unwrap_or(200) as usize;
    let items = raw
        .get("data")
        .and_then(|v| v.as_array())
        .cloned()
        .unwrap_or_default();
    let total = raw
        .get("total")
        .and_then(|v| v.as_u64())
        .map(|v| v as usize)
        .unwrap_or(items.len());

    let mut teams = Vec::with_capacity(items.len());
    for item in &items {
        if let Some(data_str) = item.get("data").and_then(|v| v.as_str()) {
            if let Ok(summary) = decode_share_to_summary(
                Some(item),
                data_str,
                account_snapshot,
                false,
                requested_quest_id,
                current_user_id,
            ) {
                teams.push(summary);
            }
        }
    }

    TeamSearchResult {
        offset,
        limit,
        total,
        cached,
        offline,
        similar_quest_ids: similar_quest_ids.to_vec(),
        teams,
    }
}

/// Core testable implementation of `chaldea_search_teams` with injectable root, hosts, and similar quest IDs.
pub(crate) async fn search_teams_with_root(
    root: &Path,
    query: &TeamSearchQuery,
    similar_quest_ids: &[i64],
    hosts_override: Option<&[&str]>,
    auth_override: Option<(Option<i64>, Option<String>)>,
) -> Result<TeamSearchResult, String> {
    if query.mode.trim() == "teamId" {
        if let Some(raw_input) = query.team_id_or_share.as_deref() {
            if let Ok((_, Some(data_str))) = extract_share_token_from_input(raw_input) {
                let decoded = decode_share_to_summary(
                    None,
                    &data_str,
                    query.account_snapshot.as_ref(),
                    true,
                    query.quest_id,
                    None,
                )?;
                return Ok(TeamSearchResult {
                    offset: 0,
                    limit: 1,
                    total: 1,
                    cached: false,
                    offline: false,
                    similar_quest_ids: vec![],
                    teams: vec![decoded],
                });
            }
        }
    }

    let (auth_user_id, bearer_token) = match auth_override {
        Some(pair) => pair,
        None => match load_stored_auth() {
            Ok(Some(a)) => (Some(a.user_id), Some(a.access_token)),
            _ => (None, None),
        },
    };

    let (endpoint, is_single) = build_search_endpoint(query, similar_quest_ids, auth_user_id)?;
    let force_refresh = query.force_refresh.unwrap_or(false);
    let cache_key = format!(
        "v1|{}|uid={}",
        endpoint,
        if matches!(query.mode.as_str(), "mine" | "voted") {
            auth_user_id.unwrap_or(0)
        } else {
            0
        }
    );
    let cache_path = cache_file_for_key(root, &cache_key);

    let stale_cache = read_team_cache(&cache_path);
    if !force_refresh {
        if let Some(ref entry) = stale_cache {
            if now_epoch_secs().saturating_sub(entry.cached_at) < TEAM_CACHE_TTL_SECS {
                return Ok(decode_team_search_response(
                    &entry.raw_response,
                    is_single,
                    true,
                    false,
                    query.account_snapshot.as_ref(),
                    similar_quest_ids,
                    query.quest_id,
                    auth_user_id,
                ));
            }
        }
    }

    let (is_leader, notify) = {
        let mut map = in_flight_map().lock().unwrap_or_else(|e| e.into_inner());
        if let Some(existing) = map.get(&cache_key) {
            (false, existing.clone())
        } else {
            let n = Arc::new(tokio::sync::Notify::new());
            map.insert(cache_key.clone(), n.clone());
            (true, n)
        }
    };

    if !is_leader {
        notify.notified().await;
        if let Some(entry) = read_team_cache(&cache_path) {
            return Ok(decode_team_search_response(
                &entry.raw_response,
                is_single,
                true,
                false,
                query.account_snapshot.as_ref(),
                similar_quest_ids,
                query.quest_id,
                auth_user_id,
            ));
        }
    }

    let default_hosts = chaldea_api_hosts();
    let hosts: &[&str] = hosts_override.unwrap_or(&default_hosts);
    let fetch_res = fetch_raw_teams_endpoint(hosts, &endpoint, bearer_token.as_deref()).await;

    if is_leader {
        let mut map = in_flight_map().lock().unwrap_or_else(|e| e.into_inner());
        map.remove(&cache_key);
        notify.notify_waiters();
    }

    match fetch_res {
        Ok(raw_resp) => {
            let _ = write_team_cache(&cache_path, &cache_key, &raw_resp);
            Ok(decode_team_search_response(
                &raw_resp,
                is_single,
                false,
                false,
                query.account_snapshot.as_ref(),
                similar_quest_ids,
                query.quest_id,
                auth_user_id,
            ))
        }
        Err(err) => {
            if let Some(entry) = stale_cache {
                return Ok(decode_team_search_response(
                    &entry.raw_response,
                    is_single,
                    true,
                    true,
                    query.account_snapshot.as_ref(),
                    similar_quest_ids,
                    query.quest_id,
                    auth_user_id,
                ));
            }
            Err(err)
        }
    }
}

// ============================================================================
// Tauri Commands (4 commands)
// ============================================================================

#[tauri::command(rename_all = "camelCase")]
pub async fn chaldea_search_teams(query: TeamSearchQuery) -> Result<TeamSearchResult, String> {
    let root = chaldea_root_dir()?;
    let similar_ids = if query.mode.trim() == "quest" {
        query
            .quest_id
            .filter(|&id| id > 0)
            .map(get_similar_quest_ids)
            .unwrap_or_default()
    } else {
        Vec::new()
    };
    search_teams_with_root(&root, &query, &similar_ids, None, None).await
}

#[tauri::command(rename_all = "camelCase")]
pub fn chaldea_decode_team_share(
    input: String,
    account_snapshot: Option<Value>,
) -> Result<DecodedTeamSummary, String> {
    let (_, data_opt) = extract_share_token_from_input(&input)?;
    let data_str = data_opt.ok_or_else(|| {
        "Input is a numeric team ID, not an inline DataV2 payload; use chaldea_search_teams(mode='teamId')".to_string()
    })?;
    decode_share_to_summary(None, &data_str, account_snapshot.as_ref(), true, None, None)
}

#[tauri::command(rename_all = "camelCase")]
pub async fn chaldea_upload_team(payload: UploadTeamPayload) -> Result<UploadTeamResult, String> {
    if !payload.upload_eligible {
        let reasons = if payload.ineligible_reasons.is_empty() {
            "Battle session did not pass determineUploadEligibility checks".to_string()
        } else {
            payload.ineligible_reasons.join("; ")
        };
        return Err(format!("UPLOAD_INELIGIBLE: {reasons}"));
    }
    if payload.quest_id <= 0 || payload.phase <= 0 {
        return Err("INVALID_UPLOAD_PAYLOAD: questId and phase must be positive".into());
    }
    let _ = decode_data_v2_json(&payload.data_v2)
        .map_err(|e| format!("INVALID_UPLOAD_PAYLOAD: Invalid DataV2 payload: {e}"))?;

    let auth = load_stored_auth()?.ok_or_else(|| {
        "CHALDEA_AUTH_REQUIRED: Please sign in to Chaldea before uploading".to_string()
    })?;

    let body = json!({
        "ver": payload.ver.unwrap_or(2),
        "app_ver": CHALDEA_CLIENT_VER,
        "quest_id": payload.quest_id,
        "phase": payload.phase,
        "enemy_hash": payload.enemy_hash,
        "content": payload.data_v2,
    });

    let client = build_http_client()?;
    let hosts = chaldea_api_hosts();
    let parsed_team_id = payload
        .team_id
        .as_ref()
        .and_then(parse_flexible_i64)
        .filter(|&id| id > 0);
    let is_update = parsed_team_id.is_some();
    let (method, endpoint) = if let Some(tid) = parsed_team_id {
        (reqwest::Method::PUT, format!("/api/v1/teams/{tid}"))
    } else {
        (reqwest::Method::POST, "/api/v1/teams/".to_string())
    };

    let mut last_err = String::from("No Chaldea API host available");
    for host in hosts {
        let url = format!("{}{}", host.trim_end_matches('/'), endpoint);
        let req = apply_chaldea_headers(
            client.request(method.clone(), &url),
            Some(&auth.access_token),
        )
        .json(&body);
        match req.send().await {
            Ok(resp) => {
                let status = resp.status();
                let text = resp.text().await.unwrap_or_default();
                if status.is_success() {
                    if let Ok(root) = chaldea_root_dir() {
                        invalidate_teams_cache_in_dir(&root);
                    }
                    let team_id = if let Some(tid) = parsed_team_id {
                        tid
                    } else {
                        serde_json::from_str::<Value>(&text)
                            .ok()
                            .and_then(|v| v.get("id").and_then(|x| x.as_i64()))
                            .unwrap_or(0)
                    };
                    return Ok(UploadTeamResult {
                        team_id,
                        updated: is_update,
                    });
                }
                if status == reqwest::StatusCode::UNAUTHORIZED {
                    return Err(
                        "CHALDEA_AUTH_EXPIRED: Session expired; please sign in again".into(),
                    );
                }
                if status.is_client_error() {
                    return Err(format!("CHALDEA_UPLOAD_ERROR ({}): {}", status.as_u16(), text));
                }
                last_err = format!("HTTP {}: {}", status.as_u16(), text);
            }
            Err(e) => {
                last_err = format!("CHALDEA_NETWORK_ERROR: {e}");
            }
        }
    }
    Err(last_err)
}

#[tauri::command(rename_all = "camelCase")]
pub async fn chaldea_delete_own_team(team_id: Value) -> Result<DeleteTeamResult, String> {
    let tid = parse_flexible_i64(&team_id)
        .filter(|&id| id > 0)
        .ok_or_else(|| "INVALID_TEAM_ID: teamId must be a positive integer".to_string())?;
    let auth = load_stored_auth()?
        .ok_or_else(|| "CHALDEA_AUTH_REQUIRED: Please sign in to Chaldea first".to_string())?;
    let client = build_http_client()?;
    let hosts = chaldea_api_hosts();
    let endpoint = format!("/api/v1/teams/{tid}");

    let mut last_err = String::from("No Chaldea API host available");
    for host in hosts {
        let url = format!("{}{}", host.trim_end_matches('/'), endpoint);
        let req = apply_chaldea_headers(client.delete(&url), Some(&auth.access_token));
        match req.send().await {
            Ok(resp) => {
                let status = resp.status();
                let text = resp.text().await.unwrap_or_default();
                if status.is_success() {
                    if let Ok(root) = chaldea_root_dir() {
                        invalidate_teams_cache_in_dir(&root);
                    }
                    let _ = chaldea_data::load_settings();
                    return Ok(DeleteTeamResult {
                        team_id: tid,
                        deleted: true,
                    });
                }
                if status == reqwest::StatusCode::UNAUTHORIZED {
                    return Err(
                        "CHALDEA_AUTH_EXPIRED: Session expired; please sign in again".into(),
                    );
                }
                if status.is_client_error() {
                    return Err(format!("CHALDEA_DELETE_ERROR ({}): {}", status.as_u16(), text));
                }
                last_err = format!("HTTP {}: {}", status.as_u16(), text);
            }
            Err(e) => {
                last_err = format!("CHALDEA_NETWORK_ERROR: {e}");
            }
        }
    }
    Err(last_err)
}

#[cfg(test)]
mod tests {
    use super::*;
    use flate2::write::GzEncoder;
    use flate2::Compression;
    use std::io::Write;
    use tempfile::TempDir;

    fn encode_data_v2(val: &Value) -> String {
        let bytes = serde_json::to_vec(val).unwrap();
        let mut enc = GzEncoder::new(Vec::new(), Compression::best());
        enc.write_all(&bytes).unwrap();
        let gz = enc.finish().unwrap();
        format!("G{}", B64_URL.encode(&gz))
    }

    fn encode_legacy_h4s(val: &Value) -> String {
        let bytes = serde_json::to_vec(val).unwrap();
        let mut enc = GzEncoder::new(Vec::new(), Compression::default());
        enc.write_all(&bytes).unwrap();
        let gz = enc.finish().unwrap();
        B64_STD.encode(&gz)
    }

    fn sample_share_json() -> Value {
        json!({
            "minBuild": 933,
            "appBuild": 1200,
            "quest": {"id": 93000001, "phase": 3, "enemyHash": "abc123"},
            "team": {
                "mysticCode": {"mysticCodeId": 300, "level": 10},
                "onFieldSvts": [
                    {
                        "svtId": 100100,
                        "lv": 100,
                        "tdLv": 3,
                        "skillLvs": [10, 10, 10],
                        "appendLvs": [0, 10, 0, 0, 0],
                        "equip1": {"id": 940034, "limitBreak": true, "lv": 100},
                        "supportType": "none",
                        "grandSvt": true,
                        "classBoardData": {
                            "classBoardSquares": [101, 102],
                            "grandClassBoardSquares": [1001]
                        }
                    },
                    {
                        "svtId": 504500,
                        "lv": 90,
                        "tdLv": 1,
                        "skillLvs": [10, 10, 10],
                        "equip1": {"id": 940001, "limitBreak": false, "lv": 20},
                        "supportType": "friend"
                    },
                    null
                ],
                "backupSvts": [
                    {
                        "svtId": 2800100,
                        "lv": 90,
                        "tdLv": 1,
                        "skillLvs": [10, 10, 10],
                        "supportType": "none"
                    },
                    null,
                    null
                ]
            },
            "delegate": {
                "replaceMemberIndexes": [[1, 3]]
            },
            "actions": [
                {"type": "skill", "svt": 0, "skill": 0},
                {"type": "attack", "attacks": [{"svt": 0, "isTD": true, "critical": false, "cardType": 1}]},
                {"type": "attack", "attacks": [{"svt": 0, "isTD": false, "critical": true, "cardType": 1}]},
                {"type": "attack", "attacks": [{"svt": 0, "isTD": true, "critical": false, "cardType": 1}]}
            ]
        })
    }

    #[test]
    fn decodes_data_v2_and_legacy_h4s_and_computes_box_deficits() {
        let share = sample_share_json();
        let data_v2 = encode_data_v2(&share);
        let legacy_h4s = encode_legacy_h4s(&share);
        assert!(data_v2.starts_with('G'));
        assert!(legacy_h4s.starts_with("H4s"));

        let snapshot = json!({
            "servants": {
                "inst_1": {
                    "instanceId": "inst_1",
                    "servantId": 100100,
                    "level": 90,
                    "npLevel": 1,
                    "skills": [10, 9, 10],
                    "appendSkills": [0, 1, 0, 0, 0]
                }
            },
            "craftEssences": {
                "ce_1": {
                    "instanceId": "ce_1",
                    "ceId": 940034,
                    "mlb": false,
                    "count": 3
                }
            },
            "classBoards": {
                "100": {
                    "nodes": [{"nodeId": "101", "status": "enhanced"}]
                }
            },
            "grandClassBoards": {}
        });

        let summary_v2 =
            decode_share_to_summary(None, &data_v2, Some(&snapshot), true, None, None)
                .expect("decode G... DataV2");
        let summary_h4s =
            decode_share_to_summary(None, &legacy_h4s, Some(&snapshot), true, None, None)
                .expect("decode H4s... legacy");

        for s in [&summary_v2, &summary_h4s] {
            assert_eq!(s.quest_id, 93000001);
            assert_eq!(s.phase, 3);
            assert_eq!(s.mystic_code_id, Some(300));
            assert_eq!(s.turn_count, 3);
            assert!(s.has_order_change);
            assert!(s.has_crit);
            assert!(s.has_face_cards);
            assert!(!s.box_doable);
            assert!(s.slots[0].is_grand);
            assert_eq!(s.slots[0].np_level, 3);
            assert!(s.slots[1].is_support);

            let kinds: HashSet<&str> = s.box_deficits.iter().map(|d| d.kind.as_str()).collect();
            assert!(kinds.contains("np_level"), "expected np_level: {:?}", s.box_deficits);
            assert!(kinds.contains("skill_level"));
            assert!(kinds.contains("ce_not_mlb"));
            assert!(kinds.contains("class_board"));
            assert!(kinds.contains("missing_servant"));
            assert!(
                !s.box_deficits.iter().any(|d| d.slot == 1),
                "support slot must not produce personal box deficits"
            );
        }

        let share_url = format!(
            "https://link.chaldea.center/laplace/share?data={}&questId=93000001&phase=3",
            urlencoding::encode(&data_v2)
        );
        let from_url = chaldea_decode_team_share(share_url, None).expect("decode share URL");
        assert_eq!(from_url.quest_id, 93000001);
        assert_eq!(from_url.turn_count, 3);
        assert!(from_url.box_doable);
    }

    #[tokio::test]
    async fn two_hour_cache_hit_and_offline_stale_fallback() {
        let tmp = TempDir::new().unwrap();
        let root = tmp.path();
        let data_v2 = encode_data_v2(&sample_share_json());

        let query = TeamSearchQuery {
            mode: "quest".into(),
            quest_id: Some(93000001),
            phase: Some(3),
            ..Default::default()
        };
        let similar = vec![93000001, 93000002];
        let (endpoint, _) = build_search_endpoint(&query, &similar, None).unwrap();
        assert!(endpoint.contains("questId=93000001&questId=93000002"));

        let cache_key = format!("v1|{endpoint}|uid=0");
        let cache_path = cache_file_for_key(root, &cache_key);

        let raw_resp = json!({
            "offset": 0,
            "limit": 200,
            "total": 1,
            "data": [{
                "id": 777,
                "ver": 2,
                "app_ver": "2.12.0",
                "user_id": 10,
                "username": "alice",
                "quest_id": 93000001,
                "phase": 3,
                "enemy_hash": "abc123",
                "created_at": 1700000000,
                "up": 42,
                "down": 1,
                "mine": 1,
                "data": data_v2
            }]
        });

        write_team_cache(&cache_path, &cache_key, &raw_resp).unwrap();
        let fresh = search_teams_with_root(root, &query, &similar, Some(&[]), Some((Some(10), None)))
            .await
            .expect("fresh 2h cache hit");
        assert!(fresh.cached);
        assert!(!fresh.offline);
        assert_eq!(fresh.total, 1);
        assert_eq!(fresh.similar_quest_ids, vec![93000001, 93000002]);
        assert_eq!(fresh.teams[0].id, 777);
        assert_eq!(fresh.teams[0].author, "alice");
        assert!(fresh.teams[0].mine);
        assert!(fresh.teams[0].voted);
        assert_eq!(fresh.teams[0].up, 42);

        let stale_entry = DiskTeamCacheEntry {
            cached_at: now_epoch_secs().saturating_sub(TEAM_CACHE_TTL_SECS + 60),
            cache_key: cache_key.clone(),
            raw_response: raw_resp,
        };
        atomic_write_bytes(&cache_path, &serde_json::to_vec(&stale_entry).unwrap()).unwrap();

        let fallback =
            search_teams_with_root(root, &query, &similar, Some(&[]), Some((None, None)))
                .await
                .expect("offline stale cache fallback");
        assert!(fallback.cached);
        assert!(fallback.offline);
        assert_eq!(fallback.teams.len(), 1);
        assert_eq!(fallback.teams[0].id, 777);
    }

    #[tokio::test]
    async fn upload_team_enforces_upload_eligible_gate() {
        let payload = UploadTeamPayload {
            upload_eligible: false,
            ineligible_reasons: vec!["Custom skill was used".into()],
            quest_id: 93000001,
            phase: 3,
            enemy_hash: None,
            data_v2: encode_data_v2(&sample_share_json()),
            team_id: None,
            ver: Some(2),
            notes: None,
        };
        let err = chaldea_upload_team(payload)
            .await
            .expect_err("ineligible team must be rejected");
        assert!(err.contains("UPLOAD_INELIGIBLE"), "unexpected err: {err}");
    }
}
