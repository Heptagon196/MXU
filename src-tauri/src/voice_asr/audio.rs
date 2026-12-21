//! Chaldea Wiki servant voice audio cache, pure-Rust decoding (`symphonia`),
//! 16 kHz mono PCM resampling, multi-segment `delay` concatenation, and >30s
//! silence-pause chunk splitting with boundary text deduplication.
//!
//! Strictly limited to Chaldea Wiki voice audio assets (never captures microphone,
//! system audio, or game audio).

use crate::pinned_downloader::{build_public_http_client, sha256_bytes};
use crate::voice_asr::store::audio_cache_dir;
use crate::voice_asr::{VoiceAudioSegmentStatus, VoicePreparedAudioInfo};
use sha2::{Digest, Sha256};
use std::fs;
use std::io::Cursor;
use std::path::{Path, PathBuf};
use symphonia::core::audio::SampleBuffer;
use symphonia::core::codecs::{DecoderOptions, CODEC_TYPE_NULL};
use symphonia::core::errors::Error as SymphoniaError;
use symphonia::core::formats::FormatOptions;
use symphonia::core::io::MediaSourceStream;
use symphonia::core::meta::MetadataOptions;
use symphonia::core::probe::Hint;

pub const TARGET_SAMPLE_RATE: u32 = 16_000;
pub const MAX_SINGLE_CHUNK_SECS: f64 = 30.0;
const CHUNK_SEARCH_MIN_SECS: f64 = 20.0;
const CHUNK_SEARCH_MAX_SECS: f64 = 29.0;
const CHUNK_OVERLAP_SECS: f64 = 0.5;
const MAX_SEGMENT_DELAY_SECS: f64 = 30.0;
const MAX_AUDIO_FILE_BYTES: usize = 32 * 1024 * 1024;

const ALLOWED_CHALDEA_AUDIO_HOSTS: &[&str] = &[
    "static.atlasacademy.io",
    "static.atlas.chaldea.center",
    "assets.atlasacademy.io",
];

#[derive(Clone, Debug)]
pub struct AudioChunk {
    pub index: usize,
    pub start_sample: usize,
    pub end_sample: usize,
    pub samples: Vec<f32>,
}

#[derive(Clone, Debug, Default)]
pub struct AudioSignalStats {
    pub duration_ms: u64,
    pub rms: f32,
    pub peak: f32,
    pub active_speech_ms: u64,
}

#[derive(Clone, Debug)]
pub struct DecodedVoiceAudio {
    pub info: VoicePreparedAudioInfo,
    pub pcm_16k: Vec<f32>,
    pub signal_stats: AudioSignalStats,
}

/// Verify that an audio URL belongs strictly to Chaldea/Atlas Wiki static assets
/// (or a local cached audio file in tests). Never accepts arbitrary URLs, devices, or streams.
pub fn validate_chaldea_audio_url(raw_url: &str) -> Result<url::Url, String> {
    use crate::app_lang::tr;
    let trimmed = raw_url.trim();
    if trimmed.is_empty() {
        return Err(tr("音频地址为空", "音訊位址為空", "Audio URL is empty", "音声 URL が空です", "오디오 URL이 비어 있습니다").to_string());
    }
    let parsed = url::Url::parse(trimmed).map_err(|e| {
        format!(
            "{}: {e}",
            tr("非法音频 URL", "無效音訊 URL", "Invalid audio URL", "無効な音声 URL", "잘못된 오디오 URL")
        )
    })?;
    if parsed.scheme() != "https" {
        return Err(tr(
            "图鉴音频仅允许 HTTPS 地址",
            "圖鑑音訊僅允許 HTTPS 位址",
            "Wiki audio URLs must use HTTPS",
            "図鑑音声は HTTPS URL のみ許可されています",
            "도감 오디오는 HTTPS 주소만 허용됩니다",
        )
        .to_string());
    }
    if !parsed.username().is_empty() || parsed.password().is_some() {
        return Err(tr(
            "音频 URL 不允许包含凭据",
            "音訊 URL 不允許包含憑證",
            "Audio URL must not contain credentials",
            "音声 URL に認証情報を含めることはできません",
            "오디오 URL에는 자격 증명을 포함할 수 없습니다",
        )
        .to_string());
    }
    let host = parsed
        .host_str()
        .map(|h| h.to_ascii_lowercase())
        .unwrap_or_default();
    if !ALLOWED_CHALDEA_AUDIO_HOSTS.contains(&host.as_str()) {
        return Err(format!(
            "{}: {host}",
            tr(
                "语音转写仅限 Chaldea 图鉴音频源，拒绝外部主机",
                "語音轉寫僅限 Chaldea 圖鑑音訊來源，拒絕外部主機",
                "Voice transcription only allows Chaldea wiki audio hosts; rejected external host",
                "音声文字起こしは Chaldea 図鑑音声ソースのみ許可されています。外部ホストを拒否",
                "음성 전사는 Chaldea 도감 오디오 소스만 허용됩니다. 외부 호스트 거부됨",
            )
        ));
    }
    Ok(parsed)
}

