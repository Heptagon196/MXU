package io.github.heptagon196.fgaa

import org.junit.Assert.assertEquals
import org.junit.Test

class VirtualCaptureDiagnosticsStateTest {
    @Test
    fun cleanStopResetsCachedHealthAndStaleSessionDiagnosticsToDisconnected() {
        val state = VirtualCaptureDiagnosticsState()
        state.onStartRequested()
        assertEquals(CaptureHealthState.WAITING_FIRST_FRAME, state.healthState)

        state.updateFromSnapshot(
            focusMode = VirtualDisplayFocusMode.CONFIRMED.name,
            gameTaskState = "ON_VIRTUAL_DISPLAY",
            remoteFrameAtMs = 42_000L,
            remoteFrameWallMs = 1_766_140_000_000L,
            frameAgeMs = 120L,
            healthStateName = CaptureHealthState.HEALTHY_ACTIVE.name,
            recoveryActionName = CaptureRecoveryAction.NONE.name,
            nowMonoMs = 42_120L,
            nowWallMs = 1_766_140_000_120L,
        )
        assertEquals(CaptureHealthState.HEALTHY_ACTIVE, state.healthState)
        assertEquals("CONFIRMED", state.focusMode)
        assertEquals("ON_VIRTUAL_DISPLAY", state.gameTaskState)
        assertEquals(42_000L, state.lastFrameAtMs)
        assertEquals(1_766_140_000_000L, state.lastFrameWallMs)
        assertEquals(120L, state.frameAgeMs)

        state.onStop(fault = false)

        assertEquals(CaptureHealthState.DISCONNECTED, state.healthState)
        assertEquals(CaptureRecoveryAction.NONE, state.recoveryAction)
        assertEquals(0L, state.lastFrameAtMs)
        assertEquals(0L, state.lastFrameWallMs)
        assertEquals(-1L, state.frameAgeMs)
        assertEquals("", state.focusMode)
        assertEquals("", state.gameTaskState)
        assertEquals("", state.error)
    }

    @Test
    fun faultStopPreservesErrorHealthRecoveryAndLastObservedMetadata() {
        val state = VirtualCaptureDiagnosticsState()
        state.onStartRequested()
        state.updateFromSnapshot(
            focusMode = VirtualDisplayFocusMode.COMPATIBLE.name,
            gameTaskState = "ON_VIRTUAL_DISPLAY",
            remoteFrameAtMs = 88_000L,
            remoteFrameWallMs = 1_766_140_088_000L,
            frameAgeMs = 50L,
            healthStateName = CaptureHealthState.HEALTHY_ACTIVE.name,
            recoveryActionName = CaptureRecoveryAction.NONE.name,
            nowMonoMs = 88_050L,
            nowWallMs = 1_766_140_088_050L,
        )

        state.recordFault("Shizuku permission is no longer available")
        state.onStop(fault = true)

        assertEquals(CaptureHealthState.PERMISSION_DISCONNECTED, state.healthState)
        assertEquals(CaptureRecoveryAction.REGRANT_PERMISSION, state.recoveryAction)
        assertEquals("Shizuku permission is no longer available", state.error)
        assertEquals(88_000L, state.lastFrameAtMs)
        assertEquals(1_766_140_088_000L, state.lastFrameWallMs)
        assertEquals(50L, state.frameAgeMs)
        assertEquals("COMPATIBLE", state.focusMode)
        assertEquals("ON_VIRTUAL_DISPLAY", state.gameTaskState)

        // A subsequent explicit clean stop clears the retained fault back to DISCONNECTED.
        state.onStop(fault = false)
        assertEquals(CaptureHealthState.DISCONNECTED, state.healthState)
        assertEquals(CaptureRecoveryAction.NONE, state.recoveryAction)
        assertEquals("", state.error)
        assertEquals(0L, state.lastFrameAtMs)
        assertEquals(-1L, state.frameAgeMs)
    }

    @Test
    fun faultClassificationMapsGameExitDisconnectAndStaleFrames() {
        val state = VirtualCaptureDiagnosticsState()

        state.recordFault("Game exited from virtual display")
        state.onStop(fault = true)
        assertEquals(CaptureHealthState.GAME_EXITED, state.healthState)
        assertEquals(CaptureRecoveryAction.RELAUNCH_GAME, state.recoveryAction)

        state.recordFault("Virtual service disconnected; reconnect before continuing")
        state.onStop(fault = true)
        assertEquals(CaptureHealthState.DISCONNECTED, state.healthState)
        assertEquals(CaptureRecoveryAction.RECONNECT_SERVICE, state.recoveryAction)

        state.recordFault("Virtual display dimensions or orientation changed")
        state.onStop(fault = true)
        assertEquals(CaptureHealthState.STALE_NO_FRAMES, state.healthState)
        assertEquals(CaptureRecoveryAction.REBUILD_CAPTURE, state.recoveryAction)
    }
}
