use super::*;
use crate::chaldea_data::merge_atlas_lore_regions;
use crate::pinned_downloader::{
    build_public_http_client, download_pinned_file, evaluate_resume_response, parse_content_range,
    sha256_bytes, PinnedDownloadOptions, ResumeDecision,
};
use crate::voice_asr::audio::{
    cached_audio_path_for_url, compute_audio_signal_stats, concatenate_pcm_segments,
    decode_audio_bytes_to_16k_mono, merge_chunk_transcripts, split_long_audio_chunks,
    validate_chaldea_audio_url, AudioSignalStats, TARGET_SAMPLE_RATE,
};
use crate::voice_asr::commands::transcribe_line_core;
use crate::voice_asr::engine::{
    detect_unreliable_recognition, format_initial_prompt, DynamicWhisperBackend,
    LoadedWhisperModel, MemoryProbe, RawWhisperOutput, VoiceEngineWorker, WhisperBackend,
    WhisperRuntimeInfo, WhisperSegment,
};
use crate::voice_asr::models::{
    build_model_download_url, build_model_status, compute_missing_storage_bytes, delete_model,
    download_model_with_url, final_model_path, import_offline_model, meta_model_path,
    part_model_path, select_model, validate_download_source_config, ModelDownloadTracker,
    PINNED_KOTOBA_MODEL, PINNED_SMALL_MODEL,
};
use crate::voice_asr::store::{
    export_sync_payload, find_cached_model_transcript, import_sync_payload, load_device_state,
    load_servant_transcripts, restore_original_transcript, save_manual_revision,
    upsert_model_transcript,
};
use serde_json::json;
use std::collections::{HashMap, HashSet};
use std::fs;
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicBool, AtomicU64, AtomicUsize, Ordering};
use std::sync::{Arc, Mutex};
use std::time::Duration;

fn temp_test_dir(tag: &str) -> PathBuf {
    let dir = std::env::temp_dir().join(format!(
        "fgaa-voice-asr-{tag}-{}-{}",
        std::process::id(),
        std::time::SystemTime::now()
            .duration_since(std::time::UNIX_EPOCH)
            .unwrap()
            .as_nanos()
    ));
    fs::create_dir_all(&dir).unwrap();
    dir
}

struct MockMemoryProbe {
    avail: AtomicU64,
    total: u64,
}

impl MockMemoryProbe {
    fn new(avail: u64, total: u64) -> Self {
        Self {
            avail: AtomicU64::new(avail),
            total,
        }
    }

    fn set_avail(&self, avail: u64) {
        self.avail.store(avail, Ordering::SeqCst);
    }
}

impl MemoryProbe for MockMemoryProbe {
    fn memory_bytes(&self) -> (Option<u64>, Option<u64>) {
        (Some(self.avail.load(Ordering::SeqCst)), Some(self.total))
    }
}

struct MockWhisperState {
    fail_paths_containing: Mutex<HashSet<String>>,
    live_loaded_count: AtomicUsize,
    max_concurrent_loaded: AtomicUsize,
    total_loads: AtomicUsize,
    transcribe_delay_ms: AtomicU64,
    response_text: Mutex<String>,
}

impl MockWhisperState {
    fn new() -> Arc<Self> {
        Arc::new(Self {
            fail_paths_containing: Mutex::new(HashSet::new()),
            live_loaded_count: AtomicUsize::new(0),
            max_concurrent_loaded: AtomicUsize::new(0),
            total_loads: AtomicUsize::new(0),
            transcribe_delay_ms: AtomicU64::new(0),
            response_text: Mutex::new("サーヴァント、セイバー。召喚に応じ参上した。".to_string()),
        })
    }
}

struct MockWhisperBackend {
    state: Arc<MockWhisperState>,
}

struct MockLoadedModel {
    state: Arc<MockWhisperState>,
}

impl Drop for MockLoadedModel {
    fn drop(&mut self) {
        self.state.live_loaded_count.fetch_sub(1, Ordering::SeqCst);
    }
}

impl LoadedWhisperModel for MockLoadedModel {
    fn transcribe_ja(
        &mut self,
        _samples: &[f32],
        _n_threads: i32,
        _initial_prompt: Option<&str>,
        abort_flag: &Arc<AtomicBool>,
    ) -> Result<RawWhisperOutput, String> {
        let delay = self.state.transcribe_delay_ms.load(Ordering::SeqCst);
        if delay > 0 {
            let steps = (delay / 10).max(1);
            for _ in 0..steps {
                if abort_flag.load(Ordering::SeqCst) {
                    return Err("CANCELLED".to_string());
                }
                std::thread::sleep(Duration::from_millis(10));
            }
        }
        if abort_flag.load(Ordering::SeqCst) {
            return Err("CANCELLED".to_string());
        }
        let txt = self.state.response_text.lock().unwrap().clone();
        Ok(RawWhisperOutput {
            text: txt.clone(),
            segments: vec![WhisperSegment {
                start_ms: 0,
                end_ms: 2000,
                text: txt,
                no_speech_prob: 0.05,
                avg_logprob: -0.25,
            }],
        })
    }
}

impl WhisperBackend for MockWhisperBackend {
    fn runtime_info(&self) -> WhisperRuntimeInfo {
        WhisperRuntimeInfo {
            available: true,
            path: Some("mock://fgaa_whisper".to_string()),
            version: Some("1.0.0 (mock)".to_string()),
            error: None,
        }
    }

    fn load_model(&self, model_path: &Path) -> Result<Box<dyn LoadedWhisperModel>, String> {
        let path_str = model_path.to_string_lossy();
        let fails = self.state.fail_paths_containing.lock().unwrap();
        if fails.iter().any(|needle| path_str.contains(needle)) {
            return Err(format!("mock load failure for {path_str}"));
        }
        self.state.total_loads.fetch_add(1, Ordering::SeqCst);
        let now = self.state.live_loaded_count.fetch_add(1, Ordering::SeqCst) + 1;
        self.state
            .max_concurrent_loaded
            .fetch_max(now, Ordering::SeqCst);
        Ok(Box::new(MockLoadedModel {
            state: self.state.clone(),
        }))
    }
}