fn cache_key_for_audio_url(url: &str) -> String {
    // Normalize CN/global Atlas static host so switching Atlas mirror reuses cached audio!
    let normalized = url
        .trim()
        .replace(
            "https://static.atlas.chaldea.center/",
            "https://static.atlasacademy.io/",
        );
    let ext = url
        .split('?')
        .next()
        .and_then(|p| Path::new(p).extension())
        .and_then(|e| e.to_str())
        .filter(|e| e.len() <= 6 && e.chars().all(|c| c.is_ascii_alphanumeric()))
        .unwrap_or("mp3")
        .to_ascii_lowercase();
    format!("{}.{}", sha256_bytes(normalized.as_bytes()), ext)
}

pub fn cached_audio_path_for_url(data_root: &Path, url: &str) -> PathBuf {
    audio_cache_dir(data_root).join(cache_key_for_audio_url(url))
}

fn compute_combined_audio_sha256(segments: &[(f64, Option<&[u8]>)]) -> String {
    let mut hasher = Sha256::new();
    for (idx, (delay, bytes_opt)) in segments.iter().enumerate() {
        hasher.update((idx as u64).to_le_bytes());
        hasher.update(((delay.max(0.0) * 1000.0).round() as u64).to_le_bytes());
        match bytes_opt {
            Some(bytes) => {
                hasher.update(b"OK");
                hasher.update((bytes.len() as u64).to_le_bytes());
                hasher.update(bytes);
            }
            None => {
                hasher.update(b"MISSING");
            }
        }
    }
    format!("{:x}", hasher.finalize())
}

