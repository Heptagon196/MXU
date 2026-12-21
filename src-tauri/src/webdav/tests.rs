//! Comprehensive unit & integration tests for the WebDAV sync backend using a real
//! local in-process mock WebDAV HTTP server (`axum` on `127.0.0.1:0`).

use crate::commands::log_secrets;
use crate::webdav::client::{is_strong_etag, parse_propfind_xml, validate_webdav_base_url};
use crate::webdav::crypto::{
    decrypt_blob_binary, decrypt_json_envelope, encrypt_blob_binary, encrypt_json_envelope,
    sha256_hex,
};
use crate::webdav::protocol::{
    config_path, create_recovery_point, execute_download_backup_snapshot,
    execute_fetch_remote_manifest, execute_init_or_join_space, execute_list_backup_snapshots,
    execute_pull_staging_bundle, execute_put_objects_and_commit, execute_test_connection,
    execute_unbind, execute_upload_backup_snapshot, export_wiki_localization_sync_payload,
    get_config_view, import_wiki_localization_sync_payload,
    is_webdav_syncable_wiki_localization_path, list_recovery_points, restore_recovery_point,
    save_config_from_input,
};
use crate::webdav::secrets::{read_secret, write_secret, SecretKind, DEFAULT_SECRET_SLOT};
use crate::webdav::{
    WebDavCreateRecoveryPointInput, WebDavInitOrJoinSpaceInput, WebDavManifest,
    WebDavManifestObjectEntry, WebDavProfileScope, WebDavPullStagingInput, WebDavPutAndCommitInput,
    WebDavPutBlobInput, WebDavPutObjectInput, WebDavSaveConfigInput, WebDavUnbindInput,
    WebDavUploadBackupSnapshotInput, WEBDAV_SCHEMA_VERSION,
};
use axum::body::Bytes;
use axum::extract::{Request, State};
use axum::http::{HeaderMap, HeaderValue, StatusCode};
use axum::response::{IntoResponse, Response};
use axum::Router;
use base64::{engine::general_purpose::STANDARD as B64, Engine as _};
use serde_json::json;
use std::collections::{BTreeMap, BTreeSet};
use std::sync::{Arc, Mutex};
use tempfile::tempdir;

#[derive(Clone, Copy, PartialEq, Eq)]
enum MockServerMode {
    /// Full RFC 9110 strong ETag + strict If-Match / If-None-Match: * enforcement.
    FullConditionalWrite,
    /// Returns weak ETags (`W/"..."`).
    WeakEtag,
    /// Returns strong ETags, but silently ignores `If-Match` (broken WebDAV host).
    IgnoreIfMatch,
    /// Returns truncated body with mismatched Content-Length on matching path substring.
    TruncateOnMatch,
}

#[derive(Clone)]
struct StoredFile {
    body: Vec<u8>,
    etag: String,
    version: u64,
}

struct MockDavInner {
    mode: MockServerMode,
    expected_auth_header: String,
    collections: BTreeSet<String>,
    files: BTreeMap<String, StoredFile>,
    truncate_substring: Option<String>,
    corrupt_substring: Option<String>,
}

#[derive(Clone)]
struct MockDavState {
    inner: Arc<Mutex<MockDavInner>>,
}

impl MockDavState {
    fn new(mode: MockServerMode, username: &str, password: &str) -> Self {
        let token = B64.encode(format!("{username}:{password}"));
        let mut collections = BTreeSet::new();
        collections.insert(String::new());
        Self {
            inner: Arc::new(Mutex::new(MockDavInner {
                mode,
                expected_auth_header: format!("Basic {token}"),
                collections,
                files: BTreeMap::new(),
                truncate_substring: None,
                corrupt_substring: None,
            })),
        }
    }

    fn put_raw(&self, path: &str, body: Vec<u8>) {
        let mut guard = self.inner.lock().unwrap();
        let norm = norm_path(path);
        // Ensure parent collections exist
        let mut prefix = String::new();
        let parts: Vec<&str> = norm.split('/').collect();
        for seg in &parts[..parts.len().saturating_sub(1)] {
            if !prefix.is_empty() {
                prefix.push('/');
            }
            prefix.push_str(seg);
            guard.collections.insert(prefix.clone());
        }
        let ver = guard
            .files
            .get(&norm)
            .map(|f| f.version + 1)
            .unwrap_or(1);
        let etag = format!("\"v{ver}-{}\"", &sha256_hex(&body)[..12]);
        guard.files.insert(
            norm,
            StoredFile {
                body,
                etag,
                version: ver,
            },
        );
    }

    fn set_truncate_substring(&self, sub: Option<&str>) {
        self.inner.lock().unwrap().truncate_substring = sub.map(str::to_string);
    }

    fn set_corrupt_substring(&self, sub: Option<&str>) {
        self.inner.lock().unwrap().corrupt_substring = sub.map(str::to_string);
    }

    fn has_file(&self, path: &str) -> bool {
        self.inner.lock().unwrap().files.contains_key(&norm_path(path))
    }

    fn get_file_bytes(&self, path: &str) -> Option<Vec<u8>> {
        self.inner
            .lock()
            .unwrap()
            .files
            .get(&norm_path(path))
            .map(|f| f.body.clone())
    }
}

fn norm_path(raw: &str) -> String {
    raw.trim_matches('/').to_string()
}