/// Build a valid 16-bit PCM WAV byte vector in memory for pure-Rust symphonia decode testing.
fn make_pcm16_wav_bytes(sample_rate: u32, channels: u16, freq_hz: f32, duration_secs: f32) -> Vec<u8> {
    let num_frames = (sample_rate as f32 * duration_secs).round() as usize;
    let data_bytes_len = (num_frames * channels as usize * 2) as u32;
    let byte_rate = sample_rate * channels as u32 * 2;
    let block_align = channels * 2;

    let mut out = Vec::with_capacity(44 + data_bytes_len as usize);
    out.extend_from_slice(b"RIFF");
    out.extend_from_slice(&(36 + data_bytes_len).to_le_bytes());
    out.extend_from_slice(b"WAVE");
    out.extend_from_slice(b"fmt ");
    out.extend_from_slice(&16u32.to_le_bytes()); // PCM chunk size
    out.extend_from_slice(&1u16.to_le_bytes()); // PCM format
    out.extend_from_slice(&channels.to_le_bytes());
    out.extend_from_slice(&sample_rate.to_le_bytes());
    out.extend_from_slice(&byte_rate.to_le_bytes());
    out.extend_from_slice(&block_align.to_le_bytes());
    out.extend_from_slice(&16u16.to_le_bytes()); // bits per sample
    out.extend_from_slice(b"data");
    out.extend_from_slice(&data_bytes_len.to_le_bytes());

    for i in 0..num_frames {
        let t = i as f32 / sample_rate as f32;
        let sample = (2.0 * std::f32::consts::PI * freq_hz * t).sin() * 0.4;
        let q = (sample * i16::MAX as f32).round() as i16;
        for _ in 0..channels {
            out.extend_from_slice(&q.to_le_bytes());
        }
    }
    out
}

#[test]
fn pinned_model_metadata_matches_spec_exactly() {
    assert_eq!(PINNED_SMALL_MODEL.filename, "ggml-small-q5_1.bin");
    assert_eq!(PINNED_SMALL_MODEL.repo, "ggerganov/whisper.cpp");
    assert_eq!(
        PINNED_SMALL_MODEL.revision,
        "5359861c739e955e79d9a303bcbc70fb988958b1"
    );
    assert_eq!(PINNED_SMALL_MODEL.expected_bytes, 190_085_487);
    assert_eq!(
        PINNED_SMALL_MODEL.sha256,
        "ae85e4a935d7a567bd102fe55afc16bb595bdb618e11b2fc7591bc08120411bb"
    );

    assert_eq!(
        PINNED_KOTOBA_MODEL.filename,
        "ggml-kotoba-whisper-v2.0-q5_0.bin"
    );
    assert_eq!(
        PINNED_KOTOBA_MODEL.repo,
        "kotoba-tech/kotoba-whisper-v2.0-ggml"
    );
    assert_eq!(
        PINNED_KOTOBA_MODEL.revision,
        "e3a0cf6a62b95911703cfb97d819292e058f12c3"
    );
    assert_eq!(PINNED_KOTOBA_MODEL.expected_bytes, 537_819_875);
    assert_eq!(
        PINNED_KOTOBA_MODEL.sha256,
        "4a3b92192b5d3578ff854a5876213e2e27af0c2d357492c2d14271e82c303658"
    );
}

#[test]
fn hf_download_source_replacement_and_security_validation() {
    let default_src = VoiceDownloadSourceConfig::default();
    assert_eq!(default_src.provider, VoiceDownloadProvider::Huggingface);
    assert!(!default_src.allow_auto_fallback);

    let small_url = build_model_download_url(&PINNED_SMALL_MODEL, &default_src).unwrap();
    assert_eq!(
        small_url,
        "https://huggingface.co/ggerganov/whisper.cpp/resolve/5359861c739e955e79d9a303bcbc70fb988958b1/ggml-small-q5_1.bin"
    );

    let mirror_src = VoiceDownloadSourceConfig {
        provider: VoiceDownloadProvider::HfMirror,
        custom_base_url: None,
        allow_auto_fallback: false,
    };
    let kotoba_mirror = build_model_download_url(&PINNED_KOTOBA_MODEL, &mirror_src).unwrap();
    assert_eq!(
        kotoba_mirror,
        "https://hf-mirror.com/kotoba-tech/kotoba-whisper-v2.0-ggml/resolve/e3a0cf6a62b95911703cfb97d819292e058f12c3/ggml-kotoba-whisper-v2.0-q5_0.bin"
    );

    let custom_ok = VoiceDownloadSourceConfig {
        provider: VoiceDownloadProvider::Custom,
        custom_base_url: Some("https://models.example.org/hf-cache/".to_string()),
        allow_auto_fallback: true,
    };
    let custom_url = build_model_download_url(&PINNED_SMALL_MODEL, &custom_ok).unwrap();
    assert_eq!(
        custom_url,
        "https://models.example.org/hf-cache/ggerganov/whisper.cpp/resolve/5359861c739e955e79d9a303bcbc70fb988958b1/ggml-small-q5_1.bin"
    );

    // Reject HTTP, embedded credentials, query string, or empty URL
    for bad in [
        "http://hf-mirror.com",
        "https://user:pass@hf-mirror.com",
        "https://token@models.example.org",
        "https://models.example.org?token=123",
        "",
    ] {
        let cfg = VoiceDownloadSourceConfig {
            provider: VoiceDownloadProvider::Custom,
            custom_base_url: Some(bad.to_string()),
            allow_auto_fallback: false,
        };
        assert!(
            validate_download_source_config(&cfg).is_err(),
            "should reject invalid custom source: {bad}"
        );
    }
}

