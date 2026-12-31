//! Downloadable zero-dependency Python 3 single-file CLI (`fgaa-cli.py`) embedded at compile time.
//!
//! Security guarantees:
//! - Served ONLY behind authenticated Agent Console routes (`/agent/cli/fgaa-cli.py` and
//!   `/agent/s/:token/cli/fgaa-cli.py`).
//! - Injects ONLY the validated server origin (`http://<host>`) via `serde_json::to_string` so no
//!   code/string injection is possible, and NEVER embeds any plaintext session token into the script.

pub const CLI_FILENAME: &str = "fgaa-cli.py";
const CLI_TEMPLATE: &str = include_str!("fgaa-cli.py");
const BASE_URL_PLACEHOLDER: &str = "\"__FGAA_DEFAULT_BASE_URL__\"";
const FALLBACK_BASE_URL: &str = "http://127.0.0.1:12702";

/// Normalizes an optional server origin (`http://host:port`) for safe embedding into `fgaa-cli.py`.
/// Strips any path/query/userinfo/fragments so tokens or untrusted suffixes can never be embedded.
pub fn sanitize_origin_base_url(raw: Option<&str>) -> String {
    let Some(trimmed) = raw.map(str::trim).filter(|s| !s.is_empty()) else {
        return FALLBACK_BASE_URL.to_string();
    };
    let candidate = if trimmed.contains("://") {
        trimmed.to_string()
    } else {
        format!("http://{trimmed}")
    };
    let Ok(parsed) = url::Url::parse(&candidate) else {
        return FALLBACK_BASE_URL.to_string();
    };
    let scheme = parsed.scheme();
    if scheme != "http" && scheme != "https" {
        return FALLBACK_BASE_URL.to_string();
    }
    let Some(host) = parsed.host_str() else {
        return FALLBACK_BASE_URL.to_string();
    };
    match parsed.port() {
        Some(port) => format!("{scheme}://{host}:{port}"),
        None => format!("{scheme}://{host}"),
    }
}

/// Renders the downloadable single-file `fgaa-cli.py` with `DEFAULT_BASE_URL` pre-filled to the
/// validated server origin (never containing any token).
pub fn render_cli_script(origin_base_url: Option<&str>) -> String {
    let clean_origin = sanitize_origin_base_url(origin_base_url);
    let escaped_literal =
        serde_json::to_string(&clean_origin).unwrap_or_else(|_| format!("\"{FALLBACK_BASE_URL}\""));
    CLI_TEMPLATE.replacen(BASE_URL_PLACEHOLDER, &escaped_literal, 1)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn template_contains_placeholder_and_renders_clean_origin() {
        assert!(CLI_TEMPLATE.contains(BASE_URL_PLACEHOLDER));
        let rendered = render_cli_script(Some("http://192.168.1.42:12702"));
        assert!(rendered.starts_with("#!/usr/bin/env python3\n"));
        assert!(rendered.contains("DEFAULT_BASE_URL = \"http://192.168.1.42:12702\""));
        assert!(!rendered.contains(BASE_URL_PLACEHOLDER));
    }

    #[test]
    fn sanitize_strips_paths_queries_and_tokens() {
        assert_eq!(
            sanitize_origin_base_url(Some("http://192.168.1.10:12702/agent/s/secret-tok?token=abc")),
            "http://192.168.1.10:12702"
        );
        assert_eq!(
            sanitize_origin_base_url(Some("192.168.1.10:12702")),
            "http://192.168.1.10:12702"
        );
        assert_eq!(
            sanitize_origin_base_url(Some("javascript:alert(1)")),
            FALLBACK_BASE_URL
        );
        assert_eq!(sanitize_origin_base_url(None), FALLBACK_BASE_URL);
    }
}
