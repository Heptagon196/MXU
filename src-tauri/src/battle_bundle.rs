//! Single-battle static data slicer & deterministic input fingerprint builder.
//!
//! Extracts only the servants (including transform targets & extra passives), CEs
//! (including grand 3-slot CEs), command codes, mystic codes, 3-level recursively
//! expanded `baseSkills`/`baseTds`/`baseFunctions`, relevant `classBoards`/`grandGraphs`,
//! `mappingData`, `constData`, and `questPhase` required by the headless Laplace worker.

use std::collections::{BTreeMap, BTreeSet, HashMap, HashSet, VecDeque};
use std::path::{Path, PathBuf};

use serde::{Deserialize, Serialize};
use serde_json::{json, Map, Value};
use sha2::{Digest, Sha256};

use crate::atlas_cache;
use crate::chaldea_data::{
    self, chaldea_root_dir, collect_shard_files, ensure_index, ensure_raw_lookup,
    is_trigger_buff_type, load_merged_mapping_data_value, read_json_file, resolve_sval_series,
};

const MAX_SKILL_EXPANSION_DEPTH: u8 = 3;
const MAX_TRANSFORM_HOPS: u8 = 3;

#[derive(Clone, Debug, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct BattleInputBundle {
    pub input_fingerprint: String,
    pub data_version: i64,
    pub region: String,
    pub quest_phase: Option<Value>,
    pub servants: BTreeMap<String, Value>,
    pub craft_essences: BTreeMap<String, Value>,
    pub command_codes: BTreeMap<String, Value>,
    pub mystic_codes: BTreeMap<String, Value>,
    pub base_skills: BTreeMap<String, Value>,
    pub base_tds: BTreeMap<String, Value>,
    pub base_functions: BTreeMap<String, Value>,
    pub class_boards: BTreeMap<String, Value>,
    pub grand_graphs: BTreeMap<String, Value>,
    pub mapping_data: Value,
    pub const_data: Value,
    pub missing_resources: Vec<String>,
}

/// Abstract read-only source of local Chaldea raw datasets so production uses
/// `chaldea_data.rs` in-memory/disk caches while unit tests can inject fixtures directly.
pub(crate) struct RawDataSource {
    pub data_version: i64,
    pub servants: HashMap<i64, Value>,
    pub craft_essences: HashMap<i64, Value>,
    pub command_codes: HashMap<i64, Value>,
    pub mystic_codes: HashMap<i64, Value>,
    pub base_skills: HashMap<i64, Value>,
    pub base_tds: HashMap<i64, Value>,
    pub base_functions: HashMap<i64, Value>,
    pub class_boards: Vec<Value>,
    pub grand_graphs: Vec<Value>,
    pub mapping_data: Value,
    pub const_data: Value,
}

#[derive(Default)]
struct FormationRefs {
    svt_ids: BTreeSet<i64>,
    ce_ids: BTreeSet<i64>,
    cc_ids: BTreeSet<i64>,
    mc_ids: BTreeSet<i64>,
    extra_skill_ids: BTreeSet<i64>,
    extra_func_ids: BTreeSet<i64>,
}

fn push_pos_id(set: &mut BTreeSet<i64>, v: Option<&Value>) {
    if let Some(id) = v.and_then(|x| x.as_i64()).filter(|&id| id > 0) {
        set.insert(id);
    }
}

fn extract_slot_refs(slot: &Value, refs: &mut FormationRefs) {
    let Some(obj) = slot.as_object() else {
        return;
    };
    push_pos_id(&mut refs.svt_ids, obj.get("svtId"));
    push_pos_id(&mut refs.svt_ids, obj.get("servantId"));

    // Standard + Grand 3-slot CEs
    push_pos_id(&mut refs.ce_ids, obj.get("ceId"));
    push_pos_id(&mut refs.ce_ids, obj.get("bondCeId"));
    push_pos_id(&mut refs.ce_ids, obj.get("extraCeId"));
    for key in ["equip1", "equip2", "equip3"] {
        if let Some(eq) = obj.get(key) {
            if let Some(id) = eq.as_i64().filter(|&v| v > 0) {
                refs.ce_ids.insert(id);
            } else if let Some(eq_obj) = eq.as_object() {
                push_pos_id(&mut refs.ce_ids, eq_obj.get("id"));
                push_pos_id(&mut refs.ce_ids, eq_obj.get("ceId"));
            }
        }
    }
    if let Some(arr) = obj.get("extraCeIds").and_then(|v| v.as_array()) {
        for item in arr {
            push_pos_id(&mut refs.ce_ids, Some(item));
        }
    }

    // Command codes
    for key in ["commandCodeIds", "commandCodes", "equipCmdCodes"] {
        if let Some(arr) = obj.get(key).and_then(|v| v.as_array()) {
            for item in arr {
                if let Some(id) = item.as_i64().filter(|&v| v > 0) {
                    refs.cc_ids.insert(id);
                } else if let Some(id) = item.get("id").and_then(|x| x.as_i64()).filter(|&v| v > 0)
                {
                    refs.cc_ids.insert(id);
                }
            }
        }
    }

    // Explicit skill IDs, allowed extra skills, and custom passives
    for key in ["skillIds", "allowedExtraSkills", "extraPassiveIds"] {
        if let Some(arr) = obj.get(key).and_then(|v| v.as_array()) {
            for item in arr {
                push_pos_id(&mut refs.extra_skill_ids, Some(item));
            }
        }
    }
    if let Some(arr) = obj.get("customPassives").and_then(|v| v.as_array()) {
        for cp in arr {
            push_pos_id(&mut refs.extra_skill_ids, cp.get("id"));
            if let Some(funcs) = cp.get("functions").and_then(|v| v.as_array()) {
                for f in funcs {
                    push_pos_id(&mut refs.extra_func_ids, f.get("funcId"));
                }
            }
        }
    }
}

fn extract_formation_refs(formation: &Value) -> FormationRefs {
    let mut refs = FormationRefs::default();
    let Some(obj) = formation.as_object() else {
        return refs;
    };

    // Support Chaldea BattleTeamFormation (`svts`, `onFieldSvts`, `backupSvts`)
    // AND FGAA formation (`slots`, `frontline`, `backline`, `members`)
    for key in [
        "svts",
        "onFieldSvts",
        "backupSvts",
        "slots",
        "frontline",
        "backline",
        "members",
    ] {
        if let Some(arr) = obj.get(key).and_then(|v| v.as_array()) {
            for slot in arr {
                extract_slot_refs(slot, &mut refs);
            }
        }
    }

    // Also handle wrapped `{ team: { ... } }` or `{ formation: { ... } }`
    for nested_key in ["team", "formation"] {
        if let Some(nested) = obj.get(nested_key) {
            let sub = extract_formation_refs(nested);
            refs.svt_ids.extend(sub.svt_ids);
            refs.ce_ids.extend(sub.ce_ids);
            refs.cc_ids.extend(sub.cc_ids);
            refs.mc_ids.extend(sub.mc_ids);
            refs.extra_skill_ids.extend(sub.extra_skill_ids);
            refs.extra_func_ids.extend(sub.extra_func_ids);
        }
    }

    // Mystic code
    push_pos_id(&mut refs.mc_ids, obj.get("mysticCodeId"));
    if let Some(mc) = obj.get("mysticCode") {
        if let Some(id) = mc.as_i64().filter(|&v| v > 0) {
            refs.mc_ids.insert(id);
        } else if let Some(mc_obj) = mc.as_object() {
            push_pos_id(&mut refs.mc_ids, mc_obj.get("mysticCodeId"));
            push_pos_id(&mut refs.mc_ids, mc_obj.get("id"));
        }
    }

    refs
}

