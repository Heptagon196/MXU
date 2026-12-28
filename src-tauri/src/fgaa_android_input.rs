//! Input half of Maa's AndroidExternalLib.h ABI.
use std::ffi::c_char;

#[repr(C)]
#[derive(Clone, Copy)]
struct TouchArgs {
    x: i32,
    y: i32,
    contact: i32,
}

#[repr(C)]
#[derive(Clone, Copy)]
struct StartGameArgs {
    package_name: *const c_char,
    force_stop: i32,
}

#[repr(C)]
#[derive(Clone, Copy)]
union Args {
    start_game: StartGameArgs,
    text: *const c_char,
    touch: TouchArgs,
    key_code: i32,
}

#[repr(C)]
#[derive(Clone, Copy)]
pub struct MethodParam {
    display_id: i32,
    method: i32,
    args: Args,
}

fn touch_payload(param: MethodParam, dimensions: Option<(u32, u32, i32)>) -> Option<serde_json::Value> {
    // Reject unsupported operations before reading their union member/pointer.
    if !(6..=8).contains(&param.method) {
        return None;
    }
    let (width, height, display_id) = dimensions?;
    if display_id < 0 || param.display_id != display_id { return None; }
    let touch = unsafe { param.args.touch };
    if width == 0
        || height == 0
        || !(0..16).contains(&touch.contact)
        || touch.x < 0
        || touch.y < 0
        || touch.x as u32 >= width
        || touch.y as u32 >= height
    {
        return None;
    }
    Some(serde_json::json!({
        "displayId": param.display_id, "method": param.method,
        "width": width, "height": height,
        "contact": touch.contact, "x": touch.x, "y": touch.y,
    }))
}

/// All FGO packages recognized by upstream FGA `GameServers.packageNames`.
pub(crate) const SUPPORTED_FGO_PACKAGES: &[&str] = &[
    // EN
    "com.aniplex.fategrandorder.en",
    "io.rayshift.betterfgo.en",
    // JP
    "com.aniplex.fategrandorder",
    "io.rayshift.betterfgo",
    // CN (Bilibili + channels)
    "com.bilibili.fatego",
    "com.bilibili.fatego.sharejoy",
    "com.bilibili.fgo.mi",
    "com.bilibili.fgo.uc",
    "com.bilibili.fgo.vivo",
    "com.bilibili.fgo.m4399",
    "com.tencent.tmgp.fgo",
    "com.bilibili.uo.fatego",
    // TW
    "com.komoe.fgomycard",
    "com.xiaomeng.fategrandorder",
    // KR
    "com.netmarble.fgok",
];

pub(crate) fn is_supported_fgo_package(package: &str) -> bool {
    SUPPORTED_FGO_PACKAGES.contains(&package)
}

fn start_payload(param: MethodParam, dimensions: Option<(u32, u32, i32)>) -> Option<serde_json::Value> {
    if param.method != 1 { return None; }
    let (_, _, display_id) = dimensions?;
    if display_id < 0 || param.display_id != display_id { return None; }
    // Maa owns this NUL-terminated string for the duration of its ABI call.
    let args = unsafe { param.args.start_game };
    if args.package_name.is_null() || args.force_stop != 0 { return None; }
    let package = unsafe { std::ffi::CStr::from_ptr(args.package_name) }.to_str().ok()?;
    if !is_supported_fgo_package(package) { return None; }
    Some(serde_json::json!({"displayId": display_id, "method": 1, "packageName": package}))
}

fn dispatch_payload(
    param: MethodParam,
    snapshot: Option<crate::fgaa_android_frames::NativeSnapshot>,
) -> Option<serde_json::Value> {
    let snap = snapshot?;
    // C4: Touch bounds-checking & injection MUST use physical display_width / display_height
    // (NOT recognition-scaled capture_width / capture_height such as 1600x720 on a 2400x1080 display).
    let physical = Some((snap.display_width, snap.display_height, snap.display_id));
    let mut payload =
        touch_payload(param, physical).or_else(|| start_payload(param, physical))?;
    payload["captureSession"] = serde_json::json!(snap.session);
    payload["inputGeneration"] = serde_json::json!(snap.generation);
    Some(payload)
}

#[no_mangle]
pub extern "C" fn DispatchInputMessage(param: MethodParam) -> i32 {
    // No Rust panic may unwind through Maa's C++ caller.
    std::panic::catch_unwind(|| {
        let snapshot = crate::fgaa_android_frames::native_snapshot();
        let Some(payload) = dispatch_payload(param, snapshot) else {
            return -1;
        };
        #[cfg(target_os = "android")]
        {
            match crate::fgaa_android_runtime::native_touch(payload) {
                Ok(()) => 0,
                Err(error) => {
                    log::warn!("Android native touch failed: {error}");
                    -1
                }
            }
        }
        #[cfg(not(target_os = "android"))]
        {
            let _ = payload;
            -1
        }
    })
    .unwrap_or(-1)
}

