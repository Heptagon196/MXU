package io.github.heptagon196.fgaa

import org.junit.Assert.*
import org.junit.Test

class CaptureGeometryGuardTest {
    @Test
    fun controllerReuseKeyChecksSessionDisplayDimensionsAndOrientation() {
        val guard = CaptureGeometryGuard()
        val base = ControllerSessionKey(captureSession = 5, displayId = 12, width = 1280, height = 720, orientation = 1)
        val epoch = guard.startSession(base)

        // Before first frame arrives, controller reuse is rejected
        assertTrue(guard.validateControllerReuse(base) is GeometryValidation.Rejected)

        // Fresh frame arrives -> exact key is reusable
        assertTrue(guard.onFrameCaptured(base, epoch, frameSequence = 1L, capturedAtMs = 1000L))
        assertEquals(GeometryValidation.Allowed, guard.validateControllerReuse(base))

        // Changing ANY component invalidates controller reuse (including 180-deg rotation with same width/height)
        val variants = listOf(
            base.copy(captureSession = 6),
            base.copy(displayId = 0),
            base.copy(width = 720, height = 1280),
            base.copy(width = 1600),
            base.copy(orientation = 3), // 180-degree rotation keeps 1280x720 but changes orientation!
        )
        for (variant in variants) {
            assertTrue("Expected rejection for $variant", guard.validateControllerReuse(variant) is GeometryValidation.Rejected)
        }
    }

    @Test
    fun midTouchRotationOrFoldCancelsDisplayTouchesDiscardsPendingAndRequiresFreshFrame() {
        val guard = CaptureGeometryGuard()
        val initial = ControllerSessionKey(captureSession = 1, displayId = 20, width = 1280, height = 720, orientation = 1)
        val epoch1 = guard.startSession(initial)
        assertTrue(guard.onFrameCaptured(initial, epoch1, 1L, 1000L))
        guard.updateTouchState(displayId = 20, activeContacts = 1, pendingGestures = 2)
        assertEquals(GeometryValidation.Allowed, guard.validateInput(1, 20, 1280, 720, orientation = 1, observedEpoch = epoch1))

        // Fold / rotation changes dimensions and orientation mid-touch
        val folded = ControllerSessionKey(captureSession = 2, displayId = 20, width = 1812, height = 2176, orientation = 0)
        val directive = guard.onGeometryChanged(folded)
        assertTrue(directive.changed)
        assertEquals(20, directive.cancelTouchesOnDisplayId)
        assertTrue(directive.discardPendingGestures)
        assertTrue(directive.requireFreshFrame)
        assertTrue(guard.awaitingFreshFrame)
        assertEquals(0, guard.activeTouchCount)
        assertEquals(0, guard.pendingGestureCount)

        // Input against old OR new geometry is blocked until a fresh post-rebuild frame arrives
        assertTrue(guard.validateInput(1, 20, 1280, 720, 1) is GeometryValidation.Rejected)
        assertTrue(guard.validateInput(2, 20, 1812, 2176, 0) is GeometryValidation.Rejected)

        // Stale frame with old epoch or old geometry CANNOT unlock input
        assertFalse(guard.onFrameCaptured(initial, epoch1, 2L, 1200L))
        assertFalse(guard.onFrameCaptured(folded, epoch1, 2L, 1200L))
        assertTrue(guard.awaitingFreshFrame)

        // Fresh post-rebuild frame with new epoch unlocks input for new geometry only
        assertTrue(guard.onFrameCaptured(folded, directive.geometryEpoch, 3L, 1500L))
        assertFalse(guard.awaitingFreshFrame)
        assertEquals(GeometryValidation.Allowed, guard.validateInput(2, 20, 1812, 2176, 0, observedEpoch = directive.geometryEpoch))
        assertTrue(guard.validateInput(2, 20, 1812, 2176, 0, observedEpoch = epoch1) is GeometryValidation.Rejected)
    }

    @Test
    fun bufferedTapNeverDispatchesToNewForegroundApp() {
        val guard = CaptureGeometryGuard()
        val key = ControllerSessionKey(captureSession = 3, displayId = 0, width = 1920, height = 1080, orientation = 1)
        val epoch = guard.startSession(key, pinnedForegroundApp = "com.bilibili.fatego")
        assertTrue(guard.onFrameCaptured(key, epoch, 1L, 1000L, foregroundApp = "com.bilibili.fatego"))
        assertEquals(
            GeometryValidation.Allowed,
            guard.validateInput(3, 0, 1920, 1080, 1, observedForegroundApp = "com.bilibili.fatego"),
        )

        // Direct foreground app mismatch on buffered tap is rejected immediately
        val directReject = guard.validateInput(3, 0, 1920, 1080, 1, observedForegroundApp = "com.tencent.mm")
        assertTrue(directReject is GeometryValidation.Rejected)
        assertTrue((directReject as GeometryValidation.Rejected).discardPendingGestures)

        // Foreground app change invalidates observation and requires fresh frame from pinned app
        guard.updateTouchState(displayId = 0, activeContacts = 1, pendingGestures = 1)
        val directive = guard.onForegroundAppChanged("com.tencent.mm")
        assertTrue(directive.changed)
        assertEquals(0, directive.cancelTouchesOnDisplayId)
        assertTrue(directive.discardPendingGestures)
        assertTrue(guard.awaitingFreshFrame)

        // A frame belonging to the wrong foreground app cannot clear awaitingFreshFrame
        assertFalse(guard.onFrameCaptured(key, directive.geometryEpoch, 2L, 1200L, foregroundApp = "com.tencent.mm"))
        assertTrue(guard.validateInput(3, 0, 1920, 1080, 1) is GeometryValidation.Rejected)
    }

    @Test
    fun rejectsInputBeforeFirstFrameAndOnDimensionMismatchWithSameOrientation() {
        val guard = CaptureGeometryGuard()
        val key = ControllerSessionKey(captureSession = 4, displayId = 18, width = 1280, height = 720, orientation = 1)
        val epoch = guard.startSession(key)

        // Before first frame arrives, input is rejected and requests touch cancellation on display 18.
        val beforeFirstFrame = guard.validateInput(4, 18, 1280, 720, orientation = 1)
        assertTrue(beforeFirstFrame is GeometryValidation.Rejected)
        assertEquals(18, (beforeFirstFrame as GeometryValidation.Rejected).cancelTouchesOnDisplayId)

        assertTrue(guard.onFrameCaptured(key, epoch, 1L, 1000L))
        assertEquals(GeometryValidation.Allowed, guard.validateInput(4, 18, 1280, 720, orientation = 1))

        // Dimension mismatch even with identical orientation rejects and directs touch cancellation.
        val dimMismatch = guard.validateInput(4, 18, 1920, 1080, orientation = 1)
        assertTrue(dimMismatch is GeometryValidation.Rejected)
        assertEquals(18, (dimMismatch as GeometryValidation.Rejected).cancelTouchesOnDisplayId)
    }
}