fn collect_skill_and_td_seeds_from_entity(
    entity: &Value,
    skill_seeds: &mut BTreeSet<i64>,
    td_seeds: &mut BTreeSet<i64>,
    func_seeds: &mut BTreeSet<i64>,
) {
    // Active skills, class passives, extra passives
    for key in ["skills", "classPassive", "extraPassive", "passiveSkills"] {
        if let Some(arr) = entity.get(key).and_then(|v| v.as_array()) {
            for sk in arr {
                push_pos_id(skill_seeds, sk.get("id"));
                if let Some(funcs) = sk.get("functions").and_then(|v| v.as_array()) {
                    for f in funcs {
                        push_pos_id(func_seeds, f.get("funcId"));
                    }
                }
            }
        }
    }

    // Append passives (`appendPassive[].skill.id` or `appendPassive[].id`)
    if let Some(arr) = entity.get("appendPassive").and_then(|v| v.as_array()) {
        for ap in arr {
            push_pos_id(skill_seeds, ap.pointer("/skill/id"));
            push_pos_id(skill_seeds, ap.get("id"));
        }
    }

    // Ascension-overwritten class passives (`ascensionAdd.overWriteClassPassive`)
    if let Some(ov_map) = entity
        .pointer("/ascensionAdd/overWriteClassPassive")
        .and_then(|v| v.as_object())
    {
        for entry in ov_map.values() {
            if let Some(arr) = entry.as_array() {
                for sk in arr {
                    push_pos_id(skill_seeds, sk.get("id"));
                }
            } else if let Some(arr) = entry.get("skills").and_then(|v| v.as_array()) {
                for sk in arr {
                    push_pos_id(skill_seeds, sk.get("id"));
                }
            }
        }
    }

    // Script SkillRankUp
    if let Some(ru_map) = entity
        .pointer("/script/SkillRankUp")
        .and_then(|v| v.as_object())
    {
        for ids in ru_map.values() {
            if let Some(arr) = ids.as_array() {
                for v in arr {
                    push_pos_id(skill_seeds, Some(v));
                }
            }
        }
    }

    // Noble Phantasms
    if let Some(arr) = entity.get("noblePhantasms").and_then(|v| v.as_array()) {
        for np in arr {
            push_pos_id(td_seeds, np.get("id"));
            if let Some(funcs) = np.get("functions").and_then(|v| v.as_array()) {
                for f in funcs {
                    push_pos_id(func_seeds, f.get("funcId"));
                }
            }
        }
    }
}

fn collect_seeds_from_quest_phase(
    quest_phase: &Value,
    svt_seeds: &mut BTreeSet<i64>,
    skill_seeds: &mut BTreeSet<i64>,
    td_seeds: &mut BTreeSet<i64>,
    func_seeds: &mut BTreeSet<i64>,
) {
    if let Some(stages) = quest_phase.get("stages").and_then(|v| v.as_array()) {
        for stage in stages {
            if let Some(enemies) = stage.get("enemies").and_then(|v| v.as_array()) {
                for enemy in enemies {
                    if let Some(svt) = enemy.get("svt") {
                        push_pos_id(svt_seeds, svt.get("id"));
                        collect_skill_and_td_seeds_from_entity(
                            svt,
                            skill_seeds,
                            td_seeds,
                            func_seeds,
                        );
                    }
                    if let Some(skills) = enemy.get("skills") {
                        for k in ["skill1", "skill2", "skill3"] {
                            push_pos_id(skill_seeds, skills.get(k));
                        }
                    }
                    if let Some(tds) = enemy.get("noblePhantasm") {
                        push_pos_id(td_seeds, tds.get("noblePhantasmId"));
                    }
                }
            }
            if let Some(effects) = stage.get("effects").and_then(|v| v.as_array()) {
                for eff in effects {
                    push_pos_id(skill_seeds, eff.get("skillId"));
                    push_pos_id(skill_seeds, eff.get("id"));
                }
            }
        }
    }
    if let Some(effects) = quest_phase.get("effects").and_then(|v| v.as_array()) {
        for eff in effects {
            push_pos_id(skill_seeds, eff.get("skillId"));
            push_pos_id(skill_seeds, eff.get("id"));
        }
    }
}

fn collect_seeds_from_board(board: &Value, skill_seeds: &mut BTreeSet<i64>) {
    if let Some(squares) = board.get("squares").and_then(|v| v.as_array()) {
        for sq in squares {
            push_pos_id(skill_seeds, sq.pointer("/targetSkill/id"));
            push_pos_id(skill_seeds, sq.get("targetSkillId"));
            push_pos_id(skill_seeds, sq.pointer("/targetCommandSpell/id"));
            push_pos_id(skill_seeds, sq.get("skillId"));
        }
    }
}

/// Canonicalizes a JSON value by recursively sorting all object keys so SHA-256
/// fingerprints are 100% deterministic regardless of input key ordering.
pub(crate) fn canonicalize_json(value: &Value) -> Value {
    match value {
        Value::Object(map) => {
            let mut sorted: BTreeMap<&str, &Value> = BTreeMap::new();
            for (k, v) in map {
                sorted.insert(k.as_str(), v);
            }
            let mut out = Map::new();
            for (k, v) in sorted {
                out.insert(k.to_string(), canonicalize_json(v));
            }
            Value::Object(out)
        }
        Value::Array(arr) => Value::Array(arr.iter().map(canonicalize_json).collect()),
        other => other.clone(),
    }
}

pub(crate) fn compute_input_fingerprint(
    data_version: i64,
    quest_hash: &str,
    formation: &Value,
) -> String {
    let canonical = canonicalize_json(&json!({
        "dataVersion": data_version,
        "questHash": quest_hash,
        "formation": formation,
    }));
    let bytes = serde_json::to_vec(&canonical).unwrap_or_default();
    let mut hasher = Sha256::new();
    hasher.update(&bytes);
    format!("{:x}", hasher.finalize())
}

