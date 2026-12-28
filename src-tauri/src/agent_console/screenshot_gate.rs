//! P4-7c Outbound Screenshot 8-Gate Safety Pipeline (Section 6.2 / T20 / T26).
//!
//! Every outbound screenshot request MUST pass all safety checks in sequence. Any single failure
//! denies output immediately; virtual displays NEVER fall back to the main display.
//!
//! Ancillary PNG chunks (`eXIf`, `tEXt`, `iTXt`, `zTXt`, `tIME`, `iCCP`, etc.) are stripped fast
//! without decoding/re-encoding pixel data or painting gray bars over game content.

use std::io::Write;

use chrono::{DateTime, Utc};
use flate2::write::ZlibEncoder;
use flate2::Compression;
use serde::{Deserialize, Serialize};

use super::auth::{sha256_hex, AuthenticatedSession, SessionRole, SessionStore};

const PNG_SIGNATURE: &[u8; 8] = b"\x89PNG\r\n\x1a\n";

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ScreenshotGateSettings {
    /// Global switch for live screenshots (default `true`; all safety gates remain enforced).
    #[serde(default = "default_true")]
    pub enabled: bool,
    /// Maximum allowed age of a captured frame in milliseconds.
    #[serde(default = "default_max_frame_age_ms")]
    pub max_frame_age_ms: u64,
}

fn default_true() -> bool {
    true
}
fn default_max_frame_age_ms() -> u64 {
    5_000
}

impl Default for ScreenshotGateSettings {
    fn default() -> Self {
        Self {
            enabled: true,
            max_frame_age_ms: default_max_frame_age_ms(),
        }
    }
}

/// Raw capture metadata & pixel/PNG buffer supplied by the platform dispatcher.
#[derive(Debug, Clone)]
pub struct RawCapturedFrame {
    pub instance_id: String,
    pub run_id: Option<String>,
    pub connection_generation: u64,
    pub expected_display_id: Option<u32>,
    pub actual_display_id: Option<u32>,
    pub is_virtual_display: bool,
    pub fell_back_to_main_display: bool,
    pub window_exclusive_confirmed: bool,
    pub screen_locked: bool,
    pub foreground_guard_active: bool,
    pub display_drifted: bool,
    pub game_package_matched: bool,
    pub captured_at: DateTime<Utc>,
    pub width: u32,
    pub height: u32,
    /// Optional tightly packed RGBA8 buffer (`width * height * 4`).
    pub rgba_pixels: Option<Vec<u8>>,
    /// Optional raw PNG bytes (ancillary/EXIF chunks are stripped directly without re-encoding).
    pub png_bytes: Option<Vec<u8>>,
    /// Optional monotonic frame sequence number from the capture producer (API-01).
    pub frame_sequence: Option<i64>,
    /// Optional content age in milliseconds since the last compositor/display frame update (API-01).
    /// Carried separately from `captured_at` (capture-verification timestamp) so static screens
    /// idle longer than `max_frame_age_ms` still pass Gate 5 while reporting true content age.
    pub frame_age_ms: Option<i64>,
    /// Optional capture backend identifier (`virtual_shizuku` / `local_shizuku` / `local_accessibility` / `adb` / `win32`).
    pub capture_backend: Option<String>,
}