async fn mock_dav_handler(State(state): State<MockDavState>, req: Request) -> Response {
    let method = req.method().as_str().to_string();
    let path = norm_path(req.uri().path());
    let headers: HeaderMap = req.headers().clone();

    let auth_ok = {
        let guard = state.inner.lock().unwrap();
        headers
            .get("authorization")
            .and_then(|v| v.to_str().ok())
            .is_some_and(|v| v == guard.expected_auth_header)
    };
    if !auth_ok {
        return (StatusCode::UNAUTHORIZED, "Unauthorized").into_response();
    }

    let body_bytes: Bytes = match axum::body::to_bytes(req.into_body(), 64 * 1024 * 1024).await {
        Ok(b) => b,
        Err(_) => return (StatusCode::BAD_REQUEST, "Body read error").into_response(),
    };

    let mut guard = state.inner.lock().unwrap();
    let mode = guard.mode;

    match method.as_str() {
        "MKCOL" => {
            if guard.collections.contains(&path) {
                return StatusCode::METHOD_NOT_ALLOWED.into_response();
            }
            guard.collections.insert(path);
            StatusCode::CREATED.into_response()
        }
        "PROPFIND" => {
            let depth = headers
                .get("depth")
                .and_then(|v| v.to_str().ok())
                .unwrap_or("1");
            if !guard.collections.contains(&path) && !guard.files.contains_key(&path) {
                return StatusCode::NOT_FOUND.into_response();
            }
            let mut xml = String::from(
                r#"<?xml version="1.0" encoding="utf-8"?><D:multistatus xmlns:D="DAV:">"#,
            );
            // Self entry
            xml.push_str(&format!(
                r#"<D:response><D:href>/{path}/</D:href><D:propstat><D:prop><D:resourcetype><D:collection/></D:resourcetype></D:prop><D:status>HTTP/1.1 200 OK</D:status></D:propstat></D:response>"#
            ));
            if depth != "0" {
                let prefix = if path.is_empty() {
                    String::new()
                } else {
                    format!("{path}/")
                };
                for col in &guard.collections {
                    if col == &path {
                        continue;
                    }
                    if let Some(rest) = col.strip_prefix(&prefix) {
                        if !rest.is_empty() && !rest.contains('/') {
                            xml.push_str(&format!(
                                r#"<D:response><D:href>/{col}/</D:href><D:propstat><D:prop><D:resourcetype><D:collection/></D:resourcetype></D:prop><D:status>HTTP/1.1 200 OK</D:status></D:propstat></D:response>"#
                            ));
                        }
                    }
                }
                for (fp, file) in &guard.files {
                    if let Some(rest) = fp.strip_prefix(&prefix) {
                        if !rest.is_empty() && !rest.contains('/') {
                            xml.push_str(&format!(
                                r#"<D:response><D:href>/{fp}</D:href><D:propstat><D:prop><D:resourcetype/><D:getetag>{}</D:getetag><D:getcontentlength>{}</D:getcontentlength></D:prop><D:status>HTTP/1.1 200 OK</D:status></D:propstat></D:response>"#,
                                file.etag,
                                file.body.len()
                            ));
                        }
                    }
                }
            }
            xml.push_str("</D:multistatus>");
            (
                StatusCode::MULTI_STATUS,
                [("content-type", "application/xml; charset=utf-8")],
                xml,
            )
                .into_response()
        }
        "GET" | "HEAD" => {
            let Some(file) = guard.files.get(&path) else {
                return StatusCode::NOT_FOUND.into_response();
            };
            let mut out_body = file.body.clone();
            if let Some(ref sub) = guard.corrupt_substring {
                if path.contains(sub) && !out_body.is_empty() {
                    out_body[0] ^= 0xFF;
                }
            }
            if mode == MockServerMode::TruncateOnMatch {
                if let Some(ref sub) = guard.truncate_substring {
                    if path.contains(sub) && out_body.len() > 8 {
                        let full_len = out_body.len();
                        let half = out_body[..full_len / 2].to_vec();
                        let stream = futures_util::stream::iter(vec![
                            Ok::<Bytes, std::io::Error>(Bytes::from(half)),
                            Err(std::io::Error::new(
                                std::io::ErrorKind::UnexpectedEof,
                                "simulated network drop mid-transfer",
                            )),
                        ]);
                        let mut resp = Response::new(axum::body::Body::from_stream(stream));
                        *resp.status_mut() = StatusCode::OK;
                        resp.headers_mut().insert(
                            "content-length",
                            HeaderValue::from_str(&full_len.to_string()).unwrap(),
                        );
                        resp.headers_mut()
                            .insert("etag", HeaderValue::from_str(&file.etag).unwrap());
                        return resp;
                    }
                }
            }

            let mut resp_headers = HeaderMap::new();
            resp_headers.insert("etag", HeaderValue::from_str(&file.etag).unwrap());
            resp_headers.insert(
                "content-length",
                HeaderValue::from_str(&out_body.len().to_string()).unwrap(),
            );
            if method == "HEAD" {
                (StatusCode::OK, resp_headers).into_response()
            } else {
                (StatusCode::OK, resp_headers, out_body).into_response()
            }
        }
        "PUT" => {
            let existing = guard.files.get(&path).cloned();
            let if_none_match = headers
                .get("if-none-match")
                .and_then(|v| v.to_str().ok())
                .map(str::trim);
            let if_match = headers
                .get("if-match")
                .and_then(|v| v.to_str().ok())
                .map(str::trim);

            if if_none_match == Some("*") && existing.is_some() {
                if mode != MockServerMode::IgnoreIfMatch {
                    return StatusCode::PRECONDITION_FAILED.into_response();
                }
            }

            if let Some(expected) = if_match {
                if mode != MockServerMode::IgnoreIfMatch {
                    match &existing {
                        Some(file) if file.etag == expected => {}
                        _ => return StatusCode::PRECONDITION_FAILED.into_response(),
                    }
                }
            }

            let next_ver = existing.as_ref().map(|f| f.version + 1).unwrap_or(1);
            let digest = sha256_hex(&body_bytes);
            let etag = match mode {
                MockServerMode::WeakEtag => format!("W/\"v{next_ver}-{}\"", &digest[..12]),
                _ => format!("\"v{next_ver}-{}\"", &digest[..12]),
            };
            guard.files.insert(
                path,
                StoredFile {
                    body: body_bytes.to_vec(),
                    etag: etag.clone(),
                    version: next_ver,
                },
            );
            let status = if existing.is_some() {
                StatusCode::NO_CONTENT
            } else {
                StatusCode::CREATED
            };
            let mut resp_headers = HeaderMap::new();
            resp_headers.insert("etag", HeaderValue::from_str(&etag).unwrap());
            (status, resp_headers).into_response()
        }
        "DELETE" => {
            let removed_file = guard.files.remove(&path).is_some();
            let removed_col = guard.collections.remove(&path);
            let prefix = format!("{path}/");
            let file_keys: Vec<String> = guard
                .files
                .keys()
                .filter(|k| k.starts_with(&prefix))
                .cloned()
                .collect();
            for k in &file_keys {
                guard.files.remove(k);
            }
            let col_keys: Vec<String> = guard
                .collections
                .iter()
                .filter(|k| k.starts_with(&prefix))
                .cloned()
                .collect();
            for k in &col_keys {
                guard.collections.remove(k);
            }
            if removed_file || removed_col || !file_keys.is_empty() || !col_keys.is_empty() {
                StatusCode::NO_CONTENT.into_response()
            } else {
                StatusCode::NOT_FOUND.into_response()
            }
        }
        _ => StatusCode::METHOD_NOT_ALLOWED.into_response(),
    }
}

async fn spawn_mock_webdav(mode: MockServerMode) -> (String, MockDavState) {
    let state = MockDavState::new(mode, "fgaa-user", "secret-app-pass-9876");
    let app = Router::new().fallback(mock_dav_handler).with_state(state.clone());
    let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
    let addr = listener.local_addr().unwrap();
    tokio::spawn(async move {
        let _ = axum::serve(listener, app).await;
    });
    (format!("http://127.0.0.1:{}", addr.port()), state)
}

