package io.github.heptagon196.fgaa

import org.junit.Assert.*
import org.junit.Test

class LocalGestureValidationTest {
    private fun valid() = LocalGestureArgs().apply {
        width = 1920; height = 1080; x = 100; y = 200; endX = 300; endY = 400
    }
    @Test fun acceptsTapAndSwipe() {
        val args = valid()
        assertNull(LocalGestureValidation.error(args, 1920, 1080))
        args.endX = args.x; args.endY = args.y
        assertNull(LocalGestureValidation.error(args, 1920, 1080))
    }
    @Test fun rejectsRotationAndOtherDisplay() {
        val args = valid()
        assertNotNull(LocalGestureValidation.error(args, 1080, 1920))
        args.displayId = 1
        assertNotNull(LocalGestureValidation.error(args, 1920, 1080))
    }
    @Test fun rejectsOutOfBoundsAndInvalidDuration() {
        val args = valid()
        args.endX = 1920
        assertNotNull(LocalGestureValidation.error(args, 1920, 1080))
        args.endX = -1
        assertNotNull(LocalGestureValidation.error(args, 1920, 1080))
        args.endX = 1919; args.endY = 1079
        assertNull(LocalGestureValidation.error(args, 1920, 1080))
        args.durationMs = 0
        assertNotNull(LocalGestureValidation.error(args, 1920, 1080))
        args.durationMs = 10001
        assertNotNull(LocalGestureValidation.error(args, 1920, 1080))
    }
}