#[derive(Debug, Clone)]
pub struct SanitizedScreenshot {
    pub mime_type: &'static str,
    pub png_bytes: Vec<u8>,
    pub width: u32,
    pub height: u32,
    pub sha256_hex: String,
    pub captured_at: DateTime<Utc>,
    pub gates_passed: u8,
    pub frame_sequence: Option<i64>,
    pub frame_age_ms: Option<i64>,
    pub display_id: Option<u32>,
    pub capture_backend: Option<String>,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub enum ScreenshotGateError {
    /// Gate 1: Global screenshot outbound switch is off.
    GlobalOptInDisabled,
    /// Gate 2: Session lacks `allowSanitizedScreenshot` opt-in capability.
    SessionCapabilityMissing,
    /// Gate 3: Active instance/run or `connectionGeneration` mismatch.
    RunOrConnectionMismatch(String),
    /// Gate 4: Virtual display fallback, display mismatch, lock screen, guard, or drift.
    UnsafeCaptureContext(String),
    /// Gate 5: Frame exceeded freshness threshold.
    FrameStale { age_ms: i64, max_ms: u64 },
    /// Gate 6: Blank frame, out-of-bounds dimensions, or invalid pixel buffer.
    InvalidOrBlankPixels(String),
    /// Gate 7: Failed to redact or re-encode clean PNG.
    ReencodeFailed(String),
    /// Gate 8: Session or opt-in was revoked mid-capture before response send.
    RevokedBeforeSend,
}

impl ScreenshotGateError {
    pub fn http_status(&self) -> u16 {
        match self {
            ScreenshotGateError::GlobalOptInDisabled
            | ScreenshotGateError::SessionCapabilityMissing => 403,
            ScreenshotGateError::RunOrConnectionMismatch(_)
            | ScreenshotGateError::UnsafeCaptureContext(_)
            | ScreenshotGateError::FrameStale { .. } => 409,
            ScreenshotGateError::InvalidOrBlankPixels(_)
            | ScreenshotGateError::ReencodeFailed(_) => 503,
            ScreenshotGateError::RevokedBeforeSend => 401,
        }
    }

    pub fn code(&self) -> &'static str {
        match self {
            ScreenshotGateError::GlobalOptInDisabled => "SCREENSHOT_GLOBAL_DISABLED",
            ScreenshotGateError::SessionCapabilityMissing => "SCREENSHOT_CAPABILITY_REQUIRED",
            ScreenshotGateError::RunOrConnectionMismatch(_) => "SCREENSHOT_RUN_OR_GEN_MISMATCH",
            ScreenshotGateError::UnsafeCaptureContext(_) => "SCREENSHOT_UNSAFE_CONTEXT",
            ScreenshotGateError::FrameStale { .. } => "SCREENSHOT_FRAME_STALE",
            ScreenshotGateError::InvalidOrBlankPixels(_) => "SCREENSHOT_INVALID_PIXELS",
            ScreenshotGateError::ReencodeFailed(_) => "SCREENSHOT_REENCODE_FAILED",
            ScreenshotGateError::RevokedBeforeSend => "SCREENSHOT_REVOKED_BEFORE_SEND",
        }
    }
}

impl std::fmt::Display for ScreenshotGateError {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        write!(f, "{self:?}")
    }
}

/// Thread-safe 8-gate screenshot safety & privacy guard.
#[derive(Default)]
pub struct ScreenshotGate;

impl ScreenshotGate {
    pub fn new() -> Self {
        Self
    }

    /// Pre-capture checks (Gates 1 & 2) to avoid invoking platform capture unnecessarily.
    pub fn precheck(
        &self,
        settings: &ScreenshotGateSettings,
        session: &AuthenticatedSession,
        _now: DateTime<Utc>,
    ) -> Result<(), ScreenshotGateError> {
        // Gate 1: explicit global opt-in enabled.
        if !settings.enabled {
            return Err(ScreenshotGateError::GlobalOptInDisabled);
        }
        // Gate 2: session has independent screenshot capability.
        if !session.capabilities.allow_sanitized_screenshot {
            return Err(ScreenshotGateError::SessionCapabilityMissing);
        }
        Ok(())
    }

