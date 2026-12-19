package io.github.heptagon196.fgaa

/** Separated health classification for service death, stall, game exit, and valid static screen. */
enum class CaptureHealthState {
    DISCONNECTED,
    WAITING_FIRST_FRAME,
    HEALTHY_ACTIVE,
    STATIC_SCREEN_VALID,
    STALE_NO_FRAMES,
    PERMISSION_DISCONNECTED,
    GAME_EXITED,
}

/** Recovery guidance exposed to the UI so users know the exact next action. */
enum class CaptureRecoveryAction {
    NONE,
    REGRANT_PERMISSION,
    RECONNECT_SERVICE,
    RELAUNCH_GAME,
    REBUILD_CAPTURE,
}

/** Input snapshot for evaluating capture health at a point in time. */
data class CaptureHealthInput(
    val sessionGeneration: Long,
    val permissionAlive: Boolean,
    val serviceAlive: Boolean,
    val gameExited: Boolean = false,
    val gameExitReason: String = "",
    val awaitingFreshFrame: Boolean = false,
    val sessionStartedAtMs: Long = 0L,
    val lastFrameSequence: Long = 0L,
    val lastFrameAtMs: Long = 0L,
    val lastFrameWallMs: Long = 0L,
    val liveProbeHealthy: Boolean = true,
    val consecutiveReadFailures: Int = 0,
    val permissionError: String = "",
)

/** Diagnostic report used by both runtime input gating and UI status reporting. */
data class CaptureHealthReport(
    val state: CaptureHealthState,
    val recoveryAction: CaptureRecoveryAction,
    val sessionGeneration: Long,
    val lastFrameSequence: Long,
    val lastFrameAtMs: Long,
    val lastFrameWallMs: Long,
    val frameAgeMs: Long,
    val isFrameUsableForInput: Boolean,
    val reason: String,
)

/**
 * Pure health evaluator and generation fence:
 * - Separates permission disconnect, stale/no new frames, game exit, and valid static screen.
 * - Uses frame timestamp + session generation to determine whether a frame can drive input.
 * - Prevents stale frames or delayed callbacks from old generations from stopping or hijacking
 *   a newer session or task.
 */
