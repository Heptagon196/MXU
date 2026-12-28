package io.github.heptagon196.fgaa

import android.content.Context
import android.hardware.display.DisplayManager
import android.os.Build
import android.os.Looper
import android.os.SystemClock
import android.provider.Settings
import android.util.DisplayMetrics
import android.view.Display
import app.tauri.plugin.JSObject
import io.github.fgaa.host.CapturedFrame
import io.github.fgaa.host.DirectMatFrame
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
 * Pure JVM-testable decision for [LocalShizukuCapture.ensureCurrentGeometryFrame].
 * Returns true when a freshly queried display geometry differs from the producer's active
 * [ControllerSessionKey], or when the producer has not yet published a post-rotation frame.
 */
internal fun shouldSyncGeometryBeforeControllerResolve(
    currentKey: ControllerSessionKey,
    observedWidth: Int,
    observedHeight: Int,
    observedRotation: Int,
    hasLatestFrame: Boolean,
    awaitingFreshFrame: Boolean,
): Boolean {
    if (!hasLatestFrame || awaitingFreshFrame) return true
    if (observedWidth <= 0 || observedHeight <= 0) return false
    return observedWidth != currentKey.width ||
        observedHeight != currentKey.height ||
        observedRotation != currentKey.orientation
}

/**
 * Pure JVM-testable adaptive pump cadence tracker for [LocalShizukuCapture].
 * Separates local preview bumps (`latestFrame` / `prepareForOverlayLaunch`) from external Rust
 * live-screenshot subscriptions (`bumpPreviewWindow`), so unsubscribing from `实时截图 • LIVE`
 * (`durationMs <= 0`) returns to lightweight 500ms idle polling immediately without cancelling
 * an in-flight local overlay refresh.
 */
internal class LocalShizukuPreviewCadence {
    private var fastUntilMs: Long? = null