#[cfg(test)]
mod tests {
    use super::*;

    fn touch(method: i32, x: i32, y: i32, contact: i32) -> MethodParam {
        MethodParam {
            display_id: 0,
            method,
            args: Args {
                touch: TouchArgs { x, y, contact },
            },
        }
    }

    #[test]
    fn matches_arm64_cpp_abi() {
        assert_eq!(std::mem::size_of::<TouchArgs>(), 12);
        assert_eq!(std::mem::size_of::<Args>(), 16);
        assert_eq!(std::mem::align_of::<Args>(), 8);
        assert_eq!(std::mem::size_of::<MethodParam>(), 24);
        assert_eq!(std::mem::offset_of!(MethodParam, args), 8);
    }

    #[test]
    fn preserves_touch_coordinates_and_method() {
        for method in 6..=8 {
            let value = touch_payload(touch(method, 1919, 1079, 15), Some((1920, 1080, 0))).unwrap();
            assert_eq!(
                value,
                serde_json::json!({
                    "displayId": 0, "method": method, "width": 1920, "height": 1080,
                    "contact": 15, "x": 1919, "y": 1079,
                })
            );
        }
    }

    #[test]
    fn starts_only_supported_game_on_current_display_without_force_stop() {
        for &pkg in SUPPORTED_FGO_PACKAGES {
            let package = std::ffi::CString::new(pkg).unwrap();
            let param = MethodParam { display_id: 7, method: 1, args: Args {
                start_game: StartGameArgs { package_name: package.as_ptr(), force_stop: 0 }
            }};
            assert_eq!(start_payload(param, Some((1280, 720, 7))).unwrap()["packageName"], pkg);
        }
        let package = std::ffi::CString::new("com.aniplex.fategrandorder").unwrap();
        let mut param = MethodParam { display_id: 7, method: 1, args: Args {
            start_game: StartGameArgs { package_name: package.as_ptr(), force_stop: 0 }
        }};
        assert!(start_payload(param, None).is_none());
        assert!(start_payload(param, Some((1280, 720, 0))).is_none());
        param.args.start_game.force_stop = 1;
        assert!(start_payload(param, Some((1280, 720, 7))).is_none());
        param.args.start_game = StartGameArgs { package_name: std::ptr::null(), force_stop: 0 };
        assert!(start_payload(param, Some((1280, 720, 7))).is_none());
        let other = std::ffi::CString::new("other.package").unwrap();
        param.args.start_game.package_name = other.as_ptr();
        assert!(start_payload(param, Some((1280, 720, 7))).is_none());
    }

    #[test]
    fn refuses_missing_capture_invalid_coordinates_and_unsupported_operations() {
        assert!(touch_payload(touch(6, 0, 0, 0), None).is_none());
        for (x, y, contact) in [
            (-1, 0, 0),
            (1920, 0, 0),
            (0, 1080, 0),
            (0, 0, -1),
            (0, 0, 16),
        ] {
            assert!(touch_payload(touch(6, x, y, contact), Some((1920, 1080, 0))).is_none());
        }
        let mut param = touch(6, 0, 0, 0);
        param.display_id = 1;
        assert!(touch_payload(param, Some((1920, 1080, 0))).is_none());
        assert!(touch_payload(param, Some((1920, 1080, 1))).is_some());
        for method in [1, 2, 4, 9, 10, i32::MAX] {
            let param = MethodParam {
                display_id: 0,
                method,
                args: Args {
                    text: 1usize as *const c_char,
                },
            };
            assert!(touch_payload(param, Some((1920, 1080, 0))).is_none());
        }
    }

    #[test]
    fn touch_bounds_and_payload_use_physical_display_dimensions_not_scaled_capture_dimensions() {
        let scaled_snapshot = crate::fgaa_android_frames::NativeSnapshot {
            session: 9,
            capture_width: 1600,
            capture_height: 720,
            display_width: 2400,
            display_height: 1080,
            generation: 55,
            display_id: 0,
            sequence: 123,
            published_at_ms: 1_700_000_000_000,
        };
        // Coordinates beyond 1600x720 but within 2400x1080 physical display MUST succeed!
        let payload = dispatch_payload(touch(6, 2399, 1079, 0), Some(scaled_snapshot)).unwrap();
        assert_eq!(
            payload,
            serde_json::json!({
                "displayId": 0,
                "method": 6,
                "width": 2400,
                "height": 1080,
                "contact": 0,
                "x": 2399,
                "y": 1079,
                "captureSession": 9,
                "inputGeneration": 55,
            })
        );
        // Coordinates outside physical 2400x1080 MUST still be rejected.
        assert!(dispatch_payload(touch(6, 2400, 1079, 0), Some(scaled_snapshot)).is_none());
        assert!(dispatch_payload(touch(6, 2399, 1080, 0), Some(scaled_snapshot)).is_none());
    }
}