class CaptureHealthTracker(
    private val firstFrameTimeoutMs: Long = 5000L,
    private val staticScreenThresholdMs: Long = 5000L,
) {
    @Volatile var currentGeneration: Long = 0L
        private set
    @Volatile var currentEpoch: Int = 0
        private set

    fun activateSession(epoch: Int, generation: Long) {
        currentEpoch = epoch
        currentGeneration = generation
    }

    /** Returns true ONLY if an asynchronous callback still belongs to the active session. */
    fun isCallbackCurrent(callbackEpoch: Int, callbackGeneration: Long? = null): Boolean {
        if (callbackEpoch != currentEpoch) return false
        if (callbackGeneration != null && callbackGeneration != currentGeneration) return false
        return true
    }

    /** Returns true ONLY if a frame's session generation matches and the report permits input. */
    fun canFrameDriveInput(frameGeneration: Long, report: CaptureHealthReport): Boolean {
        if (frameGeneration <= 0L || frameGeneration != currentGeneration) return false
        if (report.sessionGeneration != currentGeneration) return false
        return report.isFrameUsableForInput
    }

    fun evaluate(nowMs: Long, input: CaptureHealthInput): CaptureHealthReport {
        val frameAge = if (input.lastFrameAtMs > 0L && nowMs >= input.lastFrameAtMs) {
            nowMs - input.lastFrameAtMs
        } else {
            -1L
        }

        if (!input.permissionAlive) {
            return CaptureHealthReport(
                state = CaptureHealthState.PERMISSION_DISCONNECTED,
                recoveryAction = CaptureRecoveryAction.REGRANT_PERMISSION,
                sessionGeneration = input.sessionGeneration,
                lastFrameSequence = input.lastFrameSequence,
                lastFrameAtMs = input.lastFrameAtMs,
                lastFrameWallMs = input.lastFrameWallMs,
                frameAgeMs = frameAge,
                isFrameUsableForInput = false,
                reason = input.permissionError.ifBlank { "Capture or Shizuku permission is no longer available" },
            )
        }

        if (!input.serviceAlive) {
            return CaptureHealthReport(
                state = CaptureHealthState.DISCONNECTED,
                recoveryAction = CaptureRecoveryAction.RECONNECT_SERVICE,
                sessionGeneration = input.sessionGeneration,
                lastFrameSequence = input.lastFrameSequence,
                lastFrameAtMs = input.lastFrameAtMs,
                lastFrameWallMs = input.lastFrameWallMs,
                frameAgeMs = frameAge,
                isFrameUsableForInput = false,
                reason = input.permissionError.ifBlank { "Virtual service disconnected; reconnect before continuing" },
            )
        }

        if (input.gameExited) {
            return CaptureHealthReport(
                state = CaptureHealthState.GAME_EXITED,
                recoveryAction = CaptureRecoveryAction.RELAUNCH_GAME,
                sessionGeneration = input.sessionGeneration,
                lastFrameSequence = input.lastFrameSequence,
                lastFrameAtMs = input.lastFrameAtMs,
                lastFrameWallMs = input.lastFrameWallMs,
                frameAgeMs = frameAge,
                isFrameUsableForInput = false,
                reason = input.gameExitReason.ifBlank { "Game exited or disappeared from the independent display; reconnect to launch it again" },
            )
        }

        if (input.sessionGeneration != currentGeneration || input.sessionGeneration <= 0L) {
            return CaptureHealthReport(
                state = CaptureHealthState.STALE_NO_FRAMES,
                recoveryAction = CaptureRecoveryAction.REBUILD_CAPTURE,
                sessionGeneration = input.sessionGeneration,
                lastFrameSequence = input.lastFrameSequence,
                lastFrameAtMs = input.lastFrameAtMs,
                lastFrameWallMs = input.lastFrameWallMs,
                frameAgeMs = frameAge,
                isFrameUsableForInput = false,
                reason = "Frame belongs to an expired capture session",
            )
        }

        if (input.awaitingFreshFrame || input.lastFrameSequence <= 0L || input.lastFrameAtMs <= 0L) {
            val waitedMs = if (input.sessionStartedAtMs > 0L && nowMs >= input.sessionStartedAtMs) {
                nowMs - input.sessionStartedAtMs
            } else {
                0L
            }
            return if (waitedMs >= firstFrameTimeoutMs) {
                CaptureHealthReport(
                    state = CaptureHealthState.STALE_NO_FRAMES,
                    recoveryAction = CaptureRecoveryAction.REBUILD_CAPTURE,
                    sessionGeneration = input.sessionGeneration,
                    lastFrameSequence = input.lastFrameSequence,
                    lastFrameAtMs = input.lastFrameAtMs,
                    lastFrameWallMs = input.lastFrameWallMs,
                    frameAgeMs = frameAge,
                    isFrameUsableForInput = false,
                    reason = "No new capture frames received after ${waitedMs}ms",
                )
            } else {
                CaptureHealthReport(
                    state = CaptureHealthState.WAITING_FIRST_FRAME,
                    recoveryAction = CaptureRecoveryAction.NONE,
                    sessionGeneration = input.sessionGeneration,
                    lastFrameSequence = input.lastFrameSequence,
                    lastFrameAtMs = input.lastFrameAtMs,
                    lastFrameWallMs = input.lastFrameWallMs,
                    frameAgeMs = frameAge,
                    isFrameUsableForInput = false,
                    reason = "Waiting for fresh capture frame",
                )
            }
        }

        if (!input.liveProbeHealthy || input.consecutiveReadFailures > 0) {
            return CaptureHealthReport(
                state = CaptureHealthState.STALE_NO_FRAMES,
                recoveryAction = CaptureRecoveryAction.REBUILD_CAPTURE,
                sessionGeneration = input.sessionGeneration,
                lastFrameSequence = input.lastFrameSequence,
                lastFrameAtMs = input.lastFrameAtMs,
                lastFrameWallMs = input.lastFrameWallMs,
                frameAgeMs = frameAge,
                isFrameUsableForInput = false,
                reason = "Capture stream stalled or failed live frame read (${input.consecutiveReadFailures} failures)",
            )
        }

        // Android does not emit new ImageReader frames when the screen is static.
        // Because permission, service, game task, session generation, and live probe are all healthy,
        // an older frame timestamp is a valid static screen rather than a stall.
        if (frameAge >= staticScreenThresholdMs) {
            return CaptureHealthReport(
                state = CaptureHealthState.STATIC_SCREEN_VALID,
                recoveryAction = CaptureRecoveryAction.NONE,
                sessionGeneration = input.sessionGeneration,
                lastFrameSequence = input.lastFrameSequence,
                lastFrameAtMs = input.lastFrameAtMs,
                lastFrameWallMs = input.lastFrameWallMs,
                frameAgeMs = frameAge,
                isFrameUsableForInput = true,
                reason = "",
            )
        }

        return CaptureHealthReport(
            state = CaptureHealthState.HEALTHY_ACTIVE,
            recoveryAction = CaptureRecoveryAction.NONE,
            sessionGeneration = input.sessionGeneration,
            lastFrameSequence = input.lastFrameSequence,
            lastFrameAtMs = input.lastFrameAtMs,
            lastFrameWallMs = input.lastFrameWallMs,
            frameAgeMs = frameAge,
            isFrameUsableForInput = true,
            reason = "",
        )
    }
}
