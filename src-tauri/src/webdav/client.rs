//! WebDAV HTTP client & server capability prober.
//!
//! Security & correctness:
//! - Enforces HTTPS (`https://`) in production; allows `http://127.0.0.1` / `http://localhost`
//!   only in `#[cfg(test)]` for local mock WebDAV server tests.
//! - Parses `PROPFIND` multistatus XML via `quick-xml`.
//! - Probes read, write, `MKCOL`, strong ETag, `If-Match` (both reject-on-mismatch and
//!   accept-on-match), `If-None-Match: *` (create + reject-on-existing), and temporary file cleanup.
//! - Always redacts credentials from error messages.

use crate::webdav::secrets::{redact_secrets_from_text, ZeroizingSecret};
use crate::webdav::{
    normalize_remote_dir, validate_stable_id, WebDavConnectionTestResult, WebDavManifest,
    WebDavSpaceSummary,
};
use quick_xml::events::Event;
use quick_xml::Reader;
use reqwest::header::{HeaderMap, HeaderValue, CONTENT_TYPE, ETAG, IF_MATCH, IF_NONE_MATCH};
use reqwest::{Method, StatusCode};
use std::time::Duration;
use url::Url;

const DEFAULT_TIMEOUT_SECS: u64 = 30;
const PROBE_TIMEOUT_SECS: u64 = 20;

#[derive(Debug, Clone)]
pub enum PutCondition {
    Unconditional,
    IfNoneMatchStar,
    IfMatch(String),
}

#[derive(Debug, Clone)]
pub enum PutOutcome {
    CreatedOrUpdated {
        status: u16,
        etag: Option<String>,
    },
    PreconditionFailed {
        status: u16,
    },
}

#[derive(Debug, Clone)]
pub struct GetOutcome {
    pub found: bool,
    pub status: u16,
    pub etag: Option<String>,
    pub body: Vec<u8>,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct DavResourceEntry {
    pub href: String,
    pub name: String,
    pub is_collection: bool,
    pub etag: Option<String>,
    pub content_length: Option<u64>,
}

/// Validates a WebDAV server URL.
/// Enforces `https://` in production; permits loopback `http://127.0.0.1` / `localhost` in tests.
pub fn validate_webdav_base_url(raw: &str) -> Result<String, String> {
    let trimmed = raw.trim().trim_end_matches('/');
    if trimmed.is_empty() {
        return Err("WEBDAV_INVALID_URL: WebDAV server URL cannot be empty".into());
    }
    let parsed = Url::parse(trimmed)
        .map_err(|_| "WEBDAV_INVALID_URL: Malformed WebDAV server URL".to_string())?;
    let scheme = parsed.scheme();
    let host = parsed.host_str().unwrap_or_default();
    if host.is_empty() {
        return Err("WEBDAV_INVALID_URL: Missing host in WebDAV URL".into());
    }
    if !parsed.username().is_empty() || parsed.password().is_some() {
        return Err(
            "WEBDAV_INVALID_URL: Do not embed username or password directly inside the URL".into(),
        );
    }

    #[cfg(test)]
    let allow_http_loopback =
        scheme == "http" && (host == "127.0.0.1" || host == "localhost" || host == "::1");
    #[cfg(not(test))]
    let allow_http_loopback = false;

    if scheme != "https" && !allow_http_loopback {
        return Err("WEBDAV_HTTPS_REQUIRED: WebDAV sync only allows https:// endpoints".into());
    }
    Ok(trimmed.to_string())
}

/// RFC 9110 strong ETag check: non-empty and must not carry the weak `W/` prefix.
pub fn is_strong_etag(etag: &str) -> bool {
    let trimmed = etag.trim();
    if trimmed.is_empty() {
        return false;
    }
    if trimmed.starts_with("W/") || trimmed.starts_with("w/") {
        return false;
    }
    true
}

pub fn normalize_etag(raw: &str) -> String {
    raw.trim().to_string()
}

pub struct WebDavClient {
    http: reqwest::Client,
    base_url: String,
    remote_dir: String,
    username: String,
    password: Option<ZeroizingSecret>,
}

impl WebDavClient {
    pub fn new(
        base_url: &str,
        remote_dir: &str,
        username: &str,
        password: Option<&str>,
    ) -> Result<Self, String> {
        let normalized_url = validate_webdav_base_url(base_url)?;
        let normalized_dir = normalize_remote_dir(remote_dir)?;
        #[allow(unused_mut)]
        let mut builder = reqwest::Client::builder()
            .timeout(Duration::from_secs(DEFAULT_TIMEOUT_SECS))
            .connect_timeout(Duration::from_secs(12))
            .redirect(reqwest::redirect::Policy::limited(5));
        #[cfg(test)]
        {
            if let Ok(parsed) = Url::parse(&normalized_url) {
                if matches!(parsed.host_str(), Some("127.0.0.1" | "localhost" | "::1")) {
                    builder = builder.no_proxy();
                }
            }
        }
        let http = builder
            .build()
            .map_err(|e| format!("WEBDAV_CLIENT_INIT_ERROR: {e}"))?;

        Ok(Self {
            http,
            base_url: normalized_url,
            remote_dir: normalized_dir,
            username: username.trim().to_string(),
            password: password
                .map(|s| s.trim())
                .filter(|s| !s.is_empty())
                .map(|s| ZeroizingSecret::new(s.to_string())),
        })
    }

