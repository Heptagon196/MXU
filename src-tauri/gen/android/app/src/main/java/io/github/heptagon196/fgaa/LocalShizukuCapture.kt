package io.github.heptagon196.fgaa

import android.content.Context
import android.os.Build
import android.os.SystemClock
import android.provider.Settings
import app.tauri.plugin.JSObject
import java.util.concurrent.TimeUnit
import java.util.concurrent.locks.ReentrantLock
import kotlin.concurrent.withLock
import org.json.JSONObject

/** Foreground app & lockscreen guard state for LOCAL_SHIZUKU default-display automation. */
enum class ForegroundAppGuardState {
    DISABLED,
    MATCHED,
    PAUSED_FOREIGN_APP,
    PAUSED_LOCKED,
}

/**
 * Pure JVM-testable foreground-app & lockscreen safety guard for default-display Shizuku mode.
 * - Lockscreen / screen-off ALWAYS returns [ForegroundAppGuardState.PAUSED_LOCKED].
 * - When enabled and a task is running, blocks input and pauses if foreground app is neither
 *   the target game, FGAA itself, nor a whitelisted Android system UI / permission / IME overlay.
 */
internal class ForegroundAppGuard(
    private val ownerPackage: String,
    private val knownGamePackages: Set<String> = OverlayVisibilityPolicy.KNOWN_FGO_PACKAGES,
    private val systemWhitelist: Set<String> = DEFAULT_SYSTEM_WHITELIST,
) {
    @Volatile var enabled: Boolean = true
    @Volatile var targetPackage: String = ""

    fun configure(enabled: Boolean, targetPackage: String) {
        this.enabled = enabled
        this.targetPackage = targetPackage.trim()
    }

    fun evaluate(
        screenInteractive: Boolean,
        screenLocked: Boolean,
        foregroundPackage: String?,
        taskRunning: Boolean,
    ): ForegroundAppGuardState {
        if (!screenInteractive || screenLocked) {
            return ForegroundAppGuardState.PAUSED_LOCKED
        }
        if (!enabled) {
            return ForegroundAppGuardState.DISABLED
        }
        if (!taskRunning) {
            return ForegroundAppGuardState.MATCHED
        }
        val pkg = foregroundPackage?.trim().orEmpty()
        if (pkg.isEmpty()) {
            return ForegroundAppGuardState.MATCHED
        }
        if (pkg == ownerPackage || pkg in systemWhitelist) {
            return ForegroundAppGuardState.MATCHED
        }
        val target = targetPackage
        if (target.isNotEmpty()) {
            return if (pkg == target) ForegroundAppGuardState.MATCHED else ForegroundAppGuardState.PAUSED_FOREIGN_APP
        }
        return if (pkg in knownGamePackages) {
            ForegroundAppGuardState.MATCHED
        } else {
            ForegroundAppGuardState.PAUSED_FOREIGN_APP
        }
    }

    companion object {
        val DEFAULT_SYSTEM_WHITELIST: Set<String> = setOf(
            "android",
            "com.android.systemui",
            "com.android.permissioncontroller",
            "com.google.android.permissioncontroller",
            "com.android.packageinstaller",
            "com.google.android.packageinstaller",
            "com.android.inputmethod.latin",
            "com.google.android.inputmethod.latin",
        )
    }
}

/**
 * Returns true when a frame-transfer failure from [LocalShizukuService] is a transient artifact
 * of an in-flight display rotation / geometry rebuild (rather than Binder death, permission loss,
 * or explicit session shutdown) and the session should recover instead of tearing down.
 */
internal fun isRecoverableRotationFrameError(message: String?): Boolean {
    val text = message?.trim().orEmpty()
    if (text.isEmpty()) return false
    return text.contains("geometry changed", ignoreCase = true) ||
        text.contains("orientation changed", ignoreCase = true) ||
        text.contains("dimensions changed", ignoreCase = true) ||
        text.contains("has no frame yet", ignoreCase = true)
}

/**
 * Pure JVM-testable adaptive pump cadence tracker for [LocalShizukuCapture].
 * Separates local preview bumps (`latestFrame` / `prepareForOverlayLaunch`) from external Rust
 * live-screenshot subscriptions (`bumpPreviewWindow`), so unsubscribing from `实时截图 • LIVE`
 * (`durationMs <= 0`) returns to lightweight 500ms idle polling immediately without cancelling
 * an in-flight local overlay refresh.
 */
internal class LocalShizukuPreviewCadence {
    @Volatile private var localPreviewUntilMonoMs = 0L
    @Volatile private var externalPreviewUntilMonoMs = 0L

    /** Extends local preview window. Returns true when transitioning from idle to preview-active. */
    @Synchronized
    fun bumpLocal(nowMonoMs: Long, durationMs: Long = DEFAULT_PREVIEW_WINDOW_MS): Boolean {
        val clamped = durationMs.coerceIn(MIN_PREVIEW_WINDOW_MS, MAX_PREVIEW_WINDOW_MS)
        val wasActive = isPreviewActiveLocked(nowMonoMs)
        val nextDeadline = nowMonoMs + clamped
        if (nextDeadline > localPreviewUntilMonoMs) {
            localPreviewUntilMonoMs = nextDeadline
        }
        return !wasActive
    }

