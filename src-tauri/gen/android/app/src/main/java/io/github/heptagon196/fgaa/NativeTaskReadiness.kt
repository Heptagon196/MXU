package io.github.heptagon196.fgaa

/** JNI identity: null is unknown, empty is external, otherwise a native capture lease. */
internal object NativeTaskReadiness {
    fun check(identity: LongArray?, accessibilityAvailable: Boolean) {
        val backend = when {
            identity == null || identity.isEmpty() -> CaptureBackendKind.NONE
            (identity.size == 5 || identity.size == 7) && identity[2] > 0L -> CaptureBackendKind.VIRTUAL_SHIZUKU
            else -> CaptureBackendKind.LOCAL_ACCESSIBILITY
        }
        check(
            identity = identity,
            backend = backend,
            accessibilityAvailable = accessibilityAvailable,
            localShizukuReady = false,
            virtualShizukuReady = backend == CaptureBackendKind.VIRTUAL_SHIZUKU,
        )
    }

    fun check(
        identity: LongArray?,
        backend: CaptureBackendKind,
        accessibilityAvailable: Boolean,
        localShizukuReady: Boolean,
        virtualShizukuReady: Boolean,
    ) {
        checkNotNull(identity) { "Task controller identity unavailable; reconnect before starting" }
        if (identity.isEmpty()) return // External controller owns its input permissions.
        val validShape = (identity.size == 5 || (identity.size == 7 && identity[5] > 0 && identity[6] > 0))
        check(validShape && identity[0] >= 0 && identity[1] > 0 &&
            identity[2] >= 0 && identity[3] > 0 && identity[4] > 0) {
            "Task capture identity invalid; reconnect before starting"
        }
        val displayId = identity[2]
        when (backend) {
            CaptureBackendKind.LOCAL_ACCESSIBILITY -> {
                check(displayId == 0L && accessibilityAvailable) {
                    "Accessibility input permission unavailable; reconnect before starting"
                }
            }
            CaptureBackendKind.LOCAL_SHIZUKU -> {
                check(displayId == 0L && localShizukuReady) {
                    "Local Shizuku input session unavailable; reconnect before starting"
                }
            }
            CaptureBackendKind.VIRTUAL_SHIZUKU -> {
                check(displayId > 0L && virtualShizukuReady) {
                    "Virtual display Shizuku session unavailable; reconnect before starting"
                }
            }
            CaptureBackendKind.NONE -> {
                error("No active Android capture backend; reconnect before starting")
            }
        }
    }
}
