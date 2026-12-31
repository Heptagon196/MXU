//! In-memory launch snapshots published from the same stores used by the task list.
//! Android selects an opaque ID and revision; current-page edits are limited to declared launcher fields.
use serde::{Deserialize, Serialize};
use std::sync::{Mutex, OnceLock};

const MAX_LAUNCHER_TEMPLATES: usize = 2000;

fn is_valid_server(server: &str) -> bool {
    matches!(
        server,
        "En" | "En BFGO" | "Jp" | "Jp BFGO" | "Cn" | "Tw" | "Kr"
    )
}

fn is_valid_preset_mode(mode: &str) -> bool {
    matches!(
        mode,
        "StartGame"
            | "Battle"
            | "FP"
            | "Lottery"
            | "PresentBox"
            | "ClaimMailbox"
            | "CEBomb"
            | "ServantLevel"
            | "SupportImageMaker"
            | "Navigate"
    )
}

#[derive(Clone, Debug, Deserialize, Serialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub(crate) struct OverlayPreset {
    pub id: String,
    pub label: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub subtitle: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub mode: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub server: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub badges: Option<Vec<String>>,
    pub instance_id: String,
    pub entry: String,
    pub pipeline_override: String,
    pub selected_task_id: Option<String>,
}

#[derive(Default)]
struct Registry {
    revision: u64,
    presets: Vec<OverlayPreset>,
    context: Option<OverlayContext>,
    #[allow(dead_code)]
    battle_library_dirty: bool,
    #[allow(dead_code)]
    battle_library_sha256: Option<String>,
}

#[derive(Clone, Debug, Deserialize, Serialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub(crate) struct OverlayContext {
    instance_id: String,
    globals: serde_json::Value,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    active_server: Option<String>,
    #[serde(default)]
    launchers: Vec<crate::fgaa_overlay_options::LauncherTemplate>,
}

impl OverlayContext {
    fn validate(&self) -> Result<(), String> {
        if self.instance_id.is_empty()
            || self.instance_id.len() > 80
            || !self.globals.is_object()
            || self.globals.to_string().len() > 65536
        {
            return Err("Invalid overlay detection context".into());
        }
        if self
            .active_server
            .as_deref()
            .is_some_and(|server| !is_valid_server(server))
        {
            return Err("Unknown FGA active server".into());
        }
        if self.launchers.len() > MAX_LAUNCHER_TEMPLATES {
            return Err("Too many launcher templates".into());
        }
        let mut ids = std::collections::HashSet::new();
        let mut bytes = 0usize;
        for launcher in &self.launchers {
            launcher.validate()?;
            bytes = bytes.saturating_add(launcher.pipeline_override.len());
            if !ids.insert(&launcher.id) || bytes > 16 * 1024 * 1024 {
                return Err("Invalid or oversized launcher collection".into());
            }
        }
        Ok(())
    }

    fn allows_sq_refill(&self) -> bool {
        self.launchers.iter().any(|l| l.allows_sq_refill())
    }

    #[allow(dead_code)]
    fn detection(&self, server: &str) -> Result<OverlayPreset, String> {
        if !is_valid_server(server) {
            return Err("Unknown FGA server".into());
        }
        // No battle data or launcher options are accepted by the read-only path.
        Ok(OverlayPreset {
            id: "overlay-detect".into(),
            label: "Detect".into(),
            subtitle: None,
            mode: None,
            server: Some(server.to_string()),
            badges: None,
            instance_id: self.instance_id.clone(),
            entry: "FGAA_Detect".into(),
            selected_task_id: None,
            pipeline_override: serde_json::json!({"FGAA_Detect":{"custom_action_param":{
                "protocol":1,"taskId":"overlay-detect","mode":"Detect","server":server,
                "globals":self.globals,"launcher":{},"battleConfig":{}
            }}})
            .to_string(),
        })
    }
}

fn validate_presets(presets: &[OverlayPreset]) -> Result<(), String> {
    if presets.len() > 200 {
        return Err("Too many overlay presets".into());
    }
    let mut ids = std::collections::HashSet::new();
    let mut bytes = 0usize;
    for p in presets {
        if p.id.is_empty()
            || p.id.len() > 240
            || !ids.insert(&p.id)
            || p.label.trim().is_empty()
            || p.label.len() > 1000
            || p.subtitle.as_ref().is_some_and(|s| s.len() > 1000)
            || p.server
                .as_deref()
                .is_some_and(|server| !is_valid_server(server))
            || p.badges.as_ref().is_some_and(|items| {
                items.len() > 8 || items.iter().any(|b| b.trim().is_empty() || b.len() > 160)
            })
            || p.instance_id.is_empty()
            || p.instance_id.len() > 80
            || p.selected_task_id
                .as_ref()
                .is_some_and(|id| id.is_empty() || id.len() > 80)
        {
            return Err("Invalid overlay preset identity".into());
        }
        if !matches!(
            p.entry.as_str(),
            "FGAA_StartGame"
                | "FGAA_Battle"
                | "FGAA_FP"
                | "FGAA_Lottery"
                | "FGAA_PresentBox"
                | "FGAA_ClaimMailbox"
                | "FGAA_CEBomb"
                | "FGAA_ServantLevel"
                | "FGAA_SupportImageMaker"
                | "FGAA_Navigate"
        ) {
            return Err("Unsupported overlay task".into());
        }
        if let Some(mode) = p.mode.as_deref() {
            if !is_valid_preset_mode(mode) || format!("FGAA_{mode}") != p.entry {
                return Err("Overlay preset mode mismatch".into());
            }
        }
        bytes = bytes.saturating_add(p.pipeline_override.len());
        if p.pipeline_override.len() > 2 * 1024 * 1024 || bytes > 16 * 1024 * 1024 {
            return Err("Overlay snapshots are too large".into());
        }
        let value: serde_json::Value =
            serde_json::from_str(&p.pipeline_override).map_err(|e| e.to_string())?;
        if !value.is_array() && !value.is_object() {
            return Err("Invalid overlay pipeline".into());
        }
    }
    Ok(())
}