#[test]
fn content_range_and_http_206_vs_200_decision_rules() {
    let cr = parse_content_range("bytes 100-199/500").unwrap();
    assert_eq!(cr.start, 100);
    assert_eq!(cr.end, 199);
    assert_eq!(cr.total, Some(500));
    assert!(parse_content_range("bytes 200-100/500").is_none());
    assert!(parse_content_range("bytes 0-500/500").is_none());

    // Valid 206 resume -> Append
    assert_eq!(
        evaluate_resume_response(
            100,
            500,
            reqwest::StatusCode::PARTIAL_CONTENT,
            Some("bytes 100-499/500"),
            Some(400),
            Some("\"etag1\""),
            Some("\"etag1\""),
            None,
            None,
            true,
        ),
        ResumeDecision::Append
    );

    // HTTP 200 during resume -> NEVER Append!
    let dec_strict = evaluate_resume_response(
        100,
        500,
        reqwest::StatusCode::OK,
        None,
        Some(500),
        None,
        None,
        None,
        None,
        true,
    );
    assert!(matches!(dec_strict, ResumeDecision::Reject(_)));

    let dec_restart = evaluate_resume_response(
        100,
        500,
        reqwest::StatusCode::OK,
        None,
        Some(500),
        None,
        None,
        None,
        None,
        false,
    );
    assert!(matches!(dec_restart, ResumeDecision::RestartFromZero { .. }));

    // Mismatched Content-Range start or total -> Reject
    assert!(matches!(
        evaluate_resume_response(
            100,
            500,
            reqwest::StatusCode::PARTIAL_CONTENT,
            Some("bytes 50-499/500"),
            Some(450),
            None,
            None,
            None,
            None,
            false,
        ),
        ResumeDecision::Reject(_)
    ));
    assert!(matches!(
        evaluate_resume_response(
            100,
            500,
            reqwest::StatusCode::PARTIAL_CONTENT,
            Some("bytes 100-599/600"),
            Some(500),
            None,
            None,
            None,
            None,
            false,
        ),
        ResumeDecision::Reject(_)
    ));
}

#[tokio::test]
async fn live_http_206_resume_200_forbid_append_and_zero_credentials() {
    use axum::{
        body::Body,
        extract::State,
        http::{header, HeaderMap, StatusCode},
        response::Response,
        routing::get,
        Router,
    };

    let payload: Vec<u8> = (0..2048u32).map(|i| ((i * 31 + 7) % 251) as u8).collect();
    let expected_sha = sha256_bytes(&payload);
    let saw_auth_or_cookie = Arc::new(AtomicBool::new(false));
    let force_200_on_range = Arc::new(AtomicBool::new(false));

    #[derive(Clone)]
    struct ServerState {
        payload: Arc<Vec<u8>>,
        saw_auth: Arc<AtomicBool>,
        force_200: Arc<AtomicBool>,
    }

    let state = ServerState {
        payload: Arc::new(payload.clone()),
        saw_auth: saw_auth_or_cookie.clone(),
        force_200: force_200_on_range.clone(),
    };

    let app = Router::new()
        .route(
            "/model.bin",
            get(|State(st): State<ServerState>, headers: HeaderMap| async move {
                if headers.contains_key(header::AUTHORIZATION)
                    || headers.contains_key(header::COOKIE)
                {
                    st.saw_auth.store(true, Ordering::SeqCst);
                }
                let total = st.payload.len();
                if let Some(range_val) = headers.get(header::RANGE).and_then(|v| v.to_str().ok()) {
                    if !st.force_200.load(Ordering::SeqCst) {
                        if let Some(start_str) = range_val
                            .strip_prefix("bytes=")
                            .and_then(|s| s.strip_suffix('-'))
                        {
                            if let Ok(start) = start_str.parse::<usize>() {
                                let slice = st.payload[start..].to_vec();
                                return Response::builder()
                                    .status(StatusCode::PARTIAL_CONTENT)
                                    .header(
                                        header::CONTENT_RANGE,
                                        format!("bytes {start}-{}/{total}", total - 1),
                                    )
                                    .header(header::ETAG, "\"v1\"")
                                    .header(header::CONTENT_LENGTH, slice.len())
                                    .body(Body::from(slice))
                                    .unwrap();
                            }
                        }
                    }
                }
                Response::builder()
                    .status(StatusCode::OK)
                    .header(header::ETAG, "\"v1\"")
                    .header(header::CONTENT_LENGTH, total)
                    .body(Body::from(st.payload.as_ref().clone()))
                    .unwrap()
            }),
        )
        .with_state(state);

    let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
    let addr = listener.local_addr().unwrap();
    let server_handle = tokio::spawn(async move {
        let _ = axum::serve(listener, app).await;
    });

    let dir = temp_test_dir("http206");
    let part = dir.join("model.part");
    let meta = dir.join("model.meta.json");
    let url = format!("http://{addr}/model.bin");
    let client = build_public_http_client(Some(10)).unwrap();
    let cancel = AtomicBool::new(false);

    // 1. Seed first 600 bytes as a paused partial download, then resume via HTTP 206.
    fs::write(&part, &payload[..600]).unwrap();
    fs::write(
        &meta,
        serde_json::to_vec(&crate::pinned_downloader::PartialDownloadMeta {
            pinned_url: url.clone(),
            sha256: expected_sha.clone(),
            expected_size: payload.len() as u64,
            etag: Some("\"v1\"".to_string()),
            last_modified: None,
        })
        .unwrap(),
    )
    .unwrap();

    let out = download_pinned_file(
        &client,
        &url,
        payload.len() as u64,
        &expected_sha,
        &part,
        &meta,
        &cancel,
        &PinnedDownloadOptions::default(),
        |_| {},
    )
    .await
    .unwrap();
    assert!(out.resumed);
    assert!(!out.restarted_from_zero);
    assert_eq!(out.sha256, expected_sha);
    assert_eq!(fs::read(&part).unwrap(), payload);
    assert!(!saw_auth_or_cookie.load(Ordering::SeqCst));

    // 2. Server returns HTTP 200 on Range request -> must NEVER append to existing partial!
    force_200_on_range.store(true, Ordering::SeqCst);
    fs::write(&part, &payload[..512]).unwrap();
    let strict_err = download_pinned_file(
        &client,
        &url,
        payload.len() as u64,
        &expected_sha,
        &part,
        &meta,
        &cancel,
        &PinnedDownloadOptions {
            reject_200_on_resume: true,
            ..Default::default()
        },
        |_| {},
    )
    .await;
    assert!(strict_err.is_err());
    // Partial file must remain uncorrupted (still 512 bytes, NOT 512 + 2048!)
    assert_eq!(fs::metadata(&part).unwrap().len(), 512);

    // Non-strict mode restarts cleanly from byte 0 (truncating instead of appending!)
    let restart_out = download_pinned_file(
        &client,
        &url,
        payload.len() as u64,
        &expected_sha,
        &part,
        &meta,
        &cancel,
        &PinnedDownloadOptions {
            reject_200_on_resume: false,
            ..Default::default()
        },
        |_| {},
    )
    .await
    .unwrap();
    assert!(!restart_out.resumed);
    assert!(restart_out.restarted_from_zero);
    assert_eq!(fs::read(&part).unwrap(), payload);

    server_handle.abort();
    let _ = fs::remove_dir_all(&dir);
}