fn configure_device(
    root: &std::path::Path,
    base_url: &str,
    remote_dir: &str,
    passphrase: Option<&str>,
) {
    save_config_from_input(
        root,
        WebDavSaveConfigInput {
            enabled: Some(true),
            base_url: Some(base_url.to_string()),
            username: Some("fgaa-user".to_string()),
            remote_dir: Some(remote_dir.to_string()),
            password: Some("secret-app-pass-9876".to_string()),
            passphrase: passphrase.map(str::to_string),
            ..Default::default()
        },
    )
    .unwrap();
}

#[test]
fn url_validation_enforces_https_and_rejects_embedded_creds() {
    assert!(validate_webdav_base_url("https://dav.example.com/remote.php/dav/files/alice").is_ok());
    assert!(validate_webdav_base_url("http://dav.example.com/dav").is_err());
    assert!(validate_webdav_base_url("http://192.168.1.10:8080/dav").is_err());
    assert!(validate_webdav_base_url("https://user:pass@dav.example.com/dav").is_err());
    assert!(validate_webdav_base_url("http://127.0.0.1:8080/dav").is_ok());
    assert!(validate_webdav_base_url("http://localhost:18443/dav").is_ok());
    assert!(validate_webdav_base_url("http://[::1]:18443/dav").is_ok());
    assert!(is_strong_etag("\"abc123\""));
    assert!(!is_strong_etag("W/\"abc123\""));
    assert!(!is_strong_etag("w/\"abc123\""));
    assert!(!is_strong_etag(""));
}

#[test]
fn propfind_xml_parser_handles_namespaces_and_collections() {
    let xml = r#"<?xml version="1.0" encoding="utf-8"?>
    <d:multistatus xmlns:d="DAV:">
      <d:response>
        <d:href>/sync/FGAA/v1/</d:href>
        <d:propstat><d:prop><d:resourcetype><d:collection/></d:resourcetype></d:prop></d:propstat>
      </d:response>
      <d:response>
        <d:href>/sync/FGAA/v1/sp_alpha/</d:href>
        <d:propstat><d:prop><d:resourcetype><d:collection/></d:resourcetype></d:prop></d:propstat>
      </d:response>
      <d:response>
        <d:href>/sync/FGAA/v1/sp_alpha/manifest.json</d:href>
        <d:propstat><d:prop><d:resourcetype/><d:getetag>"e1"</d:getetag><d:getcontentlength>42</d:getcontentlength></d:prop></d:propstat>
      </d:response>
    </d:multistatus>"#;
    let parsed = parse_propfind_xml(xml).unwrap();
    assert_eq!(parsed.len(), 3);
    assert!(parsed[1].is_collection);
    assert_eq!(parsed[1].name, "sp_alpha");
    assert!(!parsed[2].is_collection);
    assert_eq!(parsed[2].etag.as_deref(), Some("\"e1\""));
    assert_eq!(parsed[2].content_length, Some(42));
}

#[test]
fn crypto_roundtrip_aad_binding_and_wrong_key_protection() {
    let payload = json!({
        "accountName": "Chaldea Master",
        "servants": [{ "id": 1001, "level": 120 }],
        "chat": ["hello", "world"]
    });
    let aad = "sp_01:obj_account:rev_1";
    let env = encrypt_json_envelope(&payload, "correct-unlock-passphrase!", aad).unwrap();

    // Ciphertext must not contain plaintext strings
    assert!(!env.ciphertext_b64.contains("Chaldea"));
    // Roundtrip succeeds
    let decrypted = decrypt_json_envelope(&env, "correct-unlock-passphrase!", aad).unwrap();
    assert_eq!(decrypted, payload);

    // Wrong key fails explicitly
    let wrong_err = decrypt_json_envelope(&env, "wrong-passphrase", aad).unwrap_err();
    assert!(wrong_err.starts_with("WEBDAV_DECRYPT_FAILED"));

    // Cross-object AAD transplant fails explicitly
    let aad_err =
        decrypt_json_envelope(&env, "correct-unlock-passphrase!", "sp_01:obj_other:rev_1")
            .unwrap_err();
    assert!(aad_err.starts_with("WEBDAV_DECRYPT_FAILED"));

    // Binary blob encryption roundtrip & wrong key rejection
    let png_like = b"\x89PNG\r\n\x1a\nfake-support-image-bytes-1234567890";
    let blob_aad = "sp_01:blob:blob_support_01";
    let enc_blob = encrypt_blob_binary(png_like, "correct-unlock-passphrase!", blob_aad).unwrap();
    assert!(enc_blob.starts_with(b"FGAAENC1"));
    let dec_blob = decrypt_blob_binary(&enc_blob, "correct-unlock-passphrase!", blob_aad).unwrap();
    assert_eq!(dec_blob, png_like);
    let wrong_blob_err = decrypt_blob_binary(&enc_blob, "bad-key", blob_aad).unwrap_err();
    assert!(wrong_blob_err.starts_with("WEBDAV_DECRYPT_FAILED"));
}

#[test]
fn secrets_are_isolated_masked_and_registered_for_log_redaction() {
    let dir = tempdir().unwrap();
    let dav_pass = "webdav-super-secret-pass-4411";
    let unlock_pass = "client-unlock-master-key-9922";

    let view = save_config_from_input(
        dir.path(),
        WebDavSaveConfigInput {
            enabled: Some(true),
            base_url: Some("https://dav.example.com/webdav".into()),
            username: Some("master".into()),
            remote_dir: Some("/fgaa/sync/".into()),
            password: Some(dav_pass.into()),
            passphrase: Some(unlock_pass.into()),
            ..Default::default()
        },
    )
    .unwrap();

    assert!(view.has_password);
    assert!(view.has_passphrase);
    assert_eq!(view.password_hint.as_deref(), Some("****4411"));
    assert_eq!(view.passphrase_hint.as_deref(), Some("****9922"));

    // Serialized config JSON on disk & returned view JSON MUST NEVER contain either secret
    let disk_json = std::fs::read_to_string(config_path(dir.path())).unwrap();
    assert!(!disk_json.contains(dav_pass));
    assert!(!disk_json.contains(unlock_pass));
    let view_json = serde_json::to_string(&view).unwrap();
    assert!(!view_json.contains(dav_pass));
    assert!(!view_json.contains(unlock_pass));

    // Separate secret slots/vaults: deleting password does not affect unlock passphrase
    write_secret(dir.path(), SecretKind::WebDavPassword, DEFAULT_SECRET_SLOT, "").unwrap();
    assert_eq!(
        read_secret(dir.path(), SecretKind::WebDavPassword, DEFAULT_SECRET_SLOT).unwrap(),
        None
    );
    assert_eq!(
        read_secret(dir.path(), SecretKind::UnlockPassphrase, DEFAULT_SECRET_SLOT)
            .unwrap()
            .as_deref(),
        Some(unlock_pass)
    );

    // Log redaction must scrub both secrets automatically
    let log_line = format!("PUT failed auth={dav_pass} unlock={unlock_pass}");
    let redacted = log_secrets::redact(&log_line);
    assert!(!redacted.contains(dav_pass));
    assert!(!redacted.contains(unlock_pass));
}