    /**
     * Updates the external (Rust `screenshot_service` / `maa_core`) live-preview window.
     * - `durationMs > 0`: extends deadline (clamped to [MIN_PREVIEW_WINDOW_MS..MAX_PREVIEW_WINDOW_MS])
     *   and returns true when transitioning from idle to preview-active so the pump wakes immediately.
     * - `durationMs <= 0`: clears external preview immediately so idle cadence resumes without delay.
     */
    @Synchronized
    fun setExternalWindow(nowMonoMs: Long, durationMs: Long): Boolean {
        if (durationMs <= 0L) {
            externalPreviewUntilMonoMs = 0L
            return false
        }
        val clamped = durationMs.coerceIn(MIN_PREVIEW_WINDOW_MS, MAX_PREVIEW_WINDOW_MS)
        val wasActive = isPreviewActiveLocked(nowMonoMs)
        val nextDeadline = nowMonoMs + clamped
        if (nextDeadline > externalPreviewUntilMonoMs) {
            externalPreviewUntilMonoMs = nextDeadline
        }
        return !wasActive
    }

    @Synchronized
    fun isPreviewActive(nowMonoMs: Long): Boolean = isPreviewActiveLocked(nowMonoMs)

    @Synchronized
    fun isHighCadence(
        taskRunning: Boolean,
        detecting: Boolean,
        nowMonoMs: Long,
    ): Boolean = taskRunning || detecting || isPreviewActiveLocked(nowMonoMs)

    @Synchronized
    fun pollIntervalMs(
        taskRunning: Boolean,
        detecting: Boolean,
        nowMonoMs: Long,
    ): Long = if (isHighCadence(taskRunning, detecting, nowMonoMs)) {
        ACTIVE_POLL_INTERVAL_MS
    } else {
        IDLE_POLL_INTERVAL_MS
    }

    @Synchronized
    fun reset() {
        localPreviewUntilMonoMs = 0L
        externalPreviewUntilMonoMs = 0L
    }

    private fun isPreviewActiveLocked(nowMonoMs: Long): Boolean =
        nowMonoMs < localPreviewUntilMonoMs || nowMonoMs < externalPreviewUntilMonoMs

    companion object {
        const val ACTIVE_POLL_INTERVAL_MS = 100L
        const val IDLE_POLL_INTERVAL_MS = 500L
        const val DEFAULT_PREVIEW_WINDOW_MS = 5_000L
        const val MIN_PREVIEW_WINDOW_MS = 1_000L
        const val MAX_PREVIEW_WINDOW_MS = 15_000L
    }
}

/**
 * Exclusive default-display Shizuku capture/input producer feeding [NativeFrameBridge].
 * - Zero MediaProjection consent dialogs, zero AccessibilityService dependency.
 * - Survives portrait -> landscape rotations by rebuilding geometry & session cleanly while
 *   strictly canceling held touches and stopping any mid-flight task.
 * - Adaptive polling: 100ms while a task/detection/preview is active; lightweight 500ms status
 *   heartbeat (0 frame-pipe work) when idle across all tiers.
 * - Enforces anti-self-tap barrier via [RunControlsCoordinator] before injecting display-0 touches.
 */
object LocalShizukuCapture {
    private data class Producer(
        @Volatile var key: ControllerSessionKey,
        val generation: Long,
        val serviceToken: Int,
        @Volatile var tier: LocalShizukuCaptureTier,
        val startedAtMs: Long,
    )

    private val lock = Any()
    private val inputLock = Any()
    private val pumpWakeLock = ReentrantLock()
    private val pumpWakeCondition = pumpWakeLock.newCondition()
    private var pumpWakeEpoch = 0L

    @Volatile private var appContext: Context? = null
    @Volatile private var producer: Producer? = null
    private var revision = 0L
    private var serviceTokenCounter = 0
    @Volatile private var starting = false
    private var drainingCount = 0

    @Volatile private var latestFrameSnapshot: LocalCaptureService.Frame? = null
    @Volatile private var lastPublishedSequence = 0L
    @Volatile private var lastFrameAtMs = 0L
    @Volatile private var lastFrameWallMs = 0L
    @Volatile private var lastError = ""
    @Volatile private var screenInteractive = true
    @Volatile private var screenLocked = false
    @Volatile private var foregroundPkg = ""
    @Volatile private var guardState = ForegroundAppGuardState.DISABLED
    private val previewCadence = LocalShizukuPreviewCadence()
    private var overlayForegroundInitialized = false
    private var lastOverlayForegroundPkg = ""
    private var lastOverlayInteractive = true
    private var lastOverlayLocked = false
    private var lastOverlayTargetPkg = ""

    private val geometryGuard = CaptureGeometryGuard()
    private val healthTracker = CaptureHealthTracker()
    private var foregroundGuard = ForegroundAppGuard(ownerPackage = "io.github.heptagon196.fgaa")

    init {
        LocalShizukuSession.setDisconnectListener { reason ->
            synchronized(lock) {
                if (producer != null || starting) {
                    lastError = reason
                    stopLocked(fault = true, disconnectSession = false)
                }
            }
        }
    }

    fun active(): Boolean = producer != null

    fun isStarting(): Boolean = starting

    fun isDraining(): Boolean = synchronized(lock) { drainingCount > 0 }

    fun currentSession(): Int = producer?.key?.captureSession ?: -1

    fun activeTier(): LocalShizukuCaptureTier = producer?.tier ?: LocalShizukuCaptureTier.NONE

    fun foregroundAppGuardState(): ForegroundAppGuardState = guardState