#[test]
fn storage_shortage_and_wrong_file_rejection() {
    let missing = compute_missing_storage_bytes(
        PINNED_KOTOBA_MODEL.expected_bytes,
        0,
        Some(100 * 1024 * 1024),
    );
    assert!(missing.is_some());
    assert!(missing.unwrap() > 400 * 1024 * 1024);

    let enough = compute_missing_storage_bytes(
        PINNED_SMALL_MODEL.expected_bytes,
        0,
        Some(1024 * 1024 * 1024),
    );
    assert!(enough.is_none());

    // Offline import with wrong size must fail cleanly without publishing
    let dir = temp_test_dir("wrong-file");
    let bad_file = dir.join("bad.bin");
    fs::write(&bad_file, b"not a valid whisper model").unwrap();
    let mock_state = MockWhisperState::new();
    let worker = VoiceEngineWorker::new(
        Arc::new(MockWhisperBackend {
            state: mock_state.clone(),
        }),
        Arc::new(MockMemoryProbe::new(8 * 1024 * 1024 * 1024, 16 * 1024 * 1024 * 1024)),
        Duration::from_secs(60),
    );
    let tracker = ModelDownloadTracker::new();

    let err = import_offline_model(
        &dir,
        &worker,
        &tracker,
        VoiceModelId::Small,
        &bad_file,
        true,
        Some(Some(4 * 1024 * 1024 * 1024)),
    )
    .unwrap_err();
    assert!(err.contains("大小不匹配"));
    assert!(!final_model_path(&dir, VoiceModelId::Small).exists());

    let _ = fs::remove_dir_all(&dir);
}

#[test]
fn audio_allowlist_wav_decode_resample_delay_concat_and_long_chunk_dedup() {
    // 1. Strict Chaldea audio URL allowlist
    assert!(validate_chaldea_audio_url(
        "https://static.atlasacademy.io/JP/Audio/Servants_100100/0_S001.mp3"
    )
    .is_ok());
    assert!(validate_chaldea_audio_url(
        "https://static.atlas.chaldea.center/JP/Audio/Servants_100100/0_S001.mp3"
    )
    .is_ok());
    assert!(validate_chaldea_audio_url("https://evil.example.com/mic.mp3").is_err());
    assert!(validate_chaldea_audio_url("http://static.atlasacademy.io/JP/Audio/a.mp3").is_err());
    assert!(
        validate_chaldea_audio_url("https://user:pass@static.atlasacademy.io/JP/Audio/a.mp3")
            .is_err()
    );

    // 2. Decode 44.1 kHz stereo WAV -> resample to 16 kHz mono PCM
    let wav = make_pcm16_wav_bytes(44_100, 2, 440.0, 0.5);
    let pcm16 = decode_audio_bytes_to_16k_mono(&wav, Some("wav")).unwrap();
    // 0.5s at 16 kHz = 8000 samples (allow tiny rounding slack)
    assert!(
        (pcm16.len() as isize - 8000).abs() <= 16,
        "expected ~8000 samples, got {}",
        pcm16.len()
    );
    let stats = compute_audio_signal_stats(&pcm16);
    assert!(stats.peak > 0.25);
    assert!(stats.duration_ms >= 490 && stats.duration_ms <= 510);

    // 3. Multi-segment concatenation with delay silence
    let seg_a = vec![0.2f32; 1600]; // 0.1s
    let seg_b = vec![-0.2f32; 3200]; // 0.2s
    let joined = concatenate_pcm_segments(&[(0.25, seg_a), (0.5, seg_b)]);
    // 0.25s(4000) + 1600 + 0.5s(8000) + 3200 = 16800
    assert_eq!(joined.len(), 16_800);
    assert!(joined[..4000].iter().all(|&x| x == 0.0));
    assert!((joined[4000] - 0.2).abs() < 1e-6);
    assert!(joined[5600..13600].iter().all(|&x| x == 0.0));
    assert!((joined[13600] + 0.2).abs() < 1e-6);

    // 4. >30s long audio split around silence pause (NEVER truncated!)
    let sr = TARGET_SAMPLE_RATE as usize;
    let mut long_pcm = vec![0.15f32; 45 * sr]; // 45s continuous speech
    // Insert a clear 1-second silence pause from 24.0s to 25.0s
    for s in &mut long_pcm[24 * sr..25 * sr] {
        *s = 0.0;
    }
    let chunks = split_long_audio_chunks(&long_pcm);
    assert_eq!(chunks.len(), 2);
    assert_eq!(chunks[0].start_sample, 0);
    // Cut should land right inside the 24s..25s silence pause
    assert!(
        chunks[0].end_sample >= 24 * sr && chunks[0].end_sample <= 25 * sr,
        "expected cut inside 24s..25s pause, got {:.2}s",
        chunks[0].end_sample as f64 / sr as f64
    );
    assert_eq!(chunks.last().unwrap().end_sample, long_pcm.len());

    // 5. Japanese chunk boundary overlap deduplication
    let merged = merge_chunk_transcripts(&[
        "我が名はアルトリア・ペンドラゴン。約束された勝利の剣".to_string(),
        "約束された勝利の剣、エクスカリバー！".to_string(),
    ]);
    assert_eq!(
        merged,
        "我が名はアルトリア・ペンドラゴン。約束された勝利の剣、エクスカリバー！"
    );
}