    /// Evaluates ALL 8 safety/privacy gates and produces a metadata-stripped, redacted PNG.
    #[allow(clippy::too_many_arguments)]
    pub fn evaluate_and_sanitize(
        &self,
        settings: &ScreenshotGateSettings,
        session: &AuthenticatedSession,
        auth_store: &SessionStore,
        bearer_or_path_token: &str,
        expected_instance_id: &str,
        expected_run_id: Option<&str>,
        expected_connection_generation: u64,
        expected_connected: bool,
        frame: RawCapturedFrame,
        now: DateTime<Utc>,
    ) -> Result<SanitizedScreenshot, ScreenshotGateError> {
        // Gates 1..2
        self.precheck(settings, session, now)?;

        // Gate 3: instance, active run (or idle operator when connected), and connectionGeneration binding.
        if frame.instance_id != expected_instance_id {
            return Err(ScreenshotGateError::RunOrConnectionMismatch(
                "instanceId mismatch".into(),
            ));
        }
        let idle_operator_allowed = expected_run_id.is_none()
            && frame.run_id.is_none()
            && session.role == SessionRole::Operator
            && expected_connected;
        if !idle_operator_allowed
            && (expected_run_id.is_none() || frame.run_id.as_deref() != expected_run_id)
        {
            return Err(ScreenshotGateError::RunOrConnectionMismatch(
                "active runId mismatch or no active run".into(),
            ));
        }
        if frame.connection_generation != expected_connection_generation {
            return Err(ScreenshotGateError::RunOrConnectionMismatch(format!(
                "connectionGeneration mismatch: expected {}, got {}",
                expected_connection_generation, frame.connection_generation
            )));
        }

        // Gate 4: game package, display binding, exclusive window, lock/guard/drift,
        // and STRICT no-fallback from virtual display to main display (T20).
        if frame.fell_back_to_main_display
            || (frame.is_virtual_display && frame.actual_display_id == Some(0))
        {
            return Err(ScreenshotGateError::UnsafeCaptureContext(
                "virtual display fallback to main display is strictly forbidden".into(),
            ));
        }
        if let Some(exp_disp) = frame.expected_display_id {
            if frame.actual_display_id != Some(exp_disp) {
                return Err(ScreenshotGateError::UnsafeCaptureContext(format!(
                    "display mismatch: expected {exp_disp}, got {:?}",
                    frame.actual_display_id
                )));
            }
        }
        if !frame.game_package_matched {
            return Err(ScreenshotGateError::UnsafeCaptureContext(
                "target game package could not be confirmed".into(),
            ));
        }
        if !frame.window_exclusive_confirmed {
            return Err(ScreenshotGateError::UnsafeCaptureContext(
                "exclusive game window ownership not confirmed".into(),
            ));
        }
        if frame.screen_locked || frame.foreground_guard_active || frame.display_drifted {
            return Err(ScreenshotGateError::UnsafeCaptureContext(
                "screen locked, foreground guard triggered, or display drifted".into(),
            ));
        }

        // Gate 5: freshness threshold.
        let age_ms = (now - frame.captured_at).num_milliseconds();
        if age_ms < 0 || (age_ms as u64) > settings.max_frame_age_ms {
            return Err(ScreenshotGateError::FrameStale {
                age_ms,
                max_ms: settings.max_frame_age_ms,
            });
        }

        // Gate 6: pixel-level bounds & non-blank verification.
        if frame.width < 64 || frame.height < 64 || frame.width > 4096 || frame.height > 4096 {
            return Err(ScreenshotGateError::InvalidOrBlankPixels(format!(
                "dimensions {}x{} outside allowed bounds",
                frame.width, frame.height
            )));
        }

        // Gate 7: fast metadata strip (EXIF/tEXt/iTXt/zTXt/tIME/iCCP) with zero pixel-masking bars.
        let clean_png = if let Some(rgba) = frame.rgba_pixels {
            let expected_len = (frame.width as usize)
                .checked_mul(frame.height as usize)
                .and_then(|px| px.checked_mul(4))
                .ok_or_else(|| {
                    ScreenshotGateError::InvalidOrBlankPixels("dimension overflow".into())
                })?;
            if rgba.len() != expected_len {
                return Err(ScreenshotGateError::InvalidOrBlankPixels(format!(
                    "expected {expected_len} RGBA bytes, got {}",
                    rgba.len()
                )));
            }
            if is_rgba_blank(&rgba) {
                return Err(ScreenshotGateError::InvalidOrBlankPixels(
                    "captured frame is blank or uniform".into(),
                ));
            }
            encode_clean_rgba_png(frame.width, frame.height, &rgba)
                .map_err(ScreenshotGateError::ReencodeFailed)?
        } else if let Some(raw_png) = frame.png_bytes {
            let (png_w, png_h) = parse_png_dimensions(&raw_png)
                .map_err(ScreenshotGateError::InvalidOrBlankPixels)?;
            if !(64..=4096).contains(&png_w) || !(64..=4096).contains(&png_h) {
                return Err(ScreenshotGateError::InvalidOrBlankPixels(format!(
                    "PNG dimensions {png_w}x{png_h} outside allowed bounds"
                )));
            }
            strip_ancillary_png_chunks(&raw_png).map_err(ScreenshotGateError::ReencodeFailed)?
        } else {
            return Err(ScreenshotGateError::InvalidOrBlankPixels(
                "no pixel buffer or PNG data available".into(),
            ));
        };

        // Gate 8: final post-capture recheck right before emitting response
        // (keeps MCP & Web token registries strictly isolated).
        if !settings.enabled {
            return Err(ScreenshotGateError::RevokedBeforeSend);
        }
        let recheck_ok = if session.session_id.starts_with("mcp:") {
            matches!(
                auth_store.authenticate_mcp_token(bearer_or_path_token, now),
                Ok(fresh) if fresh.capabilities.allow_sanitized_screenshot
            )
        } else if bearer_or_path_token.is_empty() {
            matches!(
                auth_store.is_session_active(&session.session_id, now),
                Some(fresh) if fresh.capabilities.allow_sanitized_screenshot
            )
        } else {
            matches!(
                auth_store.authenticate_web_or_peer_token(bearer_or_path_token, now),
                Ok(fresh) if fresh.capabilities.allow_sanitized_screenshot
            )
        };
        if !recheck_ok {
            return Err(ScreenshotGateError::RevokedBeforeSend);
        }

        let hash = sha256_hex(&clean_png);
        Ok(SanitizedScreenshot {
            mime_type: "image/png",
            png_bytes: clean_png,
            width: frame.width,
            height: frame.height,
            sha256_hex: hash,
            captured_at: frame.captured_at,
            gates_passed: 8,
            frame_sequence: frame.frame_sequence,
            frame_age_ms: frame.frame_age_ms,
            display_id: frame.actual_display_id.or(frame.expected_display_id),
            capture_backend: frame.capture_backend,
        })
    }

