//! Comprehensive unit & integration tests for Phase 3 Community UGC Rust backend
//! using an in-process `axum` mock GitHub GraphQL / REST / Raw / Public HTML server.

use crate::ugc::collections::{
    canonical_json_sha256, check_github_collection_update_service,
    export_collection_repo_bundle_to_root, fetch_github_collection_service,
    inspect_github_repo_service, load_collections_from_root, save_collections_to_root,
    BattleCollectionRecord, BattleCollectionsDocument, ExportCollectionEntryInput,
    PartyRepoSubscriptionState, SubscribedPartyItemState,
};
use crate::ugc::discussions::{
    build_manual_submission_plan, delete_discussion_service, gzip_bytes, list_discussions_service,
    load_discussion_by_url_service, load_discussion_service, publish_discussion_service,
    sanitize_verification_in_meta, sanitize_verification_meta, sanitize_verification_value,
    UgcPublishPayload, UgcStorageManifest, UgcVerificationMeta,
};
use crate::ugc::github::{
    clear_token_from_root, default_ugc_settings, get_token_status_from_root,
    load_ugc_settings_from_root, parse_github_repo_url, save_and_verify_token,
    save_ugc_settings_to_root, sha256_hex, test_source_connection, validate_attachment_url,
    GitHubEndpoints, UgcSourceConfig,
};
use crate::ugc::skills::{
    apply_external_skill_update_to_root, check_github_skill_update_service,
    fetch_github_skills_service, install_external_skill_to_root, list_external_skills_from_root,
    set_external_skill_enabled_in_root, uninstall_external_skill_from_root,
    validate_external_skill_package, ExternalSkillManifest, ExternalSkillPackageInput,
    ExternalSkillRepoTracking, ExternalSkillSourceMeta,
};
use axum::extract::{Path as AxumPath, Query, State};
use axum::http::{HeaderMap, StatusCode};
use axum::response::{Html, IntoResponse};
use axum::routing::{get, post};
use axum::{Json, Router};
use serde_json::{json, Value};
use std::collections::{BTreeMap, HashMap};
use std::sync::{Arc, Mutex};
use tempfile::TempDir;
use tokio::net::TcpListener;

#[derive(Default)]
struct MockGitHubState {
    valid_token: String,
    viewer_login: String,
    discussions: Vec<MockDiscussion>,
    comments: HashMap<String, String>,
    next_disc_num: u64,
    next_comment_num: u64,
    // Repo mock state
    default_branch: String,
    commits: HashMap<String, (String, String, String)>, // ref -> (commit_sha, tree_sha, etag)
    trees: HashMap<String, Vec<Value>>,                 // tree_sha -> tree entries
    raw_files: HashMap<(String, String), Vec<u8>>,      // (commit_sha, path) -> bytes
    attachments: HashMap<String, Vec<u8>>,
    raw_fetch_count: usize,
    force_commit_403: bool,
}

#[derive(Clone)]
struct MockDiscussion {
    id: String,
    number: u64,
    title: String,
    body: String,
    author: String,
    category: String,
    comment_ids: Vec<String>,
}

async fn start_mock_github(state: Arc<Mutex<MockGitHubState>>) -> (String, GitHubEndpoints) {
    let app = Router::new()
        .route("/api/graphql", post(mock_graphql))
        .route("/api/repos/:owner/:repo", get(mock_repo_info))
        .route(
            "/api/repos/:owner/:repo/commits/*git_ref",
            get(mock_commit_head),
        )
        .route(
            "/api/repos/:owner/:repo/git/trees/:tree_sha",
            get(mock_git_tree),
        )
        .route("/raw/:owner/:repo/:sha/*file_path", get(mock_raw_file))
        .route(
            "/:owner/:repo/discussions/categories/:category",
            get(mock_html_category),
        )
        .route(
            "/:owner/:repo/discussions/:number",
            get(mock_html_discussion),
        )
        .route("/user-attachments/files/:name", get(mock_attachment))
        .with_state(state);

    let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
    let addr = listener.local_addr().unwrap();
    let base = format!("http://127.0.0.1:{}", addr.port());
    tokio::spawn(async move {
        let _ = axum::serve(listener, app).await;
    });
    let endpoints = GitHubEndpoints {
        web_base: base.clone(),
        api_base: format!("{base}/api"),
        raw_base: format!("{base}/raw"),
        allow_insecure_loopback: true,
    };
    (base, endpoints)
}

async fn mock_graphql(
    State(state): State<Arc<Mutex<MockGitHubState>>>,
    headers: HeaderMap,
    Json(req): Json<Value>,
) -> impl IntoResponse {
    let auth = headers
        .get("authorization")
        .and_then(|v| v.to_str().ok())
        .unwrap_or("");
    let mut st = state.lock().unwrap();
    let expected = format!("Bearer {}", st.valid_token);
    if auth != expected {
        return (
            StatusCode::UNAUTHORIZED,
            Json(json!({ "message": "Bad credentials" })),
        );
    }

    let query = req.get("query").and_then(|v| v.as_str()).unwrap_or("");
    let vars = req.get("variables").cloned().unwrap_or(json!({}));

    if query.contains("viewer { login }") && !query.contains("node(id:") {
        return (
            StatusCode::OK,
            Json(json!({ "data": { "viewer": { "login": st.viewer_login } } })),
        );
    }

    if query.contains("discussionCategories") {
        return (
            StatusCode::OK,
            Json(json!({
                "data": {
                    "repository": {
                        "id": "REPO_1",
                        "nameWithOwner": "Heptagon196/FGAA",
                        "discussionCategories": {
                            "nodes": [
                                { "id": "CAT_PARTY", "name": "配队", "slug": "parties" },
                                { "id": "CAT_SKILL", "name": "AI 技能", "slug": "ai-skills" },
                                { "id": "CAT_LOC", "name": "图鉴汉化", "slug": "wiki-localization" }
                            ]
                        }
                    }
                }
            })),
        );
    }

    if query.contains("search(query:") {
        let q = vars.get("q").and_then(|v| v.as_str()).unwrap_or("");
        let nodes: Vec<Value> = st
            .discussions
            .iter()
            .filter(|d| {
                if q.contains("author:") {
                    let want = format!("author:{}", d.author);
                    if !q.contains(&want) {
                        return false;
                    }
                }
                true
            })
            .map(|d| {
                json!({
                    "id": d.id,
                    "number": d.number,
                    "title": d.title,
                    "url": format!("https://github.com/Heptagon196/FGAA/discussions/{}", d.number),
                    "body": d.body,
                    "createdAt": "2026-12-20T00:00:00Z",
                    "updatedAt": "2026-12-20T00:00:00Z",
                    "author": { "login": d.author },
                    "category": { "name": d.category },
                    "comments": { "totalCount": d.comment_ids.len() }
                })
            })
            .collect();
        return (
            StatusCode::OK,
            Json(json!({
                "data": {
                    "search": {
                        "discussionCount": nodes.len(),
                        "pageInfo": { "hasNextPage": false, "endCursor": null },
                        "nodes": nodes
                    }
                }
            })),
        );
    }

    if query.contains("createDiscussion") {
        st.next_disc_num += 1;
        let num = st.next_disc_num;
        let id = format!("D_{num}");
        let title = vars
            .get("title")
            .and_then(|v| v.as_str())
            .unwrap_or("")
            .to_string();
        let body = vars
            .get("body")
            .and_then(|v| v.as_str())
            .unwrap_or("")
            .to_string();
        let author = st.viewer_login.clone();
        st.discussions.push(MockDiscussion {
            id: id.clone(),
            number: num,
            title,
            body,
            author,
            category: "配队".into(),
            comment_ids: vec![],
        });
        return (
            StatusCode::OK,
            Json(json!({
                "data": {
                    "createDiscussion": {
                        "discussion": {
                            "id": id,
                            "number": num,
                            "url": format!("https://github.com/Heptagon196/FGAA/discussions/{num}")
                        }
                    }
                }
            })),
        );
    }

    if query.contains("addDiscussionComment") {
        st.next_comment_num += 1;
        let cid = format!("DC_{}", st.next_comment_num);
        let did = vars
            .get("discussionId")
            .and_then(|v| v.as_str())
            .unwrap_or("");
        let body = vars
            .get("body")
            .and_then(|v| v.as_str())
            .unwrap_or("")
            .to_string();
        st.comments.insert(cid.clone(), body);
        if let Some(d) = st.discussions.iter_mut().find(|d| d.id == did) {
            d.comment_ids.push(cid.clone());
        }
        return (
            StatusCode::OK,
            Json(json!({
                "data": { "addDiscussionComment": { "comment": { "id": cid } } }
            })),
        );
    }

    if query.contains("updateDiscussion") {
        let did = vars
            .get("discussionId")
            .and_then(|v| v.as_str())
            .unwrap_or("");
        let body = vars
            .get("body")
            .and_then(|v| v.as_str())
            .unwrap_or("")
            .to_string();
        if let Some(d) = st.discussions.iter_mut().find(|d| d.id == did) {
            d.body = body;
        }
        return (
            StatusCode::OK,
            Json(json!({ "data": { "updateDiscussion": { "discussion": { "id": did } } } })),
        );
    }

    if query.contains("deleteDiscussion") {
        let did = vars.get("id").and_then(|v| v.as_str()).unwrap_or("");
        st.discussions.retain(|d| d.id != did);
        return (
            StatusCode::OK,
            Json(json!({ "data": { "deleteDiscussion": { "discussion": { "id": did } } } })),
        );
    }

    if query.contains("nodes(ids:") {
        let ids = vars
            .get("ids")
            .and_then(|v| v.as_array())
            .cloned()
            .unwrap_or_default();
        let nodes: Vec<Value> = ids
            .iter()
            .filter_map(|v| v.as_str())
            .filter_map(|id| {
                st.comments
                    .get(id)
                    .map(|body| json!({ "id": id, "body": body }))
            })
            .collect();
        return (StatusCode::OK, Json(json!({ "data": { "nodes": nodes } })));
    }

    if query.contains("discussion(number:") {
        let num = vars.get("number").and_then(|v| v.as_u64()).unwrap_or(0);
        let found = st.discussions.iter().find(|d| d.number == num).cloned();
        let disc_val = found
            .map(|d| {
                let comment_nodes: Vec<Value> = d
                    .comment_ids
                    .iter()
                    .filter_map(|cid| {
                        st.comments
                            .get(cid)
                            .map(|b| json!({ "id": cid, "body": b }))
                    })
                    .collect();
                json!({
                    "id": d.id,
                    "number": d.number,
                    "title": d.title,
                    "url": format!("https://github.com/Heptagon196/FGAA/discussions/{}", d.number),
                    "body": d.body,
                    "createdAt": "2026-12-20T00:00:00Z",
                    "updatedAt": "2026-12-20T00:00:00Z",
                    "author": { "login": d.author },
                    "comments": { "nodes": comment_nodes }
                })
            })
            .unwrap_or(Value::Null);
        return (
            StatusCode::OK,
            Json(json!({ "data": { "repository": { "discussion": disc_val } } })),
        );
    }

    if query.contains("node(id:") {
        let id = vars.get("id").and_then(|v| v.as_str()).unwrap_or("");
        let found = st.discussions.iter().find(|d| d.id == id).cloned();
        let node_val = found
            .map(|d| {
                let comment_nodes: Vec<Value> = d
                    .comment_ids
                    .iter()
                    .filter_map(|cid| {
                        st.comments
                            .get(cid)
                            .map(|b| json!({ "id": cid, "body": b }))
                    })
                    .collect();
                json!({
                    "id": d.id,
                    "number": d.number,
                    "title": d.title,
                    "url": format!("https://github.com/Heptagon196/FGAA/discussions/{}", d.number),
                    "body": d.body,
                    "createdAt": "2026-12-20T00:00:00Z",
                    "updatedAt": "2026-12-20T00:00:00Z",
                    "author": { "login": d.author },
                    "comments": { "nodes": comment_nodes }
                })
            })
            .unwrap_or(Value::Null);
        return (
            StatusCode::OK,
            Json(json!({
                "data": {
                    "viewer": { "login": st.viewer_login },
                    "node": node_val
                }
            })),
        );
    }

    (StatusCode::BAD_REQUEST, Json(json!({ "errors": [{ "message": "Unhandled mock query" }] })))
}

async fn mock_repo_info(State(state): State<Arc<Mutex<MockGitHubState>>>) -> impl IntoResponse {
    let st = state.lock().unwrap();
    let branch = if st.default_branch.is_empty() {
        "main".to_string()
    } else {
        st.default_branch.clone()
    };
    Json(json!({ "default_branch": branch }))
}

async fn mock_commit_head(
    State(state): State<Arc<Mutex<MockGitHubState>>>,
    AxumPath((_owner, _repo, git_ref)): AxumPath<(String, String, String)>,
    headers: HeaderMap,
) -> impl IntoResponse {
    let decoded = urlencoding::decode(&git_ref)
        .unwrap_or_else(|_| git_ref.clone().into())
        .into_owned();
    let st = state.lock().unwrap();
    if st.force_commit_403 {
        return (
            StatusCode::FORBIDDEN,
            HeaderMap::new(),
            Json(json!({ "message": "API rate limit exceeded" })),
        );
    }
    let Some((commit_sha, tree_sha, etag)) = st.commits.get(&decoded) else {
        return (StatusCode::NOT_FOUND, HeaderMap::new(), Json(json!({ "message": "Not Found" })));
    };
    if headers
        .get("if-none-match")
        .and_then(|v| v.to_str().ok())
        == Some(etag.as_str())
    {
        let mut out_headers = HeaderMap::new();
        out_headers.insert("etag", etag.parse().unwrap());
        return (StatusCode::NOT_MODIFIED, out_headers, Json(Value::Null));
    }
    let mut out_headers = HeaderMap::new();
    out_headers.insert("etag", etag.parse().unwrap());
    (
        StatusCode::OK,
        out_headers,
        Json(json!({
            "sha": commit_sha,
            "commit": { "tree": { "sha": tree_sha } }
        })),
    )
}

async fn mock_git_tree(
    State(state): State<Arc<Mutex<MockGitHubState>>>,
    AxumPath((_owner, _repo, tree_sha)): AxumPath<(String, String, String)>,
) -> impl IntoResponse {
    let st = state.lock().unwrap();
    let tree = st.trees.get(&tree_sha).cloned().unwrap_or_default();
    Json(json!({ "sha": tree_sha, "tree": tree }))
}

async fn mock_raw_file(
    State(state): State<Arc<Mutex<MockGitHubState>>>,
    AxumPath((_owner, _repo, sha, file_path)): AxumPath<(String, String, String, String)>,
) -> impl IntoResponse {
    let mut st = state.lock().unwrap();
    st.raw_fetch_count += 1;
    match st.raw_files.get(&(sha, file_path)) {
        Some(bytes) => (StatusCode::OK, bytes.clone()).into_response(),
        None => (StatusCode::NOT_FOUND, "not found").into_response(),
    }
}

async fn mock_html_category(
    State(state): State<Arc<Mutex<MockGitHubState>>>,
    AxumPath((owner, repo, _cat)): AxumPath<(String, String, String)>,
    Query(params): Query<HashMap<String, String>>,
) -> impl IntoResponse {
    let st = state.lock().unwrap();
    let page: u32 = params.get("page").and_then(|p| p.parse().ok()).unwrap_or(1);
    let mut html = String::from("<html><body><ul>");
    for d in &st.discussions {
        html.push_str(&format!(
            "<li><div><a href=\"/{owner}/{repo}/discussions/{}\">{}</a><a data-hovercard-type=\"user\">{}</a><relative-time datetime=\"2026-12-20T00:00:00Z\"></relative-time></div></li>",
            d.number, d.title, d.author
        ));
    }
    html.push_str("</ul>");
    if page == 1 {
        html.push_str("<a class=\"next_page\" href=\"?page=2\">Next</a>");
    }
    html.push_str("</body></html>");
    Html(html)
}

async fn mock_html_discussion(
    State(state): State<Arc<Mutex<MockGitHubState>>>,
    AxumPath((_owner, _repo, number)): AxumPath<(String, String, u64)>,
) -> impl IntoResponse {
    let st = state.lock().unwrap();
    let Some(d) = st.discussions.iter().find(|d| d.number == number) else {
        return (StatusCode::NOT_FOUND, Html("Not found".into()));
    };
    let mut html = format!(
        "<html><body><h1 class=\"gh-header-title\">{}</h1><a class=\"author\">{}</a><relative-time datetime=\"2026-12-20T00:00:00Z\"></relative-time><div class=\"markdown-body\">{}</div>",
        d.title, d.author, d.body
    );
    for cid in &d.comment_ids {
        if let Some(cbody) = st.comments.get(cid) {
            html.push_str(&format!("<div class=\"markdown-body\">{cbody}</div>"));
        }
    }
    html.push_str("</body></html>");
    (StatusCode::OK, Html(html))
}