fn derive_quest_hash(quest_ref: Option<&Value>, quest_phase: Option<&Value>) -> String {
    if let Some(qp) = quest_phase {
        let qid = qp.get("id").and_then(|v| v.as_i64()).unwrap_or(0);
        let phase = qp.get("phase").and_then(|v| v.as_i64()).unwrap_or(0);
        if let Some(eh) = qp
            .get("enemyHash")
            .and_then(|v| v.as_str())
            .filter(|s| !s.trim().is_empty())
        {
            return format!("{qid}:{phase}:{}", eh.trim());
        }
        // Custom quest phase without enemyHash: hash canonical questPhase JSON
        let canonical = canonicalize_json(qp);
        let bytes = serde_json::to_vec(&canonical).unwrap_or_default();
        let mut hasher = Sha256::new();
        hasher.update(&bytes);
        return format!("{qid}:{phase}:{:x}", hasher.finalize());
    }
    if let Some(qr) = quest_ref {
        let qid = qr
            .get("questId")
            .or_else(|| qr.get("id"))
            .and_then(|v| v.as_i64())
            .unwrap_or(0);
        let phase = qr.get("phase").and_then(|v| v.as_i64()).unwrap_or(0);
        let eh = qr
            .get("enemyHash")
            .and_then(|v| v.as_str())
            .unwrap_or("none");
        return format!("{qid}:{phase}:{eh}");
    }
    "none".to_string()
}

fn board_matches_classes(board: &Value, class_ids: &HashSet<i64>) -> bool {
    if class_ids.is_empty() {
        return true;
    }
    if let Some(classes) = board.get("classes").and_then(|v| v.as_array()) {
        for c in classes {
            if let Some(cid) = c
                .get("classId")
                .or_else(|| c.get("id"))
                .and_then(|v| v.as_i64())
            {
                if class_ids.contains(&cid) {
                    return true;
                }
            }
        }
    }
    if let Some(cid) = board.get("classId").and_then(|v| v.as_i64()) {
        if class_ids.contains(&cid) {
            return true;
        }
    }
    if let Some(cids) = board.get("classIds").and_then(|v| v.as_array()) {
        for c in cids {
            if let Some(cid) = c.as_i64() {
                if class_ids.contains(&cid) {
                    return true;
                }
            }
        }
    }
    false
}

