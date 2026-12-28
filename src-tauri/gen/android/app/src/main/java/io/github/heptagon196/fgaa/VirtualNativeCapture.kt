package io.github.heptagon196.fgaa

import android.os.SystemClock
import app.tauri.plugin.JSObject
import io.github.fgaa.host.CapturedFrame
import io.github.fgaa.host.DirectMatFrame
import org.json.JSONObject
import java.nio.ByteBuffer
import java.util.concurrent.TimeUnit
import java.util.concurrent.atomic.AtomicInteger
import java.util.concurrent.locks.ReentrantLock
import kotlin.concurrent.withLock

/**
 * Zero-allocation black-frame detector sampling a small 16x16 grid directly from incoming
 * packed BGR frame buffers (`width * height * 3` bytes). Pure JVM-testable.
 */
internal class BlackFrameTracker(
    private val blackLumaThreshold: Int = DEFAULT_BLACK_LUMA_THRESHOLD,
    private val consecutiveThreshold: Int = DEFAULT_CONSECUTIVE_THRESHOLD,
    private val gridSize: Int = DEFAULT_GRID_SIZE,
) {
    private val consecutive = AtomicInteger(0)

    val consecutiveBlackFrames: Int get() = consecutive.get()
    val blackFrameDetected: Boolean get() = consecutive.get() >= consecutiveThreshold

    fun isBlackBgrFrame(bgr: ByteArray, width: Int, height: Int): Boolean {
        if (width <= 0 || height <= 0) return false
        val requiredBytes = width.toLong() * height.toLong() * 3L
        if (requiredBytes <= 0L || bgr.size.toLong() < requiredBytes) return false
        val rows = minOf(gridSize, height)
        val cols = minOf(gridSize, width)
        var maxLuma = 0
        var sumLuma = 0L
        var sampleCount = 0
        for (gy in 0 until rows) {
            val y = (((gy.toLong() * 2L + 1L) * height) / (rows.toLong() * 2L)).toInt().coerceIn(0, height - 1)
            val rowOffset = y * width
            for (gx in 0 until cols) {
                val x = (((gx.toLong() * 2L + 1L) * width) / (cols.toLong() * 2L)).toInt().coerceIn(0, width - 1)
                val idx = (rowOffset + x) * 3
                val b = bgr[idx].toInt() and 0xFF
                val g = bgr[idx + 1].toInt() and 0xFF
                val r = bgr[idx + 2].toInt() and 0xFF
                // ITU-R BT.601 integer luma approximation: (77*R + 150*G + 29*B) >> 8
                val luma = (29 * b + 150 * g + 77 * r) ushr 8
                if (luma > maxLuma) maxLuma = luma
                sumLuma += luma
                sampleCount++
            }
        }
        if (sampleCount == 0) return false
        val avgLuma = sumLuma / sampleCount
        return maxLuma < blackLumaThreshold && avgLuma < blackLumaThreshold
    }

    fun observeBgrFrame(bgr: ByteArray, width: Int, height: Int): Boolean {
        val isBlack = isBlackBgrFrame(bgr, width, height)
        if (isBlack) {
            consecutive.incrementAndGet()
        } else {
            consecutive.set(0)
        }
        return isBlack
    }

    /** Zero-allocation black-frame check directly on Android's native RGBA `Image.Plane.buffer`. */
    fun isBlackRgbaBuffer(
        buffer: ByteBuffer,
        width: Int,
        height: Int,
        rowStride: Int,
        pixelStride: Int,
    ): Boolean {
        if (width <= 0 || height <= 0 || pixelStride < 4) return false
        val rowBytes = (width - 1).toLong() * pixelStride + 4L
        val needed = (height - 1).toLong() * rowStride + rowBytes
        if (rowStride < rowBytes || needed > buffer.remaining()) return false
        val reader = buffer.duplicate()
        val base = reader.position()
        val rows = minOf(gridSize, height)
        val cols = minOf(gridSize, width)
        var maxLuma = 0
        var sumLuma = 0L
        var sampleCount = 0
        for (gy in 0 until rows) {
            val y = (((gy.toLong() * 2L + 1L) * height) / (rows.toLong() * 2L)).toInt().coerceIn(0, height - 1)
            val rowOffset = base + y * rowStride
            for (gx in 0 until cols) {
                val x = (((gx.toLong() * 2L + 1L) * width) / (cols.toLong() * 2L)).toInt().coerceIn(0, width - 1)
                val idx = rowOffset + x * pixelStride
                val r = reader.get(idx).toInt() and 0xFF
                val g = reader.get(idx + 1).toInt() and 0xFF
                val b = reader.get(idx + 2).toInt() and 0xFF
                val luma = (29 * b + 150 * g + 77 * r) ushr 8
                if (luma > maxLuma) maxLuma = luma
                sumLuma += luma
                sampleCount++
            }
        }
        if (sampleCount == 0) return false
        val avgLuma = sumLuma / sampleCount
        return maxLuma < blackLumaThreshold && avgLuma < blackLumaThreshold
    }

    fun observeRgbaBuffer(
        buffer: ByteBuffer,
        width: Int,
        height: Int,
        rowStride: Int,
        pixelStride: Int,
    ): Boolean {
        val isBlack = isBlackRgbaBuffer(buffer, width, height, rowStride, pixelStride)
        if (isBlack) {
            consecutive.incrementAndGet()
        } else {
            consecutive.set(0)
        }
        return isBlack
    }

    fun reset() {
        consecutive.set(0)
    }

    companion object {
        const val DEFAULT_BLACK_LUMA_THRESHOLD = 8
        const val DEFAULT_CONSECUTIVE_THRESHOLD = 3
        const val DEFAULT_GRID_SIZE = 16
    }
}

/** Process-wide black-frame monitor updated on active capture frames and reset on stop/restart. */
internal object CaptureBlackFrameMonitor {
    private val tracker = BlackFrameTracker()

