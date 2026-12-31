//! Validated, ephemeral launcher edits. Saved snapshots remain immutable.
use serde::{Deserialize, Serialize};
use serde_json::{Map, Value};

pub(crate) const MAX_LAUNCH_ID_CHARS: usize = 128;

pub(crate) fn validate_launch_id(raw: &str) -> Result<String, String> {
    if raw.chars().any(char::is_control) {
        return Err("Invalid launchId: control characters are not allowed".into());
    }
    let trimmed = raw.trim();
    let count = trimmed.chars().count();
    if count == 0 || count > MAX_LAUNCH_ID_CHARS {
        return Err("Invalid launchId: must be 1..=128 non-whitespace characters".into());
    }
    Ok(trimmed.to_string())
}

#[derive(Clone, Debug, Deserialize, Serialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub(crate) struct LauncherTemplate {
    pub id: String,
    pub label: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub subtitle: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub badges: Option<Vec<String>>,
    pub mode: String,
    pub server: String,
    pub pipeline_override: String,
    pub fields: Vec<Value>,
}

impl LauncherTemplate {
    pub fn entry(&self) -> String {
        format!("FGAA_{}", self.mode)
    }

    fn pipeline(&self) -> Result<Value, String> {
        let value: Value =
            serde_json::from_str(&self.pipeline_override).map_err(|e| e.to_string())?;
        // The frontend uses the same one-node array as the regular task launcher.
        let node = value
            .as_array()
            .filter(|v| v.len() == 1)
            .and_then(|v| v.first())
            .and_then(|v| v.get(self.entry()))
            .and_then(|v| v.get("custom_action_param"))
            .ok_or("Invalid launcher snapshot")?;
        if node["mode"] != self.mode
            || node["server"] != self.server
            || !node["launcher"].is_object()
        {
            return Err("Launcher snapshot identity mismatch".into());
        }
        Ok(value)
    }

    fn hide_sq_in_pipeline(&self, pipeline: &Value) -> bool {
        pipeline[0][self.entry()]["custom_action_param"]["globals"]["hide_sq_in_ap_resources"]
            .as_bool()
            == Some(true)
    }

    pub(crate) fn allows_sq_refill(&self) -> bool {
        self.fields.iter().any(|field| {
            field["key"].as_str() == Some("refill_resource")
                && field["choices"].as_array().is_some_and(|items| {
                    items
                        .iter()
                        .any(|item| item["value"].as_str() == Some("SQ"))
                })
        })
    }

    pub fn validate(&self) -> Result<(), String> {
        if self.id.is_empty()
            || self.id.len() > 240
            || self.label.trim().is_empty()
            || self.label.len() > 1000
            || self.subtitle.as_ref().is_some_and(|s| s.len() > 1000)
            || self.badges.as_ref().is_some_and(|items| {
                items.len() > 8 || items.iter().any(|b| b.trim().is_empty() || b.len() > 160)
            })
            || self.pipeline_override.len() > 2 * 1024 * 1024
            || self.fields.len() > 32
            || !matches!(
                self.mode.as_str(),
                "Battle"
                    | "FP"
                    | "Lottery"
                    | "PresentBox"
                    | "ClaimMailbox"
                    | "CEBomb"
                    | "ServantLevel"
                    | "SupportImageMaker"
            )
            || !matches!(
                self.server.as_str(),
                "Cn" | "Tw" | "Kr" | "En" | "En BFGO" | "Jp" | "Jp BFGO"
            )
        {
            return Err("Invalid launcher template".into());
        }
        let pipeline = self.pipeline()?;
        let hide_sq = self.hide_sq_in_pipeline(&pipeline);
        let launcher = &pipeline[0][self.entry()]["custom_action_param"]["launcher"];
        let mut keys = std::collections::HashSet::new();
        for field in &self.fields {
            if !field.is_object() {
                return Err("Invalid launcher option schema".into());
            }
            let key = field["key"].as_str().ok_or("Missing launcher option key")?;
            if matches!(key, "battle_config" | "navigate_quest" | "launchId")
                || !keys.insert(key)
                || launcher.get(key).is_none()
                || launcher[key] != field["value"]
            {
                return Err("Invalid editable launcher option".into());
            }
            validate_field_metadata(field)?;
            if key == "refill_resource" && hide_sq {
                let choices_have_sq = field["choices"].as_array().is_some_and(|items| {
                    items
                        .iter()
                        .any(|item| item["value"].as_str() == Some("SQ"))
                });
                if choices_have_sq || field["value"].as_str() == Some("SQ") {
                    return Err(
                        "SQ refill choice is forbidden when hide_sq_in_ap_resources is enabled"
                            .into(),
                    );
                }
            }
            validate_value(field, &field["value"])?;
        }
        Ok(())
    }