#[test]
fn worker_single_model_switch_rollback_idle_unload_cancel_and_low_memory() {
    let dir = temp_test_dir("worker");
    let small_path = final_model_path(&dir, VoiceModelId::Small);
    let kotoba_path = final_model_path(&dir, VoiceModelId::Kotoba);
    fs::create_dir_all(small_path.parent().unwrap()).unwrap();
    fs::write(&small_path, b"mock-small").unwrap();
    fs::write(&kotoba_path, b"mock-kotoba").unwrap();

    let mock_state = MockWhisperState::new();
    let mem = Arc::new(MockMemoryProbe::new(
        6 * 1024 * 1024 * 1024,
        16 * 1024 * 1024 * 1024,
    ));
    let worker = VoiceEngineWorker::new(
        Arc::new(MockWhisperBackend {
            state: mock_state.clone(),
        }),
        mem.clone(),
        Duration::from_millis(200),
    );

    // 1. Select Small -> succeeds and stays resident
    let sel_small = select_model(&dir, &worker, Some(VoiceModelId::Small)).unwrap();
    assert!(sel_small.ok);
    assert_eq!(sel_small.active_model_id, Some(VoiceModelId::Small));
    assert_eq!(worker.loaded_model_id(), Some(VoiceModelId::Small));

    // 2. Simulate Kotoba trial-load failure -> must rollback active selection to Small!
    mock_state
        .fail_paths_containing
        .lock()
        .unwrap()
        .insert("kotoba".to_string());
    let sel_kotoba_fail = select_model(&dir, &worker, Some(VoiceModelId::Kotoba)).unwrap();
    assert!(!sel_kotoba_fail.ok);
    assert_eq!(sel_kotoba_fail.active_model_id, Some(VoiceModelId::Small));
    assert_eq!(load_device_state(&dir).active_model_id, Some(VoiceModelId::Small));
    assert_eq!(worker.loaded_model_id(), Some(VoiceModelId::Small));

    // 3. Clear failure -> switching to Kotoba succeeds and NEVER holds 2 models simultaneously!
    mock_state.fail_paths_containing.lock().unwrap().clear();
    let sel_kotoba_ok = select_model(&dir, &worker, Some(VoiceModelId::Kotoba)).unwrap();
    assert!(sel_kotoba_ok.ok);
    assert_eq!(worker.loaded_model_id(), Some(VoiceModelId::Kotoba));
    assert_eq!(mock_state.max_concurrent_loaded.load(Ordering::SeqCst), 1);

    // 4. Consecutive batch transcription reuses warm loaded model (no extra load)
    let loads_before = mock_state.total_loads.load(Ordering::SeqCst);
    let sample_pcm = vec![0.2f32; TARGET_SAMPLE_RATE as usize];
    let stats = compute_audio_signal_stats(&sample_pcm);
    let r1 = worker
        .transcribe(
            VoiceModelId::Kotoba,
            kotoba_path.clone(),
            sample_pcm.clone(),
            stats.clone(),
            None,
            Some("batch-1".to_string()),
            true,
        )
        .unwrap();
    assert_eq!(r1.load_time_ms, 0);
    assert_eq!(mock_state.total_loads.load(Ordering::SeqCst), loads_before);

    // 5. Low-memory stops batch dispatch, while single manual run still works with warning
    mem.set_avail(256 * 1024 * 1024); // 256 MiB < critical 1 GiB for Kotoba
    let batch_err = worker
        .transcribe(
            VoiceModelId::Kotoba,
            kotoba_path.clone(),
            sample_pcm.clone(),
            stats.clone(),
            None,
            Some("batch-2".to_string()),
            true,
        )
        .unwrap_err();
    assert!(batch_err.starts_with("LOW_MEMORY_STOP:"));

    let manual_ok = worker
        .transcribe(
            VoiceModelId::Kotoba,
            kotoba_path.clone(),
            sample_pcm.clone(),
            stats.clone(),
            None,
            None,
            false,
        )
        .unwrap();
    assert!(manual_ok.low_memory_warning);

    // 6. Cooperative cancellation aborts running inference
    mem.set_avail(6 * 1024 * 1024 * 1024);
    mock_state.transcribe_delay_ms.store(300, Ordering::SeqCst);
    let worker = Arc::new(worker);
    let w_bg = worker.clone();
    let kp_bg = kotoba_path.clone();
    let pcm_bg = sample_pcm.clone();
    let stats_bg = stats.clone();
    let handle = std::thread::spawn(move || {
        w_bg.transcribe(
            VoiceModelId::Kotoba,
            kp_bg,
            pcm_bg,
            stats_bg,
            None,
            Some("cancel-job".to_string()),
            false,
        )
    });
    std::thread::sleep(Duration::from_millis(50));
    assert!(worker.cancel_transcription(Some("cancel-job")));
    let cancel_res = handle.join().unwrap();
    assert_eq!(cancel_res.unwrap_err(), "CANCELLED");

    // 7. Idle timeout releases model memory automatically
    std::thread::sleep(Duration::from_millis(350));
    assert_eq!(worker.loaded_model_id(), None);
    assert_eq!(mock_state.live_loaded_count.load(Ordering::SeqCst), 0);

    let _ = fs::remove_dir_all(&dir);
}

