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
}