    fn password_ref(&self) -> Option<&str> {
        self.password.as_ref().map(ZeroizingSecret::as_str)
    }

    fn safe_error(&self, raw: &str) -> String {
        redact_secrets_from_text(raw, &[self.password_ref()])
    }

    /// Joins `<base_url>/<remote_dir>/<rel_path>` with RFC 3986 path segment encoding.
    pub fn url_for(&self, rel_path: &str, trailing_slash: bool) -> String {
        let mut segments: Vec<String> = Vec::new();
        if !self.remote_dir.is_empty() {
            for seg in self.remote_dir.split('/').filter(|s| !s.is_empty()) {
                segments.push(urlencoding::encode(seg).into_owned());
            }
        }
        for seg in rel_path.split('/').filter(|s| !s.is_empty()) {
            segments.push(urlencoding::encode(seg).into_owned());
        }
        let mut full = self.base_url.trim_end_matches('/').to_string();
        if !segments.is_empty() {
            full.push('/');
            full.push_str(&segments.join("/"));
        }
        if trailing_slash && !full.ends_with('/') {
            full.push('/');
        }
        full
    }

    fn apply_auth(&self, builder: reqwest::RequestBuilder) -> reqwest::RequestBuilder {
        if !self.username.is_empty() || self.password.is_some() {
            builder.basic_auth(&self.username, self.password_ref())
        } else {
            builder
        }
    }

    pub async fn mkcol(&self, rel_dir: &str) -> Result<u16, String> {
        let method = Method::from_bytes(b"MKCOL").unwrap();
        let url = self.url_for(rel_dir, true);
        let resp = self
            .apply_auth(self.http.request(method, &url))
            .send()
            .await
            .map_err(|e| self.safe_error(&format!("WEBDAV_NETWORK_ERROR: MKCOL failed: {e}")))?;
        let status = resp.status();
        if status == StatusCode::CREATED
            || status == StatusCode::OK
            || status == StatusCode::NO_CONTENT
            || status == StatusCode::METHOD_NOT_ALLOWED
            || status == StatusCode::MOVED_PERMANENTLY
        {
            Ok(status.as_u16())
        } else if status == StatusCode::UNAUTHORIZED || status == StatusCode::FORBIDDEN {
            Err(format!("WEBDAV_AUTH_ERROR: HTTP {} on MKCOL", status.as_u16()))
        } else {
            Err(format!(
                "WEBDAV_MKCOL_ERROR: HTTP {} creating collection {}",
                status.as_u16(),
                rel_dir
            ))
        }
    }