#[test]
fn unreliable_detection_and_prompt_sanitization() {
    let normal_stats = AudioSignalStats {
        duration_ms: 3500,
        rms: 0.12,
        peak: 0.45,
        active_speech_ms: 2800,
    };
    let good_seg = vec![WhisperSegment {
        start_ms: 0,
        end_ms: 3500,
        text: "サーヴァント、セイバー。召喚に応じ参上した。".to_string(),
        no_speech_prob: 0.04,
        avg_logprob: -0.22,
    }];
    let (unrel, reasons) = detect_unreliable_recognition(
        "サーヴァント、セイバー。召喚に応じ参上した。",
        &good_seg,
        &normal_stats,
    );
    assert!(!unrel, "normal dialogue should be reliable: {reasons:?}");

    // Silence / blank
    let silent_stats = AudioSignalStats {
        duration_ms: 1000,
        rms: 0.0001,
        peak: 0.0005,
        active_speech_ms: 0,
    };
    let (u_sil, r_sil) = detect_unreliable_recognition("", &[], &silent_stats);
    assert!(u_sil);
    assert!(r_sil.contains(&"silence_or_empty".to_string()));

    // Short exclamation
    let short_stats = AudioSignalStats {
        duration_ms: 700,
        rms: 0.1,
        peak: 0.4,
        active_speech_ms: 400,
    };
    let (u_short, r_short) = detect_unreliable_recognition("はっ！", &[], &short_stats);
    assert!(u_short);
    assert!(r_short.contains(&"short_exclamation".to_string()));

    // Repetition loop
    let (u_rep, r_rep) = detect_unreliable_recognition(
        "ありがとうありがとうありがとう",
        &good_seg,
        &normal_stats,
    );
    assert!(u_rep);
    assert!(r_rep.contains(&"repetition_loop".to_string()));

    // Low confidence
    let low_conf_seg = vec![WhisperSegment {
        start_ms: 0,
        end_ms: 2000,
        text: "テスト".to_string(),
        no_speech_prob: 0.88,
        avg_logprob: -1.7,
    }];
    let (u_low, r_low) = detect_unreliable_recognition("テスト", &low_conf_seg, &normal_stats);
    assert!(u_low);
    assert!(r_low.contains(&"low_confidence".to_string()));

    // Prompt builder drops overly long reference answers and caps length
    let (prompt, terms) = format_initial_prompt(&[
        "アルトリア・ペンドラゴン".to_string(),
        "約束された勝利の剣".to_string(),
        "エクスカリバー".to_string(),
        "これは非常に長い完全な台詞の参考答案であり、プロンプトにそのまま渡してはいけない文章です。".to_string(),
    ]);
    assert_eq!(terms.len(), 3);
    assert!(!prompt.contains("参考答案"));
}

#[test]
fn dual_model_storage_revisions_delete_preservation_and_webdav_sync_boundary() {
    let dir = temp_test_dir("store");
    let svt_id = 100100;
    let voice_key = "home:0_S001";
    let audio_hash = "abc123deadbeef";

    // Upsert Small result and Kotoba result side by side
    upsert_model_transcript(
        &dir,
        svt_id,
        voice_key,
        &["0_S001".to_string()],
        VoiceModelTranscript {
            model_id: VoiceModelId::Small,
            model_version: PINNED_SMALL_MODEL.revision.to_string(),
            audio_content_sha256: audio_hash.to_string(),
            text: "Small 原文".to_string(),
            unreliable: false,
            unreliable_reasons: Vec::new(),
            used_initial_prompt: true,
            audio_duration_ms: 2500,
            transcribe_time_ms: 420,
            created_at: "2026-12-20T00:00:00Z".to_string(),
        },
    )
    .unwrap();

    upsert_model_transcript(
        &dir,
        svt_id,
        voice_key,
        &["0_S001".to_string()],
        VoiceModelTranscript {
            model_id: VoiceModelId::Kotoba,
            model_version: PINNED_KOTOBA_MODEL.revision.to_string(),
            audio_content_sha256: audio_hash.to_string(),
            text: "Kotoba 原文".to_string(),
            unreliable: false,
            unreliable_reasons: Vec::new(),
            used_initial_prompt: true,
            audio_duration_ms: 2500,
            transcribe_time_ms: 910,
            created_at: "2026-12-20T00:01:00Z".to_string(),
        },
    )
    .unwrap();

    // Cache hit checks exact (svtId, voiceKey, audioContentSha256, modelId, modelVersion)
    assert!(find_cached_model_transcript(
        &dir,
        svt_id,
        voice_key,
        audio_hash,
        VoiceModelId::Small,
        PINNED_SMALL_MODEL.revision,
    )
    .is_some());
    assert!(find_cached_model_transcript(
        &dir,
        svt_id,
        voice_key,
        "different_audio_hash",
        VoiceModelId::Small,
        PINNED_SMALL_MODEL.revision,
    )
    .is_none());

    // Manual revision preserves both model results & restores cleanly
    let revised = save_manual_revision(
        &dir,
        svt_id,
        voice_key,
        "玩家手工修订日文",
        Some(VoiceModelId::Kotoba),
    )
    .unwrap();
    assert_eq!(revised.results_by_model.len(), 2);
    assert_eq!(
        revised.manual_revision.as_ref().unwrap().text,
        "玩家手工修订日文"
    );

    // Deleting active model MUST preserve saved transcripts and return activeModelId = None!
    let small_path = final_model_path(&dir, VoiceModelId::Small);
    fs::create_dir_all(small_path.parent().unwrap()).unwrap();
    fs::write(&small_path, b"mock").unwrap();
    let mock_state = MockWhisperState::new();
    let worker = VoiceEngineWorker::new(
        Arc::new(MockWhisperBackend { state: mock_state }),
        Arc::new(MockMemoryProbe::new(8 * 1024 * 1024 * 1024, 16 * 1024 * 1024 * 1024)),
        Duration::from_secs(60),
    );
    let tracker = ModelDownloadTracker::new();
    assert!(select_model(&dir, &worker, Some(VoiceModelId::Small)).unwrap().ok);
    delete_model(&dir, &worker, &tracker, VoiceModelId::Small).unwrap();
    assert_eq!(load_device_state(&dir).active_model_id, None);
    let kept = load_servant_transcripts(&dir, svt_id);
    assert!(kept.records.contains_key(voice_key));
    assert_eq!(
        kept.records[voice_key].manual_revision.as_ref().unwrap().text,
        "玩家手工修订日文"
    );

    // WebDAV sync payload export contains ONLY text & revisions (no model/audio/progress)
    let payload = export_sync_payload(&dir).unwrap();
    assert_eq!(payload.schema_version, 1);
    assert_eq!(payload.records.len(), 1);
    let serialized = serde_json::to_string(&payload).unwrap();
    assert!(!serialized.contains("ggml-small"));
    assert!(!serialized.contains("localPath"));

    // Import into a clean second device root
    let dir2 = temp_test_dir("store-device2");
    let summary = import_sync_payload(&dir2, payload, true).unwrap();
    assert_eq!(summary.imported_servants, 1);
    assert_eq!(summary.imported_records, 1);
    let restored = restore_original_transcript(&dir2, svt_id, voice_key, Some(VoiceModelId::Small))
        .unwrap();
    assert!(restored.manual_revision.is_none());
    assert_eq!(restored.results_by_model["small"].text, "Small 原文");
    assert_eq!(restored.results_by_model["kotoba"].text, "Kotoba 原文");

    let _ = fs::remove_dir_all(&dir);
    let _ = fs::remove_dir_all(&dir2);
}