    /// On-demand metadata-strip & safety gate pipeline for stored/in-memory BattleTrace snapshot PNGs (T31 / #121).
    ///
    /// Enforces:
    /// - Gates 1..2 (`precheck`: global opt-in, session capability)
    /// - Gate 6 (valid PNG signature, dimensions in `64..=4096`)
    /// - Gate 7 (fast strip of ALL EXIF/tEXt/iTXt/zTXt/tIME/iCCP ancillary chunks without pixel masking)
    /// - Gate 8 (post-check session/opt-in revocation recheck).
    #[allow(clippy::too_many_arguments)]
    pub fn redact_existing_png_bytes(
        &self,
        settings: &ScreenshotGateSettings,
        session: &AuthenticatedSession,
        auth_store: &SessionStore,
        bearer_or_path_token: &str,
        raw_png: &[u8],
        now: DateTime<Utc>,
    ) -> Result<SanitizedScreenshot, ScreenshotGateError> {
        // Gates 1..2
        self.precheck(settings, session, now)?;

        let (width, height) = parse_png_dimensions(raw_png)
            .map_err(ScreenshotGateError::InvalidOrBlankPixels)?;
        if !(64..=4096).contains(&width) || !(64..=4096).contains(&height) {
            return Err(ScreenshotGateError::InvalidOrBlankPixels(format!(
                "dimensions {}x{} outside allowed bounds",
                width, height
            )));
        }

        // Gate 7: strip all ancillary/EXIF chunks directly (no full-frame decode/reencode or gray bars).
        let clean_png =
            strip_ancillary_png_chunks(raw_png).map_err(ScreenshotGateError::ReencodeFailed)?;

        // Gate 8: final recheck before returning bytes (keeps MCP & Web token registries strictly isolated).
        if !settings.enabled {
            return Err(ScreenshotGateError::RevokedBeforeSend);
        }
        let recheck_ok = if session.session_id.starts_with("mcp:") {
            matches!(
                auth_store.authenticate_mcp_token(bearer_or_path_token, now),
                Ok(fresh) if fresh.capabilities.allow_sanitized_screenshot
            )
        } else if bearer_or_path_token.is_empty() {
            matches!(
                auth_store.is_session_active(&session.session_id, now),
                Some(fresh) if fresh.capabilities.allow_sanitized_screenshot
            )
        } else {
            matches!(
                auth_store.authenticate_web_or_peer_token(bearer_or_path_token, now),
                Ok(fresh) if fresh.capabilities.allow_sanitized_screenshot
            )
        };
        if !recheck_ok {
            return Err(ScreenshotGateError::RevokedBeforeSend);
        }

        let hash = sha256_hex(&clean_png);
        Ok(SanitizedScreenshot {
            mime_type: "image/png",
            png_bytes: clean_png,
            width,
            height,
            sha256_hex: hash,
            captured_at: now,
            gates_passed: 8,
            frame_sequence: None,
            frame_age_ms: None,
            display_id: None,
            capture_backend: None,
        })
    }
}

