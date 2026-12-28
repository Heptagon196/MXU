package io.github.heptagon196.fgaa

import kotlinx.serialization.json.Json
import kotlinx.serialization.json.JsonNull
import kotlinx.serialization.json.boolean
import kotlinx.serialization.json.double
import kotlinx.serialization.json.int
import kotlinx.serialization.json.jsonObject
import kotlinx.serialization.json.jsonPrimitive
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNull
import org.junit.Assert.assertTrue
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
            inputFaulted = true,
        )
        assertEquals(CaptureHealthState.HEALTHY_ACTIVE, state.healthState)
        assertEquals("CONFIRMED", state.focusMode)
        assertEquals("ON_VIRTUAL_DISPLAY", state.gameTaskState)
        assertEquals(42_000L, state.lastFrameAtMs)
        assertEquals(1_766_140_000_000L, state.lastFrameWallMs)
        assertEquals(120L, state.frameAgeMs)
        assertTrue(state.inputFaulted)

        state.onStop(fault = false)

        assertEquals(CaptureHealthState.DISCONNECTED, state.healthState)
        assertEquals(CaptureRecoveryAction.NONE, state.recoveryAction)
        assertEquals(0L, state.lastFrameAtMs)
        assertEquals(0L, state.lastFrameWallMs)
        assertEquals(-1L, state.frameAgeMs)
        assertEquals("", state.focusMode)
        assertEquals("", state.gameTaskState)
        assertEquals("", state.error)
        assertFalse(state.inputFaulted)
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

    @Test
    fun blackFrameTrackerDetectsThreeConsecutiveBlackFramesAndResetsOnNormalOrReset() {
        val tracker = BlackFrameTracker()
        val width = 64
        val height = 64
        val blackFrame = ByteArray(width * height * 3) // all 0 -> luma 0
        val nearBlackFrame = ByteArray(width * height * 3) { 5 } // luma 5 < 8
        val normalFrame = ByteArray(width * height * 3) { 24 } // luma 24 >= 8

        assertEquals(0, tracker.consecutiveBlackFrames)
        assertFalse(tracker.blackFrameDetected)

        assertTrue(tracker.observeBgrFrame(blackFrame, width, height))
        assertEquals(1, tracker.consecutiveBlackFrames)
        assertFalse(tracker.blackFrameDetected)

        assertTrue(tracker.observeBgrFrame(nearBlackFrame, width, height))
        assertEquals(2, tracker.consecutiveBlackFrames)
        assertFalse(tracker.blackFrameDetected)

        assertTrue(tracker.observeBgrFrame(blackFrame, width, height))
        assertEquals(3, tracker.consecutiveBlackFrames)
        assertTrue(tracker.blackFrameDetected)

        // Normal frame resets immediately
        assertFalse(tracker.observeBgrFrame(normalFrame, width, height))
        assertEquals(0, tracker.consecutiveBlackFrames)
        assertFalse(tracker.blackFrameDetected)

        // Reaching threshold again then explicit reset() clears state
        repeat(3) { tracker.observeBgrFrame(blackFrame, width, height) }
        assertTrue(tracker.blackFrameDetected)
        tracker.reset()
        assertEquals(0, tracker.consecutiveBlackFrames)
        assertFalse(tracker.blackFrameDetected)
    }

    @Test
    fun blackFrameTrackerDoesNotFalsePositiveOnDarkFrameWithBrightUiElementOrMalformedBuffer() {
        val tracker = BlackFrameTracker()
        val width = 64
        val height = 64
        val darkWithSpinner = ByteArray(width * height * 3)
        // Sampled cell (gx=0, gy=0) for 64x64 with gridSize=16 is (x=2, y=2)
        val idx = (2 * width + 2) * 3
        darkWithSpinner[idx] = 200.toByte()
        darkWithSpinner[idx + 1] = 200.toByte()
        darkWithSpinner[idx + 2] = 200.toByte()

        assertFalse(tracker.observeBgrFrame(darkWithSpinner, width, height))
        assertEquals(0, tracker.consecutiveBlackFrames)
        assertFalse(tracker.blackFrameDetected)

        // Malformed / undersized buffers safely return false without throwing
        assertFalse(tracker.observeBgrFrame(ByteArray(10), width, height))
        assertFalse(tracker.observeBgrFrame(ByteArray(0), 0, 0))
        assertEquals(0, tracker.consecutiveBlackFrames)
    }

    @Test
    fun deviceHealthAndReleaseDisplayJsonContractsMatchExpectedSchema() {
        val full = AndroidDeviceHealthSnapshot(
            ok = true,
            screenOn = true,
            keyguardLocked = false,
            batteryPercent = 85,
            isCharging = true,
            temperatureC = 38.5,
            transportKind = "virtual_shizuku",
            displayId = 79,
            gameProcessAlive = true,
            captureHealthState = normalizeCaptureHealthState(CaptureHealthState.HEALTHY_ACTIVE.name),
            virtualInputFaulted = false,
            blackFrameDetected = false,
            consecutiveBlackFrames = 0,
        )
        val parsed = Json.parseToJsonElement(full.toJsonString()).jsonObject
        assertTrue(parsed["ok"]!!.jsonPrimitive.boolean)
        assertTrue(parsed["screenOn"]!!.jsonPrimitive.boolean)
        assertFalse(parsed["keyguardLocked"]!!.jsonPrimitive.boolean)
        assertEquals(85, parsed["batteryPercent"]!!.jsonPrimitive.int)
        assertTrue(parsed["isCharging"]!!.jsonPrimitive.boolean)
        assertEquals(38.5, parsed["temperatureC"]!!.jsonPrimitive.double, 0.001)
        assertEquals("virtual_shizuku", parsed["transportKind"]!!.jsonPrimitive.content)
        assertEquals(79, parsed["displayId"]!!.jsonPrimitive.int)
        assertTrue(parsed["gameProcessAlive"]!!.jsonPrimitive.boolean)
        assertEquals("active", parsed["captureHealthState"]!!.jsonPrimitive.content)
        assertFalse(parsed["virtualInputFaulted"]!!.jsonPrimitive.boolean)
        assertFalse(parsed["blackFrameDetected"]!!.jsonPrimitive.boolean)
        assertEquals(0, parsed["consecutiveBlackFrames"]!!.jsonPrimitive.int)

        val unknown = AndroidDeviceHealthSnapshot()
        val unknownParsed = Json.parseToJsonElement(unknown.toJsonString()).jsonObject
        assertTrue(unknownParsed["ok"]!!.jsonPrimitive.boolean)
        assertEquals(JsonNull, unknownParsed["screenOn"])
        assertEquals(JsonNull, unknownParsed["keyguardLocked"])
        assertEquals(JsonNull, unknownParsed["batteryPercent"])
        assertEquals(JsonNull, unknownParsed["displayId"])
        assertNull(normalizeCaptureHealthState(""))

        val release = AndroidReleaseDisplayResult(
            ok = true,
            released = true,
            previousDisplayId = 79,
            message = "Virtual display released",
        )
        val releaseParsed = Json.parseToJsonElement(release.toJsonString()).jsonObject
        assertTrue(releaseParsed["ok"]!!.jsonPrimitive.boolean)
        assertTrue(releaseParsed["released"]!!.jsonPrimitive.boolean)
        assertEquals(79, releaseParsed["previousDisplayId"]!!.jsonPrimitive.int)
        assertEquals("Virtual display released", releaseParsed["message"]!!.jsonPrimitive.content)
    }
}