#[tokio::test]
async fn capability_probe_detects_strong_etag_and_degrades_on_weak_or_ignored_if_match() {
    // 1. Full compliant server
    let (url_ok, state_ok) = spawn_mock_webdav(MockServerMode::FullConditionalWrite).await;
    state_ok.put_raw(
        "cloud/FGAA/v1/sp_existing/manifest.json",
        serde_json::to_vec(&WebDavManifest {
            schema_version: 1,
            space_id: "sp_existing".into(),
            commit_id: "c1".into(),
            parent_commit_id: None,
            updated_at: "2026-01-01T00:00:00Z".into(),
            updated_by_device_id: "dev_pc".into(),
            encryption_enabled: true,
            devices: BTreeMap::new(),
            objects: BTreeMap::new(),
            blobs: BTreeMap::new(),
        })
        .unwrap(),
    );
    let dir1 = tempdir().unwrap();
    configure_device(dir1.path(), &url_ok, "cloud", Some("unlock-1234"));
    let res_ok = execute_test_connection(dir1.path(), None).await;
    assert!(res_ok.ok, "probe failed: {:?}", res_ok);
    assert!(res_ok.can_read && res_ok.can_write && res_ok.can_cleanup);
    assert!(res_ok.supports_conditional_write);
    assert!(res_ok.degraded_reason.is_none());
    assert_eq!(res_ok.spaces.len(), 1);
    assert_eq!(res_ok.spaces[0].space_id, "sp_existing");
    assert!(res_ok.spaces[0].manifest_present);

    // 2. Weak ETag server -> degrades to one-way backup
    let (url_weak, _) = spawn_mock_webdav(MockServerMode::WeakEtag).await;
    let dir2 = tempdir().unwrap();
    configure_device(dir2.path(), &url_weak, "cloud", Some("unlock-1234"));
    let res_weak = execute_test_connection(dir2.path(), None).await;
    assert!(res_weak.ok);
    assert!(!res_weak.supports_conditional_write);
    assert!(res_weak.degraded_reason.as_deref().unwrap_or("").contains("weak ETag"));

    // 3. Server ignoring If-Match -> degrades to one-way backup; bidirectional commit refused, backup snapshot works!
    let (url_ign, _) = spawn_mock_webdav(MockServerMode::IgnoreIfMatch).await;
    let dir3 = tempdir().unwrap();
    configure_device(dir3.path(), &url_ign, "cloud", Some("unlock-1234"));
    let res_ign = execute_test_connection(dir3.path(), None).await;
    assert!(res_ign.ok);
    assert!(!res_ign.supports_conditional_write);
    assert!(res_ign.degraded_reason.as_deref().unwrap_or("").contains("If-Match"));

    // Bidirectional CAS commit must be refused in degraded mode
    let init = execute_init_or_join_space(
        dir3.path(),
        WebDavInitOrJoinSpaceInput {
            mode: "create".into(),
            space_id: Some("sp_degraded".into()),
            device_name: "PC".into(),
            linked_profile_id: None,
            linked_region: None,
            linked_scopes: None,
            passphrase: None,
        },
    )
    .await
    .unwrap();
    assert!(!init.supports_conditional_write);

    let commit_err = execute_put_objects_and_commit(
        dir3.path(),
        WebDavPutAndCommitInput {
            space_id: Some("sp_degraded".into()),
            expected_etag: None,
            manifest: WebDavManifest {
                schema_version: 1,
                space_id: "sp_degraded".into(),
                commit_id: "c1".into(),
                parent_commit_id: None,
                updated_at: "2026-01-01T00:00:00Z".into(),
                updated_by_device_id: init.device_id.clone(),
                encryption_enabled: true,
                devices: BTreeMap::new(),
                objects: BTreeMap::new(),
                blobs: BTreeMap::new(),
            },
            objects: vec![],
            blobs: vec![],
        },
    )
    .await
    .unwrap_err();
    assert!(commit_err.starts_with("WEBDAV_CONDITIONAL_WRITE_UNSUPPORTED"));

    // One-way encrypted backup snapshot works seamlessly in degraded mode
    let snap_payload = json!({ "battles": [{ "id": "b1", "name": "3T Farm" }] });
    let uploaded = execute_upload_backup_snapshot(
        dir3.path(),
        WebDavUploadBackupSnapshotInput {
            label: Some("Manual Backup".into()),
            encrypt: true,
            payload: snap_payload.clone(),
        },
    )
    .await
    .unwrap();
    assert!(uploaded.encrypted);
    assert!(uploaded.remote_path.starts_with("FGAA/v1/backups/"));

    let listed = execute_list_backup_snapshots(dir3.path()).await.unwrap();
    assert_eq!(listed.len(), 1);
    assert_eq!(listed[0].snapshot_id, uploaded.snapshot_id);

    let downloaded = execute_download_backup_snapshot(dir3.path(), &uploaded.snapshot_id)
        .await
        .unwrap();
    assert_eq!(downloaded.payload, snap_payload);
}

