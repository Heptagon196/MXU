//! Maa AndroidExternalLib.h frame ABI. Leases keep pixels alive across capture replacement/stop.
//!
//! C3/C4 architecture:
//! - `FrameMeta` (`session`, `capture_width`, `capture_height`, `display_width`, `display_height`,
//!   `sequence`) is stored independently from `current: Option<Arc<Frame>>` pixels.
//! - Direct-battle producers call `publishMeta(...)` with ZERO byte-array copy and `current = None`.
//! - When a pixel consumer (`GetLockedPixels` / `recordingFrame`) arrives while `current` is `None`,
//!   Rust releases the `FRAMES` lock and lazily pulls fresh BGR bytes from JVM
//!   (`NativeFgaBridge.pullFramePixels`), placing leased frames ONLY in `leases[id]` (leaving
//!   `current = None` so permanent Rust frame memory stays 0 bytes and subsequent pulls stay fresh).
use std::{
    collections::HashMap,
    ffi::c_void,
    sync::{
        atomic::{AtomicBool, AtomicU64, Ordering},
        Arc, Mutex, OnceLock,
    },
    time::Instant,
};

#[repr(C)]
#[derive(Clone, Copy, Debug)]
pub struct FrameInfo {
    width: u32,
    height: u32,
    stride: u32,
    length: u32,
    data: *mut c_void,
    frame_ref: *mut c_void,
}