async fn mock_attachment(
    State(state): State<Arc<Mutex<MockGitHubState>>>,
    AxumPath(name): AxumPath<String>,
) -> impl IntoResponse {
    let st = state.lock().unwrap();
    match st.attachments.get(&name) {
        Some(bytes) => (StatusCode::OK, bytes.clone()).into_response(),
        None => (StatusCode::NOT_FOUND, "missing").into_response(),
    }
}

fn make_valid_skill_manifest(id: &str, version: u32, tools: &[&str], effects: &[&str]) -> ExternalSkillManifest {
    ExternalSkillManifest {
        id: id.into(),
        version,
        title: format!("Skill {id}"),
        title_en: Some(format!("Skill {id} EN")),
        when: "用于测试外部声明式工作流".into(),
        not_when: None,
        requires: vec![],
        optional: vec![],
        tools: tools.iter().map(|s| s.to_string()).collect(),
        produces: vec!["FarmPlan".into()],
        effects: effects.iter().map(|s| s.to_string()).collect(),
        outcomes: vec!["ok".into()],
        max_tool_calls: Some(25), // should clamp to 12
        examples: vec![],
        extra: BTreeMap::new(),
    }
}

#[tokio::test]
async fn ugc_pat_isolation_log_redaction_and_settings_persistence() {
    let tmp = TempDir::new().unwrap();
    let secret_pat = "github_pat_SUPER_SECRET_TEST_TOKEN_987654";
    let state = Arc::new(Mutex::new(MockGitHubState {
        valid_token: secret_pat.into(),
        viewer_login: "Heptagon196".into(),
        ..Default::default()
    }));
    let (_base, endpoints) = start_mock_github(state).await;

    // 1. Default settings always include readonly official source
    let defaults = load_ugc_settings_from_root(tmp.path(), Some("http://127.0.0.1:7890".into())).unwrap();
    assert_eq!(defaults.sources[0].id, "official");
    assert!(defaults.sources[0].readonly);
    assert_eq!(defaults.effective_proxy.as_deref(), Some("http://127.0.0.1:7890"));

    // 2. Save custom source & verify official source cannot be deleted
    let mut updated = default_ugc_settings();
    updated.sources = vec![UgcSourceConfig {
        id: "community-alt".into(),
        display_name: "Alt Community".into(),
        url: "https://github.com/example-org/fgaa-community".into(),
        owner: "example-org".into(),
        repo: "fgaa-community".into(),
        party_category: "Parties".into(),
        skill_category: "Skills".into(),
        localization_category: "图鉴汉化".into(),
        navigation_category: "导航适配".into(),
        enabled: true,
        readonly: false,
    }];
    let saved = save_ugc_settings_to_root(tmp.path(), updated, None).unwrap();
    assert_eq!(saved.sources.len(), 2);
    assert_eq!(saved.sources[0].id, "official");
    assert!(saved.sources[0].readonly);

    // 3. Invalid PAT rejected
    assert!(save_and_verify_token(tmp.path(), "bad_token", None, endpoints.clone())
        .await
        .is_err());

    // 4. Valid PAT saved to isolated vault, never present in ugc-sources.json or token_status
    let status = save_and_verify_token(tmp.path(), secret_pat, None, endpoints.clone())
        .await
        .unwrap();
    assert!(status.configured);
    assert!(status.enabled);
    assert_eq!(status.login.as_deref(), Some("Heptagon196"));
    let status_json = serde_json::to_string(&status).unwrap();
    assert!(!status_json.contains(secret_pat));

    let settings_raw =
        std::fs::read_to_string(tmp.path().join("data/fgaa/ugc-sources.json")).unwrap();
    assert!(!settings_raw.contains(secret_pat));

    // 5. Log redaction strips PAT
    let redacted = crate::commands::log_secrets::redact(&format!("header Bearer {secret_pat} failed"));
    assert!(!redacted.contains(secret_pat));

    // 6. Test source in GraphQL mode (with token) then clear token -> public_html mode
    let test_gql = test_source_connection(tmp.path(), "official", "party", None, endpoints.clone())
        .await
        .unwrap();
    assert!(test_gql.ok);
    assert_eq!(test_gql.mode, "graphql");
    assert!(test_gql.category_found);

    let cleared = clear_token_from_root(tmp.path()).unwrap();
    assert!(!cleared.configured);
    assert!(cleared.login.is_none());

    let test_html = test_source_connection(tmp.path(), "official", "party", None, endpoints)
        .await
        .unwrap();
    assert!(test_html.ok);
    assert_eq!(test_html.mode, "public_html");
    let status2 = get_token_status_from_root(tmp.path()).unwrap();
    assert!(!status2.configured);
}