#[test]
fn chaldea_cross_region_matching_uses_exact_identity_never_index() {
    let cn_json = json!({
        "profile": {
            "comments": [],
            "voices": [{
                "svtId": 100100,
                "voicePrefix": 1,
                "type": "home",
                "voiceLines": [
                    {
                        "name": "对话 2",
                        "id": ["0_B020"],
                        "form": [2],
                        "subtitle": "中文台词B",
                        "text": ["不应使用的CN回退"],
                        "audioAssets": [
                            "https://static.atlasacademy.io/JP/Audio/S100100/b1.mp3",
                            "https://static.atlasacademy.io/JP/Audio/S100100/b2.mp3"
                        ],
                        "delay": [0.0, 1.25],
                        "conds": [{"condType": "svtGet", "value": 100200}]
                    },
                    {
                        "name": "对话 1",
                        "id": ["0_A010"],
                        "form": [1],
                        "subtitle": "",
                        "text": ["中文拼接1", "", "中文拼接2"],
                        "audioAssets": ["https://static.atlasacademy.io/JP/Audio/S100100/a1.mp3"],
                        "delay": [0.5]
                    }
                ]
            }]
        }
    });

    // JP has the lines in REVERSED order + an extra JP-only line + text-fallback line!
    let jp_json = json!({
        "profile": {
            "comments": [],
            "voices": [{
                "svtId": 100100,
                "voicePrefix": 1,
                "type": "home",
                "voiceLines": [
                    {
                        "name": "会話1",
                        "id": ["0_A010"],
                        "form": [1],
                        "subtitle": "",
                        "text": ["日文拼接1", " ", "日文拼接2"],
                        "audioAssets": ["https://static.atlasacademy.io/JP/Audio/S100100/a1.mp3"],
                        "delay": [0.5]
                    },
                    {
                        "name": "会話2",
                        "id": ["0_B020"],
                        "form": [2],
                        "subtitle": "日文台词B",
                        "text": ["不应使用的JP回退"],
                        "audioAssets": [
                            "https://static.atlasacademy.io/JP/Audio/S100100/b1.mp3",
                            "https://static.atlasacademy.io/JP/Audio/S100100/b2.mp3"
                        ],
                        "delay": [0.0, 1.25]
                    },
                    {
                        "name": "JP新增台词",
                        "id": ["0_C030"],
                        "form": [3],
                        "subtitle": "仅日服台词C",
                        "audioAssets": ["https://static.atlasacademy.io/JP/Audio/S100100/c1.mp3"],
                        "delay": [0.0]
                    }
                ]
            }]
        }
    });

    let lore = merge_atlas_lore_regions(
        100100,
        "CN",
        &cn_json,
        Some(&cn_json),
        Some(&jp_json),
        false,
        &HashMap::new(),
        &HashMap::new(),
    );

    assert_eq!(lore.voice_groups.len(), 1);
    let lines = &lore.voice_groups[0].lines;
    assert_eq!(lines.len(), 3);

    let line_b = lines.iter().find(|l| l.voice_ids == vec!["0_B020"]).unwrap();
    assert_eq!(line_b.subtitle_cn.as_deref(), Some("中文台词B"));
    assert_eq!(line_b.subtitle_jp.as_deref(), Some("日文台词B"));
    assert_eq!(line_b.audio_assets.len(), 2);
    assert_eq!(line_b.delay, vec![0.0, 1.25]);
    assert_eq!(line_b.voice_prefix, 1);
    assert_eq!(line_b.form, vec![2]);
    assert_eq!(line_b.related_svt_ids, vec![100200]);

    let line_a = lines.iter().find(|l| l.voice_ids == vec!["0_A010"]).unwrap();
    assert_eq!(line_a.subtitle_cn.as_deref(), Some("中文拼接1中文拼接2"));
    assert_eq!(line_a.subtitle_jp.as_deref(), Some("日文拼接1日文拼接2"));

    let line_c = lines.iter().find(|l| l.voice_ids == vec!["0_C030"]).unwrap();
    assert_eq!(line_c.subtitle_cn, None);
    assert_eq!(line_c.subtitle_jp.as_deref(), Some("仅日服台词C"));
}

#[test]
fn real_native_whisper_library_abi_self_check() {
    let Some(lib_path) = resolve_whisper_library_path() else {
        // Native DLL not built in this environment; skip gracefully.
        return;
    };
    let backend = DynamicWhisperBackend::new(Some(lib_path));
    let info = backend.runtime_info();
    assert!(
        info.available,
        "compiled native library failed runtime_info: {:?}",
        info.error
    );
    assert!(
        info.version
            .as_deref()
            .unwrap_or("")
            .contains("whisper.cpp-v1.7.6"),
        "unexpected ABI version: {:?}",
        info.version
    );

    // Passing a bogus non-GGML file must fail cleanly via C ABI error buffer without crashing.
    let dir = temp_test_dir("real-dll");
    let bogus = dir.join("not-a-model.bin");
    fs::write(&bogus, b"corrupt weights").unwrap();
    let err = backend.load_model(&bogus).err().expect("must reject corrupt ggml file");
    assert!(!err.is_empty());
    let _ = fs::remove_dir_all(&dir);
}