#[tokio::test]
async fn cas_initial_create_concurrent_412_encrypted_pull_and_wrong_key() {
    let (url, state) = spawn_mock_webdav(MockServerMode::FullConditionalWrite).await;
    let pc_dir = tempdir().unwrap();
    let phone_dir = tempdir().unwrap();

    configure_device(pc_dir.path(), &url, "my-sync", Some("shared-passphrase-2026"));
    configure_device(phone_dir.path(), &url, "my-sync", Some("shared-passphrase-2026"));

    // PC creates space
    let pc_space = execute_init_or_join_space(
        pc_dir.path(),
        WebDavInitOrJoinSpaceInput {
            mode: "create".into(),
            space_id: Some("sp_main".into()),
            device_name: "Windows PC".into(),
            linked_profile_id: Some("prof_1".into()),
            linked_region: Some("CN".into()),
            linked_scopes: None,
            passphrase: None,
        },
    )
    .await
    .unwrap();
    assert!(pc_space.created);
    assert!(pc_space.supports_conditional_write);
    assert!(!pc_space.remote_manifest_exists);

    // PC uploads 1 plaintext battle object, 1 encrypted chat object, 1 required battle blob, 1 optional attachment blob
    let support_png = b"\x89PNGcustom-servant-icon-bytes";
    let optional_att = b"optional-large-attachment-data";
    let initial_manifest = WebDavManifest {
        schema_version: WEBDAV_SCHEMA_VERSION,
        space_id: "sp_main".into(),
        commit_id: "commit_1".into(),
        parent_commit_id: None,
        updated_at: "2026-06-01T10:00:00Z".into(),
        updated_by_device_id: pc_space.device_id.clone(),
        encryption_enabled: true,
        devices: BTreeMap::new(),
        objects: BTreeMap::from([
            (
                "battle_team_1".into(),
                WebDavManifestObjectEntry {
                    object_id: "battle_team_1".into(),
                    category: "battles".into(),
                    revision: "rev_1".into(),
                    base_revision: None,
                    sha256: String::new(),
                    encrypted: false,
                    deleted: false,
                    updated_at: "2026-06-01T10:00:00Z".into(),
                    updated_by_device_id: pc_space.device_id.clone(),
                    size_bytes: 0,
                    blob_refs: vec!["blob_support_01".into(), "blob_opt_01".into()],
                },
            ),
        ]),
        blobs: BTreeMap::new(),
    };

    let commit1 = execute_put_objects_and_commit(
        pc_dir.path(),
        WebDavPutAndCommitInput {
            space_id: Some("sp_main".into()),
            expected_etag: None, // Uses If-None-Match: *
            manifest: initial_manifest,
            objects: vec![
                WebDavPutObjectInput {
                    object_id: "battle_team_1".into(),
                    revision: "rev_1".into(),
                    category: "battles".into(),
                    encrypted: false,
                    deleted: false,
                    payload: json!({ "skillOrder": "a1,b2,c3" }),
                },
                WebDavPutObjectInput {
                    object_id: "chat_seg_01".into(),
                    revision: "rev_1".into(),
                    category: "ai_chats".into(),
                    encrypted: true,
                    deleted: false,
                    payload: json!({ "messages": [{ "role": "user", "text": "secret roster info" }] }),
                },
            ],
            blobs: vec![
                WebDavPutBlobInput {
                    blob_id: "blob_support_01".into(),
                    data_base64: B64.encode(support_png),
                    mime_type: "image/png".into(),
                    encrypted: false,
                    required: true,
                    category: "custom_support_images".into(),
                },
                WebDavPutBlobInput {
                    blob_id: "blob_opt_01".into(),
                    data_base64: B64.encode(optional_att),
                    mime_type: "application/octet-stream".into(),
                    encrypted: true,
                    required: false,
                    category: "attachments".into(),
                },
            ],
        },
    )
    .await
    .unwrap();
    assert!(commit1.committed);
    assert!(!commit1.conflict);
    let etag_v1 = commit1.new_etag.clone().unwrap();
    assert!(is_strong_etag(&etag_v1));

    // Verify encrypted object on server does NOT expose plaintext
    let raw_chat = state
        .get_file_bytes("my-sync/FGAA/v1/sp_main/objects/chat_seg_01/rev_1.json")
        .unwrap();
    assert!(!String::from_utf8_lossy(&raw_chat).contains("secret roster info"));
    // Verify encrypted blob starts with FGAAENC1
    let raw_opt_blob = state
        .get_file_bytes("my-sync/FGAA/v1/sp_main/blobs/blob_opt_01")
        .unwrap();
    assert!(raw_opt_blob.starts_with(b"FGAAENC1"));

    // Phone joins space & pulls with Wi-Fi-only on metered network -> optional attachment deferred, required support image downloaded!
    let phone_space = execute_init_or_join_space(
        phone_dir.path(),
        WebDavInitOrJoinSpaceInput {
            mode: "join".into(),
            space_id: Some("sp_main".into()),
            device_name: "Android Phone".into(),
            linked_profile_id: Some("prof_1".into()),
            linked_region: Some("CN".into()),
            linked_scopes: None,
            passphrase: None,
        },
    )
    .await
    .unwrap();
    assert!(!phone_space.created);
    assert!(phone_space.remote_manifest_exists);

    let pulled_metered = execute_pull_staging_bundle(
        phone_dir.path(),
        WebDavPullStagingInput {
            space_id: Some("sp_main".into()),
            wifi_only_attachments: Some(true),
            is_metered_network: true,
            ..Default::default()
        },
    )
    .await
    .unwrap();
    assert!(pulled_metered.ok, "pull failed: {:?}", pulled_metered.error);
    assert_eq!(pulled_metered.objects.len(), 2);
    assert_eq!(pulled_metered.blobs.len(), 1);
    assert_eq!(pulled_metered.blobs[0].blob_id, "blob_support_01");
    assert_eq!(pulled_metered.deferred_blobs, vec!["blob_opt_01".to_string()]);

    // Pull on Wi-Fi downloads & decrypts optional encrypted blob too
    let pulled_wifi = execute_pull_staging_bundle(
        phone_dir.path(),
        WebDavPullStagingInput {
            space_id: Some("sp_main".into()),
            is_metered_network: false,
            ..Default::default()
        },
    )
    .await
    .unwrap();
    assert!(pulled_wifi.ok);
    assert_eq!(pulled_wifi.blobs.len(), 2);
    let decrypted_opt = pulled_wifi
        .blobs
        .iter()
        .find(|b| b.blob_id == "blob_opt_01")
        .unwrap();
    assert_eq!(B64.decode(&decrypted_opt.data_base64).unwrap(), optional_att);

    // Concurrent CAS 412 test: PC commits commit_2 with etag_v1 -> succeeds; Phone tries commit_2b with stale etag_v1 -> 412 conflict!
    let mut m_pc = pulled_wifi.manifest.clone().unwrap();
    m_pc.commit_id = "commit_2_pc".into();
    m_pc.parent_commit_id = Some("commit_1".into());
    let pc_commit2 = execute_put_objects_and_commit(
        pc_dir.path(),
        WebDavPutAndCommitInput {
            space_id: Some("sp_main".into()),
            expected_etag: Some(etag_v1.clone()),
            manifest: m_pc,
            objects: vec![WebDavPutObjectInput {
                object_id: "battle_team_1".into(),
                revision: "rev_2_pc".into(),
                category: "battles".into(),
                encrypted: false,
                deleted: false,
                payload: json!({ "skillOrder": "a1,b2,c3,d4" }),
            }],
            blobs: vec![],
        },
    )
    .await
    .unwrap();
    assert!(pc_commit2.committed);
    let etag_v2 = pc_commit2.new_etag.clone().unwrap();
    assert_ne!(etag_v2, etag_v1);

    let mut m_phone = pulled_wifi.manifest.clone().unwrap();
    m_phone.commit_id = "commit_2_phone".into();
    m_phone.parent_commit_id = Some("commit_1".into());
    let phone_conflict = execute_put_objects_and_commit(
        phone_dir.path(),
        WebDavPutAndCommitInput {
            space_id: Some("sp_main".into()),
            expected_etag: Some(etag_v1.clone()), // Stale ETag!
            manifest: m_phone,
            objects: vec![WebDavPutObjectInput {
                object_id: "battle_team_1".into(),
                revision: "rev_2_phone".into(),
                category: "battles".into(),
                encrypted: false,
                deleted: false,
                payload: json!({ "skillOrder": "x1,y2" }),
            }],
            blobs: vec![],
        },
    )
    .await
    .unwrap();
    assert!(!phone_conflict.committed);
    assert!(phone_conflict.conflict);
    assert_eq!(phone_conflict.conflict_remote_etag.as_deref(), Some(etag_v2.as_str()));
    assert_eq!(
        phone_conflict
            .conflict_remote_manifest
            .as_ref()
            .unwrap()
            .commit_id,
        "commit_2_pc"
    );

    // Wrong unlock key on a third device must fail explicitly without returning partial objects
    let bad_key_dir = tempdir().unwrap();
    configure_device(bad_key_dir.path(), &url, "my-sync", Some("wrong-unlock-key!"));
    let bad_pull = execute_pull_staging_bundle(
        bad_key_dir.path(),
        WebDavPullStagingInput {
            space_id: Some("sp_main".into()),
            ..Default::default()
        },
    )
    .await
    .unwrap();
    assert!(!bad_pull.ok);
    assert_eq!(bad_pull.error_code.as_deref(), Some("WEBDAV_DECRYPT_FAILED"));
    assert!(bad_pull.objects.is_empty());
    assert!(bad_pull.blobs.is_empty());
}