    fun isInputReady(session: Int): Boolean = synchronized(lock) {
        val current = producer ?: return@synchronized false
        current.key.captureSession == session &&
            !geometryGuard.awaitingFreshFrame &&
            screenInteractive &&
            !screenLocked &&
            guardState != ForegroundAppGuardState.PAUSED_LOCKED &&
            guardState != ForegroundAppGuardState.PAUSED_FOREIGN_APP
    }

    private fun wakePump() {
        pumpWakeLock.withLock {
            pumpWakeEpoch++
            pumpWakeCondition.signalAll()
        }
    }

    /** Wakes the idle frame pump immediately when a task starts while LOCAL_SHIZUKU is active. */
    fun wakePumpIfActive() {
        if (producer != null) {
            wakePump()
        }
    }

    /**
     * Called from Rust (`screenshot_service` / `maa_core` via [NativeFgaBridge.bumpLocalShizukuPreview])
     * whenever the live screenshot modal subscribes, ticks, or refreshes in idle state.
     * - `durationMs > 0`: keeps the adaptive pump at 100ms cadence and wakes it immediately from idle sleep.
     * - `durationMs <= 0`: ends external preview immediately so idle 500ms heartbeat resumes with 0 frame IPC.
     */
    fun bumpPreviewWindow(durationMs: Long) {
        if (producer == null) return
        val shouldWake = previewCadence.setExternalWindow(SystemClock.elapsedRealtime(), durationMs)
        if (shouldWake) {
            wakePump()
        }
    }

    fun latestFrame(): LocalCaptureService.Frame {
        if (previewCadence.bumpLocal(SystemClock.elapsedRealtime())) {
            wakePump()
        }
        return latestFrameSnapshot ?: error("No local Shizuku frame available")
    }

    /**
     * Called on the overlay launcher worker thread before starting a preset or current-page detection.
     * Ensures any portrait -> landscape rotation is reflected in a freshly published frame and wakes
     * the adaptive pump to active cadence.
     */
    fun prepareForOverlayLaunch() {
        if (previewCadence.bumpLocal(SystemClock.elapsedRealtime())) {
            wakePump()
        }
        val current = producer ?: return
        runCatching {
            val snap = LocalShizukuSession.status()
            val obsW = snap.optInt("width", current.key.width)
            val obsH = snap.optInt("height", current.key.height)
            val obsRot = snap.optInt("rotation", current.key.orientation)
            val frame = fetchFrameWithRotationRetry(current.generation)
            synchronized(lock) {
                if (producer !== current) return@synchronized
                if (frame.width != current.key.width ||
                    frame.height != current.key.height ||
                    obsRot != current.key.orientation ||
                    obsW != current.key.width ||
                    obsH != current.key.height
                ) {
                    handleRotationLocked(current, frame, obsRot)
                } else {
                    publishFrameLocked(current, frame, snap)
                }
            }
        }.onFailure {
            android.util.Log.w("FGAA", "Overlay launch frame refresh failed", it)
        }
    }