    #[allow(dead_code)]
    pub fn catalog_entry(&self) -> Value {
        let mut obj = serde_json::json!({
            "id": self.id,
            "label": self.label,
            "mode": self.mode,
            "server": self.server,
            "fields": self.fields,
        });
        if let Some(map) = obj.as_object_mut() {
            if let Some(subtitle) = self
                .subtitle
                .as_deref()
                .map(str::trim)
                .filter(|s| !s.is_empty())
            {
                map.insert("subtitle".into(), Value::String(subtitle.to_string()));
            }
            if let Some(badges) = self.badges.as_ref().filter(|items| !items.is_empty()) {
                map.insert("badges".into(), serde_json::json!(badges));
            }
        }
        obj
    }

    #[allow(dead_code)]
    pub fn with_options(&self, options: &Map<String, Value>) -> Result<String, String> {
        self.with_options_and_launch_id(options, None)
    }

    pub fn with_options_and_launch_id(
        &self,
        options: &Map<String, Value>,
        launch_id: Option<&str>,
    ) -> Result<String, String> {
        let validated_launch_id = match launch_id {
            Some(raw) => Some(validate_launch_id(raw)?),
            None => None,
        };
        let mut pipeline = self.pipeline()?;
        let hide_sq = self.hide_sq_in_pipeline(&pipeline);
        let entry = self.entry();
        for (key, value) in options {
            if key == "launchId" {
                return Err("Unknown or immutable launcher option".into());
            }
            let field = self
                .fields
                .iter()
                .find(|f| f["key"].as_str() == Some(key))
                .ok_or("Unknown or immutable launcher option")?;
            validate_value(field, value)?;
            if key == "refill_resource" && hide_sq && value.as_str() == Some("SQ") {
                return Err(
                    "SQ refill is forbidden when hide_sq_in_ap_resources is enabled".into(),
                );
            }
            pipeline[0][&entry]["custom_action_param"]["launcher"][key] = value.clone();
        }
        if let Some(lid) = validated_launch_id {
            pipeline[0][&entry]["custom_action_param"]["launchId"] = Value::String(lid);
        }
        Ok(pipeline.to_string())
    }
}

fn validate_non_empty_label(value: Option<&str>, error_message: &str) -> Result<(), String> {
    let Some(raw) = value else {
        return Err(error_message.into());
    };
    let trimmed = raw.trim();
    if trimmed.is_empty() || trimmed.len() > 240 {
        return Err(error_message.into());
    }
    Ok(())
}