/// Core pure slicer operating on an in-memory `RawDataSource` + optional `quest_phase`.
/// Fully deterministic and directly unit-testable without global disk state.
pub(crate) fn slice_battle_bundle_from_source(
    source: &RawDataSource,
    region: &str,
    formation: &Value,
    quest_ref: Option<&Value>,
    quest_phase: Option<Value>,
) -> BattleInputBundle {
    let mut missing: BTreeSet<String> = BTreeSet::new();
    let frefs = extract_formation_refs(formation);

    let mut servants_out: BTreeMap<String, Value> = BTreeMap::new();
    let mut ces_out: BTreeMap<String, Value> = BTreeMap::new();
    let mut ccs_out: BTreeMap<String, Value> = BTreeMap::new();
    let mut mcs_out: BTreeMap<String, Value> = BTreeMap::new();
    let mut base_skills_out: BTreeMap<String, Value> = BTreeMap::new();
    let mut base_tds_out: BTreeMap<String, Value> = BTreeMap::new();
    let mut base_funcs_out: BTreeMap<String, Value> = BTreeMap::new();

    let mut skill_seeds: BTreeSet<i64> = frefs.extra_skill_ids.clone();
    let mut td_seeds: BTreeSet<i64> = BTreeSet::new();
    let mut func_seeds: BTreeSet<i64> = frefs.extra_func_ids.clone();
    let mut enemy_svt_ids: BTreeSet<i64> = BTreeSet::new();
    let mut participating_class_ids: HashSet<i64> = HashSet::new();

    if let Some(ref qp) = quest_phase {
        collect_seeds_from_quest_phase(
            qp,
            &mut enemy_svt_ids,
            &mut skill_seeds,
            &mut td_seeds,
            &mut func_seeds,
        );
    }

    // 1. Load formation servants (and recursively discover transform targets up to MAX_TRANSFORM_HOPS)
    let mut svt_queue: VecDeque<(i64, u8, bool)> = VecDeque::new();
    for &sid in &frefs.svt_ids {
        svt_queue.push_back((sid, 0, true));
    }
    for &eid in &enemy_svt_ids {
        if !frefs.svt_ids.contains(&eid) {
            svt_queue.push_back((eid, 0, false));
        }
    }
    let mut visited_svts: HashSet<i64> = HashSet::new();

    // Helper closure to expand skills/tds/funcs up to MAX_SKILL_EXPANSION_DEPTH and also return discovered transform target svt IDs.
    let expand_graph = |seed_skills: &BTreeSet<i64>,
                        seed_tds: &BTreeSet<i64>,
                        seed_funcs: &BTreeSet<i64>,
                        base_skills_out: &mut BTreeMap<String, Value>,
                        base_tds_out: &mut BTreeMap<String, Value>,
                        base_funcs_out: &mut BTreeMap<String, Value>,
                        missing: &mut BTreeSet<String>|
     -> Vec<i64> {
        let mut transform_targets: Vec<i64> = Vec::new();
        // Queue items: (is_td, id, depth)
        let mut queue: VecDeque<(bool, i64, u8)> = VecDeque::new();
        let mut visited_skill_depth: HashMap<i64, u8> = HashMap::new();
        let mut visited_td_depth: HashMap<i64, u8> = HashMap::new();
        let mut visited_func_depth: HashMap<i64, u8> = HashMap::new();

        for &sid in seed_skills {
            if visited_skill_depth.get(&sid).is_none_or(|&d| 0 < d) {
                visited_skill_depth.insert(sid, 0);
                queue.push_back((false, sid, 0));
            }
        }
        for &tid in seed_tds {
            if visited_td_depth.get(&tid).is_none_or(|&d| 0 < d) {
                visited_td_depth.insert(tid, 0);
                queue.push_back((true, tid, 0));
            }
        }

        // Process direct function seeds at depth 0
        let mut func_queue: VecDeque<(i64, Option<Value>, u8)> = VecDeque::new();
        for &fid in seed_funcs {
            if visited_func_depth.get(&fid).is_none_or(|&d| 0 < d) {
                visited_func_depth.insert(fid, 0);
                func_queue.push_back((fid, None, 0));
            }
        }

        while !queue.is_empty() || !func_queue.is_empty() {
            while let Some((is_td, id, depth)) = queue.pop_front() {
                if depth > MAX_SKILL_EXPANSION_DEPTH {
                    continue;
                }
                let entry_opt = if is_td {
                    source.base_tds.get(&id)
                } else {
                    source.base_skills.get(&id)
                };
                let Some(entry) = entry_opt else {
                    if is_td {
                        missing.insert(format!("td:{id}"));
                    } else {
                        missing.insert(format!("skill:{id}"));
                    }
                    continue;
                };
                if is_td {
                    base_tds_out.insert(id.to_string(), entry.clone());
                } else {
                    base_skills_out.insert(id.to_string(), entry.clone());
                }

                // Queue embedded functions
                if let Some(funcs) = entry.get("functions").and_then(|v| v.as_array()) {
                    for f in funcs {
                        if let Some(fid) = f.get("funcId").and_then(|x| x.as_i64()).filter(|&v| v > 0)
                        {
                            // Always record function at current depth and inspect its svals
                            if visited_func_depth.get(&fid).is_none_or(|&d| depth < d) {
                                visited_func_depth.insert(fid, depth);
                            }
                            func_queue.push_back((fid, Some(f.clone()), depth));
                        }
                    }
                }

                // Follow conditional branch & additional skills when depth < MAX
                if depth < MAX_SKILL_EXPANSION_DEPTH {
                    let next_depth = depth + 1;
                    if let Some(branches) = entry
                        .pointer("/script/condBranchSkillInfo")
                        .and_then(|v| v.as_array())
                    {
                        for br in branches {
                            if let Some(bsid) =
                                br.get("skillId").and_then(|x| x.as_i64()).filter(|&v| v > 0)
                            {
                                if visited_skill_depth
                                    .get(&bsid)
                                    .is_none_or(|&d| next_depth < d)
                                {
                                    visited_skill_depth.insert(bsid, next_depth);
                                    queue.push_back((false, bsid, next_depth));
                                }
                            }
                        }
                    }
                    if let Some(add_ids) = entry
                        .pointer("/script/additionalSkillId")
                        .and_then(|v| v.as_array())
                    {
                        for v in add_ids {
                            if let Some(asid) = v.as_i64().filter(|&x| x > 0) {
                                if visited_skill_depth
                                    .get(&asid)
                                    .is_none_or(|&d| next_depth < d)
                                {
                                    visited_skill_depth.insert(asid, next_depth);
                                    queue.push_back((false, asid, next_depth));
                                }
                            }
                        }
                    }
                    if let Some(ru_map) = entry
                        .pointer("/script/SkillRankUp")
                        .and_then(|v| v.as_object())
                    {
                        for ids in ru_map.values() {
                            if let Some(arr) = ids.as_array() {
                                for v in arr {
                                    if let Some(rsid) = v.as_i64().filter(|&x| x > 0) {
                                        if visited_skill_depth
                                            .get(&rsid)
                                            .is_none_or(|&d| next_depth < d)
                                        {
                                            visited_skill_depth.insert(rsid, next_depth);
                                            queue.push_back((false, rsid, next_depth));
                                        }
                                    }
                                }
                            }
                        }
                    }
                }
            }

            while let Some((fid, func_instance_opt, depth)) = func_queue.pop_front() {
                if depth > MAX_SKILL_EXPANSION_DEPTH {
                    continue;
                }
                let Some(bf) = source.base_functions.get(&fid) else {
                    missing.insert(format!("func:{fid}"));
                    continue;
                };
                base_funcs_out.insert(fid.to_string(), bf.clone());

                let ft = bf.get("funcType").and_then(|x| x.as_str()).unwrap_or("");
                let mut all_svals: Vec<Map<String, Value>> = Vec::new();
                if let Some(ref f_inst) = func_instance_opt {
                    for key in ["svals", "svals2", "svals3", "svals4", "svals5"] {
                        if let Some(arr) = f_inst.get(key).and_then(|v| v.as_array()) {
                            all_svals.extend(resolve_sval_series(arr));
                        }
                    }
                }
                for key in ["svals", "svals2", "svals3", "svals4", "svals5"] {
                    if let Some(arr) = bf.get(key).and_then(|v| v.as_array()) {
                        all_svals.extend(resolve_sval_series(arr));
                    }
                }

                // Transform servant discovery
                if ft == "transformServant" {
                    for sv in &all_svals {
                        if let Some(tid) = sv.get("Value").and_then(|x| x.as_i64()).filter(|&v| v > 0)
                        {
                            if !transform_targets.contains(&tid) {
                                transform_targets.push(tid);
                            }
                        }
                    }
                }

                if depth >= MAX_SKILL_EXPANSION_DEPTH {
                    continue;
                }
                let next_depth = depth + 1;

                // DependFuncId expansion
                for sv in &all_svals {
                    if let Some(dep_id) = sv
                        .get("DependFuncId")
                        .and_then(|x| x.as_i64())
                        .filter(|&v| v > 0)
                    {
                        let dep_inst = sv.get("DependFuncVals").map(|dep_sv| {
                            json!({"funcId": dep_id, "svals": [dep_sv]})
                        });
                        if visited_func_depth
                            .get(&dep_id)
                            .is_none_or(|&d| next_depth < d)
                        {
                            visited_func_depth.insert(dep_id, next_depth);
                            func_queue.push_back((dep_id, dep_inst, next_depth));
                        }
                    }
                }

                // generateBattleSkillDrop -> Value is skillId
                if ft == "generateBattleSkillDrop" {
                    for sv in &all_svals {
                        if let Some(sid) = sv
                            .get("Value")
                            .and_then(|x| x.as_i64())
                            .filter(|&v| v > 1000)
                        {
                            if visited_skill_depth
                                .get(&sid)
                                .is_none_or(|&d| next_depth < d)
                            {
                                visited_skill_depth.insert(sid, next_depth);
                                queue.push_back((false, sid, next_depth));
                            }
                        }
                    }
                }

                // Trigger buff expansion
                if let Some(buffs) = bf.get("buffs").and_then(|v| v.as_array()) {
                    for b in buffs {
                        let btype = b.get("type").and_then(|x| x.as_str()).unwrap_or("");
                        if !is_trigger_buff_type(btype) {
                            continue;
                        }
                        for sv in &all_svals {
                            if btype == "counterFunction" {
                                if sv.get("UseAttack").and_then(|x| x.as_i64()) == Some(1) {
                                    continue;
                                }
                                let is_td = sv
                                    .get("UseTreasureDevice")
                                    .and_then(|x| x.as_i64())
                                    == Some(1);
                                if let Some(cid) = sv
                                    .get("CounterId")
                                    .and_then(|x| x.as_i64())
                                    .filter(|&v| v > 0)
                                {
                                    if is_td {
                                        if visited_td_depth
                                            .get(&cid)
                                            .is_none_or(|&d| next_depth < d)
                                        {
                                            visited_td_depth.insert(cid, next_depth);
                                            queue.push_back((true, cid, next_depth));
                                        }
                                    } else if visited_skill_depth
                                        .get(&cid)
                                        .is_none_or(|&d| next_depth < d)
                                    {
                                        visited_skill_depth.insert(cid, next_depth);
                                        queue.push_back((false, cid, next_depth));
                                    }
                                }
                            } else if btype == "substituteInstantDeath" {
                                for key in ["SubstituteSkillId", "ResistSkillId"] {
                                    if let Some(sid) = sv
                                        .get(key)
                                        .and_then(|x| x.as_i64())
                                        .filter(|&v| v > 0)
                                    {
                                        if visited_skill_depth
                                            .get(&sid)
                                            .is_none_or(|&d| next_depth < d)
                                        {
                                            visited_skill_depth.insert(sid, next_depth);
                                            queue.push_back((false, sid, next_depth));
                                        }
                                    }
                                }
                            } else {
                                let sid = sv
                                    .get("SkillID")
                                    .or_else(|| sv.get("Value"))
                                    .and_then(|x| x.as_i64())
                                    .filter(|&v| v > 1000);
                                if let Some(sid) = sid {
                                    if visited_skill_depth
                                        .get(&sid)
                                        .is_none_or(|&d| next_depth < d)
                                    {
                                        visited_skill_depth.insert(sid, next_depth);
                                        queue.push_back((false, sid, next_depth));
                                    }
                                }
                            }
                        }
                    }
                }
            }
        }

        transform_targets
    };

    // Process CEs, CCs, MCs first to seed their skills
    for &ce_id in &frefs.ce_ids {
        if let Some(ce) = source.craft_essences.get(&ce_id) {
            ces_out.insert(ce_id.to_string(), ce.clone());
            collect_skill_and_td_seeds_from_entity(
                ce,
                &mut skill_seeds,
                &mut td_seeds,
                &mut func_seeds,
            );
        } else {
            missing.insert(format!("ce:{ce_id}"));
        }
    }
    for &cc_id in &frefs.cc_ids {
        if let Some(cc) = source.command_codes.get(&cc_id) {
            ccs_out.insert(cc_id.to_string(), cc.clone());
            collect_skill_and_td_seeds_from_entity(
                cc,
                &mut skill_seeds,
                &mut td_seeds,
                &mut func_seeds,
            );
        } else {
            missing.insert(format!("cc:{cc_id}"));
        }
    }
    for &mc_id in &frefs.mc_ids {
        if let Some(mc) = source.mystic_codes.get(&mc_id) {
            mcs_out.insert(mc_id.to_string(), mc.clone());
            collect_skill_and_td_seeds_from_entity(
                mc,
                &mut skill_seeds,
                &mut td_seeds,
                &mut func_seeds,
            );
        } else {
            missing.insert(format!("mc:{mc_id}"));
        }
    }

    // Drain servant queue & expand skills/transforms iteratively
    loop {
        let mut newly_added_any = false;
        while let Some((svt_id, hop, is_ally)) = svt_queue.pop_front() {
            if !visited_svts.insert(svt_id) {
                continue;
            }
            if let Some(svt) = source.servants.get(&svt_id) {
                servants_out.insert(svt_id.to_string(), svt.clone());
                if is_ally {
                    if let Some(cid) = svt.get("classId").and_then(|v| v.as_i64()) {
                        participating_class_ids.insert(cid);
                    }
                }
                collect_skill_and_td_seeds_from_entity(
                    svt,
                    &mut skill_seeds,
                    &mut td_seeds,
                    &mut func_seeds,
                );
                // Also pull bond CE if explicitly linked on servant (`bondEquip` / `bondCeId`)
                if is_ally {
                    if let Some(bond_ce) = svt
                        .get("bondEquip")
                        .and_then(|v| v.as_i64())
                        .filter(|&v| v > 0)
                    {
                        if !ces_out.contains_key(&bond_ce.to_string()) {
                            if let Some(ce) = source.craft_essences.get(&bond_ce) {
                                ces_out.insert(bond_ce.to_string(), ce.clone());
                                collect_skill_and_td_seeds_from_entity(
                                    ce,
                                    &mut skill_seeds,
                                    &mut td_seeds,
                                    &mut func_seeds,
                                );
                            }
                        }
                    }
                }
                newly_added_any = true;
            } else if is_ally {
                missing.insert(format!("svt:{svt_id}"));
            }
            let _ = hop;
        }

        // Filter classBoards & grandGraphs for participating servant classes and seed their skills
        let class_boards_slice: Vec<Value> = source
            .class_boards
            .iter()
            .filter(|b| board_matches_classes(b, &participating_class_ids))
            .cloned()
            .collect();
        let grand_graphs_slice: Vec<Value> = source
            .grand_graphs
            .iter()
            .filter(|b| board_matches_classes(b, &participating_class_ids))
            .cloned()
            .collect();
        for b in class_boards_slice.iter().chain(grand_graphs_slice.iter()) {
            collect_seeds_from_board(b, &mut skill_seeds);
        }

        let transform_targets = expand_graph(
            &skill_seeds,
            &td_seeds,
            &func_seeds,
            &mut base_skills_out,
            &mut base_tds_out,
            &mut base_funcs_out,
            &mut missing,
        );

        let mut queued_transform = false;
        for tid in transform_targets {
            if !visited_svts.contains(&tid) && visited_svts.len() < (frefs.svt_ids.len() + 24) {
                svt_queue.push_back((tid, MAX_TRANSFORM_HOPS, true));
                queued_transform = true;
            }
        }
        if !queued_transform && (!newly_added_any || svt_queue.is_empty()) {
            break;
        }
    }

    let mut class_boards_out: BTreeMap<String, Value> = BTreeMap::new();
    for (idx, b) in source
        .class_boards
        .iter()
        .filter(|b| board_matches_classes(b, &participating_class_ids))
        .enumerate()
    {
        let key = b
            .get("id")
            .and_then(|v| v.as_i64())
            .map(|id| id.to_string())
            .unwrap_or_else(|| idx.to_string());
        class_boards_out.insert(key, b.clone());
    }
    let mut grand_graphs_out: BTreeMap<String, Value> = BTreeMap::new();
    for (idx, b) in source
        .grand_graphs
        .iter()
        .filter(|b| board_matches_classes(b, &participating_class_ids))
        .enumerate()
    {
        let key = b
            .get("id")
            .and_then(|v| v.as_i64())
            .map(|id| id.to_string())
            .unwrap_or_else(|| idx.to_string());
        grand_graphs_out.insert(key, b.clone());
    }

    let quest_hash = derive_quest_hash(quest_ref, quest_phase.as_ref());
    let input_fingerprint =
        compute_input_fingerprint(source.data_version, &quest_hash, formation);
    let mapping_data = slice_mapping_data_for_servants(&source.mapping_data, &servants_out);

    BattleInputBundle {
        input_fingerprint,
        data_version: source.data_version,
        region: region.to_string(),
        quest_phase,
        servants: servants_out,
        craft_essences: ces_out,
        command_codes: ccs_out,
        mystic_codes: mcs_out,
        base_skills: base_skills_out,
        base_tds: base_tds_out,
        base_functions: base_funcs_out,
        class_boards: class_boards_out,
        grand_graphs: grand_graphs_out,
        mapping_data,
        const_data: source.const_data.clone(),
        missing_resources: missing.into_iter().collect(),
    }
}