    @Synchronized
    fun onInteraction(nowMonoMs: Long): Boolean {
        val wasWaiting = fastUntilMs?.let { nowMonoMs >= it } == true
        fastUntilMs = nowMonoMs + 2_000L
        return wasWaiting
    }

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
        demandOnly: Boolean = false,
        requested: Boolean = false,
    ): Boolean = requested || (taskRunning && !demandOnly) || detecting || isPreviewActiveLocked(nowMonoMs)

    @Synchronized
    fun pollIntervalMs(
        taskRunning: Boolean,
        detecting: Boolean,
        nowMonoMs: Long,
        demandOnly: Boolean = false,
        relaxedStatusOnly: Boolean = false,
    ): Long {
        if (!taskRunning) fastUntilMs = null
        else if (fastUntilMs == null) onInteraction(nowMonoMs)
        return when {
            detecting || isPreviewActiveLocked(nowMonoMs) -> ACTIVE_POLL_INTERVAL_MS
            demandOnly -> if (relaxedStatusOnly) {
                BattleFrameRequests.RELAXED_STATUS_INTERVAL_MS
            } else {
                BattleFrameRequests.STATUS_INTERVAL_MS
            }
            !taskRunning -> IDLE_POLL_INTERVAL_MS
            nowMonoMs < checkNotNull(fastUntilMs) -> ACTIVE_POLL_INTERVAL_MS
            else -> 300L
        }
    }

    @Synchronized
    fun reset() {
        fastUntilMs = null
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
 * - Direct battles request images on demand. Status checks, live preview and recording stay independent.
 * - Enforces anti-self-tap barrier via [RunControlsCoordinator] before injecting display-0 touches.
 */
object LocalShizukuCapture {
    private data class Producer(
        @Volatile var key: ControllerSessionKey,
        val generation: Long,
        val serviceToken: Int,
        @Volatile var tier: LocalShizukuCaptureTier,
        val startedAtMs: Long,
        @Volatile var captureWidth: Int,
        @Volatile var captureHeight: Int,
        @Volatile var surfaceDirect: Boolean = false,
        @Volatile var surfaceReader: AppSurfaceImageReader? = null,
    )

    private val lock = Any()
    private val inputLock = Any()
    private val pumpWakeLock = ReentrantLock()
    private val pumpWakeCondition = pumpWakeLock.newCondition()
    private var pumpWakeEpoch = 0L
    private val clientBufferPool = FrameBufferPool(2)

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
    @Volatile private var foregroundObserverRegistered = false
    @Volatile private var remoteForegroundObserverActive = false
    private val previewCadence = LocalShizukuPreviewCadence()
    @Volatile private var battleRequests: BattleFrameRequests? = null
    private val cumulativeReads = java.util.concurrent.atomic.AtomicLong(0L)
    private val cumulativePulls = java.util.concurrent.atomic.AtomicLong(0L)
    private val cumulativeStaticHits = java.util.concurrent.atomic.AtomicLong(0L)
    private val cumulativeStatusOnly = java.util.concurrent.atomic.AtomicLong(0L)
    private var overlayForegroundInitialized = false
    private var overlayTracker = ShizukuForegroundTracker()
    private var lastOverlayForegroundPkg = ""
    private var lastOverlayInteractive = true
    private var lastOverlayLocked = false
    private var lastOverlayTargetPkg = ""

    private val geometryGuard = CaptureGeometryGuard()
    private val healthTracker = CaptureHealthTracker()
    private var foregroundGuard = ForegroundAppGuard(ownerPackage = "io.github.heptagon196.fgaa")
    private val idleSurfaceController = MirrorIdleSurfaceController(
        idleGraceMs = MirrorVirtualDisplayPolicy.DEFAULT_IDLE_DETACH_GRACE_MS,
        clockMs = { SystemClock.elapsedRealtime() },
        isBusy = { isCaptureBusyForIdleDetach() },
        onDetach = { detachActiveMirrorSurface() },
        onReattach = { waitForFreshFrame -> reattachActiveMirrorSurface(waitForFreshFrame) },
    )

    private fun isCaptureBusyForIdleDetach(): Boolean {
        val current = producer ?: return true
        if (current.tier != LocalShizukuCaptureTier.MIRROR_SURFACE) return true
        return battleRequests != null ||
            NativeFgaBridge.isRunning() ||
            NativeFgaBridge.isDetecting() ||
            NativeFgaBridge.isRecordingActive() ||
            RunControlsCoordinator.isDetecting() ||
            previewCadence.isPreviewActive(SystemClock.elapsedRealtime())
    }

    private fun detachActiveMirrorSurface(): Boolean {
        val current = producer ?: return false
        if (current.tier != LocalShizukuCaptureTier.MIRROR_SURFACE) return false
        if (Looper.myLooper() == Looper.getMainLooper()) return false
        val reply = runCatching {
            LocalShizukuSession.setMirrorSurfaceAttached(
                generation = current.generation,
                attached = false,
                surface = null,
            )
        }.onFailure { error ->
            android.util.Log.w("FGAA", "LocalShizukuCapture idle surface detach RPC failed: ${error.message}")
        }.getOrNull() ?: return false
        val ok = reply.optBoolean("ok", false)
        if (ok) {
            FgaaLog.i("LocalShizukuCapture mirror surface detached while idle (gen=${current.generation})")
        } else {
            val err = reply.optString("error", "unsupported")
            android.util.Log.w("FGAA", "LocalShizukuCapture idle surface detach disabled for session: $err")
        }
        return ok
    }

    private fun reattachActiveMirrorSurface(waitForFreshFrame: Boolean): Boolean {
        val current = producer ?: return false
        if (current.tier != LocalShizukuCaptureTier.MIRROR_SURFACE) return true
        if (Looper.myLooper() == Looper.getMainLooper()) {
            // Never block main thread on Binder/frame wait: wake pump worker to reattach immediately.
            wakePump()
            return false
        }
        val directReader = current.surfaceReader
        val ok = if (current.surfaceDirect && directReader != null && !directReader.isClosed) {
            runCatching {
                directReader.runWithReattachFrameWait(
                    timeoutMs = MirrorVirtualDisplayPolicy.REATTACH_FRAME_WAIT_MS,
                    waitForFrame = waitForFreshFrame,
                ) {
                    val reply = LocalShizukuSession.setMirrorSurfaceAttached(
                        generation = current.generation,
                        attached = true,
                        surface = directReader.surface,
                    )
                    reply.optBoolean("ok", false)
                }
            }.onFailure { error ->
                android.util.Log.w("FGAA", "LocalShizukuCapture surface-direct reattach failed: ${error.message}")
            }.getOrDefault(false)
        } else {
            runCatching {
                LocalShizukuSession.setMirrorSurfaceAttached(
                    generation = current.generation,
                    attached = true,
                    surface = null,
                ).optBoolean("ok", false)
            }.onFailure { error ->
                android.util.Log.w("FGAA", "LocalShizukuCapture pipe mirror reattach failed: ${error.message}")
            }.getOrDefault(false)
        }
        if (ok) {
            FgaaLog.i("LocalShizukuCapture mirror surface reattached on demand (gen=${current.generation})")
        }
        return ok
    }

    internal fun ensureMirrorSurfaceAttached(waitForFreshFrame: Boolean = true) {
        if (producer == null) return
        val nowMono = SystemClock.elapsedRealtime()
        if (Looper.myLooper() == Looper.getMainLooper()) {
            // Never allow main thread to invoke blocking Binder reattach under any race interleaving.
            // Record demand to cancel pending detach, flag worker reattach if detached, and wake pump.
            idleSurfaceController.recordDemandWithoutReattach(nowMono)
            wakePump()
            return
        }
        idleSurfaceController.noteDemandAndEnsureAttached(
            waitForFreshFrame = waitForFreshFrame,
            nowMonoMs = nowMono,
        )
    }

    internal fun onConsumersIdleChanged() {
        if (producer == null) return
        val nowMono = SystemClock.elapsedRealtime()
        if (Looper.myLooper() == Looper.getMainLooper()) {
            idleSurfaceController.onConsumerStateChanged(nowMono, allowReattach = false)
            if (idleSurfaceController.isReattachPending ||
                (idleSurfaceController.isDetached && isCaptureBusyForIdleDetach())
            ) {
                wakePump()
            }
            return
        }
        idleSurfaceController.onConsumerStateChanged(nowMono, allowReattach = true)
    }

    private val foregroundObserverStub = object : ILocalShizukuForegroundObserver.Stub() {
        override fun onForegroundStateChanged(
            foregroundPkg: String?,
            screenInteractive: Boolean,
            screenLocked: Boolean,
            generation: Long,
            observedAtNs: Long,
        ): Boolean = onPushedForegroundState(
            rawForegroundPkg = foregroundPkg,
            interactive = screenInteractive,
            locked = screenLocked,
            generation = generation,
            observedAtNs = observedAtNs,
        )
    }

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

    fun currentForegroundPackage(): String = foregroundPkg

    fun setTargetPackage(targetPackage: String) {
        val normalized = targetPackage.trim()
        val isActive = synchronized(lock) {
            foregroundGuard.targetPackage = normalized
            producer != null
        }
        if (isActive) {
            Thread({
                runCatching { LocalShizukuSession.setForegroundObserver(foregroundObserverStub, normalized) }
            }, "FGAA local shizuku target sync").start()
        }
    }

    fun launchGame(packageName: String): JSONObject {
        val pkg = packageName.trim()
        require(pkg in io.github.fate_grand_automata.scripts.enums.GameServers.packageNames) {
            "Unsupported game package: $pkg"
        }
        return LocalShizukuSession.launchGame(pkg)
    }

    internal data class LiveSafetySnapshot(
        val active: Boolean,
        val session: Int,
        val width: Int,
        val height: Int,
        val screenInteractive: Boolean,
        val screenLocked: Boolean,
        val foregroundPackage: String,
        val guardState: ForegroundAppGuardState,
        val inputReady: Boolean,
        val secureBlocked: Boolean,
        val geometryMatched: Boolean,
        val error: String = "",
    )

    internal fun refreshLiveSafetySnapshot(): LiveSafetySnapshot {
        val current = producer ?: return LiveSafetySnapshot(
            active = false,
            session = -1,
            width = 0,
            height = 0,
            screenInteractive = false,
            screenLocked = true,
            foregroundPackage = "",
            guardState = guardState,
            inputReady = false,
            secureBlocked = false,
            geometryMatched = false,
            error = "Local Shizuku capture is stopped",
        )
        val snap = try {
            LocalShizukuSession.status()
        } catch (error: Exception) {
            return LiveSafetySnapshot(
                active = false,
                session = current.key.captureSession,
                width = current.key.width,
                height = current.key.height,
                screenInteractive = false,
                screenLocked = true,
                foregroundPackage = foregroundPkg,
                guardState = guardState,
                inputReady = false,
                secureBlocked = false,
                geometryMatched = false,
                error = error.message ?: "Unable to query Local Shizuku status",
            )
        }
        return synchronized(lock) {
            val live = producer
            if (live == null || live !== current) {
                LiveSafetySnapshot(
                    active = false,
                    session = -1,
                    width = 0,
                    height = 0,
                    screenInteractive = false,
                    screenLocked = true,
                    foregroundPackage = "",
                    guardState = guardState,
                    inputReady = false,
                    secureBlocked = false,
                    geometryMatched = false,
                    error = "Local Shizuku capture session changed",
                )
            } else {
                updateGuardFromSnapshotLocked(snap)
                val remoteActive = snap.optBoolean("active", false)
                val obsW = snap.optInt("width", live.key.width)
                val obsH = snap.optInt("height", live.key.height)
                val obsRot = snap.optInt("rotation", live.key.orientation)
                val geometryMatched = obsW > 0 && obsH > 0 &&
                    obsW == live.key.width &&
                    obsH == live.key.height &&
                    obsRot == live.key.orientation
                val secureBlocked = snap.optBoolean("secureBlocked", false)
                val awaiting = geometryGuard.awaitingFreshFrame || snap.optBoolean("awaitingFreshFrame", false)
                val ready = remoteActive &&
                    geometryMatched &&
                    !awaiting &&
                    !secureBlocked &&
                    screenInteractive &&
                    !screenLocked &&
                    guardState != ForegroundAppGuardState.PAUSED_LOCKED &&
                    guardState != ForegroundAppGuardState.PAUSED_FOREIGN_APP
                LiveSafetySnapshot(
                    active = remoteActive,
                    session = live.key.captureSession,
                    width = live.key.width,
                    height = live.key.height,
                    screenInteractive = screenInteractive,
                    screenLocked = screenLocked,
                    foregroundPackage = foregroundPkg,
                    guardState = guardState,
                    inputReady = ready,
                    secureBlocked = secureBlocked,
                    geometryMatched = geometryMatched,
                    error = snap.optString("error", lastError),
                )
            }
        }
    }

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
            val nowMono = SystemClock.elapsedRealtime()
            previewCadence.onInteraction(nowMono)
            if (isCaptureBusyForIdleDetach()) {
                // Non-blocking: records demand (cancelling pending detach and arming worker reattach
                // if detached) so Binder callbacks never nest RPCs back to LocalShizukuService and
                // battle/pump reattach always completes with fresh-frame settle under transitionLock.
                idleSurfaceController.recordDemandWithoutReattach(nowMono)
            }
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
        if (durationMs > 0L) {
            ensureMirrorSurfaceAttached(waitForFreshFrame = false)
            if (shouldWake) {
                wakePump()
            }
        } else {
            onConsumersIdleChanged()
        }
        BattleMemoryLifecycleRuntime.onGuardStateChanged()
    }

    fun isPreviewActive(): Boolean =
        producer != null && previewCadence.isPreviewActive(SystemClock.elapsedRealtime())

    internal fun isForegroundObserverActive(): Boolean =
        foregroundObserverRegistered && remoteForegroundObserverActive

    internal fun beginBattleRequests(session: Int) {
        synchronized(lock) {
            val current = checkNotNull(producer) { "Local Shizuku capture is stopped" }
            check(current.key.captureSession == session && battleRequests == null)
            battleRequests = BattleFrameRequests(session)
            if (current.surfaceDirect) {
                current.surfaceReader?.releaseByteArrayPool()
                latestFrameSnapshot = null
                clientBufferPool.clear()
            }
        }
        ensureMirrorSurfaceAttached(waitForFreshFrame = true)
    }

    private fun foldBattleRequestsLocked(requests: BattleFrameRequests) {
        val snap = requests.snapshot()
        cumulativeReads.addAndGet(snap.batchReads)
        cumulativePulls.addAndGet(snap.batchPulls)
        cumulativeStaticHits.addAndGet(snap.batchStaticHits)
        cumulativeStatusOnly.addAndGet(snap.batchStatusOnly)
    }

    internal fun endBattleRequests() {
        synchronized(lock) {
            val requests = battleRequests ?: return
            battleRequests = null
            requests.close()
            foldBattleRequestsLocked(requests)
            FgaaLog.i(requests.summary())
            wakePump()
        }
        idleSurfaceController.onConsumerStateChanged(SystemClock.elapsedRealtime())
    }

    internal fun captureCountersSnapshot(): CaptureCounterSnapshot = synchronized(lock) {
        val inFlight = battleRequests?.snapshot() ?: CaptureCounterSnapshot()
        CaptureCounterSnapshot(
            batchReads = cumulativeReads.get(),
            batchPulls = cumulativePulls.get(),
            batchStaticHits = cumulativeStaticHits.get(),
            batchStatusOnly = cumulativeStatusOnly.get(),
        ) + inFlight
    }

    internal fun battleMat(color: Boolean): DirectMatFrame? {
        val current = producer ?: error("No local Shizuku battle frame available")
        val directReader = current.surfaceReader
        if (!current.surfaceDirect || directReader == null || directReader.isClosed) {
            return null
        }
        ensureMirrorSurfaceAttached(waitForFreshFrame = true)
        val requests = battleRequests
        check(requests == null || requests.session == current.key.captureSession) {
            "Battle capture session changed"
        }
        check(isInputReady(current.key.captureSession)) {
            lastError.ifEmpty { "Local Shizuku capture is not ready" }
        }
        val read = directReader.acquireLatestMat(color) ?: return null
        try {
            synchronized(lock) {
                check(producer === current && current.key.captureSession == (requests?.session ?: current.key.captureSession)) {
                    "Battle capture session changed"
                }
                val nowMono = SystemClock.elapsedRealtime()
                val nowWall = System.currentTimeMillis()
                val capMono = read.capturedAtMonoMs.takeIf { it > 0L } ?: nowMono
                val capWall = read.capturedAtWallMs.takeIf { it > 0L } ?: nowWall
                lastPublishedSequence = read.sequence
                lastFrameAtMs = capMono
                lastFrameWallMs = capWall
                geometryGuard.onFrameCaptured(current.key, geometryGuard.geometryEpoch, read.sequence, nowMono)
                if (read.changed) {
                    check(
                        NativeFrameBridge.publishMeta(
                            session = current.key.captureSession,
                            captureWidth = read.width,
                            captureHeight = read.height,
                            displayWidth = current.key.width,
                            displayHeight = current.key.height,
                            sequence = read.sequence,
                        ),
                    ) {
                        "Local Shizuku capture session changed"
                    }
                    TapRuntimeTelemetry.collector.onFrameObserved(displayId = 0, frameChanged = true, nowMs = nowMono)
                    latestFrameSnapshot = null
                }
            }
            requests?.recordDirectRead(read.changed)
            return DirectMatFrame(
                width = read.width,
                height = read.height,
                mat = read.mat,
                isColor = read.isColor,
                materializeFrame = {
                    if (directReader.isClosed) {
                        null
                    } else {
                        directReader.acquireLatestBgrCopy()?.let { bytes ->
                            CapturedFrame.fromBgr(read.width, read.height, bytes)
                        }
                    }
                },
            )
        } catch (error: Throwable) {
            runCatching { read.mat.release() }
            throw error
        }
    }

    internal fun battleFrame(): LocalCaptureService.Frame {
        val current = producer ?: error("No local Shizuku battle frame available")
        val directReader = current.surfaceReader
        if (current.surfaceDirect && directReader != null && !directReader.isClosed) {
            ensureMirrorSurfaceAttached(waitForFreshFrame = true)
            val requests = battleRequests
            check(requests == null || requests.session == current.key.captureSession) {
                "Battle capture session changed"
            }
            check(isInputReady(current.key.captureSession)) {
                lastError.ifEmpty { "Local Shizuku capture is not ready" }
            }
            val read = directReader.acquireLatestOrReuse()
            val snapshot = synchronized(lock) {
                check(producer === current && current.key.captureSession == (requests?.session ?: current.key.captureSession)) {
                    "Battle capture session changed"
                }
                val nowMono = SystemClock.elapsedRealtime()
                val nowWall = System.currentTimeMillis()
                val capMono = read.capturedAtMonoMs.takeIf { it > 0L } ?: nowMono
                val capWall = read.capturedAtWallMs.takeIf { it > 0L } ?: nowWall
                lastPublishedSequence = read.sequence
                lastFrameAtMs = capMono
                lastFrameWallMs = capWall
                geometryGuard.onFrameCaptured(current.key, geometryGuard.geometryEpoch, read.sequence, nowMono)
                if (read.changed) {
                    check(
                        NativeFrameBridge.publishFrameSmart(
                            session = current.key.captureSession,
                            captureWidth = read.width,
                            captureHeight = read.height,
                            displayWidth = current.key.width,
                            displayHeight = current.key.height,
                            sequence = read.sequence,
                            bgr = read.bgr,
                            preferLazyPull = true,
                        ),
                    ) {
                        "Local Shizuku capture session changed"
                    }
                    TapRuntimeTelemetry.collector.onFrameObserved(displayId = 0, frameChanged = true, nowMs = nowMono)
                }
                LocalCaptureService.Frame(
                    width = read.width,
                    height = read.height,
                    bgr = read.bgr,
                    timestamp = capMono,
                    wallTimestamp = capWall,
                    orientation = current.key.orientation,
                    geometryEpoch = geometryGuard.geometryEpoch,
                    session = current.key.captureSession,
                    displayWidth = current.key.width,
                    displayHeight = current.key.height,
                    sequence = read.sequence,
                ).also { latestFrameSnapshot = it }
            }
            requests?.recordDirectRead(read.changed)
            return snapshot
        }

        val requests = battleRequests
        if (requests != null) {
            requests.refresh(::wakePump)
            check(requests === battleRequests && requests.session == currentSession()) {
                "Battle capture session changed"
            }
        }
        return checkNotNull(latestFrameSnapshot) { "No local Shizuku battle frame available" }
    }

    internal fun acquireFreshFrameMetadata(): FreshFrameMetadata {
        val current = producer ?: return FreshFrameMetadata(ok = false, error = "no_active_capture")
        ensureMirrorSurfaceAttached(waitForFreshFrame = true)
        val directReader = current.surfaceReader
        if (current.surfaceDirect && directReader != null && !directReader.isClosed) {
            val read = runCatching { directReader.acquireLatestOrReuse() }.getOrElse { error ->
                return FreshFrameMetadata(
                    ok = false,
                    error = error.message?.takeIf { it.isNotBlank() } ?: "surface_acquire_failed",
                )
            }
            return synchronized(lock) {
                if (producer !== current) {
                    return@synchronized FreshFrameMetadata(ok = false, error = "capture_session_changed")
                }
                val nowMono = SystemClock.elapsedRealtime()
                val nowWall = System.currentTimeMillis()
                val capMono = read.capturedAtMonoMs.takeIf { it > 0L } ?: nowMono
                val capWall = read.capturedAtWallMs.takeIf { it > 0L } ?: nowWall
                val changed = read.changed || read.sequence != lastPublishedSequence
                lastPublishedSequence = read.sequence
                lastFrameAtMs = capMono
                lastFrameWallMs = capWall
                latestFrameSnapshot = LocalCaptureService.Frame(
                    width = read.width,
                    height = read.height,
                    bgr = read.bgr,
                    timestamp = capMono,
                    wallTimestamp = capWall,
                    orientation = current.key.orientation,
                    geometryEpoch = geometryGuard.geometryEpoch,
                    session = current.key.captureSession,
                    displayWidth = current.key.width,
                    displayHeight = current.key.height,
                    sequence = read.sequence,
                )
                val published = NativeFrameBridge.publishFrameSmart(
                    session = current.key.captureSession,
                    captureWidth = read.width,
                    captureHeight = read.height,
                    displayWidth = current.key.width,
                    displayHeight = current.key.height,
                    sequence = read.sequence,
                    bgr = read.bgr,
                    preferLazyPull = true,
                )
                if (!published) {
                    return@synchronized FreshFrameMetadata(ok = false, error = "publish_failed")
                }
                if (changed) {
                    geometryGuard.onFrameCaptured(current.key, geometryGuard.geometryEpoch, read.sequence, nowMono)
                    TapRuntimeTelemetry.collector.onFrameObserved(displayId = 0, frameChanged = true, nowMs = nowMono)
                }
                FreshFrameMetadata(
                    ok = true,
                    frameSequence = read.sequence,
                    capturedAtMs = capWall,
                    ageMs = (nowMono - capMono).coerceAtLeast(0L),
                    displayId = 0,
                    captureBackend = AgentLaunchGameOrchestrator.BACKEND_LOCAL_SHIZUKU,
                    changed = changed,
                )
            }
        }

        // Pipe mode: pull fresh off main thread via frameIfChanged + publishFrameLocked.
        if (Looper.myLooper() == Looper.getMainLooper()) {
            return synchronized(lock) {
                if (producer !== current) {
                    return@synchronized FreshFrameMetadata(ok = false, error = "capture_session_changed")
                }
                val nowMono = SystemClock.elapsedRealtime()
                val capWall = lastFrameWallMs.takeIf { it > 0L } ?: System.currentTimeMillis()
                val ageMs = if (lastFrameAtMs > 0L) (nowMono - lastFrameAtMs).coerceAtLeast(0L) else 0L
                FreshFrameMetadata(
                    ok = true,
                    frameSequence = lastPublishedSequence,
                    capturedAtMs = capWall,
                    ageMs = ageMs,
                    displayId = 0,
                    captureBackend = AgentLaunchGameOrchestrator.BACKEND_LOCAL_SHIZUKU,
                    changed = false,
                )
            }
        }
        val reusable = nextClientPipeBuffer(current)
        val fetched = runCatching {
            LocalShizukuSession.frameIfChanged(current.generation, lastPublishedSequence, reusable)
        }.getOrElse { error ->
            return FreshFrameMetadata(
                ok = false,
                error = error.message?.takeIf { it.isNotBlank() } ?: "pipe_acquire_failed",
            )
        }
        val (frame, snapshot) = fetched
        return synchronized(lock) {
            if (producer !== current) {
                return@synchronized FreshFrameMetadata(ok = false, error = "capture_session_changed")
            }
            updateGuardFromSnapshotLocked(snapshot)
            if (frame != null) {
                if (frame.width == current.captureWidth && frame.height == current.captureHeight) {
                    publishFrameLocked(current, frame, snapshot)
                }
                val nowMono = SystemClock.elapsedRealtime()
                val ageMs = if (lastFrameAtMs > 0L) (nowMono - lastFrameAtMs).coerceAtLeast(0L) else 0L
                FreshFrameMetadata(
                    ok = true,
                    frameSequence = lastPublishedSequence,
                    capturedAtMs = lastFrameWallMs.takeIf { it > 0L } ?: System.currentTimeMillis(),
                    ageMs = ageMs,
                    displayId = 0,
                    captureBackend = AgentLaunchGameOrchestrator.BACKEND_LOCAL_SHIZUKU,
                    changed = true,
                )
            } else {
                val nowMono = SystemClock.elapsedRealtime()
                val capWall = lastFrameWallMs.takeIf { it > 0L } ?: System.currentTimeMillis()
                val ageMs = if (lastFrameAtMs > 0L) (nowMono - lastFrameAtMs).coerceAtLeast(0L) else 0L
                FreshFrameMetadata(
                    ok = true,
                    frameSequence = lastPublishedSequence,
                    capturedAtMs = capWall,
                    ageMs = ageMs,
                    displayId = 0,
                    captureBackend = AgentLaunchGameOrchestrator.BACKEND_LOCAL_SHIZUKU,
                    changed = false,
                )
            }
        }
    }

    internal fun pullPixelsForBridge(
        expectedSession: Int,
        expectedCaptureWidth: Int,
        expectedCaptureHeight: Int,
    ): ByteArray? {
        val current = producer ?: return null
        if (current.key.captureSession != expectedSession ||
            current.captureWidth != expectedCaptureWidth ||
            current.captureHeight != expectedCaptureHeight
        ) {
            return null
        }
        val directReader = current.surfaceReader
        if (current.surfaceDirect && directReader != null && !directReader.isClosed) {
            ensureMirrorSurfaceAttached(waitForFreshFrame = true)
            val read = runCatching { directReader.acquireLatestOrReuse() }.getOrNull() ?: return null
            if (read.changed) {
                synchronized(lock) {
                    if (producer === current && current.key.captureSession == expectedSession) {
                        val nowMono = SystemClock.elapsedRealtime()
                        val nowWall = System.currentTimeMillis()
                        val capMono = read.capturedAtMonoMs.takeIf { it > 0L } ?: nowMono
                        val capWall = read.capturedAtWallMs.takeIf { it > 0L } ?: nowWall
                        lastPublishedSequence = read.sequence
                        lastFrameAtMs = capMono
                        lastFrameWallMs = capWall
                        geometryGuard.onFrameCaptured(current.key, geometryGuard.geometryEpoch, read.sequence, nowMono)
                        latestFrameSnapshot = LocalCaptureService.Frame(
                            width = read.width,
                            height = read.height,
                            bgr = read.bgr,
                            timestamp = capMono,
                            wallTimestamp = capWall,
                            orientation = current.key.orientation,
                            geometryEpoch = geometryGuard.geometryEpoch,
                            session = current.key.captureSession,
                            displayWidth = current.key.width,
                            displayHeight = current.key.height,
                            sequence = read.sequence,
                        )
                        NativeFrameBridge.publishFrameSmart(
                            session = current.key.captureSession,
                            captureWidth = read.width,
                            captureHeight = read.height,
                            displayWidth = current.key.width,
                            displayHeight = current.key.height,
                            sequence = read.sequence,
                            bgr = read.bgr,
                            preferLazyPull = true,
                        )
                        TapRuntimeTelemetry.collector.onFrameObserved(displayId = 0, frameChanged = true, nowMs = nowMono)
                    }
                }
            }
            return read.bgr.copyOf()
        }
        if (previewCadence.bumpLocal(SystemClock.elapsedRealtime())) {
            wakePump()
        }
        return latestFrameSnapshot?.takeIf {
            it.session == expectedSession &&
                it.width == expectedCaptureWidth &&
                it.height == expectedCaptureHeight
        }?.bgr?.copyOf()
    }

    fun latestFrame(): LocalCaptureService.Frame {
        val current = producer
        val directReader = current?.surfaceReader
        if (current != null && current.surfaceDirect && directReader != null && !directReader.isClosed) {
            ensureMirrorSurfaceAttached(waitForFreshFrame = true)
            val read = runCatching { directReader.acquireLatestOrReuse() }.getOrNull()
            if (read != null) {
                return synchronized(lock) {
                    val nowMono = SystemClock.elapsedRealtime()
                    val nowWall = System.currentTimeMillis()
                    val capMono = read.capturedAtMonoMs.takeIf { it > 0L } ?: nowMono
                    val capWall = read.capturedAtWallMs.takeIf { it > 0L } ?: nowWall
                    lastPublishedSequence = read.sequence
                    lastFrameAtMs = capMono
                    lastFrameWallMs = capWall
                    LocalCaptureService.Frame(
                        width = read.width,
                        height = read.height,
                        bgr = read.bgr,
                        timestamp = capMono,
                        wallTimestamp = capWall,
                        orientation = current.key.orientation,
                        geometryEpoch = geometryGuard.geometryEpoch,
                        session = current.key.captureSession,
                        displayWidth = current.key.width,
                        displayHeight = current.key.height,
                        sequence = read.sequence,
                    ).also { latestFrameSnapshot = it }
                }
            }
        }
        if (previewCadence.bumpLocal(SystemClock.elapsedRealtime())) {
            wakePump()
        }
        return latestFrameSnapshot ?: error("No local Shizuku frame available")
    }

    /**
     * Synchronizes display rotation, post-rotation frame publication, and foreground/screen guard
     * state on demand before [NativeFgaBridge.resolveNativeControllerConfig] resolves a session.
     * Unlike [prepareForOverlayLaunch], this does NOT extend high-cadence preview polling.
     */
    fun ensureCurrentGeometryFrame() {
        val current = producer ?: return
        runCatching {
            val initialSnap = LocalShizukuSession.status()
            val remoteActive = initialSnap.optBoolean("active", false)
            val secureBlocked = initialSnap.optBoolean("secureBlocked", false)
            val obsW = initialSnap.optInt("width", current.key.width)
            val obsH = initialSnap.optInt("height", current.key.height)
            val obsRot = initialSnap.optInt("rotation", current.key.orientation)
            val needsFrameSync = synchronized(lock) {
                if (producer !== current) return@synchronized false
                updateGuardFromSnapshotLocked(initialSnap)
                remoteActive && !secureBlocked && shouldSyncGeometryBeforeControllerResolve(
                    currentKey = current.key,
                    observedWidth = obsW,
                    observedHeight = obsH,
                    observedRotation = obsRot,
                    hasLatestFrame = latestFrameSnapshot != null || (current.surfaceDirect && lastPublishedSequence > 0L),
                    awaitingFreshFrame = geometryGuard.awaitingFreshFrame,
                )
            }
            if (!needsFrameSync) return
            if (obsW != current.key.width || obsH != current.key.height || obsRot != current.key.orientation) {
                rebuildSurfaceOrPipeForRotation(current, obsW, obsH, obsRot, initialSnap)
            } else if (current.surfaceDirect && current.surfaceReader != null) {
                ensureMirrorSurfaceAttached(waitForFreshFrame = true)
                val read = current.surfaceReader!!.acquireLatestOrReuse()
                synchronized(lock) {
                    if (producer === current) {
                        publishFrameLocked(
                            owner = current,
                            frame = VirtualFrame(current.generation, read.sequence, read.width, read.height, read.bgr),
                            snapshot = initialSnap,
                        )
                        updateGuardFromSnapshotLocked(initialSnap)
                    }
                }
            } else {
                if (current.tier == LocalShizukuCaptureTier.MIRROR_SURFACE) {
                    ensureMirrorSurfaceAttached(waitForFreshFrame = true)
                }
                val (frame, postSnap) = fetchFrameWithStatusRotationRetry(current.generation, lastSequence = 0L)
                val postW = postSnap.optInt("width", obsW)
                val postH = postSnap.optInt("height", obsH)
                val settledRot = postSnap.optInt("rotation", obsRot)
                synchronized(lock) {
                    if (producer !== current) return@synchronized
                    if (frame != null) {
                        if (postW != current.key.width ||
                            postH != current.key.height ||
                            settledRot != current.key.orientation
                        ) {
                            handleRotationLocked(current, frame, postW, postH, settledRot, surfaceDirect = false)
                        } else {
                            publishFrameLocked(current, frame, postSnap)
                        }
                    }
                    updateGuardFromSnapshotLocked(postSnap)
                }
            }
        }.onFailure {
            android.util.Log.w("FGAA", "On-demand local Shizuku geometry sync failed", it)
        }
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
            val initialSnap = LocalShizukuSession.status()
            val obsW = initialSnap.optInt("width", current.key.width)
            val obsH = initialSnap.optInt("height", current.key.height)
            val obsRot = initialSnap.optInt("rotation", current.key.orientation)
            if (obsW != current.key.width || obsH != current.key.height || obsRot != current.key.orientation) {
                rebuildSurfaceOrPipeForRotation(current, obsW, obsH, obsRot, initialSnap)
                return@runCatching
            }
            if (current.surfaceDirect && current.surfaceReader != null) {
                ensureMirrorSurfaceAttached(waitForFreshFrame = true)
                val read = current.surfaceReader!!.acquireLatestOrReuse()
                synchronized(lock) {
                    if (producer === current) {
                        publishFrameLocked(
                            owner = current,
                            frame = VirtualFrame(current.generation, read.sequence, read.width, read.height, read.bgr),
                            snapshot = initialSnap,
                        )
                        updateGuardFromSnapshotLocked(initialSnap)
                    }
                }
                return@runCatching
            }
            if (current.tier == LocalShizukuCaptureTier.MIRROR_SURFACE) {
                ensureMirrorSurfaceAttached(waitForFreshFrame = true)
            }
            val (frame, postSnap) = fetchFrameWithStatusRotationRetry(current.generation, lastSequence = 0L)
            val postW = postSnap.optInt("width", obsW)
            val postH = postSnap.optInt("height", obsH)
            val settledRot = postSnap.optInt("rotation", obsRot)
            synchronized(lock) {
                if (producer !== current) return@synchronized
                if (frame != null) {
                    if (postW != current.key.width ||
                        postH != current.key.height ||
                        settledRot != current.key.orientation
                    ) {
                        handleRotationLocked(current, frame, postW, postH, settledRot, surfaceDirect = false)
                    } else {
                        publishFrameLocked(current, frame, postSnap)
                    }
                }
                updateGuardFromSnapshotLocked(postSnap)
            }
        }.onFailure {
            android.util.Log.w("FGAA", "Overlay launch frame refresh failed", it)
        }
    }

    @Suppress("DEPRECATION")
    private fun readAppDefaultDisplaySize(ctx: Context): Pair<Int, Int> {
        val metrics = DisplayMetrics()
        val display = ctx.getSystemService(DisplayManager::class.java)?.getDisplay(Display.DEFAULT_DISPLAY)
        display?.getRealMetrics(metrics)
        return metrics.widthPixels to metrics.heightPixels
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
            overlayTracker = ShizukuForegroundTracker()
            overlayForegroundInitialized = false
            foregroundObserverRegistered = false
            remoteForegroundObserverActive = false
            lastOverlayForegroundPkg = ""
            lastOverlayInteractive = true
            lastOverlayLocked = false
            lastOverlayTargetPkg = ""
            ++revision
        }

        RunControlsCoordinator.resetForegroundState()
        val serviceToken = synchronized(lock) { ++serviceTokenCounter }
        var createdSurfaceReader: AppSurfaceImageReader? = null
        var startedGeneration = 0L
        try {
            LocalShizukuSessionService.start(ctx, serviceToken)
            val identitySnap = LocalShizukuSession.connectAndWait(ctx)
            val (fallbackDispW, fallbackDispH) = readAppDefaultDisplaySize(ctx)
            val initialDispW = identitySnap.optInt("displayWidth", identitySnap.optInt("width", fallbackDispW))
                .takeIf { it > 0 } ?: fallbackDispW
            val initialDispH = identitySnap.optInt("displayHeight", identitySnap.optInt("height", fallbackDispH))
                .takeIf { it > 0 } ?: fallbackDispH

            var startedStatus: JSONObject
            var generation: Long
            var firstFrame: VirtualFrame
            var freshStatus: JSONObject
            var surfaceDirect = false

            val trySurfaceDirect = (preferredTier == 0 || preferredTier == 1) &&
                CaptureScaling.isSurfaceDirectEnabled() &&
                initialDispW > 0 && initialDispH > 0

            if (trySurfaceDirect) {
                val targetCapture = CaptureScaling.recognitionCaptureSize(initialDispW, initialDispH)
                val appReader = AppSurfaceImageReader(targetCapture.width, targetCapture.height)
                createdSurfaceReader = appReader
                startedStatus = LocalShizukuSession.startCaptureWithSurface(
                    preferredTier = preferredTier,
                    surface = appReader.surface,
                    captureWidth = targetCapture.width,
                    captureHeight = targetCapture.height,
                )
                generation = startedStatus.getLong("generation")
                startedGeneration = generation
                if (startedStatus.optBoolean("surfaceDirect", false)) {
                    val surfaceFirst = runCatching { appReader.awaitFirstFrameAndRead() }
                    if (surfaceFirst.isSuccess) {
                        val read = surfaceFirst.getOrThrow()
                        firstFrame = VirtualFrame(generation, read.sequence, read.width, read.height, read.bgr)
                        freshStatus = LocalShizukuSession.status()
                        surfaceDirect = true
                    } else {
                        android.util.Log.w(
                            "FGAA",
                            "LocalShizukuCapture Surface-direct first frame failed (${surfaceFirst.exceptionOrNull()?.message}); falling back to pipe",
                        )
                        // Switch Shizuku off appReader.surface BEFORE closing appReader so SurfaceFlinger
                        // never composites into an abandoned BufferQueue.
                        try {
                            startedStatus = LocalShizukuSession.startCapture(preferredTier)
                            generation = startedStatus.getLong("generation")
                            startedGeneration = generation
                        } finally {
                            runCatching { appReader.close() }
                            createdSurfaceReader = null
                        }
                        val (pipeFrame, pipeStatus) = fetchFrameWithStatusRotationRetry(generation, lastSequence = 0L)
                        firstFrame = checkNotNull(pipeFrame) { "Unable to acquire fallback local Shizuku frame" }
                        freshStatus = pipeStatus
                        surfaceDirect = false
                    }
                } else {
                    appReader.close()
                    createdSurfaceReader = null
                    val (pipeFrame, pipeStatus) = fetchFrameWithStatusRotationRetry(generation, lastSequence = 0L)
                    firstFrame = checkNotNull(pipeFrame) { "Unable to acquire local Shizuku pipe frame" }
                    freshStatus = pipeStatus
                    surfaceDirect = false
                }
            } else {
                startedStatus = LocalShizukuSession.startCapture(preferredTier)
                generation = startedStatus.getLong("generation")
                startedGeneration = generation
                val (pipeFrame, pipeStatus) = fetchFrameWithStatusRotationRetry(generation, lastSequence = 0L)
                firstFrame = checkNotNull(pipeFrame) { "Unable to acquire local Shizuku frame" }
                freshStatus = pipeStatus
                surfaceDirect = false
            }

            val displayW = freshStatus.optInt("width", startedStatus.optInt("width", firstFrame.width))
                .takeIf { it > 0 } ?: firstFrame.width
            val displayH = freshStatus.optInt("height", startedStatus.optInt("height", firstFrame.height))
                .takeIf { it > 0 } ?: firstFrame.height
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
                    check(
                        NativeFrameBridge.publishFrameSmart(
                            session = session,
                            captureWidth = firstFrame.width,
                            captureHeight = firstFrame.height,
                            displayWidth = displayW,
                            displayHeight = displayH,
                            sequence = firstFrame.sequence,
                            bgr = firstFrame.bgr,
                            preferLazyPull = surfaceDirect,
                        ),
                    ) {
                        "Unable to publish local Shizuku frame"
                    }
                    val key = ControllerSessionKey(session, 0, displayW, displayH, rotation)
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
                        displayWidth = displayW,
                        displayHeight = displayH,
                        sequence = firstFrame.sequence,
                    )
                    updateGuardFromSnapshotLocked(freshStatus)
                    TapRuntimeTelemetry.collector.onFrameObserved(displayId = 0, frameChanged = true, nowMs = nowMono)
                    Producer(
                        key = key,
                        generation = generation,
                        serviceToken = serviceToken,
                        tier = tier,
                        startedAtMs = nowMono,
                        captureWidth = firstFrame.width,
                        captureHeight = firstFrame.height,
                        surfaceDirect = surfaceDirect,
                        surfaceReader = if (surfaceDirect) createdSurfaceReader else null,
                    ).also {
                        producer = it
                        starting = false
                        createdSurfaceReader = null
                    }
                } catch (failure: Exception) {
                    CaptureOwnerTracker.markDraining(CaptureBackendKind.LOCAL_SHIZUKU, session, 0)
                    NativeFrameBridge.clear(session)
                    geometryGuard.stop()
                    throw failure
                }
            }

            FgaaLog.i(
                "LocalShizukuCapture active tier=${owner.tier.name} surfaceDirect=${owner.surfaceDirect} display=${displayW}x${displayH} capture=${owner.captureWidth}x${owner.captureHeight}",
            )
            if (owner.tier == LocalShizukuCaptureTier.MIRROR_SURFACE) {
                val nowMono = SystemClock.elapsedRealtime()
                idleSurfaceController.activate(nowMono)
                idleSurfaceController.onFirstFramePublished(nowMono)
            } else {
                idleSurfaceController.stop()
            }
            val overlayGranted = isOverlayPermissionGranted(ctx)
            RunControlsCoordinator.updateLocalShizukuOverlayState(active = true, overlayGranted = overlayGranted)
            RunControlsCoordinator.refresh()
            runCatching {
                LocalShizukuSession.setForegroundObserver(foregroundObserverStub, targetPackage.trim())
                foregroundObserverRegistered = true
            }.onFailure {
                foregroundObserverRegistered = false
                remoteForegroundObserverActive = false
                android.util.Log.w("FGAA", "Unable to register local Shizuku foreground observer", it)
            }
            startFramePump(owner)
            return status(ctx)
        } catch (failure: Exception) {
            val pendingReader = createdSurfaceReader
            createdSurfaceReader = null
            synchronized(lock) {
                if (token == revision) {
                    starting = false
                    lastError = failure.message ?: "Unable to start Local Shizuku"
                }
            }
            RunControlsCoordinator.updateLocalShizukuOverlayState(active = false, overlayGranted = isOverlayPermissionGranted(ctx))
            LocalShizukuSessionService.stop()
            // Detach Shizuku mirror BEFORE closing pendingReader so SurfaceFlinger never writes to an abandoned BufferQueue.
            if (startedGeneration > 0L) {
                runCatching { LocalShizukuSession.stopCapture(startedGeneration) }
            }
            runCatching { LocalShizukuSession.disconnect() }
            runCatching { pendingReader?.close() }
            throw failure
        }
    }

    private fun nextClientPipeBuffer(owner: Producer?): ByteArray? {
        val w = owner?.captureWidth ?: return null
        val h = owner.captureHeight
        val size = w.toLong() * h * 3L
        if (size <= 0L || size > Int.MAX_VALUE) return null
        return clientBufferPool.nextBufferExcluding(size.toInt(), latestFrameSnapshot?.bgr)
    }

    private fun fetchFrameWithStatusRotationRetry(
        generation: Long,
        lastSequence: Long,
        reusable: ByteArray? = null,
    ): Pair<VirtualFrame?, JSONObject> {
        var lastFailure: Exception? = null
        repeat(3) { attempt ->
            try {
                return LocalShizukuSession.frameIfChanged(generation, lastSequence, reusable)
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

    private fun rebuildSurfaceOrPipeForRotation(
        owner: Producer,
        obsW: Int,
        obsH: Int,
        obsRot: Int,
        initialSnap: JSONObject,
    ): Boolean {
        idleSurfaceController.onResized(SystemClock.elapsedRealtime())
        if (owner.surfaceDirect && CaptureScaling.isSurfaceDirectEnabled() && obsW > 0 && obsH > 0) {
            val oldReader = owner.surfaceReader
            owner.surfaceReader = null
            val nextCapture = CaptureScaling.recognitionCaptureSize(obsW, obsH)
            val newReader = AppSurfaceImageReader(nextCapture.width, nextCapture.height)
            val updateResult = try {
                // Swap Shizuku's mirror off oldReader.surface BEFORE closing oldReader so
                // SurfaceFlinger never composites into an abandoned BufferQueue.
                runCatching {
                    LocalShizukuSession.updateCaptureSurface(
                        generation = owner.generation,
                        surface = newReader.surface,
                        captureWidth = nextCapture.width,
                        captureHeight = nextCapture.height,
                    )
                }
            } finally {
                runCatching { oldReader?.close() }
            }
            val postSnap = updateResult.getOrNull()
            if (postSnap != null && postSnap.optBoolean("surfaceDirect", false)) {
                val readResult = runCatching { newReader.awaitFirstFrameAndRead() }
                if (readResult.isSuccess) {
                    val first = readResult.getOrThrow()
                    val postW = postSnap.optInt("width", obsW).takeIf { it > 0 } ?: obsW
                    val postH = postSnap.optInt("height", obsH).takeIf { it > 0 } ?: obsH
                    val postRot = postSnap.optInt("rotation", obsRot)
                    var adopted = false
                    synchronized(lock) {
                        if (producer === owner) {
                            owner.surfaceReader = newReader
                            owner.surfaceDirect = true
                            adopted = true
                            handleRotationLocked(
                                owner = owner,
                                freshFrame = VirtualFrame(owner.generation, first.sequence, first.width, first.height, first.bgr),
                                newDisplayWidth = postW,
                                newDisplayHeight = postH,
                                newRotation = postRot,
                                surfaceDirect = true,
                            )
                            updateGuardFromSnapshotLocked(postSnap)
                        }
                    }
                    if (adopted) {
                        idleSurfaceController.onFirstFramePublished(SystemClock.elapsedRealtime())
                    }
                    if (!adopted) {
                        // Session stopped while rebuilding: ensure Shizuku mirror stops before
                        // releasing newReader's BufferQueue.
                        synchronized(inputLock) {
                            runCatching { LocalShizukuSession.stopCapture(owner.generation) }
                        }
                        runCatching { newReader.close() }
                    }
                    return true
                }
                // First frame on newReader failed: detach newReader.surface on Shizuku (falling back
                // to pipe) BEFORE closing newReader.
                runCatching {
                    LocalShizukuSession.updateCaptureSurface(
                        generation = owner.generation,
                        surface = null,
                        captureWidth = 0,
                        captureHeight = 0,
                    )
                }
            }
            runCatching { newReader.close() }
            owner.surfaceDirect = false
        }

        val fetched = runCatching { fetchFrameWithStatusRotationRetry(owner.generation, lastSequence = 0L) }.getOrNull()
        val freshFrame = fetched?.first
        val postSnap = fetched?.second ?: initialSnap
        val postW = postSnap.optInt("width", obsW).takeIf { it > 0 } ?: obsW
        val postH = postSnap.optInt("height", obsH).takeIf { it > 0 } ?: obsH
        val settledRot = postSnap.optInt("rotation", obsRot)
        synchronized(lock) {
            if (producer === owner) {
                owner.surfaceDirect = false
                owner.surfaceReader = null
                if (freshFrame != null) {
                    if (postW != owner.key.width ||
                        postH != owner.key.height ||
                        settledRot != owner.key.orientation ||
                        freshFrame.width != owner.captureWidth ||
                        freshFrame.height != owner.captureHeight
                    ) {
                        handleRotationLocked(owner, freshFrame, postW, postH, settledRot, surfaceDirect = false)
                    } else {
                        publishFrameLocked(owner, freshFrame, postSnap)
                    }
                } else {
                    invalidateSessionForRotationLocked(owner, obsW, obsH, obsRot)
                }
                updateGuardFromSnapshotLocked(postSnap)
            }
        }
        if (freshFrame != null && producer === owner && owner.tier == LocalShizukuCaptureTier.MIRROR_SURFACE) {
            idleSurfaceController.onFirstFramePublished(SystemClock.elapsedRealtime())
        }
        return freshFrame != null
    }

    private fun startFramePump(owner: Producer) {
        Thread({
            try {
                while (producer === owner) {
                    val observedWakeEpoch = pumpWakeLock.withLock { pumpWakeEpoch }
                    val demandOnly = battleRequests != null
                    val relaxedStatus = demandOnly && owner.surfaceDirect && isForegroundObserverActive()
                    val waitMs = previewCadence.pollIntervalMs(
                        taskRunning = NativeFgaBridge.isRunning(),
                        detecting = RunControlsCoordinator.isDetecting(),
                        nowMonoMs = SystemClock.elapsedRealtime(),
                        demandOnly = demandOnly,
                        relaxedStatusOnly = relaxedStatus,
                    )
                    pumpWakeLock.withLock {
                        // Also check the ticket: a request may have arrived during the previous IPC.
                        if (producer === owner && pumpWakeEpoch == observedWakeEpoch && battleRequests?.pending == null) {
                            runCatching { pumpWakeCondition.await(waitMs, TimeUnit.MILLISECONDS) }
                        }
                    }
                    if (producer !== owner) break

                    // Re-evaluate cadence AFTER waking so an immediate wake from bumpPreviewWindow()
                    // grabs and publishes a fresh frame on this exact iteration instead of waiting another cycle.
                    val requests = battleRequests
                    val ticket = requests?.pending
                    val highCadence = previewCadence.isHighCadence(
                        taskRunning = NativeFgaBridge.isRunning(),
                        detecting = RunControlsCoordinator.isDetecting(),
                        nowMonoMs = SystemClock.elapsedRealtime(),
                        demandOnly = requests != null,
                        requested = ticket != null,
                    )

                    fun finishRequest(valid: Boolean) {
                        if (requests != null && ticket != null) {
                            requests.complete(
                                ticket,
                                valid && producer === owner && owner.key.captureSession == requests.session &&
                                    latestFrameSnapshot?.session == requests.session,
                            )
                        }
                    }

                    // Surface-direct mode: zero pipe IPC! Pump only checks lightweight status for
                    // rotation / lockscreen / foreground app changes (battle & preview read ImageReader directly).
                    if (owner.surfaceDirect) {
                        val snapshot = LocalShizukuSession.status()
                        synchronized(lock) {
                            if (producer === owner) {
                                updateGuardFromSnapshotLocked(snapshot)
                            }
                        }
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
                            val ok = rebuildSurfaceOrPipeForRotation(owner, obsW, obsH, obsRot, snapshot)
                            finishRequest(ok)
                        } else {
                            if (ticket != null) {
                                ensureMirrorSurfaceAttached(waitForFreshFrame = true)
                                val read = runCatching { owner.surfaceReader?.acquireLatestOrReuse() }.getOrNull()
                                if (read != null) {
                                    synchronized(lock) {
                                        if (producer === owner) {
                                            publishFrameLocked(
                                                owner = owner,
                                                frame = VirtualFrame(owner.generation, read.sequence, read.width, read.height, read.bgr),
                                                snapshot = snapshot,
                                            )
                                        }
                                    }
                                    finishRequest(true)
                                } else {
                                    finishRequest(false)
                                }
                            } else {
                                requests?.onStatusOnly()
                                val nowMono = SystemClock.elapsedRealtime()
                                if (isCaptureBusyForIdleDetach() || idleSurfaceController.isReattachPending) {
                                    if (idleSurfaceController.isDetached) {
                                        idleSurfaceController.noteDemandAndEnsureAttached(
                                            waitForFreshFrame = true,
                                            nowMonoMs = nowMono,
                                        )
                                    }
                                } else {
                                    idleSurfaceController.evaluateIdleDetachIfDue(nowMono)
                                }
                            }
                        }
                        continue
                    }

                    // Pipe fallback path:
                    // When highCadence is true, combine status + sequence check + conditional frame transfer
                    // into ONE Binder RTT via frameIfChanged() (halving Binder RTTs and skipping static pipe writes!).
                    if (highCadence) {
                        if (owner.tier == LocalShizukuCaptureTier.MIRROR_SURFACE) {
                            ensureMirrorSurfaceAttached(waitForFreshFrame = true)
                        }
                        val frameStartNs = System.nanoTime()
                        val (frame, snapshot) = try {
                            val reusable = nextClientPipeBuffer(owner)
                            LocalShizukuSession.frameIfChanged(owner.generation, lastPublishedSequence, reusable)
                        } catch (error: Exception) {
                            val msg = error.message.orEmpty()
                            if (msg.contains("FLAG_SECURE", ignoreCase = true) || msg.contains("secure", ignoreCase = true)) {
                                synchronized(lock) {
                                    if (producer === owner) {
                                        lastError = msg
                                        latestFrameSnapshot = null
                                    }
                                }
                                finishRequest(false)
                                continue
                            }
                            if (isRecoverableRotationFrameError(msg) && LocalShizukuSession.isConnected()) {
                                android.util.Log.i(
                                    "FGAA",
                                    "LocalShizukuCapture frame interrupted by display rotation ($msg); recovering",
                                )
                                val freshSnap = runCatching { LocalShizukuSession.status() }.getOrNull()
                                val ok = if (freshSnap != null && freshSnap.optBoolean("active", false)) {
                                    val recW = freshSnap.optInt("width", owner.key.width)
                                    val recH = freshSnap.optInt("height", owner.key.height)
                                    val recRot = freshSnap.optInt("rotation", owner.key.orientation)
                                    rebuildSurfaceOrPipeForRotation(owner, recW, recH, recRot, freshSnap)
                                } else {
                                    false
                                }
                                finishRequest(ok)
                                continue
                            }
                            throw error
                        }

                        synchronized(lock) {
                            if (producer === owner) {
                                updateGuardFromSnapshotLocked(snapshot)
                            }
                        }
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
                            if (frame != null) {
                                synchronized(lock) {
                                    if (producer === owner) {
                                        handleRotationLocked(owner, frame, obsW, obsH, obsRot, surfaceDirect = false)
                                        updateGuardFromSnapshotLocked(snapshot)
                                    }
                                }
                                finishRequest(true)
                            } else {
                                val ok = rebuildSurfaceOrPipeForRotation(owner, obsW, obsH, obsRot, snapshot)
                                finishRequest(ok)
                            }
                            continue
                        }

                        if (frame == null) {
                            // Unchanged static frame confirmed in a single Binder RTT with 0 pipe bytes!
                            requests?.onStaticMirror()
                            finishRequest(latestFrameSnapshot != null && !snapshot.optBoolean("secureBlocked", false))
                            continue
                        }

                        requests?.onPull()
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
                                if (frame.width != owner.captureWidth || frame.height != owner.captureHeight) {
                                    handleRotationLocked(owner, frame, obsW, obsH, obsRot, surfaceDirect = false)
                                } else {
                                    publishFrameLocked(owner, frame, snapshot)
                                }
                                updateGuardFromSnapshotLocked(snapshot)
                            }
                        }
                        finishRequest(true)
                    } else {
                        val snapshot = LocalShizukuSession.status()
                        synchronized(lock) {
                            if (producer === owner) {
                                updateGuardFromSnapshotLocked(snapshot)
                            }
                        }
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
                            rebuildSurfaceOrPipeForRotation(owner, obsW, obsH, obsRot, snapshot)
                            continue
                        }
                        val needsPostRotationFrame = latestFrameSnapshot == null &&
                            !snapshot.optBoolean("secureBlocked", false) &&
                            snapshot.optBoolean("active", false)
                        if (!needsPostRotationFrame) {
                            requests?.onStatusOnly()
                            if (owner.tier == LocalShizukuCaptureTier.MIRROR_SURFACE) {
                                val nowMono = SystemClock.elapsedRealtime()
                                if (isCaptureBusyForIdleDetach() || idleSurfaceController.isReattachPending) {
                                    if (idleSurfaceController.isDetached) {
                                        idleSurfaceController.noteDemandAndEnsureAttached(
                                            waitForFreshFrame = true,
                                            nowMonoMs = nowMono,
                                        )
                                    }
                                } else {
                                    idleSurfaceController.evaluateIdleDetachIfDue(nowMono)
                                }
                            }
                        }
                        if (needsPostRotationFrame) {
                            if (owner.tier == LocalShizukuCaptureTier.MIRROR_SURFACE) {
                                ensureMirrorSurfaceAttached(waitForFreshFrame = true)
                            }
                            val fetched = runCatching { fetchFrameWithStatusRotationRetry(owner.generation, lastSequence = 0L) }.getOrNull()
                            val recoveredFrame = fetched?.first
                            val postSnap = fetched?.second ?: snapshot
                            val postW = postSnap.optInt("width", obsW)
                            val postH = postSnap.optInt("height", obsH)
                            val settledRot = postSnap.optInt("rotation", obsRot)
                            synchronized(lock) {
                                if (producer === owner) {
                                    if (recoveredFrame != null) {
                                        if (postW != owner.key.width ||
                                            postH != owner.key.height ||
                                            settledRot != owner.key.orientation ||
                                            recoveredFrame.width != owner.captureWidth ||
                                            recoveredFrame.height != owner.captureHeight
                                        ) {
                                            handleRotationLocked(owner, recoveredFrame, postW, postH, settledRot, surfaceDirect = false)
                                        } else {
                                            publishFrameLocked(owner, recoveredFrame, postSnap)
                                        }
                                    }
                                    updateGuardFromSnapshotLocked(postSnap)
                                }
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
        clientBufferPool.clear()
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

    private fun handleRotationLocked(
        owner: Producer,
        freshFrame: VirtualFrame,
        newDisplayWidth: Int,
        newDisplayHeight: Int,
        newRotation: Int,
        surfaceDirect: Boolean,
    ) {
        NativeFgaBridge.stopActiveTask()
        runCatching { LocalShizukuSession.cancelTouches(owner.generation) }
        RunControlsCoordinator.onShizukuTouchesCancelled()

        val oldSession = owner.key.captureSession
        CaptureOwnerTracker.markDraining(CaptureBackendKind.LOCAL_SHIZUKU, oldSession, 0)
        NativeFrameBridge.clear(oldSession)

        val nextSession = NativeFrameBridge.begin(0)
        check(nextSession >= 0) { "Unable to allocate capture session after display rotation" }
        CaptureOwnerTracker.recordOwner(CaptureBackendKind.LOCAL_SHIZUKU, nextSession, 0)
        check(
            NativeFrameBridge.publishFrameSmart(
                session = nextSession,
                captureWidth = freshFrame.width,
                captureHeight = freshFrame.height,
                displayWidth = newDisplayWidth,
                displayHeight = newDisplayHeight,
                sequence = freshFrame.sequence,
                bgr = freshFrame.bgr,
                preferLazyPull = surfaceDirect,
            ),
        ) {
            "Unable to publish post-rotation local Shizuku frame"
        }
        val newKey = ControllerSessionKey(nextSession, 0, newDisplayWidth, newDisplayHeight, newRotation)
        owner.key = newKey
        owner.captureWidth = freshFrame.width
        owner.captureHeight = freshFrame.height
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
            displayWidth = newDisplayWidth,
            displayHeight = newDisplayHeight,
            sequence = freshFrame.sequence,
        )
        lastError = ""
        RunControlsCoordinator.refresh()
    }

    private fun publishFrameLocked(owner: Producer, frame: VirtualFrame, snapshot: JSONObject) {
        check(
            NativeFrameBridge.publishFrameSmart(
                session = owner.key.captureSession,
                captureWidth = frame.width,
                captureHeight = frame.height,
                displayWidth = owner.key.width,
                displayHeight = owner.key.height,
                sequence = frame.sequence,
                bgr = frame.bgr,
                preferLazyPull = owner.surfaceDirect,
            ),
        ) {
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
            displayWidth = owner.key.width,
            displayHeight = owner.key.height,
            sequence = frame.sequence,
        )
        TapRuntimeTelemetry.collector.onFrameObserved(displayId = 0, frameChanged = frameChanged, nowMs = nowMono)
        if (!snapshot.optBoolean("secureBlocked", false)) {
            lastError = snapshot.optString("error", "")
        }
    }

    /**
     * Invoked on a Binder thread when [LocalShizukuService] pushes a foreground/screen transition
     * (or sync-binder wake after an OEM freezer froze the app process). Synchronously flushes
     * [RunControlsCoordinator] on the main thread before returning so `WindowManager.addView`
     * finishes while the host process is actively thawed.
     */
    internal fun onPushedForegroundState(
        rawForegroundPkg: String?,
        interactive: Boolean,
        locked: Boolean,
        generation: Long,
        observedAtNs: Long,
    ): Boolean {
        val fg = rawForegroundPkg?.trim().orEmpty()
        var showOverlay = false
        var guardTransition: Pair<ForegroundAppGuardState, Long>? = null
        var taskRunningSnapshot = false
        synchronized(lock) {
            val live = producer ?: return true
            if (live.generation != generation) return true
            val targetPkg = foregroundGuard.targetPackage
            val overlayPkg = overlayTracker.observe(observedAtNs, fg, interactive, locked, targetPkg)
                ?: return false
            screenInteractive = interactive
            screenLocked = locked
            foregroundPkg = fg
            overlayForegroundInitialized = true
            lastOverlayForegroundPkg = overlayPkg
            lastOverlayInteractive = interactive
            lastOverlayLocked = locked
            lastOverlayTargetPkg = targetPkg
            // Publish while still ordered with respect to polls. Never wait for the UI under lock.
            RunControlsCoordinator.updateForegroundState(overlayPkg, interactive, locked, targetPkg)
            showOverlay = OverlayVisibilityPolicy.shouldShowOverlay(
                foregroundPackage = overlayPkg,
                screenInteractive = interactive,
                screenLocked = locked,
                inputHidden = false,
                barrierHidden = false,
                bridgeOverlayHidden = NativeFgaBridge.isOverlayHidden(),
                targetPackage = targetPkg,
            )
            val running = NativeFgaBridge.isRunning()
            taskRunningSnapshot = running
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
                    "LocalShizukuCapture pushed guard $prevGuard -> $nextGuard interactive=$interactive locked=$locked fg=$fg running=$running",
                )
                guardTransition = nextGuard to live.generation
            }
        }

        val transition = guardTransition
        if (transition != null) {
            val (nextGuard, gen) = transition
            val cancelTouches = {
                if (gen > 0L) {
                    if (android.os.Looper.myLooper() == android.os.Looper.getMainLooper()) {
                        Thread({ runCatching { LocalShizukuSession.cancelTouches(gen) } }, "FGAA local shizuku cancel").start()
                    } else {
                        runCatching { LocalShizukuSession.cancelTouches(gen) }
                    }
                }
            }
            when (nextGuard) {
                ForegroundAppGuardState.PAUSED_LOCKED -> {
                    cancelTouches()
                    RunControlsCoordinator.onShizukuTouchesCancelled()
                    if (taskRunningSnapshot) {
                        NativeTaskSupervisorRuntime.requestCancel("SCREEN_LOCKED")
                    }
                }
                ForegroundAppGuardState.PAUSED_FOREIGN_APP -> {
                    cancelTouches()
                    RunControlsCoordinator.onShizukuTouchesCancelled()
                    if (taskRunningSnapshot && !NativeFgaBridge.isPaused()) {
                        NativeFgaBridge.pauseActiveTaskForGuard()
                    }
                }
                else -> Unit
            }
        }

        RunControlsCoordinator.flushForegroundState(timeoutMs = if (showOverlay) 350L else 200L)
        wakePumpIfActive()

        return if (!showOverlay) {
            !RunControlsCoordinator.isShowing()
        } else if (
            RunControlsCoordinator.activeHostType() == OverlayHostType.NONE ||
            RunControlsCoordinator.isOverlayTemporarilyHidden() ||
            NativeFgaBridge.isOverlayHidden()
        ) {
            true
        } else {
            RunControlsCoordinator.isShowing()
        }
    }

    private fun updateGuardFromSnapshotLocked(snapshot: JSONObject) {
        if (snapshot.has("foregroundObserverActive")) {
            remoteForegroundObserverActive = snapshot.optBoolean("foregroundObserverActive", false)
        }
        if (!snapshot.optBoolean("foregroundCurrent", true)) return
        val live = producer
        if (live != null && snapshot.optLong("generation", live.generation) != live.generation) return
        val interactive = snapshot.optBoolean("screenInteractive", true)
        val locked = snapshot.optBoolean("screenLocked", false)
        val fg = snapshot.optString("foregroundPkg", "").trim()
        val targetPkg = foregroundGuard.targetPackage
        val overlayPkg = overlayTracker.observe(
            snapshot.optLong("foregroundObservedAtNs", 0L), fg, interactive, locked, targetPkg,
        ) ?: return
        screenInteractive = interactive
        screenLocked = locked
        foregroundPkg = fg
        val showOverlay = OverlayVisibilityPolicy.shouldShowOverlay(
            foregroundPackage = overlayPkg,
            screenInteractive = interactive,
            screenLocked = locked,
            inputHidden = false,
            barrierHidden = false,
            bridgeOverlayHidden = NativeFgaBridge.isOverlayHidden(),
            targetPackage = targetPkg,
        )
        val overlayStateChanged = !overlayForegroundInitialized ||
            lastOverlayForegroundPkg != overlayPkg ||
            lastOverlayInteractive != interactive ||
            lastOverlayLocked != locked ||
            lastOverlayTargetPkg != targetPkg
        val needsOverlaySelfHeal = showOverlay &&
            RunControlsCoordinator.activeHostType() != OverlayHostType.NONE &&
            !RunControlsCoordinator.isShowing() &&
            !RunControlsCoordinator.isOverlayTemporarilyHidden() &&
            !NativeFgaBridge.isOverlayHidden()
        if (overlayStateChanged) {
            overlayForegroundInitialized = true
            lastOverlayForegroundPkg = overlayPkg
            lastOverlayInteractive = interactive
            lastOverlayLocked = locked
            lastOverlayTargetPkg = targetPkg
            RunControlsCoordinator.updateForegroundState(
                packageName = overlayPkg,
                screenInteractive = interactive,
                screenLocked = locked,
                targetPackage = targetPkg,
            )
            android.util.Log.i(
                "FGAA",
                "LocalShizuku foreground=$fg showOverlay=$showOverlay interactive=$interactive locked=$locked host=${RunControlsCoordinator.activeHostType()} showing=${RunControlsCoordinator.isShowing()}",
            )
        } else if (needsOverlaySelfHeal) {
            // Self-heal if an earlier addView raced with service startup or display transition and left panel detached.
            RunControlsCoordinator.updateForegroundState(
                packageName = overlayPkg,
                screenInteractive = interactive,
                screenLocked = locked,
                targetPackage = targetPkg,
            )
            RunControlsCoordinator.refresh()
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
        val previousSurfaceReader = previous?.surfaceReader
        previous?.surfaceReader = null
        clientBufferPool.clear()
        battleRequests?.let { activeReqs ->
            activeReqs.close()
            foldBattleRequestsLocked(activeReqs)
        }
        battleRequests = null
        previewCadence.reset()
        idleSurfaceController.stop()
        wakePump()
        lastPublishedSequence = 0L
        latestFrameSnapshot = null
        geometryGuard.stop()
        CaptureBlackFrameMonitor.reset()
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
        foregroundObserverRegistered = false
        remoteForegroundObserverActive = false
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
                        runCatching { LocalShizukuSession.setForegroundObserver(null, "") }
                        runCatching { LocalShizukuSession.cancelTouches(previous.generation) }
                        runCatching { LocalShizukuSession.stopCapture(previous.generation) }
                    }
                    if (disconnectSession) {
                        runCatching { LocalShizukuSession.disconnect() }
                    }
                } finally {
                    // Close the App-side ImageReader AFTER Shizuku stops compositing into its Surface.
                    runCatching { previousSurfaceReader?.close() }
                    synchronized(lock) {
                        if (drainingCount > 0) drainingCount--
                    }
                }
            }, "FGAA local shizuku stop").start()
        } else {
            runCatching { previousSurfaceReader?.close() }
            if (disconnectSession) {
                Thread({ runCatching { LocalShizukuSession.disconnect() } }, "FGAA local shizuku disconnect").start()
            }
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

        // Anti-self-tap barrier: block whenever workbench is interactive, or hide overlapping controls
        // synchronously within strict 250ms timeout (refusing injection on timeout — Astra P1 #5).
        val touchStartNs = System.nanoTime()
        val barrierDecision = RunControlsCoordinator.prepareShizukuTouchBarrier(args.method, args.x, args.y)
        if (barrierDecision.blocked) {
            runCatching { LocalShizukuSession.cancelTouches(current.generation) }
            RunControlsCoordinator.onShizukuTouchesCancelled()
            error("Overlay anti-self-tap barrier blocked touch (${barrierDecision.blockReason ?: "blocked"})")
        }

        val response = LocalShizukuSession.touch(current.generation, args)
        if (battleRequests == null && args.method != 7 && previewCadence.onInteraction(SystemClock.elapsedRealtime())) wakePump()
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

    fun pressKey(captureSession: Int, inputGeneration: Long, keyCode: Int): JSONObject = synchronized(inputLock) {
        val current = checkNotNull(producer) { "Local Shizuku capture is stopped" }
        if (!screenInteractive || screenLocked || guardState == ForegroundAppGuardState.PAUSED_LOCKED) {
            runCatching { LocalShizukuSession.cancelTouches(current.generation) }
            RunControlsCoordinator.onShizukuTouchesCancelled()
            error("SCREEN_LOCKED: Display is off or locked; refusing key injection")
        }
        if (guardState == ForegroundAppGuardState.PAUSED_FOREIGN_APP) {
            runCatching { LocalShizukuSession.cancelTouches(current.generation) }
            RunControlsCoordinator.onShizukuTouchesCancelled()
            error("Foreground app guard paused input (foreign app: $foregroundPkg)")
        }
        val validation = synchronized(lock) {
            geometryGuard.validateInput(
                captureSession = captureSession,
                displayId = 0,
                width = current.key.width,
                height = current.key.height,
            )
        }
        if (validation is GeometryValidation.Rejected) {
            runCatching { LocalShizukuSession.cancelTouches(current.generation) }
            RunControlsCoordinator.onShizukuTouchesCancelled()
            error(validation.reason)
        }
        check(
            captureSession == current.key.captureSession &&
                NativeFrameBridge.authorized(current.key.captureSession, inputGeneration),
        ) {
            "Local Shizuku input permission revoked"
        }
        if (RunControlsCoordinator.isWorkbenchInteractive()) {
            runCatching { LocalShizukuSession.cancelTouches(current.generation) }
            RunControlsCoordinator.onShizukuTouchesCancelled()
            error("Overlay workbench is interactive; refusing display-0 key injection")
        }
        LocalShizukuSession.pressKey(current.generation, keyCode).also {
            if (battleRequests == null && previewCadence.onInteraction(SystemClock.elapsedRealtime())) wakePump()
        }
    }

    fun cancelActiveTouches() = synchronized(inputLock) {
        producer?.let { current ->
            TapRuntimeTelemetry.collector.onTouchesCancelled(0, SystemClock.elapsedRealtime())
            runCatching { LocalShizukuSession.cancelTouches(current.generation) }
        }
        RunControlsCoordinator.onShizukuTouchesCancelled()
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
                awaitingFreshFrame = geometryGuard.awaitingFreshFrame ||
                    (latestFrameSnapshot == null && !(current?.surfaceDirect == true && lastPublishedSequence > 0L)),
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
            .put("displayWidth", current?.key?.width ?: 0)
            .put("displayHeight", current?.key?.height ?: 0)
            .put("captureWidth", current?.captureWidth ?: 0)
            .put("captureHeight", current?.captureHeight ?: 0)
            .put("surfaceDirect", current?.surfaceDirect == true)
            .put("mirrorSurfaceDetached", idleSurfaceController.isDetached)
            .put("rotation", current?.key?.orientation ?: 0)
            .put("foregroundObserverActive", isForegroundObserverActive())
            .put(
                "awaitingFreshFrame",
                current == null || geometryGuard.awaitingFreshFrame ||
                    (latestFrameSnapshot == null && !(current.surfaceDirect && lastPublishedSequence > 0L)),
            )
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
