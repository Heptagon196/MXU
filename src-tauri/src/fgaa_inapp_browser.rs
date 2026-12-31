//! Native top-level in-app browser for external links (such as Mooncell / fgo.wiki).
//!
//! Replaces cross-origin `<iframe>` embedding in native Tauri desktop & Android apps so target
//! sites run in a normal first-party top-level browsing context with proper cookie persistence,
//! while remaining completely isolated from Tauri IPC capabilities (only the `"main"` window has
//! IPC permissions in `capabilities/default.json`).

use url::Url;

#[cfg(desktop)]
const IN_APP_BROWSER_WINDOW_LABEL: &str = "fgaa-inapp-browser";

/// Strictly validates that a URL is a safe `http://` or `https://` web URL.
pub(crate) fn validate_in_app_browser_url(raw: &str) -> Result<Url, String> {
    let trimmed = raw.trim();
    if trimmed.is_empty() {
        return Err("URL cannot be empty".into());
    }
    let parsed = Url::parse(trimmed).map_err(|e| format!("Invalid URL: {e}"))?;
    match parsed.scheme() {
        "http" | "https" => {}
        scheme => return Err(format!("Unsupported URL scheme: {scheme}")),
    }
    if parsed.host_str().is_none() {
        return Err("URL must include a valid host".into());
    }
    Ok(parsed)
}

fn sanitize_window_title(title: Option<&str>, url: &Url) -> String {
    let cleaned = title
        .map(|s| s.replace(['\r', '\n', '\t'], " "))
        .map(|s| s.trim().to_owned())
        .filter(|s| !s.is_empty());
    let base = cleaned.unwrap_or_else(|| url.host_str().unwrap_or("Web").to_owned());
    let truncated: String = base.chars().take(80).collect();
    format!("{truncated} - FGAA")
}

#[cfg(desktop)]
fn browser_profile_dir(app: &tauri::AppHandle) -> std::path::PathBuf {
    use tauri::Manager;
    let base = app
        .path()
        .app_local_data_dir()
        .unwrap_or_else(|_| std::env::temp_dir().join("fgaa"));
    let dir = base.join("inapp-browser-profile");
    let _ = std::fs::create_dir_all(&dir);
    dir
}

#[tauri::command]
pub async fn fgaa_open_in_app_web_viewer(
    app: tauri::AppHandle,
    url: String,
    title: Option<String>,
) -> Result<(), String> {
    let parsed = validate_in_app_browser_url(&url)?;
    let window_title = sanitize_window_title(title.as_deref(), &parsed);

    #[cfg(target_os = "android")]
    {
        let display_title = title
            .as_deref()
            .map(str::trim)
            .filter(|s| !s.is_empty())
            .or_else(|| parsed.host_str());
        let _ = window_title;
        crate::fgaa_android_runtime::open_in_app_web_viewer(&app, parsed.as_str(), display_title)
            .await
    }

    #[cfg(desktop)]
    {
        use tauri::webview::NewWindowResponse;
        use tauri::Manager;

        if let Some(existing) = app.get_webview_window(IN_APP_BROWSER_WINDOW_LABEL) {
            let _ = existing.set_title(&window_title);
            existing
                .navigate(parsed)
                .map_err(|e| format!("Failed to navigate in-app browser window: {e}"))?;
            let _ = existing.unminimize();
            let _ = existing.show();
            let _ = existing.set_focus();
            return Ok(());
        }

        let profile_dir = browser_profile_dir(&app);
        let app_for_popup = app.clone();

        let builder = tauri::WebviewWindowBuilder::new(
            &app,
            IN_APP_BROWSER_WINDOW_LABEL,
            tauri::WebviewUrl::External(parsed),
        )
        .title(&window_title)
        .inner_size(1160.0, 800.0)
        .min_inner_size(480.0, 420.0)
        .center()
        .resizable(true)
        .decorations(true)
        .visible(true)
        .focused(true)
        .data_directory(profile_dir)
        .on_navigation(|nav_url| matches!(nav_url.scheme(), "http" | "https" | "about"))
        .on_new_window(move |popup_url, _features| {
            if matches!(popup_url.scheme(), "http" | "https") {
                if let Some(win) = app_for_popup.get_webview_window(IN_APP_BROWSER_WINDOW_LABEL) {
                    let _ = win.navigate(popup_url);
                    let _ = win.set_focus();
                }
            }
            NewWindowResponse::Deny
        });

        builder
            .build()
            .map_err(|e| format!("Failed to open native in-app browser window: {e}"))?;

        Ok(())
    }

    #[cfg(not(any(desktop, target_os = "android")))]
    {
        let _ = (app, window_title, parsed);
        Err("Native in-app browser is not supported on this platform".into())
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn allows_valid_http_and_https_urls() {
        let u1 = validate_in_app_browser_url("https://fgo.wiki/w/%E9%A6%96%E9%A1%B5").unwrap();
        assert_eq!(u1.host_str(), Some("fgo.wiki"));
        let u2 = validate_in_app_browser_url("  http://example.com/path?a=1  ").unwrap();
        assert_eq!(u2.scheme(), "http");
    }

    #[test]
    fn rejects_non_http_and_malformed_urls() {
        for bad in [
            "",
            "   ",
            "javascript:alert(1)",
            "file:///C:/Windows/win.ini",
            "data:text/html,<h1>x</h1>",
            "tauri://localhost/index.html",
            "fgaa://page/battle",
            "not a url",
        ] {
            assert!(
                validate_in_app_browser_url(bad).is_err(),
                "expected rejection for {bad}"
            );
        }
    }

    #[test]
    fn sanitizes_window_title_cleanly() {
        let url = Url::parse("https://fgo.wiki/w/Test").unwrap();
        assert_eq!(
            sanitize_window_title(Some("  花神节\n攻略  "), &url),
            "花神节 攻略 - FGAA"
        );
        assert_eq!(sanitize_window_title(None, &url), "fgo.wiki - FGAA");
    }
}