/// Prepare (fetch/read cache) and decode all segments of a Chaldea voice line in exact order,
/// honoring per-segment `delay` and reporting per-segment failures or empty tracks.
pub async fn prepare_and_decode_voice_audio(
    data_root: &Path,
    svt_id: i64,
    voice_key: &str,
    audio_assets: &[String],
    delay: &[f64],
    offline_only: bool,
) -> Result<DecodedVoiceAudio, String> {
    let cache_dir = audio_cache_dir(data_root);
    fs::create_dir_all(&cache_dir).map_err(|e| {
        format!(
            "{}: {e}",
            crate::app_lang::tr(
                "创建图鉴音频缓存目录失败",
                "建立圖鑑音訊快取目錄失敗",
                "Failed to create wiki audio cache directory",
                "図鑑音声キャッシュディレクトリの作成に失敗",
                "도감 오디오 캐시 디렉터리 생성 실패",
            )
        )
    })?;

    if audio_assets.is_empty() {
        return Ok(DecodedVoiceAudio {
            info: VoicePreparedAudioInfo {
                svt_id,
                voice_key: voice_key.to_string(),
                audio_content_sha256: compute_combined_audio_sha256(&[]),
                total_duration_ms: 0,
                segment_count: 0,
                cached_segments: Vec::new(),
                failed_segments: Vec::new(),
                all_cached: true,
                is_empty_track: true,
            },
            pcm_16k: Vec::new(),
            signal_stats: AudioSignalStats::default(),
        });
    }

    let mut client_opt: Option<reqwest::Client> = None;
    let mut cached_segments = Vec::new();
    let mut failed_segments = Vec::new();
    let mut raw_segments: Vec<(f64, Option<Vec<u8>>, Option<String>)> = Vec::new();

    for (idx, raw_url) in audio_assets.iter().enumerate() {
        let seg_delay = delay.get(idx).copied().unwrap_or(0.0).clamp(0.0, MAX_SEGMENT_DELAY_SECS);
        let url_str = raw_url.trim().to_string();

        if let Err(err) = validate_chaldea_audio_url(&url_str) {
            failed_segments.push(VoiceAudioSegmentStatus {
                index: idx,
                url: url_str,
                cached: false,
                local_path: None,
                size_bytes: 0,
                delay_secs: seg_delay,
                error: Some(err),
            });
            raw_segments.push((seg_delay, None, None));
            continue;
        }

        let cache_path = cached_audio_path_for_url(data_root, &url_str);
        let hint_ext = cache_path
            .extension()
            .and_then(|e| e.to_str())
            .map(|s| s.to_string());

        let bytes_res: Result<Vec<u8>, String> = if cache_path.is_file() {
            fs::read(&cache_path).map_err(|e| {
                format!(
                    "{}: {e}",
                    crate::app_lang::tr(
                        "读取本地音频缓存失败",
                        "讀取本機音訊快取失敗",
                        "Failed to read local audio cache",
                        "ローカル音声キャッシュの読み込みに失敗",
                        "로컬 오디오 캐시 읽기 실패",
                    )
                )
            })
        } else if offline_only {
            Err(crate::app_lang::tr(
                "离线模式下未找到该音频片段缓存",
                "離線模式下未找到該音訊片段快取",
                "Audio segment cache not found in offline mode",
                "オフラインモードで音声キャッシュが見つかりません",
                "오프라인 모드에서 오디오 세그먼트 캐시를 찾을 수 없습니다",
            )
            .to_string())
        } else {
            let client = match client_opt.as_ref() {
                Some(c) => c,
                None => {
                    let c = build_public_http_client(Some(30))?;
                    client_opt = Some(c);
                    client_opt.as_ref().unwrap()
                }
            };
            match fetch_audio_bytes(client, &url_str).await {
                Ok(bytes) => {
                    let tmp = cache_path.with_extension("tmp");
                    if fs::write(&tmp, &bytes).is_ok() {
                        let _ = fs::rename(&tmp, &cache_path);
                    }
                    Ok(bytes)
                }
                Err(e) => Err(e),
            }
        };

        match bytes_res {
            Ok(bytes) if !bytes.is_empty() => {
                cached_segments.push(VoiceAudioSegmentStatus {
                    index: idx,
                    url: url_str,
                    cached: true,
                    local_path: Some(cache_path.to_string_lossy().to_string()),
                    size_bytes: bytes.len() as u64,
                    delay_secs: seg_delay,
                    error: None,
                });
                raw_segments.push((seg_delay, Some(bytes), hint_ext));
            }
            Ok(_) => {
                failed_segments.push(VoiceAudioSegmentStatus {
                    index: idx,
                    url: url_str,
                    cached: false,
                    local_path: None,
                    size_bytes: 0,
                    delay_secs: seg_delay,
                    error: Some(
                        crate::app_lang::tr(
                            "音频片段为空文件",
                            "音訊片段為空檔案",
                            "Audio segment file is empty",
                            "音声セグメントが空のファイルです",
                            "오디오 세그먼트 파일이 비어 있습니다",
                        )
                        .to_string(),
                    ),
                });
                raw_segments.push((seg_delay, None, hint_ext));
            }
            Err(err) => {
                failed_segments.push(VoiceAudioSegmentStatus {
                    index: idx,
                    url: url_str,
                    cached: false,
                    local_path: None,
                    size_bytes: 0,
                    delay_secs: seg_delay,
                    error: Some(err),
                });
                raw_segments.push((seg_delay, None, hint_ext));
            }
        }
    }

    let hash_inputs: Vec<(f64, Option<&[u8]>)> = raw_segments
        .iter()
        .map(|(d, b, _)| (*d, b.as_deref()))
        .collect();
    let audio_content_sha256 = compute_combined_audio_sha256(&hash_inputs);

    let mut decoded_segments: Vec<(f64, Vec<f32>)> = Vec::new();
    for (idx, (seg_delay, bytes_opt, hint_ext)) in raw_segments.into_iter().enumerate() {
        let Some(bytes) = bytes_opt else {
            continue;
        };
        match decode_audio_bytes_to_16k_mono(&bytes, hint_ext.as_deref()) {
            Ok(pcm) => {
                if pcm.is_empty() {
                    if let Some(pos) = cached_segments.iter().position(|s| s.index == idx) {
                        let mut seg = cached_segments.remove(pos);
                        seg.error = Some(
                            crate::app_lang::tr(
                                "音频片段解码后无有效采样",
                                "音訊片段解碼後無有效取樣",
                                "Decoded audio segment contains no valid samples",
                                "音声セグメントのデコード後に有効なサンプルがありません",
                                "디코딩된 오디오 세그먼트에 유효한 샘플이 없습니다",
                            )
                            .to_string(),
                        );
                        failed_segments.push(seg);
                    }
                } else {
                    decoded_segments.push((seg_delay, pcm));
                }
            }
            Err(err) => {
                if let Some(pos) = cached_segments.iter().position(|s| s.index == idx) {
                    let mut seg = cached_segments.remove(pos);
                    seg.error = Some(err);
                    failed_segments.push(seg);
                }
            }
        }
    }

    let pcm_16k = concatenate_pcm_segments(&decoded_segments);
    let signal_stats = compute_audio_signal_stats(&pcm_16k);
    let is_empty_track = pcm_16k.is_empty() || signal_stats.peak < 0.001;
    let all_cached = failed_segments.is_empty() && cached_segments.len() == audio_assets.len();

    Ok(DecodedVoiceAudio {
        info: VoicePreparedAudioInfo {
            svt_id,
            voice_key: voice_key.to_string(),
            audio_content_sha256,
            total_duration_ms: signal_stats.duration_ms,
            segment_count: audio_assets.len(),
            cached_segments,
            failed_segments,
            all_cached,
            is_empty_track,
        },
        pcm_16k,
        signal_stats,
    })
}