    fun start(
        context: Context,
        preferredTier: Int = 0,
        foregroundAppGuardEnabled: Boolean = true,
        targetPackage: String = "",
    ): JSObject {
        val ctx = context.applicationContext
        appContext = ctx
        val token = synchronized(lock) {
            check(LocalCaptureService.instance == null && !LocalCaptureService.requested) {
                "Stop MediaProjection screen capture before starting Local Shizuku"
            }
            check(!VirtualNativeCapture.active() && !VirtualNativeCapture.isDraining()) {
                "Stop independent virtual display capture before starting Local Shizuku"
            }
            check(!NativeFgaBridge.isRunning()) {
                "Stop the running automation task before starting Local Shizuku"
            }
            check(producer == null && !starting && drainingCount == 0) {
                "Stop the current Local Shizuku session before starting another"
            }
            starting = true
            lastError = ""
            foregroundGuard = ForegroundAppGuard(ownerPackage = ctx.packageName).apply {
                configure(enabled = foregroundAppGuardEnabled, targetPackage = targetPackage)
            }
            guardState = if (foregroundAppGuardEnabled) ForegroundAppGuardState.MATCHED else ForegroundAppGuardState.DISABLED
            overlayForegroundInitialized = false
            lastOverlayForegroundPkg = ""
            lastOverlayInteractive = true
            lastOverlayLocked = false
            lastOverlayTargetPkg = ""
            ++revision
        }

        RunControlsCoordinator.resetForegroundState()
        val serviceToken = synchronized(lock) { ++serviceTokenCounter }
        try {
            LocalShizukuSessionService.start(ctx, serviceToken)
            LocalShizukuSession.connectAndWait(ctx)
            val startedStatus = LocalShizukuSession.startCapture(preferredTier)
            val generation = startedStatus.getLong("generation")
            val firstFrame = fetchFrameWithRotationRetry(generation)
            val freshStatus = LocalShizukuSession.status()
            val rotation = freshStatus.optInt("rotation", startedStatus.optInt("rotation", 0))
            val tier = runCatching {
                LocalShizukuCaptureTier.valueOf(freshStatus.optString("tier", startedStatus.optString("tier", "NONE")))
            }.getOrDefault(LocalShizukuCaptureTier.NONE)

            val owner = synchronized(lock) {
                check(token == revision && starting) { "Local Shizuku start cancelled" }
                val session = NativeFrameBridge.begin(0)
                check(session >= 0) { "Stop the current capture before starting another" }
                CaptureOwnerTracker.recordOwner(CaptureBackendKind.LOCAL_SHIZUKU, session, 0)
                try {
                    check(NativeFrameBridge.publish(session, firstFrame.width, firstFrame.height, firstFrame.bgr)) {
                        "Unable to publish local Shizuku frame"
                    }
                    val key = ControllerSessionKey(session, 0, firstFrame.width, firstFrame.height, rotation)
                    val epoch = geometryGuard.startSession(key)
                    healthTracker.activateSession(session, epoch)
                    val nowMono = SystemClock.elapsedRealtime()
                    val nowWall = System.currentTimeMillis()
                    geometryGuard.onFrameCaptured(key, epoch, firstFrame.sequence, nowMono)
                    lastPublishedSequence = firstFrame.sequence
                    lastFrameAtMs = nowMono
                    lastFrameWallMs = nowWall
                    latestFrameSnapshot = LocalCaptureService.Frame(
                        width = firstFrame.width,
                        height = firstFrame.height,
                        bgr = firstFrame.bgr,
                        timestamp = nowMono,
                        wallTimestamp = nowWall,
                        orientation = rotation,
                        geometryEpoch = epoch,
                        session = session,
                    )
                    updateGuardFromSnapshotLocked(freshStatus)
                    TapRuntimeTelemetry.collector.onFrameObserved(displayId = 0, frameChanged = true, nowMs = nowMono)
                    Producer(key, generation, serviceToken, tier, nowMono).also {
                        producer = it
                        starting = false
                    }
                } catch (failure: Exception) {
                    CaptureOwnerTracker.markDraining(CaptureBackendKind.LOCAL_SHIZUKU, session, 0)
                    NativeFrameBridge.clear(session)
                    geometryGuard.stop()
                    throw failure
                }
            }

            val overlayGranted = isOverlayPermissionGranted(ctx)
            RunControlsCoordinator.updateLocalShizukuOverlayState(active = true, overlayGranted = overlayGranted)
            RunControlsCoordinator.refresh()
            startFramePump(owner)
            return status(ctx)
        } catch (failure: Exception) {
            synchronized(lock) {
                if (token == revision) {
                    starting = false
                    lastError = failure.message ?: "Unable to start Local Shizuku"
                }
            }
            RunControlsCoordinator.updateLocalShizukuOverlayState(active = false, overlayGranted = isOverlayPermissionGranted(ctx))
            LocalShizukuSessionService.stop()
            runCatching { LocalShizukuSession.disconnect() }
            throw failure
        }
    }

    private fun fetchFrameWithRotationRetry(generation: Long): VirtualFrame {
        var lastFailure: Exception? = null
        repeat(3) { attempt ->
            try {
                return LocalShizukuSession.frame(generation)
            } catch (error: Exception) {
                if (attempt < 2 &&
                    isRecoverableRotationFrameError(error.message) &&
                    LocalShizukuSession.isConnected()
                ) {
                    android.util.Log.i(
                        "FGAA",
                        "LocalShizukuCapture frame interrupted by display rotation (${error.message}); retrying (${attempt + 1}/2)",
                    )
                    lastFailure = error
                    runCatching { Thread.sleep(150L) }
                } else {
                    throw error
                }
            }
        }
        throw lastFailure ?: IllegalStateException("Unable to acquire local Shizuku frame")
    }