/// Slices `skill_priority` and `td_priority` inside `mapping_data` to participating servants
/// (allies, transform targets, and enemies) so the headless Laplace kernel gets accurate
/// region strengthening priorities without bloating the bundle with unrelated servants.
fn slice_mapping_data_for_servants(
    mapping_data: &Value,
    participating_svts: &BTreeMap<String, Value>,
) -> Value {
    let Some(obj) = mapping_data.as_object() else {
        return mapping_data.clone();
    };
    let mut out = obj.clone();
    for key in ["skill_priority", "td_priority"] {
        if let Some(table) = out.get(key).and_then(|v| v.as_object()) {
            let mut filtered = Map::new();
            for (svt_id_str, reg_val) in table {
                if participating_svts.contains_key(svt_id_str) {
                    filtered.insert(svt_id_str.clone(), reg_val.clone());
                }
            }
            out.insert(key.to_string(), Value::Object(filtered));
        }
    }
    Value::Object(out)
}

fn load_entities_by_ids_from_shards(
    raw_dir: &Path,
    prefix: &str,
    single_file: Option<&str>,
    wanted: &BTreeSet<i64>,
) -> HashMap<i64, Value> {
    let mut out = HashMap::new();
    if wanted.is_empty() {
        return out;
    }
    let mut paths: Vec<PathBuf> = collect_shard_files(raw_dir, prefix)
        .into_iter()
        .map(|(_, p)| p)
        .collect();
    if let Some(single) = single_file {
        let sp = raw_dir.join(single);
        if sp.exists() {
            paths.push(sp);
        }
    }
    for path in paths {
        if out.len() >= wanted.len() {
            break;
        }
        if let Ok(Value::Array(arr)) = read_json_file(&path) {
            for item in arr {
                if let Some(id) = item.get("id").and_then(|v| v.as_i64()) {
                    if wanted.contains(&id) {
                        out.insert(id, item);
                    }
                }
            }
        }
    }
    out
}