async fn fetch_audio_bytes(client: &reqwest::Client, url: &str) -> Result<Vec<u8>, String> {
    use crate::app_lang::tr;
    let resp = client.get(url).send().await.map_err(|e| {
        format!(
            "{}: {e}",
            tr("下载图鉴音频失败", "下載圖鑑音訊失敗", "Failed to download wiki audio", "図鑑音声のダウンロードに失敗", "도감 오디오 다운로드 실패")
        )
    })?;
    if !resp.status().is_success() {
        return Err(format!(
            "{} HTTP {}",
            tr("下载图鉴音频返回", "下載圖鑑音訊傳回", "Wiki audio download returned", "図鑑音声ダウンロードが返却", "도감 오디오 다운로드 응답"),
            resp.status().as_u16()
        ));
    }
    if let Some(len) = resp.content_length() {
        if len as usize > MAX_AUDIO_FILE_BYTES {
            return Err(tr(
                "音频片段体积异常超过上限",
                "音訊片段體積異常超過上限",
                "Audio segment size exceeds allowed limit",
                "音声セグメントのサイズが上限を超えています",
                "오디오 세그먼트 크기가 허용 한도를 초과했습니다",
            )
            .to_string());
        }
    }
    let bytes = resp.bytes().await.map_err(|e| {
        format!(
            "{}: {e}",
            tr("读取图鉴音频内容失败", "讀取圖鑑音訊內容失敗", "Failed to read wiki audio body", "図鑑音声データの読み込みに失敗", "도감 오디오 내용 읽기 실패")
        )
    })?;
    if bytes.len() > MAX_AUDIO_FILE_BYTES {
        return Err(tr(
            "音频片段体积异常超过上限",
            "音訊片段體積異常超過上限",
            "Audio segment size exceeds allowed limit",
            "音声セグメントのサイズが上限を超えています",
            "오디오 세그먼트 크기가 허용 한도를 초과했습니다",
        )
        .to_string());
    }
    Ok(bytes.to_vec())
}

