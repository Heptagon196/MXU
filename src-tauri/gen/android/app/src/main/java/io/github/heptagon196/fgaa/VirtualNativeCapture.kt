package io.github.heptagon196.fgaa

import android.os.SystemClock
import app.tauri.plugin.JSObject
import org.json.JSONObject

/** Tracks which capture mode (virtual vs local) last owned NativeFrameBridge so touch cleanup never crosses displays. */
internal object CaptureOwnerTracker {
    @Volatile private var lastOwnerDisplayId: Int = -1

    fun recordOwner(displayId: Int) {
        lastOwnerDisplayId = displayId
    }

    fun isVirtualOwner(): Boolean = lastOwnerDisplayId > 0
}

/** Pure diagnostics state holder for [VirtualNativeCapture] so clean-stop vs fault-stop semantics are unit-testable. */
internal class VirtualCaptureDiagnosticsState {
    var error: String = ""
        private set
    var focusMode: String = ""
        private set
    var gameTaskState: String = ""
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
        healthState = CaptureHealthState.WAITING_FIRST_FRAME
        recoveryAction = CaptureRecoveryAction.NONE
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
    ) {
        this.focusMode = focusMode
        this.gameTaskState = gameTaskState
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
            healthState = CaptureHealthState.DISCONNECTED
            recoveryAction = CaptureRecoveryAction.NONE
            lastFrameAtMs = 0L
            lastFrameWallMs = 0L
            frameAgeMs = -1L
        }
    }
}

/** One producer feeds Maa's process-global frame ABI. Blocking IPC never runs on the UI thread. */
object VirtualNativeCapture {
    private data class Producer(
        val key: ControllerSessionKey,
        val lease: VirtualDisplayLease,
        val generation: Long,
        val startedAtMs: Long,
    )

    private val lock = Any()
    private val inputLock = Any()
    @Volatile private var producer: Producer? = null
    private var revision = 0L
    private var starting = false
    private var drainingCount = 0
    private val diagnostics = VirtualCaptureDiagnosticsState()
    private var lastPublishedSequence = 0L
    private val geometryGuard = CaptureGeometryGuard()

    fun isDraining(): Boolean = synchronized(lock) { drainingCount > 0 }

    fun start(generation: Long): JSObject {
        val token = synchronized(lock) {
            check(producer == null && !starting && drainingCount == 0) {
                "Stop the current virtual capture before starting another"
            }
            starting = true
            diagnostics.onStartRequested()
            ++revision
        }
        try {
            val lease = VirtualDisplaySession.captureLease(generation)
            val (first, firstStatus) = lease.frameWithStatus()
            val initialOrientation = firstStatus.optInt("orientation", lease.initialOrientation)
            val owner = synchronized(lock) {
                check(token == revision && starting) { "Virtual capture start cancelled" }
                val session = NativeFrameBridge.begin(lease.displayId)
                check(session >= 0) { "Stop the current capture before starting another" }
                CaptureOwnerTracker.recordOwner(lease.displayId)
                try {
                    check(NativeFrameBridge.publish(session, first.width, first.height, first.bgr)) {
                        "Unable to publish virtual frame"
                    }
                    val key = ControllerSessionKey(session, lease.displayId, first.width, first.height, initialOrientation)
                    val epoch = geometryGuard.startSession(key)
                    val nowMono = SystemClock.elapsedRealtime()
                    geometryGuard.onFrameCaptured(key, epoch, first.sequence, nowMono)
                    lastPublishedSequence = first.sequence
                    TapRuntimeTelemetry.collector.onFrameObserved(lease.displayId, frameChanged = true, nowMs = nowMono)
                    updateDiagnosticsLocked(firstStatus, nowMono)
                    Producer(key, lease, generation, nowMono).also {
                        producer = it
                        starting = false
                    }
                } catch (failure: Exception) {
                    NativeFrameBridge.clear(session)
                    geometryGuard.stop()
                    throw failure
                }
            }
            Thread({
                try {
                    while (producer === owner) {
                        Thread.sleep(100)
                        if (producer !== owner) break
                        val (frame, snapshot) = owner.lease.frameWithStatus()
                        val observedOrientation = snapshot.optInt("orientation", owner.key.orientation)
                        val observedDisplayId = snapshot.optInt("displayId", owner.key.displayId)
                        if (frame.width != owner.key.width ||
                            frame.height != owner.key.height ||
                            observedOrientation != owner.key.orientation ||
                            observedDisplayId != owner.key.displayId
                        ) {
                            error("Virtual display dimensions or orientation changed")
                        }
                        if (snapshot.optBoolean("awaitingFreshFrame", false)) {
                            error("Virtual display is rebuilding and awaiting a fresh frame")
                        }
                        synchronized(lock) {
                            if (producer === owner) {
                                check(NativeFrameBridge.publish(owner.key.captureSession, frame.width, frame.height, frame.bgr)) {
                                    "Virtual capture session changed"
                                }
                                val nowMono = SystemClock.elapsedRealtime()
                                val frameChanged = frame.sequence != lastPublishedSequence
                                lastPublishedSequence = frame.sequence
                                TapRuntimeTelemetry.collector.onFrameObserved(owner.key.displayId, frameChanged = frameChanged, nowMs = nowMono)
                                geometryGuard.onFrameCaptured(owner.key, geometryGuard.geometryEpoch, frame.sequence, nowMono)
                                updateDiagnosticsLocked(snapshot, nowMono)
                            }
                        }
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
            return status()
        } catch (failure: Exception) {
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

    private fun updateDiagnosticsLocked(snapshot: JSONObject, nowMono: Long) {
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
        lastPublishedSequence = 0L
        geometryGuard.stop()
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
        }
        if (previous != null) {
            TapRuntimeTelemetry.collector.onTouchesCancelled(previous.key.displayId, SystemClock.elapsedRealtime())
            NativeFrameBridge.clear(previous.key.captureSession)
            drainingCount++
            Thread({
                try {
                    synchronized(inputLock) {
                        runCatching { previous.lease.cancel() }.onFailure {
                            android.util.Log.w("FGAA", "Virtual capture touch cleanup failed", it)
                        }
                    }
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
            .put("geometryEpoch", geometryGuard.geometryEpoch)
            .put("awaitingFreshFrame", geometryGuard.awaitingFreshFrame)
            .put("focusMode", diagnostics.focusMode)
            .put("gameTaskState", diagnostics.gameTaskState)
            .put("healthState", diagnostics.healthState.name)
            .put("recoveryAction", diagnostics.recoveryAction.name)
            .put("lastFrameAtMs", diagnostics.lastFrameAtMs)
            .put("lastFrameWallMs", diagnostics.lastFrameWallMs)
            .put("frameAgeMs", diagnostics.frameAgeMs)
            .put("error", diagnostics.error)
    }

    fun active(): Boolean = producer != null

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
        current.lease.touch(args)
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