impl Default for FrameInfo {
    fn default() -> Self {
        Self {
            width: 0,
            height: 0,
            stride: 0,
            length: 0,
            data: std::ptr::null_mut(),
            frame_ref: std::ptr::null_mut(),
        }
    }
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub(crate) struct FrameMeta {
    pub session: i32,
    pub capture_width: u32,
    pub capture_height: u32,
    pub display_width: u32,
    pub display_height: u32,
    pub sequence: i64,
    pub published_at_ms: i64,
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub(crate) struct NativeSnapshot {
    pub session: i32,
    pub capture_width: u32,
    pub capture_height: u32,
    pub display_width: u32,
    pub display_height: u32,
    pub generation: i64,
    pub display_id: i32,
    pub sequence: i64,
    pub published_at_ms: i64,
}

struct Frame {
    session: i32,
    width: u32,
    height: u32,
    pixels: Vec<u8>,
}

enum RecordingPixels {
    Shared(Arc<Frame>),
    Owned(Vec<u8>),
}

impl RecordingPixels {
    #[cfg(any(target_os = "android", test))]
    fn as_slice(&self) -> &[u8] {
        match self {
            Self::Shared(frame) => &frame.pixels,
            Self::Owned(bytes) => bytes,
        }
    }
}

static PIXEL_CLOCK_ORIGIN: OnceLock<Instant> = OnceLock::new();
static PIXEL_PULL_UNTIL_MS: AtomicU64 = AtomicU64::new(0);
static PREVIEW_SUBSCRIBER_ACTIVE: AtomicBool = AtomicBool::new(false);

const PIXEL_PULL_ACTIVITY_WINDOW_MS: u64 = 2_000;

fn pixel_monotonic_ms() -> u64 {
    u64::try_from(
        PIXEL_CLOCK_ORIGIN
            .get_or_init(Instant::now)
            .elapsed()
            .as_millis(),
    )
    .unwrap_or(u64::MAX)
    .saturating_add(1)
}

pub(crate) fn note_pixel_consumer_activity(duration_ms: u64) {
    let deadline = pixel_monotonic_ms().saturating_add(duration_ms);
    PIXEL_PULL_UNTIL_MS.fetch_max(deadline, Ordering::Relaxed);
}

#[cfg_attr(not(target_os = "android"), allow(dead_code))]
pub(crate) fn set_preview_pixel_consumer_active(active: bool) {
    PREVIEW_SUBSCRIBER_ACTIVE.store(active, Ordering::Relaxed);
}

#[cfg_attr(not(target_os = "android"), allow(dead_code))]
pub(crate) fn has_active_pixel_consumers() -> bool {
    PREVIEW_SUBSCRIBER_ACTIVE.load(Ordering::Relaxed)
        || pixel_monotonic_ms() < PIXEL_PULL_UNTIL_MS.load(Ordering::Relaxed)
}

#[derive(Default)]
struct Frames {
    producer: Option<(i32, i32)>, // session, display ID
    next_session: i32,
    meta: Option<FrameMeta>,
    current: Option<Arc<Frame>>,
    leases: HashMap<usize, Arc<Frame>>,
    next: usize,
    bound_session: Option<i32>,
    generation: i64,
    fenced_generation: Option<i64>,
}

impl Frames {
    fn begin(&mut self, display_id: i32) -> Result<i32, String> {
        if display_id < 0 || self.producer.is_some() {
            return Err("Stop the current capture before starting another".into());
        }
        self.next_session = self
            .next_session
            .checked_add(1)
            .ok_or("Capture session exhausted")?;
        self.producer = Some((self.next_session, display_id));
        self.meta = None;
        self.current = None;
        Ok(self.next_session)
    }

    fn end(&mut self, session: i32) {
        if self.producer.is_some_and(|(owner, _)| owner == session) {
            self.producer = None;
            self.meta = None;
            self.current = None;
            self.fenced_generation = None;
        }
    }

    fn expected_bgr_bytes(width: u32, height: u32) -> Option<u32> {
        if width == 0 || height == 0 {
            return None;
        }
        width.checked_mul(height)?.checked_mul(3)
    }

    fn publish_meta(
        &mut self,
        session: i32,
        capture_width: u32,
        capture_height: u32,
        display_width: u32,
        display_height: u32,
        sequence: i64,
    ) -> bool {
        if !self.producer.is_some_and(|(owner, _)| owner == session) {
            return false;
        }
        if session < 0
            || display_width == 0
            || display_height == 0
            || Self::expected_bgr_bytes(capture_width, capture_height).is_none()
        {
            self.meta = None;
            self.current = None;
            return false;
        }
        self.meta = Some(FrameMeta {
            session,
            capture_width,
            capture_height,
            display_width,
            display_height,
            sequence,
            published_at_ms: chrono::Utc::now().timestamp_millis(),
        });
        // Drop any prior Rust-owned pixel copy immediately so direct battle keeps 0 permanent
        // duplicate frame bytes and any subsequent GetLockedPixels/recordingFrame pulls fresh bytes.
        self.current = None;
        true
    }

    fn publish_with_display(
        &mut self,
        session: i32,
        capture_width: u32,
        capture_height: u32,
        display_width: u32,
        display_height: u32,
        sequence: i64,
        pixels: Vec<u8>,
    ) -> bool {
        if !self.producer.is_some_and(|(owner, _)| owner == session) {
            return false;
        }
        let expected = Self::expected_bgr_bytes(capture_width, capture_height);
        if session < 0
            || display_width == 0
            || display_height == 0
            || expected.is_none()
            || expected != u32::try_from(pixels.len()).ok()
        {
            self.meta = None;
            self.current = None;
            return false;
        }
        self.meta = Some(FrameMeta {
            session,
            capture_width,
            capture_height,
            display_width,
            display_height,
            sequence,
            published_at_ms: chrono::Utc::now().timestamp_millis(),
        });
        self.current = Some(Arc::new(Frame {
            session,
            width: capture_width,
            height: capture_height,
            pixels,
        }));
        true
    }

    fn publish(&mut self, session: i32, width: u32, height: u32, pixels: Vec<u8>) -> bool {
        self.publish_with_display(session, width, height, width, height, 0, pixels)
    }

    fn bind(&mut self, session: i32) -> Result<i64, String> {
        let meta = self
            .meta
            .as_ref()
            .ok_or("No screen capture frame available")?;
        if meta.session != session {
            return Err("Screen capture session changed".into());
        }
        self.generation = self
            .generation
            .checked_add(1)
            .ok_or("Native input generation exhausted")?;
        self.bound_session = Some(session);
        self.fenced_generation = None;
        Ok(self.generation)
    }

    /// RC-08: Increments input generation to fence in-flight touches from a stopped/cancelled
    /// task while preserving `bound_session = Some(session)` as long as the producer matches,
    /// so `validate_native_capture` / `controller_connected` stay `true` after `cancel-run`.
    fn fence(&mut self, session: i32) -> Option<i64> {
        if self.bound_session != Some(session) {
            return None;
        }
        if !self.producer.is_some_and(|(owner, _)| owner == session) {
            return None;
        }
        let old_generation = self.generation;
        let next_generation = self.generation.checked_add(1)?;
        self.generation = next_generation;
        self.fenced_generation = Some(old_generation);
        Some(old_generation)
    }

    fn revoke(&mut self, session: i32) -> Option<i64> {
        if self.bound_session != Some(session) {
            return None;
        }
        self.bound_session = None;
        self.fenced_generation = None;
        Some(self.generation)
    }

    fn native_meta(&self) -> Option<FrameMeta> {
        self.meta
            .filter(|meta| self.bound_session == Some(meta.session))
    }

    fn snapshot(&self) -> Option<NativeSnapshot> {
        let meta = self.native_meta()?;
        let (owner, display_id) = self.producer?;
        if owner != meta.session {
            return None;
        }
        Some(NativeSnapshot {
            session: meta.session,
            capture_width: meta.capture_width,
            capture_height: meta.capture_height,
            display_width: meta.display_width,
            display_height: meta.display_height,
            generation: self.generation,
            display_id,
            sequence: meta.sequence,
            published_at_ms: meta.published_at_ms,
        })
    }

    fn current_matching_meta(&self, meta: FrameMeta) -> Option<Arc<Frame>> {
        self.current
            .as_ref()
            .filter(|frame| {
                frame.session == meta.session
                    && frame.width == meta.capture_width
                    && frame.height == meta.capture_height
            })
            .cloned()
    }

    fn authorized(&self, session: i32, generation: i64) -> bool {
        self.native_meta()
            .is_some_and(|meta| meta.session == session && self.generation == generation)
    }

    fn release_required(&self, generation: i64) -> bool {
        (self.generation == generation && self.bound_session.is_none())
            || self.fenced_generation == Some(generation)
    }

    fn insert_lease(&mut self, frame: Arc<Frame>) -> FrameInfo {
        // A normal Maa screenshot holds one lease until its image clone completes.
        if self.leases.len() >= 32 {
            return FrameInfo::default();
        }
        let Some(id) = self.next.checked_add(1) else {
            return FrameInfo::default();
        };
        self.next = id;
        let info = FrameInfo {
            width: frame.width,
            height: frame.height,
            stride: frame.width * 3,
            length: frame.pixels.len() as u32,
            data: frame.pixels.as_ptr().cast_mut().cast(),
            frame_ref: id as *mut c_void,
        };
        self.leases.insert(id, frame);
        info
    }

    #[cfg(test)]
    fn acquire(&mut self) -> FrameInfo {
        let Some(meta) = self.native_meta() else {
            return FrameInfo::default();
        };
        let Some(frame) = self.current_matching_meta(meta) else {
            return FrameInfo::default();
        };
        self.insert_lease(frame)
    }

    fn release(&mut self, info: FrameInfo) -> i32 {
        // The opaque token is never dereferenced. Repeated/unknown releases cannot free arbitrary memory.
        if self.leases.remove(&(info.frame_ref as usize)).is_some() {
            0
        } else {
            -1
        }
    }
}

fn acquire_with_pull(
    store: &Mutex<Frames>,
    pull: impl FnOnce(i32, i32, u32, u32) -> Option<Vec<u8>>,
) -> FrameInfo {
    let snap = {
        let Ok(mut state) = store.lock() else {
            return FrameInfo::default();
        };
        if state.leases.len() >= 32 {
            return FrameInfo::default();
        }
        let Some(snap) = state.snapshot() else {
            return FrameInfo::default();
        };
        let meta = FrameMeta {
            session: snap.session,
            capture_width: snap.capture_width,
            capture_height: snap.capture_height,
            display_width: snap.display_width,
            display_height: snap.display_height,
            sequence: snap.sequence,
            published_at_ms: snap.published_at_ms,
        };
        if let Some(frame) = state.current_matching_meta(meta) {
            return state.insert_lease(frame);
        }
        snap
    };

    // Release FRAMES mutex strictly before invoking JVM pull-up to avoid lock-order deadlocks.
    let Some(pixels) = pull(
        snap.session,
        snap.display_id,
        snap.capture_width,
        snap.capture_height,
    ) else {
        return FrameInfo::default();
    };
    let expected = Frames::expected_bgr_bytes(snap.capture_width, snap.capture_height);
    if expected.is_none() || expected != u32::try_from(pixels.len()).ok() {
        return FrameInfo::default();
    }

    let Ok(mut state) = store.lock() else {
        return FrameInfo::default();
    };
    let Some(cur) = state.snapshot() else {
        return FrameInfo::default();
    };
    if cur.session != snap.session
        || cur.display_id != snap.display_id
        || cur.generation != snap.generation
        || cur.capture_width != snap.capture_width
        || cur.capture_height != snap.capture_height
    {
        return FrameInfo::default();
    }
    // Store lazy-pulled pixels ONLY in `leases[id]` (released on UnlockPixels), keeping
    // `state.current = None` so permanent Rust pixel memory stays 0 bytes and future pulls stay fresh.
    let frame = Arc::new(Frame {
        session: snap.session,
        width: snap.capture_width,
        height: snap.capture_height,
        pixels,
    });
    state.insert_lease(frame)
}

#[cfg(any(target_os = "android", test))]
fn recording_frame_with_pull(
    store: &Mutex<Frames>,
    session: i32,
    generation: i64,
    display: i32,
    width: u32,
    height: u32,
    pull: impl FnOnce(i32, i32, u32, u32) -> Option<Vec<u8>>,
) -> Option<RecordingPixels> {
    {
        let state = store.lock().ok()?;
        if !state.authorized(session, generation) || state.producer != Some((session, display)) {
            return None;
        }
        let meta = state.native_meta()?;
        if meta.capture_width != width || meta.capture_height != height {
            return None;
        }
        if let Some(frame) = state.current_matching_meta(meta) {
            return Some(RecordingPixels::Shared(frame));
        }
    }

    let pixels = pull(session, display, width, height)?;
    let expected = Frames::expected_bgr_bytes(width, height)?;
    if u32::try_from(pixels.len()).ok() != Some(expected) {
        return None;
    }

    // Re-check capture identity after releasing the lock during pull-up. Never switch displays.
    let state = store.lock().ok()?;
    if !state.authorized(session, generation) || state.producer != Some((session, display)) {
        return None;
    }
    let meta = state.native_meta()?;
    if meta.capture_width != width || meta.capture_height != height {
        return None;
    }
    Some(RecordingPixels::Owned(pixels))
}

fn frames() -> &'static Mutex<Frames> {
    static FRAMES: OnceLock<Mutex<Frames>> = OnceLock::new();
    FRAMES.get_or_init(|| Mutex::new(Frames::default()))
}

pub(crate) fn native_snapshot() -> Option<NativeSnapshot> {
    let state = frames().lock().ok()?;
    state.snapshot()
}

// The controller owner must drain/destroy its old controller before rebinding.
#[cfg_attr(not(target_os = "android"), allow(dead_code))]
pub(crate) fn bind_session(session: i32) -> Result<i64, String> {
    frames().lock().map_err(|e| e.to_string())?.bind(session)
}

#[cfg_attr(not(target_os = "android"), allow(dead_code))]
pub(crate) fn revoke_session(session: i32) -> Option<i64> {
    frames().lock().ok()?.revoke(session)
}

#[cfg_attr(not(target_os = "android"), allow(dead_code))]
pub(crate) fn fence_input_generation(session: i32) -> Option<i64> {
    frames().lock().ok()?.fence(session)
}

#[cfg(target_os = "android")]
#[no_mangle]
pub extern "system" fn Java_io_github_heptagon196_fgaa_NativeFrameBridge_authorized(
    _env: jni::JNIEnv,
    _object: jni::objects::JObject,
    session: jni::sys::jint,
    generation: jni::sys::jlong,
) -> jni::sys::jboolean {
    u8::from(
        frames()
            .lock()
            .is_ok_and(|state| state.authorized(session, generation)),
    )
}

#[cfg(target_os = "android")]
#[no_mangle]
pub extern "system" fn Java_io_github_heptagon196_fgaa_NativeFrameBridge_releaseRequired(
    _env: jni::JNIEnv,
    _object: jni::objects::JObject,
    generation: jni::sys::jlong,
) -> jni::sys::jboolean {
    u8::from(
        frames()
            .lock()
            .is_ok_and(|state| state.release_required(generation)),
    )
}

#[cfg(target_os = "android")]
#[no_mangle]
pub extern "system" fn Java_io_github_heptagon196_fgaa_NativeFrameBridge_hasActivePixelConsumers(
    _env: jni::JNIEnv,
    _object: jni::objects::JObject,
) -> jni::sys::jboolean {
    u8::from(has_active_pixel_consumers())
}

#[cfg(target_os = "android")]
#[no_mangle]
pub extern "system" fn Java_io_github_heptagon196_fgaa_NativeFrameBridge_recordingFrame(
    env: jni::JNIEnv,
    _object: jni::objects::JObject,
    session: jni::sys::jint,
    generation: jni::sys::jlong,
    display: jni::sys::jint,
    width: jni::sys::jint,
    height: jni::sys::jint,
) -> jni::sys::jbyteArray {
    note_pixel_consumer_activity(PIXEL_PULL_ACTIVITY_WINDOW_MS);
    let result = (|| {
        let pixels = recording_frame_with_pull(
            frames(),
            session,
            generation,
            display,
            u32::try_from(width).ok()?,
            u32::try_from(height).ok()?,
            crate::fgaa_android_host::pull_frame_pixels,
        )?;
        env.byte_array_from_slice(pixels.as_slice())
            .ok()
            .map(|array| array.into_raw())
    })();
    result.unwrap_or(std::ptr::null_mut())
}

#[no_mangle]
pub extern "C" fn GetLockedPixels() -> FrameInfo {
    note_pixel_consumer_activity(PIXEL_PULL_ACTIVITY_WINDOW_MS);
    #[cfg(target_os = "android")]
    {
        acquire_with_pull(frames(), crate::fgaa_android_host::pull_frame_pixels)
    }
    #[cfg(not(target_os = "android"))]
    {
        acquire_with_pull(frames(), |_, _, _, _| None)
    }
}

#[no_mangle]
pub extern "C" fn UnlockPixels(info: FrameInfo) -> i32 {
    frames()
        .lock()
        .map(|mut frames| frames.release(info))
        .unwrap_or(-1)
}

#[cfg(target_os = "android")]
#[no_mangle]
pub extern "system" fn Java_io_github_heptagon196_fgaa_NativeFrameBridge_publishMeta(
    _env: jni::JNIEnv,
    _object: jni::objects::JObject,
    session: jni::sys::jint,
    capture_width: jni::sys::jint,
    capture_height: jni::sys::jint,
    display_width: jni::sys::jint,
    display_height: jni::sys::jint,
    sequence: jni::sys::jlong,
) -> jni::sys::jboolean {
    let valid = (|| {
        let mut state = frames().lock().ok()?;
        Some(state.publish_meta(
            session,
            u32::try_from(capture_width).ok()?,
            u32::try_from(capture_height).ok()?,
            u32::try_from(display_width).ok()?,
            u32::try_from(display_height).ok()?,
            sequence,
        ))
    })()
    .unwrap_or(false);
    u8::from(valid)
}

#[cfg(target_os = "android")]
#[no_mangle]
pub extern "system" fn Java_io_github_heptagon196_fgaa_NativeFrameBridge_publishWithDisplay(
    env: jni::JNIEnv,
    _object: jni::objects::JObject,
    session: jni::sys::jint,
    capture_width: jni::sys::jint,
    capture_height: jni::sys::jint,
    display_width: jni::sys::jint,
    display_height: jni::sys::jint,
    sequence: jni::sys::jlong,
    pixels: jni::objects::JByteArray,
) -> jni::sys::jboolean {
    let valid = (|| {
        let data = env.convert_byte_array(pixels).ok()?;
        let mut state = frames().lock().ok()?;
        Some(state.publish_with_display(
            session,
            u32::try_from(capture_width).ok()?,
            u32::try_from(capture_height).ok()?,
            u32::try_from(display_width).ok()?,
            u32::try_from(display_height).ok()?,
            sequence,
            data,
        ))
    })()
    .unwrap_or(false);
    u8::from(valid)
}

#[cfg(target_os = "android")]
#[no_mangle]
pub extern "system" fn Java_io_github_heptagon196_fgaa_NativeFrameBridge_publish(
    env: jni::JNIEnv,
    _object: jni::objects::JObject,
    session: jni::sys::jint,
    width: jni::sys::jint,
    height: jni::sys::jint,
    pixels: jni::objects::JByteArray,
) -> jni::sys::jboolean {
    let valid = (|| {
        let data = env.convert_byte_array(pixels).ok()?;
        let mut state = frames().lock().ok()?;
        Some(state.publish(
            session,
            u32::try_from(width).ok()?,
            u32::try_from(height).ok()?,
            data,
        ))
    })()
    .unwrap_or(false);
    u8::from(valid)
}

#[cfg(target_os = "android")]
#[no_mangle]
pub extern "system" fn Java_io_github_heptagon196_fgaa_NativeFrameBridge_begin(
    _env: jni::JNIEnv,
    _object: jni::objects::JObject,
    display_id: jni::sys::jint,
) -> jni::sys::jint {
    frames()
        .lock()
        .ok()
        .and_then(|mut state| state.begin(display_id).ok())
        .unwrap_or(-1)
}

#[cfg(target_os = "android")]
#[no_mangle]
pub extern "system" fn Java_io_github_heptagon196_fgaa_NativeFrameBridge_clear(
    _env: jni::JNIEnv,
    _object: jni::objects::JObject,
    session: jni::sys::jint,
) {
    if let Ok(mut state) = frames().lock() {
        state.end(session);
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn abi_matches_arm64_header() {
        assert_eq!(std::mem::size_of::<FrameInfo>(), 32);
        assert_eq!(std::mem::offset_of!(FrameInfo, data), 16);
        assert_eq!(std::mem::offset_of!(FrameInfo, frame_ref), 24);
    }

    #[test]
    fn lease_survives_replacement_and_stop_until_released() {
        let mut frames = Frames::default();
        assert_eq!(frames.begin(0).unwrap(), 1);
        assert!(frames.publish(1, 2, 1, vec![1, 2, 3, 4, 5, 6]));
        frames.bind(1).unwrap();
        let old = frames.acquire();
        assert_eq!((old.stride, old.length), (6, 6));
        assert!(frames.publish(1, 1, 1, vec![7, 8, 9]));
        frames.current = None;
        assert!(frames.acquire().data.is_null());
        // Old lease remains valid even though the latest frame was replaced and cleared.
        assert_eq!(
            unsafe { std::slice::from_raw_parts(old.data.cast::<u8>(), 6) },
            &[1, 2, 3, 4, 5, 6]
        );
        assert_eq!(frames.release(old), 0);
        assert_eq!(frames.release(old), -1);
    }

    #[test]
    fn rejects_invalid_frames_and_bounds_outstanding_leases() {
        let mut frames = Frames::default();
        assert_eq!(frames.begin(0).unwrap(), 1);
        assert!(!frames.publish(1, u32::MAX, 2, vec![]));
        assert!(!frames.publish(1, 1, 1, vec![0, 0]));
        assert!(frames.publish(1, 1, 1, vec![0, 0, 0]));
        frames.bind(1).unwrap();
        let leases: Vec<_> = (0..32).map(|_| frames.acquire()).collect();
        assert!(leases.iter().all(|frame| !frame.data.is_null()));
        assert!(frames.acquire().data.is_null());
        assert_eq!(frames.release(leases[0]), 0);
        assert!(!frames.acquire().data.is_null());
    }

    #[test]
    fn a_new_capture_does_not_reactivate_an_old_controller() {
        let mut frames = Frames::default();
        assert_eq!(frames.begin(0).unwrap(), 1);
        assert!(frames.publish(1, 1, 1, vec![1, 2, 3]));
        assert!(frames.acquire().data.is_null());
        frames.bind(1).unwrap();
        let old = frames.acquire();
        frames.meta = None;
        frames.current = None;
        assert!(frames.native_meta().is_none());
        frames.end(1);
        assert_eq!(frames.begin(25).unwrap(), 2);
        assert!(frames.publish(2, 1, 1, vec![4, 5, 6]));
        assert!(frames.acquire().data.is_null());
        assert!(frames.bind(1).is_err());
        frames.bind(2).unwrap();
        assert!(!frames.acquire().data.is_null());
        assert_eq!(frames.release(old), 0);
    }

    #[test]
    fn revoked_and_late_requests_cannot_affect_a_rebound_session() {
        let mut frames = Frames {
            next_session: 6,
            ..Frames::default()
        };
        assert_eq!(frames.begin(0).unwrap(), 7);
        assert!(frames.publish(7, 1, 1, vec![0, 0, 0]));
        let first = frames.bind(7).unwrap();
        assert!(frames.authorized(7, first));
        assert!(!frames.authorized(8, first));
        assert_eq!(frames.revoke(8), None);
        assert_eq!(frames.revoke(7), Some(first));
        assert!(!frames.authorized(7, first));
        assert!(frames.acquire().data.is_null());
        assert!(frames.release_required(first));
        let second = frames.bind(7).unwrap();
        assert!(second > first);
        assert!(!frames.authorized(7, first));
        assert!(!frames.release_required(first));
        assert!(frames.authorized(7, second));
    }

    #[test]
    fn capture_sources_are_exclusive_and_late_callbacks_cannot_replace_or_clear_new_frames() {
        let mut frames = Frames::default();
        let local = frames.begin(0).unwrap();
        assert!(frames.begin(25).is_err());
        assert!(frames.publish(local, 1, 1, vec![1, 2, 3]));
        frames.bind(local).unwrap();
        let old = frames.acquire();
        frames.end(local);
        let virtual_session = frames.begin(25).unwrap();
        assert!(frames.publish(virtual_session, 1, 1, vec![4, 5, 6]));
        assert!(!frames.publish(local, 1, 1, vec![7, 8, 9]));
        assert!(!frames.publish(local, 0, 0, vec![]));
        frames.end(local);
        assert_eq!(frames.current.as_ref().unwrap().pixels, vec![4, 5, 6]);
        assert!(frames.native_meta().is_none());
        frames.bind(virtual_session).unwrap();
        assert_eq!(frames.native_meta().unwrap().session, virtual_session);
        assert_eq!(frames.release(old), 0);
    }

    #[test]
    fn recording_frame_is_owned_and_bound_to_exact_capture_identity() {
        let store = Mutex::new(Frames::default());
        let (session, generation) = {
            let mut frames = store.lock().unwrap();
            let session = frames.begin(25).unwrap();
            assert!(frames.publish(session, 2, 1, vec![1, 2, 3, 4, 5, 6]));
            let generation = frames.bind(session).unwrap();
            (session, generation)
        };
        let owned = recording_frame_with_pull(&store, session, generation, 25, 2, 1, |_, _, _, _| None).unwrap();
        assert!(recording_frame_with_pull(&store, session, generation, 0, 2, 1, |_, _, _, _| None).is_none());
        assert!(recording_frame_with_pull(&store, session + 1, generation, 25, 2, 1, |_, _, _, _| None).is_none());
        assert!(recording_frame_with_pull(&store, session, generation, 25, 1, 2, |_, _, _, _| None).is_none());

        assert!(store.lock().unwrap().publish(session, 2, 1, vec![7, 8, 9, 10, 11, 12]));
        assert_eq!(owned.as_slice(), &[1, 2, 3, 4, 5, 6]);
        assert_eq!(
            recording_frame_with_pull(&store, session, generation, 25, 2, 1, |_, _, _, _| None)
                .unwrap()
                .as_slice(),
            &[7, 8, 9, 10, 11, 12]
        );
        store.lock().unwrap().revoke(session);
        assert!(recording_frame_with_pull(&store, session, generation, 25, 2, 1, |_, _, _, _| None).is_none());
        let rebound = store.lock().unwrap().bind(session).unwrap();
        assert!(recording_frame_with_pull(&store, session, generation, 25, 2, 1, |_, _, _, _| None).is_none());
        assert!(recording_frame_with_pull(&store, session, rebound, 25, 2, 1, |_, _, _, _| None).is_some());
        assert!(store.lock().unwrap().publish(session, 1, 2, vec![0; 6]));
        assert!(recording_frame_with_pull(&store, session, rebound, 25, 2, 1, |_, _, _, _| None).is_none());
        store.lock().unwrap().end(session);
        assert!(recording_frame_with_pull(&store, session, rebound, 25, 1, 2, |_, _, _, _| None).is_none());
        {
            let mut frames = store.lock().unwrap();
            let other = frames.begin(0).unwrap();
            frames.publish(other, 2, 1, vec![0; 6]);
            frames.bind(other).unwrap();
        }
        assert!(recording_frame_with_pull(&store, session, rebound, 25, 2, 1, |_, _, _, _| None).is_none());
        assert_eq!(owned.as_slice(), &[1, 2, 3, 4, 5, 6]);
    }

    #[test]
    fn publish_meta_splits_metadata_from_pixels_and_lazy_pull_does_not_cache_current() {
        let store = Mutex::new(Frames::default());
        let (session, generation) = {
            let mut frames = store.lock().unwrap();
            let session = frames.begin(0).unwrap();
            // Publish 1600x720 recognition capture over 2400x1080 physical display with zero pixels!
            assert!(frames.publish_meta(session, 2, 1, 2400, 1080, 42));
            assert!(frames.current.is_none());
            let generation = frames.bind(session).unwrap();
            let snap = frames.snapshot().unwrap();
            assert_eq!(snap.capture_width, 2);
            assert_eq!(snap.capture_height, 1);
            assert_eq!(snap.display_width, 2400);
            assert_eq!(snap.display_height, 1080);
            assert_eq!(snap.sequence, 42);
            (session, generation)
        };

        // Lazy pull-up for GetLockedPixels runs outside the lock and stores ONLY in leases (current stays None).
        let mut pull_count = 0usize;
        let lease1 = acquire_with_pull(&store, |s, d, w, h| {
            // Lock must be released during pull-up callback!
            assert!(store.try_lock().is_ok());
            assert_eq!((s, d, w, h), (session, 0, 2, 1));
            pull_count += 1;
            Some(vec![10, 20, 30, 40, 50, 60])
        });
        assert_eq!(pull_count, 1);
        assert!(!lease1.data.is_null());
        assert_eq!((lease1.width, lease1.height, lease1.length), (2, 1, 6));
        assert!(store.lock().unwrap().current.is_none(), "current must remain None after lazy pull");
        assert_eq!(
            unsafe { std::slice::from_raw_parts(lease1.data.cast::<u8>(), 6) },
            &[10, 20, 30, 40, 50, 60]
        );

        // Second pull gets fresh bytes (never stale cached current!) even if sequence hasn't ticked.
        let lease2 = acquire_with_pull(&store, |_, _, _, _| {
            pull_count += 1;
            Some(vec![1, 2, 3, 4, 5, 6])
        });
        assert_eq!(pull_count, 2);
        assert_eq!(
            unsafe { std::slice::from_raw_parts(lease2.data.cast::<u8>(), 6) },
            &[1, 2, 3, 4, 5, 6]
        );
        assert_eq!(store.lock().unwrap().release(lease1), 0);
        assert_eq!(store.lock().unwrap().release(lease2), 0);
        assert!(store.lock().unwrap().leases.is_empty());

        // Lazy pull-up for recordingFrame also leaves current = None and rejects wrong-sized bytes.
        assert!(
            recording_frame_with_pull(&store, session, generation, 0, 2, 1, |_, _, _, _| Some(vec![1, 2]))
                .is_none()
        );
        let rec = recording_frame_with_pull(&store, session, generation, 0, 2, 1, |s, d, w, h| {
            assert!(store.try_lock().is_ok());
            assert_eq!((s, d, w, h), (session, 0, 2, 1));
            Some(vec![9, 8, 7, 6, 5, 4])
        })
        .unwrap();
        assert_eq!(rec.as_slice(), &[9, 8, 7, 6, 5, 4]);
        assert!(store.lock().unwrap().current.is_none());

        // If session is revoked mid-pull, acquire_with_pull rejects the pulled bytes cleanly.
        let revoked_lease = acquire_with_pull(&store, |_, _, _, _| {
            store.lock().unwrap().revoke(session);
            Some(vec![1, 2, 3, 4, 5, 6])
        });
        assert!(revoked_lease.data.is_null());
    }

    #[test]
    fn publish_meta_drops_prior_pushed_pixels_immediately() {
        let mut frames = Frames::default();
        let session = frames.begin(0).unwrap();
        assert!(frames.publish_with_display(session, 2, 1, 2400, 1080, 1, vec![1, 2, 3, 4, 5, 6]));
        assert!(frames.current.is_some());
        assert!(frames.publish_meta(session, 2, 1, 2400, 1080, 2));
        assert!(frames.current.is_none());
        assert_eq!(frames.meta.unwrap().sequence, 2);
        assert_eq!(frames.meta.unwrap().display_width, 2400);
        assert_eq!(frames.meta.unwrap().display_height, 1080);
    }

    #[test]
    fn rc08_fence_input_generation_preserves_bound_session_and_fences_old_gen() {
        let mut frames = Frames::default();
        let session = frames.begin(2).unwrap();
        assert!(frames.publish_meta(session, 1280, 720, 1280, 720, 1));
        let gen1 = frames.bind(session).unwrap();
        assert!(frames.authorized(session, gen1));
        assert!(!frames.release_required(gen1));

        // Fencing advances generation, preserves bound_session + snapshot, rejects gen1, and requires release on gen1.
        let fenced_old = frames.fence(session).expect("fence must succeed for bound session");
        assert_eq!(fenced_old, gen1);
        let snap = frames
            .snapshot()
            .expect("bound_session and native snapshot MUST stay active after fence");
        assert_eq!(snap.session, session);
        assert_eq!(snap.display_id, 2);
        assert_eq!(snap.generation, gen1 + 1);
        assert!(!frames.authorized(session, gen1));
        assert!(frames.authorized(session, gen1 + 1));
        assert!(frames.release_required(gen1));
        assert!(!frames.release_required(gen1 + 1));

        // Full revoke clears bound_session (disconnect / Drop / capture stop).
        let revoked_gen = frames.revoke(session).unwrap();
        assert_eq!(revoked_gen, gen1 + 1);
        assert!(frames.snapshot().is_none());
        assert!(frames.release_required(gen1 + 1));
    }
}