/// Pure-Rust audio decoder (`symphonia`) -> mono mixdown -> 16 kHz `f32` PCM resampler.
pub fn decode_audio_bytes_to_16k_mono(
    bytes: &[u8],
    hint_ext: Option<&str>,
) -> Result<Vec<f32>, String> {
    if bytes.is_empty() {
        return Ok(Vec::new());
    }

    let mss = MediaSourceStream::new(Box::new(Cursor::new(bytes.to_vec())), Default::default());
    let mut hint = Hint::new();
    if let Some(ext) = hint_ext {
        hint.with_extension(ext);
    }

    let probed = symphonia::default::get_probe()
        .format(
            &hint,
            mss,
            &FormatOptions::default(),
            &MetadataOptions::default(),
        )
        .map_err(|e| {
            format!(
                "{}: {e}",
                crate::app_lang::tr("音频容器解析失败", "音訊容器解析失敗", "Failed to parse audio container", "音声コンテナの解析に失敗", "오디오 컨테이너 파싱 실패")
            )
        })?;

    let mut format = probed.format;
    let track = format
        .tracks()
        .iter()
        .find(|t| t.codec_params.codec != CODEC_TYPE_NULL)
        .ok_or_else(|| {
            crate::app_lang::tr(
                "音频中未找到可解码音轨",
                "音訊中未找到可解碼音軌",
                "No decodable audio track found",
                "デコード可能な音声トラックが見つかりません",
                "디코딩 가능한 오디오 트랙을 찾을 수 없습니다",
            )
            .to_string()
        })?;

    let track_id = track.id;
    let mut source_sample_rate = track.codec_params.sample_rate.unwrap_or(TARGET_SAMPLE_RATE);
    let mut decoder = symphonia::default::get_codecs()
        .make(&track.codec_params, &DecoderOptions::default())
        .map_err(|e| {
            format!(
                "{}: {e}",
                crate::app_lang::tr("初始化音频解码器失败", "初始化音訊解碼器失敗", "Failed to initialize audio decoder", "音声デコーダの初期化に失敗", "오디오 디코더 초기화 실패")
            )
        })?;

    let mut mono_samples: Vec<f32> = Vec::new();
    let mut sample_buf: Option<SampleBuffer<f32>> = None;

    loop {
        let packet = match format.next_packet() {
            Ok(p) => p,
            Err(SymphoniaError::IoError(err))
                if err.kind() == std::io::ErrorKind::UnexpectedEof =>
            {
                break;
            }
            Err(SymphoniaError::ResetRequired) => {
                decoder.reset();
                continue;
            }
            Err(e) => {
                return Err(format!(
                    "{}: {e}",
                    crate::app_lang::tr("读取音频数据包失败", "讀取音訊封包失敗", "Failed to read audio packet", "音声パケットの読み込みに失敗", "오디오 패킷 읽기 실패")
                ))
            }
        };

        if packet.track_id() != track_id {
            continue;
        }

        match decoder.decode(&packet) {
            Ok(audio_buf) => {
                let spec = *audio_buf.spec();
                source_sample_rate = spec.rate;
                let channels = spec.channels.count().max(1);
                let frames = audio_buf.frames();
                if frames == 0 {
                    continue;
                }
                let needed_capacity = audio_buf.capacity() as u64;
                let buf = match sample_buf.as_mut() {
                    Some(existing) if existing.capacity() >= frames * channels => existing,
                    _ => {
                        sample_buf = Some(SampleBuffer::<f32>::new(needed_capacity, spec));
                        sample_buf.as_mut().unwrap()
                    }
                };
                buf.copy_interleaved_ref(audio_buf);
                let interleaved = buf.samples();
                if channels == 1 {
                    mono_samples.extend_from_slice(interleaved);
                } else {
                    mono_samples.reserve(frames);
                    for frame in interleaved.chunks_exact(channels) {
                        let sum: f32 = frame.iter().copied().sum();
                        mono_samples.push(sum / (channels as f32));
                    }
                }
            }
            Err(SymphoniaError::DecodeError(_)) => {
                // Skip minor corrupt frame gracefully instead of failing entire voice line.
                continue;
            }
            Err(SymphoniaError::IoError(err))
                if err.kind() == std::io::ErrorKind::UnexpectedEof =>
            {
                break;
            }
            Err(e) => {
                return Err(format!(
                    "{}: {e}",
                    crate::app_lang::tr("音频帧解码失败", "音訊影格解碼失敗", "Failed to decode audio frame", "音声フレームのデコードに失敗", "오디오 프레임 디코딩 실패")
                ))
            }
        }
    }

    if source_sample_rate == TARGET_SAMPLE_RATE || mono_samples.is_empty() {
        Ok(mono_samples)
    } else {
        Ok(resample_mono_f32(&mono_samples, source_sample_rate, TARGET_SAMPLE_RATE))
    }
}