#[tokio::test]
async fn unsupported_schema_truncation_corruption_recovery_points_and_unbind() {
    let (url, state) = spawn_mock_webdav(MockServerMode::TruncateOnMatch).await;
    let dir = tempdir().unwrap();
    configure_device(dir.path(), &url, "dav", Some("unlock-pass-777"));

    // 1. Unsupported remote schema version (v99)
    state.put_raw(
        "dav/FGAA/v1/sp_future/manifest.json",
        serde_json::to_vec(&json!({
            "schemaVersion": 99,
            "spaceId": "sp_future",
            "commitId": "c_future"
        }))
        .unwrap(),
    );
    let fetched_future = execute_fetch_remote_manifest(dir.path(), Some("sp_future".into()))
        .await
        .unwrap();
    assert!(fetched_future.exists);
    assert!(!fetched_future.compatible);
    assert_eq!(fetched_future.schema_version, Some(99));

    let pulled_future = execute_pull_staging_bundle(
        dir.path(),
        WebDavPullStagingInput {
            space_id: Some("sp_future".into()),
            ..Default::default()
        },
    )
    .await
    .unwrap();
    assert!(!pulled_future.ok);
    assert_eq!(
        pulled_future.error_code.as_deref(),
        Some("WEBDAV_UNSUPPORTED_SCHEMA_VERSION")
    );

    // 2. Upload valid space, then simulate network truncation & corruption on pull
    execute_init_or_join_space(
        dir.path(),
        WebDavInitOrJoinSpaceInput {
            mode: "create".into(),
            space_id: Some("sp_resilient".into()),
            device_name: "PC".into(),
            linked_profile_id: None,
            linked_region: None,
            linked_scopes: None,
            passphrase: None,
        },
    )
    .await
    .unwrap();

    let commit = execute_put_objects_and_commit(
        dir.path(),
        WebDavPutAndCommitInput {
            space_id: Some("sp_resilient".into()),
            expected_etag: None,
            manifest: WebDavManifest {
                schema_version: 1,
                space_id: "sp_resilient".into(),
                commit_id: "c1".into(),
                parent_commit_id: None,
                updated_at: "2026-06-01T00:00:00Z".into(),
                updated_by_device_id: "dev_1".into(),
                encryption_enabled: false,
                devices: BTreeMap::new(),
                objects: BTreeMap::new(),
                blobs: BTreeMap::new(),
            },
            objects: vec![WebDavPutObjectInput {
                object_id: "obj_settings".into(),
                revision: "rev_1".into(),
                category: "global_settings".into(),
                encrypted: false,
                deleted: false,
                payload: json!({ "theme": "dark", "language": "zh-CN" }),
            }],
            blobs: vec![],
        },
    )
    .await
    .unwrap();
    assert!(commit.committed);

    // Simulate mid-transfer truncation
    state.set_truncate_substring(Some("obj_settings"));
    let trunc_pull = execute_pull_staging_bundle(
        dir.path(),
        WebDavPullStagingInput {
            space_id: Some("sp_resilient".into()),
            ..Default::default()
        },
    )
    .await
    .unwrap();
    assert!(!trunc_pull.ok);
    assert_eq!(
        trunc_pull.error_code.as_deref(),
        Some("WEBDAV_NETWORK_ERROR"),
        "unexpected trunc_pull error: {:?}",
        trunc_pull.error
    );
    assert!(trunc_pull.objects.is_empty());
    state.set_truncate_substring(None);

    // Simulate remote bit-rot (SHA-256 mismatch)
    state.set_corrupt_substring(Some("obj_settings"));
    let corrupt_pull = execute_pull_staging_bundle(
        dir.path(),
        WebDavPullStagingInput {
            space_id: Some("sp_resilient".into()),
            ..Default::default()
        },
    )
    .await
    .unwrap();
    assert!(!corrupt_pull.ok);
    assert_eq!(
        corrupt_pull.error_code.as_deref(),
        Some("WEBDAV_INTEGRITY_ERROR")
    );
    state.set_corrupt_substring(None);

    // 3. Recovery points: create, list, restore, and verify integrity
    let rp_payload = json!({ "battleCount": 12, "settings": { "theme": "dark" } });
    let rp = create_recovery_point(
        dir.path(),
        WebDavCreateRecoveryPointInput {
            reason: "pre_first_sync".into(),
            summary: Some("Before joining sp_resilient".into()),
            item_count: 12,
            payload: rp_payload.clone(),
        },
    )
    .unwrap();
    let list = list_recovery_points(dir.path()).unwrap();
    assert_eq!(list.len(), 1);
    assert_eq!(list[0].id, rp.id);
    let restored = restore_recovery_point(dir.path(), &rp.id).unwrap();
    assert_eq!(restored.payload, rp_payload);

    // 4. Unbind: clearRemote=true without matching confirmSpaceId MUST fail
    let bad_unbind = execute_unbind(
        dir.path(),
        WebDavUnbindInput {
            clear_remote: true,
            confirm_space_id: Some("wrong_space".into()),
        },
    )
    .await
    .unwrap_err();
    assert!(bad_unbind.starts_with("WEBDAV_UNBIND_CONFIRMATION_REQUIRED"));
    assert!(state.has_file("dav/FGAA/v1/sp_resilient/manifest.json"));

    // Unbind with clearRemote=false clears local config & secrets, keeps remote & recovery points
    let local_unbind = execute_unbind(
        dir.path(),
        WebDavUnbindInput {
            clear_remote: false,
            confirm_space_id: None,
        },
    )
    .await
    .unwrap();
    assert!(local_unbind.unbound);
    assert!(!local_unbind.remote_cleared);
    assert!(state.has_file("dav/FGAA/v1/sp_resilient/manifest.json"));
    let cfg_after = get_config_view(dir.path()).unwrap();
    assert!(!cfg_after.enabled);
    assert!(!cfg_after.has_password);
    assert!(!cfg_after.has_passphrase);
    assert_eq!(list_recovery_points(dir.path()).unwrap().len(), 1);

    // Re-bind and unbind with explicit confirmSpaceId -> clears remote space
    configure_device(dir.path(), &url, "dav", Some("unlock-pass-777"));
    save_config_from_input(
        dir.path(),
        WebDavSaveConfigInput {
            space_id: Some(Some("sp_resilient".into())),
            ..Default::default()
        },
    )
    .unwrap();
    let remote_unbind = execute_unbind(
        dir.path(),
        WebDavUnbindInput {
            clear_remote: true,
            confirm_space_id: Some("sp_resilient".into()),
        },
    )
    .await
    .unwrap();
    assert!(remote_unbind.unbound);
    assert!(remote_unbind.remote_cleared);
    assert!(!state.has_file("dav/FGAA/v1/sp_resilient/manifest.json"));
}

