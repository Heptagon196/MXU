package io.github.heptagon196.fgaa

import org.junit.Assert.assertThrows
import org.junit.Test

class NativeTaskReadinessTest {
    @Test fun unknownControllerCannotBypassRevokedInput() {
        for (enabled in listOf(false, true)) {
            assertThrows(IllegalStateException::class.java) { NativeTaskReadiness.check(null, enabled) }
        }
    }
    @Test fun localCaptureRequiresAccessibilityButOtherControllersDoNot() {
        val local = longArrayOf(1, 2, 0, 1920, 1080)
        assertThrows(IllegalStateException::class.java) { NativeTaskReadiness.check(local, false) }
        NativeTaskReadiness.check(local, true)
        NativeTaskReadiness.check(longArrayOf(1, 2, 4, 1920, 1080), false)
        NativeTaskReadiness.check(longArrayOf(), false)
    }
    @Test fun malformedOrExpiredNativeIdentityCannotBypassValidation() {
        for (identity in listOf(longArrayOf(1), longArrayOf(-1, 2, 0, 1920, 1080),
            longArrayOf(1, 0, 0, 1920, 1080), longArrayOf(1, 2, -1, 1920, 1080),
            longArrayOf(1, 2, 0, 0, 1080), longArrayOf(1, 2, 0, 1920, 0))) {
            assertThrows(IllegalStateException::class.java) { NativeTaskReadiness.check(identity, true) }
        }
    }

    @Test fun localShizukuBackendDecouplesAccessibilityRequirement() {
        val mainDisplay = longArrayOf(3, 10, 0, 1920, 1080)
        // LOCAL_SHIZUKU succeeds with accessibility disabled when localShizukuReady is true.
        NativeTaskReadiness.check(
            identity = mainDisplay,
            backend = CaptureBackendKind.LOCAL_SHIZUKU,
            accessibilityAvailable = false,
            localShizukuReady = true,
            virtualShizukuReady = false,
        )
        // Fails when localShizukuReady is false even if accessibility is enabled.
        assertThrows(IllegalStateException::class.java) {
            NativeTaskReadiness.check(
                identity = mainDisplay,
                backend = CaptureBackendKind.LOCAL_SHIZUKU,
                accessibilityAvailable = true,
                localShizukuReady = false,
                virtualShizukuReady = false,
            )
        }
        // Rejects non-default display identity on LOCAL_SHIZUKU.
        assertThrows(IllegalStateException::class.java) {
            NativeTaskReadiness.check(
                identity = longArrayOf(3, 10, 5, 1920, 1080),
                backend = CaptureBackendKind.LOCAL_SHIZUKU,
                accessibilityAvailable = false,
                localShizukuReady = true,
                virtualShizukuReady = true,
            )
        }
    }

    @Test fun virtualAndAccessibilityBackendsEnforceStrictDisplayAndReadinessRules() {
        val mainDisplay = longArrayOf(1, 2, 0, 1920, 1080)
        val virtualDisplay = longArrayOf(2, 4, 7, 1280, 720)

        NativeTaskReadiness.check(mainDisplay, CaptureBackendKind.LOCAL_ACCESSIBILITY, accessibilityAvailable = true, localShizukuReady = false, virtualShizukuReady = false)
        assertThrows(IllegalStateException::class.java) {
            NativeTaskReadiness.check(mainDisplay, CaptureBackendKind.LOCAL_ACCESSIBILITY, accessibilityAvailable = false, localShizukuReady = true, virtualShizukuReady = false)
        }

        NativeTaskReadiness.check(virtualDisplay, CaptureBackendKind.VIRTUAL_SHIZUKU, accessibilityAvailable = false, localShizukuReady = false, virtualShizukuReady = true)
        assertThrows(IllegalStateException::class.java) {
            NativeTaskReadiness.check(mainDisplay, CaptureBackendKind.VIRTUAL_SHIZUKU, accessibilityAvailable = true, localShizukuReady = true, virtualShizukuReady = true)
        }
        assertThrows(IllegalStateException::class.java) {
            NativeTaskReadiness.check(virtualDisplay, CaptureBackendKind.VIRTUAL_SHIZUKU, accessibilityAvailable = true, localShizukuReady = true, virtualShizukuReady = false)
        }
        assertThrows(IllegalStateException::class.java) {
            NativeTaskReadiness.check(mainDisplay, CaptureBackendKind.NONE, accessibilityAvailable = true, localShizukuReady = true, virtualShizukuReady = true)
        }
    }
}