/// Resample mono f32 PCM from `src_rate` to `dst_rate` using anti-aliased box+linear filtering.
pub fn resample_mono_f32(input: &[f32], src_rate: u32, dst_rate: u32) -> Vec<f32> {
    if input.is_empty() || src_rate == 0 || dst_rate == 0 || src_rate == dst_rate {
        return input.to_vec();
    }
    let ratio = src_rate as f64 / dst_rate as f64;
    let out_len = ((input.len() as f64) / ratio).round().max(1.0) as usize;
    let mut out = Vec::with_capacity(out_len);

    if ratio > 1.0 {
        // Downsampling: average a small window around each target position to reduce aliasing.
        let half_window = (ratio * 0.5).max(0.5);
        for i in 0..out_len {
            let center = (i as f64 + 0.5) * ratio;
            let start = (center - half_window).floor().max(0.0) as usize;
            let end = (center + half_window)
                .ceil()
                .min(input.len() as f64) as usize;
            if start >= end {
                let idx = (center as usize).min(input.len() - 1);
                out.push(input[idx].clamp(-1.0, 1.0));
            } else {
                let mut acc = 0.0f64;
                for &s in &input[start..end] {
                    acc += s as f64;
                }
                out.push((acc / ((end - start) as f64)) as f32);
            }
        }
    } else {
        // Upsampling: linear interpolation.
        for i in 0..out_len {
            let src_pos = i as f64 * ratio;
            let idx = src_pos.floor() as usize;
            let frac = (src_pos - idx as f64) as f32;
            let s0 = input[idx.min(input.len() - 1)];
            let s1 = input[(idx + 1).min(input.len() - 1)];
            out.push((s0 + (s1 - s0) * frac).clamp(-1.0, 1.0));
        }
    }
    out
}

/// Concatenate ordered `(delay_secs, pcm_16k)` segments by inserting `delay_secs` silence
/// before each segment.
pub fn concatenate_pcm_segments(segments: &[(f64, Vec<f32>)]) -> Vec<f32> {
    let mut total_len = 0usize;
    for (delay_secs, pcm) in segments {
        let d = delay_secs.clamp(0.0, MAX_SEGMENT_DELAY_SECS);
        total_len += (d * TARGET_SAMPLE_RATE as f64).round() as usize + pcm.len();
    }
    let mut out = Vec::with_capacity(total_len);
    for (delay_secs, pcm) in segments {
        let d = delay_secs.clamp(0.0, MAX_SEGMENT_DELAY_SECS);
        let silence_samples = (d * TARGET_SAMPLE_RATE as f64).round() as usize;
        if silence_samples > 0 {
            out.resize(out.len() + silence_samples, 0.0f32);
        }
        out.extend_from_slice(pcm);
    }
    out
}

pub fn compute_audio_signal_stats(pcm_16k: &[f32]) -> AudioSignalStats {
    if pcm_16k.is_empty() {
        return AudioSignalStats::default();
    }
    let duration_ms = ((pcm_16k.len() as f64 / TARGET_SAMPLE_RATE as f64) * 1000.0).round() as u64;
    let mut sum_sq = 0.0f64;
    let mut peak = 0.0f32;
    for &s in pcm_16k {
        let a = s.abs();
        if a > peak {
            peak = a;
        }
        sum_sq += (s as f64) * (s as f64);
    }
    let rms = (sum_sq / pcm_16k.len() as f64).sqrt() as f32;

    // Count 20 ms frames whose RMS exceeds noise floor.
    let frame_len = (TARGET_SAMPLE_RATE as usize) / 50; // 320 samples = 20 ms
    let mut active_frames = 0u64;
    for frame in pcm_16k.chunks(frame_len) {
        let f_sq: f64 = frame.iter().map(|&x| (x as f64) * (x as f64)).sum();
        let f_rms = (f_sq / frame.len().max(1) as f64).sqrt() as f32;
        if f_rms >= 0.012 {
            active_frames += 1;
        }
    }

    AudioSignalStats {
        duration_ms,
        rms,
        peak,
        active_speech_ms: active_frames * 20,
    }
}

