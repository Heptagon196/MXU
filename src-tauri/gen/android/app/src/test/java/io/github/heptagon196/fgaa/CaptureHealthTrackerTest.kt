package io.github.heptagon196.fgaa

import org.junit.Assert.*
import org.junit.Test

class CaptureHealthTrackerTest {
    @Test
    fun separatesPermissionDisconnectStaleFramesGameExitAndValidStaticScreen() {
        val tracker = CaptureHealthTracker(firstFrameTimeoutMs = 5000L, staticScreenThresholdMs = 5000L)
        tracker.activateSession(epoch = 2, generation = 7L)

        // 1. Permission disconnect
        val permLost = tracker.evaluate(
            nowMs = 10_000L,
            input = CaptureHealthInput(
                sessionGeneration = 7L,
                permissionAlive = false,
                serviceAlive = true,
                lastFrameSequence = 5L,
                lastFrameAtMs = 9_500L,
            ),
        )
        assertEquals(CaptureHealthState.PERMISSION_DISCONNECTED, permLost.state)
        assertEquals(CaptureRecoveryAction.REGRANT_PERMISSION, permLost.recoveryAction)
        assertFalse(permLost.isFrameUsableForInput)

        // 2. Game exit
        val gameExit = tracker.evaluate(
            nowMs = 10_000L,
            input = CaptureHealthInput(
                sessionGeneration = 7L,
                permissionAlive = true,
                serviceAlive = true,
                gameExited = true,
                gameExitReason = "Game exited or disappeared from the independent display",
                lastFrameSequence = 5L,
                lastFrameAtMs = 9_500L,
            ),
        )
        assertEquals(CaptureHealthState.GAME_EXITED, gameExit.state)
        assertEquals(CaptureRecoveryAction.RELAUNCH_GAME, gameExit.recoveryAction)
        assertFalse(gameExit.isFrameUsableForInput)

        // 3. Stale / no new frames (first-frame timeout OR failed live probe)
        val noFirstFrame = tracker.evaluate(
            nowMs = 10_000L,
            input = CaptureHealthInput(
                sessionGeneration = 7L,
                permissionAlive = true,
                serviceAlive = true,
                awaitingFreshFrame = true,
                sessionStartedAtMs = 4_000L,
                lastFrameSequence = 0L,
                lastFrameAtMs = 0L,
            ),
        )
        assertEquals(CaptureHealthState.STALE_NO_FRAMES, noFirstFrame.state)
        assertEquals(CaptureRecoveryAction.REBUILD_CAPTURE, noFirstFrame.recoveryAction)
        assertFalse(noFirstFrame.isFrameUsableForInput)

        val readFailed = tracker.evaluate(
            nowMs = 10_000L,
            input = CaptureHealthInput(
                sessionGeneration = 7L,
                permissionAlive = true,
                serviceAlive = true,
                lastFrameSequence = 5L,
                lastFrameAtMs = 9_000L,
                liveProbeHealthy = false,
                consecutiveReadFailures = 1,
            ),
        )
        assertEquals(CaptureHealthState.STALE_NO_FRAMES, readFailed.state)
        assertFalse(readFailed.isFrameUsableForInput)

        // 4. Valid static screen (60s unchanged frame while permission, service, game, and live probe are healthy)
        val staticScreen = tracker.evaluate(
            nowMs = 70_000L,
            input = CaptureHealthInput(
                sessionGeneration = 7L,
                permissionAlive = true,
                serviceAlive = true,
                gameExited = false,
                lastFrameSequence = 5L,
                lastFrameAtMs = 10_000L,
                lastFrameWallMs = 1_700_000_000_000L,
                liveProbeHealthy = true,
            ),
        )
        assertEquals(CaptureHealthState.STATIC_SCREEN_VALID, staticScreen.state)
        assertEquals(CaptureRecoveryAction.NONE, staticScreen.recoveryAction)
        assertEquals(60_000L, staticScreen.frameAgeMs)
        assertTrue(staticScreen.isFrameUsableForInput)
        assertTrue(tracker.canFrameDriveInput(7L, staticScreen))

        // 5. Healthy active frames
        val active = tracker.evaluate(
            nowMs = 10_500L,
            input = CaptureHealthInput(
                sessionGeneration = 7L,
                permissionAlive = true,
                serviceAlive = true,
                lastFrameSequence = 6L,
                lastFrameAtMs = 10_200L,
                liveProbeHealthy = true,
            ),
        )
        assertEquals(CaptureHealthState.HEALTHY_ACTIVE, active.state)
        assertEquals(300L, active.frameAgeMs)
        assertTrue(active.isFrameUsableForInput)
    }