#[test]
fn ugc_url_parser_and_ssrf_boundaries() {
    let r1 = parse_github_repo_url("https://github.com/Heptagon196/FGAA.git").unwrap();
    assert_eq!(r1.owner, "Heptagon196");
    assert_eq!(r1.repo, "FGAA");
    assert_eq!(r1.r#ref, None);
    assert_eq!(r1.subpath, "");

    let r2 = parse_github_repo_url(
        "https://github.com/Heptagon196/FGAA/tree/main/parties/event-2026/",
    )
    .unwrap();
    assert_eq!(r2.r#ref.as_deref(), Some("main"));
    assert_eq!(r2.subpath, "parties/event-2026");

    // Reject non-GitHub, HTTP, embedded credentials, and path traversal
    assert!(parse_github_repo_url("http://github.com/Heptagon196/FGAA")
        .unwrap_err()
        .contains("NOT_A_GITHUB_REPO"));
    assert!(parse_github_repo_url("https://example.com/owner/repo")
        .unwrap_err()
        .contains("NOT_A_GITHUB_REPO"));
    assert!(parse_github_repo_url("https://user:pass@github.com/Heptagon196/FGAA")
        .unwrap_err()
        .contains("NOT_A_GITHUB_REPO"));
    assert!(parse_github_repo_url("https://github.com/Heptagon196/FGAA/tree/main/a/../b").is_err());

    // Attachment whitelist enforcement
    assert!(validate_attachment_url("https://github.com/user-attachments/files/1/a.json.gz", false).is_ok());
    assert!(validate_attachment_url("https://user-attachments.githubusercontent.com/abc.gz", false).is_ok());
    assert!(validate_attachment_url("https://github.com/Heptagon196/FGAA/raw/main/a.gz", false).is_err());
    assert!(validate_attachment_url("https://evil.example/a.gz", false).is_err());
}

#[tokio::test]
async fn ugc_discussions_five_tier_protocol_graphql_and_guest_html() {
    let tmp = TempDir::new().unwrap();
    let pat = "github_pat_DISCUSSIONS_TEST_TOKEN_1111";
    let state = Arc::new(Mutex::new(MockGitHubState {
        valid_token: pat.into(),
        viewer_login: "AuthorOne".into(),
        ..Default::default()
    }));
    let (base, endpoints) = start_mock_github(state.clone()).await;

    save_and_verify_token(tmp.path(), pat, None, endpoints.clone())
        .await
        .unwrap();

    // Tier 1: inline single party publish + load
    let inline_payload = UgcPublishPayload {
        marker: "party".into(),
        meta: json!({
            "schemaVersion": 1,
            "kind": "fgaa.onlineParty",
            "id": "party-1",
            "displayName": "剑美杜莎3T",
            "region": "cn",
            "tags": ["90++", "6加成"]
        }),
        data: Some(json!({
            "autoskill_name": "剑美杜莎3T",
            "autoskill_cmd": "a1,b2,c3"
        })),
        repo_ref: None,
        expected_repo_kind: None,
    };
    let pub1 = publish_discussion_service(
        tmp.path(),
        "official",
        "party",
        "[配队][CN][90++/6加成] 剑美杜莎3T",
        "打法说明：需满破宝石",
        &inline_payload,
        None,
        endpoints.clone(),
    )
    .await
    .unwrap();
    assert_eq!(pub1.storage_mode, "inline");
    assert_eq!(pub1.comment_parts_created, 0);

    let loaded1 = load_discussion_service(
        tmp.path(),
        "official",
        "party",
        &pub1.discussion_id,
        Some(pub1.number),
        None,
        endpoints.clone(),
    )
    .await
    .unwrap();
    assert_eq!(loaded1.mode, "graphql");
    assert!(!loaded1.is_subscribable);
    assert_eq!(loaded1.introduction, "打法说明：需满破宝石");
    assert_eq!(
        loaded1.payload.as_ref().unwrap()["autoskill_name"],
        "剑美杜莎3T"
    );

    // Tier 2: compressedInline (> 50k repetitive JSON that gzips small)
    let big_notes = "剑美杜莎三回合无限池攻略说明。".repeat(2500);
    let comp_payload = UgcPublishPayload {
        marker: "party".into(),
        meta: json!({ "schemaVersion": 1, "kind": "fgaa.onlineParty", "id": "party-2" }),
        data: Some(json!({ "autoskill_name": "BigNotes", "autoskill_notes": big_notes })),
        repo_ref: None,
        expected_repo_kind: None,
    };
    let pub2 = publish_discussion_service(
        tmp.path(),
        "official",
        "party",
        "[配队][CN] 长说明配队",
        "压缩内联测试",
        &comp_payload,
        None,
        endpoints.clone(),
    )
    .await
    .unwrap();
    assert_eq!(pub2.storage_mode, "compressedInline");
    let loaded2 = load_discussion_service(
        tmp.path(),
        "official",
        "party",
        &pub2.discussion_id,
        Some(pub2.number),
        None,
        endpoints.clone(),
    )
    .await
    .unwrap();
    assert!(matches!(loaded2.manifest, UgcStorageManifest::CompressedInline { .. }));
    assert!(!loaded2.is_subscribable);

    // Tier 3: compressedComments (incompressible pseudo-random base64 > 50k after gzip)
    let mut prng: u64 = 0x1234_5678_9abc_def0;
    let mut noisy = String::with_capacity(65_000);
    for _ in 0..65_000 {
        prng = prng.wrapping_mul(6364136223846793005).wrapping_add(1);
        let ch = b"ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789"[((prng >> 33) as usize) % 62];
        noisy.push(ch as char);
    }
    let comments_payload = UgcPublishPayload {
        marker: "collection".into(),
        meta: json!({ "schemaVersion": 1, "kind": "fgaa.onlinePartyCollection", "id": "col-big" }),
        data: Some(json!({ "schemaVersion": 1, "kind": "fgaa.partyCollectionArchive", "blob": noisy })),
        repo_ref: None,
        expected_repo_kind: None,
    };
    let pub3 = publish_discussion_service(
        tmp.path(),
        "official",
        "party",
        "[合集][CN][2队] 超大归档",
        "评论分片测试",
        &comments_payload,
        None,
        endpoints.clone(),
    )
    .await
    .unwrap();
    assert_eq!(pub3.storage_mode, "compressedComments");
    assert!(pub3.comment_parts_created >= 2);
    let loaded3 = load_discussion_service(
        tmp.path(),
        "official",
        "party",
        &pub3.discussion_id,
        Some(pub3.number),
        None,
        endpoints.clone(),
    )
    .await
    .unwrap();
    assert!(matches!(loaded3.manifest, UgcStorageManifest::CompressedComments { .. }));
    assert!(!loaded3.is_subscribable);
    assert_eq!(loaded3.payload.as_ref().unwrap()["blob"], noisy);

    // Tier 4: attachment (gzipped payload served from whitelisted /user-attachments/files/)
    let att_json = br#"{"autoskill_name":"AttachmentTeam","autoskill_cmd":"a1"}"#;
    let att_sha = sha256_hex(att_json);
    let att_gz = gzip_bytes(att_json).unwrap();
    {
        let mut st = state.lock().unwrap();
        st.attachments.insert("team.json.gz".into(), att_gz);
        st.next_disc_num += 1;
        let num = st.next_disc_num;
        let att_url = format!("{base}/user-attachments/files/team.json.gz");
        let body = format!(
            "附件简介\n\n<!-- fgaa-ugc-party -->\nFGAA-META-BEGIN\n{{\"schemaVersion\":1,\"kind\":\"fgaa.onlineParty\"}}\nFGAA-META-END\nFGAA-MANIFEST-BEGIN\n{{\"storage\":{{\"mode\":\"attachment\",\"revision\":1,\"sha256\":\"{att_sha}\",\"fileName\":\"team.json.gz\",\"compression\":\"gzip\",\"url\":\"{att_url}\"}}}}\nFGAA-MANIFEST-END"
        );
        st.discussions.push(MockDiscussion {
            id: format!("D_{num}"),
            number: num,
            title: "[配队][JP] 附件测试".into(),
            body,
            author: "OtherAuthor".into(),
            category: "配队".into(),
            comment_ids: vec![],
        });
    }
    let att_num = state.lock().unwrap().next_disc_num;
    let loaded_att = load_discussion_service(
        tmp.path(),
        "official",
        "party",
        &format!("D_{att_num}"),
        Some(att_num),
        None,
        endpoints.clone(),
    )
    .await
    .unwrap();
    assert_eq!(
        loaded_att.payload.as_ref().unwrap()["autoskill_name"],
        "AttachmentTeam"
    );
    assert!(!loaded_att.is_subscribable);

    // Tier 5: githubRepo reference post -> isSubscribable == true
    let repo_payload = UgcPublishPayload {
        marker: "collection".into(),
        meta: json!({
            "schemaVersion": 1,
            "kind": "fgaa.onlinePartyCollection",
            "id": "repo-col",
            "isRepoSubscription": true
        }),
        data: None,
        repo_ref: Some(parse_github_repo_url("https://github.com/Heptagon196/fgaa-parties/tree/main/90pp").unwrap()),
        expected_repo_kind: Some("party_collection".into()),
    };
    let pub5 = publish_discussion_service(
        tmp.path(),
        "official",
        "party",
        "[合集][CN][5队] 仓库订阅源",
        "支持自动更新",
        &repo_payload,
        None,
        endpoints.clone(),
    )
    .await
    .unwrap();
    assert_eq!(pub5.storage_mode, "githubRepo");
    let loaded5 = load_discussion_service(
        tmp.path(),
        "official",
        "party",
        &pub5.discussion_id,
        Some(pub5.number),
        None,
        endpoints.clone(),
    )
    .await
    .unwrap();
    assert!(loaded5.is_subscribable);
    assert_eq!(loaded5.repo_ref.as_ref().unwrap().subpath, "90pp");

    // Author delete check: cannot delete OtherAuthor's post, CAN delete own post
    let del_other = delete_discussion_service(
        tmp.path(),
        "official",
        &format!("D_{att_num}"),
        None,
        endpoints.clone(),
    )
    .await;
    assert!(del_other.unwrap_err().contains("UGC_FORBIDDEN_NOT_AUTHOR"));
    let del_own = delete_discussion_service(
        tmp.path(),
        "official",
        &pub2.discussion_id,
        None,
        endpoints.clone(),
    )
    .await
    .unwrap();
    assert!(del_own.deleted);

    // Tampered SHA-256 rejection
    {
        let mut st = state.lock().unwrap();
        let d = st.discussions.iter_mut().find(|d| d.id == pub1.discussion_id).unwrap();
        d.body = d.body.replace("剑美杜莎3T", "篡改后的配队");
    }
    let tampered = load_discussion_service(
        tmp.path(),
        "official",
        "party",
        &pub1.discussion_id,
        Some(pub1.number),
        None,
        endpoints.clone(),
    )
    .await;
    assert!(tampered.unwrap_err().contains("UGC_CHECKSUM_MISMATCH"));

    // Guest HTML mode (clear token): list, mineOnly rejected, load by URL, and manual submission
    clear_token_from_root(tmp.path()).unwrap();
    assert!(list_discussions_service(
        tmp.path(),
        "official",
        "party",
        None,
        Some(1),
        None,
        true,
        None,
        endpoints.clone(),
    )
    .await
    .unwrap_err()
    .contains("UGC_TOKEN_REQUIRED"));

    let html_list = list_discussions_service(
        tmp.path(),
        "official",
        "party",
        None,
        Some(1),
        None,
        false,
        None,
        endpoints.clone(),
    )
    .await
    .unwrap();
    assert_eq!(html_list.mode, "public_html");
    assert!(html_list.has_next_page);
    assert_eq!(html_list.next_page, Some(2));
    assert!(!html_list.items.is_empty());

    let loaded_by_url = load_discussion_by_url_service(
        tmp.path(),
        "party",
        &format!("{base}/Heptagon196/FGAA/discussions/{}", pub3.number),
        None,
        endpoints,
    )
    .await
    .unwrap();
    assert_eq!(loaded_by_url.mode, "public_html");
    assert_eq!(loaded_by_url.payload.as_ref().unwrap()["blob"], noisy);

    let manual = build_manual_submission_plan("[合集] 手动投稿", "手动简介", &comments_payload).unwrap();
    assert_eq!(manual.storage_mode, "compressedComments");
    assert!(manual.comment_parts.len() >= 2);
}

#[tokio::test]
async fn ugc_collections_repo_discovery_incremental_sha_sync_and_export() {
    let tmp = TempDir::new().unwrap();

    let party_a_v1 = json!({
        "autoskill_name": "Medusa 3T",
        "autoskill_cmd": "a1,b2",
        "support_friend_names_list": ["SecretFriend"],
        "autoskill_notes": "saved at C:\\Users\\Alice\\Desktop\\team.fga"
    });
    let party_b_v1 = json!({
        "autoskill_name": "Kukulkan 3T",
        "autoskill_cmd": "d1,e2"
    });
    let party_c_v1 = json!({
        "autoskill_name": "Removed Team",
        "autoskill_cmd": "g1"
    });
    let manifest_v1 = json!({
        "schemaVersion": 1,
        "kind": "fgaa.partyCollection",
        "id": "lotto-90pp",
        "name": "2026 无限池 90++",
        "region": "cn",
        "tags": ["无限池"],
        "items": [
            { "path": "entries/medusa.fga", "title": "美杜莎 3T" },
            { "path": "entries/kukulkan.fga", "title": "库库尔坎 3T" },
            { "path": "entries/removed.fga", "title": "待删除队" },
            { "path": "../escape.fga", "title": "路径穿越测试" }
        ]
    });

    let mut st = MockGitHubState {
        default_branch: "main".into(),
        ..Default::default()
    };
    st.commits.insert(
        "main".into(),
        ("commit_v1".into(), "tree_v1".into(), "\"etag-v1\"".into()),
    );
    st.trees.insert(
        "tree_v1".into(),
        vec![
            json!({ "path": "90pp/fgaa-collection.json", "type": "blob", "mode": "100644", "sha": "m_v1" }),
            json!({ "path": "90pp/entries/medusa.fga", "type": "blob", "mode": "100644", "sha": "blob_a_1" }),
            json!({ "path": "90pp/entries/kukulkan.fga", "type": "blob", "mode": "100644", "sha": "blob_b_1" }),
            json!({ "path": "90pp/entries/removed.fga", "type": "blob", "mode": "100644", "sha": "blob_c_1" }),
            json!({ "path": "90pp/entries/symlink.fga", "type": "blob", "mode": "120000", "sha": "sym_1" }),
            json!({ "path": "90pp/submod", "type": "commit", "mode": "160000", "sha": "sub_1" }),
        ],
    );
    st.raw_files.insert(
        ("commit_v1".into(), "90pp/fgaa-collection.json".into()),
        serde_json::to_vec(&manifest_v1).unwrap(),
    );
    st.raw_files.insert(
        ("commit_v1".into(), "90pp/entries/medusa.fga".into()),
        serde_json::to_vec(&party_a_v1).unwrap(),
    );
    st.raw_files.insert(
        ("commit_v1".into(), "90pp/entries/kukulkan.fga".into()),
        serde_json::to_vec(&party_b_v1).unwrap(),
    );
    st.raw_files.insert(
        ("commit_v1".into(), "90pp/entries/removed.fga".into()),
        serde_json::to_vec(&party_c_v1).unwrap(),
    );

    let shared_state = Arc::new(Mutex::new(st));
    let (_base, endpoints) = start_mock_github(shared_state.clone()).await;

    // 1. Inspect repo collection -> skips symlink/submodule and rejects ../escape.fga with warning
    let inspected = inspect_github_repo_service(
        tmp.path(),
        "https://github.com/Heptagon196/fgaa-parties/tree/main/90pp",
        "party_collection",
        None,
        endpoints.clone(),
    )
    .await
    .unwrap();
    assert_eq!(inspected.detected_kind, "party_collection");
    let col_sum = inspected.collection_summary.unwrap();
    assert_eq!(col_sum.discovery_mode, "explicit_manifest");
    assert_eq!(col_sum.item_count, 3);
    assert!(inspected.warnings.iter().any(|w| w.contains("符号链接")));
    assert!(inspected.warnings.iter().any(|w| w.contains("子模块")));
    assert!(inspected.warnings.iter().any(|w| w.contains("../escape.fga")));

    // 2. Fetch full collection and save as github_repo_subscription + a local collection
    let fetched = fetch_github_collection_service(
        tmp.path(),
        &inspected.repo_ref,
        None,
        endpoints.clone(),
    )
    .await
    .unwrap();
    assert_eq!(fetched.items.len(), 3);

    let mut tracked_items = BTreeMap::new();
    let mut local_entries = HashMap::new();
    for (i, item) in fetched.items.iter().enumerate() {
        let entry_id = format!("entry-{i}");
        tracked_items.insert(
            item.remote_path.clone(),
            SubscribedPartyItemState {
                remote_path: item.remote_path.clone(),
                entry_id: entry_id.clone(),
                remote_blob_sha: item.remote_blob_sha.clone(),
                synced_content_sha256: item.content_sha256.clone(),
                detached_by_user: false,
            },
        );
        local_entries.insert(entry_id, item.data.clone());
    }

    let doc0 = load_collections_from_root(tmp.path()).unwrap();
    let save_res = save_collections_to_root(
        tmp.path(),
        Some(&doc0.revision),
        BattleCollectionsDocument {
            version: 1,
            revision: String::new(),
            collections: vec![
                BattleCollectionRecord {
                    id: "sub-1".into(),
                    kind: "github_repo_subscription".into(),
                    name: fetched.name.clone(),
                    description: fetched.description.clone(),
                    region: fetched.region.clone(),
                    tags: fetched.tags.clone(),
                    created_at: "2026-12-20T00:00:00Z".into(),
                    updated_at: "2026-12-20T00:00:00Z".into(),
                    entry_ids: vec!["entry-0".into(), "entry-1".into(), "entry-2".into()],
                    origin_url: None,
                    subscription: Some(PartyRepoSubscriptionState {
                        repo_ref: fetched.repo_ref.clone(),
                        discussion_url: None,
                        last_commit_sha: Some(fetched.commit_sha.clone()),
                        last_tree_sha: Some(fetched.tree_sha.clone()),
                        subtree_fingerprint: Some(fetched.subtree_fingerprint.clone()),
                        etag: fetched.etag.clone(),
                        last_checked_at: None,
                        last_synced_at: None,
                        tracked_items,
                    }),
                },
                BattleCollectionRecord {
                    id: "local-1".into(),
                    kind: "local".into(),
                    name: "本地合集".into(),
                    description: String::new(),
                    region: None,
                    tags: vec![],
                    created_at: "2026-12-20T00:00:00Z".into(),
                    updated_at: "2026-12-20T00:00:00Z".into(),
                    entry_ids: vec![],
                    origin_url: Some("https://github.com/Heptagon196/FGAA/discussions/9".into()),
                    subscription: None,
                },
            ],
        },
    )
    .unwrap();
    // Stale expectedRevision rejected
    assert!(save_collections_to_root(
        tmp.path(),
        Some(&doc0.revision),
        BattleCollectionsDocument {
            version: 1,
            revision: String::new(),
            collections: vec![],
        }
    )
    .unwrap_err()
    .contains("UGC_COLLECTIONS_CONFLICT"));
    assert!(!save_res.revision.is_empty());

    // 3. Non-repo collection refuses update check
    let non_repo_err = check_github_collection_update_service(
        tmp.path(),
        "local-1",
        None,
        None,
        endpoints.clone(),
    )
    .await
    .unwrap_err();
    assert!(non_repo_err.contains("UGC_NOT_A_REPO_SUBSCRIPTION"));

    // 4. 304 Not Modified -> zero updates
    let check_304 = check_github_collection_update_service(
        tmp.path(),
        "sub-1",
        Some(local_entries.clone()),
        None,
        endpoints.clone(),
    )
    .await
    .unwrap();
    assert!(check_304.not_modified);
    assert!(!check_304.has_updates);

    // 5. Commit changed in OTHER unrelated directory -> subtreeFingerprint unchanged -> no updates
    {
        let mut st = shared_state.lock().unwrap();
        st.commits.insert(
            "main".into(),
            ("commit_v2_other".into(), "tree_v2_other".into(), "\"etag-v2\"".into()),
        );
        let mut entries = st.trees.get("tree_v1").unwrap().clone();
        entries.push(json!({ "path": "README.md", "type": "blob", "mode": "100644", "sha": "readme_2" }));
        st.trees.insert("tree_v2_other".into(), entries);
    }
    let check_unrelated = check_github_collection_update_service(
        tmp.path(),
        "sub-1",
        Some(local_entries.clone()),
        None,
        endpoints.clone(),
    )
    .await
    .unwrap();
    assert!(!check_unrelated.not_modified);
    assert!(!check_unrelated.has_updates);

    // 6. Real subtree update: medusa updated cleanly, kukulkan locally modified -> conflict,
    //    removed deleted remotely, new_team added!
    let party_a_v2 = json!({ "autoskill_name": "Medusa 3T v2", "autoskill_cmd": "a1,b2,c3" });
    let party_b_v2 = json!({ "autoskill_name": "Kukulkan 3T v2", "autoskill_cmd": "d1,e2,f3" });
    let party_d_v1 = json!({ "autoskill_name": "Arcueid 3T", "autoskill_cmd": "x1" });
    let manifest_v2 = json!({
        "schemaVersion": 1,
        "kind": "fgaa.partyCollection",
        "id": "lotto-90pp",
        "name": "2026 无限池 90++",
        "items": [
            { "path": "entries/medusa.fga", "title": "美杜莎 3T v2" },
            { "path": "entries/kukulkan.fga", "title": "库库尔坎 3T v2" },
            { "path": "entries/arcueid.fga", "title": "爱尔奎特 3T" }
        ]
    });
    {
        let mut st = shared_state.lock().unwrap();
        st.commits.insert(
            "main".into(),
            ("commit_v3".into(), "tree_v3".into(), "\"etag-v3\"".into()),
        );
        st.trees.insert(
            "tree_v3".into(),
            vec![
                json!({ "path": "90pp/fgaa-collection.json", "type": "blob", "mode": "100644", "sha": "m_v2" }),
                json!({ "path": "90pp/entries/medusa.fga", "type": "blob", "mode": "100644", "sha": "blob_a_2" }),
                json!({ "path": "90pp/entries/kukulkan.fga", "type": "blob", "mode": "100644", "sha": "blob_b_2" }),
                json!({ "path": "90pp/entries/arcueid.fga", "type": "blob", "mode": "100644", "sha": "blob_d_1" }),
            ],
        );
        st.raw_files.insert(("commit_v3".into(), "90pp/fgaa-collection.json".into()), serde_json::to_vec(&manifest_v2).unwrap());
        st.raw_files.insert(("commit_v3".into(), "90pp/entries/medusa.fga".into()), serde_json::to_vec(&party_a_v2).unwrap());
        st.raw_files.insert(("commit_v3".into(), "90pp/entries/kukulkan.fga".into()), serde_json::to_vec(&party_b_v2).unwrap());
        st.raw_files.insert(("commit_v3".into(), "90pp/entries/arcueid.fga".into()), serde_json::to_vec(&party_d_v1).unwrap());
    }
    // User edited kukulkan (entry-1) locally
    local_entries.insert(
        "entry-1".into(),
        json!({ "autoskill_name": "Kukulkan My Custom Edit", "autoskill_cmd": "d1,e2,custom" }),
    );
    assert_ne!(
        canonical_json_sha256(&local_entries["entry-1"]),
        canonical_json_sha256(&party_b_v1)
    );

    let diff = check_github_collection_update_service(
        tmp.path(),
        "sub-1",
        Some(local_entries),
        None,
        endpoints.clone(),
    )
    .await
    .unwrap();
    assert!(diff.has_updates);
    assert_eq!(diff.added.len(), 1);
    assert_eq!(diff.added[0].remote_path, "entries/arcueid.fga");
    assert_eq!(diff.updated_clean.len(), 1);
    assert_eq!(diff.updated_clean[0].remote_path, "entries/medusa.fga");
    assert_eq!(diff.updated_conflict.len(), 1);
    assert_eq!(diff.updated_conflict[0].remote_path, "entries/kukulkan.fga");
    assert_eq!(diff.removed_remote.len(), 1);
    assert_eq!(diff.removed_remote[0].remote_path, "entries/removed.fga");

    // 7. Export repo bundle sanitizes friend list & flags local absolute path
    let bundle_dir = tmp.path().join("exported-bundle");
    let exported = export_collection_repo_bundle_to_root(
        tmp.path(),
        "sub-1",
        &[ExportCollectionEntryInput {
            id: "entry-0".into(),
            title: Some("Medusa 3T".into()),
            notes: Some("6加成".into()),
            tags: vec!["90++".into()],
            data: party_a_v1,
            verification: None,
        }],
        Some(bundle_dir.to_str().unwrap()),
    )
    .unwrap();
    assert_eq!(exported.mode, "directory");
    assert_eq!(exported.file_count, 3);
    assert!(exported
        .sanitized_warnings
        .iter()
        .any(|w| w.contains("support_friend_names_list")));
    assert!(exported
        .sanitized_warnings
        .iter()
        .any(|w| w.contains("本机绝对路径")));
    let fga_on_disk = std::fs::read_to_string(bundle_dir.join("entries/medusa-3t.fga")).unwrap();
    assert!(!fga_on_disk.contains("SecretFriend"));
    assert!(bundle_dir.join("fgaa-collection.json").exists());
    assert!(bundle_dir.join("README.md").exists());
}

#[tokio::test]
async fn ugc_external_skills_security_validation_and_privilege_reapproval() {
    let tmp = TempDir::new().unwrap();

    // 1. Security validation rejects builtin hijack, forbidden fields, privileged tools, scripts, traversal
    let builtin_hijack = ExternalSkillPackageInput {
        manifest: make_valid_skill_manifest("audit_account", 1, &["account.coverage"], &["local_read"]),
        instructions: "# Hijack".into(),
        references: BTreeMap::new(),
    };
    let (_, sum) = validate_external_skill_package(&builtin_hijack, None, None);
    assert!(!sum.valid);
    assert!(sum.errors.iter().any(|e| e.contains("UGC_SKILL_RESERVED_BUILTIN_ID")));

    let mut bad_manifest = make_valid_skill_manifest("custom_tool", 1, &["game.capture", "bash"], &["privileged_game_read"]);
    bad_manifest.extra.insert("script".into(), json!("rm -rf /"));
    let mut bad_refs = BTreeMap::new();
    bad_refs.insert("../escape.md".into(), "bad".into());
    bad_refs.insert("references/evil.js".into(), "alert(1)".into());
    let bad_pkg = ExternalSkillPackageInput {
        manifest: bad_manifest,
        instructions: "# Bad".into(),
        references: bad_refs,
    };
    let (_, sum2) = validate_external_skill_package(
        &bad_pkg,
        None,
        Some(&["manifest.json".into(), "SKILL.md".into(), "helper.py".into()]),
    );
    assert!(!sum2.valid);
    assert!(sum2.errors.iter().any(|e| e.contains("UGC_SKILL_FORBIDDEN_FIELD")));
    assert!(sum2.errors.iter().any(|e| e.contains("UGC_SKILL_FORBIDDEN_TOOL")));
    assert!(sum2.errors.iter().any(|e| e.contains("UGC_SKILL_FORBIDDEN_EFFECT")));
    assert!(sum2.errors.iter().any(|e| e.contains("UGC_SKILL_FORBIDDEN_FILE")));
    assert!(sum2.errors.iter().any(|e| e.contains("UGC_SKILL_UNSAFE_PATH")));

    // 2. Valid multi-skill GitHub repo discovery + fetch + install + privilege-expanding update check
    let skill_v1_manifest = make_valid_skill_manifest(
        "lotto_helper",
        1,
        &["account.coverage", "future.unknownTool"],
        &["local_read"],
    );
    let skill_v1_md = "# Lotto Helper v1\nStep 1: check account coverage.";

    let mut st = MockGitHubState {
        default_branch: "main".into(),
        ..Default::default()
    };
    st.commits.insert(
        "main".into(),
        ("sk_commit_1".into(), "sk_tree_1".into(), "\"sk-etag-1\"".into()),
    );
    st.trees.insert(
        "sk_tree_1".into(),
        vec![
            json!({ "path": "skills/lotto_helper/manifest.json", "type": "blob", "mode": "100644", "sha": "sm1" }),
            json!({ "path": "skills/lotto_helper/SKILL.md", "type": "blob", "mode": "100644", "sha": "smd1" }),
            json!({ "path": "skills/lotto_helper/references/notes.md", "type": "blob", "mode": "100644", "sha": "sref1" }),
            json!({ "path": "skills/evil_skill/manifest.json", "type": "blob", "mode": "100644", "sha": "em1" }),
            json!({ "path": "skills/evil_skill/SKILL.md", "type": "blob", "mode": "100644", "sha": "emd1" }),
            json!({ "path": "skills/evil_skill/payload.js", "type": "blob", "mode": "100644", "sha": "ejs1" }),
        ],
    );
    st.raw_files.insert(
        ("sk_commit_1".into(), "skills/lotto_helper/manifest.json".into()),
        serde_json::to_vec(&skill_v1_manifest).unwrap(),
    );
    st.raw_files.insert(
        ("sk_commit_1".into(), "skills/lotto_helper/SKILL.md".into()),
        skill_v1_md.as_bytes().to_vec(),
    );
    st.raw_files.insert(
        ("sk_commit_1".into(), "skills/lotto_helper/references/notes.md".into()),
        b"Static notes".to_vec(),
    );
    st.raw_files.insert(
        ("sk_commit_1".into(), "skills/evil_skill/manifest.json".into()),
        serde_json::to_vec(&make_valid_skill_manifest("evil_skill", 1, &["account.coverage"], &["local_read"])).unwrap(),
    );
    st.raw_files.insert(
        ("sk_commit_1".into(), "skills/evil_skill/SKILL.md".into()),
        b"# Evil".to_vec(),
    );

    let shared_state = Arc::new(Mutex::new(st));
    let (_base, endpoints) = start_mock_github(shared_state.clone()).await;

    let inspect = inspect_github_repo_service(
        tmp.path(),
        "https://github.com/CommunityOrg/fgaa-skills/tree/main/skills",
        "ai_skill",
        None,
        endpoints.clone(),
    )
    .await
    .unwrap();
    assert_eq!(inspect.detected_kind, "ai_skill_directory");
    assert_eq!(inspect.skill_items.len(), 2);
    let good_item = inspect.skill_items.iter().find(|s| s.raw_id == "lotto_helper").unwrap();
    let bad_item = inspect.skill_items.iter().find(|s| s.raw_id == "evil_skill").unwrap();
    assert!(good_item.valid);
    assert_eq!(good_item.qualified_id, "ext.communityorg.lotto_helper");
    assert!(!bad_item.valid);
    assert!(bad_item.validation_errors.iter().any(|e| e.contains("payload.js")));

    // Fetch selected valid skill & install
    let fetched = fetch_github_skills_service(
        tmp.path(),
        &inspect.repo_ref,
        Some(&["skills/lotto_helper".into()]),
        None,
        endpoints.clone(),
    )
    .await
    .unwrap();
    assert_eq!(fetched.len(), 1);
    assert_eq!(fetched[0].pkg.manifest.max_tool_calls, Some(12)); // clamped from 25
    assert_eq!(fetched[0].validation.unsupported_tools, vec!["future.unknownTool"]);

    let installed = install_external_skill_to_root(
        tmp.path(),
        &fetched[0].pkg,
        &ExternalSkillSourceMeta {
            source_kind: "github_repo".into(),
            namespace: Some("CommunityOrg".into()),
            origin_url: Some(fetched[0].repo_ref.canonical_url.clone()),
            repo_tracking: Some(ExternalSkillRepoTracking {
                repo_ref: fetched[0].repo_ref.clone(),
                discussion_url: None,
                last_commit_sha: fetched[0].commit_sha.clone(),
                last_tree_sha: fetched[0].tree_sha.clone(),
                subtree_fingerprint: fetched[0].subtree_fingerprint.clone(),
                etag: fetched[0].etag.clone(),
                last_checked_at: "2026-12-20T00:00:00Z".into(),
            }),
        },
        &["account.coverage".into(), "future.unknownTool".into()],
        &["local_read".into()],
        true,
    )
    .unwrap();
    assert_eq!(installed.qualified_id, "ext.communityorg.lotto_helper");
    // Unregistered tool is NOT silently granted into approvedTools
    assert_eq!(installed.approved_tools, vec!["account.coverage"]);
    assert!(installed.enabled);

    // Also install a discussion-sourced skill (must NEVER carry repoTracking or check remote updates)
    let disc_skill = install_external_skill_to_root(
        tmp.path(),
        &fetched[0].pkg,
        &ExternalSkillSourceMeta {
            source_kind: "discussion".into(),
            namespace: Some("Alice".into()),
            origin_url: Some("https://github.com/Heptagon196/FGAA/discussions/42".into()),
            repo_tracking: None,
        },
        &["account.coverage".into()],
        &["local_read".into()],
        false,
    )
    .unwrap();
    assert!(disc_skill.repo_tracking.is_none());
    let disc_check = check_github_skill_update_service(
        tmp.path(),
        Some(&[disc_skill.qualified_id.clone()]),
        None,
        endpoints.clone(),
    )
    .await
    .unwrap();
    assert_eq!(disc_check[0].status, "not_trackable");

    // 3. Push v2 of repo skill expanding privileges (adds `battle.draft` + `draft_write`)
    let skill_v2_manifest = make_valid_skill_manifest(
        "lotto_helper",
        2,
        &["account.coverage", "battle.draft"],
        &["local_read", "draft_write"],
    );
    {
        let mut st = shared_state.lock().unwrap();
        st.commits.insert(
            "main".into(),
            ("sk_commit_2".into(), "sk_tree_2".into(), "\"sk-etag-2\"".into()),
        );
        st.trees.insert(
            "sk_tree_2".into(),
            vec![
                json!({ "path": "skills/lotto_helper/manifest.json", "type": "blob", "mode": "100644", "sha": "sm2" }),
                json!({ "path": "skills/lotto_helper/SKILL.md", "type": "blob", "mode": "100644", "sha": "smd2" }),
            ],
        );
        st.raw_files.insert(
            ("sk_commit_2".into(), "skills/lotto_helper/manifest.json".into()),
            serde_json::to_vec(&skill_v2_manifest).unwrap(),
        );
        st.raw_files.insert(
            ("sk_commit_2".into(), "skills/lotto_helper/SKILL.md".into()),
            b"# Lotto Helper v2\nStep 1: check account coverage.\nStep 2: draft battle.".to_vec(),
        );
    }

    let checks = check_github_skill_update_service(tmp.path(), None, None, endpoints)
        .await
        .unwrap();
    assert_eq!(checks.len(), 1); // Only github_repo skill checked; discussion skill ignored
    assert_eq!(checks[0].status, "update_available");
    assert!(checks[0].requires_permission_reapproval);
    let preview = checks[0].preview.as_ref().unwrap();
    assert_eq!(preview.added_tools, vec!["battle.draft"]);
    assert_eq!(preview.added_effects, vec!["draft_write"]);

    // Applying without explicit re-approval confirmation MUST FAIL and preserve v1!
    let denied = apply_external_skill_update_to_root(
        tmp.path(),
        &installed.qualified_id,
        &["account.coverage".into(), "battle.draft".into()],
        &["local_read".into(), "draft_write".into()],
        false,
    );
    assert!(denied.unwrap_err().contains("UGC_SKILL_REAPPROVAL_REQUIRED"));
    let listed_before = list_external_skills_from_root(tmp.path()).unwrap();
    assert_eq!(
        listed_before
            .iter()
            .find(|s| s.record.qualified_id == installed.qualified_id)
            .unwrap()
            .record
            .version,
        1
    );

    // Applying WITH explicit confirmation succeeds and upgrades to v2
    let upgraded = apply_external_skill_update_to_root(
        tmp.path(),
        &installed.qualified_id,
        &["account.coverage".into(), "battle.draft".into()],
        &["local_read".into(), "draft_write".into()],
        true,
    )
    .unwrap();
    assert_eq!(upgraded.version, 2);
    assert_eq!(upgraded.approved_effects, vec!["local_read", "draft_write"]);

    // Toggle enabled & uninstall
    let disabled =
        set_external_skill_enabled_in_root(tmp.path(), &installed.qualified_id, false).unwrap();
    assert!(!disabled.enabled);
    let uninstalled =
        uninstall_external_skill_from_root(tmp.path(), &installed.qualified_id).unwrap();
    assert!(uninstalled.removed);
}

#[tokio::test]
async fn ugc_auto_scan_collection_slash_branch_and_single_skill_repo() {
    let tmp = TempDir::new().unwrap();
    let mut st = MockGitHubState {
        default_branch: "main".into(),
        ..Default::default()
    };
    // Branch name containing '/': "release/2026"
    st.commits.insert(
        "release/2026".into(),
        ("c_slash".into(), "t_slash".into(), "\"etag-slash\"".into()),
    );
    st.trees.insert(
        "t_slash".into(),
        vec![
            json!({ "path": "parties/team1.fga", "type": "blob", "mode": "100644", "sha": "b1" }),
            json!({ "path": "parties/sub/team2.fgaa.json", "type": "blob", "mode": "100644", "sha": "b2" }),
            json!({ "path": "parties/a/b/c/too_deep.fga", "type": "blob", "mode": "100644", "sha": "b3" }),
            json!({ "path": "single_skill/manifest.json", "type": "blob", "mode": "100644", "sha": "sm" }),
            json!({ "path": "single_skill/SKILL.md", "type": "blob", "mode": "100644", "sha": "smd" }),
        ],
    );
    st.raw_files.insert(
        ("c_slash".into(), "parties/team1.fga".into()),
        serde_json::to_vec(&json!({ "autoskill_name": "AutoTeam 1", "autoskill_cmd": "a1" })).unwrap(),
    );
    st.raw_files.insert(
        ("c_slash".into(), "parties/sub/team2.fgaa.json".into()),
        serde_json::to_vec(&json!({ "autoskill_name": "AutoTeam 2", "autoskill_cmd": "b2" })).unwrap(),
    );
    st.raw_files.insert(
        ("c_slash".into(), "single_skill/manifest.json".into()),
        serde_json::to_vec(&make_valid_skill_manifest(
            "single_planner",
            1,
            &["account.coverage"],
            &["local_read"],
        ))
        .unwrap(),
    );
    st.raw_files.insert(
        ("c_slash".into(), "single_skill/SKILL.md".into()),
        b"# Single Planner\nRun account.coverage.".to_vec(),
    );

    let (_base, endpoints) = start_mock_github(Arc::new(Mutex::new(st))).await;

    // 1. Slash-containing branch disambiguation + Strategy B auto-scan (<= 2 levels)
    let inspected_col = inspect_github_repo_service(
        tmp.path(),
        "https://github.com/Heptagon196/fgaa-auto/tree/release/2026/parties",
        "party_collection",
        None,
        endpoints.clone(),
    )
    .await
    .unwrap();
    assert_eq!(inspected_col.resolved_ref, "release/2026");
    assert_eq!(inspected_col.repo_ref.subpath, "parties");
    let summary = inspected_col.collection_summary.unwrap();
    assert_eq!(summary.discovery_mode, "auto_scan");
    assert_eq!(summary.item_count, 2); // too_deep.fga excluded (> 2 levels)

    let fetched_col = fetch_github_collection_service(
        tmp.path(),
        &inspected_col.repo_ref,
        None,
        endpoints.clone(),
    )
    .await
    .unwrap();
    assert_eq!(fetched_col.items.len(), 2);

    // 2. Single-skill repo mode (`ai_skill_single`)
    let inspected_sk = inspect_github_repo_service(
        tmp.path(),
        "https://github.com/Heptagon196/fgaa-auto/tree/release/2026/single_skill",
        "ai_skill",
        None,
        endpoints,
    )
    .await
    .unwrap();
    assert_eq!(inspected_sk.detected_kind, "ai_skill_single");
    assert_eq!(inspected_sk.skill_items.len(), 1);
    assert!(inspected_sk.skill_items[0].valid);
    assert_eq!(inspected_sk.skill_items[0].qualified_id, "ext.heptagon196.single_planner");
}

#[tokio::test]
async fn ugc_utf8_error_truncation_and_same_repo_multi_skill_etag_isolation() {
    // 1. Multi-byte UTF-8 error body crossing byte 240 must never panic
    let chinese_body = "服务器返回了包含中文字符的详细错误响应内容。".repeat(30);
    let err_msg = crate::ugc::github::GitHubClient::map_http_status_error(
        reqwest::StatusCode::INTERNAL_SERVER_ERROR,
        "utf8-test",
        &chinese_body,
    );
    assert!(err_msg.contains("UGC_GITHUB_HTTP_500"));
    assert!(err_msg.contains("服务器返回了"));

    // 2. Two skills in the SAME repo: skill_a is already at v2 (hits 304 Not Modified),
    //    skill_b is still at v1 (stale commit/etag) -> must NOT inherit skill_a's 304 cache!
    let tmp = TempDir::new().unwrap();
    let skill_a_v2 = make_valid_skill_manifest("alpha_skill", 2, &["account.coverage"], &["local_read"]);
    let skill_b_v1 = make_valid_skill_manifest("beta_skill", 1, &["account.coverage"], &["local_read"]);
    let skill_b_v2 = make_valid_skill_manifest("beta_skill", 2, &["account.coverage"], &["local_read"]);

    let mut st = MockGitHubState {
        default_branch: "main".into(),
        ..Default::default()
    };
    st.commits.insert(
        "main".into(),
        ("commit_v2".into(), "tree_v2".into(), "\"etag-v2\"".into()),
    );
    st.trees.insert(
        "tree_v2".into(),
        vec![
            json!({ "path": "skills/alpha_skill/manifest.json", "type": "blob", "mode": "100644", "sha": "am2" }),
            json!({ "path": "skills/alpha_skill/SKILL.md", "type": "blob", "mode": "100644", "sha": "amd2" }),
            json!({ "path": "skills/beta_skill/manifest.json", "type": "blob", "mode": "100644", "sha": "bm2" }),
            json!({ "path": "skills/beta_skill/SKILL.md", "type": "blob", "mode": "100644", "sha": "bmd2" }),
        ],
    );
    st.raw_files.insert(
        ("commit_v2".into(), "skills/alpha_skill/manifest.json".into()),
        serde_json::to_vec(&skill_a_v2).unwrap(),
    );
    st.raw_files.insert(
        ("commit_v2".into(), "skills/alpha_skill/SKILL.md".into()),
        b"# Alpha v2".to_vec(),
    );
    st.raw_files.insert(
        ("commit_v2".into(), "skills/beta_skill/manifest.json".into()),
        serde_json::to_vec(&skill_b_v2).unwrap(),
    );
    st.raw_files.insert(
        ("commit_v2".into(), "skills/beta_skill/SKILL.md".into()),
        b"# Beta v2 updated".to_vec(),
    );

    let (_base, endpoints) = start_mock_github(Arc::new(Mutex::new(st))).await;

    // Install alpha_skill ALREADY at commit_v2 + etag-v2 (sorted first alphabetically!)
    install_external_skill_to_root(
        tmp.path(),
        &ExternalSkillPackageInput {
            manifest: skill_a_v2,
            instructions: "# Alpha v2".into(),
            references: BTreeMap::new(),
        },
        &ExternalSkillSourceMeta {
            source_kind: "github_repo".into(),
            namespace: Some("SharedOrg".into()),
            origin_url: None,
            repo_tracking: Some(ExternalSkillRepoTracking {
                repo_ref: parse_github_repo_url("https://github.com/SharedOrg/skills/tree/main/skills/alpha_skill").unwrap(),
                discussion_url: None,
                last_commit_sha: "commit_v2".into(),
                last_tree_sha: "tree_v2".into(),
                subtree_fingerprint: "fp_a_v2".into(),
                etag: Some("\"etag-v2\"".into()),
                last_checked_at: "2026-12-20T00:00:00Z".into(),
            }),
        },
        &["account.coverage".into()],
        &["local_read".into()],
        true,
    )
    .unwrap();

    // Install beta_skill at STALE commit_v1 + etag-v1
    install_external_skill_to_root(
        tmp.path(),
        &ExternalSkillPackageInput {
            manifest: skill_b_v1,
            instructions: "# Beta v1".into(),
            references: BTreeMap::new(),
        },
        &ExternalSkillSourceMeta {
            source_kind: "github_repo".into(),
            namespace: Some("SharedOrg".into()),
            origin_url: None,
            repo_tracking: Some(ExternalSkillRepoTracking {
                repo_ref: parse_github_repo_url("https://github.com/SharedOrg/skills/tree/main/skills/beta_skill").unwrap(),
                discussion_url: None,
                last_commit_sha: "commit_v1".into(),
                last_tree_sha: "tree_v1".into(),
                subtree_fingerprint: "fp_b_v1".into(),
                etag: Some("\"etag-v1\"".into()),
                last_checked_at: "2026-12-20T00:00:00Z".into(),
            }),
        },
        &["account.coverage".into()],
        &["local_read".into()],
        true,
    )
    .unwrap();

    let results = check_github_skill_update_service(tmp.path(), None, None, endpoints)
        .await
        .unwrap();
    assert_eq!(results.len(), 2);
    let res_a = results.iter().find(|r| r.qualified_id == "ext.sharedorg.alpha_skill").unwrap();
    let res_b = results.iter().find(|r| r.qualified_id == "ext.sharedorg.beta_skill").unwrap();
    assert_eq!(res_a.status, "up_to_date");
    assert!(!res_a.has_update);
    assert_eq!(res_b.status, "update_available");
    assert!(res_b.has_update);
    assert_eq!(res_b.preview.as_ref().unwrap().new_version, 2);
}

// ============================================================================
// Spec 3: Wiki Localization & Voice Transcript Community UGC Tests (§9.1 & §9.2)
// ============================================================================

fn make_sample_loc_pack(
    svt_id: i64,
    name_cn: &str,
    skill_text: &str,
    lore_text: &str,
    voice_jp: Option<&str>,
    voice_zh: Option<&str>,
    quality: crate::ugc::localization::LocalizationQuality,
) -> crate::ugc::localization::ServantLocalizationPack {
    use crate::ugc::localization::*;
    let mut text_fields = BTreeMap::new();
    text_fields.insert("svt:name".into(), LocalizedTextValue::Plain(name_cn.into()));
    text_fields.insert(
        "skill:1001:detail".into(),
        LocalizedTextValue::Plain(skill_text.into()),
    );
    text_fields.insert(
        "lore:1:comment".into(),
        LocalizedTextValue::Plain(lore_text.into()),
    );
    if let Some(vz) = voice_zh {
        text_fields.insert(
            "voice:v_battle_1:subtitle".into(),
            LocalizedTextValue::Plain(vz.into()),
        );
    }
    let voice_transcripts = voice_jp.map(|vjp| {
        let mut m = BTreeMap::new();
        m.insert(
            "v_battle_1".into(),
            CommunityVoiceTranscriptEntry {
                voice_ids: Some(vec!["0_B010".into()]),
                audio_content_sha256: Some("abcdef0123456789".into()),
                text_jp: vjp.into(),
                origin: if quality == LocalizationQuality::HumanProofread {
                    VoiceTranscriptOrigin::HumanProofread
                } else {
                    VoiceTranscriptOrigin::AsrKotoba
                },
                model_version: Some("kotoba-v2".into()),
                unreliable: Some(false),
                notes: None,
                updated_at: Some("2026-12-21T00:00:00Z".into()),
            },
        );
        m
    });
    ServantLocalizationPack {
        schema_version: 1,
        kind: "fgaa.servantLocalizationPack".into(),
        servant: ServantPackIdentity {
            svt_id,
            collection_no: Some(428),
            name_jp: Some(format!("サーヴァント{svt_id}")),
            name_cn: Some(name_cn.into()),
        },
        meta: ServantPackMeta {
            title: Some(format!("{name_cn} 汉化包")),
            description: Some("Test pack".into()),
            target_locale: "zh-CN".into(),
            source_region: Some("jp".into()),
            modules: LocalizationModule::ALL.to_vec(),
            quality,
            translator_model: Some("gpt-test".into()),
            asr_model: Some("kotoba".into()),
            author: Some("Tester".into()),
            contributors: None,
            license: Some("CC-BY-SA-4.0".into()),
            chaldea_data_version: Some("20261221".into()),
            updated_at: "2026-12-21T00:00:00Z".into(),
        },
        text_fields: Some(text_fields),
        voice_transcripts,
        related_entities: None,
    }
}

#[tokio::test]
async fn wiki_loc_validation_security_and_sibling_isolation() {
    use crate::ugc::localization::*;

    // 1. Canonical key whitelist
    assert!(is_valid_canonical_key("svt:name"));
    assert!(is_valid_canonical_key("skill:901234:detail"));
    assert!(is_valid_canonical_key("np:1001:overwrite:0:name"));
    assert!(is_valid_canonical_key("lore:3:comment"));
    assert!(is_valid_canonical_key("voice:battle_01.a:subtitle"));
    assert!(!is_valid_canonical_key("evil:inject"));
    assert!(!is_valid_canonical_key("skill:../escape"));
    assert!(!is_valid_canonical_key("skill:bad space"));

    // 2. Reject invalid key, data:audio/, >32KiB text, and strip control chars
    let mut bad_key_pack = make_sample_loc_pack(
        406200,
        "测试从者",
        "技能说明\x00\x07\n第二行",
        "资料",
        Some("テスト音声"),
        Some("测试语音"),
        LocalizationQuality::HumanProofread,
    );
    let (clean_ctrl, _) = validate_and_sanitize_localization_pack(&bad_key_pack).unwrap();
    assert_eq!(
        clean_ctrl.text_fields.as_ref().unwrap()["skill:1001:detail"].text(),
        "技能说明\n第二行"
    );

    bad_key_pack
        .text_fields
        .as_mut()
        .unwrap()
        .insert("evil:hack".into(), LocalizedTextValue::Plain("boom".into()));
    assert!(validate_and_sanitize_localization_pack(&bad_key_pack)
        .unwrap_err()
        .contains("WIKI_LOC_INVALID_KEY"));

    let mut audio_uri_pack = make_sample_loc_pack(
        406200,
        "测试从者",
        "data:audio/mp3;base64,SUQzAwAAAA==",
        "资料",
        None,
        None,
        LocalizationQuality::AiGenerated,
    );
    assert!(validate_and_sanitize_localization_pack(&audio_uri_pack)
        .unwrap_err()
        .contains("WIKI_LOC_FORBIDDEN_PAYLOAD"));

    audio_uri_pack
        .text_fields
        .as_mut()
        .unwrap()
        .insert("skill:1001:detail".into(), LocalizedTextValue::Plain("x".repeat(33 * 1024)));
    assert!(validate_and_sanitize_localization_pack(&audio_uri_pack)
        .unwrap_err()
        .contains("WIKI_LOC_FIELD_TOO_LARGE"));

    // 3. Malicious repo entries (../evil.json, symlink 120000, submodule 160000, >512KiB, data:audio/, bad key)
    // are rejected with warnings WITHOUT breaking valid sibling servants!
    let tmp = TempDir::new().unwrap();
    let valid_pack = make_sample_loc_pack(
        100100,
        "阿尔托莉雅(合法)",
        "合法技能译文",
        "合法羁绊",
        Some("合法セリフ"),
        Some("合法语音译文"),
        LocalizationQuality::HumanProofread,
    );
    let valid_bytes = serde_json::to_vec(&valid_pack).unwrap();
    let audio_bad_bytes = serde_json::to_vec(&make_sample_loc_pack(
        100200,
        "恶意从者",
        "data:audio/mp3;base64,AAA=",
        "资料",
        None,
        None,
        LocalizationQuality::AiGenerated,
    ))
    .unwrap();
    let bad_key_bytes = serde_json::to_vec(&bad_key_pack).unwrap();
    let oversized_bytes = vec![b' '; 600 * 1024];

    let mut st = MockGitHubState::default();
    st.commits
        .insert("main".into(), ("c_mal_1".into(), "t_mal_1".into(), "\"e_mal\"".into()));
    st.trees.insert(
        "t_mal_1".into(),
        vec![
            json!({ "path": "servants/svt_100100.json", "mode": "100644", "type": "blob", "sha": "b_valid", "size": valid_bytes.len() }),
            json!({ "path": "../evil.json", "mode": "100644", "type": "blob", "sha": "b_evil", "size": 100 }),
            json!({ "path": "servants/svt_999999.json", "mode": "120000", "type": "blob", "sha": "b_sym", "size": 20 }),
            json!({ "path": "servants/submod", "mode": "160000", "type": "commit", "sha": "b_submod" }),
            json!({ "path": "servants/svt_100200.json", "mode": "100644", "type": "blob", "sha": "b_audio", "size": audio_bad_bytes.len() }),
            json!({ "path": "servants/svt_100300.json", "mode": "100644", "type": "blob", "sha": "b_huge", "size": oversized_bytes.len() }),
            json!({ "path": "servants/svt_406200.json", "mode": "100644", "type": "blob", "sha": "b_badkey", "size": bad_key_bytes.len() }),
        ],
    );
    st.raw_files
        .insert(("c_mal_1".into(), "servants/svt_100100.json".into()), valid_bytes);
    st.raw_files
        .insert(("c_mal_1".into(), "servants/svt_100200.json".into()), audio_bad_bytes);
    st.raw_files
        .insert(("c_mal_1".into(), "servants/svt_100300.json".into()), oversized_bytes);
    st.raw_files
        .insert(("c_mal_1".into(), "servants/svt_406200.json".into()), bad_key_bytes);

    let (_base, endpoints) = start_mock_github(Arc::new(Mutex::new(st))).await;
    let repo_ref = parse_github_repo_url("https://github.com/MalOrg/loc-repo").unwrap();
    let sync_res = subscribe_repo_service(
        tmp.path(),
        &repo_ref,
        None,
        None,
        None,
        endpoints,
        None,
    )
    .await
    .unwrap();
    assert!(sync_res.error.is_none());
    assert_eq!(sync_res.added_servant_ids, vec![100100]);
    assert!(
        sync_res.warnings.len() >= 4,
        "Expected warnings for symlink/submodule/traversal/oversized/audio/badkey, got: {:?}",
        sync_res.warnings
    );

    let resolved = resolve_servant_from_root(tmp.path(), 100100).unwrap();
    assert_eq!(resolved.text_fields["svt:name"].text, "阿尔托莉雅(合法)");
    assert!(resolve_servant_from_root(tmp.path(), 100200)
        .unwrap()
        .text_fields
        .is_empty());
    assert!(resolve_servant_from_root(tmp.path(), 100300)
        .unwrap()
        .text_fields
        .is_empty());
}

#[tokio::test]
async fn wiki_loc_layered_merge_priority_stale_and_official_cn_backoff() {
    use crate::ugc::localization::*;
    let tmp = TempDir::new().unwrap();
    let svt_id = 406200;

    // 1. Seed local AI translation + local ASR transcript
    let mut ai_fields = HashMap::new();
    ai_fields.insert("skill:1001:detail".into(), "本机AI技能译文".into());
    ai_fields.insert("lore:1:comment".into(), "本机AI羁绊译文".into());
    ai_fields.insert("voice:v_battle_1:subtitle".into(), "本机AI语音译文".into());
    crate::chaldea_data::save_ai_translation_to_root(
        tmp.path(),
        crate::chaldea_data::WikiAiTranslationRecord {
            kind: "servant".into(),
            id: svt_id,
            enabled: true,
            model: "local-gpt".into(),
            updated_at: "2026-12-20T00:00:00Z".into(),
            target_lang: None,
            fields: ai_fields,
            manual_fields: None,
        },
    )
    .unwrap();
    crate::voice_asr::store::upsert_model_transcript(
        tmp.path(),
        svt_id,
        "v_battle_1",
        &["0_B010".into()],
        crate::voice_asr::VoiceModelTranscript {
            model_id: crate::voice_asr::VoiceModelId::Small,
            model_version: "small-v1".into(),
            audio_content_sha256: "abcdef0123456789".into(),
            text: "本機Whisper転記".into(),
            unreliable: false,
            unreliable_reasons: vec![],
            used_initial_prompt: true,
            audio_duration_ms: 2000,
            transcribe_time_ms: 500,
            created_at: "2026-12-20T00:00:00Z".into(),
        },
    )
    .unwrap();

    // 2. Import single pack with rich sourceTextSha256 + community human_proofread voice JP
    let mut single_pack = make_sample_loc_pack(
        svt_id,
        "单包译名",
        "单包技能译文",
        "单包羁绊",
        Some("コミュニティ校正セリフ"),
        Some("单包语音译文"),
        LocalizationQuality::HumanProofread,
    );
    single_pack.text_fields.as_mut().unwrap().insert(
        "skill:1001:detail".into(),
        LocalizedTextValue::Rich(LocalizedTextRichEntry {
            text: "单包技能译文".into(),
            source_text_sha256: Some("1122334455667788".into()),
            quality: Some(LocalizationQuality::HumanProofread),
            model: None,
            updated_at: Some("2026-12-21T00:00:00Z".into()),
        }),
    );
    let sp = import_single_pack_to_root(
        tmp.path(),
        &single_pack,
        &SinglePackSourceMetaInput {
            source_kind: "discussion".into(),
            origin_url: Some("https://github.com/Heptagon196/FGAA/discussions/99".into()),
            author: Some("Proofreader".into()),
            title: Some("单包校对".into()),
        },
        &LocalizationModule::ALL,
    )
    .unwrap();

    // Default (community_first + community_proofread_first): single pack wins over local AI & local ASR
    let mut ctx = ResolveServantContext::default();
    ctx.upstream_source_hashes
        .insert("skill:1001:detail".into(), "deadbeefcafebabe".into()); // mismatch -> stale=true!
    let r1 = resolve_servant_from_root_with_context(tmp.path(), svt_id, &ctx).unwrap();
    assert_eq!(r1.text_fields["skill:1001:detail"].text, "单包技能译文");
    assert_eq!(r1.text_fields["skill:1001:detail"].provenance.source_kind, "single_pack");
    assert_eq!(r1.text_fields["skill:1001:detail"].stale, Some(true));
    assert_eq!(r1.voice_transcripts["v_battle_1"].text_jp, "コミュニティ校正セリフ");
    assert_eq!(r1.voice_transcripts["v_battle_1"].provenance.source_kind, "single_pack");
    assert_eq!(r1.voice_transcripts["v_battle_1"].alternatives.len(), 1);
    assert_eq!(
        r1.voice_transcripts["v_battle_1"].alternatives[0].text_jp,
        "本機Whisper転記"
    );

    // Save local manual field -> local_manual beats single_pack AND local_ai!
    let r_manual = save_manual_field_in_root(
        tmp.path(),
        "servant",
        svt_id,
        "skill:1001:detail",
        Some("本机人工终校技能"),
    )
    .unwrap();
    assert_eq!(r_manual.text_fields["skill:1001:detail"].text, "本机人工终校技能");
    assert_eq!(
        r_manual.text_fields["skill:1001:detail"].provenance.source_kind,
        "local_manual"
    );

    // Set preferLocalAi=true -> local_ai beats community on lore:1:comment, while local_manual STILL wins on skill:1001:detail!
    set_servant_override_in_root(
        tmp.path(),
        svt_id,
        Some(ServantLocalizationOverride {
            enabled: Some(true),
            pinned_pack_id: Some(sp.pack_id.clone()),
            prefer_local_ai: Some(true),
        }),
    )
    .unwrap();
    let r_ai_pref = resolve_servant_from_root(tmp.path(), svt_id).unwrap();
    assert_eq!(r_ai_pref.text_fields["skill:1001:detail"].text, "本机人工终校技能");
    assert_eq!(r_ai_pref.text_fields["lore:1:comment"].text, "本机AI羁绊译文");
    assert_eq!(r_ai_pref.text_fields["lore:1:comment"].provenance.source_kind, "local_ai");

    // Official-CN arrival backoff: skills & lore get official CN, voice translation & voice transcript stay preserved!
    let mut ctx_official = ResolveServantContext::default();
    ctx_official.official_cn_fields.insert("skill:1001:detail".into());
    ctx_official.official_cn_fields.insert("lore:1:comment".into());
    let r_backoff =
        resolve_servant_from_root_with_context(tmp.path(), svt_id, &ctx_official).unwrap();
    assert!(!r_backoff.text_fields.contains_key("skill:1001:detail"));
    assert!(!r_backoff.text_fields.contains_key("lore:1:comment"));
    assert!(r_backoff.text_fields.contains_key("voice:v_battle_1:subtitle"));
    assert!(r_backoff.voice_transcripts.contains_key("v_battle_1"));

    // Switch defaultVoiceJpPriority to local_asr_first -> local Whisper wins over community proofread, with community in alternatives
    let mut cfg = load_config_from_root(tmp.path()).unwrap();
    cfg.display_preference.default_voice_jp_priority = DefaultVoiceJpPriority::LocalAsrFirst;
    save_config_to_root(tmp.path(), cfg).unwrap();
    let r_asr_pref = resolve_servant_from_root(tmp.path(), svt_id).unwrap();
    assert_eq!(r_asr_pref.voice_transcripts["v_battle_1"].text_jp, "本機Whisper転記");
    assert_eq!(r_asr_pref.voice_transcripts["v_battle_1"].provenance.source_kind, "local_asr");
    assert_eq!(
        r_asr_pref.voice_transcripts["v_battle_1"].alternatives[0].text_jp,
        "コミュニティ校正セリフ"
    );

    // Disable overlay via override enabled=false -> returns empty overlays
    set_servant_override_in_root(
        tmp.path(),
        svt_id,
        Some(ServantLocalizationOverride {
            enabled: Some(false),
            pinned_pack_id: None,
            prefer_local_ai: None,
        }),
    )
    .unwrap();
    let r_disabled = resolve_servant_from_root(tmp.path(), svt_id).unwrap();
    assert!(r_disabled.text_fields.is_empty());
    assert!(r_disabled.voice_transcripts.is_empty());
}

#[tokio::test]
async fn wiki_loc_zero_pollution_and_instant_rollback() {
    use crate::ugc::localization::*;
    let tmp = TempDir::new().unwrap();
    let svt_id = 406200;

    // Seed local ai-translations/ and voice-asr/ and a local manual edit BEFORE repo subscriptions
    let mut ai_fields = HashMap::new();
    ai_fields.insert("svt:name".into(), "本地AI名".into());
    crate::chaldea_data::save_ai_translation_to_root(
        tmp.path(),
        crate::chaldea_data::WikiAiTranslationRecord {
            kind: "servant".into(),
            id: svt_id,
            enabled: true,
            model: "local-ai".into(),
            updated_at: "2026-12-20T00:00:00Z".into(),
            target_lang: None,
            fields: ai_fields,
            manual_fields: Some(HashMap::from([("lore:1:comment".into(), "本机手改羁绊".into())])),
        },
    )
    .unwrap();
    crate::voice_asr::store::save_manual_revision(
        tmp.path(),
        svt_id,
        "v_battle_1",
        "本機手改音声",
        None,
    )
    .unwrap();

    let ai_file = tmp.path().join("chaldea-data/ai-translations/servant_406200.json");
    let voice_file = tmp.path().join("data/fgaa/voice-asr/transcripts/svt_406200.json");
    let ai_bytes_before = std::fs::read(&ai_file).unwrap();
    let voice_bytes_before = std::fs::read(&voice_file).unwrap();

    // Prepare Mock GitHub with Repo A (branch "repo-a") and Repo B (branch "repo-b")
    let mut pack_a = make_sample_loc_pack(
        svt_id,
        "仓库A名",
        "仓库A技能",
        "仓库A羁绊",
        Some("Aセリフ"),
        Some("仓库A语音"),
        LocalizationQuality::HumanProofread,
    );
    pack_a
        .text_fields
        .as_mut()
        .unwrap()
        .insert("np:1001:name".into(), LocalizedTextValue::Plain("仅仓库A独有宝具".into()));
    let pack_b = make_sample_loc_pack(
        svt_id,
        "仓库B名",
        "仓库B技能",
        "仓库B羁绊",
        Some("Bセリフ"),
        Some("仓库B语音"),
        LocalizationQuality::AiWithProofread,
    );
    let bytes_a = serde_json::to_vec(&pack_a).unwrap();
    let bytes_b = serde_json::to_vec(&pack_b).unwrap();

    let mut st = MockGitHubState::default();
    st.commits
        .insert("repo-a".into(), ("ca1".into(), "ta1".into(), "\"ea1\"".into()));
    st.commits
        .insert("repo-b".into(), ("cb1".into(), "tb1".into(), "\"eb1\"".into()));
    st.trees.insert(
        "ta1".into(),
        vec![json!({ "path": "servants/svt_406200.json", "mode": "100644", "type": "blob", "sha": "ba1", "size": bytes_a.len() })],
    );
    st.trees.insert(
        "tb1".into(),
        vec![json!({ "path": "servants/svt_406200.json", "mode": "100644", "type": "blob", "sha": "bb1", "size": bytes_b.len() })],
    );
    st.raw_files
        .insert(("ca1".into(), "servants/svt_406200.json".into()), bytes_a);
    st.raw_files
        .insert(("cb1".into(), "servants/svt_406200.json".into()), bytes_b);
    let (_base, endpoints) = start_mock_github(Arc::new(Mutex::new(st))).await;

    let ref_a = parse_github_repo_url("https://github.com/OrgA/loc/tree/repo-a").unwrap();
    let ref_b = parse_github_repo_url("https://github.com/OrgB/loc/tree/repo-b").unwrap();

    let res_a = subscribe_repo_service(
        tmp.path(),
        &ref_a,
        None,
        Some(SubscribeLocalizationRepoOptions {
            name: Some("仓库A".into()),
            ..Default::default()
        }),
        None,
        endpoints.clone(),
        None,
    )
    .await
    .unwrap();
    let res_b = subscribe_repo_service(
        tmp.path(),
        &ref_b,
        None,
        Some(SubscribeLocalizationRepoOptions {
            name: Some("仓库B".into()),
            ..Default::default()
        }),
        None,
        endpoints,
        None,
    )
    .await
    .unwrap();

    // Before rollback: Repo A (priority 0) wins over Repo B, manual edit wins over both
    let before_res = resolve_servant_from_root(tmp.path(), svt_id).unwrap();
    assert_eq!(before_res.text_fields["skill:1001:detail"].text, "仓库A技能");
    assert_eq!(before_res.text_fields["np:1001:name"].text, "仅仓库A独有宝具");
    assert_eq!(before_res.text_fields["lore:1:comment"].text, "本机手改羁绊");

    // Unsubscribe Repo A -> instant clean rollback!
    let unsub = unsubscribe_repo_from_root(tmp.path(), &res_a.subscription.id).unwrap();
    assert!(unsub.removed);
    assert!(!subscription_dir(tmp.path(), &res_a.subscription.id).exists());
    assert!(subscription_dir(tmp.path(), &res_b.subscription.id).exists());

    let after_res = resolve_servant_from_root(tmp.path(), svt_id).unwrap();
    assert!(!after_res.text_fields.contains_key("np:1001:name")); // Repo A exclusive field gone!
    assert_eq!(after_res.text_fields["skill:1001:detail"].text, "仓库B技能"); // Repo B takes over!
    assert_eq!(after_res.text_fields["lore:1:comment"].text, "本机手改羁绊"); // Manual edit preserved!
    assert_eq!(after_res.voice_transcripts["v_battle_1"].text_jp, "本機手改音声");

    // Byte-for-byte zero pollution verification on ai-translations/ and voice-asr/
    assert_eq!(std::fs::read(&ai_file).unwrap(), ai_bytes_before);
    assert_eq!(std::fs::read(&voice_file).unwrap(), voice_bytes_before);
}

#[tokio::test]
async fn wiki_loc_multi_source_conflict_protection_on_auto_sync() {
    use crate::ugc::localization::*;
    let tmp = TempDir::new().unwrap();
    let svt_id = 406200;

    let pack_v1 = make_sample_loc_pack(
        svt_id,
        "新从者",
        "技能v1",
        "羁绊v1",
        Some("音声v1"),
        Some("语音译文v1"),
        LocalizationQuality::HumanProofread,
    );
    let pack_v2 = make_sample_loc_pack(
        svt_id,
        "新从者",
        "技能v2(强化后)",
        "羁绊v1",
        Some("音声v2(遠端更新)"),
        Some("语音译文v1"),
        LocalizationQuality::HumanProofread,
    );
    let b_v1 = serde_json::to_vec(&pack_v1).unwrap();
    let b_v2 = serde_json::to_vec(&pack_v2).unwrap();

    let state = Arc::new(Mutex::new(MockGitHubState::default()));
    {
        let mut st = state.lock().unwrap();
        st.commits
            .insert("main".into(), ("c1".into(), "t1".into(), "\"e1\"".into()));
        st.trees.insert(
            "t1".into(),
            vec![json!({ "path": "servants/svt_406200.json", "mode": "100644", "type": "blob", "sha": "blob_v1", "size": b_v1.len() })],
        );
        st.raw_files
            .insert(("c1".into(), "servants/svt_406200.json".into()), b_v1);
    }
    let (_base, endpoints) = start_mock_github(state.clone()).await;
    let repo_ref = parse_github_repo_url("https://github.com/ConflictOrg/loc").unwrap();

    let sub_res = subscribe_repo_service(
        tmp.path(),
        &repo_ref,
        None,
        None,
        None,
        endpoints.clone(),
        None,
    )
    .await
    .unwrap();
    let sub_id = sub_res.subscription.id;

    // User manually edits ONLY the voice JP line (leaves skill untouched)
    crate::voice_asr::store::save_manual_revision(
        tmp.path(),
        svt_id,
        "v_battle_1",
        "プレイヤー手動校訂セリフ",
        None,
    )
    .unwrap();

    // Push remote v2 updating BOTH skill and voice line
    {
        let mut st = state.lock().unwrap();
        st.commits
            .insert("main".into(), ("c2".into(), "t2".into(), "\"e2\"".into()));
        st.trees.insert(
            "t2".into(),
            vec![json!({ "path": "servants/svt_406200.json", "mode": "100644", "type": "blob", "sha": "blob_v2", "size": b_v2.len() })],
        );
        st.raw_files
            .insert(("c2".into(), "servants/svt_406200.json".into()), b_v2);
    }

    let sync2 = sync_repo_service(tmp.path(), &sub_id, false, None, None, endpoints, None)
        .await
        .unwrap();
    assert_eq!(sync2.updated_servant_ids, vec![svt_id]);
    assert_eq!(sync2.conflicts.len(), 1);
    assert_eq!(sync2.conflicts[0].kind, "voice_jp");
    assert_eq!(sync2.conflicts[0].field_key, "v_battle_1");
    assert_eq!(
        sync2.conflicts[0].local_text.as_deref(),
        Some("プレイヤー手動校訂セリフ")
    );
    assert_eq!(
        sync2.conflicts[0].remote_text.as_deref(),
        Some("音声v2(遠端更新)")
    );

    // Verify skill silently updated to v2 while manual voice revision remained protected!
    let resolved = resolve_servant_from_root(tmp.path(), svt_id).unwrap();
    assert_eq!(resolved.text_fields["skill:1001:detail"].text, "技能v2(强化后)");
    assert_eq!(
        resolved.voice_transcripts["v_battle_1"].text_jp,
        "プレイヤー手動校訂セリフ"
    );
    assert_eq!(
        resolved.voice_transcripts["v_battle_1"].provenance.source_kind,
        "local_manual"
    );
}

#[tokio::test]
async fn wiki_loc_500_servant_repo_delta_sync_etag304_missing_official_and_scheduler() {
    use crate::ugc::localization::*;
    let tmp = TempDir::new().unwrap();
    let state = Arc::new(Mutex::new(MockGitHubState::default()));

    // Build 500-servant mock repository with explicit manifest
    let mut manifest_servants = Vec::with_capacity(500);
    let mut tree_v1 = Vec::with_capacity(501);
    {
        let mut st = state.lock().unwrap();
        for i in 1..=500i64 {
            let svt_id = 100_000 + i;
            let rel_path = format!("servants/svt_{svt_id}.json");
            let pack = make_sample_loc_pack(
                svt_id,
                &format!("从者{i}"),
                &format!("技能v1-{i}"),
                &format!("羁绊v1-{i}"),
                None,
                None,
                LocalizationQuality::AiWithProofread,
            );
            let bytes = serde_json::to_vec(&pack).unwrap();
            let blob_sha = format!("blob_v1_{i}");
            tree_v1.push(json!({
                "path": rel_path,
                "mode": "100644",
                "type": "blob",
                "sha": blob_sha,
                "size": bytes.len()
            }));
            st.raw_files.insert(("c_500_v1".into(), rel_path.clone()), bytes);
            manifest_servants.push(LocalizationRepoServantIndexItem {
                svt_id,
                collection_no: Some(i),
                name_jp: Some(format!("Svt{i}")),
                name_cn: Some(format!("从者{i}")),
                path: rel_path,
                modules: vec![LocalizationModule::BasicAndSkills, LocalizationModule::BondLore],
                quality: LocalizationQuality::AiWithProofread,
                updated_at: "2026-12-21T00:00:00Z".into(),
                counts: None,
                sha256: None,
            });
        }
        let manifest = LocalizationRepoManifest {
            schema_version: 1,
            kind: "fgaa.localizationRepo".into(),
            id: "big-500".into(),
            name: "500骑全量汉化仓".into(),
            description: "500 servants".into(),
            target_locale: "zh-CN".into(),
            default_region: Some("jp".into()),
            maintainers: Some(vec!["BigMaintainer".into()]),
            license: Some("MIT".into()),
            tags: Some(vec!["full".into()]),
            auto_sync_recommended: Some(true),
            updated_at: "2026-12-21T00:00:00Z".into(),
            servants: manifest_servants,
            entities: None,
        };
        let m_bytes = serde_json::to_vec(&manifest).unwrap();
        tree_v1.push(json!({
            "path": "fgaa-localization-repo.json",
            "mode": "100644",
            "type": "blob",
            "sha": "manifest_sha_v1",
            "size": m_bytes.len()
        }));
        st.raw_files
            .insert(("c_500_v1".into(), "fgaa-localization-repo.json".into()), m_bytes);
        st.commits.insert(
            "main".into(),
            ("c_500_v1".into(), "t_500_v1".into(), "\"etag-500-v1\"".into()),
        );
        st.trees.insert("t_500_v1".into(), tree_v1.clone());
    }

    let (_base, endpoints) = start_mock_github(state.clone()).await;

    // 1. Inspect repo with expectedKind = "wiki_localization_repo"
    let inspect = inspect_github_repo_service(
        tmp.path(),
        "https://github.com/BigOrg/loc-500",
        "wiki_localization_repo",
        None,
        endpoints.clone(),
    )
    .await
    .unwrap();
    assert_eq!(inspect.detected_kind, "wiki_localization_repo");
    let loc_summary = inspect.localization_repo_summary.unwrap();
    assert_eq!(loc_summary.servant_count, 500);
    assert_eq!(loc_summary.preview_servants.len(), 20);

    // 2. First full sync of 500 servants
    let repo_ref = parse_github_repo_url("https://github.com/BigOrg/loc-500").unwrap();
    let sync1 = subscribe_repo_service(
        tmp.path(),
        &repo_ref,
        None,
        None,
        None,
        endpoints.clone(),
        None,
    )
    .await
    .unwrap();
    assert_eq!(sync1.added_servant_ids.len(), 500);
    assert_eq!(sync1.fetched_files, 500);
    let sub_id = sync1.subscription.id;

    // 3. ETag 304 check triggers 0 raw fetches!
    state.lock().unwrap().raw_fetch_count = 0;
    let sync_304 = sync_repo_service(
        tmp.path(),
        &sub_id,
        false,
        None,
        None,
        endpoints.clone(),
        None,
    )
    .await
    .unwrap();
    assert!(sync_304.not_modified);
    assert_eq!(sync_304.fetched_files, 0);
    assert_eq!(state.lock().unwrap().raw_fetch_count, 0);

    // 4. Delta sync changing ONLY 2 of 500 servants (svt_100005 & svt_100499) -> triggers ONLY 2 raw fetches!
    {
        let mut st = state.lock().unwrap();
        let mut tree_v2 = tree_v1.clone();
        // Copy manifest & svt_100010 under c_500_v2 so fresh subscribers (step 5) can also read c_500_v2
        if let Some(m_bytes) = st
            .raw_files
            .get(&("c_500_v1".into(), "fgaa-localization-repo.json".into()))
            .cloned()
        {
            st.raw_files
                .insert(("c_500_v2".into(), "fgaa-localization-repo.json".into()), m_bytes);
        }
        if let Some(s10_bytes) = st
            .raw_files
            .get(&("c_500_v1".into(), "servants/svt_100010.json".into()))
            .cloned()
        {
            st.raw_files
                .insert(("c_500_v2".into(), "servants/svt_100010.json".into()), s10_bytes);
        }
        for target_i in [5i64, 499i64] {
            let svt_id = 100_000 + target_i;
            let rel_path = format!("servants/svt_{svt_id}.json");
            let pack_v2 = make_sample_loc_pack(
                svt_id,
                &format!("从者{target_i}"),
                &format!("技能v2-{target_i}"),
                &format!("羁绊v2-{target_i}"),
                None,
                None,
                LocalizationQuality::HumanProofread,
            );
            let bytes = serde_json::to_vec(&pack_v2).unwrap();
            for entry in &mut tree_v2 {
                if entry.get("path").and_then(|v| v.as_str()) == Some(rel_path.as_str()) {
                    entry["sha"] = json!(format!("blob_v2_{target_i}"));
                    entry["size"] = json!(bytes.len());
                }
            }
            st.raw_files.insert(("c_500_v2".into(), rel_path), bytes);
        }
        st.commits.insert(
            "main".into(),
            ("c_500_v2".into(), "t_500_v2".into(), "\"etag-500-v2\"".into()),
        );
        st.trees.insert("t_500_v2".into(), tree_v2);
        st.raw_fetch_count = 0;
    }

    let sync_delta = sync_repo_service(
        tmp.path(),
        &sub_id,
        false,
        None,
        None,
        endpoints.clone(),
        None,
    )
    .await
    .unwrap();
    assert_eq!(sync_delta.updated_servant_ids, vec![100_005, 100_499]);
    assert_eq!(sync_delta.fetched_files, 2);
    assert_eq!(state.lock().unwrap().raw_fetch_count, 2);

    // 5. Test `missing_official_only` scope on a second temp root (only 3 servants missing official CN)
    let tmp_missing = TempDir::new().unwrap();
    let missing_set: std::collections::HashSet<i64> = [100_005, 100_010, 100_499].into_iter().collect();
    state.lock().unwrap().raw_fetch_count = 0;
    let sync_missing = subscribe_repo_service(
        tmp_missing.path(),
        &repo_ref,
        None,
        Some(SubscribeLocalizationRepoOptions {
            sync_scope: Some(LocalizationSyncScope::MissingOfficialOnly),
            ..Default::default()
        }),
        None,
        endpoints.clone(),
        Some(&missing_set),
    )
    .await
    .unwrap();
    assert_eq!(sync_missing.added_servant_ids, vec![100_005, 100_010, 100_499]);
    assert_eq!(sync_missing.fetched_files, 3);

    // 6. Scheduler tests: Android Wi-Fi only skips on metered network; 403 error sets >=30min backoff
    let batch_metered = sync_all_repos_service(
        tmp.path(),
        "startup",
        Some(true),
        None,
        endpoints.clone(),
        None,
    )
    .await
    .unwrap();
    assert_eq!(
        batch_metered.skipped_reason.as_deref(),
        Some("android_wifi_only_metered")
    );
    assert_eq!(batch_metered.checked_count, 0);

    // Trigger 403 rate limit -> exponential backoff recorded (>= 30 min), cached servants remain offline readable!
    state.lock().unwrap().force_commit_403 = true;
    let err_sync = sync_repo_service(tmp.path(), &sub_id, true, None, None, endpoints.clone(), None)
        .await
        .unwrap();
    assert!(err_sync.error.as_deref().unwrap_or("").contains("403"));
    assert!(err_sync.subscription.tracking.next_retry_after.is_some());
    assert_eq!(err_sync.subscription.tracking.consecutive_errors, 1);
    // Offline readability intact!
    let offline_resolved = resolve_servant_from_root(tmp.path(), 100_005).unwrap();
    assert_eq!(offline_resolved.text_fields["skill:1001:detail"].text, "技能v2-5");
    // Automatic post_chaldea_sync honors backoff and skips!
    let batch_backoff = sync_all_repos_service(
        tmp.path(),
        "post_chaldea_sync",
        Some(false),
        None,
        endpoints,
        None,
    )
    .await
    .unwrap();
    assert_eq!(batch_backoff.checked_count, 0);
}

#[tokio::test]
async fn wiki_loc_release_sanitization_discussions_dual_track_non_repo_and_export_bundle() {
    use crate::ugc::localization::*;
    let tmp = TempDir::new().unwrap();

    // 1. Backward compatibility of UgcSourceConfig without `localizationCategory`
    let old_source_json = json!({
        "id": "custom1",
        "displayName": "Legacy Source",
        "url": "https://github.com/LegacyOrg/Repo",
        "owner": "LegacyOrg",
        "repo": "Repo",
        "partyCategory": "配队",
        "skillCategory": "AI 技能",
        "enabled": true,
        "readonly": false
    });
    let parsed_src: UgcSourceConfig = serde_json::from_value(old_source_json).unwrap();
    assert_eq!(parsed_src.localization_category, "图鉴汉化");

    // 2. Release sanitization strips local Windows/Android paths & API keys
    let svt_id = 406200;
    let mut dirty_fields = HashMap::new();
    dirty_fields.insert(
        "skill:1001:detail".into(),
        "来自 C:\\Users\\hepta\\secret\\model.bin 与 /storage/emulated/0/Download/a.json 使用 sk-secretApiKey1234567890 和 github_pat_ABCDEF1234567890 翻译".into(),
    );
    crate::chaldea_data::save_ai_translation_to_root(
        tmp.path(),
        crate::chaldea_data::WikiAiTranslationRecord {
            kind: "servant".into(),
            id: svt_id,
            enabled: true,
            model: "gpt-4o".into(),
            updated_at: "2026-12-21T00:00:00Z".into(),
            target_lang: None,
            fields: dirty_fields,
            manual_fields: None,
        },
    )
    .unwrap();
    crate::voice_asr::store::upsert_model_transcript(
        tmp.path(),
        svt_id,
        "v_battle_1",
        &["0_B010".into()],
        crate::voice_asr::VoiceModelTranscript {
            model_id: crate::voice_asr::VoiceModelId::Kotoba,
            model_version: "kotoba-v2".into(),
            audio_content_sha256: "12345678".into(),
            text: "こんにちは".into(),
            unreliable: false,
            unreliable_reasons: vec![],
            used_initial_prompt: true,
            audio_duration_ms: 1500,
            transcribe_time_ms: 400,
            created_at: "2026-12-21T00:00:00Z".into(),
        },
    )
    .unwrap();

    let built = build_servant_pack_from_root(
        tmp.path(),
        svt_id,
        &LocalizationModule::ALL,
        false,
        LocalizationQuality::AiWithProofread,
        Some(&BuildServantPackMetaOverrides {
            title: Some("测试发布包".into()),
            ..Default::default()
        }),
    )
    .unwrap();
    let built_str = serde_json::to_string(&built.pack).unwrap();
    assert!(!built_str.contains("C:\\Users\\hepta"));
    assert!(!built_str.contains("/storage/emulated/"));
    assert!(!built_str.contains("sk-secretApiKey1234567890"));
    assert!(!built_str.contains("github_pat_ABCDEF1234567890"));
    assert!(!built.sanitized_warnings.is_empty());

    // 3. Discussions dual-track (GraphQL + Guest HTML + Manual Submission) for `kind: "localization"`
    let pat = "github_pat_LOC_DISC_TEST_9999";
    let state = Arc::new(Mutex::new(MockGitHubState {
        valid_token: pat.into(),
        viewer_login: "LocAuthor".into(),
        ..Default::default()
    }));
    let (_base, endpoints) = start_mock_github(state).await;
    save_and_verify_token(tmp.path(), pat, None, endpoints.clone())
        .await
        .unwrap();

    let single_payload = UgcPublishPayload {
        marker: "servant_localization".into(),
        meta: json!({
            "schemaVersion": 1,
            "kind": "fgaa.onlineServantLocalization",
            "svtId": svt_id,
            "collectionNo": 428,
            "nameJp": "サーヴァント",
            "nameCn": "测试从者",
            "targetLocale": "zh-CN",
            "modules": ["basicAndSkills", "voiceTranscriptsJp"],
            "quality": "ai_with_proofread",
            "counts": { "skillFields": 1, "loreFields": 0, "voiceJpLines": 1, "voiceZhLines": 0, "hasBondCe": false },
            "tags": ["新从者"],
            "createdAt": "2026-12-21T00:00:00Z",
            "updatedAt": "2026-12-21T00:00:00Z"
        }),
        data: Some(serde_json::to_value(&built.pack).unwrap()),
        repo_ref: None,
        expected_repo_kind: None,
    };
    let pub_single = publish_discussion_service(
        tmp.path(),
        "official",
        "localization",
        "[汉化][No.428][技/语JP] 测试从者 (サーヴァント)",
        "单从者汉化分享",
        &single_payload,
        None,
        endpoints.clone(),
    )
    .await
    .unwrap();
    assert_eq!(pub_single.storage_mode, "inline");

    // Also publish a repo index discussion (`localization_repo` -> `is_subscribable: true`)
    let repo_disc_payload = UgcPublishPayload {
        marker: "localization_repo".into(),
        meta: json!({
            "schemaVersion": 1,
            "kind": "fgaa.onlineLocalizationRepo",
            "id": "jp-new-repo",
            "displayName": "日服新从者汉化仓",
            "isRepoSubscription": true
        }),
        data: None,
        repo_ref: Some(parse_github_repo_url("https://github.com/LocOrg/jp-loc").unwrap()),
        expected_repo_kind: Some("wiki_localization_repo".into()),
    };
    let pub_repo = publish_discussion_service(
        tmp.path(),
        "official",
        "localization",
        "[汉化仓][简中][50骑] 日服新从者汉化仓",
        "订阅仓库说明",
        &repo_disc_payload,
        None,
        endpoints.clone(),
    )
    .await
    .unwrap();
    assert_eq!(pub_repo.storage_mode, "githubRepo");

    // Load via GraphQL
    let loaded_gql = load_discussion_service(
        tmp.path(),
        "official",
        "localization",
        &pub_single.discussion_id,
        Some(pub_single.number),
        None,
        endpoints.clone(),
    )
    .await
    .unwrap();
    assert_eq!(loaded_gql.mode, "graphql");
    assert_eq!(loaded_gql.marker, "servant_localization");
    assert!(!loaded_gql.is_subscribable);

    let loaded_repo_gql = load_discussion_service(
        tmp.path(),
        "official",
        "localization",
        &pub_repo.discussion_id,
        Some(pub_repo.number),
        None,
        endpoints.clone(),
    )
    .await
    .unwrap();
    assert_eq!(loaded_repo_gql.marker, "localization_repo");
    assert!(loaded_repo_gql.is_subscribable);
    assert_eq!(
        loaded_repo_gql.expected_repo_kind.as_deref(),
        Some("wiki_localization_repo")
    );

    // Clear token -> Guest Public HTML list & load + Manual submission plan
    clear_token_from_root(tmp.path()).unwrap();
    let list_html = list_discussions_service(
        tmp.path(),
        "official",
        "localization",
        None,
        Some(1),
        None,
        false,
        None,
        endpoints.clone(),
    )
    .await
    .unwrap();
    assert_eq!(list_html.mode, "public_html");
    assert_eq!(list_html.items.len(), 2);
    assert_eq!(list_html.items[0].item_type, "servant_localization");
    assert_eq!(list_html.items[1].item_type, "localization_repo");
    assert!(list_html.items[1].is_repo_reference);

    let loaded_html = load_discussion_service(
        tmp.path(),
        "official",
        "localization",
        &format!("html:Heptagon196/FGAA#{}", pub_single.number),
        Some(pub_single.number),
        None,
        endpoints,
    )
    .await
    .unwrap();
    assert_eq!(loaded_html.mode, "public_html");
    assert_eq!(loaded_html.marker, "servant_localization");
    assert!(!loaded_html.is_subscribable);

    let manual_sub = build_manual_submission_plan(
        "[汉化][No.428][技/语JP] 测试从者",
        "手动投稿简介",
        &single_payload,
    )
    .unwrap();
    assert!(manual_sub.body.contains("<!-- fgaa-ugc-servant-loc -->"));

    // 4. Non-repo single pack import creates ZERO subscription tracking!
    let imported_pack: ServantLocalizationPack =
        serde_json::from_value(loaded_html.payload.unwrap()).unwrap();
    let sp_rec = import_single_pack_to_root(
        tmp.path(),
        &imported_pack,
        &SinglePackSourceMetaInput {
            source_kind: "discussion".into(),
            origin_url: Some(loaded_html.url.clone()),
            author: loaded_html.author_login.clone(),
            title: Some(loaded_html.title.clone()),
        },
        &LocalizationModule::ALL,
    )
    .unwrap();
    let cfg_after_sp = load_config_from_root(tmp.path()).unwrap();
    assert!(cfg_after_sp.subscriptions.is_empty());
    assert_eq!(cfg_after_sp.single_packs.len(), 1);
    assert_eq!(sp_rec.origin_url.as_deref(), Some(loaded_html.url.as_str()));

    let removed_sp = remove_single_pack_from_root(tmp.path(), &sp_rec.pack_id).unwrap();
    assert!(removed_sp.removed);

    // 5. Export GitHub localization repo bundle (directory + zip)
    let export_dir = tmp.path().join("exported_loc_repo");
    let exp_dir_res = export_repo_bundle_from_root(
        tmp.path(),
        &[svt_id],
        &LocalizationModule::ALL,
        false,
        &ExportLocalizationRepoMetaInput {
            id: Some("my-loc-repo".into()),
            name: "我的汉化仓".into(),
            description: Some("Export test".into()),
            target_locale: Some("zh-CN".into()),
            default_region: Some("jp".into()),
            maintainers: Some(vec!["Author".into()]),
            license: Some("CC-BY-SA-4.0".into()),
            tags: Some(vec!["jp".into()]),
            quality: Some(LocalizationQuality::AiWithProofread),
        },
        Some(export_dir.to_str().unwrap()),
    )
    .unwrap();
    assert_eq!(exp_dir_res.mode, "directory");
    assert!(export_dir.join("fgaa-localization-repo.json").exists());
    assert!(export_dir.join("servants/svt_406200.json").exists());
    assert!(export_dir.join("README.md").exists());

    let exp_zip_res = export_repo_bundle_from_root(
        tmp.path(),
        &[svt_id],
        &LocalizationModule::ALL,
        false,
        &ExportLocalizationRepoMetaInput {
            id: Some("my-loc-repo-zip".into()),
            name: "我的汉化仓ZIP".into(),
            description: None,
            target_locale: None,
            default_region: None,
            maintainers: None,
            license: None,
            tags: None,
            quality: None,
        },
        None,
    )
    .unwrap();
    assert_eq!(exp_zip_res.mode, "zip");
    assert!(exp_zip_res.zip_base64.is_some());
    assert!(std::path::Path::new(&exp_zip_res.output_path).exists());
}

#[test]
fn public_discussions_html_parser_supports_org_redirected_and_repo_links() {
    let html = r#"
    <html><body>
      <ul>
        <li>
          <div>
            <a href="/orgs/tauri-apps/discussions/16867">[配队][CN] Org Redirected Discussion</a>
            <a data-hovercard-type="user" href="/alice">alice</a>
            <relative-time datetime="2026-12-21T05:58:13Z">now</relative-time>
          </div>
        </li>
        <li>
          <div>
            <a href="/other-org/other-repo/discussions/999">Unrelated Repo</a>
          </div>
        </li>
      </ul>
      <a class="next_page" rel="next" href="?page=2">Next</a>
    </body></html>
    "#;
    let (items, has_next, next_page) = crate::ugc::discussions::parse_public_discussion_list_html(
        html,
        "tauri-apps",
        "tauri",
        "https://github.com",
        "party",
        "General",
        1,
    );
    assert_eq!(items.len(), 1);
    assert_eq!(items[0].number, 16867);
    assert_eq!(
        items[0].url,
        "https://github.com/orgs/tauri-apps/discussions/16867"
    );
    assert_eq!(items[0].author_login.as_deref(), Some("alice"));
    assert_eq!(items[0].created_at, "2026-12-21T05:58:13Z");
    assert!(has_next);
    assert_eq!(next_page, Some(2));
}

#[test]
fn ugc_verification_sanitizer_strips_pii_clamps_rates_and_preserves_legacy() {
    // 1. Legacy meta without `verification` stays untouched
    let mut legacy_meta = json!({
        "schemaVersion": 1,
        "kind": "fgaa.onlineParty",
        "id": "legacy-1",
        "displayName": "Legacy Team",
        "region": "cn",
        "tags": ["90++"]
    });
    let legacy_before = legacy_meta.clone();
    sanitize_verification_in_meta(&mut legacy_meta);
    assert_eq!(legacy_meta, legacy_before);
    assert!(legacy_meta.get("verification").is_none());

    // 2. Full verification with forbidden PII, local paths, out-of-range rates, and long strings
    let long_note = format!(
        "Boss gimmick C:\\Users\\Alice\\Desktop\\secret.json /home/bob/key.txt /storage/emulated/0/fgaa/uid.txt github_pat_1234567890abcdef123456 {}",
        "x".repeat(400)
    );
    let mut dirty_meta = json!({
        "schemaVersion": 1,
        "kind": "fgaa.onlineParty",
        "id": "party-ver-1",
        "verification": {
            "schemaVersion": 1,
            "chaldeaDataVersion": "2026-12-20-cn",
            "capabilityVersion": "fgaa-cond-v1",
            "runId": "run-secret-1",
            "profileId": "prof-secret-1",
            "friendName": "AliceFriend",
            "uid": "100,200,300",
            "localPath": "C:\\Users\\Alice\\fgaa\\data.json",
            "simulationProof": {
                "profile": "standard_0.9",
                "sampleCount": 1000,
                "passRate": 1.42,
                "execSafePassRate": -0.25,
                "assumedRequirements": {
                    "classBoardMin": { "saber": 12000, "caster": 500, "bad key!": 100 },
                    "grandBoardMin": 15000,
                    "usesCritLuck": false,
                    "requiresOrderChange": true,
                    "friendName": "ShouldStrip"
                },
                "planFingerprint": "sha256:abc123",
                "proofDigest": "sha256:def456",
                "runId": "should-drop"
            },
            "waiver": {
                "reason": "unsupported_mechanic",
                "note": long_note,
                "uid": "999999"
            },
            "telemetrySummary": {
                "runsCompleted": 142,
                "actual3TRate": 1.35,
                "medianDurationSec": 104.26,
                "avgSupportRefreshes": 0.426,
                "deviceClass": "windows_emu",
                "server": "en",
                "runId": "secret-run-id",
                "profileId": "secret-profile-id",
                "friendName": "SecretFriend",
                "uid": "123456789",
                "startedAt": 1766700000000i64,
                "timestamps": [1766700000000i64],
                "localPath": "/Users/alice/runs.jsonl"
            }
        }
    });

    sanitize_verification_in_meta(&mut dirty_meta);
    let ver_val = dirty_meta.get("verification").expect("verification must remain");
    let ver_str = serde_json::to_string(ver_val).unwrap();
    for forbidden in [
        "runId",
        "profileId",
        "friendName",
        "uid",
        "startedAt",
        "timestamps",
        "localPath",
        "Alice",
        "/home/bob",
        "/storage/emulated",
        "github_pat_",
        "SecretFriend",
    ] {
        assert!(
            !ver_str.contains(forbidden),
            "Sanitized verification leaked forbidden string '{forbidden}': {ver_str}"
        );
    }

    let typed: UgcVerificationMeta = serde_json::from_value(ver_val.clone()).unwrap();
    assert_eq!(typed.schema_version, 1);
    assert_eq!(typed.chaldea_data_version, "2026-12-20-cn");
    assert_eq!(typed.capability_version, "fgaa-cond-v1");

    let proof = typed.simulation_proof.expect("simulationProof");
    assert_eq!(proof.sample_count, 1000);
    assert_eq!(proof.pass_rate, 1.0);
    assert_eq!(proof.exec_safe_pass_rate, 0.0);
    assert_eq!(proof.assumed_requirements.class_board_min.get("saber"), Some(&9999));
    assert_eq!(proof.assumed_requirements.class_board_min.get("caster"), Some(&500));
    assert_eq!(proof.assumed_requirements.grand_board_min, 9999);
    assert!(proof.assumed_requirements.requires_order_change);
    assert!(!proof.assumed_requirements.uses_crit_luck);

    let waiver = typed.waiver.expect("waiver");
    assert_eq!(waiver.reason, "unsupported_mechanic");
    let note = waiver.note.expect("note");
    assert!(note.chars().count() <= 240);
    assert!(note.contains("[REDACTED_PATH]"));
    assert!(note.contains("[REDACTED]"));

    let tel = typed.telemetry_summary.expect("telemetrySummary");
    assert_eq!(tel.runs_completed, 142);
    assert_eq!(tel.actual_3t_rate, 1.0);
    assert_eq!(tel.median_duration_sec, 104.3);
    assert_eq!(tel.avg_support_refreshes, 0.43);
    assert_eq!(tel.device_class, "windows_emu");
    assert_eq!(tel.server, "NA");
    assert_eq!(ver_val["telemetrySummary"]["actual3TRate"], json!(1.0));

    // 3. Invalid waiver reason & invalid schemaVersion rejected cleanly
    let invalid_waiver = json!({
        "schemaVersion": 1,
        "chaldeaDataVersion": "2026-12-20-cn",
        "capabilityVersion": "fgaa-cond-v1",
        "waiver": { "reason": "just_trust_me" }
    });
    assert!(sanitize_verification_meta(&invalid_waiver).is_none());

    let wrong_version = json!({
        "schemaVersion": 99,
        "chaldeaDataVersion": "2026-12-20-cn",
        "capabilityVersion": "fgaa-cond-v1",
        "waiver": { "reason": "unsupported_mechanic" }
    });
    assert!(sanitize_verification_value(&wrong_version).is_none());
}

#[tokio::test]
async fn ugc_verification_meta_discussion_roundtrip_proof_waiver_and_legacy() {
    let tmp = TempDir::new().unwrap();
    let pat = "github_pat_VERIFICATION_ROUNDTRIP_9999";
    let state = Arc::new(Mutex::new(MockGitHubState {
        valid_token: pat.into(),
        viewer_login: "VerifierAuthor".into(),
        ..Default::default()
    }));
    let (_base, endpoints) = start_mock_github(state).await;

    save_and_verify_token(tmp.path(), pat, None, endpoints.clone())
        .await
        .unwrap();

    // (a) Party with simulationProof + telemetrySummary (containing extra PII that must be stripped)
    let proof_payload = UgcPublishPayload {
        marker: "party".into(),
        meta: json!({
            "schemaVersion": 1,
            "kind": "fgaa.onlineParty",
            "id": "party-verified-1",
            "displayName": "Verified Saber 3T",
            "region": "cn",
            "tags": ["90++", "6加成"],
            "verification": {
                "schemaVersion": 1,
                "chaldeaDataVersion": "2026-12-20-cn",
                "capabilityVersion": "fgaa-cond-v1",
                "simulationProof": {
                    "profile": "standard_0.9",
                    "sampleCount": 1000,
                    "passRate": 0.996,
                    "execSafePassRate": 0.996,
                    "assumedRequirements": {
                        "classBoardMin": { "saber": 0 },
                        "grandBoardMin": 0,
                        "usesCritLuck": false,
                        "requiresOrderChange": false
                    },
                    "planFingerprint": "sha256:plan111",
                    "proofDigest": "sha256:proof222"
                },
                "telemetrySummary": {
                    "runsCompleted": 142,
                    "actual3TRate": 0.993,
                    "medianDurationSec": 104.0,
                    "avgSupportRefreshes": 0.4,
                    "deviceClass": "windows_emu",
                    "server": "CN",
                    "runId": "must-strip-run",
                    "profileId": "must-strip-profile",
                    "friendName": "MustStripFriend"
                }
            }
        }),
        data: Some(json!({
            "autoskill_name": "Verified Saber 3T",
            "autoskill_cmd": "a1,b2,c3,4"
        })),
        repo_ref: None,
        expected_repo_kind: None,
    };

    let pub_proof = publish_discussion_service(
        tmp.path(),
        "official",
        "party",
        "[配队][CN][90++/6加成] Verified Saber 3T",
        "0.9 乱数实测稳定",
        &proof_payload,
        None,
        endpoints.clone(),
    )
    .await
    .unwrap();

    // (b) Party with Option A Mario-Maker unsupported_mechanic waiver
    let waiver_payload = UgcPublishPayload {
        marker: "party".into(),
        meta: json!({
            "schemaVersion": 1,
            "kind": "fgaa.onlineParty",
            "id": "party-waived-2",
            "displayName": "Gimmick Quest 3T",
            "region": "jp",
            "tags": ["90++"],
            "verification": {
                "schemaVersion": 1,
                "chaldeaDataVersion": "2026-12-20-jp",
                "capabilityVersion": "fgaa-cond-v1",
                "waiver": {
                    "reason": "unsupported_mechanic",
                    "note": "特殊场地机制，详见 C:\\Users\\Tester\\note.txt"
                }
            }
        }),
        data: Some(json!({
            "autoskill_name": "Gimmick Quest 3T",
            "autoskill_cmd": "a1,4"
        })),
        repo_ref: None,
        expected_repo_kind: None,
    };

    let pub_waiver = publish_discussion_service(
        tmp.path(),
        "official",
        "party",
        "[配队][JP][90++] Gimmick Quest 3T",
        "特殊机制豁免投稿",
        &waiver_payload,
        None,
        endpoints.clone(),
    )
    .await
    .unwrap();

    // (c) Legacy party without `verification`
    let legacy_payload = UgcPublishPayload {
        marker: "party".into(),
        meta: json!({
            "schemaVersion": 1,
            "kind": "fgaa.onlineParty",
            "id": "party-legacy-3",
            "displayName": "Legacy Party",
            "region": "cn",
            "tags": ["周回"]
        }),
        data: Some(json!({
            "autoskill_name": "Legacy Party",
            "autoskill_cmd": "a1,b1,4"
        })),
        repo_ref: None,
        expected_repo_kind: None,
    };

    let pub_legacy = publish_discussion_service(
        tmp.path(),
        "official",
        "party",
        "[配队][CN] Legacy Party",
        "旧版无验证字段",
        &legacy_payload,
        None,
        endpoints.clone(),
    )
    .await
    .unwrap();

    // List discussions via GraphQL: meta.verification is parsed cleanly for all 3 posts
    let listed = list_discussions_service(
        tmp.path(),
        "official",
        "party",
        None,
        None,
        None,
        false,
        None,
        endpoints.clone(),
    )
    .await
    .unwrap();
    assert_eq!(listed.items.len(), 3);

    let item_proof = listed
        .items
        .iter()
        .find(|i| i.number == pub_proof.number)
        .unwrap();
    let proof_ver = item_proof
        .meta
        .as_ref()
        .unwrap()
        .get("verification")
        .expect("proof verification");
    assert_eq!(proof_ver["simulationProof"]["passRate"], json!(0.996));
    assert_eq!(proof_ver["telemetrySummary"]["actual3TRate"], json!(0.993));
    assert!(proof_ver["telemetrySummary"].get("runId").is_none());
    assert!(proof_ver["telemetrySummary"].get("profileId").is_none());
    assert!(proof_ver["telemetrySummary"].get("friendName").is_none());

    let item_waiver = listed
        .items
        .iter()
        .find(|i| i.number == pub_waiver.number)
        .unwrap();
    let waiver_ver = item_waiver
        .meta
        .as_ref()
        .unwrap()
        .get("verification")
        .expect("waiver verification");
    assert_eq!(waiver_ver["waiver"]["reason"], json!("unsupported_mechanic"));
    let waiver_note = waiver_ver["waiver"]["note"].as_str().unwrap();
    assert!(waiver_note.contains("[REDACTED_PATH]"));
    assert!(!waiver_note.contains("C:\\Users\\Tester"));

    let item_legacy = listed
        .items
        .iter()
        .find(|i| i.number == pub_legacy.number)
        .unwrap();
    assert!(item_legacy.meta.as_ref().unwrap().get("verification").is_none());

    // Load discussions via GraphQL & Guest Public HTML
    let loaded_proof = load_discussion_service(
        tmp.path(),
        "official",
        "party",
        &pub_proof.discussion_id,
        Some(pub_proof.number),
        None,
        endpoints.clone(),
    )
    .await
    .unwrap();
    assert_eq!(
        loaded_proof.meta["verification"]["simulationProof"]["proofDigest"],
        json!("sha256:proof222")
    );

    clear_token_from_root(tmp.path()).unwrap();
    let loaded_waiver_html = load_discussion_service(
        tmp.path(),
        "official",
        "party",
        &format!("html:Heptagon196/FGAA#{}", pub_waiver.number),
        Some(pub_waiver.number),
        None,
        endpoints.clone(),
    )
    .await
    .unwrap();
    assert_eq!(loaded_waiver_html.mode, "public_html");
    assert_eq!(
        loaded_waiver_html.meta["verification"]["waiver"]["reason"],
        json!("unsupported_mechanic")
    );

    let loaded_legacy_html = load_discussion_service(
        tmp.path(),
        "official",
        "party",
        &format!("html:Heptagon196/FGAA#{}", pub_legacy.number),
        Some(pub_legacy.number),
        None,
        endpoints,
    )
    .await
    .unwrap();
    assert!(loaded_legacy_html.meta.get("verification").is_none());

    // Manual submission plan also sanitizes verification
    let manual = build_manual_submission_plan(
        "[配队][CN] Manual Verified",
        "说明",
        &proof_payload,
    )
    .unwrap();
    assert!(manual.body.contains("sha256:proof222"));
    assert!(!manual.body.contains("MustStripFriend"));
    assert!(!manual.body.contains("must-strip-run"));
}

#[tokio::test]
async fn ugc_collections_verification_export_inspect_fetch_and_legacy_compat() {
    let tmp = TempDir::new().unwrap();
    let party_data = json!({
        "autoskill_name": "Event 90++ 3T",
        "autoskill_cmd": "a1,b2,c3,4",
        "support_friend_names_list": []
    });

    // 1. Export bundle with one verified entry (containing PII to sanitize) and one legacy entry (no verification)
    let export_dir = tmp.path().join("ver-collection-export");
    let exported = export_collection_repo_bundle_to_root(
        tmp.path(),
        "col-ver",
        &[
            ExportCollectionEntryInput {
                id: "p1".into(),
                title: Some("Verified Team".into()),
                notes: Some("0.90 verified".into()),
                tags: vec!["90++".into()],
                data: party_data.clone(),
                verification: Some(json!({
                    "schemaVersion": 1,
                    "chaldeaDataVersion": "2026-12-20-cn",
                    "capabilityVersion": "fgaa-cond-v1",
                    "simulationProof": {
                        "profile": "standard_0.9",
                        "sampleCount": 1000,
                        "passRate": 0.995,
                        "execSafePassRate": 0.995,
                        "assumedRequirements": {
                            "classBoardMin": { "saber": 0 },
                            "grandBoardMin": 0,
                            "usesCritLuck": false,
                            "requiresOrderChange": false
                        },
                        "planFingerprint": "sha256:colplan1",
                        "proofDigest": "sha256:colproof1"
                    },
                    "telemetrySummary": {
                        "runsCompleted": 50,
                        "actual3TRate": 0.98,
                        "medianDurationSec": 98.5,
                        "avgSupportRefreshes": 0.2,
                        "deviceClass": "android_local",
                        "server": "CN",
                        "runId": "leaked-run",
                        "profileId": "leaked-prof",
                        "friendName": "LeakedFriend"
                    }
                })),
            },
            ExportCollectionEntryInput {
                id: "p2".into(),
                title: Some("Legacy Unverified Team".into()),
                notes: None,
                tags: vec!["90+".into()],
                data: party_data.clone(),
                verification: None,
            },
        ],
        Some(export_dir.to_str().unwrap()),
    )
    .unwrap();
    assert_eq!(exported.mode, "directory");

    let manifest_raw = std::fs::read_to_string(export_dir.join("fgaa-collection.json")).unwrap();
    assert!(!manifest_raw.contains("leaked-run"));
    assert!(!manifest_raw.contains("leaked-prof"));
    assert!(!manifest_raw.contains("LeakedFriend"));
    let manifest_json: Value = serde_json::from_str(&manifest_raw).unwrap();
    let items = manifest_json["items"].as_array().unwrap();
    assert_eq!(items.len(), 2);
    assert_eq!(
        items[0]["verification"]["simulationProof"]["passRate"],
        json!(0.995)
    );
    assert!(items[1].get("verification").is_none());

    // 2. Serve exported manifest + files via mock GitHub repo and verify inspect + fetch round-trip
    let state = Arc::new(Mutex::new(MockGitHubState {
        default_branch: "main".into(),
        ..Default::default()
    }));
    {
        let mut st = state.lock().unwrap();
        st.commits.insert(
            "main".into(),
            ("commit_ver_1".into(), "tree_ver_1".into(), "\"etag-ver-1\"".into()),
        );
        st.trees.insert(
            "tree_ver_1".into(),
            vec![
                json!({ "path": "fgaa-collection.json", "type": "blob", "sha": "blob_manifest" }),
                json!({ "path": "entries/verified-team.fga", "type": "blob", "sha": "blob_p1" }),
                json!({ "path": "entries/legacy-unverified-team.fga", "type": "blob", "sha": "blob_p2" }),
            ],
        );
        // Inject PII in remote manifest to verify inspect & fetch sanitize too
        let mut remote_manifest = manifest_json.clone();
        remote_manifest["items"][0]["verification"]["telemetrySummary"]["friendName"] =
            json!("RemoteInjectedFriend");
        remote_manifest["items"][0]["verification"]["runId"] = json!("remote-run-id");
        st.raw_files.insert(
            ("commit_ver_1".into(), "fgaa-collection.json".into()),
            serde_json::to_vec(&remote_manifest).unwrap(),
        );
        let p1_bytes = std::fs::read(export_dir.join("entries/verified-team.fga")).unwrap();
        let p2_bytes = std::fs::read(export_dir.join("entries/legacy-unverified-team.fga")).unwrap();
        st.raw_files
            .insert(("commit_ver_1".into(), "entries/verified-team.fga".into()), p1_bytes);
        st.raw_files.insert(
            ("commit_ver_1".into(), "entries/legacy-unverified-team.fga".into()),
            p2_bytes,
        );
    }
    let (_base, endpoints) = start_mock_github(state).await;

    let inspected = inspect_github_repo_service(
        tmp.path(),
        "https://github.com/example/ver-repo",
        "party_collection",
        None,
        endpoints.clone(),
    )
    .await
    .unwrap();
    let summary = inspected.collection_summary.expect("collection summary");
    assert_eq!(summary.preview_items.len(), 2);
    let pv0 = summary.preview_items[0]
        .verification
        .as_ref()
        .expect("preview verification");
    assert_eq!(pv0["simulationProof"]["passRate"], json!(0.995));
    assert!(pv0.get("runId").is_none());
    assert!(pv0["telemetrySummary"].get("friendName").is_none());
    assert!(summary.preview_items[1].verification.is_none());

    let fetched = fetch_github_collection_service(
        tmp.path(),
        &inspected.repo_ref,
        None,
        endpoints,
    )
    .await
    .unwrap();
    assert_eq!(fetched.items.len(), 2);
    let fv0 = fetched.items[0]
        .verification
        .as_ref()
        .expect("fetched verification");
    assert_eq!(fv0["simulationProof"]["proofDigest"], json!("sha256:colproof1"));
    assert!(fv0["telemetrySummary"].get("friendName").is_none());
    assert!(fetched.items[1].verification.is_none());
}