    fun observeBgrFrame(bgr: ByteArray, width: Int, height: Int): Boolean =
        tracker.observeBgrFrame(bgr, width, height)

    fun observeRgbaBuffer(
        buffer: ByteBuffer,
        width: Int,
        height: Int,
        rowStride: Int,
        pixelStride: Int,
    ): Boolean = tracker.observeRgbaBuffer(buffer, width, height, rowStride, pixelStride)

    fun consecutiveBlackFrames(): Int = tracker.consecutiveBlackFrames

    fun blackFrameDetected(): Boolean = tracker.blackFrameDetected

    fun reset() {
        tracker.reset()
    }
}

/** Pure diagnostics state holder for [VirtualNativeCapture] so clean-stop vs fault-stop semantics are unit-testable. */
internal class VirtualCaptureDiagnosticsState {
    var error: String = ""
        private set
    var focusMode: String = ""
        private set
    var gameTaskState: String = ""
        private set
    var gamePackage: String = ""
        private set
    var inputFaulted: Boolean = false
        private set
    var healthState: CaptureHealthState = CaptureHealthState.DISCONNECTED
        private set
    var recoveryAction: CaptureRecoveryAction = CaptureRecoveryAction.NONE
        private set
    var lastFrameAtMs: Long = 0L
        private set
    var lastFrameWallMs: Long = 0L
        private set
    var frameAgeMs: Long = -1L
        private set

    fun onStartRequested() {
        error = ""
        inputFaulted = false
        healthState = CaptureHealthState.WAITING_FIRST_FRAME
        recoveryAction = CaptureRecoveryAction.NONE
    }

    fun recordInputFaulted(message: String = "") {
        inputFaulted = true
        if (message.isNotBlank() && error.isBlank()) {
            error = message
        }
    }

    fun updateFromSnapshot(
        focusMode: String,
        gameTaskState: String,
        remoteFrameAtMs: Long,
        remoteFrameWallMs: Long,
        frameAgeMs: Long,
        healthStateName: String,
        recoveryActionName: String,
        nowMonoMs: Long,
        nowWallMs: Long,
        gamePackage: String = this.gamePackage,
        inputFaulted: Boolean = this.inputFaulted,
    ) {
        this.focusMode = focusMode
        this.gameTaskState = gameTaskState
        this.gamePackage = gamePackage
        this.inputFaulted = inputFaulted
        lastFrameAtMs = if (remoteFrameAtMs > 0L) remoteFrameAtMs else nowMonoMs
        lastFrameWallMs = if (remoteFrameWallMs > 0L) remoteFrameWallMs else nowWallMs
        this.frameAgeMs = frameAgeMs
        healthState = runCatching {
            CaptureHealthState.valueOf(healthStateName)
        }.getOrDefault(CaptureHealthState.HEALTHY_ACTIVE)
        recoveryAction = runCatching {
            CaptureRecoveryAction.valueOf(recoveryActionName)
        }.getOrDefault(CaptureRecoveryAction.NONE)
    }

    fun recordFault(message: String) {
        error = message
        val lower = message.lowercase()
        when {
            lower.contains("shizuku") || lower.contains("permission") -> {
                healthState = CaptureHealthState.PERMISSION_DISCONNECTED
                recoveryAction = CaptureRecoveryAction.REGRANT_PERMISSION
            }
            lower.contains("game") && (lower.contains("exit") || lower.contains("disappear") || lower.contains("restart") || lower.contains("ambiguous")) -> {
                healthState = CaptureHealthState.GAME_EXITED
                recoveryAction = CaptureRecoveryAction.RELAUNCH_GAME
            }
            lower.contains("disconnected") -> {
                healthState = CaptureHealthState.DISCONNECTED
                recoveryAction = CaptureRecoveryAction.RECONNECT_SERVICE
            }
            else -> {
                healthState = CaptureHealthState.STALE_NO_FRAMES
                recoveryAction = CaptureRecoveryAction.REBUILD_CAPTURE
            }
        }
    }

    /**
     * Clean stops clear cached session/frame diagnostics so [VirtualNativeCapture.status] matches
     * [VirtualDisplaySession.status] (`DISCONNECTED`). Fault stops retain the error and last
     * observed diagnostics so the UI and diagnostics exporter can inspect what failed.
     */
    fun onStop(fault: Boolean) {
        if (!fault) {
            error = ""
            focusMode = ""
            gameTaskState = ""
            gamePackage = ""
            inputFaulted = false
            healthState = CaptureHealthState.DISCONNECTED
            recoveryAction = CaptureRecoveryAction.NONE
            lastFrameAtMs = 0L
            lastFrameWallMs = 0L
            frameAgeMs = -1L
        }
    }
}

/**
 * One producer feeds Maa's process-global frame ABI. Blocking IPC never runs on the UI thread.
 * - Primary path (C4): attaches an App-side [AppSurfaceImageReader] Surface directly to the
 *   Shizuku [VirtualDisplay] (zero Shizuku pixel conversion, zero pipe transfer, zero 30-60 Hz wakeups).
 * - Fallback path (C1): lazy Shizuku conversion + single-RTT `frameIfChanged()` sequence check
 *   BEFORE pipe transfer + 2-slot client buffer pool + on-demand [BattleFrameRequests].
 * - Metadata-only Rust publishing (C3) during direct battle with lazy pixel pull-up.
 */
object VirtualNativeCapture {
    private data class Producer(
        val key: ControllerSessionKey,
        val lease: VirtualDisplayLease,
        val generation: Long,
        val startedAtMs: Long,
        @Volatile var frame: VirtualFrame?,
        @Volatile var surfaceDirect: Boolean = false,
        @Volatile var surfaceReader: AppSurfaceImageReader? = null,
    )