impl Registry {
    fn has_sq_allowing_snapshot(&self) -> bool {
        self.context
            .as_ref()
            .is_some_and(OverlayContext::allows_sq_refill)
    }

    fn invalidate(&mut self) -> Result<u64, String> {
        self.revision = self
            .revision
            .checked_add(1)
            .ok_or("Overlay revision exhausted")?;
        self.presets.clear();
        self.context = None;
        self.battle_library_dirty = false;
        self.battle_library_sha256 = None;
        Ok(self.revision)
    }

    #[cfg(test)]
    fn replace(&mut self, presets: Vec<OverlayPreset>) -> Result<u64, String> {
        validate_presets(&presets)?;
        self.revision = self
            .revision
            .checked_add(1)
            .ok_or("Overlay revision exhausted")?;
        self.presets = presets;
        Ok(self.revision)
    }

    /// Atomically validates and replaces both `presets` and `context`.
    /// When validation fails and either `invalidate_on_error` is true OR the prior snapshot
    /// permitted Saint Quartz AP refills, bumps revision and clears stale snapshots so an
    /// outdated SQ-allowing or deleted configuration can never remain launchable.
    #[allow(dead_code)]
    fn replace_snapshot(
        &mut self,
        presets: Vec<OverlayPreset>,
        context: Option<OverlayContext>,
        invalidate_on_error: bool,
    ) -> Result<u64, String> {
        self.replace_snapshot_with_library_meta(
            presets,
            context,
            invalidate_on_error,
            false,
            None,
        )
    }

    fn replace_snapshot_with_library_meta(
        &mut self,
        presets: Vec<OverlayPreset>,
        context: Option<OverlayContext>,
        invalidate_on_error: bool,
        battle_library_dirty: bool,
        battle_library_sha256: Option<String>,
    ) -> Result<u64, String> {
        let validation = (|| -> Result<(), String> {
            if let Some(ctx) = &context {
                ctx.validate()?;
            }
            validate_presets(&presets)?;
            Ok(())
        })();
        if let Err(err) = validation {
            if invalidate_on_error || self.has_sq_allowing_snapshot() {
                let _ = self.invalidate();
            }
            return Err(err);
        }
        self.revision = self
            .revision
            .checked_add(1)
            .ok_or("Overlay revision exhausted")?;
        self.presets = presets;
        self.context = context;
        self.battle_library_dirty = battle_library_dirty;
        self.battle_library_sha256 = battle_library_sha256;
        Ok(self.revision)
    }

    #[allow(dead_code)]
    fn catalog_value(&self) -> serde_json::Value {
        let active_server = self
            .context
            .as_ref()
            .and_then(|c| c.active_server.as_deref())
            .map(|server| serde_json::Value::String(server.to_string()))
            .unwrap_or(serde_json::Value::Null);
        let launchers = self
            .context
            .as_ref()
            .map(|c| {
                c.launchers
                    .iter()
                    .map(|t| t.catalog_entry())
                    .collect::<Vec<_>>()
            })
            .unwrap_or_default();
        let presets = self
            .presets
            .iter()
            .map(|p| {
                let mut obj = serde_json::json!({
                    "id": p.id,
                    "label": p.label,
                });
                if let Some(map) = obj.as_object_mut() {
                    if let Some(subtitle) = p
                        .subtitle
                        .as_deref()
                        .map(str::trim)
                        .filter(|s| !s.is_empty())
                    {
                        map.insert(
                            "subtitle".into(),
                            serde_json::Value::String(subtitle.to_string()),
                        );
                    }
                    if let Some(mode) = &p.mode {
                        map.insert("mode".into(), serde_json::Value::String(mode.clone()));
                    }
                    if let Some(server) = &p.server {
                        map.insert("server".into(), serde_json::Value::String(server.clone()));
                    }
                    if let Some(badges) = p.badges.as_ref().filter(|items| !items.is_empty()) {
                        map.insert("badges".into(), serde_json::json!(badges));
                    }
                }
                obj
            })
            .collect::<Vec<_>>();
        serde_json::json!({
            "revision": self.revision,
            "canDetect": self.context.is_some(),
            "activeServer": active_server,
            "launchers": launchers,
            "presets": presets,
        })
    }

    #[allow(dead_code)]
    fn select(&self, revision: u64, id: &str) -> Result<OverlayPreset, String> {
        if revision != self.revision {
            return Err("Overlay configuration changed; reopen the launcher".into());
        }
        self.presets
            .iter()
            .find(|p| p.id == id)
            .cloned()
            .ok_or("Overlay preset is unavailable".into())
    }