    private fun startFramePump(owner: Producer) {
        Thread({
            try {
                while (producer === owner) {
                    val observedWakeEpoch = pumpWakeLock.withLock { pumpWakeEpoch }
                    val waitMs = previewCadence.pollIntervalMs(
                        taskRunning = NativeFgaBridge.isRunning(),
                        detecting = RunControlsCoordinator.isDetecting(),
                        nowMonoMs = SystemClock.elapsedRealtime(),
                    )
                    pumpWakeLock.withLock {
                        if (producer === owner && pumpWakeEpoch == observedWakeEpoch) {
                            runCatching { pumpWakeCondition.await(waitMs, TimeUnit.MILLISECONDS) }
                        }
                    }
                    if (producer !== owner) break

                    // Re-evaluate cadence AFTER waking so an immediate wake from bumpPreviewWindow()
                    // grabs and publishes a fresh frame on this exact iteration instead of waiting another cycle.
                    val highCadence = previewCadence.isHighCadence(
                        taskRunning = NativeFgaBridge.isRunning(),
                        detecting = RunControlsCoordinator.isDetecting(),
                        nowMonoMs = SystemClock.elapsedRealtime(),
                    )

                    val snapshot = LocalShizukuSession.status()
                    val obsW = snapshot.optInt("width", owner.key.width)
                    val obsH = snapshot.optInt("height", owner.key.height)
                    val obsRot = snapshot.optInt("rotation", owner.key.orientation)
                    val obsTier = runCatching {
                        LocalShizukuCaptureTier.valueOf(snapshot.optString("tier", owner.tier.name))
                    }.getOrDefault(owner.tier)
                    owner.tier = obsTier

                    val geometryChanged = obsW > 0 && obsH > 0 &&
                        (obsW != owner.key.width || obsH != owner.key.height || obsRot != owner.key.orientation)

                    if (geometryChanged) {
                        // Rotation / fold / split-screen: keep session alive, stop any running task,
                        // cancel touches, rebuild native session, and publish fresh post-rotation frame.
                        val freshFrame = runCatching { LocalShizukuSession.frame(owner.generation) }.getOrNull()
                        synchronized(lock) {
                            if (producer === owner) {
                                if (freshFrame != null) {
                                    handleRotationLocked(owner, freshFrame, obsRot)
                                } else {
                                    // Still waiting for fresh frame after rotation: stop task & clear old frame.
                                    invalidateSessionForRotationLocked(owner, obsW, obsH, obsRot)
                                }
                                updateGuardFromSnapshotLocked(snapshot)
                            }
                        }
                        continue
                    }

                    if (highCadence) {
                        val frameStartNs = System.nanoTime()
                        val frame = try {
                            LocalShizukuSession.frame(owner.generation)
                        } catch (error: Exception) {
                            val msg = error.message.orEmpty()
                            if (msg.contains("FLAG_SECURE", ignoreCase = true) || msg.contains("secure", ignoreCase = true)) {
                                synchronized(lock) {
                                    if (producer === owner) {
                                        lastError = msg
                                        latestFrameSnapshot = null
                                        updateGuardFromSnapshotLocked(snapshot)
                                    }
                                }
                                continue
                            }
                            if (isRecoverableRotationFrameError(msg) && LocalShizukuSession.isConnected()) {
                                android.util.Log.i(
                                    "FGAA",
                                    "LocalShizukuCapture frame interrupted by display rotation ($msg); recovering",
                                )
                                val freshSnap = runCatching { LocalShizukuSession.status() }.getOrNull()
                                if (freshSnap != null && freshSnap.optBoolean("active", false)) {
                                    val recW = freshSnap.optInt("width", owner.key.width)
                                    val recH = freshSnap.optInt("height", owner.key.height)
                                    val recRot = freshSnap.optInt("rotation", owner.key.orientation)
                                    val recTier = runCatching {
                                        LocalShizukuCaptureTier.valueOf(freshSnap.optString("tier", owner.tier.name))
                                    }.getOrDefault(owner.tier)
                                    owner.tier = recTier
                                    val freshFrame = runCatching { LocalShizukuSession.frame(owner.generation) }.getOrNull()
                                    synchronized(lock) {
                                        if (producer === owner) {
                                            if (freshFrame != null) {
                                                if (freshFrame.width != owner.key.width ||
                                                    freshFrame.height != owner.key.height ||
                                                    recRot != owner.key.orientation
                                                ) {
                                                    handleRotationLocked(owner, freshFrame, recRot)
                                                } else {
                                                    publishFrameLocked(owner, freshFrame, freshSnap)
                                                }
                                            } else if (recW > 0 && recH > 0) {
                                                invalidateSessionForRotationLocked(owner, recW, recH, recRot)
                                            }
                                            updateGuardFromSnapshotLocked(freshSnap)
                                        }
                                    }
                                }
                                continue
                            }
                            throw error
                        }
                        val frameMs = (System.nanoTime() - frameStartNs) / 1_000_000.0
                        if (frame.sequence <= 40L || frame.sequence % 25L == 0L) {
                            android.util.Log.i(
                                "FGAA",
                                String.format(
                                    java.util.Locale.US,
                                    "LocalShizukuCapture frame seq=%d tier=%s size=%dx%d elapsedMs=%.2f",
                                    frame.sequence,
                                    owner.tier.name,
                                    frame.width,
                                    frame.height,
                                    frameMs,
                                ),
                            )
                        }
                        synchronized(lock) {
                            if (producer === owner) {
                                if (frame.width != owner.key.width || frame.height != owner.key.height) {
                                    handleRotationLocked(owner, frame, obsRot)
                                } else {
                                    publishFrameLocked(owner, frame, snapshot)
                                }
                                updateGuardFromSnapshotLocked(snapshot)
                            }
                        }
                    } else {
                        val needsPostRotationFrame = latestFrameSnapshot == null &&
                            !snapshot.optBoolean("secureBlocked", false) &&
                            snapshot.optBoolean("active", false)
                        val recoveredFrame = if (needsPostRotationFrame) {
                            runCatching { LocalShizukuSession.frame(owner.generation) }.getOrNull()
                        } else {
                            null
                        }
                        synchronized(lock) {
                            if (producer === owner) {
                                if (recoveredFrame != null) {
                                    if (recoveredFrame.width != owner.key.width ||
                                        recoveredFrame.height != owner.key.height ||
                                        obsRot != owner.key.orientation
                                    ) {
                                        handleRotationLocked(owner, recoveredFrame, obsRot)
                                    } else {
                                        publishFrameLocked(owner, recoveredFrame, snapshot)
                                    }
                                }
                                updateGuardFromSnapshotLocked(snapshot)
                            }
                        }
                    }
                }
            } catch (failure: Exception) {
                synchronized(lock) {
                    if (producer === owner) {
                        lastError = failure.message ?: "Local Shizuku capture failed"
                        stopLocked(fault = true, disconnectSession = true)
                    }
                }
            }
        }, "FGAA local shizuku frame pump").start()
    }