    private val lock = Any()
    private val inputLock = Any()
    private val pumpWakeLock = ReentrantLock()
    private val pumpWakeCondition = pumpWakeLock.newCondition()
    private var pumpWakeEpoch = 0L

    @Volatile private var producer: Producer? = null
    private var revision = 0L
    private var starting = false
    private var drainingCount = 0
    private val diagnostics = VirtualCaptureDiagnosticsState()
    private var lastPublishedSequence = 0L
    @Volatile private var lastFrameMonoMs = 0L
    @Volatile private var lastFrameWallMs = 0L
    private val geometryGuard = CaptureGeometryGuard()
    private val previewCadence = LocalShizukuPreviewCadence()
    private val clientBufferPool = FrameBufferPool(2)
    @Volatile private var battleRequests: BattleFrameRequests? = null
    private val cumulativeReads = java.util.concurrent.atomic.AtomicLong(0L)
    private val cumulativePulls = java.util.concurrent.atomic.AtomicLong(0L)
    private val cumulativeStaticHits = java.util.concurrent.atomic.AtomicLong(0L)
    private val cumulativeStatusOnly = java.util.concurrent.atomic.AtomicLong(0L)

    fun isDraining(): Boolean = synchronized(lock) { drainingCount > 0 }

    private fun wakePump() {
        pumpWakeLock.withLock {
            pumpWakeEpoch++
            pumpWakeCondition.signalAll()
        }
    }

    fun wakePumpIfActive() {
        if (producer != null) {
            previewCadence.onInteraction(SystemClock.elapsedRealtime())
            wakePump()
        }
    }

    fun bumpPreviewWindow(durationMs: Long) {
        if (producer == null) return
        val shouldWake = previewCadence.setExternalWindow(SystemClock.elapsedRealtime(), durationMs)
        if (shouldWake) {
            wakePump()
        }
        BattleMemoryLifecycleRuntime.onGuardStateChanged()
    }

    fun isPreviewActive(): Boolean =
        producer != null && previewCadence.isPreviewActive(SystemClock.elapsedRealtime())

    internal fun beginBattleRequests(session: Int) = synchronized(lock) {
        val current = checkNotNull(producer) { "Virtual capture is stopped" }
        check(current.key.captureSession == session && battleRequests == null)
        battleRequests = BattleFrameRequests(session)
        if (current.surfaceDirect) {
            current.surfaceReader?.releaseByteArrayPool()
            current.frame = null
            clientBufferPool.clear()
        }
    }

    private fun foldBattleRequestsLocked(requests: BattleFrameRequests) {
        val snap = requests.snapshot()
        cumulativeReads.addAndGet(snap.batchReads)
        cumulativePulls.addAndGet(snap.batchPulls)
        cumulativeStaticHits.addAndGet(snap.batchStaticHits)
        cumulativeStatusOnly.addAndGet(snap.batchStatusOnly)
    }