    /// Recursively ensures `<remote_dir>` and each prefix of `rel_dir` exists.
    pub async fn ensure_collection_chain(&self, rel_dir: &str) -> Result<(), String> {
        // Ensure remote_dir itself (each segment if nested)
        if !self.remote_dir.is_empty() {
            let mut acc = Vec::new();
            for seg in self.remote_dir.split('/').filter(|s| !s.is_empty()) {
                acc.push(urlencoding::encode(seg).into_owned());
                let url = format!("{}/{}/", self.base_url.trim_end_matches('/'), acc.join("/"));
                let method = Method::from_bytes(b"MKCOL").unwrap();
                let resp = self
                    .apply_auth(self.http.request(method, &url))
                    .send()
                    .await
                    .map_err(|e| {
                        self.safe_error(&format!("WEBDAV_NETWORK_ERROR: MKCOL root failed: {e}"))
                    })?;
                let status = resp.status();
                if status == StatusCode::UNAUTHORIZED || status == StatusCode::FORBIDDEN {
                    return Err(format!("WEBDAV_AUTH_ERROR: HTTP {}", status.as_u16()));
                }
                if !(status.is_success()
                    || status == StatusCode::METHOD_NOT_ALLOWED
                    || status == StatusCode::MOVED_PERMANENTLY
                    || status == StatusCode::CONFLICT)
                {
                    return Err(format!(
                        "WEBDAV_MKCOL_ERROR: HTTP {} creating remoteDir segment",
                        status.as_u16()
                    ));
                }
            }
        }

        let mut prefix = String::new();
        for seg in rel_dir.split('/').filter(|s| !s.is_empty()) {
            if !prefix.is_empty() {
                prefix.push('/');
            }
            prefix.push_str(seg);
            self.mkcol(&prefix).await?;
        }
        Ok(())
    }

    pub async fn propfind(
        &self,
        rel_path: &str,
        depth: &str,
    ) -> Result<Option<Vec<DavResourceEntry>>, String> {
        let method = Method::from_bytes(b"PROPFIND").unwrap();
        let url = self.url_for(rel_path, true);
        let body = r#"<?xml version="1.0" encoding="utf-8"?>
<d:propfind xmlns:d="DAV:">
  <d:prop>
    <d:resourcetype/>
    <d:getetag/>
    <d:getcontentlength/>
  </d:prop>
</d:propfind>"#;
        let resp = self
            .apply_auth(
                self.http
                    .request(method, &url)
                    .header("Depth", depth)
                    .header(CONTENT_TYPE, "application/xml; charset=utf-8")
                    .body(body),
            )
            .send()
            .await
            .map_err(|e| self.safe_error(&format!("WEBDAV_NETWORK_ERROR: PROPFIND failed: {e}")))?;

        let status = resp.status();
        if status == StatusCode::NOT_FOUND {
            return Ok(None);
        }
        if status == StatusCode::UNAUTHORIZED || status == StatusCode::FORBIDDEN {
            return Err(format!(
                "WEBDAV_AUTH_ERROR: HTTP {} on PROPFIND",
                status.as_u16()
            ));
        }
        if status != StatusCode::MULTI_STATUS && !status.is_success() {
            return Err(format!(
                "WEBDAV_PROPFIND_ERROR: HTTP {} on PROPFIND",
                status.as_u16()
            ));
        }

        let xml = resp
            .text()
            .await
            .map_err(|e| self.safe_error(&format!("WEBDAV_NETWORK_ERROR: {e}")))?;
        let entries = parse_propfind_xml(&xml)?;
        Ok(Some(entries))
    }