    private fun invalidateSessionForRotationLocked(owner: Producer, newW: Int, newH: Int, newRot: Int) {
        NativeFgaBridge.stopActiveTask()
        runCatching { LocalShizukuSession.cancelTouches(owner.generation) }
        RunControlsCoordinator.onShizukuTouchesCancelled()
        val oldSession = owner.key.captureSession
        CaptureOwnerTracker.markDraining(CaptureBackendKind.LOCAL_SHIZUKU, oldSession, 0)
        NativeFrameBridge.clear(oldSession)
        latestFrameSnapshot = null
        val nextSession = NativeFrameBridge.begin(0)
        if (nextSession >= 0) {
            CaptureOwnerTracker.recordOwner(CaptureBackendKind.LOCAL_SHIZUKU, nextSession, 0)
            val newKey = ControllerSessionKey(nextSession, 0, newW, newH, newRot)
            owner.key = newKey
            val directive = geometryGuard.onGeometryChanged(newKey)
            healthTracker.activateSession(nextSession, directive.geometryEpoch)
        }
        RunControlsCoordinator.refresh()
    }

    private fun handleRotationLocked(owner: Producer, freshFrame: VirtualFrame, newRotation: Int) {
        NativeFgaBridge.stopActiveTask()
        runCatching { LocalShizukuSession.cancelTouches(owner.generation) }
        RunControlsCoordinator.onShizukuTouchesCancelled()

        val oldSession = owner.key.captureSession
        CaptureOwnerTracker.markDraining(CaptureBackendKind.LOCAL_SHIZUKU, oldSession, 0)
        NativeFrameBridge.clear(oldSession)

        val nextSession = NativeFrameBridge.begin(0)
        check(nextSession >= 0) { "Unable to allocate capture session after display rotation" }
        CaptureOwnerTracker.recordOwner(CaptureBackendKind.LOCAL_SHIZUKU, nextSession, 0)
        check(NativeFrameBridge.publish(nextSession, freshFrame.width, freshFrame.height, freshFrame.bgr)) {
            "Unable to publish post-rotation local Shizuku frame"
        }
        val newKey = ControllerSessionKey(nextSession, 0, freshFrame.width, freshFrame.height, newRotation)
        owner.key = newKey
        val directive = geometryGuard.onGeometryChanged(newKey)
        healthTracker.activateSession(nextSession, directive.geometryEpoch)
        val nowMono = SystemClock.elapsedRealtime()
        val nowWall = System.currentTimeMillis()
        geometryGuard.onFrameCaptured(newKey, directive.geometryEpoch, freshFrame.sequence, nowMono)
        lastPublishedSequence = freshFrame.sequence
        lastFrameAtMs = nowMono
        lastFrameWallMs = nowWall
        latestFrameSnapshot = LocalCaptureService.Frame(
            width = freshFrame.width,
            height = freshFrame.height,
            bgr = freshFrame.bgr,
            timestamp = nowMono,
            wallTimestamp = nowWall,
            orientation = newRotation,
            geometryEpoch = directive.geometryEpoch,
            session = nextSession,
        )
        lastError = ""
        RunControlsCoordinator.refresh()
    }

    private fun publishFrameLocked(owner: Producer, frame: VirtualFrame, snapshot: JSONObject) {
        check(NativeFrameBridge.publish(owner.key.captureSession, frame.width, frame.height, frame.bgr)) {
            "Local Shizuku capture session changed"
        }
        val nowMono = SystemClock.elapsedRealtime()
        val nowWall = System.currentTimeMillis()
        val frameChanged = frame.sequence != lastPublishedSequence
        lastPublishedSequence = frame.sequence
        lastFrameAtMs = nowMono
        lastFrameWallMs = nowWall
        geometryGuard.onFrameCaptured(owner.key, geometryGuard.geometryEpoch, frame.sequence, nowMono)
        latestFrameSnapshot = LocalCaptureService.Frame(
            width = frame.width,
            height = frame.height,
            bgr = frame.bgr,
            timestamp = nowMono,
            wallTimestamp = nowWall,
            orientation = owner.key.orientation,
            geometryEpoch = geometryGuard.geometryEpoch,
            session = owner.key.captureSession,
        )
        TapRuntimeTelemetry.collector.onFrameObserved(displayId = 0, frameChanged = frameChanged, nowMs = nowMono)
        if (!snapshot.optBoolean("secureBlocked", false)) {
            lastError = snapshot.optString("error", "")
        }
    }

