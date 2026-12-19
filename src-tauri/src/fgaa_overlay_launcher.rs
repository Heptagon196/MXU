//! In-memory launch snapshots published from the same stores used by the task list.
//! Android selects an opaque ID and revision; current-page edits are limited to declared launcher fields.
use serde::{Deserialize, Serialize};
use std::sync::{Mutex, OnceLock};

#[derive(Clone, Debug, Deserialize, Serialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub(crate) struct OverlayPreset {
    pub id: String,
    pub label: String,
    pub instance_id: String,
    pub entry: String,
    pub pipeline_override: String,
    pub selected_task_id: Option<String>,
}

#[derive(Default)]
struct Registry { revision: u64, presets: Vec<OverlayPreset>, context: Option<OverlayContext> }

#[derive(Clone, Debug, Deserialize, Serialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub(crate) struct OverlayContext {
    instance_id: String,
    globals: serde_json::Value,
    #[serde(default)]
    launchers: Vec<crate::fgaa_overlay_options::LauncherTemplate>,
}

impl OverlayContext {
    fn validate(&self) -> Result<(), String> {
        if self.instance_id.is_empty() || self.instance_id.len() > 80 || !self.globals.is_object()
            || self.globals.to_string().len() > 65536 {
            return Err("Invalid overlay detection context".into());
        }
        if self.launchers.len() > 1000 { return Err("Too many launcher templates".into()); }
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
    fn detection(&self, server: &str) -> Result<OverlayPreset, String> {
        if !matches!(server, "En" | "En BFGO" | "Jp" | "Jp BFGO" | "Cn" | "Tw" | "Kr") {
            return Err("Unknown FGA server".into());
        }
        // No battle data or launcher options are accepted by the read-only path.
        Ok(OverlayPreset {
            id: "overlay-detect".into(), label: "Detect".into(), instance_id: self.instance_id.clone(),
            entry: "FGAA_Detect".into(), selected_task_id: None,
            pipeline_override: serde_json::json!({"FGAA_Detect":{"custom_action_param":{
                "protocol":1,"taskId":"overlay-detect","mode":"Detect","server":server,
                "globals":self.globals,"launcher":{},"battleConfig":{}
            }}}).to_string(),
        })
    }
}

impl Registry {
    fn replace(&mut self, presets: Vec<OverlayPreset>) -> Result<u64, String> {
        if presets.len() > 200 { return Err("Too many overlay presets".into()); }
        let mut ids = std::collections::HashSet::new();
        let mut bytes = 0usize;
        for p in &presets {
            if p.id.is_empty() || p.id.len() > 240 || !ids.insert(&p.id)
                || p.label.trim().is_empty() || p.label.len() > 1000
                || p.instance_id.is_empty() || p.instance_id.len() > 80
                || p.selected_task_id.as_ref().is_some_and(|id| id.is_empty() || id.len() > 80) {
                return Err("Invalid overlay preset identity".into());
            }
            if !matches!(p.entry.as_str(), "FGAA_StartGame" | "FGAA_Battle" | "FGAA_FP" |
                "FGAA_Lottery" | "FGAA_PresentBox" | "FGAA_CEBomb" | "FGAA_ServantLevel" |
                "FGAA_SupportImageMaker" | "FGAA_Navigate") {
                return Err("Unsupported overlay task".into());
            }
            bytes = bytes.saturating_add(p.pipeline_override.len());
            if p.pipeline_override.len() > 2 * 1024 * 1024 || bytes > 16 * 1024 * 1024 {
                return Err("Overlay snapshots are too large".into());
            }
            let value: serde_json::Value = serde_json::from_str(&p.pipeline_override).map_err(|e| e.to_string())?;
            if !value.is_array() && !value.is_object() { return Err("Invalid overlay pipeline".into()); }
        }
        self.revision = self.revision.checked_add(1).ok_or("Overlay revision exhausted")?;
        self.presets = presets;
        Ok(self.revision)
    }

    fn select(&self, revision: u64, id: &str) -> Result<OverlayPreset, String> {
        if revision != self.revision { return Err("Overlay configuration changed; reopen the launcher".into()); }
        self.presets.iter().find(|p| p.id == id).cloned().ok_or("Overlay preset is unavailable".into())
    }
    fn detection(&self, revision: u64, server: &str) -> Result<OverlayPreset, String> {
        if revision != self.revision { return Err("Overlay configuration changed".into()); }
        self.context.as_ref().ok_or("Overlay connection is unavailable")?.detection(server)
    }
    fn launch(&self, revision: u64, id: &str, options: &serde_json::Map<String, serde_json::Value>) -> Result<OverlayPreset, String> {
        if revision != self.revision { return Err("Overlay configuration changed".into()); }
        let context = self.context.as_ref().ok_or("Overlay connection is unavailable")?;
        let template = context.launchers.iter().find(|t| t.id == id).ok_or("Launcher configuration is unavailable")?;
        Ok(OverlayPreset { id: template.id.clone(), label: template.label.clone(), instance_id: context.instance_id.clone(),
            entry: template.entry(), pipeline_override: template.with_options(options)?, selected_task_id: None })
    }
}

fn registry() -> &'static Mutex<Registry> {
    static REGISTRY: OnceLock<Mutex<Registry>> = OnceLock::new();
    REGISTRY.get_or_init(|| Mutex::new(Registry::default()))
}