    pub async fn get(&self, rel_path: &str) -> Result<GetOutcome, String> {
        let url = self.url_for(rel_path, false);
        let resp = self
            .apply_auth(self.http.get(&url))
            .send()
            .await
            .map_err(|e| self.safe_error(&format!("WEBDAV_NETWORK_ERROR: GET failed: {e}")))?;
        let status = resp.status();
        if status == StatusCode::NOT_FOUND {
            return Ok(GetOutcome {
                found: false,
                status: status.as_u16(),
                etag: None,
                body: Vec::new(),
            });
        }
        if status == StatusCode::UNAUTHORIZED || status == StatusCode::FORBIDDEN {
            return Err(format!("WEBDAV_AUTH_ERROR: HTTP {} on GET", status.as_u16()));
        }
        if status == StatusCode::BAD_GATEWAY
            || status == StatusCode::SERVICE_UNAVAILABLE
            || status == StatusCode::GATEWAY_TIMEOUT
        {
            return Err(format!(
                "WEBDAV_NETWORK_ERROR: Transient HTTP {} on GET {}",
                status.as_u16(),
                rel_path
            ));
        }
        if !status.is_success() {
            return Err(format!(
                "WEBDAV_HTTP_ERROR: HTTP {} on GET {}",
                status.as_u16(),
                rel_path
            ));
        }
        let etag = extract_etag(resp.headers());
        let expected_len = resp
            .headers()
            .get(reqwest::header::CONTENT_LENGTH)
            .and_then(|v| v.to_str().ok())
            .and_then(|v| v.parse::<usize>().ok());
        let body = resp
            .bytes()
            .await
            .map_err(|e| self.safe_error(&format!("WEBDAV_NETWORK_ERROR: GET body failed: {e}")))?
            .to_vec();
        if let Some(len) = expected_len {
            if body.len() != len {
                return Err(format!(
                    "WEBDAV_NETWORK_ERROR: Truncated response body (expected {len} bytes, got {})",
                    body.len()
                ));
            }
        }
        Ok(GetOutcome {
            found: true,
            status: status.as_u16(),
            etag,
            body,
        })
    }

    pub async fn head_etag(&self, rel_path: &str) -> Result<Option<String>, String> {
        let url = self.url_for(rel_path, false);
        let resp = self
            .apply_auth(self.http.head(&url))
            .send()
            .await
            .map_err(|e| self.safe_error(&format!("WEBDAV_NETWORK_ERROR: HEAD failed: {e}")))?;
        if resp.status() == StatusCode::NOT_FOUND {
            return Ok(None);
        }
        if resp.status() == StatusCode::UNAUTHORIZED || resp.status() == StatusCode::FORBIDDEN {
            return Err(format!(
                "WEBDAV_AUTH_ERROR: HTTP {} on HEAD",
                resp.status().as_u16()
            ));
        }
        Ok(extract_etag(resp.headers()))
    }

    pub async fn put(
        &self,
        rel_path: &str,
        body: Vec<u8>,
        content_type: &str,
        condition: PutCondition,
    ) -> Result<PutOutcome, String> {
        let url = self.url_for(rel_path, false);
        let mut req = self
            .apply_auth(self.http.put(&url))
            .header(CONTENT_TYPE, content_type);

        match &condition {
            PutCondition::Unconditional => {}
            PutCondition::IfNoneMatchStar => {
                req = req.header(IF_NONE_MATCH, HeaderValue::from_static("*"));
            }
            PutCondition::IfMatch(etag) => {
                let hv = HeaderValue::from_str(etag)
                    .map_err(|_| "WEBDAV_INVALID_ETAG: Invalid ETag header value".to_string())?;
                req = req.header(IF_MATCH, hv);
            }
        }

        let resp = req
            .body(body)
            .send()
            .await
            .map_err(|e| self.safe_error(&format!("WEBDAV_NETWORK_ERROR: PUT failed: {e}")))?;

        let status = resp.status();
        if status == StatusCode::PRECONDITION_FAILED {
            return Ok(PutOutcome::PreconditionFailed {
                status: status.as_u16(),
            });
        }
        if status == StatusCode::UNAUTHORIZED || status == StatusCode::FORBIDDEN {
            return Err(format!("WEBDAV_AUTH_ERROR: HTTP {} on PUT", status.as_u16()));
        }
        if !status.is_success() {
            return Err(format!(
                "WEBDAV_HTTP_ERROR: HTTP {} on PUT {}",
                status.as_u16(),
                rel_path
            ));
        }

        let mut etag = extract_etag(resp.headers());
        if etag.is_none() {
            // Some WebDAV servers omit ETag on PUT 201/204; fallback to HEAD.
            etag = self.head_etag(rel_path).await.ok().flatten();
        }
        Ok(PutOutcome::CreatedOrUpdated {
            status: status.as_u16(),
            etag,
        })
    }

