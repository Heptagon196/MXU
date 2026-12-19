//! Maa AndroidExternalLib.h frame ABI. Leases keep pixels alive across capture replacement/stop.
use std::{
    collections::HashMap,
    ffi::c_void,
    sync::{Arc, Mutex, OnceLock},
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

struct Frame {
    session: i32,
    width: u32,
    height: u32,
    pixels: Vec<u8>,
}

#[derive(Default)]
struct Frames {
    producer: Option<(i32, i32)>, // session, display ID
    next_session: i32,
    current: Option<Arc<Frame>>,
    leases: HashMap<usize, Arc<Frame>>,
    next: usize,
    bound_session: Option<i32>,
    generation: i64,
}

impl Frames {
    fn begin(&mut self, display_id: i32) -> Result<i32, String> {
        if display_id < 0 || self.producer.is_some() {
            return Err("Stop the current capture before starting another".into());
        }
        self.next_session = self.next_session.checked_add(1).ok_or("Capture session exhausted")?;
        self.producer = Some((self.next_session, display_id));
        self.current = None;
        Ok(self.next_session)
    }

    fn end(&mut self, session: i32) {
        if self.producer.is_some_and(|(owner, _)| owner == session) {
            self.producer = None;
            self.current = None;
        }
    }

    fn publish(&mut self, session: i32, width: u32, height: u32, pixels: Vec<u8>) -> bool {
        if !self.producer.is_some_and(|(owner, _)| owner == session) {
            return false;
        }
        let size = width.checked_mul(height).and_then(|n| n.checked_mul(3));
        if session < 0 || width == 0 || height == 0 || size != u32::try_from(pixels.len()).ok() {
            self.current = None;
            return false;
        }
        self.current = Some(Arc::new(Frame {
            session,
            width,
            height,
            pixels,
        }));
        true
    }

    fn bind(&mut self, session: i32) -> Result<i64, String> {
        let frame = self
            .current
            .as_ref()
            .ok_or("No screen capture frame available")?;
        if frame.session != session {
            return Err("Screen capture session changed".into());
        }
        self.generation = self
            .generation
            .checked_add(1)
            .ok_or("Native input generation exhausted")?;
        self.bound_session = Some(session);
        Ok(self.generation)
    }

    fn revoke(&mut self, session: i32) -> Option<i64> {
        if self.bound_session != Some(session) {
            return None;
        }
        self.bound_session = None;
        Some(self.generation)
    }

    fn native_frame(&self) -> Option<&Arc<Frame>> {
        self.current
            .as_ref()
            .filter(|frame| self.bound_session == Some(frame.session))
    }

    fn authorized(&self, session: i32, generation: i64) -> bool {
        self.native_frame()
            .is_some_and(|frame| frame.session == session && self.generation == generation)
    }

    // Clone an immutable frame under the same lock as the identity checks. The recorder
    // must never switch to a newly bound display while copying pixels outside the lock.
    fn recording_frame(&self, session: i32, generation: i64, display: i32,
                       width: u32, height: u32) -> Option<Arc<Frame>> {
        if !self.authorized(session, generation) || self.producer != Some((session, display)) {
            return None;
        }
        self.native_frame().filter(|frame| frame.width == width && frame.height == height).cloned()
    }
    fn release_required(&self, generation: i64) -> bool {
        self.generation == generation && self.bound_session.is_none()
    }

    fn acquire(&mut self) -> FrameInfo {
        // A normal Maa screenshot holds one lease until its image clone completes.
        if self.leases.len() >= 32 {
            return FrameInfo::default();
        }
        let Some(frame) = self.native_frame().cloned() else {
            return FrameInfo::default();
        };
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

    fn release(&mut self, info: FrameInfo) -> i32 {
        // The opaque token is never dereferenced. Repeated/unknown releases cannot free arbitrary memory.
        if self.leases.remove(&(info.frame_ref as usize)).is_some() {
            0
        } else {
            -1
        }
    }
}

fn frames() -> &'static Mutex<Frames> {
    static FRAMES: OnceLock<Mutex<Frames>> = OnceLock::new();
    FRAMES.get_or_init(|| Mutex::new(Frames::default()))
}

pub(crate) fn native_snapshot() -> Option<(i32, u32, u32, i64, i32)> {
    let state = frames().lock().ok()?;
    let frame = state.native_frame()?;
    Some((frame.session, frame.width, frame.height, state.generation, state.producer?.1))
}

// The controller owner must drain/destroy its old controller before rebinding.
pub(crate) fn bind_session(session: i32) -> Result<i64, String> {
    frames().lock().map_err(|e| e.to_string())?.bind(session)
}

pub(crate) fn revoke_session(session: i32) -> Option<i64> {
    frames().lock().ok()?.revoke(session)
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
pub extern "system" fn Java_io_github_heptagon196_fgaa_NativeFrameBridge_recordingFrame(
    env: jni::JNIEnv, _object: jni::objects::JObject,
    session: jni::sys::jint, generation: jni::sys::jlong, display: jni::sys::jint,
    width: jni::sys::jint, height: jni::sys::jint,
) -> jni::sys::jbyteArray {
    let result = (|| {
        let frame = frames().lock().ok()?.recording_frame(session, generation, display,
            u32::try_from(width).ok()?, u32::try_from(height).ok()?)?;
        env.byte_array_from_slice(&frame.pixels).ok().map(|array| array.into_raw())
    })();
    result.unwrap_or(std::ptr::null_mut())
}
#[no_mangle]
pub extern "C" fn GetLockedPixels() -> FrameInfo {
    frames()
        .lock()
        .map(|mut frames| frames.acquire())
        .unwrap_or_default()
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
    frames().lock().ok().and_then(|mut state| state.begin(display_id).ok()).unwrap_or(-1)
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
        frames.current = None;
        assert!(frames.native_frame().is_none());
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
        let mut frames = Frames { next_session: 6, ..Frames::default() };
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
        assert!(frames.native_frame().is_none());
        frames.bind(virtual_session).unwrap();
        assert_eq!(frames.native_frame().unwrap().session, virtual_session);
        assert_eq!(frames.release(old), 0);
    }
    #[test]
    fn recording_frame_is_owned_and_bound_to_exact_capture_identity() {
        let mut frames = Frames::default();
        let session = frames.begin(25).unwrap();
        assert!(frames.publish(session, 2, 1, vec![1,2,3,4,5,6]));
        let generation = frames.bind(session).unwrap();
        let owned = frames.recording_frame(session, generation, 25, 2, 1).unwrap();
        assert!(frames.recording_frame(session, generation, 0, 2, 1).is_none());
        assert!(frames.recording_frame(session + 1, generation, 25, 2, 1).is_none());
        assert!(frames.recording_frame(session, generation, 25, 1, 2).is_none());
        assert!(frames.publish(session, 2, 1, vec![7,8,9,10,11,12]));
        assert_eq!(owned.pixels, vec![1,2,3,4,5,6]);
        assert_eq!(frames.recording_frame(session, generation, 25, 2, 1).unwrap().pixels, vec![7,8,9,10,11,12]);
        frames.revoke(session);
        assert!(frames.recording_frame(session, generation, 25, 2, 1).is_none());
        let rebound = frames.bind(session).unwrap();
        assert!(frames.recording_frame(session, generation, 25, 2, 1).is_none());
        assert!(frames.recording_frame(session, rebound, 25, 2, 1).is_some());
        assert!(frames.publish(session, 1, 2, vec![0;6]));
        assert!(frames.recording_frame(session, rebound, 25, 2, 1).is_none());
        frames.end(session);
        assert!(frames.recording_frame(session, rebound, 25, 1, 2).is_none());
        let other = frames.begin(0).unwrap();
        frames.publish(other, 2, 1, vec![0;6]);
        frames.bind(other).unwrap();
        assert!(frames.recording_frame(session, rebound, 25, 2, 1).is_none());
        assert_eq!(owned.pixels, vec![1,2,3,4,5,6]);
    }}