    #[allow(dead_code)]
    fn detection(&self, revision: u64, server: &str) -> Result<OverlayPreset, String> {
        if revision != self.revision {
            return Err("Overlay configuration changed".into());
        }
        self.context
            .as_ref()
            .ok_or("Overlay connection is unavailable")?
            .detection(server)
    }

    #[allow(dead_code)]
    fn launch(
        &self,
        revision: u64,
        id: &str,
        options: &serde_json::Map<String, serde_json::Value>,
        launch_id: Option<&str>,
    ) -> Result<OverlayPreset, (&'static str, String)> {
        if revision != self.revision {
            return Err(("configuration_changed", "Overlay configuration changed".into()));
        }
        let context = self
            .context
            .as_ref()
            .ok_or(("configuration_changed", "Overlay connection is unavailable".into()))?;
        let template = context
            .launchers
            .iter()
            .find(|t| t.id == id)
            .ok_or(("configuration_changed", "Launcher configuration is unavailable".into()))?;
        let pipeline_override = template
            .with_options_and_launch_id(options, launch_id)
            .map_err(|err| ("launch_failed", err))?;
        Ok(OverlayPreset {
            id: template.id.clone(),
            label: template.label.clone(),
            subtitle: template.subtitle.clone(),
            mode: Some(template.mode.clone()),
            server: Some(template.server.clone()),
            badges: template.badges.clone(),
            instance_id: context.instance_id.clone(),
            entry: template.entry(),
            pipeline_override,
            selected_task_id: None,
        })
    }
}

fn registry() -> &'static Mutex<Registry> {
    static REGISTRY: OnceLock<Mutex<Registry>> = OnceLock::new();
    REGISTRY.get_or_init(|| Mutex::new(Registry::default()))
}

/// Decides whether an overlay `FGAA_Battle` launch must reload `battle-library.json` from disk
/// (Issue #24):
/// - Always reloads when the frontend library had no unsaved local edits (`!dirty`),
///   or whenever `battle-library.json` on disk changed since the snapshot was published.
/// - Preserves an unsaved local UI draft ONLY when `dirty == true` AND the disk file's
///   SHA-256 is verified identical to the snapshot's baseline.
#[cfg(any(target_os = "android", test))]
pub(crate) fn should_reload_battle_library_from_disk(
    dirty: bool,
    snapshot_sha256: Option<&str>,
    current_disk_sha256: Option<&str>,
) -> bool {
    if !dirty {
        return true;
    }
    match (snapshot_sha256, current_disk_sha256) {
        (Some(snap), Some(disk)) => snap != disk,
        _ => true,
    }
}

#[cfg(any(target_os = "android", test))]
pub(crate) fn refresh_preset_from_disk_if_needed(
    preset: &mut OverlayPreset,
    root: &std::path::Path,
    dirty: bool,
    snapshot_sha256: Option<&str>,
) -> Result<bool, String> {
    if preset.entry != "FGAA_Battle" {
        return Ok(false);
    }
    let current_disk_sha256 = crate::fgaa_storage::battle_library_sha256_from_root(root)?;
    if !should_reload_battle_library_from_disk(
        dirty,
        snapshot_sha256,
        current_disk_sha256.as_deref(),
    ) {
        return Ok(false);
    }
    let (updated, changed) =
        crate::fgaa_storage::refresh_battle_config_in_pipeline_override_from_root(
            &preset.entry,
            &preset.pipeline_override,
            root,
        )?;
    if changed {
        preset.pipeline_override = updated;
    }
    Ok(changed)
}

#[cfg(any(target_os = "android", test))]
pub(crate) fn apply_disk_battle_metadata_to_catalog(
    catalog: &mut serde_json::Value,
    doc: &serde_json::Value,
) {
    if let Some(launchers) = catalog.get_mut("launchers").and_then(|v| v.as_array_mut()) {
        for launcher in launchers {
            if launcher.get("mode").and_then(|v| v.as_str()) != Some("Battle") {
                continue;
            }
            let Some(id) = launcher.get("id").and_then(|v| v.as_str()) else {
                continue;
            };
            let Some(entry_id) = id.split_once("/Battle/").map(|(_, rest)| rest) else {
                continue;
            };
            let Some(data) = crate::fgaa_storage::find_battle_library_entry(doc, entry_id) else {
                continue;
            };
            if let Some(name) = data
                .get("autoskill_name")
                .and_then(|v| v.as_str())
                .map(str::trim)
                .filter(|s| !s.is_empty())
            {
                if let Some(map) = launcher.as_object_mut() {
                    map.insert("label".into(), serde_json::Value::String(name.to_string()));
                }
            }
        }
    }
}