/// Extracts `(width, height)` from a PNG's `IHDR` chunk.
pub fn parse_png_dimensions(input: &[u8]) -> Result<(u32, u32), String> {
    if input.len() < 33 || &input[0..8] != PNG_SIGNATURE {
        return Err("Invalid PNG signature".into());
    }
    let len = u32::from_be_bytes([input[8], input[9], input[10], input[11]]);
    if len != 13 || &input[12..16] != b"IHDR" {
        return Err("Missing or malformed IHDR chunk".into());
    }
    let width = u32::from_be_bytes([input[16], input[17], input[18], input[19]]);
    let height = u32::from_be_bytes([input[20], input[21], input[22], input[23]]);
    Ok((width, height))
}

fn is_rgba_blank(rgba: &[u8]) -> bool {
    if rgba.len() < 8 {
        return true;
    }
    let first = &rgba[0..4];
    let step = (rgba.len() / 256).max(4) & !3;
    let mut idx = 0usize;
    while idx + 4 <= rgba.len() {
        if &rgba[idx..idx + 4] != first {
            return false;
        }
        idx += step;
    }
    true
}

/// Encodes an RGBA8 buffer into a minimal clean PNG containing ONLY `IHDR`, `IDAT`, `IEND`
/// (guarantees zero EXIF / text / ICC metadata).
pub fn encode_clean_rgba_png(width: u32, height: u32, rgba: &[u8]) -> Result<Vec<u8>, String> {
    let row_bytes = (width as usize) * 4;
    let mut raw_scanlines = Vec::with_capacity((row_bytes + 1) * (height as usize));
    for y in 0..(height as usize) {
        raw_scanlines.push(0u8); // filter type 0 (None)
        let start = y * row_bytes;
        raw_scanlines.extend_from_slice(&rgba[start..start + row_bytes]);
    }
    let mut encoder = ZlibEncoder::new(Vec::new(), Compression::fast());
    encoder
        .write_all(&raw_scanlines)
        .map_err(|e| e.to_string())?;
    let idat_data = encoder.finish().map_err(|e| e.to_string())?;

    let mut out = Vec::with_capacity(64 + idat_data.len());
    out.extend_from_slice(PNG_SIGNATURE);

    let mut ihdr = [0u8; 13];
    ihdr[0..4].copy_from_slice(&width.to_be_bytes());
    ihdr[4..8].copy_from_slice(&height.to_be_bytes());
    ihdr[8] = 8; // bit depth
    ihdr[9] = 6; // RGBA
    ihdr[10] = 0; // compression
    ihdr[11] = 0; // filter
    ihdr[12] = 0; // interlace
    write_png_chunk(&mut out, b"IHDR", &ihdr);
    write_png_chunk(&mut out, b"IDAT", &idat_data);
    write_png_chunk(&mut out, b"IEND", &[]);
    Ok(out)
}