    internal fun endBattleRequests() = synchronized(lock) {
        val requests = battleRequests ?: return@synchronized
        battleRequests = null
        requests.close()
        foldBattleRequestsLocked(requests)
        FgaaLog.i("Virtual ${requests.summary()}")
        wakePump()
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

    fun start(generation: Long): JSObject {
        val token = synchronized(lock) {
            check(producer == null && !starting && drainingCount == 0) {
                "Stop the current virtual capture before starting another"
            }
            starting = true
            diagnostics.onStartRequested()
            CaptureBlackFrameMonitor.reset()
            ++revision
        }
        var createdReader: AppSurfaceImageReader? = null
        var attachedSurface = false
        var activeLease: VirtualDisplayLease? = null
        try {
            val lease = VirtualDisplaySession.captureLease(generation)
            activeLease = lease
            val initialSnapshot = lease.statusSnapshot()
            val dispW = initialSnapshot.optInt("width", 0)
            val dispH = initialSnapshot.optInt("height", 0)

            var first: VirtualFrame
            var firstStatus: JSONObject
            var surfaceDirect = false

            if (CaptureScaling.isSurfaceDirectEnabled() && VirtualFrame.validDimensions(dispW, dispH)) {
                val appReader = AppSurfaceImageReader(dispW, dispH)
                createdReader = appReader
                val attachedResult = runCatching { lease.attachCaptureSurface(appReader.surface) }
                if (attachedResult.isSuccess) {
                    attachedSurface = true
                    val surfaceRead = runCatching { appReader.awaitFirstFrameAndRead() }
                    if (surfaceRead.isSuccess) {
                        val read = surfaceRead.getOrThrow()
                        first = VirtualFrame(generation, read.sequence, read.width, read.height, read.bgr)
                        firstStatus = attachedResult.getOrThrow()
                        surfaceDirect = true
                    } else {
                        android.util.Log.w(
                            "FGAA",
                            "VirtualNativeCapture Surface-direct first frame failed (${surfaceRead.exceptionOrNull()?.message}); falling back to pipe",
                        )
                        runCatching { lease.detachCaptureSurface() }
                        attachedSurface = false
                        appReader.close()
                        createdReader = null
                        val (pipeFirst, pipeStatus) = lease.frameWithStatus(
                            clientBufferPool.nextBuffer(dispW * dispH * 3),
                        )
                        first = pipeFirst
                        firstStatus = pipeStatus
                    }
                } else {
                    android.util.Log.w(
                        "FGAA",
                        "VirtualNativeCapture attachCaptureSurface failed (${attachedResult.exceptionOrNull()?.message}); falling back to pipe",
                    )
                    appReader.close()
                    createdReader = null
                    val (pipeFirst, pipeStatus) = lease.frameWithStatus(
                        clientBufferPool.nextBuffer(dispW * dispH * 3),
                    )
                    first = pipeFirst
                    firstStatus = pipeStatus
                }
            } else {
                val (pipeFirst, pipeStatus) = lease.frameWithStatus(
                    if (dispW > 0 && dispH > 0) clientBufferPool.nextBuffer(dispW * dispH * 3) else null,
                )
                first = pipeFirst
                firstStatus = pipeStatus
            }

            val initialOrientation = firstStatus.optInt("orientation", lease.initialOrientation)
            val owner = synchronized(lock) {
                check(token == revision && starting) { "Virtual capture start cancelled" }
                val session = NativeFrameBridge.begin(lease.displayId)
                check(session >= 0) { "Stop the current capture before starting another" }
                CaptureOwnerTracker.recordOwner(CaptureBackendKind.VIRTUAL_SHIZUKU, session, lease.displayId)
                try {
                    check(
                        NativeFrameBridge.publishFrameSmart(
                            session = session,
                            captureWidth = first.width,
                            captureHeight = first.height,
                            displayWidth = first.width,
                            displayHeight = first.height,
                            sequence = first.sequence,
                            bgr = first.bgr,
                            preferLazyPull = surfaceDirect,
                        ),
                    ) {
                        "Unable to publish virtual frame"
                    }
                    val key = ControllerSessionKey(session, lease.displayId, first.width, first.height, initialOrientation)
                    val epoch = geometryGuard.startSession(key)
                    val nowMono = SystemClock.elapsedRealtime()
                    val nowWall = System.currentTimeMillis()
                    geometryGuard.onFrameCaptured(key, epoch, first.sequence, nowMono)
                    lastPublishedSequence = first.sequence
                    lastFrameMonoMs = nowMono
                    lastFrameWallMs = nowWall
                    TapRuntimeTelemetry.collector.onFrameObserved(lease.displayId, frameChanged = true, nowMs = nowMono)
                    updateDiagnosticsLocked(firstStatus, nowMono)
                    Producer(
                        key = key,
                        lease = lease,
                        generation = generation,
                        startedAtMs = nowMono,
                        frame = first,
                        surfaceDirect = surfaceDirect,
                        surfaceReader = if (surfaceDirect) createdReader else null,
                    ).also {
                        producer = it
                        starting = false
                        createdReader = null
                        attachedSurface = false
                    }
                } catch (failure: Exception) {
                    NativeFrameBridge.clear(session)
                    geometryGuard.stop()
                    throw failure
                }
            }
            FgaaLog.i(
                "VirtualNativeCapture active displayId=${lease.displayId} surfaceDirect=${owner.surfaceDirect} size=${first.width}x${first.height}",
            )
            startFramePump(owner)
            return status()
        } catch (failure: Exception) {
            if (attachedSurface) {
                runCatching { activeLease?.detachCaptureSurface() }
            }
            runCatching { createdReader?.close() }
            synchronized(lock) {
                if (token == revision) {
                    starting = false
                    val message = failure.message ?: "Virtual capture failed"
                    diagnostics.recordFault(message)
                }
            }
            throw failure
        }
    }

    private fun startFramePump(owner: Producer) {
        Thread({
            try {
                while (producer === owner) {
                    val observedWakeEpoch = pumpWakeLock.withLock { pumpWakeEpoch }
                    val demandOnly = battleRequests != null
                    val relaxedStatus = demandOnly && owner.surfaceDirect
                    val waitMs = previewCadence.pollIntervalMs(
                        taskRunning = NativeFgaBridge.isRunning(),
                        detecting = RunControlsCoordinator.isDetecting(),
                        nowMonoMs = SystemClock.elapsedRealtime(),
                        demandOnly = demandOnly,
                        relaxedStatusOnly = relaxedStatus,
                    )
                    pumpWakeLock.withLock {
                        if (producer === owner && pumpWakeEpoch == observedWakeEpoch && battleRequests?.pending == null) {
                            runCatching { pumpWakeCondition.await(waitMs, TimeUnit.MILLISECONDS) }
                        }
                    }
                    if (producer !== owner) break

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
                                    !geometryGuard.awaitingFreshFrame,
                            )
                        }
                    }

                    // Surface-direct mode: pump only validates health/geometry/game-task via statusSnapshot().
                    // Battle & preview read directly from App-side ImageReader with zero pipe traffic.
                    if (owner.surfaceDirect) {
                        val snapshot = owner.lease.statusSnapshot()
                        validateVirtualSnapshot(owner, snapshot)
                        synchronized(lock) {
                            if (producer === owner) {
                                updateDiagnosticsLocked(snapshot, SystemClock.elapsedRealtime())
                            }
                        }
                        if (ticket != null) {
                            val read = runCatching { owner.surfaceReader?.acquireLatestOrReuse() }.getOrNull()
                            if (read != null) {
                                synchronized(lock) {
                                    if (producer === owner) {
                                        publishSurfaceFrameLocked(owner, read, snapshot)
                                    }
                                }
                                finishRequest(true)
                            } else {
                                finishRequest(false)
                            }
                        } else {
                            requests?.onStatusOnly()
                        }
                        continue
                    }

                    // Pipe fallback mode: status-only when no consumer needs pixels; single-RTT
                    // frameIfChanged() (checking sequence BEFORE pipe transfer!) when active/requested.
                    if (!highCadence) {
                        val snapshot = owner.lease.statusSnapshot()
                        validateVirtualSnapshot(owner, snapshot)
                        synchronized(lock) {
                            if (producer === owner) {
                                updateDiagnosticsLocked(snapshot, SystemClock.elapsedRealtime())
                            }
                        }
                        requests?.onStatusOnly()
                        continue
                    }

                    val reusable = clientBufferPool.nextBufferExcluding(
                        owner.key.width * owner.key.height * 3,
                        owner.frame?.bgr,
                    )
                    val (frame, snapshot) = owner.lease.frameIfChanged(lastPublishedSequence, reusable)
                    validateVirtualSnapshot(owner, snapshot, frame)
                    if (frame == null) {
                        synchronized(lock) {
                            if (producer === owner) {
                                updateDiagnosticsLocked(snapshot, SystemClock.elapsedRealtime())
                            }
                        }
                        requests?.onStaticMirror()
                        finishRequest(true)
                        continue
                    }

                    requests?.onPull()
                    synchronized(lock) {
                        if (producer === owner) {
                            check(
                                NativeFrameBridge.publishFrameSmart(
                                    session = owner.key.captureSession,
                                    captureWidth = frame.width,
                                    captureHeight = frame.height,
                                    displayWidth = owner.key.width,
                                    displayHeight = owner.key.height,
                                    sequence = frame.sequence,
                                    bgr = frame.bgr,
                                    preferLazyPull = false,
                                ),
                            ) {
                                "Virtual capture session changed"
                            }
                            val nowMono = SystemClock.elapsedRealtime()
                            val nowWall = System.currentTimeMillis()
                            val frameChanged = frame.sequence != lastPublishedSequence
                            lastPublishedSequence = frame.sequence
                            lastFrameMonoMs = nowMono
                            lastFrameWallMs = nowWall
                            TapRuntimeTelemetry.collector.onFrameObserved(owner.key.displayId, frameChanged = frameChanged, nowMs = nowMono)
                            geometryGuard.onFrameCaptured(owner.key, geometryGuard.geometryEpoch, frame.sequence, nowMono)
                            owner.frame = frame
                            updateDiagnosticsLocked(snapshot, nowMono)
                        }
                    }
                    finishRequest(true)
                }
            } catch (failure: Exception) {
                synchronized(lock) {
                    // A stale pump thread from a previous producer must NEVER stop or corrupt a newer producer.
                    if (producer === owner) {
                        val message = failure.message ?: "Virtual capture failed"
                        diagnostics.recordFault(message)
                        stopLocked(fault = true)
                    }
                }
            }
        }, "FGAA virtual frame pump").start()
    }

    private fun validateVirtualSnapshot(
        owner: Producer,
        snapshot: JSONObject,
        frame: VirtualFrame? = null,
    ) {
        val observedWidth = frame?.width ?: snapshot.optInt("width", owner.key.width)
        val observedHeight = frame?.height ?: snapshot.optInt("height", owner.key.height)
        val observedOrientation = snapshot.optInt("orientation", owner.key.orientation)
        val observedDisplayId = snapshot.optInt("displayId", owner.key.displayId)
        if (observedWidth != owner.key.width ||
            observedHeight != owner.key.height ||
            observedOrientation != owner.key.orientation ||
            observedDisplayId != owner.key.displayId
        ) {
            error("Virtual display dimensions or orientation changed")
        }
        if (snapshot.optBoolean("awaitingFreshFrame", false)) {
            error("Virtual display is rebuilding and awaiting a fresh frame")
        }
    }

    private fun publishSurfaceFrameLocked(
        owner: Producer,
        read: AppSurfaceImageReader.ReadResult,
        snapshot: JSONObject? = null,
        forcePublishMeta: Boolean = false,
    ): VirtualFrame {
        val nowMono = SystemClock.elapsedRealtime()
        val nowWall = System.currentTimeMillis()
        val capMono = read.capturedAtMonoMs.takeIf { it > 0L } ?: nowMono
        val capWall = read.capturedAtWallMs.takeIf { it > 0L } ?: nowWall
        val vf = VirtualFrame(owner.generation, read.sequence, read.width, read.height, read.bgr)
        if (read.changed || forcePublishMeta) {
            check(
                NativeFrameBridge.publishFrameSmart(
                    session = owner.key.captureSession,
                    captureWidth = read.width,
                    captureHeight = read.height,
                    displayWidth = owner.key.width,
                    displayHeight = owner.key.height,
                    sequence = read.sequence,
                    bgr = read.bgr,
                    preferLazyPull = true,
                ),
            ) {
                "Virtual capture session changed"
            }
            if (read.changed) {
                TapRuntimeTelemetry.collector.onFrameObserved(owner.key.displayId, frameChanged = true, nowMs = nowMono)
            }
        }
        lastPublishedSequence = read.sequence
        lastFrameMonoMs = capMono
        lastFrameWallMs = capWall
        geometryGuard.onFrameCaptured(owner.key, geometryGuard.geometryEpoch, read.sequence, nowMono)
        owner.frame = vf
        if (snapshot != null) {
            updateDiagnosticsLocked(snapshot, nowMono)
        }
        return vf
    }

    private fun updateDiagnosticsLocked(snapshot: JSONObject, nowMono: Long) {
        val snapshotInputFaulted = if (snapshot.has("inputFaulted")) {
            snapshot.optBoolean("inputFaulted", false)
        } else {
            diagnostics.inputFaulted
        }
        diagnostics.updateFromSnapshot(
            focusMode = snapshot.optString("focusMode", diagnostics.focusMode),
            gameTaskState = snapshot.optString("gameTaskState", diagnostics.gameTaskState),
            remoteFrameAtMs = snapshot.optLong("lastFrameAtMs", 0L),
            remoteFrameWallMs = snapshot.optLong("lastFrameWallMs", 0L),
            frameAgeMs = snapshot.optLong("frameAgeMs", 0L),
            healthStateName = snapshot.optString("healthState"),
            recoveryActionName = snapshot.optString("recoveryAction"),
            nowMonoMs = nowMono,
            nowWallMs = System.currentTimeMillis(),
            gamePackage = snapshot.optString("gamePackage", diagnostics.gamePackage),
            inputFaulted = snapshotInputFaulted,
        )
    }

    fun stopForDisplay(generation: Long) {
        synchronized(lock) {
            if (producer?.lease?.generation == generation || starting) {
                stopLocked()
            }
        }
    }

    fun stop(): JSObject {
        synchronized(lock) {
            stopLocked()
            return statusLocked()
        }
    }

    private fun stopLocked(fault: Boolean = false) {
        revision++
        starting = false
        val previous = producer
        producer = null
        battleRequests?.let { activeReqs ->
            activeReqs.close()
            foldBattleRequestsLocked(activeReqs)
        }
        battleRequests = null
        previewCadence.reset()
        wakePump()
        lastPublishedSequence = 0L
        lastFrameMonoMs = 0L
        lastFrameWallMs = 0L
        clientBufferPool.clear()
        geometryGuard.stop()
        CaptureBlackFrameMonitor.reset()
        diagnostics.onStop(fault)
        if (fault) {
            ScreensaverRuntime.onErrorOrFault()
            val faultMessage = diagnostics.error.ifEmpty { "Virtual capture failed" }
            NativeTaskSupervisorRuntime.onCaptureOrPermissionLost(
                cause = faultMessage,
                recoveryNote = "Virtual capture interrupted: $faultMessage",
            )
        } else {
            ScreensaverRuntime.onVirtualDisplayStopped()
            BackgroundPiRecoveryManager.cancelActiveRecovery("virtual_capture_disconnected")
        }
        if (previous != null) {
            val prevReader = previous.surfaceReader
            previous.surfaceReader = null
            TapRuntimeTelemetry.collector.onTouchesCancelled(previous.key.displayId, SystemClock.elapsedRealtime())
            CaptureOwnerTracker.markDraining(
                CaptureBackendKind.VIRTUAL_SHIZUKU,
                previous.key.captureSession,
                previous.key.displayId,
            )
            NativeFrameBridge.clear(previous.key.captureSession)
            drainingCount++
            Thread({
                try {
                    synchronized(inputLock) {
                        runCatching { previous.lease.cancel() }.onFailure {
                            android.util.Log.w("FGAA", "Virtual capture touch cleanup failed", it)
                        }
                        if (previous.surfaceDirect) {
                            runCatching { previous.lease.detachCaptureSurface() }
                        }
                    }
                    runCatching { prevReader?.close() }
                } finally {
                    synchronized(lock) {
                        if (drainingCount > 0) drainingCount--
                    }
                }
            }, "FGAA virtual capture stop").start()
        }
    }

    fun status(): JSObject = synchronized(lock) { statusLocked() }

    private fun statusLocked(): JSObject {
        val current = producer
        return JSObject()
            .put("active", current != null)
            .put("requesting", starting)
            .put("draining", drainingCount > 0)
            .put("session", current?.key?.captureSession ?: -1)
            .put("display_id", current?.key?.displayId ?: -1)
            .put("width", current?.key?.width ?: 0)
            .put("height", current?.key?.height ?: 0)
            .put("orientation", current?.key?.orientation ?: 0)
            .put("surfaceDirect", current?.surfaceDirect == true)
            .put("geometryEpoch", geometryGuard.geometryEpoch)
            .put("awaitingFreshFrame", geometryGuard.awaitingFreshFrame)
            .put("focusMode", diagnostics.focusMode)
            .put("gameTaskState", diagnostics.gameTaskState)
            .put("healthState", diagnostics.healthState.name)
            .put("recoveryAction", diagnostics.recoveryAction.name)
            .put("lastFrameAtMs", diagnostics.lastFrameAtMs)
            .put("lastFrameWallMs", diagnostics.lastFrameWallMs)
            .put("frameAgeMs", diagnostics.frameAgeMs)
            .put("inputFaulted", diagnostics.inputFaulted)
            .put("blackFrameDetected", CaptureBlackFrameMonitor.blackFrameDetected())
            .put("consecutiveBlackFrames", CaptureBlackFrameMonitor.consecutiveBlackFrames())
            .put("error", diagnostics.error)
    }

    fun active(): Boolean = producer != null

    fun currentGamePackage(): String = synchronized(lock) { diagnostics.gamePackage }

    fun isInputFaulted(): Boolean = synchronized(lock) { diagnostics.inputFaulted }

    fun consecutiveBlackFrames(): Int = CaptureBlackFrameMonitor.consecutiveBlackFrames()

    fun blackFrameDetected(): Boolean = CaptureBlackFrameMonitor.blackFrameDetected()

    internal fun latestFrameForGeneration(generation: Long): VirtualFrame? {
        val current = producer ?: return null
        if (current.generation != generation || !current.surfaceDirect) return null
        val directReader = current.surfaceReader ?: return current.frame
        if (directReader.isClosed) return current.frame
        val read = runCatching { directReader.acquireLatestOrReuse() }.getOrNull() ?: return current.frame
        return synchronized(lock) {
            if (producer === current) publishSurfaceFrameLocked(current, read) else current.frame
        }
    }

    internal fun acquireFreshFrameMetadata(): FreshFrameMetadata {
        val current = producer ?: return FreshFrameMetadata(ok = false, error = "no_active_capture")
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
                val prevSeq = lastPublishedSequence
                publishSurfaceFrameLocked(current, read, forcePublishMeta = true)
                val nowMono = SystemClock.elapsedRealtime()
                val capMono = lastFrameMonoMs.takeIf { it > 0L } ?: nowMono
                val capWall = lastFrameWallMs.takeIf { it > 0L } ?: System.currentTimeMillis()
                FreshFrameMetadata(
                    ok = true,
                    frameSequence = lastPublishedSequence,
                    capturedAtMs = capWall,
                    ageMs = (nowMono - capMono).coerceAtLeast(0L),
                    displayId = current.key.displayId,
                    captureBackend = AgentLaunchGameOrchestrator.BACKEND_VIRTUAL_SHIZUKU,
                    changed = read.changed || lastPublishedSequence != prevSeq,
                )
            }
        }

        // Pipe fallback mode: acquire via lease.frameIfChanged off main thread.
        if (android.os.Looper.myLooper() == android.os.Looper.getMainLooper()) {
            return synchronized(lock) {
                if (producer !== current) {
                    return@synchronized FreshFrameMetadata(ok = false, error = "capture_session_changed")
                }
                val nowMono = SystemClock.elapsedRealtime()
                val capMono = lastFrameMonoMs.takeIf { it > 0L } ?: diagnostics.lastFrameAtMs.takeIf { it > 0L } ?: nowMono
                val capWall = lastFrameWallMs.takeIf { it > 0L } ?: diagnostics.lastFrameWallMs.takeIf { it > 0L } ?: System.currentTimeMillis()
                FreshFrameMetadata(
                    ok = true,
                    frameSequence = lastPublishedSequence,
                    capturedAtMs = capWall,
                    ageMs = (nowMono - capMono).coerceAtLeast(0L),
                    displayId = current.key.displayId,
                    captureBackend = AgentLaunchGameOrchestrator.BACKEND_VIRTUAL_SHIZUKU,
                    changed = false,
                )
            }
        }

        val reusable = clientBufferPool.nextBufferExcluding(
            current.key.width * current.key.height * 3,
            current.frame?.bgr,
        )
        val fetched = runCatching {
            current.lease.frameIfChanged(lastPublishedSequence, reusable)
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
            val nowMono = SystemClock.elapsedRealtime()
            val nowWall = System.currentTimeMillis()
            if (frame != null) {
                val published = NativeFrameBridge.publishFrameSmart(
                    session = current.key.captureSession,
                    captureWidth = frame.width,
                    captureHeight = frame.height,
                    displayWidth = current.key.width,
                    displayHeight = current.key.height,
                    sequence = frame.sequence,
                    bgr = frame.bgr,
                    preferLazyPull = false,
                )
                if (!published) {
                    return@synchronized FreshFrameMetadata(ok = false, error = "publish_failed")
                }
                lastPublishedSequence = frame.sequence
                lastFrameMonoMs = nowMono
                lastFrameWallMs = nowWall
                current.frame = frame
                TapRuntimeTelemetry.collector.onFrameObserved(current.key.displayId, frameChanged = true, nowMs = nowMono)
                geometryGuard.onFrameCaptured(current.key, geometryGuard.geometryEpoch, frame.sequence, nowMono)
                updateDiagnosticsLocked(snapshot, nowMono)
                FreshFrameMetadata(
                    ok = true,
                    frameSequence = frame.sequence,
                    capturedAtMs = nowWall,
                    ageMs = 0L,
                    displayId = current.key.displayId,
                    captureBackend = AgentLaunchGameOrchestrator.BACKEND_VIRTUAL_SHIZUKU,
                    changed = true,
                )
            } else {
                updateDiagnosticsLocked(snapshot, nowMono)
                val capMono = lastFrameMonoMs.takeIf { it > 0L } ?: diagnostics.lastFrameAtMs.takeIf { it > 0L } ?: nowMono
                val capWall = lastFrameWallMs.takeIf { it > 0L } ?: diagnostics.lastFrameWallMs.takeIf { it > 0L } ?: nowWall
                FreshFrameMetadata(
                    ok = true,
                    frameSequence = lastPublishedSequence,
                    capturedAtMs = capWall,
                    ageMs = (nowMono - capMono).coerceAtLeast(0L),
                    displayId = current.key.displayId,
                    captureBackend = AgentLaunchGameOrchestrator.BACKEND_VIRTUAL_SHIZUKU,
                    changed = false,
                )
            }
        }
    }

    internal fun pullPixelsForBridge(
        expectedSession: Int,
        expectedDisplayId: Int,
        expectedWidth: Int,
        expectedHeight: Int,
    ): ByteArray? {
        val current = producer ?: return null
        if (current.key.captureSession != expectedSession ||
            current.key.displayId != expectedDisplayId ||
            current.key.width != expectedWidth ||
            current.key.height != expectedHeight
        ) {
            return null
        }
        val directReader = current.surfaceReader
        if (current.surfaceDirect && directReader != null && !directReader.isClosed) {
            val read = runCatching { directReader.acquireLatestOrReuse() }.getOrNull() ?: return null
            if (read.changed) {
                synchronized(lock) {
                    if (producer === current && current.key.captureSession == expectedSession) {
                        publishSurfaceFrameLocked(current, read)
                    }
                }
            }
            return read.bgr.copyOf()
        }
        if (previewCadence.bumpLocal(SystemClock.elapsedRealtime())) {
            wakePump()
        }
        return synchronized(lock) {
            if (producer === current && current.key.captureSession == expectedSession) {
                current.frame?.bgr?.copyOf()
            } else {
                null
            }
        }
    }

    internal fun battleMat(session: Int, color: Boolean): DirectMatFrame? {
        val current = checkNotNull(producer) { "Virtual capture stopped" }
        val directReader = current.surfaceReader
        if (!current.surfaceDirect || directReader == null || directReader.isClosed) {
            return null
        }
        val requests = battleRequests
        check(current.key.captureSession == session && !geometryGuard.awaitingFreshFrame) {
            "Virtual capture session changed"
        }
        val read = directReader.acquireLatestMat(color) ?: return null
        try {
            synchronized(lock) {
                check(producer === current && current.key.captureSession == session && !geometryGuard.awaitingFreshFrame) {
                    "Virtual capture session changed"
                }
                val nowMono = SystemClock.elapsedRealtime()
                val nowWall = System.currentTimeMillis()
                val capMono = read.capturedAtMonoMs.takeIf { it > 0L } ?: nowMono
                val capWall = read.capturedAtWallMs.takeIf { it > 0L } ?: nowWall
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
                        "Virtual capture session changed"
                    }
                    TapRuntimeTelemetry.collector.onFrameObserved(current.key.displayId, frameChanged = true, nowMs = nowMono)
                    current.frame = null
                }
                lastPublishedSequence = read.sequence
                lastFrameMonoMs = capMono
                lastFrameWallMs = capWall
                geometryGuard.onFrameCaptured(current.key, geometryGuard.geometryEpoch, read.sequence, nowMono)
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

    internal fun battleFrame(session: Int): VirtualFrame {
        val current = checkNotNull(producer) { "Virtual capture stopped" }
        val directReader = current.surfaceReader
        if (current.surfaceDirect && directReader != null && !directReader.isClosed) {
            val requests = battleRequests
            check(current.key.captureSession == session && !geometryGuard.awaitingFreshFrame) {
                "Virtual capture session changed"
            }
            val read = directReader.acquireLatestOrReuse()
            val vf = synchronized(lock) {
                check(producer === current && current.key.captureSession == session && !geometryGuard.awaitingFreshFrame) {
                    "Virtual capture session changed"
                }
                publishSurfaceFrameLocked(current, read)
            }
            requests?.recordDirectRead(read.changed)
            return vf
        }

        val requests = battleRequests
        if (requests != null) {
            requests.refresh(::wakePump)
            check(requests === battleRequests && requests.session == session) {
                "Virtual battle capture session changed"
            }
        }
        return synchronized(lock) {
            val live = checkNotNull(producer) { "Virtual capture stopped" }
            check(live.key.captureSession == session && !geometryGuard.awaitingFreshFrame)
            checkNotNull(live.frame) { "Virtual capture frame unavailable" }
        }
    }

    fun touch(args: LocalTouchArgs) = synchronized(inputLock) {
        val current = checkNotNull(producer) { "Virtual capture is stopped" }
        val validation = synchronized(lock) {
            geometryGuard.validateInput(
                captureSession = args.captureSession,
                displayId = args.displayId,
                width = args.width,
                height = args.height,
            )
        }
        if (validation is GeometryValidation.Rejected) {
            runCatching { current.lease.cancel() }
            error(validation.reason)
        }
        check(args.captureSession == current.key.captureSession &&
            NativeFrameBridge.authorized(current.key.captureSession, args.inputGeneration)) {
            "Virtual input permission revoked"
        }
        try {
            current.lease.touch(args)
        } catch (failure: Exception) {
            val msg = failure.message.orEmpty()
            if (msg.contains("uncertain", ignoreCase = true) ||
                msg.contains("Virtual input injection failed", ignoreCase = true)
            ) {
                synchronized(lock) {
                    if (producer === current) {
                        diagnostics.recordInputFaulted(msg)
                    }
                }
            }
            throw failure
        }
        if (battleRequests == null && args.method != 7 && previewCadence.onInteraction(SystemClock.elapsedRealtime())) {
            wakePump()
        }
        val parsedFocusMode = runCatching { VirtualDisplayFocusMode.valueOf(diagnostics.focusMode) }.getOrNull()
        val connMode = TapTimingPolicy.resolveConnectionMode(isVirtualDisplay = true, virtualFocusMode = parsedFocusMode)
        val focusState = TapTimingPolicy.resolveFocusState(connMode, parsedFocusMode)
        TapRuntimeTelemetry.collector.onTouchEvent(
            displayId = current.key.displayId,
            contact = args.contact,
            method = args.method,
            x = args.x,
            y = args.y,
            nowMs = SystemClock.elapsedRealtime(),
            connectionMode = connMode,
            focusState = focusState,
        )
    }

    fun pressKey(captureSession: Int, inputGeneration: Long, keyCode: Int) = synchronized(inputLock) {
        val current = checkNotNull(producer) { "Virtual capture is stopped" }
        val validation = synchronized(lock) {
            geometryGuard.validateInput(
                captureSession = captureSession,
                displayId = current.key.displayId,
                width = current.key.width,
                height = current.key.height,
            )
        }
        if (validation is GeometryValidation.Rejected) {
            runCatching { current.lease.cancel() }
            error(validation.reason)
        }
        check(
            captureSession == current.key.captureSession &&
                NativeFrameBridge.authorized(current.key.captureSession, inputGeneration),
        ) {
            "Virtual input permission revoked"
        }
        try {
            current.lease.pressKey(keyCode)
        } catch (failure: Exception) {
            val msg = failure.message.orEmpty()
            if (msg.contains("uncertain", ignoreCase = true) ||
                msg.contains("Virtual input injection failed", ignoreCase = true)
            ) {
                synchronized(lock) {
                    if (producer === current) {
                        diagnostics.recordInputFaulted(msg)
                    }
                }
            }
            throw failure
        }
        if (battleRequests == null && previewCadence.onInteraction(SystemClock.elapsedRealtime())) {
            wakePump()
        }
    }

    fun cancelActiveTouches() = synchronized(inputLock) {
        producer?.let {
            TapRuntimeTelemetry.collector.onTouchesCancelled(it.key.displayId, SystemClock.elapsedRealtime())
            runCatching { it.lease.cancel() }
        }
        Unit
    }

    fun releaseTouches(generation: Long) = synchronized(inputLock) {
        if (NativeFrameBridge.releaseRequired(generation)) {
            producer?.let {
                TapRuntimeTelemetry.collector.onTouchesCancelled(it.key.displayId, SystemClock.elapsedRealtime())
                it.lease.cancel()
            }
        }
        Unit
    }

    fun startGame(args: NativeStartGameArgs) = synchronized(inputLock) {
        val current = checkNotNull(producer) { "Virtual capture is stopped" }
        check(args.displayId == current.key.displayId &&
            args.captureSession == current.key.captureSession &&
            NativeFrameBridge.authorized(current.key.captureSession, args.inputGeneration)) {
            "Virtual input permission revoked"
        }
        current.lease.startGame(args.packageName)
    }
}