fn load_all_from_single_array_file(path: &Path) -> HashMap<i64, Value> {
    let mut out = HashMap::new();
    if let Ok(Value::Array(arr)) = read_json_file(path) {
        for item in arr {
            if let Some(id) = item.get("id").and_then(|v| v.as_i64()) {
                out.insert(id, item);
            }
        }
    }
    out
}

fn load_raw_data_source_for_formation(
    formation: &Value,
    quest_phase: Option<&Value>,
) -> Result<RawDataSource, String> {
    let root = chaldea_root_dir()?;
    let raw_dir = root.join("raw");
    let lookup = ensure_raw_lookup()?;
    let idx = ensure_index().ok();

    let frefs = extract_formation_refs(formation);
    let mut wanted_svts = frefs.svt_ids.clone();
    if let Some(qp) = quest_phase {
        let mut dummy_s = BTreeSet::new();
        let mut dummy_t = BTreeSet::new();
        let mut dummy_f = BTreeSet::new();
        collect_seeds_from_quest_phase(
            qp,
            &mut wanted_svts,
            &mut dummy_s,
            &mut dummy_t,
            &mut dummy_f,
        );
    }

    // Load initial servants using shard hints from CompiledWikiIndex when possible, falling back to full shard scan.
    let mut servants = load_entities_by_ids_from_shards(
        &raw_dir,
        "servants.",
        Some("entities.json"),
        &wanted_svts,
    );

    // Pre-discover any transform targets from loaded servants and load them too (up to 3 hops)
    let mut hop = 0;
    while hop < MAX_TRANSFORM_HOPS {
        hop += 1;
        let mut next_targets = BTreeSet::new();
        for svt in servants.values() {
            let mut s_ids = BTreeSet::new();
            let mut t_ids = BTreeSet::new();
            let mut f_ids = BTreeSet::new();
            collect_skill_and_td_seeds_from_entity(svt, &mut s_ids, &mut t_ids, &mut f_ids);
            for sid in s_ids {
                if let Some(bs) = lookup.base_skills.get(&sid) {
                    if let Some(funcs) = bs.get("functions").and_then(|v| v.as_array()) {
                        for f in funcs {
                            if let Some(fid) = f.get("funcId").and_then(|x| x.as_i64()) {
                                if let Some(bf) = lookup.base_functions.get(&fid) {
                                    if bf.get("funcType").and_then(|x| x.as_str())
                                        == Some("transformServant")
                                    {
                                        if let Some(arr) =
                                            f.get("svals").and_then(|v| v.as_array())
                                        {
                                            for sv in resolve_sval_series(arr) {
                                                if let Some(tid) = sv
                                                    .get("Value")
                                                    .and_then(|x| x.as_i64())
                                                    .filter(|&v| v > 0)
                                                {
                                                    if !servants.contains_key(&tid) {
                                                        next_targets.insert(tid);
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
            for tid in t_ids {
                if let Some(bt) = lookup.base_tds.get(&tid) {
                    if let Some(funcs) = bt.get("functions").and_then(|v| v.as_array()) {
                        for f in funcs {
                            if let Some(fid) = f.get("funcId").and_then(|x| x.as_i64()) {
                                if let Some(bf) = lookup.base_functions.get(&fid) {
                                    if bf.get("funcType").and_then(|x| x.as_str())
                                        == Some("transformServant")
                                    {
                                        if let Some(arr) =
                                            f.get("svals").and_then(|v| v.as_array())
                                        {
                                            for sv in resolve_sval_series(arr) {
                                                if let Some(target_svt) = sv
                                                    .get("Value")
                                                    .and_then(|x| x.as_i64())
                                                    .filter(|&v| v > 0)
                                                {
                                                    if !servants.contains_key(&target_svt) {
                                                        next_targets.insert(target_svt);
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
        }
        if next_targets.is_empty() {
            break;
        }
        let extra = load_entities_by_ids_from_shards(
            &raw_dir,
            "servants.",
            Some("entities.json"),
            &next_targets,
        );
        if extra.is_empty() {
            break;
        }
        servants.extend(extra);
    }

    // Collect bond CE ids from loaded servants as well
    let mut wanted_ces = frefs.ce_ids.clone();
    for svt in servants.values() {
        if let Some(bond_ce) = svt
            .get("bondEquip")
            .and_then(|v| v.as_i64())
            .filter(|&v| v > 0)
        {
            wanted_ces.insert(bond_ce);
        }
    }
    let craft_essences = load_entities_by_ids_from_shards(
        &raw_dir,
        "craftEssences.",
        Some("craftEssences.json"),
        &wanted_ces,
    );
    let command_codes = load_all_from_single_array_file(&raw_dir.join("commandCodes.json"));
    let mystic_codes = load_all_from_single_array_file(&raw_dir.join("mysticCodes.json"));
    let mapping_data = load_merged_mapping_data_value(&raw_dir);

    let data_version = idx
        .as_ref()
        .map(|i| i.data_version)
        .unwrap_or(lookup.data_version);

    Ok(RawDataSource {
        data_version,
        servants,
        craft_essences,
        command_codes,
        mystic_codes,
        base_skills: lookup.base_skills.clone(),
        base_tds: lookup.base_tds.clone(),
        base_functions: lookup.base_functions.clone(),
        class_boards: lookup.class_boards.clone(),
        grand_graphs: lookup.grand_graphs.clone(),
        mapping_data,
        const_data: lookup.const_data.clone(),
    })
}

async fn resolve_quest_phase_from_ref(
    region: Option<&str>,
    quest_ref: Option<&Value>,
) -> Result<Option<Value>, String> {
    let Some(qr) = quest_ref else {
        return Ok(None);
    };
    if qr.is_null() {
        return Ok(None);
    }
    if let Some(custom) = qr.get("customQuestPhase").filter(|v| v.is_object()) {
        return Ok(Some(custom.clone()));
    }
    let qid = qr
        .get("questId")
        .or_else(|| qr.get("id"))
        .and_then(|v| v.as_i64())
        .unwrap_or(0);
    if qid <= 0 {
        return Ok(None);
    }
    let phase = qr.get("phase").and_then(|v| v.as_i64()).unwrap_or(1);
    let enemy_hash = qr.get("enemyHash").and_then(|v| v.as_str());
    let q_region = qr.get("region").and_then(|v| v.as_str()).or(region);
    let force_refresh = qr
        .get("forceRefresh")
        .and_then(|v| v.as_bool())
        .unwrap_or(false);

    let qp = atlas_cache::fetch_quest_phase_impl(q_region, qid, phase, enemy_hash, force_refresh)
        .await?;
    Ok(Some(qp))
}

#[tauri::command(rename_all = "camelCase")]
pub async fn chaldea_build_battle_bundle(
    region: Option<String>,
    formation: Value,
    quest_ref: Option<Value>,
    custom_quest_phase: Option<Value>,
) -> Result<BattleInputBundle, String> {
    let (region_upper, _) = atlas_cache::normalize_atlas_region(region.as_deref());
    let quest_phase = if let Some(custom) = custom_quest_phase.filter(|v| v.is_object()) {
        Some(custom)
    } else {
        resolve_quest_phase_from_ref(Some(region_upper), quest_ref.as_ref()).await?
    };
    let source = load_raw_data_source_for_formation(&formation, quest_phase.as_ref())?;
    let bundle = slice_battle_bundle_from_source(
        &source,
        region_upper,
        &formation,
        quest_ref.as_ref(),
        quest_phase,
    );
    let _ = chaldea_data::get_status_snapshot();
    Ok(bundle)
}

#[cfg(test)]
mod tests {
    use super::*;

    fn build_fixture_source() -> RawDataSource {
        let mut servants = HashMap::new();
        // Base servant 100100 (Saber, classId=1) with skill 10001 that triggers L1->L2->L3->L4 chain
        // and NP 20001 that triggers transformServant to 100101!
        servants.insert(
            100100,
            json!({
                "id": 100100,
                "collectionNo": 2,
                "classId": 1,
                "skills": [{"id": 10001, "num": 1}],
                "classPassive": [{"id": 10099}],
                "extraPassive": [{"id": 10098}],
                "noblePhantasms": [{"id": 20001}]
            }),
        );
        // Transform target servant 100101
        servants.insert(
            100101,
            json!({
                "id": 100101,
                "collectionNo": 0,
                "classId": 1,
                "skills": [{"id": 10500, "num": 1}],
                "noblePhantasms": [{"id": 20002}]
            }),
        );
        // Unrelated servant 999999 (should NOT be in slice)
        servants.insert(
            999999,
            json!({"id": 999999, "collectionNo": 99, "classId": 2, "skills": []}),
        );

        let mut craft_essences = HashMap::new();
        for ce_id in [940001, 940002, 940003] {
            craft_essences.insert(
                ce_id,
                json!({"id": ce_id, "skills": [{"id": ce_id + 10}]}),
            );
        }

        let mut command_codes = HashMap::new();
        command_codes.insert(8001, json!({"id": 8001, "skills": []}));

        let mut mystic_codes = HashMap::new();
        mystic_codes.insert(300, json!({"id": 300, "skills": [{"id": 30001}]}));

        let mut base_skills = HashMap::new();
        // Depth 0 -> func 50001 (delayFunction -> SkillID 10002) + DependFuncId 50009
        base_skills.insert(
            10001,
            json!({
                "id": 10001,
                "functions": [
                    {
                        "funcId": 50001,
                        "svals": [{"SkillID": 10002, "DependFuncId": 50009, "DependFuncVals": {"Value": 100}}]
                    }
                ]
            }),
        );
        // Depth 1 -> condBranchSkillInfo -> 10003
        base_skills.insert(
            10002,
            json!({
                "id": 10002,
                "functions": [{"funcId": 50002, "svals": [{"Value": 200}]}],
                "script": {"condBranchSkillInfo": [{"skillId": 10003}]}
            }),
        );
        // Depth 2 -> additionalSkillId -> 10004 (depth 3, MUST be included)
        base_skills.insert(
            10003,
            json!({
                "id": 10003,
                "functions": [],
                "script": {"additionalSkillId": [10004]}
            }),
        );
        // Depth 3 -> additionalSkillId -> 10005 (depth 4, MUST be excluded by 3-level cap!)
        base_skills.insert(
            10004,
            json!({
                "id": 10004,
                "functions": [],
                "script": {"additionalSkillId": [10005]}
            }),
        );
        // Depth 4 -> should NOT be expanded
        base_skills.insert(10005, json!({"id": 10005, "functions": []}));
        base_skills.insert(10098, json!({"id": 10098, "functions": []}));
        base_skills.insert(10099, json!({"id": 10099, "functions": []}));
        base_skills.insert(10500, json!({"id": 10500, "functions": []}));
        base_skills.insert(30001, json!({"id": 30001, "functions": []}));
        for ce_id in [940001, 940002, 940003] {
            base_skills.insert(ce_id + 10, json!({"id": ce_id + 10, "functions": []}));
        }

        let mut base_tds = HashMap::new();
        base_tds.insert(
            20001,
            json!({
                "id": 20001,
                "functions": [{"funcId": 50010, "svals": [{"Value": 100101}]}]
            }),
        );
        base_tds.insert(20002, json!({"id": 20002, "functions": []}));

        let mut base_functions = HashMap::new();
        base_functions.insert(
            50001,
            json!({
                "funcId": 50001,
                "funcType": "addState",
                "buffs": [{"type": "delayFunction"}]
            }),
        );
        base_functions.insert(
            50002,
            json!({"funcId": 50002, "funcType": "gainNp", "buffs": []}),
        );
        base_functions.insert(
            50009,
            json!({"funcId": 50009, "funcType": "gainStar", "buffs": []}),
        );
        base_functions.insert(
            50010,
            json!({"funcId": 50010, "funcType": "transformServant", "buffs": []}),
        );

        let class_boards = vec![
            json!({"id": 100, "classes": [{"classId": 1}], "squares": []}),
            json!({"id": 200, "classes": [{"classId": 2}], "squares": []}),
        ];
        let grand_graphs = vec![
            json!({"id": 1001, "classId": 1, "squares": []}),
            json!({"id": 1002, "classId": 2, "squares": []}),
        ];

        RawDataSource {
            data_version: 20261221,
            servants,
            craft_essences,
            command_codes,
            mystic_codes,
            base_skills,
            base_tds,
            base_functions,
            class_boards,
            grand_graphs,
            mapping_data: json!({
                "svt_names": {},
                "skill_priority": {
                    "100100": { "CN": { "10001": 1 }, "NA": { "10001": 1 } },
                    "100101": { "CN": { "10500": 1 } },
                    "999999": { "CN": { "99901": 1 } }
                },
                "td_priority": {
                    "100100": { "CN": { "20001": 1 } },
                    "100101": { "CN": { "20002": 1 } },
                    "999999": { "CN": { "99991": 1 } }
                }
            }),
            const_data: json!({"sameQuestRemap": {}}),
        }
    }

    #[test]
    fn expands_skills_three_levels_includes_transform_and_grand_ces() {
        let source = build_fixture_source();
        let formation = json!({
            "onFieldSvts": [{
                "svtId": 100100,
                "equip1": {"id": 940001, "limitBreak": true, "lv": 100},
                "equip2": {"id": 940002, "limitBreak": true, "lv": 80},
                "equip3": {"id": 940003, "limitBreak": false, "lv": 1},
                "commandCodeIds": [8001, null, null, null, null]
            }],
            "backupSvts": [],
            "mysticCode": {"mysticCodeId": 300, "level": 10}
        });
        let quest_phase = json!({
            "id": 93000001,
            "phase": 3,
            "enemyHash": "deadbeef",
            "stages": []
        });

        let bundle = slice_battle_bundle_from_source(
            &source,
            "JP",
            &formation,
            None,
            Some(quest_phase),
        );

        // Servants: base + transform target, excludes unrelated 999999
        assert!(bundle.servants.contains_key("100100"));
        assert!(bundle.servants.contains_key("100101"));
        assert!(!bundle.servants.contains_key("999999"));

        // Grand 3-slot CEs + CC + MC
        assert!(bundle.craft_essences.contains_key("940001"));
        assert!(bundle.craft_essences.contains_key("940002"));
        assert!(bundle.craft_essences.contains_key("940003"));
        assert!(bundle.command_codes.contains_key("8001"));
        assert!(bundle.mystic_codes.contains_key("300"));

        // 3-level recursive expansion: L0(10001) -> L1(10002) -> L2(10003) -> L3(10004) included; L4(10005) excluded!
        assert!(bundle.base_skills.contains_key("10001"));
        assert!(bundle.base_skills.contains_key("10002"));
        assert!(bundle.base_skills.contains_key("10003"));
        assert!(bundle.base_skills.contains_key("10004"));
        assert!(
            !bundle.base_skills.contains_key("10005"),
            "depth-4 skill must not be pulled past 3-level cap"
        );
        // Extra passive + class passive + transform target skill + MC skill
        assert!(bundle.base_skills.contains_key("10098"));
        assert!(bundle.base_skills.contains_key("10099"));
        assert!(bundle.base_skills.contains_key("10500"));
        assert!(bundle.base_skills.contains_key("30001"));

        // DependFuncId 50009 + base funcs + transform target TD 20002
        assert!(bundle.base_functions.contains_key("50001"));
        assert!(bundle.base_functions.contains_key("50002"));
        assert!(bundle.base_functions.contains_key("50009"));
        assert!(bundle.base_functions.contains_key("50010"));
        assert!(bundle.base_tds.contains_key("20001"));
        assert!(bundle.base_tds.contains_key("20002"));

        // Class boards & grand graphs filtered to Saber (classId=1) only
        assert_eq!(bundle.class_boards.len(), 1);
        assert!(bundle.class_boards.contains_key("100"));
        assert_eq!(bundle.grand_graphs.len(), 1);
        assert!(bundle.grand_graphs.contains_key("1001"));

        // Region skill_priority & td_priority preserved for base + transform servants and sliced away for unrelated 999999
        let sk_prio = bundle
            .mapping_data
            .get("skill_priority")
            .and_then(|v| v.as_object())
            .expect("skill_priority must be present in bundle.mapping_data");
        assert_eq!(
            sk_prio.get("100100").and_then(|v| v.pointer("/CN/10001")).and_then(|v| v.as_i64()),
            Some(1)
        );
        assert_eq!(
            sk_prio.get("100101").and_then(|v| v.pointer("/CN/10500")).and_then(|v| v.as_i64()),
            Some(1)
        );
        assert!(
            !sk_prio.contains_key("999999"),
            "unrelated servant 999999 should be sliced out of skill_priority"
        );
        let td_prio = bundle
            .mapping_data
            .get("td_priority")
            .and_then(|v| v.as_object())
            .expect("td_priority must be present in bundle.mapping_data");
        assert_eq!(
            td_prio.get("100100").and_then(|v| v.pointer("/CN/20001")).and_then(|v| v.as_i64()),
            Some(1)
        );
        assert_eq!(
            td_prio.get("100101").and_then(|v| v.pointer("/CN/20002")).and_then(|v| v.as_i64()),
            Some(1)
        );
        assert!(!td_prio.contains_key("999999"));

        assert!(bundle.missing_resources.is_empty());
    }

    #[test]
    fn input_fingerprint_is_deterministic_across_key_orderings() {
        let source = build_fixture_source();
        let f1 = json!({
            "mysticCode": {"level": 10, "mysticCodeId": 300},
            "onFieldSvts": [{"lv": 90, "svtId": 100100}]
        });
        let f2 = json!({
            "onFieldSvts": [{"svtId": 100100, "lv": 90}],
            "mysticCode": {"mysticCodeId": 300, "level": 10}
        });
        let qp = json!({"id": 93000001, "phase": 3, "enemyHash": "h1"});

        let b1 = slice_battle_bundle_from_source(&source, "JP", &f1, None, Some(qp.clone()));
        let b2 = slice_battle_bundle_from_source(&source, "JP", &f2, None, Some(qp.clone()));
        assert_eq!(b1.input_fingerprint, b2.input_fingerprint);
        assert_eq!(b1.input_fingerprint.len(), 64);

        // Changing quest hash or data version changes fingerprint
        let qp_other = json!({"id": 93000001, "phase": 3, "enemyHash": "h2"});
        let b3 = slice_battle_bundle_from_source(&source, "JP", &f1, None, Some(qp_other));
        assert_ne!(b1.input_fingerprint, b3.input_fingerprint);
    }
}