#[test]
fn multi_scope_config_syncs_legacy_fields_and_hydrates_old_files() {
    let dir = tempdir().unwrap();

    // 1. Saving multiple scopes (CN + JP) populates linkedScopes and mirrors first to legacy fields.
    let saved = save_config_from_input(
        dir.path(),
        WebDavSaveConfigInput {
            linked_scopes: Some(vec![
                WebDavProfileScope {
                    profile_id: "prof_cn".into(),
                    region: "cn".into(),
                },
                WebDavProfileScope {
                    profile_id: "prof_jp".into(),
                    region: "JP".into(),
                },
                // Duplicate should be deduplicated
                WebDavProfileScope {
                    profile_id: "prof_cn".into(),
                    region: "CN".into(),
                },
            ]),
            ..Default::default()
        },
    )
    .unwrap();
    assert_eq!(saved.linked_scopes.len(), 2);
    assert_eq!(saved.linked_scopes[0].profile_id, "prof_cn");
    assert_eq!(saved.linked_scopes[0].region, "CN");
    assert_eq!(saved.linked_scopes[1].profile_id, "prof_jp");
    assert_eq!(saved.linked_scopes[1].region, "JP");
    assert_eq!(saved.linked_profile_id.as_deref(), Some("prof_cn"));
    assert_eq!(saved.linked_region.as_deref(), Some("CN"));

    // 2. Loading a legacy config JSON without `linkedScopes` hydrates `linkedScopes` automatically.
    let legacy_dir = tempdir().unwrap();
    let cfg_file = config_path(legacy_dir.path());
    std::fs::create_dir_all(cfg_file.parent().unwrap()).unwrap();
    std::fs::write(
        &cfg_file,
        serde_json::to_string_pretty(&json!({
            "version": 1,
            "enabled": true,
            "deviceId": "dev_legacy",
            "linkedProfileId": "prof_legacy",
            "linkedRegion": "JP"
        }))
        .unwrap(),
    )
    .unwrap();
    let hydrated = get_config_view(legacy_dir.path()).unwrap();
    assert_eq!(hydrated.linked_profile_id.as_deref(), Some("prof_legacy"));
    assert_eq!(hydrated.linked_region.as_deref(), Some("JP"));
    assert_eq!(
        hydrated.linked_scopes,
        vec![WebDavProfileScope {
            profile_id: "prof_legacy".into(),
            region: "JP".into(),
        }]
    );
}