#[tauri::command]
pub(crate) fn fgaa_set_overlay_presets(
    app: tauri::AppHandle,
    presets: Vec<OverlayPreset>,
    context: Option<OverlayContext>,
    invalidate_on_error: Option<bool>,
    battle_library_dirty: Option<bool>,
    battle_library_sha256: Option<String>,
) -> Result<u64, String> {
    #[cfg(target_os = "android")]
    crate::fgaa_android_host::attach_app(&app);
    let _ = app;
    let dirty = battle_library_dirty.unwrap_or(false);
    let effective_sha256 = battle_library_sha256
        .map(|s| s.trim().to_string())
        .filter(|s| !s.is_empty())
        .or_else(crate::fgaa_storage::current_battle_library_sha256);
    let mut state = registry().lock().map_err(|e| e.to_string())?;
    state.replace_snapshot_with_library_meta(
        presets,
        context,
        invalidate_on_error.unwrap_or(true),
        dirty,
        effective_sha256,
    )
}

#[cfg(target_os = "android")]
pub(crate) fn catalog() -> Result<String, String> {
    let (mut catalog, dirty, snapshot_sha256) = {
        let state = registry().lock().map_err(|e| e.to_string())?;
        (
            state.catalog_value(),
            state.battle_library_dirty,
            state.battle_library_sha256.clone(),
        )
    };
    if let Ok(root) = crate::fgaa_storage::storage_root() {
        if let Ok(Some((raw, doc))) = crate::fgaa_storage::read_battle_library_from_root(&root) {
            let disk_sha = crate::fgaa_storage::sha256_hex(&raw);
            if should_reload_battle_library_from_disk(
                dirty,
                snapshot_sha256.as_deref(),
                Some(&disk_sha),
            ) {
                apply_disk_battle_metadata_to_catalog(&mut catalog, &doc);
            }
        }
    }
    Ok(catalog.to_string())
}

#[cfg(target_os = "android")]
pub(crate) fn refresh_selected_preset_from_disk(
    preset: &mut OverlayPreset,
) -> Result<bool, String> {
    let (dirty, snapshot_sha256) = {
        let state = registry().lock().map_err(|e| e.to_string())?;
        (state.battle_library_dirty, state.battle_library_sha256.clone())
    };
    let root = crate::fgaa_storage::storage_root()?;
    refresh_preset_from_disk_if_needed(preset, &root, dirty, snapshot_sha256.as_deref())
}

#[cfg(target_os = "android")]
pub(crate) fn select(revision: u64, id: &str) -> Result<OverlayPreset, String> {
    registry()
        .lock()
        .map_err(|e| e.to_string())?
        .select(revision, id)
}

#[cfg(target_os = "android")]
pub(crate) fn detection(revision: u64, server: &str) -> Result<OverlayPreset, String> {
    registry()
        .lock()
        .map_err(|e| e.to_string())?
        .detection(revision, server)
}