/// Parses a PNG byte slice and emits a clean PNG keeping ONLY critical image chunks
/// (`IHDR`, `PLTE`, `IDAT`, `IEND`), stripping `eXIf`, `tEXt`, `iTXt`, `zTXt`, etc.
pub fn strip_ancillary_png_chunks(input: &[u8]) -> Result<Vec<u8>, String> {
    if input.len() < 33 || &input[0..8] != PNG_SIGNATURE {
        return Err("Invalid PNG signature".into());
    }
    let mut out = Vec::with_capacity(input.len());
    out.extend_from_slice(PNG_SIGNATURE);
    let mut pos = 8usize;
    let mut saw_ihdr = false;
    let mut saw_idat = false;
    let mut saw_iend = false;

    while pos + 12 <= input.len() {
        let len = u32::from_be_bytes([
            input[pos],
            input[pos + 1],
            input[pos + 2],
            input[pos + 3],
        ]) as usize;
        let chunk_type = &input[pos + 4..pos + 8];
        let data_start = pos + 8;
        let data_end = data_start
            .checked_add(len)
            .ok_or_else(|| "PNG chunk length overflow".to_string())?;
        let crc_end = data_end
            .checked_add(4)
            .ok_or_else(|| "PNG chunk CRC overflow".to_string())?;
        if crc_end > input.len() {
            return Err("Truncated PNG chunk".into());
        }
        let data = &input[data_start..data_end];
        match chunk_type {
            b"IHDR" => {
                saw_ihdr = true;
                write_png_chunk(&mut out, b"IHDR", data);
            }
            b"PLTE" => write_png_chunk(&mut out, b"PLTE", data),
            b"IDAT" => {
                saw_idat = true;
                write_png_chunk(&mut out, b"IDAT", data);
            }
            b"IEND" => {
                saw_iend = true;
                write_png_chunk(&mut out, b"IEND", &[]);
                break;
            }
            _ => {
                // Drop ALL ancillary chunks (eXIf, tEXt, iTXt, zTXt, tIME, iCCP, etc.).
            }
        }
        pos = crc_end;
    }

    if !saw_ihdr || !saw_idat || !saw_iend {
        return Err("Incomplete PNG missing IHDR/IDAT/IEND".into());
    }
    Ok(out)
}

fn write_png_chunk(out: &mut Vec<u8>, chunk_type: &[u8; 4], data: &[u8]) {
    out.extend_from_slice(&(data.len() as u32).to_be_bytes());
    out.extend_from_slice(chunk_type);
    out.extend_from_slice(data);
    let crc = crc32_png(chunk_type, data);
    out.extend_from_slice(&crc.to_be_bytes());
}

fn crc32_png(chunk_type: &[u8; 4], data: &[u8]) -> u32 {
    let mut crc: u32 = 0xffff_ffff;
    for &byte in chunk_type.iter().chain(data.iter()) {
        crc ^= u32::from(byte);
        for _ in 0..8 {
            if (crc & 1) != 0 {
                crc = (crc >> 1) ^ 0xedb8_8320;
            } else {
                crc >>= 1;
            }
        }
    }
    !crc
}