    private fun updateGuardFromSnapshotLocked(snapshot: JSONObject) {
        val interactive = snapshot.optBoolean("screenInteractive", true)
        val locked = snapshot.optBoolean("screenLocked", false)
        val fg = snapshot.optString("foregroundPkg", "").trim()
        val targetPkg = foregroundGuard.targetPackage
        screenInteractive = interactive
        screenLocked = locked
        foregroundPkg = fg
        val overlayStateChanged = !overlayForegroundInitialized ||
            lastOverlayForegroundPkg != fg ||
            lastOverlayInteractive != interactive ||
            lastOverlayLocked != locked ||
            lastOverlayTargetPkg != targetPkg
        if (overlayStateChanged) {
            overlayForegroundInitialized = true
            lastOverlayForegroundPkg = fg
            lastOverlayInteractive = interactive
            lastOverlayLocked = locked
            lastOverlayTargetPkg = targetPkg
            RunControlsCoordinator.updateForegroundState(
                packageName = fg,
                screenInteractive = interactive,
                screenLocked = locked,
                targetPackage = targetPkg,
            )
            val showOverlay = OverlayVisibilityPolicy.shouldShowOverlay(
                foregroundPackage = fg,
                screenInteractive = interactive,
                screenLocked = locked,
                inputHidden = false,
                barrierHidden = false,
                bridgeOverlayHidden = NativeFgaBridge.isOverlayHidden(),
                targetPackage = targetPkg,
            )
            android.util.Log.i(
                "FGAA",
                "LocalShizuku foreground=$fg showOverlay=$showOverlay interactive=$interactive locked=$locked",
            )
        }
        val running = NativeFgaBridge.isRunning()
        val nextGuard = foregroundGuard.evaluate(
            screenInteractive = interactive,
            screenLocked = locked,
            foregroundPackage = fg,
            taskRunning = running,
        )
        val prevGuard = guardState
        guardState = nextGuard
        if (prevGuard != nextGuard) {
            android.util.Log.i(
                "FGAA",
                "LocalShizukuCapture guard $prevGuard -> $nextGuard interactive=$interactive locked=$locked fg=$fg running=$running",
            )
            when (nextGuard) {
                ForegroundAppGuardState.PAUSED_LOCKED -> {
                    val gen = producer?.generation ?: 0L
                    if (gen > 0L) runCatching { LocalShizukuSession.cancelTouches(gen) }
                    RunControlsCoordinator.onShizukuTouchesCancelled()
                    if (running) {
                        NativeTaskSupervisorRuntime.requestCancel("SCREEN_LOCKED")
                    }
                    RunControlsCoordinator.refresh()
                }
                ForegroundAppGuardState.PAUSED_FOREIGN_APP -> {
                    val gen = producer?.generation ?: 0L
                    if (gen > 0L) runCatching { LocalShizukuSession.cancelTouches(gen) }
                    RunControlsCoordinator.onShizukuTouchesCancelled()
                    if (running && !NativeFgaBridge.isPaused()) {
                        NativeFgaBridge.pauseActiveTaskForGuard()
                    }
                    RunControlsCoordinator.refresh()
                }
                else -> RunControlsCoordinator.refresh()
            }
        }
    }

    fun onForegroundServiceFailed(token: Int, reason: String) {
        synchronized(lock) {
            if (producer?.serviceToken == token || starting) {
                lastError = reason
                stopLocked(fault = true, disconnectSession = true)
            }
        }
    }

    fun stop(): JSObject {
        synchronized(lock) {
            lastError = ""
            stopLocked(fault = false, disconnectSession = true)
            return statusLocked(appContext)
        }
    }

    private fun stopLocked(fault: Boolean, disconnectSession: Boolean) {
        revision++
        starting = false
        val previous = producer
        producer = null
        previewCadence.reset()
        wakePump()
        lastPublishedSequence = 0L
        latestFrameSnapshot = null
        geometryGuard.stop()
        if (!fault) {
            lastError = ""
            lastFrameAtMs = 0L
            lastFrameWallMs = 0L
            BackgroundPiRecoveryManager.cancelActiveRecovery("local_shizuku_disconnected")
        } else {
            val cause = lastError.ifEmpty { "Local Shizuku capture interrupted" }
            NativeTaskSupervisorRuntime.onCaptureOrPermissionLost(
                cause = cause,
                recoveryNote = "Local Shizuku interrupted: $cause",
            )
        }
        guardState = if (foregroundGuard.enabled) ForegroundAppGuardState.MATCHED else ForegroundAppGuardState.DISABLED
        overlayForegroundInitialized = false
        lastOverlayForegroundPkg = ""
        lastOverlayInteractive = true
        lastOverlayLocked = false
        lastOverlayTargetPkg = ""
        val overlayGranted = appContext?.let { isOverlayPermissionGranted(it) } ?: false
        RunControlsCoordinator.onShizukuTouchesCancelled()
        RunControlsCoordinator.updateLocalShizukuOverlayState(active = false, overlayGranted = overlayGranted)
        LocalShizukuSessionService.stop()

        if (previous != null) {
            TapRuntimeTelemetry.collector.onTouchesCancelled(0, SystemClock.elapsedRealtime())
            CaptureOwnerTracker.markDraining(CaptureBackendKind.LOCAL_SHIZUKU, previous.key.captureSession, 0)
            NativeFrameBridge.clear(previous.key.captureSession)
            drainingCount++
            Thread({
                try {
                    synchronized(inputLock) {
                        runCatching { LocalShizukuSession.cancelTouches(previous.generation) }
                        runCatching { LocalShizukuSession.stopCapture(previous.generation) }
                    }
                    if (disconnectSession) {
                        runCatching { LocalShizukuSession.disconnect() }
                    }
                } finally {
                    synchronized(lock) {
                        if (drainingCount > 0) drainingCount--
                    }
                }
            }, "FGAA local shizuku stop").start()
        } else if (disconnectSession) {
            Thread({ runCatching { LocalShizukuSession.disconnect() } }, "FGAA local shizuku disconnect").start()
        }
    }