    pub async fn delete(&self, rel_path: &str, is_collection: bool) -> Result<bool, String> {
        let url = self.url_for(rel_path, is_collection);
        let resp = self
            .apply_auth(self.http.delete(&url))
            .send()
            .await
            .map_err(|e| self.safe_error(&format!("WEBDAV_NETWORK_ERROR: DELETE failed: {e}")))?;
        let status = resp.status();
        if status == StatusCode::NOT_FOUND {
            return Ok(false);
        }
        if status == StatusCode::UNAUTHORIZED || status == StatusCode::FORBIDDEN {
            return Err(format!(
                "WEBDAV_AUTH_ERROR: HTTP {} on DELETE",
                status.as_u16()
            ));
        }
        if !status.is_success() {
            return Err(format!(
                "WEBDAV_HTTP_ERROR: HTTP {} on DELETE {}",
                status.as_u16(),
                rel_path
            ));
        }
        Ok(true)
    }

    /// Probes read, write, strong ETag, conditional write (`If-Match` & `If-None-Match: *`),
    /// temporary file cleanup, and lists existing sync spaces under `FGAA/v1/`.
    pub async fn probe_capabilities(&self) -> WebDavConnectionTestResult {
        let probe_future = self.probe_capabilities_inner();
        match tokio::time::timeout(Duration::from_secs(PROBE_TIMEOUT_SECS), probe_future).await {
            Ok(res) => res,
            Err(_) => WebDavConnectionTestResult {
                ok: false,
                supports_conditional_write: false,
                can_read: false,
                can_write: false,
                can_cleanup: false,
                degraded_reason: None,
                spaces: Vec::new(),
                error: Some("WEBDAV_TIMEOUT: Connection test timed out".into()),
            },
        }
    }