    @Test
    fun staleFramesAndOldCallbacksCannotDriveInputOrHijackNewerSession() {
        val tracker = CaptureHealthTracker()
        tracker.activateSession(epoch = 1, generation = 1L)
        assertTrue(tracker.isCallbackCurrent(callbackEpoch = 1, callbackGeneration = 1L))

        // Reconnect bumps epoch and generation
        tracker.activateSession(epoch = 2, generation = 2L)

        // Delayed disconnect/failure callback from old epoch or old generation is ignored
        assertFalse(tracker.isCallbackCurrent(callbackEpoch = 1, callbackGeneration = 1L))
        assertFalse(tracker.isCallbackCurrent(callbackEpoch = 2, callbackGeneration = 1L))
        assertFalse(tracker.isCallbackCurrent(callbackEpoch = 1))
        assertTrue(tracker.isCallbackCurrent(callbackEpoch = 2, callbackGeneration = 2L))

        // Stale frame from generation 1 cannot drive input even if current session is healthy
        val healthyCurrent = tracker.evaluate(
            nowMs = 5_000L,
            input = CaptureHealthInput(
                sessionGeneration = 2L,
                permissionAlive = true,
                serviceAlive = true,
                lastFrameSequence = 10L,
                lastFrameAtMs = 4_900L,
            ),
        )
        assertTrue(tracker.canFrameDriveInput(2L, healthyCurrent))
        assertFalse(tracker.canFrameDriveInput(1L, healthyCurrent))

        // Evaluating a stale generation report directly marks it unusable
        val staleGenReport = tracker.evaluate(
            nowMs = 5_000L,
            input = CaptureHealthInput(
                sessionGeneration = 1L,
                permissionAlive = true,
                serviceAlive = true,
                lastFrameSequence = 9L,
                lastFrameAtMs = 4_900L,
            ),
        )
        assertEquals(CaptureHealthState.STALE_NO_FRAMES, staleGenReport.state)
        assertFalse(staleGenReport.isFrameUsableForInput)
        assertFalse(tracker.canFrameDriveInput(1L, staleGenReport))
    }

    @Test
    fun rebuildResettingSessionStartTimeReportsWaitingFirstFrameNotImmediateStale() {
        val tracker = CaptureHealthTracker(firstFrameTimeoutMs = 5000L)
        tracker.activateSession(epoch = 1, generation = 3L)

        // Display has been alive for 60s, then rotates at t = 60_000ms -> sessionStartedAtMs resets to 60_000ms.
        val rightAfterRebuild = tracker.evaluate(
            nowMs = 60_200L,
            input = CaptureHealthInput(
                sessionGeneration = 3L,
                permissionAlive = true,
                serviceAlive = true,
                awaitingFreshFrame = true,
                sessionStartedAtMs = 60_000L,
                lastFrameSequence = 42L,
                lastFrameAtMs = 0L,
            ),
        )
        assertEquals(CaptureHealthState.WAITING_FIRST_FRAME, rightAfterRebuild.state)
        assertEquals(CaptureRecoveryAction.NONE, rightAfterRebuild.recoveryAction)
        assertFalse(rightAfterRebuild.isFrameUsableForInput)

        // If still no post-rebuild frame after timeout -> transitions to STALE_NO_FRAMES.
        val timedOutAfterRebuild = tracker.evaluate(
            nowMs = 65_100L,
            input = CaptureHealthInput(
                sessionGeneration = 3L,
                permissionAlive = true,
                serviceAlive = true,
                awaitingFreshFrame = true,
                sessionStartedAtMs = 60_000L,
                lastFrameSequence = 42L,
                lastFrameAtMs = 0L,
            ),
        )
        assertEquals(CaptureHealthState.STALE_NO_FRAMES, timedOutAfterRebuild.state)
        assertEquals(CaptureRecoveryAction.REBUILD_CAPTURE, timedOutAfterRebuild.recoveryAction)
    }
}
