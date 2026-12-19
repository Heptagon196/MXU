//! Validated, ephemeral launcher edits. Saved snapshots remain immutable.
use serde::{Deserialize, Serialize};
use serde_json::{Value, Map};

#[derive(Clone, Debug, Deserialize, Serialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub(crate) struct LauncherTemplate {
    pub id: String,
    pub label: String,
    pub mode: String,
    pub server: String,
    pub pipeline_override: String,
    pub fields: Vec<Value>,
}

impl LauncherTemplate {
    pub fn entry(&self) -> String { format!("FGAA_{}", self.mode) }
    fn pipeline(&self) -> Result<Value, String> {
        let value: Value = serde_json::from_str(&self.pipeline_override).map_err(|e| e.to_string())?;
        // The frontend uses the same one-node array as the regular task launcher.
        let node = value.as_array().filter(|v| v.len() == 1).and_then(|v| v.first())
            .and_then(|v| v.get(self.entry())).and_then(|v| v.get("custom_action_param"))
            .ok_or("Invalid launcher snapshot")?;
        if node["mode"] != self.mode || node["server"] != self.server || !node["launcher"].is_object() {
            return Err("Launcher snapshot identity mismatch".into());
        }
        Ok(value)
    }
    pub fn validate(&self) -> Result<(), String> {
        if self.id.is_empty() || self.id.len() > 240 || self.label.is_empty() || self.label.len() > 1000
            || self.pipeline_override.len() > 2 * 1024 * 1024 || self.fields.len() > 32
            || !matches!(self.mode.as_str(), "Battle" | "FP" | "Lottery" | "PresentBox" | "CEBomb" | "ServantLevel" | "SupportImageMaker")
            || !matches!(self.server.as_str(), "Cn" | "Tw" | "Kr" | "En" | "En BFGO" | "Jp" | "Jp BFGO") {
            return Err("Invalid launcher template".into());
        }
        let pipeline = self.pipeline()?;
        let launcher = &pipeline[0][self.entry()]["custom_action_param"]["launcher"];
        let mut keys = std::collections::HashSet::new();
        for field in &self.fields {
            let key = field["key"].as_str().ok_or("Missing launcher option key")?;
            if matches!(key, "battle_config" | "navigate_quest") || !keys.insert(key)
                || launcher.get(key).is_none() || launcher[key] != field["value"] {
                return Err("Invalid editable launcher option".into());
            }
            validate_value(field, &field["value"])?;
        }
        Ok(())
    }
    pub fn with_options(&self, options: &Map<String, Value>) -> Result<String, String> {
        let mut pipeline = self.pipeline()?;
        for (key, value) in options {
            let field = self.fields.iter().find(|f| f["key"].as_str() == Some(key))
                .ok_or("Unknown or immutable launcher option")?;
            validate_value(field, value)?;
            pipeline[0][self.entry()]["custom_action_param"]["launcher"][key] = value.clone();
        }
        Ok(pipeline.to_string())
    }
}

fn validate_value(field: &Value, value: &Value) -> Result<(), String> {
    let valid = match field["kind"].as_str() {
        Some("boolean") => value.is_boolean(),
        Some("number") => match (value.as_i64(), field["min"].as_i64(), field["max"].as_i64()) {
            (Some(n), Some(min), Some(max)) => min <= n && n <= max && min >= 0 && max <= 2147483647,
            _ => false,
        },
        Some("choice") => value.is_string() && field["choices"].as_array()
            .is_some_and(|items| items.iter().any(|item| &item["value"] == value)),
        _ => false,
    };
    if valid { Ok(()) } else { Err("Invalid launcher option value".into()) }
}

#[cfg(test)]
mod tests {
    use super::*;
    fn template() -> LauncherTemplate {
        LauncherTemplate { id:"Cn/FP/default".into(), label:"FP".into(), mode:"FP".into(), server:"Cn".into(),
            pipeline_override: serde_json::json!([{"FGAA_FP":{"custom_action_param":{
                "protocol":1,"mode":"FP","server":"Cn","globals":{},"battleConfig":{},
                "launcher":{"should_fp_limit":false,"fp_limit":1}
            }}}]).to_string(), fields:vec![
                serde_json::json!({"key":"should_fp_limit","kind":"boolean","value":false}),
                serde_json::json!({"key":"fp_limit","kind":"number","value":1,"min":1,"max":999})
            ] }
    }
    #[test] fn edits_are_temporary_and_cannot_replace_pipeline_or_configuration() {
        let template = template();
        template.validate().unwrap();
        let before = template.pipeline_override.clone();
        let options = serde_json::from_value(serde_json::json!({"should_fp_limit":true,"fp_limit":5})).unwrap();
        let updated:Value = serde_json::from_str(&template.with_options(&options).unwrap()).unwrap();
        assert_eq!(updated[0]["FGAA_FP"]["custom_action_param"]["launcher"]["fp_limit"], 5);
        assert_eq!(template.pipeline_override, before);
        for forbidden in ["globals", "battleConfig", "mode", "server", "battle_config", "navigate_quest"] {
            let mut options = Map::new(); options.insert(forbidden.into(), serde_json::json!({}));
            assert!(template.with_options(&options).is_err());
        }
    }
    #[test] fn wrong_types_bounds_and_unknown_fields_are_rejected() {
        let template = template();
        for options in [serde_json::json!({"fp_limit":0}), serde_json::json!({"fp_limit":1000}),
            serde_json::json!({"fp_limit":1.5}), serde_json::json!({"fp_limit":"5"}),
            serde_json::json!({"should_fp_limit":1}), serde_json::json!({"unknown":true})] {
            assert!(template.with_options(options.as_object().unwrap()).is_err());
        }
        let field = serde_json::json!({"kind":"choice","choices":[{"value":"none"},{"value":"Gold"}]});
        assert!(validate_value(&field, &serde_json::json!("Gold")).is_ok());
        assert!(validate_value(&field, &serde_json::json!("SQ")).is_err());
    }
    #[test] fn snapshot_identity_and_editable_fields_must_agree() {
        let mut value = template(); value.server = "Jp".into(); assert!(value.validate().is_err());
        let mut value = template(); value.mode = "Detect".into(); assert!(value.validate().is_err());
        let mut value = template(); value.fields.push(value.fields[0].clone()); assert!(value.validate().is_err());
        let mut value = template(); value.fields[1]["value"] = serde_json::json!(2); assert!(value.validate().is_err());
    }
}