#[cfg(any(target_os = "android", test))]
pub(crate) fn launch(
    revision: u64,
    id: &str,
    options: &str,
    launch_id: Option<&str>,
) -> Result<OverlayPreset, (&'static str, String)> {
    if options.len() > 65536 {
        return Err(("launch_failed", "Launcher options are too large".into()));
    }
    let options: serde_json::Map<String, serde_json::Value> =
        serde_json::from_str(options).map_err(|e| ("launch_failed", e.to_string()))?;
    registry()
        .lock()
        .map_err(|e| ("launch_failed", e.to_string()))?
        .launch(revision, id, &options, launch_id)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn detection_is_read_only_and_bound_to_current_connection_revision() {
        let mut state = Registry::default();
        let revision = state.replace(vec![]).unwrap();
        assert!(state.detection(revision, "Cn").is_err());
        state.context = Some(OverlayContext {
            instance_id: "home".into(),
            globals: serde_json::json!({"record_screen":true}),
            active_server: Some("Cn".into()),
            launchers: vec![],
        });
        let detection = state.detection(revision, "Cn").unwrap();
        assert_eq!(detection.entry, "FGAA_Detect");
        assert_eq!(detection.instance_id, "home");
        assert_eq!(detection.selected_task_id, None);
        let pipeline: serde_json::Value =
            serde_json::from_str(&detection.pipeline_override).unwrap();
        let parameter = &pipeline["FGAA_Detect"]["custom_action_param"];
        assert_eq!(parameter["mode"], "Detect");
        assert_eq!(parameter["server"], "Cn");
        assert_eq!(parameter["launcher"], serde_json::json!({}));
        assert_eq!(parameter["battleConfig"], serde_json::json!({}));
        assert!(state.detection(revision, "unknown").is_err());
        state.replace(vec![]).unwrap();
        assert!(state.detection(revision, "Cn").is_err());
    }

    #[test]
    fn detection_context_rejects_invalid_identity_and_non_object_settings() {
        for context in [
            OverlayContext {
                instance_id: "".into(),
                globals: serde_json::json!({}),
                active_server: None,
                launchers: vec![],
            },
            OverlayContext {
                instance_id: "home".into(),
                globals: serde_json::json!([]),
                active_server: None,
                launchers: vec![],
            },
            OverlayContext {
                instance_id: "home".into(),
                globals: serde_json::json!({"large":"a".repeat(65536)}),
                active_server: None,
                launchers: vec![],
            },
            OverlayContext {
                instance_id: "home".into(),
                globals: serde_json::json!({}),
                active_server: Some("Unknown".into()),
                launchers: vec![],
            },
        ] {
            assert!(context.validate().is_err());
        }
    }

    fn preset() -> OverlayPreset {
        OverlayPreset {
            id: "instance/task".into(),
            label: "Task".into(),
            subtitle: None,
            mode: None,
            server: None,
            badges: None,
            instance_id: "instance".into(),
            entry: "FGAA_Battle".into(),
            pipeline_override: "[]".into(),
            selected_task_id: Some("task".into()),
        }
    }

    fn sq_allowing_context() -> OverlayContext {
        OverlayContext {
            instance_id: "instance".into(),
            globals: serde_json::json!({"hide_sq_in_ap_resources": false}),
            active_server: Some("En BFGO".into()),
            launchers: vec![crate::fgaa_overlay_options::LauncherTemplate {
                id: "En BFGO/Battle/sq".into(),
                label: "SQ Battle".into(),
                subtitle: None,
                badges: None,
                mode: "Battle".into(),
                server: "En BFGO".into(),
                pipeline_override: serde_json::json!([{
                    "FGAA_Battle": {
                        "custom_action_param": {
                            "protocol": 1,
                            "mode": "Battle",
                            "server": "En BFGO",
                            "globals": { "hide_sq_in_ap_resources": false },
                            "battleConfig": {},
                            "launcher": { "refill_resource": "none" }
                        }
                    }
                }])
                .to_string(),
                fields: vec![serde_json::json!({
                    "key": "refill_resource",
                    "label": "Refill resource",
                    "kind": "choice",
                    "value": "none",
                    "choices": [
                        {"value": "none", "label": "None"},
                        {"value": "SQ", "label": "Saint Quartz"}
                    ]
                })],
            }],
        }
    }

    #[test]
    fn old_or_deleted_selection_never_runs_a_new_snapshot() {
        let mut state = Registry::default();
        let first = state.replace(vec![preset()]).unwrap();
        assert_eq!(
            state.select(first, "instance/task").unwrap().entry,
            "FGAA_Battle"
        );
        state.replace(vec![]).unwrap();
        assert!(state.select(first, "instance/task").is_err());
        assert!(state.select(state.revision, "instance/task").is_err());
    }

    #[test]
    fn failed_snapshot_publication_invalidates_stale_sq_allowing_snapshot() {
        let mut state = Registry::default();
        let rev1 = state
            .replace_snapshot(vec![preset()], Some(sq_allowing_context()), true)
            .unwrap();
        assert!(state
            .launch(
                rev1,
                "En BFGO/Battle/sq",
                serde_json::json!({"refill_resource": "SQ"}).as_object().unwrap(),
                Some("ovl-before-fail"),
            )
            .is_ok());

        // Even with invalidate_on_error=false, a failed update MUST invalidate a prior SQ-allowing snapshot!
        let mut bad_preset = preset();
        bad_preset.pipeline_override = "null".into();
        assert!(state.replace_snapshot(vec![bad_preset], None, false).is_err());

        // Old revision is dead, and current revision has no stale presets or SQ context!
        assert!(state.select(rev1, "instance/task").is_err());
        assert!(state
            .launch(
                rev1,
                "En BFGO/Battle/sq",
                serde_json::json!({"refill_resource": "SQ"}).as_object().unwrap(),
                Some("ovl-after-fail"),
            )
            .is_err());
        assert!(state.presets.is_empty());
        assert!(state.context.is_none());
        assert!(state.revision > rev1);
    }

    #[test]
    fn failed_snapshot_publication_with_invalidate_on_error_clears_stale_presets() {
        let mut state = Registry::default();
        let rev1 = state
            .replace_snapshot(vec![preset()], None, true)
            .unwrap();
        assert!(state.select(rev1, "instance/task").is_ok());

        // Duplicate presets fail validation and invalidate stale revision.
        assert!(state
            .replace_snapshot(vec![preset(), preset()], None, true)
            .is_err());
        assert!(state.select(rev1, "instance/task").is_err());
        assert!(state.presets.is_empty());
        assert!(state.revision > rev1);
    }

    #[test]
    fn launch_with_launch_id_injects_and_distinguishes_error_codes() {
        let mut state = Registry::default();
        let rev = state
            .replace_snapshot(vec![], Some(sq_allowing_context()), true)
            .unwrap();

        let launched = state
            .launch(
                rev,
                "En BFGO/Battle/sq",
                serde_json::json!({"refill_resource": "SQ"}).as_object().unwrap(),
                Some("ovl-1234"),
            )
            .unwrap();
        let pipeline: serde_json::Value =
            serde_json::from_str(&launched.pipeline_override).unwrap();
        assert_eq!(
            pipeline[0]["FGAA_Battle"]["custom_action_param"]["launchId"],
            "ovl-1234"
        );

        // Stale revision -> configuration_changed
        let stale = state.launch(
            rev - 1,
            "En BFGO/Battle/sq",
            &serde_json::Map::new(),
            Some("ovl-1234"),
        );
        assert_eq!(stale.unwrap_err().0, "configuration_changed");

        // Invalid launchId -> launch_failed
        let bad_id = state.launch(
            rev,
            "En BFGO/Battle/sq",
            &serde_json::Map::new(),
            Some("bad\nid"),
        );
        assert_eq!(bad_id.unwrap_err().0, "launch_failed");

        // Exercise top-level `launch()` JSON size cap and malformed-JSON error code.
        let oversized = format!(r#"{{"pad":"{}"}}"#, "x".repeat(65537));
        assert_eq!(
            launch(rev, "En BFGO/Battle/sq", &oversized, None)
                .unwrap_err()
                .0,
            "launch_failed"
        );
        assert_eq!(
            launch(rev, "En BFGO/Battle/sq", "{bad", None)
                .unwrap_err()
                .0,
            "launch_failed"
        );
    }

    #[test]
    fn foreign_configuration_uses_shared_connection_without_borrowing_its_row() {
        let mut state = Registry::default();
        let mut foreign = preset();
        foreign.id = "other/task".into();
        foreign.selected_task_id = None;
        let wire = serde_json::to_string(&foreign).unwrap();
        let decoded = serde_json::from_str(&wire).unwrap();
        let revision = state.replace(vec![decoded]).unwrap();
        let chosen = state.select(revision, "other/task").unwrap();
        assert_eq!(chosen.instance_id, "instance");
        assert_eq!(chosen.selected_task_id, None);
        let mut changed = chosen;
        changed.instance_id = "new-connection".into();
        state.replace(vec![changed]).unwrap();
        assert!(state.select(revision, "other/task").is_err());
    }

    #[test]
    fn enriched_catalog_serializes_active_server_and_optional_metadata() {
        let mut state = Registry::default();
        let mut enriched = preset();
        enriched.subtitle = Some("Gold apple ×5 · 10 runs".into());
        enriched.mode = Some("Battle".into());
        enriched.server = Some("Jp".into());
        enriched.badges = Some(vec!["Cond. 3T".into(), "Card pick".into()]);
        let revision = state.replace(vec![enriched]).unwrap();

        let template = crate::fgaa_overlay_options::LauncherTemplate {
            id: "Jp/Battle/morgan".into(),
            label: "90++ Morgan".into(),
            subtitle: Some("3T setup".into()),
            badges: Some(vec!["Battle".into(), "Cond. 3T".into()]),
            mode: "Battle".into(),
            server: "Jp".into(),
            pipeline_override: serde_json::json!([{
                "FGAA_Battle": {
                    "custom_action_param": {
                        "protocol": 1,
                        "mode": "Battle",
                        "server": "Jp",
                        "globals": {},
                        "battleConfig": {},
                        "launcher": { "should_limit_runs": false, "limit_runs": 1 }
                    }
                }
            }])
            .to_string(),
            fields: vec![
                serde_json::json!({
                    "key": "should_limit_runs",
                    "label": "Limit runs",
                    "kind": "boolean",
                    "value": false
                }),
                serde_json::json!({
                    "key": "limit_runs",
                    "label": "Runs",
                    "kind": "number",
                    "value": 1,
                    "min": 1,
                    "max": 999
                }),
            ],
        };
        let context = OverlayContext {
            instance_id: "instance".into(),
            globals: serde_json::json!({}),
            active_server: Some("Jp".into()),
            launchers: vec![template],
        };
        context.validate().unwrap();
        state.context = Some(context);

        let catalog = state.catalog_value();
        assert_eq!(catalog["revision"], revision);
        assert_eq!(catalog["canDetect"], true);
        assert_eq!(catalog["activeServer"], "Jp");
        assert_eq!(
            catalog["presets"][0]["subtitle"],
            "Gold apple ×5 · 10 runs"
        );
        assert_eq!(catalog["presets"][0]["mode"], "Battle");
        assert_eq!(catalog["presets"][0]["server"], "Jp");
        assert_eq!(
            catalog["presets"][0]["badges"],
            serde_json::json!(["Cond. 3T", "Card pick"])
        );
        assert_eq!(catalog["launchers"][0]["subtitle"], "3T setup");
        assert_eq!(
            catalog["launchers"][0]["badges"],
            serde_json::json!(["Battle", "Cond. 3T"])
        );
    }

    #[test]
    fn invalid_preset_metadata_and_legacy_json_compatibility() {
        let mut state = Registry::default();
        // Legacy payload without optional fields still deserializes cleanly.
        let legacy: OverlayPreset = serde_json::from_value(serde_json::json!({
            "id": "home/task-1",
            "label": "Default · FP",
            "instanceId": "home",
            "entry": "FGAA_FP",
            "pipelineOverride": "[]",
            "selectedTaskId": "task-1"
        }))
        .unwrap();
        state.replace(vec![legacy]).unwrap();
        let catalog = state.catalog_value();
        assert_eq!(catalog["activeServer"], serde_json::Value::Null);
        assert!(catalog["presets"][0].get("subtitle").is_none());

        let mut bad_mode = preset();
        bad_mode.mode = Some("FP".into()); // mismatched with FGAA_Battle
        assert!(state.replace(vec![bad_mode]).is_err());

        let mut bad_server = preset();
        bad_server.server = Some("Mars".into());
        assert!(state.replace(vec![bad_server]).is_err());

        let mut bad_badges = preset();
        bad_badges.badges = Some(vec!["tag".into(); 9]);
        assert!(state.replace(vec![bad_badges]).is_err());
    }

    #[test]
    fn shared_overlay_contract_fixture_validates_cross_stack_contract() {
        let raw = include_str!("../../tests/fixtures/overlay-contract-fixture.json");
        let fixture: serde_json::Value =
            serde_json::from_str(raw).expect("shared overlay contract fixture must be valid JSON");

        assert_eq!(fixture["schemaVersion"], 1);

        // 1. Validate all 5 locale appearances + legacy appearance payload against Rust limits.
        let appearances = fixture["appearances"].as_object().unwrap();
        assert_eq!(appearances.len(), 5);
        for (locale, appearance) in appearances {
            let serialized = appearance.to_string();
            crate::fgaa_android_runtime::validate_overlay_appearance_payload(&serialized)
                .unwrap_or_else(|err| panic!("appearance {locale} rejected: {err}"));
        }
        let legacy_appearance = fixture["legacyAppearance"].to_string();
        crate::fgaa_android_runtime::validate_overlay_appearance_payload(&legacy_appearance)
            .expect("legacy appearance must pass Rust validation");

        // 2. Validate full catalog presets + launchers (7 servers, all launchable modes, SQ overrides).
        let full = &fixture["catalogs"]["full"];
        let presets: Vec<OverlayPreset> =
            serde_json::from_value(full["presets"].clone()).expect("fixture presets deserialize");
        let context: OverlayContext = serde_json::from_value(serde_json::json!({
            "instanceId": full["instanceId"],
            "globals": full["globals"],
            "activeServer": full["activeServer"],
            "launchers": full["launchers"],
        }))
        .expect("fixture context deserializes");
        context.validate().expect("fixture context validates");

        let mut state = Registry::default();
        let rev = state
            .replace_snapshot(presets, Some(context), true)
            .expect("fixture snapshot replaces cleanly");
        let catalog = state.catalog_value();
        assert_eq!(catalog["revision"], rev);
        assert_eq!(catalog["canDetect"], true);
        assert_eq!(catalog["activeServer"], "Jp BFGO");

        // Confirm all 7 servers and all 7 launchable modes appear in fixture launchers.
        let launchers = catalog["launchers"].as_array().unwrap();
        let seen_servers: std::collections::HashSet<&str> = launchers
            .iter()
            .filter_map(|l| l["server"].as_str())
            .collect();
        for server in fixture["servers"].as_array().unwrap() {
            let s = server.as_str().unwrap();
            assert!(
                seen_servers.contains(s),
                "fixture launchers missing server {s}"
            );
        }
        let seen_modes: std::collections::HashSet<&str> = launchers
            .iter()
            .filter_map(|l| l["mode"].as_str())
            .collect();
        for mode in fixture["launchableModes"].as_array().unwrap() {
            let m = mode.as_str().unwrap();
            assert!(seen_modes.contains(m), "fixture launchers missing mode {m}");
        }

        // 3. Validate valid launch with launchId injection and saved template immutability.
        let valid_launch = &fixture["launchCases"]["validOptions"];
        let template_id = valid_launch["templateId"].as_str().unwrap();
        let options = valid_launch["options"].as_object().unwrap();
        let launch_id = valid_launch["launchId"].as_str().unwrap();
        let before_template = state
            .context
            .as_ref()
            .unwrap()
            .launchers
            .iter()
            .find(|l| l.id == template_id)
            .unwrap()
            .pipeline_override
            .clone();
        let launched = state
            .launch(rev, template_id, options, Some(launch_id))
            .expect("valid SQ-allowed En BFGO launch with launchId succeeds");
        let launched_pipeline: serde_json::Value =
            serde_json::from_str(&launched.pipeline_override).unwrap();
        assert_eq!(
            launched_pipeline[0]["FGAA_Battle"]["custom_action_param"]["launchId"],
            launch_id
        );
        assert_eq!(
            launched_pipeline[0]["FGAA_Battle"]["custom_action_param"]["launcher"]["refill_resource"],
            "SQ"
        );
        let after_template = state
            .context
            .as_ref()
            .unwrap()
            .launchers
            .iter()
            .find(|l| l.id == template_id)
            .unwrap()
            .pipeline_override
            .clone();
        assert_eq!(before_template, after_template);

        // 4. Validate every invalid launch option case is rejected with launch_failed.
        for case in fixture["launchCases"]["invalidOptions"].as_array().unwrap() {
            let name = case["name"].as_str().unwrap();
            let tid = case["templateId"].as_str().unwrap();
            let opts = case["options"].as_object().unwrap();
            let err = state
                .launch(rev, tid, opts, Some(launch_id))
                .expect_err(&format!("expected invalid option case {name} to fail"));
            assert_eq!(err.0, "launch_failed", "case {name} wrong error code");
        }

        // 5. Validate valid & invalid launchIds.
        for valid_id in fixture["launchCases"]["validLaunchIds"].as_array().unwrap() {
            let s = valid_id.as_str().unwrap();
            crate::fgaa_overlay_options::validate_launch_id(s)
                .unwrap_or_else(|err| panic!("valid launchId {s:?} failed: {err}"));
        }
        for invalid_id in fixture["launchCases"]["invalidLaunchIds"].as_array().unwrap() {
            let s = invalid_id.as_str().unwrap();
            assert!(
                crate::fgaa_overlay_options::validate_launch_id(s).is_err(),
                "expected invalid launchId {s:?} to fail"
            );
        }

        // 6. Validate legacy preset compatibility.
        let legacy_preset: OverlayPreset =
            serde_json::from_value(fixture["catalogs"]["legacyPreset"].clone())
                .expect("legacy preset deserializes");
        state
            .replace(vec![legacy_preset])
            .expect("legacy preset accepted");

        // 7. Validate every invalid template case is strictly rejected (missing/blank labels, SQ mismatch, bounds).
        for case in fixture["invalidTemplates"].as_array().unwrap() {
            let name = case["name"].as_str().unwrap();
            let tmpl: crate::fgaa_overlay_options::LauncherTemplate =
                serde_json::from_value(case["template"].clone())
                    .unwrap_or_else(|err| panic!("invalid template {name} failed deserialize: {err}"));
            assert!(
                tmpl.validate().is_err(),
                "expected invalid template case {name} to be rejected by LauncherTemplate::validate()"
            );
        }
    }

    #[test]
    fn overlay_launch_reloads_battle_library_from_disk_on_external_edit_and_respects_unsaved_draft() {
        let root = std::env::temp_dir().join(format!(
            "fgaa-overlay-reload-{}-{}",
            std::process::id(),
            std::time::SystemTime::now()
                .duration_since(std::time::UNIX_EPOCH)
                .unwrap()
                .as_nanos()
        ));
        let lib_dir = root.join("data").join("fgaa");
        std::fs::create_dir_all(&lib_dir).unwrap();
        let lib_path = lib_dir.join("battle-library.json");

        let disk_v1 = serde_json::json!({
            "version": 1,
            "entries": [{
                "id": "lb2",
                "data": {
                    "autoskill_name": "LB2 v1",
                    "autoskill_cmd": "idf3x21ac3df3j6",
                    "battle_config_server": "Cn"
                }
            }]
        })
        .to_string();
        std::fs::write(&lib_path, &disk_v1).unwrap();
        let sha_v1 = crate::fgaa_storage::sha256_hex(&disk_v1);

        let make_battle_preset = |cmd: &str| OverlayPreset {
            id: "default/t1".into(),
            label: "Default · LB2".into(),
            subtitle: None,
            mode: Some("Battle".into()),
            server: Some("Cn".into()),
            badges: None,
            instance_id: "default".into(),
            entry: "FGAA_Battle".into(),
            pipeline_override: serde_json::json!([{
                "FGAA_Battle": {
                    "action": "Custom",
                    "custom_action": "FGAA_RUN",
                    "custom_action_param": {
                        "protocol": 1,
                        "mode": "Battle",
                        "server": "Cn",
                        "globals": {},
                        "launcher": { "battle_config": "lb2" },
                        "battleConfig": {
                            "autoskill_name": "LB2",
                            "autoskill_cmd": cmd
                        }
                    }
                }
            }])
            .to_string(),
            selected_task_id: Some("t1".into()),
        };

        // 1. Unsaved local UI draft (`dirty = true`) with unchanged disk keeps UI draft intact.
        let mut unsaved = make_battle_preset("unsaved_ui_cmd");
        let changed =
            refresh_preset_from_disk_if_needed(&mut unsaved, &root, true, Some(&sha_v1)).unwrap();
        assert!(!changed);
        assert!(unsaved.pipeline_override.contains("unsaved_ui_cmd"));

        // 2. External overwrite on disk (v2 with e3) -> reloads even when cached snapshot was v1 (`dirty = false`).
        let disk_v2 = serde_json::json!({
            "version": 1,
            "entries": [{
                "id": "lb2",
                "data": {
                    "autoskill_name": "LB2 v2",
                    "autoskill_cmd": "ide3f3x21ac3df3j6",
                    "battle_config_server": "Cn"
                }
            }]
        })
        .to_string();
        std::fs::write(&lib_path, &disk_v2).unwrap();

        let mut cached_preset = make_battle_preset("idf3x21ac3df3j6");
        let changed =
            refresh_preset_from_disk_if_needed(&mut cached_preset, &root, false, Some(&sha_v1))
                .unwrap();
        assert!(changed);
        let parsed: serde_json::Value =
            serde_json::from_str(&cached_preset.pipeline_override).unwrap();
        assert_eq!(
            parsed[0]["FGAA_Battle"]["custom_action_param"]["battleConfig"]["autoskill_cmd"],
            "ide3f3x21ac3df3j6"
        );

        // 3. Even if dirty was true, an external disk change (sha mismatch) reloads from disk.
        let mut dirty_stale = make_battle_preset("idf3x21ac3df3j6");
        let changed =
            refresh_preset_from_disk_if_needed(&mut dirty_stale, &root, true, Some(&sha_v1))
                .unwrap();
        assert!(changed);
        assert!(dirty_stale.pipeline_override.contains("ide3f3x21ac3df3j6"));

        // 4. Catalog metadata helper refreshes Battle launcher label from updated disk library.
        let mut catalog = serde_json::json!({
            "launchers": [{ "id": "Cn/Battle/lb2", "mode": "Battle", "label": "LB2 v1" }]
        });
        let doc_v2: serde_json::Value = serde_json::from_str(&disk_v2).unwrap();
        apply_disk_battle_metadata_to_catalog(&mut catalog, &doc_v2);
        assert_eq!(catalog["launchers"][0]["label"], "LB2 v2");

        std::fs::remove_dir_all(root).unwrap();
    }
}