#[tokio::test]
async fn wiki_localization_webdav_sync_includes_config_and_manual_revisions_excludes_subscription_servants_cache() {
    // Path eligibility checks
    assert!(is_webdav_syncable_wiki_localization_path("wiki-localization/config.json"));
    assert!(is_webdav_syncable_wiki_localization_path("data/fgaa/wiki-localization/config.json"));
    assert!(is_webdav_syncable_wiki_localization_path("chaldea-data/ai-translations/servant_100100.json"));
    assert!(is_webdav_syncable_wiki_localization_path("voice-asr/transcripts/svt_100100.json"));
    assert!(!is_webdav_syncable_wiki_localization_path(
        "wiki-localization/subscriptions/sub_abc/servants/svt_100100.json"
    ));
    assert!(!is_webdav_syncable_wiki_localization_path(
        "data/fgaa/wiki-localization/subscriptions/sub_abc/servants/svt_406200.json"
    ));
    assert!(!is_webdav_syncable_wiki_localization_path(
        "wiki-localization/subscriptions/sub_abc/entities/craftEssence_9400001.json"
    ));
    assert!(!is_webdav_syncable_wiki_localization_path(
        "wiki-localization/subscriptions/sub_abc/manifest-cache.json"
    ));
    assert!(!is_webdav_syncable_wiki_localization_path("wiki-localization/merged-index.json"));

    let (url, state) = spawn_mock_webdav(MockServerMode::FullConditionalWrite).await;
    let dev_a = tempdir().unwrap();
    let dev_b = tempdir().unwrap();
    configure_device(dev_a.path(), &url, "loc-sync", Some("loc-passphrase-1234"));
    configure_device(dev_b.path(), &url, "loc-sync", Some("loc-passphrase-1234"));

    // Setup Device A: subscription config + bulk servant cache + manual Chinese edit + manual Voice JP edit
    let mut cfg_a = crate::ugc::localization::WikiLocalizationConfigDocument::default();
    cfg_a.subscriptions.push(crate::ugc::localization::LocalizationRepoSubscriptionRecord {
        id: "sub_main".into(),
        name: "日服汉化主仓".into(),
        description: "Community repo".into(),
        enabled: true,
        priority: 0,
        repo_ref: crate::ugc::github::parse_github_repo_url(
            "https://github.com/TestOrg/fgo-wiki-loc",
        )
        .unwrap(),
        discussion_url: None,
        target_locale: "zh-CN".into(),
        enabled_modules: crate::ugc::localization::LocalizationModule::ALL.to_vec(),
        sync_scope: crate::ugc::localization::LocalizationSyncScope::MissingOfficialOnly,
        selected_servant_ids: None,
        auto_update_policy: crate::ugc::localization::LocalizationAutoUpdatePolicy::AutoApplySafe,
        tracking: crate::ugc::localization::LocalizationRepoTrackingState::default(),
        stats: crate::ugc::localization::LocalizationRepoStats::default(),
    });
    crate::ugc::localization::save_config_to_root(dev_a.path(), cfg_a).unwrap();

    // Write large bulk cache file under subscriptions/sub_main/servants/svt_100100.json
    let bulk_cache_path = crate::ugc::localization::subscription_servant_path(
        dev_a.path(),
        "sub_main",
        100100,
    );
    std::fs::create_dir_all(bulk_cache_path.parent().unwrap()).unwrap();
    std::fs::write(
        &bulk_cache_path,
        r#"{"schemaVersion":1,"kind":"fgaa.servantLocalizationPack","sentinel":"BULK_CACHE_MUST_NOT_SYNC"}"#,
    )
    .unwrap();

    // Write manual Chinese text revision & manual voice JP revision on Device A
    crate::chaldea_data::save_manual_translation_field_in_root(
        dev_a.path(),
        "servant",
        100100,
        "skill:1001:detail",
        Some("本机手改技能译文"),
    )
    .unwrap();
    crate::voice_asr::store::save_manual_revision(
        dev_a.path(),
        100100,
        "v_battle_1",
        "本機手動校正セリフ",
        None,
    )
    .unwrap();

    // Export sync payload on Device A
    let sync_payload = export_wiki_localization_sync_payload(dev_a.path()).unwrap();
    let payload_json = serde_json::to_value(&sync_payload).unwrap();
    let payload_str = serde_json::to_string(&payload_json).unwrap();
    assert!(!payload_str.contains("BULK_CACHE_MUST_NOT_SYNC"));
    assert!(sync_payload
        .included_paths
        .iter()
        .all(|p| !p.contains("subscriptions/")));
    assert_eq!(sync_payload.config.subscriptions.len(), 1);
    assert_eq!(
        sync_payload
            .manual_text_revisions
            .get("servant_100100")
            .and_then(|m| m.get("skill:1001:detail"))
            .map(String::as_str),
        Some("本机手改技能译文")
    );
    assert_eq!(sync_payload.voice_manual_revisions.len(), 1);

    // Upload to WebDAV space & verify forbidden wiki_localization_cache category is rejected
    let init_a = execute_init_or_join_space(
        dev_a.path(),
        WebDavInitOrJoinSpaceInput {
            mode: "create".into(),
            space_id: Some("sp_loc".into()),
            device_name: "PC".into(),
            linked_profile_id: None,
            linked_region: None,
            linked_scopes: None,
            passphrase: None,
        },
    )
    .await
    .unwrap();

    let forbidden_err = execute_put_objects_and_commit(
        dev_a.path(),
        WebDavPutAndCommitInput {
            space_id: Some("sp_loc".into()),
            expected_etag: None,
            manifest: WebDavManifest {
                schema_version: WEBDAV_SCHEMA_VERSION,
                space_id: "sp_loc".into(),
                commit_id: "c_bad".into(),
                parent_commit_id: None,
                updated_at: "2026-12-21T00:00:00Z".into(),
                updated_by_device_id: init_a.device_id.clone(),
                encryption_enabled: false,
                devices: BTreeMap::new(),
                objects: BTreeMap::new(),
                blobs: BTreeMap::new(),
            },
            objects: vec![WebDavPutObjectInput {
                object_id: "wiki_loc_cache_sub_main".into(),
                revision: "rev_1".into(),
                category: "wiki_localization_cache".into(),
                encrypted: false,
                deleted: false,
                payload: json!({ "bulk": "forbidden" }),
            }],
            blobs: vec![],
        },
    )
    .await
    .unwrap_err();
    assert!(forbidden_err.contains("WEBDAV_FORBIDDEN_SYNC_OBJECT"));

    // Valid commit of wiki_localization config + personal revisions
    let commit = execute_put_objects_and_commit(
        dev_a.path(),
        WebDavPutAndCommitInput {
            space_id: Some("sp_loc".into()),
            expected_etag: None,
            manifest: WebDavManifest {
                schema_version: WEBDAV_SCHEMA_VERSION,
                space_id: "sp_loc".into(),
                commit_id: "c_loc_1".into(),
                parent_commit_id: None,
                updated_at: "2026-12-21T00:00:00Z".into(),
                updated_by_device_id: init_a.device_id.clone(),
                encryption_enabled: false,
                devices: BTreeMap::new(),
                objects: BTreeMap::new(),
                blobs: BTreeMap::new(),
            },
            objects: vec![WebDavPutObjectInput {
                object_id: "wiki_localization_state".into(),
                revision: "rev_1".into(),
                category: "wiki_localization".into(),
                encrypted: false,
                deleted: false,
                payload: payload_json,
            }],
            blobs: vec![],
        },
    )
    .await
    .unwrap();
    assert!(commit.committed);
    let raw_remote = state
        .get_file_bytes("loc-sync/FGAA/v1/sp_loc/objects/wiki_localization_state/rev_1.json")
        .unwrap();
    assert!(!String::from_utf8_lossy(&raw_remote).contains("BULK_CACHE_MUST_NOT_SYNC"));

    // Device B joins, pulls, and imports
    execute_init_or_join_space(
        dev_b.path(),
        WebDavInitOrJoinSpaceInput {
            mode: "join".into(),
            space_id: Some("sp_loc".into()),
            device_name: "Android".into(),
            linked_profile_id: None,
            linked_region: None,
            linked_scopes: None,
            passphrase: None,
        },
    )
    .await
    .unwrap();
    let pulled = execute_pull_staging_bundle(
        dev_b.path(),
        WebDavPullStagingInput {
            space_id: Some("sp_loc".into()),
            ..Default::default()
        },
    )
    .await
    .unwrap();
    assert!(pulled.ok);
    let pulled_payload: crate::webdav::WikiLocalizationWebDavSyncPayload =
        serde_json::from_value(pulled.objects[0].payload.clone()).unwrap();
    let imported = import_wiki_localization_sync_payload(dev_b.path(), pulled_payload).unwrap();
    assert_eq!(imported.subscriptions_merged, 1);
    assert_eq!(imported.manual_text_fields_merged, 1);
    assert_eq!(imported.voice_revisions_imported, 1);

    // Verify Device B received config + manual revisions, and did NOT receive subscriptions/*/servants/*
    let cfg_b = crate::ugc::localization::load_config_from_root(dev_b.path()).unwrap();
    assert_eq!(cfg_b.subscriptions.len(), 1);
    assert_eq!(
        cfg_b.subscriptions[0].repo_ref.canonical_url,
        "https://github.com/TestOrg/fgo-wiki-loc"
    );
    assert!(!crate::ugc::localization::subscription_servant_path(
        dev_b.path(),
        "sub_main",
        100100
    )
    .exists());
    let resolved_b = crate::ugc::localization::resolve_servant_from_root(dev_b.path(), 100100).unwrap();
    assert_eq!(
        resolved_b.text_fields.get("skill:1001:detail").map(|f| f.text.as_str()),
        Some("本机手改技能译文")
    );
    assert_eq!(
        resolved_b.voice_transcripts.get("v_battle_1").map(|v| v.text_jp.as_str()),
        Some("本機手動校正セリフ")
    );
}