#[tokio::test]
async fn cancel_in_flight_download_deletes_partial_cleanly_on_windows() {
    use axum::{body::Body, http::{header, StatusCode}, response::Response, routing::get, Router};
    use futures_util::stream;

    let app = Router::new().route(
        "/slow-model.bin",
        get(|| async {
            let s = stream::unfold(0u32, |step| async move {
                if step == 0 {
                    Some((Ok::<_, std::io::Error>(bytes::Bytes::from(vec![0xABu8; 4096])), 1))
                } else {
                    tokio::time::sleep(Duration::from_secs(30)).await;
                    None
                }
            });
            Response::builder()
                .status(StatusCode::OK)
                .header(header::CONTENT_LENGTH, PINNED_SMALL_MODEL.expected_bytes)
                .body(Body::from_stream(s))
                .unwrap()
        }),
    );

    let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
    let addr = listener.local_addr().unwrap();
    let server = tokio::spawn(async move {
        let _ = axum::serve(listener, app).await;
    });

    let dir = temp_test_dir("cancel-inflight");
    let part = part_model_path(&dir, VoiceModelId::Small);
    let meta = meta_model_path(&dir, VoiceModelId::Small);
    let mock_state = MockWhisperState::new();
    let worker = Arc::new(VoiceEngineWorker::new(
        Arc::new(MockWhisperBackend { state: mock_state }),
        Arc::new(MockMemoryProbe::new(8 * 1024 * 1024 * 1024, 16 * 1024 * 1024 * 1024)),
        Duration::from_secs(60),
    ));
    let tracker = Arc::new(ModelDownloadTracker::new());

    let dir_bg = dir.clone();
    let worker_bg = worker.clone();
    let tracker_bg = tracker.clone();
    let url = format!("http://{addr}/slow-model.bin");
    let dl_task = tokio::spawn(async move {
        download_model_with_url(
            &dir_bg,
            &worker_bg,
            &tracker_bg,
            VoiceModelId::Small,
            false,
            &VoiceDownloadSourceConfig::default(),
            Some(&url),
            Some(Some(4 * 1024 * 1024 * 1024)),
            None,
        )
        .await
    });

    // Wait until the download task has opened and written to `.part`
    for _ in 0..50 {
        if part.is_file() && fs::metadata(&part).map(|m| m.len()).unwrap_or(0) > 0 {
            break;
        }
        tokio::time::sleep(Duration::from_millis(20)).await;
    }
    assert!(part.is_file(), "expected in-flight .part file to exist");

    // Cancel while file handle is actively open on Windows with delete_partial = true
    let was_in_flight = tracker.request_cancel(VoiceModelId::Small, true);
    assert!(was_in_flight);

    let res = tokio::time::timeout(Duration::from_secs(3), dl_task)
        .await
        .expect("download task should cancel promptly")
        .unwrap();
    assert!(res.is_err());
    assert!(
        !part.exists(),
        ".part file must be cleanly deleted after releasing file handle"
    );
    assert!(
        !meta.exists(),
        ".meta.json file must be cleanly deleted on cancel"
    );

    let status = build_model_status(
        &dir,
        VoiceModelId::Small,
        None,
        None,
        None,
        &tracker,
    );
    assert_eq!(status.state, "not_downloaded");
    assert_eq!(status.partial_bytes, 0);

    server.abort();
    let _ = fs::remove_dir_all(&dir);
}

#[tokio::test]
async fn transcribe_line_core_runs_on_single_threaded_tokio_runtime() {
    // `#[tokio::test]` uses `current_thread` single-threaded Tokio runtime by default;
    // `block_in_place` would panic here, so this proves `transcribe_line_core` is safe.
    let dir = temp_test_dir("single-thread-rt");
    let small_path = final_model_path(&dir, VoiceModelId::Small);
    fs::create_dir_all(small_path.parent().unwrap()).unwrap();
    fs::write(&small_path, b"mock-small-weights").unwrap();

    let audio_url = "https://static.atlasacademy.io/JP/Audio/Servants_100100/test_rt.wav";
    let cached_path = cached_audio_path_for_url(&dir, audio_url);
    fs::create_dir_all(cached_path.parent().unwrap()).unwrap();
    fs::write(&cached_path, make_pcm16_wav_bytes(16_000, 1, 440.0, 1.5)).unwrap();

    let mock_state = MockWhisperState::new();
    let worker = VoiceEngineWorker::new(
        Arc::new(MockWhisperBackend { state: mock_state }),
        Arc::new(MockMemoryProbe::new(8 * 1024 * 1024 * 1024, 16 * 1024 * 1024 * 1024)),
        Duration::from_secs(60),
    );
    assert!(select_model(&dir, &worker, Some(VoiceModelId::Small)).unwrap().ok);

    let res = transcribe_line_core(
        &dir,
        &worker,
        VoiceTranscribeLineInput {
            svt_id: 100100,
            voice_key: "home:test_rt".to_string(),
            voice_ids: vec!["test_rt".to_string()],
            group_type: "home".to_string(),
            audio_assets: vec![audio_url.to_string()],
            delay: vec![0.0],
            model_id: Some(VoiceModelId::Small),
            use_initial_prompt: Some(false),
            initial_prompt_override: None,
            related_svt_ids: Vec::new(),
            force_retranscribe: false,
            offline_only: true,
            task_id: None,
            is_batch_item: false,
        },
    )
    .await
    .unwrap();

    assert_eq!(res.text, "サーヴァント、セイバー。召喚に応じ参上した。");
    assert!(!res.from_cache);
    assert_eq!(res.failed_audio_segments, 0);

    let _ = fs::remove_dir_all(&dir);
}