    fun touch(args: LocalTouchArgs) = synchronized(inputLock) {
        val current = checkNotNull(producer) { "Local Shizuku capture is stopped" }
        check(args.displayId == 0) { "Local Shizuku input must target display 0" }
        if (!screenInteractive || screenLocked || guardState == ForegroundAppGuardState.PAUSED_LOCKED) {
            runCatching { LocalShizukuSession.cancelTouches(current.generation) }
            RunControlsCoordinator.onShizukuTouchesCancelled()
            error("SCREEN_LOCKED: Display is off or locked; refusing touch injection")
        }
        if (guardState == ForegroundAppGuardState.PAUSED_FOREIGN_APP) {
            runCatching { LocalShizukuSession.cancelTouches(current.generation) }
            RunControlsCoordinator.onShizukuTouchesCancelled()
            error("Foreground app guard paused input (foreign app: $foregroundPkg)")
        }
        val validation = synchronized(lock) {
            geometryGuard.validateInput(
                captureSession = args.captureSession,
                displayId = args.displayId,
                width = args.width,
                height = args.height,
            )
        }
        if (validation is GeometryValidation.Rejected) {
            runCatching { LocalShizukuSession.cancelTouches(current.generation) }
            RunControlsCoordinator.onShizukuTouchesCancelled()
            error(validation.reason)
        }
        check(
            args.captureSession == current.key.captureSession &&
                NativeFrameBridge.authorized(current.key.captureSession, args.inputGeneration),
        ) {
            "Local Shizuku input permission revoked"
        }

        // Anti-self-tap barrier: hide overlay + wait ~90ms ONLY when overlapping floating controls.
        val touchStartNs = System.nanoTime()
        RunControlsCoordinator.prepareShizukuTouchBarrier(args.method, args.x, args.y)

        val response = LocalShizukuSession.touch(current.generation, args)
        val touchMs = (System.nanoTime() - touchStartNs) / 1_000_000.0
        if (args.method != 7 || touchMs >= 25.0) {
            android.util.Log.i(
                "FGAA",
                String.format(
                    java.util.Locale.US,
                    "LocalShizukuCapture touch ok method=%d contact=%d pos=(%d,%d) size=%dx%d elapsedMs=%.2f",
                    args.method,
                    args.contact,
                    args.x,
                    args.y,
                    args.width,
                    args.height,
                    touchMs,
                ),
            )
        }
        val remainingContacts = response.optInt("contacts", 0)
        if (args.method == 8) {
            RunControlsCoordinator.onShizukuTouchContactsUpdated(remainingContacts)
        }
        TapRuntimeTelemetry.collector.onTouchEvent(
            displayId = 0,
            contact = args.contact,
            method = args.method,
            x = args.x,
            y = args.y,
            nowMs = SystemClock.elapsedRealtime(),
            connectionMode = TapConnectionMode.NORMAL,
            focusState = TapFocusState.UNKNOWN,
        )
    }

    fun releaseTouches(generation: Long) = synchronized(inputLock) {
        if (NativeFrameBridge.releaseRequired(generation)) {
            producer?.let { current ->
                TapRuntimeTelemetry.collector.onTouchesCancelled(0, SystemClock.elapsedRealtime())
                runCatching { LocalShizukuSession.cancelTouches(current.generation) }
            }
            RunControlsCoordinator.onShizukuTouchesCancelled()
        }
        Unit
    }

    fun isOverlayPermissionGranted(context: Context?): Boolean {
        val ctx = context ?: appContext ?: return false
        return Build.VERSION.SDK_INT < 23 || runCatching { Settings.canDrawOverlays(ctx) }.getOrDefault(false)
    }

    fun status(context: Context? = null): JSObject = synchronized(lock) {
        statusLocked(context ?: appContext)
    }

    internal fun diagnosticsSnapshot(): Triple<Long, Long, Long> = synchronized(lock) {
        val age = if (lastFrameAtMs > 0L) (SystemClock.elapsedRealtime() - lastFrameAtMs).coerceAtLeast(0L) else -1L
        Triple(lastFrameAtMs, lastFrameWallMs, age)
    }

    internal fun currentHealthReport(): CaptureHealthReport = synchronized(lock) {
        val current = producer
        healthTracker.evaluate(
            nowMs = SystemClock.elapsedRealtime(),
            input = CaptureHealthInput(
                sessionGeneration = geometryGuard.geometryEpoch,
                permissionAlive = LocalShizukuSession.isConnected(),
                serviceAlive = current != null,
                awaitingFreshFrame = geometryGuard.awaitingFreshFrame || latestFrameSnapshot == null,
                sessionStartedAtMs = current?.startedAtMs ?: 0L,
                lastFrameSequence = lastPublishedSequence,
                lastFrameAtMs = lastFrameAtMs,
                lastFrameWallMs = lastFrameWallMs,
                liveProbeHealthy = current != null && LocalShizukuSession.isConnected(),
                permissionError = lastError,
            ),
        )
    }

    private fun statusLocked(context: Context?): JSObject {
        val current = producer
        val overlayGranted = isOverlayPermissionGranted(context)
        val overlayHostType = RunControlsCoordinator.activeHostType().name
        val overlayShowing = RunControlsCoordinator.isShowing()
        return JSObject()
            .put("active", current != null)
            .put("starting", starting)
            .put("draining", drainingCount > 0)
            .put("session", current?.key?.captureSession ?: -1)
            .put("display_id", 0)
            .put("width", current?.key?.width ?: 0)
            .put("height", current?.key?.height ?: 0)
            .put("rotation", current?.key?.orientation ?: 0)
            .put("captureTier", (current?.tier ?: LocalShizukuCaptureTier.NONE).name)
            .put("overlayHostType", overlayHostType)
            .put("overlayGranted", overlayGranted)
            .put("overlayShowing", overlayShowing)
            .put("foregroundAppGuardState", guardState.name)
            .put("foregroundAppGuardEnabled", foregroundGuard.enabled)
            .put("screenInteractive", screenInteractive)
            .put("error", lastError)
    }
}