fn validate_field_metadata(field: &Value) -> Result<(), String> {
    validate_non_empty_label(field["label"].as_str(), "Missing or invalid launcher field label")?;
    match field["kind"].as_str() {
        Some("boolean") => Ok(()),
        Some("number") => match (field["min"].as_i64(), field["max"].as_i64()) {
            (Some(min), Some(max)) if min >= 0 && min <= max && max <= 2_147_483_647 => Ok(()),
            _ => Err("Invalid numeric launcher option bounds".into()),
        },
        Some("choice") => {
            let items = field["choices"]
                .as_array()
                .filter(|arr| !arr.is_empty())
                .ok_or("Launcher choice option must have non-empty choices")?;
            let mut seen = std::collections::HashSet::new();
            for item in items {
                if !item.is_object() {
                    return Err("Invalid launcher choice entry".into());
                }
                let val = item["value"]
                    .as_str()
                    .filter(|s| !s.is_empty() && s.len() <= 80)
                    .ok_or("Missing or invalid launcher choice value")?;
                if !seen.insert(val) {
                    return Err("Duplicate launcher choice value".into());
                }
                validate_non_empty_label(
                    item["label"].as_str(),
                    "Missing or invalid launcher choice label",
                )?;
            }
            Ok(())
        }
        _ => Err("Unsupported launcher option kind".into()),
    }
}