/// Split 16 kHz mono PCM longer than 30 seconds along lowest-energy silence pauses with small
/// overlap, so long Noble Phantasm chants / Valentine dialogues are NEVER hard-truncated.
pub fn split_long_audio_chunks(pcm_16k: &[f32]) -> Vec<AudioChunk> {
    let max_samples = (MAX_SINGLE_CHUNK_SECS * TARGET_SAMPLE_RATE as f64) as usize;
    if pcm_16k.is_empty() {
        return Vec::new();
    }
    if pcm_16k.len() <= max_samples {
        return vec![AudioChunk {
            index: 0,
            start_sample: 0,
            end_sample: pcm_16k.len(),
            samples: pcm_16k.to_vec(),
        }];
    }

    let min_step = (CHUNK_SEARCH_MIN_SECS * TARGET_SAMPLE_RATE as f64) as usize;
    let max_step = (CHUNK_SEARCH_MAX_SECS * TARGET_SAMPLE_RATE as f64) as usize;
    let overlap = (CHUNK_OVERLAP_SECS * TARGET_SAMPLE_RATE as f64) as usize;
    let window = (0.08 * TARGET_SAMPLE_RATE as f64) as usize; // 80 ms RMS window
    let hop = (0.02 * TARGET_SAMPLE_RATE as f64) as usize; // 20 ms scan stride

    let mut chunks = Vec::new();
    let mut cursor = 0usize;
    let mut idx = 0usize;

    while cursor < pcm_16k.len() {
        let remaining = pcm_16k.len() - cursor;
        if remaining <= max_samples {
            chunks.push(AudioChunk {
                index: idx,
                start_sample: cursor,
                end_sample: pcm_16k.len(),
                samples: pcm_16k[cursor..].to_vec(),
            });
            break;
        }

        let search_start = (cursor + min_step).min(pcm_16k.len());
        let search_end = (cursor + max_step).min(pcm_16k.len().saturating_sub(window));

        let mut best_cut = (cursor + max_step).min(pcm_16k.len());
        let mut best_energy = f64::INFINITY;

        if search_start < search_end {
            let mut pos = search_start;
            while pos <= search_end {
                let slice = &pcm_16k[pos..(pos + window).min(pcm_16k.len())];
                let energy: f64 = slice.iter().map(|&s| (s as f64) * (s as f64)).sum::<f64>()
                    / slice.len().max(1) as f64;
                if energy < best_energy {
                    best_energy = energy;
                    best_cut = pos + window / 2;
                }
                pos += hop;
            }
        }

        let chunk_end = best_cut.clamp(cursor + min_step / 2, cursor + max_samples);
        chunks.push(AudioChunk {
            index: idx,
            start_sample: cursor,
            end_sample: chunk_end,
            samples: pcm_16k[cursor..chunk_end].to_vec(),
        });
        idx += 1;

        if chunk_end >= pcm_16k.len() {
            break;
        }
        // Step back slightly for boundary overlap unless the split landed cleanly in near-silence.
        let next_cursor = if best_energy < 1e-4 {
            chunk_end
        } else {
            chunk_end.saturating_sub(overlap)
        };
        cursor = next_cursor.max(cursor + 1);
    }

    chunks
}

/// Merge transcripts from adjacent >30s audio chunks while removing duplicated overlap text
/// across boundaries (works at Unicode character level for Japanese without relying on spaces).
pub fn merge_chunk_transcripts(parts: &[String]) -> String {
    let mut merged = String::new();
    for raw_part in parts {
        let part = raw_part.trim();
        if part.is_empty() {
            continue;
        }
        if merged.is_empty() {
            merged.push_str(part);
            continue;
        }

        let merged_chars: Vec<char> = merged.chars().collect();
        let part_chars: Vec<char> = part.chars().collect();
        let max_k = merged_chars.len().min(part_chars.len()).min(48);

        let mut overlap_len = 0usize;
        // Exact suffix/prefix match of >= 2 characters (or 1 char if punctuation/duplicate boundary)
        for k in (2..=max_k).rev() {
            let suf = &merged_chars[merged_chars.len() - k..];
            let pre = &part_chars[..k];
            if suf == pre {
                overlap_len = k;
                break;
            }
        }

        // Also check ignoring a single trailing punctuation char on merged (e.g. "。" before repeated word)
        if overlap_len == 0 && merged_chars.len() >= 3 {
            let last = *merged_chars.last().unwrap();
            if matches!(last, '。' | '、' | '！' | '？' | '…' | ',' | '.' | ' ') {
                let trimmed_merged = &merged_chars[..merged_chars.len() - 1];
                let max_k2 = trimmed_merged.len().min(part_chars.len()).min(48);
                for k in (2..=max_k2).rev() {
                    if trimmed_merged[trimmed_merged.len() - k..] == part_chars[..k] {
                        overlap_len = k;
                        break;
                    }
                }
            }
        }

        let remainder: String = part_chars[overlap_len..].iter().collect();
        let remainder = remainder.trim_start();
        if !remainder.is_empty() {
            merged.push_str(remainder);
        }
    }
    merged.trim().to_string()
}