#[tauri::command]
pub(crate) fn fgaa_set_overlay_presets(app: tauri::AppHandle, presets: Vec<OverlayPreset>, context: Option<OverlayContext>) -> Result<u64, String> {
    #[cfg(target_os = "android")]
    crate::fgaa_android_host::attach_app(&app);
    let _ = app;
    if let Some(context) = &context { context.validate()?; }
    let mut state = registry().lock().map_err(|e| e.to_string())?;
    let revision = state.replace(presets)?;
    state.context = context;
    Ok(revision)
}

#[cfg(target_os = "android")]
pub(crate) fn catalog() -> Result<String, String> {
    let state = registry().lock().map_err(|e| e.to_string())?;
    let launchers = state.context.as_ref().map(|c| c.launchers.iter().map(|t|
        serde_json::json!({"id":t.id,"label":t.label,"mode":t.mode,"server":t.server,"fields":t.fields})).collect::<Vec<_>>()).unwrap_or_default();
    Ok(serde_json::json!({"revision":state.revision,"canDetect":state.context.is_some(),"launchers":launchers,"presets":state.presets.iter().map(|p|
        serde_json::json!({"id":p.id,"label":p.label})).collect::<Vec<_>>()}).to_string())
}

#[cfg(target_os = "android")]
pub(crate) fn select(revision: u64, id: &str) -> Result<OverlayPreset, String> {
    registry().lock().map_err(|e| e.to_string())?.select(revision, id)
}

#[cfg(target_os = "android")]
pub(crate) fn detection(revision: u64, server: &str) -> Result<OverlayPreset, String> {
    registry().lock().map_err(|e| e.to_string())?.detection(revision, server)
}

#[cfg(target_os = "android")]
pub(crate) fn launch(revision: u64, id: &str, options: &str) -> Result<OverlayPreset, String> {
    if options.len() > 65536 { return Err("Launcher options are too large".into()); }
    let options = serde_json::from_str(options).map_err(|e| e.to_string())?;
    registry().lock().map_err(|e| e.to_string())?.launch(revision, id, &options)
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test] fn detection_is_read_only_and_bound_to_current_connection_revision() {
        let mut state = Registry::default();
        let revision = state.replace(vec![]).unwrap();
        assert!(state.detection(revision, "Cn").is_err());
        state.context = Some(OverlayContext { instance_id: "home".into(), globals: serde_json::json!({"record_screen":true}), launchers:vec![] });
        let detection = state.detection(revision, "Cn").unwrap();
        assert_eq!(detection.entry, "FGAA_Detect");
        assert_eq!(detection.instance_id, "home");
        assert_eq!(detection.selected_task_id, None);
        let pipeline: serde_json::Value = serde_json::from_str(&detection.pipeline_override).unwrap();
        let parameter = &pipeline["FGAA_Detect"]["custom_action_param"];
        assert_eq!(parameter["mode"], "Detect");
        assert_eq!(parameter["server"], "Cn");
        assert_eq!(parameter["launcher"], serde_json::json!({}));
        assert_eq!(parameter["battleConfig"], serde_json::json!({}));
        assert!(state.detection(revision, "unknown").is_err());
        state.replace(vec![]).unwrap();
        assert!(state.detection(revision, "Cn").is_err());
    }
    #[test] fn detection_context_rejects_invalid_identity_and_non_object_settings() {
        for context in [
            OverlayContext { instance_id:"".into(), globals:serde_json::json!({}), launchers:vec![] },
            OverlayContext { instance_id:"home".into(), globals:serde_json::json!([]), launchers:vec![] },
            OverlayContext { instance_id:"home".into(), globals:serde_json::json!({"large":"a".repeat(65536)}), launchers:vec![] },
        ] { assert!(context.validate().is_err()); }
    }
    fn preset() -> OverlayPreset { OverlayPreset { id:"instance/task".into(), label:"Task".into(),
        instance_id:"instance".into(), entry:"FGAA_Battle".into(), pipeline_override:"[]".into(), selected_task_id:Some("task".into()) } }
    #[test] fn old_or_deleted_selection_never_runs_a_new_snapshot() {
        let mut state = Registry::default();
        let first = state.replace(vec![preset()]).unwrap();
        assert_eq!(state.select(first,"instance/task").unwrap().entry,"FGAA_Battle");
        state.replace(vec![]).unwrap();
        assert!(state.select(first,"instance/task").is_err());
        assert!(state.select(state.revision,"instance/task").is_err());
    }
    #[test] fn invalid_publication_preserves_last_valid_revision() {
        let mut state = Registry::default();
        let revision = state.replace(vec![preset()]).unwrap();
        assert!(state.replace(vec![preset(),preset()]).is_err());
        let mut invalid=preset(); invalid.pipeline_override="null".into();
        assert!(state.replace(vec![invalid]).is_err());
        assert_eq!(state.select(revision,"instance/task").unwrap().label,"Task");
    }
    #[test] fn foreign_configuration_uses_shared_connection_without_borrowing_its_row() {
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
}