    async fn probe_capabilities_inner(&self) -> WebDavConnectionTestResult {
        let mut can_read = false;
        let mut can_write = false;
        let mut supports_conditional_write = false;
        let mut degraded_reasons: Vec<String> = Vec::new();

        // 1. Ensure FGAA/v1 directory chain exists
        if let Err(err) = self.ensure_collection_chain("FGAA/v1").await {
            return WebDavConnectionTestResult {
                ok: false,
                supports_conditional_write: false,
                can_read: false,
                can_write: false,
                can_cleanup: false,
                degraded_reason: None,
                spaces: Vec::new(),
                error: Some(err),
            };
        }

        // 2. Write temporary probe file using If-None-Match: *
        let probe_name = format!("FGAA/v1/.fgaa-probe-{}.tmp", uuid::Uuid::new_v4().simple());
        let payload_v1 = format!(r#"{{"probe":1,"ts":"{}"}}"#, chrono::Utc::now().to_rfc3339());
        let put_v1 = match self
            .put(
                &probe_name,
                payload_v1.as_bytes().to_vec(),
                "application/json",
                PutCondition::IfNoneMatchStar,
            )
            .await
        {
            Ok(outcome) => outcome,
            Err(err) => {
                // Retry unconditional to see if server rejects If-None-Match outright
                match self
                    .put(
                        &probe_name,
                        payload_v1.as_bytes().to_vec(),
                        "application/json",
                        PutCondition::Unconditional,
                    )
                    .await
                {
                    Ok(outcome) => {
                        degraded_reasons.push(format!(
                            "Server rejected If-None-Match: * on create ({err})"
                        ));
                        outcome
                    }
                    Err(write_err) => {
                        return WebDavConnectionTestResult {
                            ok: false,
                            supports_conditional_write: false,
                            can_read: false,
                            can_write: false,
                            can_cleanup: false,
                            degraded_reason: None,
                            spaces: Vec::new(),
                            error: Some(write_err),
                        };
                    }
                }
            }
        };

        let mut etag_v1 = match put_v1 {
            PutOutcome::CreatedOrUpdated { etag, .. } => {
                can_write = true;
                etag
            }
            PutOutcome::PreconditionFailed { .. } => {
                degraded_reasons.push("Unexpected 412 on fresh probe file".into());
                None
            }
        };

        // 3. Read back probe file & check strong ETag
        match self.get(&probe_name).await {
            Ok(get_res) if get_res.found && get_res.body == payload_v1.as_bytes() => {
                can_read = true;
                if get_res.etag.is_some() {
                    etag_v1 = get_res.etag;
                }
            }
            Ok(_) => {
                degraded_reasons.push("Probe read-back content mismatch".into());
            }
            Err(err) => {
                let _ = self.delete(&probe_name, false).await;
                return WebDavConnectionTestResult {
                    ok: false,
                    supports_conditional_write: false,
                    can_read: false,
                    can_write,
                    can_cleanup: false,
                    degraded_reason: None,
                    spaces: Vec::new(),
                    error: Some(err),
                };
            }
        }

        // 4. Test conditional write guarantees (strong ETag + If-Match + If-None-Match: *)
        if can_read && can_write {
            match etag_v1.as_deref() {
                None => {
                    degraded_reasons.push("Remote server did not return an ETag header".into());
                }
                Some(etag) if !is_strong_etag(etag) => {
                    degraded_reasons.push(format!(
                        "Remote server returned a weak ETag ({etag}) instead of a strong ETag"
                    ));
                }
                Some(strong_etag) => {
                    // 4a. Negative If-Match test: mismatched ETag MUST return 412
                    let wrong_etag = "\"fgaa-deliberate-mismatch-etag-0000\"";
                    let mismatch_rejected = match self
                        .put(
                            &probe_name,
                            b"{\"probe\":2,\"bad\":true}".to_vec(),
                            "application/json",
                            PutCondition::IfMatch(wrong_etag.to_string()),
                        )
                        .await
                    {
                        Ok(PutOutcome::PreconditionFailed { .. }) => true,
                        Ok(PutOutcome::CreatedOrUpdated { .. }) => {
                            degraded_reasons.push(
                                "Remote server ignored mismatched If-Match header (overwrite succeeded)"
                                    .into(),
                            );
                            false
                        }
                        Err(e) => {
                            degraded_reasons.push(format!("If-Match mismatch check errored: {e}"));
                            false
                        }
                    };

                    // 4b. Positive If-Match test: matching strong ETag MUST succeed
                    let match_accepted = if mismatch_rejected {
                        match self
                            .put(
                                &probe_name,
                                b"{\"probe\":2,\"ok\":true}".to_vec(),
                                "application/json",
                                PutCondition::IfMatch(strong_etag.to_string()),
                            )
                            .await
                        {
                            Ok(PutOutcome::CreatedOrUpdated { .. }) => true,
                            Ok(PutOutcome::PreconditionFailed { .. }) => {
                                degraded_reasons.push(
                                    "Remote server rejected matching strong ETag on If-Match".into(),
                                );
                                false
                            }
                            Err(e) => {
                                degraded_reasons.push(format!("If-Match update errored: {e}"));
                                false
                            }
                        }
                    } else {
                        false
                    };

                    // 4c. If-None-Match: * on existing file MUST return 412
                    let existing_rejected = if match_accepted {
                        match self
                            .put(
                                &probe_name,
                                b"{\"probe\":3}".to_vec(),
                                "application/json",
                                PutCondition::IfNoneMatchStar,
                            )
                            .await
                        {
                            Ok(PutOutcome::PreconditionFailed { .. }) => true,
                            Ok(PutOutcome::CreatedOrUpdated { .. }) => {
                                degraded_reasons.push(
                                    "Remote server ignored If-None-Match: * on existing resource"
                                        .into(),
                                );
                                false
                            }
                            Err(e) => {
                                degraded_reasons
                                    .push(format!("If-None-Match: * check errored: {e}"));
                                false
                            }
                        }
                    } else {
                        false
                    };

                    if mismatch_rejected
                        && match_accepted
                        && existing_rejected
                        && degraded_reasons.is_empty()
                    {
                        supports_conditional_write = true;
                    }
                }
            }
        }

        // 5. Cleanup probe file and confirm removal
        let can_cleanup = match self.delete(&probe_name, false).await {
            Ok(_) => match self.get(&probe_name).await {
                Ok(res) => !res.found,
                Err(_) => true,
            },
            Err(_) => false,
        };

        // 6. Discover existing spaces under FGAA/v1/
        let spaces = self.list_spaces().await.unwrap_or_default();

        let degraded_reason = if supports_conditional_write {
            None
        } else if !degraded_reasons.is_empty() {
            Some(format!(
                "Bidirectional sync unavailable (one-way backup & manual import only): {}",
                degraded_reasons.join("; ")
            ))
        } else {
            Some(
                "Bidirectional sync unavailable (one-way backup & manual import only): remote server lacks reliable conditional writes"
                    .into(),
            )
        };

        WebDavConnectionTestResult {
            ok: can_read && can_write && can_cleanup,
            supports_conditional_write,
            can_read,
            can_write,
            can_cleanup,
            degraded_reason,
            spaces,
            error: if can_read && can_write && can_cleanup {
                None
            } else {
                Some("WEBDAV_PROBE_INCOMPLETE: Remote server failed read/write/cleanup check".into())
            },
        }
    }

    pub async fn list_spaces(&self) -> Result<Vec<WebDavSpaceSummary>, String> {
        let Some(entries) = self.propfind("FGAA/v1", "1").await? else {
            return Ok(Vec::new());
        };
        let mut spaces = Vec::new();
        for entry in entries {
            if !entry.is_collection {
                continue;
            }
            let name = entry.name.trim_matches('/');
            if name.is_empty()
                || name.eq_ignore_ascii_case("v1")
                || name.eq_ignore_ascii_case("backups")
                || name.starts_with('.')
            {
                continue;
            }
            if validate_stable_id("spaceId", name).is_err() {
                continue;
            }
            // Check if manifest.json exists inside this space directory
            let manifest_path = format!("FGAA/v1/{name}/manifest.json");
            let summary = match self.get(&manifest_path).await {
                Ok(res) if res.found => {
                    if let Ok(manifest) = serde_json::from_slice::<WebDavManifest>(&res.body) {
                        WebDavSpaceSummary {
                            space_id: name.to_string(),
                            manifest_present: true,
                            schema_version: Some(manifest.schema_version),
                            updated_at: Some(manifest.updated_at),
                            devices_count: Some(manifest.devices.len()),
                            commit_id: Some(manifest.commit_id),
                        }
                    } else {
                        let schema_version = serde_json::from_slice::<serde_json::Value>(&res.body)
                            .ok()
                            .and_then(|v| v.get("schemaVersion").and_then(|s| s.as_u64()))
                            .map(|v| v as u32);
                        WebDavSpaceSummary {
                            space_id: name.to_string(),
                            manifest_present: true,
                            schema_version,
                            updated_at: None,
                            devices_count: None,
                            commit_id: None,
                        }
                    }
                }
                _ => WebDavSpaceSummary {
                    space_id: name.to_string(),
                    manifest_present: false,
                    schema_version: None,
                    updated_at: None,
                    devices_count: None,
                    commit_id: None,
                },
            };
            spaces.push(summary);
        }
        spaces.sort_by(|a, b| a.space_id.cmp(&b.space_id));
        spaces.dedup_by(|a, b| a.space_id == b.space_id);
        Ok(spaces)
    }
}

fn extract_etag(headers: &HeaderMap) -> Option<String> {
    headers
        .get(ETAG)
        .and_then(|v| v.to_str().ok())
        .map(normalize_etag)
        .filter(|s| !s.is_empty())
}

fn local_name(raw: &[u8]) -> &[u8] {
    match raw.iter().rposition(|&b| b == b':') {
        Some(idx) => &raw[idx + 1..],
        None => raw,
    }
}

/// Parses RFC 4918 WebDAV `PROPFIND` `<multistatus>` XML via `quick-xml`.
pub fn parse_propfind_xml(xml: &str) -> Result<Vec<DavResourceEntry>, String> {
    let mut reader = Reader::from_str(xml);
    reader.config_mut().trim_text(true);

    let mut entries = Vec::new();
    let mut in_response = false;
    let mut current_href = String::new();
    let mut current_etag: Option<String> = None;
    let mut current_len: Option<u64> = None;
    let mut is_collection = false;
    let mut active_tag: Option<&'static str> = None;

    let mut buf = Vec::new();
    loop {
        match reader.read_event_into(&mut buf) {
            Ok(Event::Start(e)) => {
                let qname = e.name();
                let name = local_name(qname.as_ref());
                if name.eq_ignore_ascii_case(b"response") {
                    in_response = true;
                    current_href.clear();
                    current_etag = None;
                    current_len = None;
                    is_collection = false;
                    active_tag = None;
                } else if in_response {
                    if name.eq_ignore_ascii_case(b"href") {
                        active_tag = Some("href");
                    } else if name.eq_ignore_ascii_case(b"getetag") {
                        active_tag = Some("getetag");
                    } else if name.eq_ignore_ascii_case(b"getcontentlength") {
                        active_tag = Some("getcontentlength");
                    } else if name.eq_ignore_ascii_case(b"collection") {
                        is_collection = true;
                    }
                }
            }
            Ok(Event::Empty(e)) => {
                if in_response {
                    let qname = e.name();
                    let name = local_name(qname.as_ref());
                    if name.eq_ignore_ascii_case(b"collection") {
                        is_collection = true;
                    }
                }
            }
            Ok(Event::Text(t)) => {
                if in_response {
                    if let Some(tag) = active_tag {
                        let text = t
                            .unescape()
                            .map_err(|e| format!("WEBDAV_XML_ERROR: {e}"))?
                            .trim()
                            .to_string();
                        match tag {
                            "href" => current_href.push_str(&text),
                            "getetag" if !text.is_empty() => current_etag = Some(text),
                            "getcontentlength" => current_len = text.parse::<u64>().ok(),
                            _ => {}
                        }
                    }
                }
            }
            Ok(Event::End(e)) => {
                let qname = e.name();
                let name = local_name(qname.as_ref());
                if name.eq_ignore_ascii_case(b"response") && in_response {
                    let trimmed_href = current_href.trim().to_string();
                    let decoded_last = trimmed_href
                        .trim_end_matches('/')
                        .rsplit('/')
                        .next()
                        .unwrap_or("")
                        .to_string();
                    let decoded_name = urlencoding::decode(&decoded_last)
                        .map(|c| c.into_owned())
                        .unwrap_or(decoded_last);
                    entries.push(DavResourceEntry {
                        href: trimmed_href,
                        name: decoded_name,
                        is_collection,
                        etag: current_etag.take(),
                        content_length: current_len.take(),
                    });
                    in_response = false;
                    active_tag = None;
                } else if in_response {
                    active_tag = None;
                }
            }
            Ok(Event::Eof) => break,
            Err(e) => return Err(format!("WEBDAV_XML_ERROR: Failed parsing PROPFIND XML: {e}")),
            _ => {}
        }
        buf.clear();
    }
    Ok(entries)
}