fn validate_value(field: &Value, value: &Value) -> Result<(), String> {
    let valid = match field["kind"].as_str() {
        Some("boolean") => value.is_boolean(),
        Some("number") => match (value.as_i64(), field["min"].as_i64(), field["max"].as_i64()) {
            (Some(n), Some(min), Some(max)) => {
                min <= n && n <= max && min >= 0 && max <= 2_147_483_647
            }
            _ => false,
        },
        Some("choice") => {
            value.is_string()
                && field["choices"]
                    .as_array()
                    .is_some_and(|items| items.iter().any(|item| &item["value"] == value))
        }
        _ => false,
    };
    if valid {
        Ok(())
    } else {
        Err("Invalid launcher option value".into())
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn template() -> LauncherTemplate {
        LauncherTemplate {
            id: "Cn/FP/default".into(),
            label: "FP".into(),
            subtitle: None,
            badges: None,
            mode: "FP".into(),
            server: "Cn".into(),
            pipeline_override: serde_json::json!([{
                "FGAA_FP": {
                    "custom_action_param": {
                        "protocol": 1,
                        "mode": "FP",
                        "server": "Cn",
                        "globals": {},
                        "battleConfig": {},
                        "launcher": { "should_fp_limit": false, "fp_limit": 1 }
                    }
                }
            }])
            .to_string(),
            fields: vec![
                serde_json::json!({
                    "key": "should_fp_limit",
                    "label": "Limit FP summons",
                    "kind": "boolean",
                    "value": false
                }),
                serde_json::json!({
                    "key": "fp_limit",
                    "label": "FP summon limit",
                    "kind": "number",
                    "value": 1,
                    "min": 1,
                    "max": 999
                }),
            ],
        }
    }

    fn battle_template(server: &str, hide_sq: bool, include_sq_choice: bool) -> LauncherTemplate {
        let mut choices = vec![
            serde_json::json!({"value": "none", "label": "None"}),
            serde_json::json!({"value": "Gold", "label": "Gold Apple"}),
        ];
        if include_sq_choice {
            choices.push(serde_json::json!({"value": "SQ", "label": "Saint Quartz"}));
        }
        LauncherTemplate {
            id: format!("{server}/Battle/cfg-1"),
            label: "90++".into(),
            subtitle: None,
            badges: None,
            mode: "Battle".into(),
            server: server.into(),
            pipeline_override: serde_json::json!([{
                "FGAA_Battle": {
                    "custom_action_param": {
                        "protocol": 1,
                        "mode": "Battle",
                        "server": server,
                        "globals": { "hide_sq_in_ap_resources": hide_sq },
                        "battleConfig": {},
                        "launcher": { "refill_resource": "none", "refill_count": 0 }
                    }
                }
            }])
            .to_string(),
            fields: vec![
                serde_json::json!({
                    "key": "refill_resource",
                    "label": "AP Refill Resource",
                    "kind": "choice",
                    "value": "none",
                    "choices": choices
                }),
                serde_json::json!({
                    "key": "refill_count",
                    "label": "Refill Count",
                    "kind": "number",
                    "value": 0,
                    "min": 0,
                    "max": 999
                }),
            ],
        }
    }

    #[test]
    fn edits_are_temporary_and_cannot_replace_pipeline_or_configuration() {
        let template = template();
        template.validate().unwrap();
        let before = template.pipeline_override.clone();
        let options =
            serde_json::from_value(serde_json::json!({"should_fp_limit":true,"fp_limit":5}))
                .unwrap();
        let updated: Value =
            serde_json::from_str(&template.with_options(&options).unwrap()).unwrap();
        assert_eq!(
            updated[0]["FGAA_FP"]["custom_action_param"]["launcher"]["fp_limit"],
            5
        );
        assert!(updated[0]["FGAA_FP"]["custom_action_param"]
            .get("launchId")
            .is_none());
        assert_eq!(template.pipeline_override, before);
        for forbidden in [
            "globals",
            "battleConfig",
            "mode",
            "server",
            "battle_config",
            "navigate_quest",
            "launchId",
        ] {
            let mut options = Map::new();
            options.insert(forbidden.into(), serde_json::json!({}));
            assert!(template.with_options(&options).is_err());
        }
    }

    #[test]
    fn launch_id_validation_and_immutable_injection() {
        let template = template();
        template.validate().unwrap();
        let before = template.pipeline_override.clone();
        let options = Map::new();

        let updated: Value = serde_json::from_str(
            &template
                .with_options_and_launch_id(&options, Some("  ovl-550e8400-e29b-41d4-a716-446655440000  "))
                .unwrap(),
        )
        .unwrap();
        assert_eq!(
            updated[0]["FGAA_FP"]["custom_action_param"]["launchId"],
            "ovl-550e8400-e29b-41d4-a716-446655440000"
        );
        assert_eq!(template.pipeline_override, before);

        // Exactly 128 chars succeeds; 129 fails.
        let max_id = "a".repeat(128);
        assert_eq!(validate_launch_id(&max_id).unwrap(), max_id);
        let too_long = "a".repeat(129);
        assert!(validate_launch_id(&too_long).is_err());

        for bad in ["", "   ", "bad\nid", "bad\tid", "bad\u{0000}id", "bad\u{007f}id"] {
            assert!(validate_launch_id(bad).is_err(), "expected err for {bad:?}");
            assert!(template
                .with_options_and_launch_id(&options, Some(bad))
                .is_err());
        }
    }

    #[test]
    fn sq_choice_policy_enforced_against_resolved_pipeline_globals() {
        // Jp BFGO hides SQ -> choices without SQ passes; choices containing SQ fails.
        let jp_valid = battle_template("Jp BFGO", true, false);
        jp_valid.validate().unwrap();
        assert!(!jp_valid.allows_sq_refill());
        assert!(jp_valid
            .with_options(serde_json::json!({"refill_resource": "SQ"}).as_object().unwrap())
            .is_err());

        let jp_mismatch = battle_template("Jp BFGO", true, true);
        assert!(jp_mismatch.validate().is_err());
        // Belt-and-suspenders: even if someone skips validate(), with_options still blocks SQ.
        assert!(jp_mismatch
            .with_options(serde_json::json!({"refill_resource": "SQ"}).as_object().unwrap())
            .is_err());

        // En BFGO allows SQ -> choices containing SQ passes and SQ option works.
        let en_allowed = battle_template("En BFGO", false, true);
        en_allowed.validate().unwrap();
        assert!(en_allowed.allows_sq_refill());
        let launched: Value = serde_json::from_str(
            &en_allowed
                .with_options_and_launch_id(
                    serde_json::json!({"refill_resource": "SQ", "refill_count": 2})
                        .as_object()
                        .unwrap(),
                    Some("ovl-en-bfgo-1"),
                )
                .unwrap(),
        )
        .unwrap();
        assert_eq!(
            launched[0]["FGAA_Battle"]["custom_action_param"]["launcher"]["refill_resource"],
            "SQ"
        );
        assert_eq!(
            launched[0]["FGAA_Battle"]["custom_action_param"]["launchId"],
            "ovl-en-bfgo-1"
        );
    }

    #[test]
    fn field_and_choice_labels_are_strictly_required() {
        let mut missing_field_label = template();
        missing_field_label.fields[0]
            .as_object_mut()
            .unwrap()
            .remove("label");
        assert!(missing_field_label.validate().is_err());

        let mut blank_field_label = template();
        blank_field_label.fields[0]["label"] = serde_json::json!("   ");
        assert!(blank_field_label.validate().is_err());

        let mut missing_choice_label = battle_template("Cn", false, false);
        missing_choice_label.fields[0]["choices"][1]
            .as_object_mut()
            .unwrap()
            .remove("label");
        assert!(missing_choice_label.validate().is_err());

        let mut blank_choice_label = battle_template("Cn", false, false);
        blank_choice_label.fields[0]["choices"][0]["label"] = serde_json::json!("");
        assert!(blank_choice_label.validate().is_err());

        let mut dup_choice = battle_template("Cn", false, false);
        dup_choice.fields[0]["choices"]
            .as_array_mut()
            .unwrap()
            .push(serde_json::json!({"value": "Gold", "label": "Duplicate"}));
        assert!(dup_choice.validate().is_err());
    }

    #[test]
    fn wrong_types_bounds_and_unknown_fields_are_rejected() {
        let template = template();
        for options in [
            serde_json::json!({"fp_limit": 0}),
            serde_json::json!({"fp_limit": 1000}),
            serde_json::json!({"fp_limit": 1.5}),
            serde_json::json!({"fp_limit": "5"}),
            serde_json::json!({"should_fp_limit": 1}),
            serde_json::json!({"unknown": true}),
        ] {
            assert!(template.with_options(options.as_object().unwrap()).is_err());
        }
        let field = serde_json::json!({
            "kind": "choice",
            "label": "Refill",
            "choices": [
                {"value": "none", "label": "None"},
                {"value": "Gold", "label": "Gold"}
            ]
        });
        assert!(validate_value(&field, &serde_json::json!("Gold")).is_ok());
        assert!(validate_value(&field, &serde_json::json!("SQ")).is_err());
    }

    #[test]
    fn snapshot_identity_and_editable_fields_must_agree() {
        let mut value = template();
        value.server = "Jp".into();
        assert!(value.validate().is_err());
        let mut value = template();
        value.mode = "Detect".into();
        assert!(value.validate().is_err());
        let mut value = template();
        value.fields.push(value.fields[0].clone());
        assert!(value.validate().is_err());
        let mut value = template();
        value.fields[1]["value"] = serde_json::json!(2);
        assert!(value.validate().is_err());
    }

    #[test]
    fn optional_subtitle_and_badges_are_validated_and_serialized_in_catalog_entry() {
        let mut enriched = template();
        enriched.subtitle = Some("Auto-summon Friend Points".into());
        enriched.badges = Some(vec!["Cond. 3T".into(), "Card pick".into()]);
        enriched.validate().unwrap();
        let entry = enriched.catalog_entry();
        assert_eq!(entry["subtitle"], "Auto-summon Friend Points");
        assert_eq!(entry["badges"], serde_json::json!(["Cond. 3T", "Card pick"]));
        assert!(entry.get("pipelineOverride").is_none());

        let bare = template();
        let bare_entry = bare.catalog_entry();
        assert!(bare_entry.get("subtitle").is_none());
        assert!(bare_entry.get("badges").is_none());

        let mut bad_sub = template();
        bad_sub.subtitle = Some("a".repeat(1001));
        assert!(bad_sub.validate().is_err());

        let mut too_many_badges = template();
        too_many_badges.badges = Some(vec!["b".into(); 9]);
        assert!(too_many_badges.validate().is_err());

        let mut blank_badge = template();
        blank_badge.badges = Some(vec!["   ".into()]);
        assert!(blank_badge.validate().is_err());
    }
}
